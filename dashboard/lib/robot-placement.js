// Place a robot's cleaned-area cells (from an iRobot map) on the house floor plan.
// Config (built from the 3D scan, stored privately): a floor score grid in plan metres,
// the Roomba's dock and heading, and one fixed transform for the Braava's map frame.
// Output cells are centimetres on the plan image: u = right, v = down.

const decodeGrid = (grid) => {
  const bytes = Buffer.from(grid.data, 'base64'), values = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) values[i] = bytes[i] === 255 ? -2 : bytes[i] / 250;   // 255 = outside the house
  return { ...grid, values };
};
// Score of one plan point: 1 = open floor well clear of furniture, 0 = against an obstacle, -2 = outside.
const cellScore = (g, x, y) => {
  const i = Math.floor((x - g.x0) / g.res), j = Math.floor((y - g.y0) / g.res);
  return i < 0 || j < 0 || i >= g.rows || j >= g.cols ? -2 : g.values[i * g.cols + j];
};
const coverageOf = (umf) => {
  const map = umf && umf.maps && umf.maps[0];
  if (!map) return null;
  const layer = (map.layers || []).find((l) => l.layer_type === 'coverage');
  const coords = (layer && layer.geometry && layer.geometry.coordinates) || [];
  const points = new Float64Array(coords.length * 2);
  coords.forEach(([x, y], i) => { points[2 * i] = x; points[2 * i + 1] = y; });
  const poses = Object.fromEntries((map.poses2d || []).map((q) => [q.id, q]));
  const dockId = map.typed_poses && map.typed_poses.dock_poses && map.typed_poses.dock_poses.geometry.ids[0];
  const dock = dockId && poses[dockId] ? { at: poses[dockId].coordinates, ori: poses[dockId].ori_rad } : null;
  return { points, resolution: map.map_header.resolution, orientation: map.map_header.robot_orientation_rad, dock };
};
// Best rotation/scale/shift of `points` about `origin` (robot frame) when `origin` sits at `dock` (plan metres).
const anchoredFit = (points, origin, dock, thetas, scales, shifts, grid) => {
  const n = points.length / 2, stride = Math.max(1, Math.floor(n / 1200));
  let best = { score: -9 };
  for (const theta of thetas) {
    const c = Math.cos(theta * Math.PI / 180), s = Math.sin(theta * Math.PI / 180);
    for (const scale of scales) for (const dx of shifts) for (const dy of shifts) {
      let total = 0, count = 0;
      for (let k = 0; k < n; k += stride) {
        const x = points[2 * k] - origin[0], y = points[2 * k + 1] - origin[1];
        total += cellScore(grid, (c * x - s * y) * scale + dock[0] + dx, (s * x + c * y) * scale + dock[1] + dy); count += 1;
      }
      const score = count ? total / count : -2;
      if (score > best.score) best = { score, theta, scale, dx, dy };
    }
  }
  return best;
};
const range = (from, to, step) => { const out = []; for (let v = from; v <= to + 1e-9; v += step) out.push(Math.round(v * 1000) / 1000); return out; };

// The Braava keeps one frame per saved map, but a map can be re-saved turned around, so each run is first
// re-anchored on its own dock (position and heading) into the frame its fit was made in.
const braavaFitFor = (config, pmapId) => {
  const fits = config.braavaFits || (config.braava ? [config.braava] : []);
  return fits.find((f) => f.pmapId && f.pmapId === pmapId) || fits[fits.length - 1];       // unknown map: newest fit
};
const placeMission = (robot, umf, config, grid = decodeGrid(config.grid), pmapId = null) => {
  const cov = coverageOf(umf);
  if (!cov || !cov.points.length) return { cells: [], cell: 0.1 };
  const { points } = cov, n = points.length / 2, cells = new Array(n * 2);
  const toPlan = (i, x, y) => { cells[2 * i] = Math.round((config.plan.y1 - y) * 100); cells[2 * i + 1] = Math.round((config.plan.x1 - x) * 100); };
  if (robot === 'roomba') {
    const r = config.roomba, guess = r.heading - cov.orientation * 180 / Math.PI;
    const fit = anchoredFit(points, [0, 0], r.dock, range(-14, 14, 1).map((d) => guess + d), [r.scale], range(-0.2, 0.2, 0.1), grid);
    const c = Math.cos(fit.theta * Math.PI / 180), s = Math.sin(fit.theta * Math.PI / 180);
    for (let i = 0; i < n; i += 1) {
      const x = points[2 * i], y = points[2 * i + 1];
      toPlan(i, (c * x - s * y) * fit.scale + r.dock[0] + fit.dx, (s * x + c * y) * fit.scale + r.dock[1] + fit.dy);
    }
    return { cells, cell: Math.round(cov.resolution * r.scale * 1000) / 1000, fit: Math.round(fit.score * 100) / 100 };
  }
  const b = braavaFitFor(config, pmapId), c = Math.cos(b.theta * Math.PI / 180), s = Math.sin(b.theta * Math.PI / 180);
  const useDock = cov.dock && typeof b.dockOri === 'number';
  const origin = useDock ? cov.dock.at : b.dockRobot, turn = useDock ? b.dockOri - cov.dock.ori : 0;
  const ct = Math.cos(turn), st = Math.sin(turn);
  for (let i = 0; i < n; i += 1) {
    const px = points[2 * i] - origin[0], py = points[2 * i + 1] - origin[1];
    const x = (ct * px - st * py) * b.sx, y = (st * px + ct * py) * b.sy;           // into the fit's frame, then its stretch
    toPlan(i, c * x - s * y + b.t[0], s * x + c * y + b.t[1]);
  }
  // sanity check: a run that mostly lands outside the house was placed with the wrong fit (a map we have no fit for)
  let inside = 0;
  for (let i = 0; i < n; i += 1) if (cellScore(grid, config.plan.x1 - cells[2 * i + 1] / 100, config.plan.y1 - cells[2 * i] / 100) > -1) inside += 1;
  const share = n ? inside / n : 1;
  if (share < 0.9) return { cells: [], cell: 0.1, unplaced: true, inside: Math.round(share * 100) / 100 };
  return { cells, cell: Math.round(cov.resolution * Math.max(b.sx, b.sy) * 1000) / 1000, inside: Math.round(share * 100) / 100 };
};

// Walkable floor for the replay's animals, on the plan image in `cellCm` squares (row = down, col = right):
// open floor at least ~7 cm clear of anything solid, keeping only the largest connected piece (no pockets under furniture).
const walkGrid = (config, { cellCm = 10, threshold = 0.5 } = {}, grid = decodeGrid(config.grid)) => {
  const cols = Math.round(config.plan.widthM * 100 / cellCm), rows = Math.round(config.plan.heightM * 100 / cellCm);
  const open = new Uint8Array(cols * rows);
  for (let r = 0; r < rows; r += 1) for (let c = 0; c < cols; c += 1) {
    const x = config.plan.x1 - (r + 0.5) * cellCm / 100, y = config.plan.y1 - (c + 0.5) * cellCm / 100;
    open[r * cols + c] = cellScore(grid, x, y) >= threshold ? 1 : 0;
  }
  // largest 8-connected component
  const label = new Int32Array(cols * rows), sizes = [0];
  for (let start = 0; start < open.length; start += 1) {
    if (!open[start] || label[start]) continue;
    const id = sizes.length, stack = [start]; label[start] = id; let n = 0;
    while (stack.length) {
      const k = stack.pop(); n += 1; const r = Math.floor(k / cols), c = k % cols;
      for (let dr = -1; dr <= 1; dr += 1) for (let dc = -1; dc <= 1; dc += 1) {
        const rr = r + dr, cc = c + dc;
        if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue;
        const kk = rr * cols + cc;
        if (open[kk] && !label[kk]) { label[kk] = id; stack.push(kk); }
      }
    }
    sizes.push(n);
  }
  const keep = sizes.indexOf(Math.max(...sizes));
  const bits = Buffer.alloc(Math.ceil(cols * rows / 8));
  for (let k = 0; k < open.length; k += 1) if (label[k] === keep && keep > 0) bits[k >> 3] |= 1 << (k & 7);
  return { cell: cellCm, cols, rows, data: bits.toString('base64') };
};

module.exports = { braavaFitFor, decodeGrid, cellScore, coverageOf, anchoredFit, placeMission, walkGrid };
