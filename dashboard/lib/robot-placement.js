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
  return { points, resolution: map.map_header.resolution, orientation: map.map_header.robot_orientation_rad };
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

const placeMission = (robot, umf, config, grid = decodeGrid(config.grid)) => {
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
  const b = config.braava, c = Math.cos(b.theta * Math.PI / 180), s = Math.sin(b.theta * Math.PI / 180);
  for (let i = 0; i < n; i += 1) {
    const x = (points[2 * i] - b.dockRobot[0]) * b.sx, y = (points[2 * i + 1] - b.dockRobot[1]) * b.sy;
    toPlan(i, c * x - s * y + b.t[0], s * x + c * y + b.t[1]);
  }
  return { cells, cell: Math.round(cov.resolution * Math.max(b.sx, b.sy) * 1000) / 1000 };
};

module.exports = { decodeGrid, cellScore, coverageOf, anchoredFit, placeMission };
