// Fetch finished cleaning runs from the iRobot cloud and store each one, placed on the floor plan.
const { decodeGrid, placeMission } = require('./robot-placement');

const kindOf = (sku = '') => (/^m/i.test(sku) ? 'braava' : /^[ijrs]\d/i.test(sku) ? 'roomba' : null);
const historyPath = (blid, appId) => `/v1/${blid}/missionhistory?app_id=${encodeURIComponent(appId)}`
  + '&filterType=omit_quickly_canceled_not_scheduled&supportedDoneCodes=dndEnd,returnHomeEnd';

// store: { knownMissionIds(), saveMission(record), setState(patch) }. Stops starting new downloads after budgetMs.
const syncRobots = async ({ client, store, config, now = Date.now(), budgetMs = 7000, retryDays = 2 }) => {
  const started = Date.now(), grid = decodeGrid(config.grid);
  const session = await client.login();
  const known = await store.knownMissionIds();
  const names = {}; let added = 0, pending = 0;
  for (const [blid, info] of Object.entries(session.robots)) {
    const robot = kindOf(info.sku);
    if (!robot || !config[robot]) continue;
    names[robot] = info.name;
    const history = await client.getJson(session, historyPath(blid, client.appId));
    for (const h of [...(Array.isArray(history) ? history : [])].sort((a, b) => b.startTime - a.startTime)) {
      if (!h.missionId || known.has(h.missionId)) continue;
      if (Date.now() - started > budgetMs) { pending += 1; continue; }
      const record = { id: h.missionId, robot, start: h.startTime, durationM: h.durationM ?? null, runM: h.runM ?? null,
        done: h.done ?? null, sqft: h.sqft ?? null, cells: [], cell: 0.1 };
      const [pmapId, version] = Object.entries((h.pmaps || [])[0] || {})[0] || [];
      if (pmapId) {
        const umf = await client.getJson(session, `/v1/${blid}/pmaps/${encodeURIComponent(pmapId)}/versions/${encodeURIComponent(version)}/umf?activeDetails=2`, { allowMissing: true });
        if (umf) Object.assign(record, placeMission(robot, umf, config, grid, pmapId), { pmapId });
        else if (now / 1000 - h.startTime < retryDays * 86400) { pending += 1; continue; }   // map may not be uploaded yet: try again later
      }
      await store.saveMission(record); known.add(record.id); added += 1;
    }
  }
  await store.setState({ lastSyncAt: now, names, pending, lastError: null });
  return { added, pending };
};

module.exports = { syncRobots, kindOf };
