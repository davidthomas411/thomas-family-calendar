// Cleaning map data. Family sign-in required for everything (the floor plan shows the inside of the house).
//   GET  /api/robots                    runs from the last 120 days, plus plan and sprite URLs
//   GET  /api/robots?asset=floorplan    private images (floor plan, avatars)
//   GET  /api/robots?sync=1             daily Vercel cron (Authorization: Bearer CRON_SECRET)
//   POST /api/robots?sync=1             signed-in family member; at most once every 2 hours
const crypto = require('crypto');
const { verifyToken } = require('../lib/auth');
const { createClient } = require('../lib/irobot');
const { syncRobots } = require('../lib/robot-sync');

const DAY = 86400000, KEEP_DAYS = 120, SYNC_GAP_MS = 2 * 60 * 60 * 1000;
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS robot_missions (id TEXT PRIMARY KEY, robot TEXT NOT NULL, start_time BIGINT NOT NULL, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  CREATE INDEX IF NOT EXISTS robot_missions_start ON robot_missions (start_time);
  CREATE TABLE IF NOT EXISTS robot_assets (name TEXT PRIMARY KEY, content_type TEXT NOT NULL, version TEXT NOT NULL, data BYTEA NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  CREATE TABLE IF NOT EXISTS robot_state (id TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());`;

let schema;
const pgStore = (pool) => ({
  ensure() { if (!schema) schema = pool.query(SCHEMA).catch((e) => { schema = null; throw e; }); return schema; },
  async knownMissionIds() { return new Set((await pool.query('SELECT id FROM robot_missions')).rows.map((r) => r.id)); },
  async saveMission(m) {
    await pool.query(`INSERT INTO robot_missions (id, robot, start_time, data) VALUES ($1, $2, $3, $4)
      ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`, [m.id, m.robot, m.start, JSON.stringify(m)]);
  },
  async listMissions(sinceSeconds) {
    return (await pool.query('SELECT data FROM robot_missions WHERE start_time > $1 ORDER BY start_time DESC', [sinceSeconds])).rows.map((r) => r.data);
  },
  async getState() { return (await pool.query("SELECT data FROM robot_state WHERE id = 'sync'")).rows[0]?.data || {}; },
  async setState(patch) {
    await pool.query(`INSERT INTO robot_state (id, data) VALUES ('sync', $1)
      ON CONFLICT (id) DO UPDATE SET data = robot_state.data || EXCLUDED.data, updated_at = NOW()`, [JSON.stringify(patch)]);
  },
  async getAsset(name) { return (await pool.query('SELECT content_type, version, data FROM robot_assets WHERE name = $1', [name])).rows[0] || null; },
  async assetVersions() { return Object.fromEntries((await pool.query('SELECT name, version FROM robot_assets')).rows.map((r) => [r.name, r.version])); },
});

const send = (res, status, payload) => {
  res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'private, no-store');
  res.end(JSON.stringify(payload));
};
const sameSecret = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

module.exports = async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const token = (req.headers.authorization || '').replace(/^Bearer /, '');
  const cron = Boolean(process.env.CRON_SECRET && token && sameSecret(token, process.env.CRON_SECRET));
  const session = !cron && process.env.AUTH_SECRET && verifyToken(token, process.env.AUTH_SECRET);
  if (!cron && !session) return send(res, 401, { error: 'Sign in to see the cleaning map.' });
  if (!['GET', 'POST'].includes(req.method)) { res.setHeader('Allow', 'GET, POST'); return send(res, 405, { error: 'Method not allowed' }); }

  let store;
  try { store = pgStore(require('../lib/db').pool); await store.ensure(); }
  catch (error) { console.error('[robots] database', error.message); return send(res, 500, { error: 'The cleaning map could not be loaded.' }); }

  try {
    if (url.searchParams.get('sync') === '1') {
      if (!cron && req.method !== 'POST') return send(res, 405, { error: 'Use POST to refresh.' });
      const state = await store.getState();
      if (!cron && state.lastAttemptAt && Date.now() - state.lastAttemptAt < SYNC_GAP_MS) return send(res, 200, { skipped: true, syncedAt: state.lastSyncAt || null });
      if (!process.env.IROBOT_EMAIL || !process.env.IROBOT_PASSWORD) return send(res, 503, { error: 'iRobot sign-in is not configured.' });
      const config = await store.getAsset('config');
      if (!config) return send(res, 503, { error: 'Floor plan data has not been uploaded.' });
      await store.setState({ lastAttemptAt: Date.now() });               // throttle even when sign-in fails, so the account is never hammered
      try {
        const client = createClient({ email: process.env.IROBOT_EMAIL, password: process.env.IROBOT_PASSWORD, appId: process.env.IROBOT_APP_ID || undefined });
        const result = await syncRobots({ client, store, config: JSON.parse(config.data.toString('utf8')) });
        return send(res, 200, { ...result, syncedAt: Date.now() });
      } catch (error) {
        console.error('[robots] sync', error.message);
        await store.setState({ lastError: error.message });
        return send(res, 502, { error: 'Could not get new runs from iRobot.' });
      }
    }

    if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
    const assetName = url.searchParams.get('asset');
    if (assetName) {
      if (!/^(floorplan|sprite-[a-z0-9_]+)$/.test(assetName)) return send(res, 404, { error: 'Not found' });
      const asset = await store.getAsset(assetName);
      if (!asset) return send(res, 404, { error: 'Not found' });
      res.statusCode = 200; res.setHeader('Content-Type', asset.content_type);
      res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');           // URLs carry the version
      return res.end(asset.data);
    }
    const [configRow, versions, state, missions] = await Promise.all([
      store.getAsset('config'), store.assetVersions(), store.getState(), store.listMissions(Math.floor((Date.now() - KEEP_DAYS * DAY) / 1000)),
    ]);
    if (!configRow) return send(res, 503, { error: 'Floor plan data has not been uploaded.' });
    const config = JSON.parse(configRow.data.toString('utf8'));
    const sprites = {};
    for (const [name, version] of Object.entries(versions)) if (name.startsWith('sprite-')) sprites[name.slice(7)] = `/api/robots?asset=${name}&v=${version}`;
    return send(res, 200, {
      plan: { widthM: config.plan.widthM, heightM: config.plan.heightM, image: `/api/robots?asset=floorplan&v=${versions.floorplan}` },
      sprites,
      robots: config.robots.map((r) => ({ id: r.id, name: (state.names && state.names[r.id]) || r.name, dock: r.dock })),
      missions,
      syncedAt: state.lastSyncAt || 0,
    });
  } catch (error) {
    console.error('[robots]', error.message);
    return send(res, 500, { error: 'The cleaning map could not be loaded.' });
  }
};
