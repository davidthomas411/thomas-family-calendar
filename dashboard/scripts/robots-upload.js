// One-time (and after re-rendering): upload the private cleaning-map files to the app's Vercel Blob store.
//   BLOB_READ_WRITE_TOKEN=... node scripts/robots-upload.js [path to relay folder]
// Uploads the floor plan render, avatar sprites, placement config, and any runs already processed locally
// (relay/recordings/robots.json) so the daily sync does not have to backfill months of history.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createStore } = require('../lib/robot-store');
const relay = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'relay'));
if (!process.env.BLOB_READ_WRITE_TOKEN) { console.error('Set BLOB_READ_WRITE_TOKEN first (Vercel project, Settings, Environment Variables).'); process.exit(1); }
const files = [['floorplan', 'image/jpeg', path.join(relay, 'plan', 'floorplan.jpg')], ['config', 'application/json', path.join(relay, 'plan', 'robot_config.json')]];
const spriteDir = path.join(relay, 'plan', 'sprites');
if (fs.existsSync(path.join(spriteDir, 'sheets.json'))) files.push(['sheets', 'application/json', path.join(spriteDir, 'sheets.json')]);
for (const f of fs.existsSync(spriteDir) ? fs.readdirSync(spriteDir) : []) if (/^[a-z0-9_]+\.png$/.test(f)) files.push([`sprite-${f.slice(0, -4)}`, 'image/png', path.join(spriteDir, f)]);
(async () => {
  const store = createStore();
  const versions = await store.assetVersions();
  for (const [name, type, file] of files) {
    if (!fs.existsSync(file)) { console.log(`skip ${name}: ${file} not found`); continue; }
    const data = fs.readFileSync(file), version = crypto.createHash('sha256').update(data).digest('hex').slice(0, 12);
    if (versions[name] === version) { console.log(`unchanged ${name}`); continue; }
    await store.putAsset(name, type, data, version);
    console.log(`uploaded ${name} (${Math.round(data.length / 1024)} KB)`);
  }
  const runs = path.join(relay, 'recordings', 'robots.json');
  if (fs.existsSync(runs)) {
    const { missions } = JSON.parse(fs.readFileSync(runs, 'utf8'));
    const known = await store.knownMissionIds();
    let added = 0;
    for (const m of missions) if (!known.has(m.id)) { await store.saveMission(m); added += 1; }
    console.log(`added ${added} of ${missions.length} locally processed runs (${known.size} were already stored)`);
  }
})().catch((e) => { console.error('Upload failed:', e.message); process.exit(1); });
