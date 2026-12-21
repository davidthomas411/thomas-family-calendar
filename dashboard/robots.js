// Cleaning map: where the Roomba and Braava jet cleaned, drawn on the house floor plan.
// Data comes from /api/robots: one record per finished run, cleaned cells in floor-plan centimetres.
(() => {
  const HASH = '#robots';
  const COLORS = { roomba: '#3b82f6', braava: '#22c55e' };
  const OUTCOMES = { ok: 'Finished', stuck: 'Got stuck', cncl: 'Cancelled', full: 'Bin full', empty: 'Tank empty', bat: 'Battery ran out' };
  const dayKey = (seconds) => {
    const d = new Date(seconds * 1000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  // Runs grouped by local calendar day, newest day first.
  const groupByDay = (missions) => {
    const days = new Map();
    [...missions].sort((a, b) => b.start - a.start).forEach((m) => {
      const key = dayKey(m.start);
      if (!days.has(key)) days.set(key, []);
      days.get(key).push(m);
    });
    return [...days].map(([day, runs]) => ({ day, runs }));
  };
  // Runs that fall in the `span` days ending on `day` (inclusive).
  const runsInRange = (missions, day, span) => {
    const end = new Date(`${day}T23:59:59`).getTime() / 1000;
    const start = end - span * 86400;
    return missions.filter((m) => m.start > start && m.start <= end);
  };
  const REPLAY_MIN_CELLS = 200;                                          // a run smaller than this is too short to replay
  const replayable = (m) => m.cells.length > REPLAY_MIN_CELLS;
  // The day to open on: the newest day with a run worth replaying, else the newest day.
  const firstReplayableDay = (days) => Math.max(0, days.findIndex((d) => d.runs.some(replayable)));
  const describe = (m, names) => {
    const time = new Date(m.start * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const parts = [`${names[m.robot] || m.robot} · ${time}`, OUTCOMES[m.done] || m.done || ''];
    if (m.runM) parts.push(`${m.runM} min cleaning`);
    if (m.sqft) parts.push(`${m.sqft} sq ft`);
    if (m.unplaced) parts.push('map not placed');
    else if (!m.cells.length) parts.push('no map saved');
    else if (!replayable(m)) parts.push('too short to replay');
    else if (typeof m.fit === 'number' && m.fit < 0.7) parts.push('placement uncertain');
    return parts.filter(Boolean).join(' · ');
  };

  // ---- Replay -------------------------------------------------------------------------------
  // The robots report where they cleaned, not the path they took. For the replay we invent a
  // plausible route: start at the dock and keep driving to the nearest patch not yet visited.
  const planRoute = (cells, dock, grid = 30) => {
    const index = new Map(), points = [], owner = new Int32Array(cells.length / 2);
    for (let i = 0; i < cells.length; i += 2) {
      const key = `${Math.round(cells[i] / grid)},${Math.round(cells[i + 1] / grid)}`;
      if (!index.has(key)) { index.set(key, points.length); points.push([Math.round(cells[i] / grid) * grid, Math.round(cells[i + 1] / grid) * grid]); }
      owner[i / 2] = index.get(key);
    }
    const used = new Uint8Array(points.length), rank = new Int32Array(points.length), route = [[dock[0] * 100, dock[1] * 100]];
    let [x, y] = route[0];
    for (let step = 0; step < points.length; step += 1) {
      let best = -1, bestDistance = Infinity;
      for (let j = 0; j < points.length; j += 1) {
        if (used[j]) continue;
        const d = (points[j][0] - x) ** 2 + (points[j][1] - y) ** 2;
        if (d < bestDistance) { bestDistance = d; best = j; }
      }
      used[best] = 1; rank[best] = step + 1; [x, y] = points[best]; route.push(points[best]);
    }
    route.push(route[0]);                                              // drive home at the end
    return { route, reveal: owner.map((o) => rank[o]) };               // reveal[i]: route step at which fine cell i gets cleaned
  };
  // ---- Walkable floor ------------------------------------------------------------------------
  // A grid of open floor from the 3D scan (walls and furniture excluded). The animals and the robot steer along
  // A* paths over it, smoothed by line of sight, and a step that would enter a blocked cell is refused.
  const createNav = (walk) => {
    if (!walk || !walk.data) return null;
    const { cell, cols, rows } = walk;
    const bytes = typeof atob === 'function' ? Uint8Array.from(atob(walk.data), (ch) => ch.charCodeAt(0)) : Uint8Array.from(Buffer.from(walk.data, 'base64'));
    const raw = (c, r) => c >= 0 && r >= 0 && c < cols && r < rows && ((bytes[(r * cols + c) >> 3] >> ((r * cols + c) & 7)) & 1) === 1;
    // keep only the largest piece of floor that is connected the way paths move (8 neighbours, no squeezing
    // diagonally past a corner), so every spot an animal is sent to can actually be reached
    const ok = new Uint8Array(cols * rows);
    {
      const label = new Int32Array(cols * rows); let best = 0, bestSize = 0;
      for (let k0 = 0; k0 < cols * rows; k0 += 1) {
        if (label[k0] || !raw(k0 % cols, Math.floor(k0 / cols))) continue;
        const id = k0 + 1, stack = [k0]; label[k0] = id; let n = 0;
        while (stack.length) {
          const k = stack.pop(), c = k % cols, r = Math.floor(k / cols); n += 1;
          for (let dr = -1; dr <= 1; dr += 1) for (let dc = -1; dc <= 1; dc += 1) {
            if ((!dr && !dc) || !raw(c + dc, r + dr) || (dc && dr && (!raw(c + dc, r) || !raw(c, r + dr)))) continue;
            const kk = (r + dr) * cols + c + dc;
            if (!label[kk]) { label[kk] = id; stack.push(kk); }
          }
        }
        if (n > bestSize) { bestSize = n; best = id; }
      }
      for (let k = 0; k < cols * rows; k += 1) ok[k] = label[k] === best ? 1 : 0;
    }
    const open = (c, r) => c >= 0 && r >= 0 && c < cols && r < rows && ok[r * cols + c] === 1;
    const cellOf = (p) => [Math.floor(p.x / cell), Math.floor(p.y / cell)];
    const centre = (c, r) => ({ x: (c + 0.5) * cell, y: (r + 0.5) * cell });
    const walkable = (p) => { const [c, r] = cellOf(p); return open(c, r); };
    // nearest open cell centre (spiral search), or the point itself when it is already on open floor
    const nearest = (p) => {
      if (walkable(p)) return { x: p.x, y: p.y };
      const [c0, r0] = cellOf(p);
      for (let ring = 1; ring < Math.max(cols, rows); ring += 1) {
        let best = null, bestD = Infinity;
        for (let dc = -ring; dc <= ring; dc += 1) for (let dr = -ring; dr <= ring; dr += 1) {
          if (Math.max(Math.abs(dc), Math.abs(dr)) !== ring || !open(c0 + dc, r0 + dr)) continue;
          const q = centre(c0 + dc, r0 + dr), d = (q.x - p.x) ** 2 + (q.y - p.y) ** 2;
          if (d < bestD) { bestD = d; best = q; }
        }
        if (best) return best;
      }
      return { x: p.x, y: p.y };
    };
    // straight line stays on open floor: exact walk through every cell the segment touches
    // (Amanatides-Woo traversal; passing exactly through a corner needs both side cells open)
    const clear = (a, b) => {
      const x0 = a.x / cell, y0 = a.y / cell, x1 = b.x / cell, y1 = b.y / cell, dx = x1 - x0, dy = y1 - y0;
      let c = Math.floor(x0), r = Math.floor(y0);
      const ec = Math.floor(x1), er = Math.floor(y1), sc = Math.sign(dx), sr = Math.sign(dy);
      const tdx = dx ? Math.abs(1 / dx) : Infinity, tdy = dy ? Math.abs(1 / dy) : Infinity;
      let tx = dx ? (sc > 0 ? c + 1 - x0 : x0 - c) * tdx : Infinity, ty = dy ? (sr > 0 ? r + 1 - y0 : y0 - r) * tdy : Infinity;
      for (let guard = 0; guard < 4 * (cols + rows); guard += 1) {
        if (!open(c, r)) return false;
        if ((c === ec && r === er) || Math.min(tx, ty) >= 1 - 1e-9) return true;   // reached the end (possibly on a cell edge)
        if (Math.abs(tx - ty) < 1e-9) {
          if (!open(c + sc, r) || !open(c, r + sr)) return false;
          c += sc; r += sr; tx += tdx; ty += tdy;
        } else if (tx < ty) { c += sc; tx += tdx; } else { r += sr; ty += tdy; }
        if (tx > 1 + tdx && ty > 1 + tdy) return open(ec, er);
      }
      return open(ec, er);
    };
    // A* over 8-connected cells (no cutting corners), returns cell-centre waypoints ending at `b`
    const path = (a, b) => {
      const [sc, sr] = cellOf(nearest(a)), [gc, gr] = cellOf(b), start = sr * cols + sc, goal = gr * cols + gc;
      if (start === goal) return [b];
      const g = new Float32Array(cols * rows).fill(Infinity), from = new Int32Array(cols * rows).fill(-1), closed = new Uint8Array(cols * rows);
      const heap = [], push = (k, f) => { heap.push([f, k]); let i = heap.length - 1; while (i) { const j = (i - 1) >> 1; if (heap[j][0] <= heap[i][0]) break; [heap[i], heap[j]] = [heap[j], heap[i]]; i = j; } };
      const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[i], heap[m]] = [heap[m], heap[i]]; i = m; } } return top; };
      const h = (k) => { const c = k % cols, r = Math.floor(k / cols), dc = Math.abs(c - gc), dr = Math.abs(r - gr); return Math.max(dc, dr) + 0.414 * Math.min(dc, dr); };
      g[start] = 0; push(start, h(start));
      while (heap.length) {
        const [, k] = pop();
        if (closed[k]) continue; closed[k] = 1;
        if (k === goal) break;
        const c = k % cols, r = Math.floor(k / cols);
        for (let dr = -1; dr <= 1; dr += 1) for (let dc = -1; dc <= 1; dc += 1) {
          if (!dr && !dc) continue;
          const cc = c + dc, rr = r + dr;
          if (!open(cc, rr) || (dc && dr && (!open(c + dc, r) || !open(c, r + dr)))) continue;
          const kk = rr * cols + cc, cost = g[k] + (dc && dr ? 1.414 : 1);
          if (cost < g[kk]) { g[kk] = cost; from[kk] = k; push(kk, cost + h(kk)); }
        }
      }
      if (from[goal] < 0) return [b];
      const out = []; for (let k = goal; k !== start && k >= 0; k = from[k]) out.push(centre(k % cols, Math.floor(k / cols)));
      out.reverse(); out[out.length - 1] = b;
      return out;
    };
    // where to head now on the way to `target`: straight there if the way is clear, else along a cached path
    const waypoint = (who, target) => {
      const goal = nearest(target);
      if (clear(who, goal)) { who.navPath = null; return goal; }
      const key = cellOf(goal).join();
      const pull = () => {                                                 // string-pull: skip corners already in sight
        while (who.navPath.length > 1 && clear(who, who.navPath[1])) who.navPath.shift();
        if (who.navPath.length > 1 && Math.hypot(who.navPath[0].x - who.x, who.navPath[0].y - who.y) < cell * 0.6 && clear(who, who.navPath[1])) who.navPath.shift();
      };
      if (!who.navPath || who.navKey !== key || !who.navPath.length) { who.navPath = path(who, goal); who.navKey = key; }
      pull();
      if (!clear(who, who.navPath[0])) {                                   // drifted off the path: re-plan from here
        who.navPath = path(who, goal); pull();
        if (!clear(who, who.navPath[0])) {
          const [c, r] = cellOf(who);
          if (open(c, r)) return centre(c, r);                             // step back to the middle of this cell first
        }
      }
      return who.navPath[0] || goal;
    };
    // refuse a step into a blocked cell; slide along the wall when one axis is still free
    const constrain = (who, prev) => {
      if (!walkable(prev) || clear(prev, who)) return;                    // the whole step is on open floor (or it is escaping an obstacle)
      const alongX = { x: who.x, y: prev.y }, alongY = { x: prev.x, y: who.y };
      if (clear(prev, alongX)) { who.y = prev.y; return; }                // slide along the wall
      if (clear(prev, alongY)) { who.x = prev.x; return; }
      who.x = prev.x; who.y = prev.y;
    };
    return { walkable, nearest, clear, path, waypoint, constrain };
  };

  // ---- Animal motion -----------------------------------------------------------------------
  // Built like game-animal locomotion: an animal turns before it moves, accelerates and brakes instead of
  // jumping to speed, bobs with a gait tied to the distance it has covered, squashes before a leap and
  // stretches during it, and its head tracks what it is watching. Behaviour is a small state machine
  // with real pauses (a stalking cat freezes; a dog circles before it flops).
  const TAU = Math.PI * 2;
  const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const angleTo = (a, b) => Math.atan2(b.y - a.y, b.x - a.x);
  // The robot's own motion: a steady drive straight at the next patch (it is a machine, not an animal).
  const moveToward = (who, target, step) => {
    const dx = target.x - who.x, dy = target.y - who.y, d = Math.hypot(dx, dy);
    if (d < 1) return true;
    const move = Math.min(step, d);
    who.x += dx / d * move; who.y += dy / d * move; who.heading = Math.atan2(dy, dx);
    return d <= step;
  };
  const approach = (v, target, rate, dt) => v + Math.sign(target - v) * Math.min(Math.abs(target - v), rate * dt);
  // Turn toward `want` at a limited rate; returns how far off the heading still is (radians, unsigned).
  const turnToward = (a, want, rate, dt) => {
    const d = wrap(want - a.heading), step = Math.min(Math.abs(d), rate * dt);
    a.heading = wrap(a.heading + Math.sign(d) * step);
    return Math.abs(d) - step;
  };
  const CAT = { turnRate: 8, turnTolerance: 1.1, accel: 700, decel: 1100, arrive: 8, slowRadius: 70, stride: 24 };
  const DOG = { turnRate: 3.2, turnTolerance: 0.8, accel: 260, decel: 420, arrive: 14, slowRadius: 110, stride: 48 };
  // Move an animal toward a point: turn first, speed up only when roughly facing it, slow down on arrival.
  // Returns true once it has arrived.
  const locomote = (a, target, maxSpeed, dt, p) => {
    const goal = a.nav ? a.nav.nearest(target) : target;                 // the reachable spot closest to the target
    const dist = distance(a, goal);
    if (dist < p.arrive) { a.speed = approach(a.speed, 0, p.decel, dt); return true; }
    const steer = a.nav ? a.nav.waypoint(a, goal) : goal;                // next corner on a path around walls and furniture
    const off = turnToward(a, angleTo(a, steer), p.turnRate * (a.speed < 10 ? 1 : 0.55), dt);
    const facing = Math.max(0, 1 - off / p.turnTolerance), slow = Math.min(1, dist / p.slowRadius);
    const want = maxSpeed * facing * Math.max(slow, 0.15);
    a.speed = approach(a.speed, want, want > a.speed ? p.accel : p.decel, dt);
    const step = Math.min(a.speed * dt, dist);
    a.x += Math.cos(a.heading) * step; a.y += Math.sin(a.heading) * step;
    a.phase += step / p.stride;
    return false;
  };
  const coast = (a, dt, p) => { a.speed = approach(a.speed, 0, p.decel, dt); const step = a.speed * dt; a.x += Math.cos(a.heading) * step; a.y += Math.sin(a.heading) * step; a.phase += step / p.stride; };
  // Head: ease toward the thing being watched, within what a neck allows; small twitches when idle.
  const lookAt = (a, target, dt, max = 0.95, rate = 7) => {
    const want = target ? Math.max(-max, Math.min(max, wrap(angleTo(a, target) - a.heading))) : 0;
    a.look = approach(a.look, want + (a.twitch || 0), rate, dt);
  };
  const easeTo = (a, key, target, rate, dt) => { a[key] = approach(a[key], target, rate, dt); };
  const newAnimal = (x, y, heading, state) => ({ x, y, heading, speed: 0, phase: 0, look: 0, twitch: 0, lift: 0, stretch: 1, state, timer: 0, memo: {} });

  // Kittens: trail the robot in short stalks with freezes, wind up and pounce when it is moving away,
  // bolt when it turns on them, then stop and look back.
  const stepKitten = (cat, robot, dt, speed, random = Math.random, snap = (t) => t) => {
    const d = distance(cat, robot), toCat = wrap(angleTo(robot, cat) - robot.heading);
    const facingMe = Math.abs(toCat) < 0.5 && d < 110, tooClose = d < 40;
    cat.timer -= dt;
    const flee = () => {
      cat.state = 'flee'; cat.timer = 0.9 + random() * 0.5; cat.speed = Math.max(cat.speed, 40);
      const away = angleTo(robot, cat) + (random() - 0.5) * 1.2;
      cat.memo.target = snap({ x: cat.x + Math.cos(away) * (150 + random() * 80), y: cat.y + Math.sin(away) * (150 + random() * 80) });
    };
    if (cat.state !== 'flee' && cat.state !== 'recoil' && (facingMe || tooClose)) flee();
    switch (cat.state) {
      case 'sit': {                                                      // watching; head tracks the robot, with twitches
        coast(cat, dt, CAT); lookAt(cat, robot, dt);
        if (random() < dt * 0.7) cat.twitch = (random() - 0.5) * 0.4; cat.twitch *= Math.exp(-dt * 3);
        if (cat.timer <= 0 && (d > cat.gap + 60 || random() < dt * 0.3)) { cat.state = 'stalk'; cat.timer = 2.5 + random() * 3; }
        break;
      }
      case 'stalk': {                                                    // trot to catch up, then creep behind the robot, low and slow
        const back = robot.heading + Math.PI + cat.side * 0.5;
        cat.memo.target = snap({ x: robot.x + Math.cos(back) * cat.gap, y: robot.y + Math.sin(back) * cat.gap });
        const near = d < cat.gap + 120;
        // once near, keep pace with the robot (a creep when it is slow, a match when it drives); from far away, trot
        const pace = near ? Math.max(speed * 0.5, Math.min(speed * 1.3, robot.speed * 1.08)) : speed * 1.7;
        const arrived = locomote(cat, cat.memo.target, pace, dt, CAT);
        lookAt(cat, robot, dt, 0.7); easeTo(cat, 'stretch', near ? 1.06 : 1.0, 0.5, dt);
        if (arrived) { cat.state = 'sit'; cat.timer = 0.8 + random() * 2.5; }
        else if (near && cat.timer <= 0) { cat.state = 'freeze'; cat.timer = 0.4 + random() * 0.8; }
        else if (d < 200 && d > 70 && robot.speed > 20 && random() < dt * 0.5) { cat.state = 'windup'; cat.timer = 0.4; }
        break;
      }
      case 'freeze': {                                                   // mid-stalk pause, eyes on the robot
        coast(cat, dt, CAT); lookAt(cat, robot, dt);
        if (cat.timer <= 0) { cat.state = 'stalk'; cat.timer = 2.5 + random() * 3; }
        break;
      }
      case 'windup': {                                                   // crouch and wiggle before the leap
        coast(cat, dt, CAT); turnToward(cat, angleTo(cat, robot), 9, dt); lookAt(cat, robot, dt, 0.3);
        easeTo(cat, 'stretch', 0.86, 1.2, dt); cat.wiggle = Math.sin(cat.timer * 60) * 0.05;
        if (cat.timer <= 0) {
          cat.state = 'pounce'; cat.timer = 0.32; cat.wiggle = 0;
          const lead = 0.3; cat.memo.target = { x: robot.x + Math.cos(robot.heading) * robot.speed * lead, y: robot.y + Math.sin(robot.heading) * robot.speed * lead };
          cat.memo.from = { x: cat.x, y: cat.y }; cat.memo.leap = Math.min(distance(cat, cat.memo.target) - 28, 140);
        }
        break;
      }
      case 'pounce': {                                                   // one airborne leap: stretch out, land, bounce off
        const t = 1 - Math.max(0, cat.timer) / 0.32, k = Math.min(1, t * 1.02);
        const dir = angleTo(cat.memo.from, cat.memo.target);
        cat.x = cat.memo.from.x + Math.cos(dir) * cat.memo.leap * k; cat.y = cat.memo.from.y + Math.sin(dir) * cat.memo.leap * k;
        cat.heading = dir; cat.lift = 14 * 4 * k * (1 - k); cat.stretch = 1 + 0.35 * Math.sin(k * Math.PI); cat.speed = cat.memo.leap / 0.32;
        if (cat.timer <= 0) { cat.state = 'recoil'; cat.timer = 0.35; cat.lift = 0; cat.stretch = 0.9; cat.speed = 0; }
        break;
      }
      case 'recoil': {                                                   // tap, then spring back a step
        easeTo(cat, 'stretch', 1, 1.5, dt); lookAt(cat, robot, dt);
        const back = angleTo(robot, cat); cat.x += Math.cos(back) * 220 * dt; cat.y += Math.sin(back) * 220 * dt; cat.phase += 220 * dt / CAT.stride;
        if (cat.timer <= 0) { cat.state = 'sit'; cat.timer = 1 + random() * 2; }
        break;
      }
      case 'flee': {                                                     // burst away, then skid and turn to look back
        const arrived = locomote(cat, cat.memo.target, speed * 3.2, dt, CAT);
        easeTo(cat, 'stretch', 1.18, 1.0, dt); cat.lift = Math.max(0, Math.sin(cat.phase * TAU)) * 2.5 * Math.min(1, cat.speed / 150);
        lookAt(cat, null, dt, 0.9, 10);
        if (arrived || cat.timer <= 0) { cat.state = 'lookback'; cat.timer = 0.9 + random() * 1.5; cat.lift = 0; }
        break;
      }
      default: {                                                        // lookback: brake, face the robot, settle
        coast(cat, dt, CAT); easeTo(cat, 'stretch', 1, 1.0, dt);
        if (cat.speed < 20) turnToward(cat, angleTo(cat, robot), 5, dt); lookAt(cat, robot, dt);
        if (cat.timer <= 0) { cat.state = 'sit'; cat.timer = 0.5 + random() * 2; }
      }
    }
    if (cat.state !== 'pounce' && cat.state !== 'flee') cat.lift = approach(cat.lift, 0, 60, dt);
    if (cat.state !== 'windup') cat.wiggle = 0;
    return cat;
  };

  // Dog: walks to a spot on the robot's upcoming route, circles, flops and dozes (breathing, head tracking
  // the robot when it comes near), ignores it until it is nearly touching, then startles, rises, shakes,
  // shuffles a little way off and flops again. The robot waits while the dog is in its way.
  const stepDog = (dog, robot, route, at, dt, speed, random = Math.random, snap = (t) => t) => {
    const d = distance(dog, robot);
    dog.timer -= dt;
    switch (dog.state) {
      case 'pick': {                                                     // a spot on the robot's upcoming route it can reach well before the robot does
        let spot = Math.min(route.length - 2, Math.floor(at) + 24 + Math.floor(random() * 16));
        for (let tries = 0; tries < 6 && spot < route.length - 2; tries += 1) {
          const [sx, sy] = route[spot];
          const dogTime = Math.hypot(sx - dog.x, sy - dog.y) / (speed * 1.05) + 3.5, robotTime = (spot - at) * 30 / Math.max(speed, 1);
          if (dogTime < robotTime) break;
          spot = Math.min(route.length - 2, spot + 10);
        }
        dog.spot = spot; dog.memo.target = { x: route[spot][0], y: route[spot][1] }; dog.state = 'walk'; break;
      }
      case 'walk': {
        lookAt(dog, d < 250 ? robot : null, dt, 0.8, 4);
        if (locomote(dog, dog.memo.target, speed * 1.05, dt, DOG)) { dog.state = 'circle'; dog.timer = 1.2 + random() * 0.6; dog.memo.turn = random() < 0.5 ? 1 : -1; }
        break;
      }
      case 'circle': {                                                   // the turn-around before lying down
        dog.heading = wrap(dog.heading + dog.memo.turn * 4.2 * dt); dog.speed = 18;
        dog.x += Math.cos(dog.heading) * dog.speed * dt; dog.y += Math.sin(dog.heading) * dog.speed * dt; dog.phase += dog.speed * dt / DOG.stride;
        lookAt(dog, null, dt);
        if (dog.timer <= 0) { dog.state = 'flop'; dog.timer = 0.5; dog.speed = 0; dog.stretch = 1.08; }
        break;
      }
      case 'flop': {
        easeTo(dog, 'stretch', 1, 0.4, dt);
        if (dog.timer <= 0) { dog.state = 'lie'; dog.timer = 0; }
        break;
      }
      case 'lie': {                                                      // dozing; breathing is drawn, the head lifts toward a nearby robot
        lookAt(dog, d < 220 ? robot : null, dt, 0.9, 3);
        if (d < 75) { dog.state = 'startle'; dog.timer = 0.55; dog.stretch = 0.94; }
        else if (dog.spot >= 0 && dog.spot < at - 8 && random() < dt * 0.25) dog.state = 'pick';        // robot long gone past: find a new spot
        break;
      }
      case 'startle': {                                                  // head snaps up, body tenses
        lookAt(dog, robot, dt, 1.0, 14); easeTo(dog, 'stretch', 1.0, 0.6, dt);
        if (dog.timer <= 0) { dog.state = 'rise'; dog.timer = 0.6; dog.stretch = 1.12; }
        break;
      }
      case 'rise': {                                                     // up, with a stretch
        easeTo(dog, 'stretch', 1, 0.5, dt); lookAt(dog, robot, dt);
        if (dog.timer <= 0) { dog.state = random() < 0.6 ? 'shake' : 'shuffle'; dog.timer = dog.state === 'shake' ? 0.7 : 0; dog.memo.shake = 0;
          const away = angleTo(robot, dog) + (random() < 0.5 ? 1 : -1) * 0.9;
          dog.memo.target = snap({ x: dog.x + Math.cos(away) * (130 + random() * 60), y: dog.y + Math.sin(away) * (130 + random() * 60) }); }
        break;
      }
      case 'shake': {                                                    // the full-body shake after getting up
        dog.memo.shake += dt; dog.wiggle = Math.sin(dog.memo.shake * 48) * 0.16 * Math.sin(Math.min(1, dog.memo.shake / 0.7) * Math.PI);
        if (dog.timer <= 0) { dog.state = 'shuffle'; dog.wiggle = 0; }
        break;
      }
      default: {                                                        // shuffle: an unhurried walk away, then settle again
        lookAt(dog, d < 200 ? robot : null, dt, 0.8, 4);
        if (locomote(dog, dog.memo.target, speed * 0.7, dt, DOG)) { dog.state = 'circle'; dog.timer = 0.9 + random() * 0.6; dog.memo.turn = random() < 0.5 ? 1 : -1; dog.spot = -1; }
      }
    }
    if (dog.state !== 'shake') dog.wiggle = 0;
    return dog;
  };
  const dogLying = (dog) => dog.state === 'lie' || dog.state === 'startle' || (dog.state === 'flop' && dog.timer < 0.3);
  // Nearest point of the cleaned floor (the route's patches), so the animals never wander through walls or off the house.
  const snapTo = (route, reach = 25) => (t) => {
    let best = null, bestD = Infinity;
    for (const [x, y] of route) { const d = (x - t.x) ** 2 + (y - t.y) ** 2; if (d < bestD) { bestD = d; best = { x, y }; } }
    return best && bestD > reach * reach ? best : t;
  };
  const blocksRobot = (dog, robot) => (dog.state === 'lie' || dog.state === 'startle' || dog.state === 'rise' || dog.state === 'shake') && distance(dog, robot) < 55;
  // Home card text: the most recent run that left a map.
  const lastCleaned = (missions, names, now = new Date()) => {
    const run = [...missions].sort((a, b) => b.start - a.start).find(replayable);
    if (!run) return null;
    const days = Math.round((new Date(`${dayKey(now.getTime() / 1000)}T12:00:00`) - new Date(`${dayKey(run.start)}T12:00:00`)) / 86400000);
    const when = days === 0 ? 'today' : days === 1 ? 'yesterday' : days < 7 ? `${days} days ago` : new Date(run.start * 1000).toLocaleDateString([], { month: 'short', day: 'numeric' });
    return { run, text: `${names[run.robot] || run.robot} cleaned ${when}` };
  };
  // The morning after a robot cleaned (5 to 11 am), the map shows itself once.
  const morningAfter = (missions, now = new Date(), shownDay = '') => {
    const today = dayKey(now.getTime() / 1000);
    if (now.getHours() < 5 || now.getHours() >= 11 || shownDay === today) return null;
    const yesterday = dayKey(now.getTime() / 1000 - 86400);
    return [...missions].sort((a, b) => b.cells.length - a.cells.length).find((m) => replayable(m) && dayKey(m.start) === yesterday) || null;
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = { createNav, newAnimal, locomote, dogLying, firstReplayableDay, replayable, snapTo, lastCleaned, morningAfter, dayKey, groupByDay, runsInRange, describe, planRoute, stepKitten, stepDog, blocksRobot };
  if (typeof document === 'undefined') return;

  const $ = (id) => document.getElementById(id);
  const view = $('robots-view');
  if (!view) return;
  const canvas = $('robots-canvas'), image = $('robots-plan'), stage = $('robots-stage');
  let data = null, days = [], index = 0, span = 1, loading = false;
  let replay = null, frame = 0;                                        // the run being replayed, with its robot and pets
  const hidden = new Set();

  const token = () => {
    try { return JSON.parse(localStorage.getItem('dashboardSession') || 'null')?.token || ''; } catch { return ''; }
  };
  const status = (text) => { $('robots-status').textContent = text; };

  // Off-screen canvases the size of the map, reused between frames.
  const pool = [];
  const scratch = (i) => {
    const c = pool[i] || (pool[i] = document.createElement('canvas'));
    if (c.width !== canvas.width || c.height !== canvas.height) { c.width = canvas.width; c.height = canvas.height; }
    const x = c.getContext('2d'); x.globalCompositeOperation = 'source-over'; x.globalAlpha = 1; x.clearRect(0, 0, c.width, c.height);
    return { canvas: c, ctx: x };
  };
  const grow = (x, src, radius) => {                                    // dilate a shape by stamping it around a circle
    for (const r of [radius, radius / 2]) for (let k = 0; k < 16; k += 1) x.drawImage(src, Math.cos(k * Math.PI / 8) * r, Math.sin(k * Math.PI / 8) * r);
    x.drawImage(src, 0, 0);
  };
  const cut = (x, src) => { x.globalCompositeOperation = 'destination-out'; x.drawImage(src, 0, 0); x.globalCompositeOperation = 'source-over'; };
  const tint = (x, color) => { x.globalCompositeOperation = 'source-in'; x.fillStyle = color; x.fillRect(0, 0, x.canvas.width, x.canvas.height); x.globalCompositeOperation = 'source-over'; };

  // Each robot's cleaned area: a dark halo just outside it, a light tint inside, and a crisp edge in the robot's colour.
  const paintAreas = (out, runs, scale, ratio) => {
    ['braava', 'roomba'].forEach((id) => {
      const mine = runs.filter((m) => m.robot === id && m.cells.length);
      if (!mine.length) return;
      const area = scratch(0), heat = scratch(1);
      mine.forEach((m) => {
        const size = (m.cell * 100 * scale + 0.6) * 1.5;               // slightly oversized cells close the gaps between them
        const reveal = replay && replay.run === m ? replay.plan.reveal : null, upTo = replay ? replay.at : 0;
        heat.ctx.fillStyle = `rgba(255,255,255,${span === 1 ? 1 : Math.max(0.18, 1 / mine.length)})`;
        for (let i = 0; i < m.cells.length; i += 2) {
          if (reveal && reveal[i / 2] > upTo) continue;                   // not cleaned yet at this point in the replay
          area.ctx.fillRect(m.cells[i] * scale - size / 2, m.cells[i + 1] * scale - size / 2, size, size);
          heat.ctx.fillRect(m.cells[i] * scale - size / 2, m.cells[i + 1] * scale - size / 2, size, size);   // over several days: darker where cleaned more often
        }
      });
      const edge = scratch(2), halo = scratch(3), px = Math.max(1, ratio);
      grow(edge.ctx, area.canvas, 2.5 * px); cut(edge.ctx, area.canvas); tint(edge.ctx, COLORS[id]);
      grow(halo.ctx, area.canvas, 7 * px); cut(halo.ctx, area.canvas); tint(halo.ctx, 'rgb(8,10,14)');
      tint(heat.ctx, COLORS[id]);
      out.globalAlpha = 0.45; out.drawImage(halo.canvas, 0, 0);
      out.globalAlpha = span === 1 ? 0.22 : 0.4; out.drawImage(heat.canvas, 0, 0);
      out.globalAlpha = 1; out.drawImage(edge.canvas, 0, 0);
    });
  };
  // The outlined areas are rebuilt only when what they show changes (during a replay: every few route steps).
  const areasCanvas = document.createElement('canvas');
  let areasKey = '';

  const draw = () => {
    if (!data || !days.length) return;
    const { widthM, heightM } = data.plan;
    const ratio = window.devicePixelRatio || 1;
    const width = stage.clientWidth, height = width * heightM / widthM;
    const w = Math.round(width * ratio), h = Math.round(height * ratio);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const ctx = canvas.getContext('2d');
    const scale = canvas.width / (widthM * 100);                       // canvas pixels per centimetre
    const runs = runsInRange(data.missions, days[index].day, span).filter((m) => !hidden.has(m.robot));
    const key = [w, h, span, index, [...hidden].join(), replay ? `${replay.run.id}:${Math.floor(replay.at / 3)}` : ''].join('|');
    if (key !== areasKey) {
      areasCanvas.width = w; areasCanvas.height = h;
      paintAreas(areasCanvas.getContext('2d'), runs, scale, ratio); areasKey = key;
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(areasCanvas, 0, 0);
    data.robots.filter((r) => !hidden.has(r.id)).forEach((r) => {       // dock markers
      const x = r.dock[0] * 100 * scale, y = r.dock[1] * 100 * scale, radius = 7 * ratio;
      ctx.beginPath(); ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fillStyle = COLORS[r.id]; ctx.fill(); ctx.lineWidth = 2 * ratio; ctx.strokeStyle = '#fff'; ctx.stroke();
    });
    if (replay && !hidden.has(replay.run.robot)) drawCast(ctx, scale);
  };

  // ---- Avatars, drawn from above. Sizes are real centimetres, enlarged a little so they read on a phone.
  const at = (ctx, scale, who, grow, paint) => {
    ctx.save(); ctx.translate(who.x * scale, who.y * scale); ctx.rotate(who.heading); ctx.scale(scale * grow, scale * grow); paint(); ctx.restore();
  };
  const oval = (ctx, x, y, rx, ry, fill) => { ctx.beginPath(); ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2); ctx.fillStyle = fill; ctx.fill(); };
  // Sprites face right. Robots are cut from the 3D scan; a sprite that has not loaded falls back to a plain shape.
  const sprites = {};
  const loadSprites = (list, headers) => Object.entries(list || {}).forEach(async ([name, url]) => {
    try {
      const response = await fetch(url, { headers }); if (!response.ok) return;
      const img = new Image(); img.src = URL.createObjectURL(await response.blob()); await img.decode(); sprites[name] = img;
    } catch (error) { /* keep the fallback shape */ }
  });
  // Where each animal's neck is, as a fraction of its sprite; the head layer turns about this point.
  const PIVOT = { cat1: [0.832, 0.5], cat2: [0.832, 0.5], dog: [0.682, 0.5] };
  // Draw a body (and optional head layer) `length` cm long at `who`, with the pose cues the motion system
  // produces: gait bob and sway from `phase`, squash/stretch along the heading, a hop (`lift`) that lifts
  // the body off its shadow, a shake/wiggle, and the head turned by `look`.
  const stamp = (ctx, scale, who, body, head, length, opts = {}) => {
    const img = sprites[body];
    if (!img) { at(ctx, scale, who, 1, opts.fallback || (() => {})); return; }
    const w = length * scale, h = w * img.height / img.width;
    const moving = Math.min(1, (who.speed || 0) / (opts.trot || 120));
    const gait = Math.sin((who.phase || 0) * TAU), gait2 = Math.sin((who.phase || 0) * TAU * 2);
    const sway = (opts.sway || 0.07) * gait * moving + (who.wiggle || 0);
    const breathe = opts.breathe ? 1 + 0.012 * Math.sin(performance.now() / 1000 * 1.6 * TAU) : 1;
    const stretch = (who.stretch || 1) * (1 + 0.025 * gait2 * moving), lift = who.lift || 0;
    ctx.save(); ctx.translate(who.x * scale, who.y * scale);
    // shadow: grows soft and offset as the body lifts off the floor
    ctx.save(); ctx.translate((3 + lift) * scale * 0.5, (3 + lift) * scale * 0.9); ctx.rotate(who.heading);
    ctx.filter = `blur(${Math.max(1, (2 + lift * 0.8) * scale)}px)`; ctx.globalAlpha = Math.max(0.12, 0.38 - lift * 0.012); ctx.fillStyle = '#000';
    ctx.beginPath(); ctx.ellipse(0, 0, w * 0.46, h * 0.4, 0, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    ctx.rotate(who.heading + sway);
    ctx.translate(0, gait * 1.2 * scale * moving);                      // slight lateral footfall shift
    const grow = 1 + lift * 0.006;                                        // nearer the camera while airborne
    ctx.scale(stretch * grow * breathe, grow / Math.sqrt(stretch) * (2 - breathe));
    ctx.drawImage(img, -w / 2, -h / 2, w, h);
    const headImg = head && sprites[head];
    if (headImg) {
      const [px, py] = PIVOT[opts.pivot || body] || [0.8, 0.5];
      const cx = -w / 2 + px * w, cy = -h / 2 + py * h;
      ctx.translate(cx, cy); ctx.rotate(who.look || 0); ctx.translate(-cx, -cy);
      ctx.drawImage(headImg, -w / 2, -h / 2, w, h);
    }
    ctx.restore();
  };
  const drawRobot = (ctx, scale, robot, kind) => stamp(ctx, scale, { ...robot, speed: 0, phase: 0 }, kind === 'braava' ? 'braava' : 'roomba', null, kind === 'braava' ? 34 : 44,
    { sway: 0, fallback: () => { oval(ctx, 0, 0, 22, 22, '#23272e'); oval(ctx, 14, 0, 3, 3, '#6ee7a0'); } });
  const drawCat = (ctx, scale, cat) => {
    const moving = ['stalk', 'flee', 'recoil'].includes(cat.state);
    if (drawFromSheet(ctx, scale, cat, 'cat', moving ? ['walk'] : cat.state === 'windup' || cat.state === 'crouch' ? ['crouch', 'sit', 'stand'] : cat.state === 'pounce' ? ['leap', 'walk'] : ['sit', 'stand', 'walk'], 46, cat.lift ? 3 + cat.lift : 3)) return;
    return stamp(ctx, scale, cat, cat.sprite, `${cat.sprite}_head`, 62, { trot: 150, sway: 0.08, fallback: () => { oval(ctx, 0, 0, 22, 11, cat.fur); oval(ctx, 22, 0, 10, 10, cat.fur); } });
  };
  // Sprite sheets (frames of real footage): pick the clip for the animal's state and the frame for its gait phase.
  const sheetClip = (manifest, names) => names.map((n) => manifest.clips[n]).find(Boolean);
  const drawFromSheet = (ctx, scale, who, animal, names, length, lift = 3) => {
    const manifest = data.sheets && data.sheets[animal], img = sprites[`${animal}_sheet`];
    if (!manifest || !img) return false;
    const clip = sheetClip(manifest, names); if (!clip) return false;
    const count = clip.to - clip.from + 1;
    const frame = clip.from + (count > 1 ? Math.floor(((who.phase || 0) % 1 + 1) % 1 * count) % count : 0);
    const size = length * scale * manifest.frame / manifest.bodyPx;      // the body is bodyPx long inside a frame-px square
    ctx.save(); ctx.translate(who.x * scale, who.y * scale);
    ctx.save(); ctx.translate(lift * scale * 0.5, lift * scale * 0.9); ctx.rotate(who.heading);
    ctx.filter = `blur(${Math.max(1, (2 + lift * 0.8) * scale)}px)`; ctx.globalAlpha = 0.35; ctx.fillStyle = '#000';
    ctx.beginPath(); ctx.ellipse(0, 0, size * 0.36, size * 0.2, 0, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    ctx.rotate(who.heading + (who.wiggle || 0)); ctx.scale(who.stretch || 1, 1 / Math.sqrt(who.stretch || 1));
    ctx.drawImage(img, frame * manifest.frame, 0, manifest.frame, manifest.frame, -size / 2, -size / 2, size, size);
    ctx.restore();
    return true;
  };
  const drawDog = (ctx, scale, dog) => {
    const lying = dogLying(dog);
    const moving = dog.state === 'walk' || dog.state === 'shuffle' || dog.state === 'circle';
    if (drawFromSheet(ctx, scale, dog, 'dog', moving ? ['walk'] : dog.state === 'startle' ? ['lookup', 'walk'] : ['stand', 'walk'], 95, lying ? 1 : 3)) return;
    stamp(ctx, scale, lying ? { ...dog, speed: 0, phase: 0 } : dog, lying ? 'dog_lie' : 'dog_stand', 'dog_head', 125,
      { pivot: 'dog', trot: 110, sway: 0.06, breathe: lying, fallback: () => { oval(ctx, 0, 0, 46, 20, '#e8cc86'); oval(ctx, 50, 0, 16, 14, '#ecd391'); } });
  };
  const drawCast = (ctx, scale) => {
    drawDog(ctx, scale, replay.dog);
    drawRobot(ctx, scale, replay.robot, replay.run.robot);
    replay.cats.forEach((cat) => drawCat(ctx, scale, cat));
  };

  // ---- Replay loop: the whole run plays in about a minute whatever its size.
  const startReplay = () => {
    stopReplay();
    if (!data || !days.length || span !== 1) return;
    const run = days[index].runs.filter((m) => replayable(m) && !hidden.has(m.robot)).sort((a, b) => b.cells.length - a.cells.length)[0];
    if (!run) return;
    const dock = data.robots.find((r) => r.id === run.robot).dock, plan = planRoute(run.cells, dock);
    const home = { x: dock[0] * 100, y: dock[1] * 100 };
    const nav = createNav(data.walk);
    const onFloor = (x, y) => (nav ? nav.nearest({ x, y }) : { x, y });
    const routeSnap = snapTo(plan.route);
    replay = {
      run, plan, nav, snap: nav ? (t) => nav.nearest(routeSnap(t)) : routeSnap, at: 0, time: 0, playing: true, speed: Math.min(160, Math.max(60, plan.route.length * 30 / 60)),   // centimetres per second: the run plays in about a minute, never faster than a brisk walk
      robot: { ...home, heading: 0, speed: 0 },
      cats: [
        Object.assign(newAnimal(onFloor(home.x - 90, home.y + 60).x, onFloor(home.x - 90, home.y + 60).y, 0.4, 'sit'), { timer: 1.5, side: 1, gap: 85, fur: '#8a8f98', sprite: 'cat1', nav }),
        Object.assign(newAnimal(onFloor(home.x - 60, home.y - 90).x, onFloor(home.x - 60, home.y - 90).y, -0.6, 'sit'), { timer: 3, side: -1, gap: 120, fur: '#2f2f33', sprite: 'cat2', nav }),
      ],
      dog: Object.assign(newAnimal(onFloor(home.x + 150, home.y + 40).x, onFloor(home.x + 150, home.y + 40).y, 2.4, 'pick'), { spot: -1, nav }),
    };
    let last = performance.now();
    const tick = (now) => {
      if (!replay || !replay.playing) return;
      const dt = Math.min(0.05, (now - last) / 1000); last = now;
      advance(dt); draw();
      frame = replay.playing ? requestAnimationFrame(tick) : 0;
      if (!replay.playing) { if (autoShown) { autoShown = false; setTimeout(() => { if (location.hash === HASH) location.hash = ''; }, 20000); } }
    };
    frame = requestAnimationFrame(tick);
  };
  const advance = (dt) => {
    const { route } = replay.plan, robot = replay.robot;
    replay.time += dt;
    const animals = [...replay.cats, replay.dog], prev = animals.map((a) => ({ x: a.x, y: a.y }));
    replay.cats.forEach((cat) => stepKitten(cat, robot, dt, replay.speed, Math.random, replay.snap));
    stepDog(replay.dog, robot, route, replay.at, dt, replay.speed, Math.random, replay.snap);
    if (replay.nav) animals.forEach((a, i) => replay.nav.constrain(a, prev[i]));   // nobody steps into a wall or furniture
    if (blocksRobot(replay.dog, robot)) { robot.speed = 0; return; }   // nose to nose with the dog: wait
    const next = route[Math.min(route.length - 1, Math.floor(replay.at) + 1)];
    const before = { x: robot.x, y: robot.y };
    const goal = replay.nav ? replay.nav.nearest({ x: next[0], y: next[1] }) : { x: next[0], y: next[1] };
    moveToward(robot, replay.nav ? replay.nav.waypoint(robot, goal) : goal, replay.speed * dt);   // around walls between patches
    if (replay.nav) replay.nav.constrain(robot, before);
    if (distance(robot, goal) < 2) replay.at = Math.floor(replay.at) + 1;
    robot.speed = distance(before, robot) / Math.max(dt, 1e-3);
    if (replay.at >= route.length - 1) replay.playing = false;          // back on the dock
  };
  if (typeof window !== 'undefined') window.robotsReplay = () => replay;   // read-only peek for debugging
  const stopReplay = () => { if (frame) cancelAnimationFrame(frame); frame = 0; replay = null; };
  const calm = () => Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  const render = () => {
    if (!data) return;
    const names = Object.fromEntries(data.robots.map((r) => [r.id, r.name]));
    if (!days.length) { status('No cleaning runs recorded yet.'); return; }
    const current = days[index];
    const label = new Date(`${current.day}T12:00:00`).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    $('robots-day').textContent = span === 1 ? label : `${span} days up to ${label}`;
    $('robots-older').disabled = index >= days.length - 1;
    $('robots-newer').disabled = index <= 0;
    view.querySelectorAll('[data-robots-span]').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.robotsSpan) === span)));
    const runs = runsInRange(data.missions, current.day, span);
    const list = $('robots-runs'); list.textContent = '';
    runs.forEach((m) => {
      const item = document.createElement('li');
      const dot = document.createElement('span'); dot.className = 'robots-dot'; dot.style.background = COLORS[m.robot] || '#fff';
      const text = document.createElement('span');
      const date = span === 1 ? '' : `${new Date(m.start * 1000).toLocaleDateString([], { month: 'short', day: 'numeric' })} · `;
      text.textContent = date + describe(m, names);
      item.append(dot, text); list.append(item);
    });
    status('');
    stopReplay();
    draw();
    if (span === 1 && !calm()) startReplay();                          // the day's run plays by itself
  };

  let fetchedAt = 0, pending = null;
  const fetchData = () => {
    if (data && Date.now() - fetchedAt < 30 * 60 * 1000) return Promise.resolve(data);
    if (pending) return pending;
    const headers = token() ? { Authorization: `Bearer ${token()}` } : {};
    pending = (async () => {
      const response = await fetch('/api/robots', { headers });
      if (!response.ok) throw Object.assign(Error(`HTTP ${response.status}`), { status: response.status });
      data = await response.json(); fetchedAt = Date.now();
      days = groupByDay(data.missions); index = firstReplayableDay(days);
      if (token()) {                                                     // the plan is private: fetch it with the session, not a bare <img> request
        const blob = await (await fetch(data.plan.image, { headers })).blob(); image.src = URL.createObjectURL(blob);
      } else image.src = data.plan.image;
      loadSprites(data.sprites, headers);
      const toggles = $('robots-toggles'); toggles.textContent = '';
      data.robots.forEach((r) => {
        const label = document.createElement('label');
        const box = document.createElement('input'); box.type = 'checkbox'; box.checked = !hidden.has(r.id);
        box.addEventListener('change', () => { box.checked ? hidden.delete(r.id) : hidden.add(r.id); stopReplay(); draw(); });
        const dot = document.createElement('span'); dot.className = 'robots-dot'; dot.style.background = COLORS[r.id];
        label.append(box, dot, document.createTextNode(r.name)); toggles.append(label);
      });
      return data;
    })().finally(() => { pending = null; });
    return pending;
  };
  // Ask the server to fetch new runs when its copy is more than 3 hours old (it throttles itself too).
  let syncAsked = false;
  const maybeSync = async () => {
    if (syncAsked || !token() || !data || typeof data.syncedAt !== 'number' || Date.now() - data.syncedAt < 3 * 3600 * 1000) return;
    syncAsked = true;
    try {
      const response = await fetch('/api/robots?sync=1', { method: 'POST', headers: { Authorization: `Bearer ${token()}` } });
      const result = response.ok ? await response.json() : {};
      if (result.added > 0) { fetchedAt = 0; await fetchData(); if (location.hash === HASH) render(); updateHome(); }
    } catch (error) { /* the daily job will catch up */ }
  };
  const load = async () => {
    if (!data) status('Loading cleaning runs...');
    try { await fetchData(); render(); maybeSync(); }
    catch (error) { status(error.status === 401 ? 'Sign in on the home screen to see the cleaning map.' : 'The cleaning map could not be loaded. Try again in a moment.'); }
  };

  // ---- Home page: a card that opens the map, and the morning-after showing.
  const names = () => Object.fromEntries(data.robots.map((r) => [r.id, r.name]));
  const updateHome = async () => {
    const card = $('robots-preview'); if (!card) return;
    try {
      await fetchData(); maybeSync();
      const last = lastCleaned(data.missions, names());
      $('robots-preview-title').textContent = last ? last.text : 'No cleaning runs yet';
      card.hidden = false;
      const show = location.hash === '' && !document.hidden && morningAfter(data.missions, new Date(), localStorage.getItem('robotsShownDay') || '');
      if (!show) return;
      localStorage.setItem('robotsShownDay', dayKey(Date.now() / 1000));
      index = Math.max(0, days.findIndex((d) => d.day === dayKey(show.start))); span = 1;
      autoShown = true; location.hash = HASH;                            // sync() renders; the replay starts once the plan image is in
    } catch (error) { card.hidden = true; }
  };
  let autoShown = false;

  const sync = () => {
    const active = location.hash === HASH;
    view.hidden = !active; view.style.display = active ? 'flex' : 'none';
    document.body.classList.toggle('robots-active', active);
    if (!active) { stopReplay(); return; }
    ['dashboard-view', 'meals-view', 'calendar-view'].forEach((id) => { const el = $(id); if (el) { el.hidden = true; el.style.display = 'none'; } });
    load();
  };
  $('robots-older').addEventListener('click', () => { if (index < days.length - 1) { index += 1; render(); } });
  $('robots-newer').addEventListener('click', () => { if (index > 0) { index -= 1; render(); } });
  stage.addEventListener('click', () => { if (span === 1) startReplay(); });   // tap the map to watch it again
  $('robots-back').addEventListener('click', () => { location.hash = ''; });
  view.querySelectorAll('[data-robots-span]').forEach((b) => b.addEventListener('click', () => { span = Number(b.dataset.robotsSpan); render(); }));
  image.addEventListener('load', draw);
  window.addEventListener('resize', draw);
  window.addEventListener('hashchange', sync);
  $('robots-preview')?.addEventListener('click', () => { location.hash = HASH; });
  sync();
  updateHome(); setInterval(updateHome, 5 * 60 * 1000);
})();
