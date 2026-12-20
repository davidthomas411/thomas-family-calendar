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
    if (!m.cells.length) parts.push('no map saved');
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
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const moveToward = (pet, target, step) => {
    const dx = target.x - pet.x, dy = target.y - pet.y, d = Math.hypot(dx, dy);
    if (d < 1) return true;
    const move = Math.min(step, d);
    pet.x += dx / d * move; pet.y += dy / d * move; pet.heading = Math.atan2(dy, dx);
    return d <= step;
  };
  // Kittens: trail the robot, sometimes dash in to pounce, and bolt when it turns toward them or they get too close.
  const stepKitten = (cat, robot, dt, speed, random = Math.random, snap = (t) => t) => {
    const d = distance(cat, robot);
    const facing = d > 0 ? (Math.cos(robot.heading) * (cat.x - robot.x) + Math.sin(robot.heading) * (cat.y - robot.y)) / d : 1;
    cat.timer -= dt;
    if (cat.mood !== 'flee' && ((facing > 0.4 && d < 95) || d < 38)) {
      cat.mood = 'flee'; cat.timer = 1.1;
      const away = Math.atan2(cat.y - robot.y, cat.x - robot.x) + (random() - 0.5);
      cat.target = { x: cat.x + Math.cos(away) * 170, y: cat.y + Math.sin(away) * 170 };
    } else if (cat.mood === 'flee' && cat.timer <= 0) { cat.mood = 'stalk'; cat.timer = 1.5 + random() * 2.5; }
    else if (cat.mood === 'stalk' && cat.timer <= 0 && d < 190) { cat.mood = 'pounce'; cat.timer = 1.2; }
    else if (cat.mood === 'pounce' && cat.timer <= 0) { cat.mood = 'stalk'; cat.timer = 1.5 + random() * 2.5; }
    if (cat.mood === 'stalk') {
      const back = robot.heading + Math.PI + cat.side * 0.55;
      cat.target = { x: robot.x + Math.cos(back) * cat.gap, y: robot.y + Math.sin(back) * cat.gap };
    } else if (cat.mood === 'pounce') cat.target = { x: robot.x, y: robot.y };
    cat.target = snap(cat.target);
    moveToward(cat, cat.target, speed * dt * (cat.mood === 'stalk' ? 1.5 : 3.2));
    if (cat.mood === 'stalk' && distance(cat, cat.target) < 12) cat.heading = Math.atan2(robot.y - cat.y, robot.x - cat.x);   // sit and watch it
    return cat;
  };
  // Dog: flops down somewhere on the robot's upcoming route, ignores it until it is nearly touching,
  // then gets up after a moment and shuffles a little way off. The robot waits while the dog is in the way.
  const stepDog = (dog, robot, route, at, dt, speed, random = Math.random, snap = (t) => t) => {
    const d = distance(dog, robot);
    dog.timer -= dt;
    if (dog.mood === 'walk') {
      if (moveToward(dog, dog.target, speed * dt * 1.1)) { dog.mood = 'lie'; dog.heading += 0.6; }
    } else if (dog.mood === 'lie') {
      if (d < 75) { dog.mood = 'startle'; dog.timer = 0.9; }
      else if (dog.spot < at - 6 && dog.timer <= 0) dog.mood = 'pick';
    } else if (dog.mood === 'startle') {
      if (dog.timer <= 0) {
        dog.mood = 'shuffle';
        const away = Math.atan2(dog.y - robot.y, dog.x - robot.x) + (random() < 0.5 ? 1 : -1) * 0.9;
        dog.target = snap({ x: dog.x + Math.cos(away) * 130, y: dog.y + Math.sin(away) * 130 });
      }
    } else if (dog.mood === 'shuffle') {
      if (moveToward(dog, dog.target, speed * dt * 0.8)) { dog.mood = 'lie'; dog.timer = 3 + random() * 3; dog.spot = -1; }
    }
    if (dog.mood === 'pick') {
      dog.spot = Math.min(route.length - 2, Math.floor(at) + 14 + Math.floor(random() * 16));
      dog.target = { x: route[dog.spot][0], y: route[dog.spot][1] }; dog.mood = 'walk';
    }
    return dog;
  };
  // Nearest point of the cleaned floor (the route's patches), so the animals never wander through walls or off the house.
  const snapTo = (route, reach = 25) => (t) => {
    let best = null, bestD = Infinity;
    for (const [x, y] of route) { const d = (x - t.x) ** 2 + (y - t.y) ** 2; if (d < bestD) { bestD = d; best = { x, y }; } }
    return best && bestD > reach * reach ? best : t;
  };
  const blocksRobot = (dog, robot) => dog.mood !== 'shuffle' && distance(dog, robot) < 55;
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
  if (typeof module !== 'undefined' && module.exports) module.exports = { firstReplayableDay, replayable, snapTo, lastCleaned, morningAfter, dayKey, groupByDay, runsInRange, describe, planRoute, stepKitten, stepDog, blocksRobot };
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
  // Draw a sprite `length` cm long, with a soft shadow on the floor under it.
  const stamp = (ctx, scale, who, name, length, lift = 3, fallback) => {
    const img = sprites[name];
    if (!img) { at(ctx, scale, who, 1, fallback); return; }
    const w = length * scale, h = w * img.height / img.width;
    ctx.save(); ctx.translate(who.x * scale, who.y * scale);
    ctx.save(); ctx.translate(lift * scale * 0.6, lift * scale); ctx.rotate(who.heading);
    ctx.filter = `blur(${Math.max(1, lift * scale * 0.7)}px)`; ctx.globalAlpha = 0.38; ctx.fillStyle = '#000';
    ctx.beginPath(); ctx.ellipse(0, 0, w * 0.46, h * 0.4, 0, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    ctx.rotate(who.heading); ctx.drawImage(img, -w / 2, -h / 2, w, h); ctx.restore();
  };
  const drawRobot = (ctx, scale, robot, kind) => stamp(ctx, scale, robot, kind === 'braava' ? 'braava' : 'roomba', kind === 'braava' ? 34 : 44, 2,
    () => { oval(ctx, 0, 0, 22, 22, '#23272e'); oval(ctx, 14, 0, 3, 3, '#6ee7a0'); });
  const drawCat = (ctx, scale, cat, time) => {
    const sway = { ...cat, heading: cat.heading + Math.sin(time * (cat.mood === 'stalk' ? 3 : 14) + cat.side) * 0.07 };   // body wiggle as it trots
    stamp(ctx, scale, sway, cat.sprite, cat.mood === 'flee' ? 68 : 62, 3, () => { oval(ctx, 0, 0, 22, 11, cat.fur); oval(ctx, 22, 0, 10, 10, cat.fur); });
  };
  const drawDog = (ctx, scale, dog, time) => {
    const lying = dog.mood === 'lie' || dog.mood === 'startle';
    const sway = lying ? dog : { ...dog, heading: dog.heading + Math.sin(time * 7) * 0.05 };
    stamp(ctx, scale, sway, lying ? 'dog_lie' : 'dog_stand', 125, lying ? 2 : 5, () => { oval(ctx, 0, 0, 46, 20, '#e8cc86'); oval(ctx, 50, 0, 16, 14, '#ecd391'); });
  };
  const drawCast = (ctx, scale) => {
    const time = replay.time;
    drawDog(ctx, scale, replay.dog, time);
    drawRobot(ctx, scale, replay.robot, replay.run.robot);
    replay.cats.forEach((cat) => drawCat(ctx, scale, cat, time));
  };

  // ---- Replay loop: the whole run plays in about 50 seconds whatever its size.
  const startReplay = () => {
    stopReplay();
    if (!data || !days.length || span !== 1) return;
    const run = days[index].runs.filter((m) => replayable(m) && !hidden.has(m.robot)).sort((a, b) => b.cells.length - a.cells.length)[0];
    if (!run) return;
    const dock = data.robots.find((r) => r.id === run.robot).dock, plan = planRoute(run.cells, dock);
    const home = { x: dock[0] * 100, y: dock[1] * 100 };
    replay = {
      run, plan, snap: snapTo(plan.route), at: 0, time: 0, playing: true, speed: Math.max(60, plan.route.length * 30 / 50),      // centimetres per second
      robot: { ...home, heading: 0 },
      cats: [
        { x: home.x - 90, y: home.y + 60, heading: 0, mood: 'stalk', timer: 2, side: 1, gap: 85, fur: '#8a8f98', sprite: 'cat1', target: home },
        { x: home.x - 60, y: home.y - 90, heading: 0, mood: 'stalk', timer: 3.5, side: -1, gap: 120, fur: '#2f2f33', sprite: 'cat2', target: home },
      ],
      dog: { x: home.x + 150, y: home.y + 40, heading: 2.4, mood: 'pick', timer: 0, spot: -1, target: home },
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
    replay.cats.forEach((cat) => stepKitten(cat, robot, dt, replay.speed, Math.random, replay.snap));
    stepDog(replay.dog, robot, route, replay.at, dt, replay.speed, Math.random, replay.snap);
    if (blocksRobot(replay.dog, robot)) return;                         // nose to nose with the dog: wait
    const next = route[Math.min(route.length - 1, Math.floor(replay.at) + 1)];
    if (moveToward(robot, { x: next[0], y: next[1] }, replay.speed * dt)) replay.at = Math.floor(replay.at) + 1;
    if (replay.at >= route.length - 1) replay.playing = false;          // back on the dock
  };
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
