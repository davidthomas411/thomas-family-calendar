// Read-only local preview: use the real calendar handler and existing production
// records. Writes stay disabled until running on the configured deployment.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const calendar = require('../api/calendar');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.png': 'image/png' };
http.createServer(async (req, res) => {
  try {
    if (req.method !== 'GET') { res.writeHead(405); res.end('Local preview is read-only.'); return; }
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/calendar') { await calendar(req, res); return; }
    if (url.pathname === '/api/robots') {
      // Recorded robot data and the private floor plan live outside the deployed app (relay/, git-ignored).
      const relay = path.resolve(root, '..', 'relay');
      const asset = url.searchParams.get('asset') || '', sprite = /^sprite-([a-z0-9_]+)$/.exec(asset);
      const file = asset === 'floorplan' ? path.join(relay, 'plan', 'floorplan.jpg') : asset === 'sheets' ? path.join(relay, 'plan', 'sprites', 'sheets.json') : sprite ? path.join(relay, 'plan', 'sprites', `${sprite[1]}.png`) : path.join(relay, 'recordings', 'robots.json');
      if (!fs.existsSync(file)) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"No recorded robot data."}'); return; }
      if (!asset && fs.existsSync(path.join(relay, 'plan', 'robot_config.json'))) {      // add the walkable-floor grid, as the real API does
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        data.walk = require('../lib/robot-placement').walkGrid(JSON.parse(fs.readFileSync(path.join(relay, 'plan', 'robot_config.json'), 'utf8')));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); return;
      }
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/json', 'Cache-Control': 'no-store' }); fs.createReadStream(file).pipe(res); return;
    }
    if (['/api/events', '/api/todos', '/api/calendar-settings'].includes(url.pathname)) {
      const upstream = await fetch(`https://thomas-family-calendar-two.vercel.app${url.pathname}`, { signal: AbortSignal.timeout(15000) });
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' }); res.end(await upstream.text()); return;
    }
    const target = path.resolve(root, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!target.startsWith(root + path.sep) || url.pathname.includes('/lib/') || url.pathname.includes('/api/') || path.basename(target).startsWith('.')) { res.writeHead(404); res.end(); return; }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': types[path.extname(target)] || 'application/octet-stream' }); fs.createReadStream(target).pipe(res);
  } catch { res.writeHead(502); res.end('Preview could not reach the data source.'); }
}).listen(Number(process.env.PORT) || 8765, '127.0.0.1', () => console.log(`Local: http://127.0.0.1:${Number(process.env.PORT) || 8765}`));
