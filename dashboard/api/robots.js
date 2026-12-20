// Cleaning map data, stored in Vercel Blob (see lib/robot-store.js). Family sign-in required for everything
// (the floor plan shows the inside of the house).
//   GET  /api/robots                    runs from the last 120 days, plus plan and sprite URLs
//   GET  /api/robots?asset=floorplan    private images (floor plan, avatars)
//   GET  /api/robots?sync=1             daily Vercel cron (Authorization: Bearer CRON_SECRET)
//   POST /api/robots?sync=1             signed-in family member; at most once every 2 hours
const crypto = require('crypto');
const { verifyToken } = require('../lib/auth');
const { createClient } = require('../lib/irobot');
const { syncRobots } = require('../lib/robot-sync');
const { walkGrid } = require('../lib/robot-placement');
const { createStore } = require('../lib/robot-store');

const DAY = 86400000, KEEP_DAYS = 120, SYNC_GAP_MS = 2 * 60 * 60 * 1000;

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

  if (!process.env.BLOB_READ_WRITE_TOKEN) return send(res, 503, { error: 'Storage is not configured.' });
  const store = createStore();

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
      if (!/^(floorplan|sheets|sprite-[a-z0-9_]+)$/.test(assetName)) return send(res, 404, { error: 'Not found' });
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
    const config = JSON.parse(configRow.data.toString('utf8'));   // placement config, uploaded with scripts/robots-upload.js
    const sprites = {};
    for (const [name, version] of Object.entries(versions)) if (name.startsWith('sprite-')) sprites[name.slice(7)] = `/api/robots?asset=${name}&v=${version}`;
    let sheets = null;                                                   // sprite-sheet manifest: which frames of each sheet make up each clip
    if (versions.sheets) { const row = await store.getAsset('sheets'); if (row) { try { sheets = JSON.parse(row.data.toString('utf8')); } catch (error) { sheets = null; } } }
    return send(res, 200, {
      plan: { widthM: config.plan.widthM, heightM: config.plan.heightM, image: `/api/robots?asset=floorplan&v=${versions.floorplan}` },
      sprites,
      sheets,
      walk: walkGrid(config),                                            // where the replay's animals may walk
      robots: config.robots.map((r) => ({ id: r.id, name: (state.names && state.names[r.id]) || r.name, dock: r.dock })),
      missions,
      syncedAt: state.lastSyncAt || 0,
    });
  } catch (error) {
    console.error('[robots]', error.message);
    return send(res, 500, { error: 'The cleaning map could not be loaded.' });
  }
};
