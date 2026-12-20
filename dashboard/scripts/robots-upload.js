// One-time (and after re-rendering): upload the private cleaning-map files to the app's database.
//   DATABASE_URL=... node scripts/robots-upload.js [path to relay folder]
// Uploads the floor plan render, avatar sprites, placement config, and any runs already processed
// locally (relay/recordings/robots.json), so the cron does not have to backfill months of history.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const relay = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'relay'));
if (!process.env.DATABASE_URL && !process.env.POSTGRES_URL) { console.error('Set DATABASE_URL first (Vercel project, Settings, Environment Variables).'); process.exit(1); }
const { pool } = require('../lib/db');
const handlerSchema = fs.readFileSync(path.join(__dirname, '..', 'api', 'robots.js'), 'utf8').match(/const SCHEMA = `([\s\S]*?)`;/)[1];
const files = [['floorplan', 'image/jpeg', path.join(relay, 'plan', 'floorplan.jpg')], ['config', 'application/json', path.join(relay, 'plan', 'robot_config.json')]];
const spriteDir = path.join(relay, 'plan', 'sprites');
for (const f of fs.existsSync(spriteDir) ? fs.readdirSync(spriteDir) : []) if (/^[a-z0-9_]+\.png$/.test(f)) files.push([`sprite-${f.slice(0, -4)}`, 'image/png', path.join(spriteDir, f)]);
(async () => {
  await pool.query(handlerSchema);
  for (const [name, type, file] of files) {
    if (!fs.existsSync(file)) { console.log(`skip ${name}: ${file} not found`); continue; }
    const data = fs.readFileSync(file), version = crypto.createHash('sha256').update(data).digest('hex').slice(0, 12);
    await pool.query(`INSERT INTO robot_assets (name, content_type, version, data) VALUES ($1, $2, $3, $4)
      ON CONFLICT (name) DO UPDATE SET content_type = EXCLUDED.content_type, version = EXCLUDED.version, data = EXCLUDED.data, updated_at = NOW()`, [name, type, version, data]);
    console.log(`uploaded ${name} (${Math.round(data.length / 1024)} KB)`);
  }
  const runs = path.join(relay, 'recordings', 'robots.json');
  if (fs.existsSync(runs)) {
    const { missions } = JSON.parse(fs.readFileSync(runs, 'utf8'));
    for (const m of missions) await pool.query(`INSERT INTO robot_missions (id, robot, start_time, data) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`, [m.id, m.robot, m.start, JSON.stringify(m)]);
    console.log(`added up to ${missions.length} runs already processed locally`);
  }
  await pool.end();
})().catch((e) => { console.error('Upload failed:', e.message); process.exit(1); });
