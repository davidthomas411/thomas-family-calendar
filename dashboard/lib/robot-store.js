// Storage for the cleaning map in Vercel Blob (the app's existing store; no database needed).
//   robots/missions/<time>.json   every stored run, placed on the floor plan (newest file wins)
//   robots/state/<time>.json      sync bookkeeping (last sync, robot names, last error)
//   robots/assets/<time>.json     index of the images: name -> URL, type, version
//   robots/files/<name>.<ext>     floor plan, sprites, placement config (random suffix in the name)
// Blob URLs are public but unguessable (random suffix); the function serves the bytes itself after checking
// the family sign-in, so the URLs never reach a browser. The assets index lists the current URL per asset.
const PREFIX = 'robots/';

const createStore = (blob = null) => {
  const lib = async () => blob || import('@vercel/blob');
  // Blob URLs are cached by the CDN for at least a minute, so a JSON document is never overwritten in place:
  // each write goes to a new name under robots/<doc>/ and a read lists that folder and takes the newest.
  const newest = async (doc) => {
    const { list } = await lib();
    const { blobs } = await list({ prefix: `${PREFIX}${doc}/`, limit: 1000 });
    return blobs.filter((b) => b.pathname.endsWith('.json')).sort((x, y) => new Date(y.uploadedAt) - new Date(x.uploadedAt) || y.pathname.localeCompare(x.pathname));
  };
  const readJson = async (doc, fallback) => {
    const [head] = await newest(doc);
    if (!head) return fallback;
    const response = await fetch(head.url, { cache: 'no-store' });
    return response.ok ? response.json() : fallback;
  };
  const writeJson = async (doc, value) => {
    const { put, del } = await lib();
    const stamp = String(Date.now()).padStart(14, '0');
    const written = await put(`${PREFIX}${doc}/${stamp}.json`, JSON.stringify(value), { access: 'public', addRandomSuffix: true, contentType: 'application/json' });
    const old = (await newest(doc)).filter((b) => b.url !== written.url);
    if (old.length) await del(old.map((b) => b.url)).catch(() => {});
  };
  let missions = null;
  const loadMissions = async () => { if (!missions) missions = await readJson('missions', []); return missions; };
  return {
    async knownMissionIds() { return new Set((await loadMissions()).map((m) => m.id)); },
    async saveMission(m) {
      const all = await loadMissions();
      const i = all.findIndex((x) => x.id === m.id);
      if (i >= 0) all[i] = m; else all.push(m);
      all.sort((a, b) => b.start - a.start);
      await writeJson('missions', all);
    },
    async listMissions(sinceSeconds) { return (await loadMissions()).filter((m) => m.start > sinceSeconds); },
    async getState() { return readJson('state', {}); },
    async setState(patch) { await writeJson('state', { ...(await this.getState()), ...patch }); },
    async assetIndex() { return readJson('assets', {}); },
    // Read one asset's bytes and content type (null if missing).
    async getAsset(name) {
      const entry = (await this.assetIndex())[name];
      if (!entry) return null;
      const response = await fetch(entry.url, { cache: 'no-store' });
      if (!response.ok) return null;
      return { content_type: entry.contentType, version: entry.version, data: Buffer.from(await response.arrayBuffer()) };
    },
    async assetVersions() { return Object.fromEntries(Object.entries(await this.assetIndex()).map(([n, e]) => [n, e.version])); },
    // Upload an asset under a new unguessable URL, point the index at it, and delete the previous blob.
    async putAsset(name, contentType, data, version) {
      const { put, del } = await lib();
      const ext = contentType === 'image/jpeg' ? 'jpg' : contentType === 'image/png' ? 'png' : 'json';
      const result = await put(`${PREFIX}files/${name}.${ext}`, data, { access: 'public', addRandomSuffix: true, contentType, cacheControlMaxAge: 31536000 });
      const index = await this.assetIndex(), old = index[name];
      index[name] = { url: result.url, contentType, version };
      await writeJson('assets', index);
      if (old && old.url !== result.url) await del(old.url).catch(() => {});
      return index[name];
    },
  };
};

module.exports = { createStore, PREFIX };
