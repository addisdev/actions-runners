// Every CI job as a person, one lane per app, live: swimmers in a pool on /lanes,
// runners on a track on /track. Queued stands behind the start, held crouches at it,
// running races, finished crosses the line. /api/lanes has the jobs, and
// /api/stream?view=beat says when to ask again. This file decides who is where in
// their lane; lanes-scene.js draws the pool and lanes-track.js the track.
const $ = (i) => document.getElementById(i),
  still = matchMedia('(prefers-reduced-motion:reduce)').matches;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
const clamp = (v, a, b) => Math.max(a, Math.min(b, v)),
  mix = (a, b, k) => a + (b - a) * k;
const dur = (s) => (s < 60 ? Math.round(s) + 's' : s < 3600 ? Math.round(s / 60) + 'm' : (s / 3600).toFixed(1) + 'h');
// What differs between the two: how many lanes fit, how high people stand and are
// pointed at, and the words.
const VIEW =
  document.body.dataset.view === 'track'
    ? { scene: '/lanes-track.js', lanes: innerWidth < 640 ? 7 : 9, deck: 0, block: 0, walk: true, hours: 2.3, hit: [0.95, 1, 0.55], fan: 1.05, ride: 'Run along', out: 'out on the track', what: 'track' }
    : { scene: '/lanes-scene.js', lanes: 17, deck: 0.35, block: 0.82, hours: 1, hit: [0.2, 0.5, 1], fan: 0.75, ride: 'Swim along', out: 'in the water', what: 'pool' };
const C = { run: '166,243,242', hold: '179,188,255', fail: '255,122,107', off: '111,133,140' };
const KIND = [
  ['Tests', '#ff92dc'],
  ['Builds', '#a57bff'],
  ['Checks', '#3fe6ee'],
  ['Releases', '#5cf59b'],
];
const kindOf = (n, w) =>
  /deploy|publish|release(?! has| check)|store-listing|^ship|\bpush\b/i.test(w + ' ' + n) && !/\btest|check|smoke/i.test(n)
    ? 3
    : /test|e2e|smoke|postgres|shots|python|playwright|verdict|node \d|(ubuntu|windows|macos)-/i.test(n)
      ? 0
      : /build|image|compile|xcode|swift|kotlin|\bios|android|\bmac\b|installer|gallery|\bsite\b|\bweb\b|page|cargo|tarball|stitch|kit-/i.test(
            n,
          )
        ? 1
        : 2;
const cap1 = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const nice = (n) => {
  const p = n
    .replace(/\s*\([^)]{25,}\)/g, '')
    .replace(/_/g, ' ')
    .split(' / ')
    .map((x) => x.trim())
    .filter((x, i, a) => x && a.indexOf(x) === i);
  if (p.length > 1 && /^(ci|run|ship)$/i.test(p[0])) p.shift();
  return cap1(p.join(', '))
    .replace(/^Ios\b/, 'iOS')
    .replace(/\bios$/, 'iOS');
};
const about = (j) => {
  let t = j.title || '';
  const m = t.match(/^Merge pull request #(\d+) from [^/]+\/(.+)$/);
  if (m) return `Merge of #${m[1]}, ${m[2].replace(/^[a-z]+\//, '').replace(/[-_/]+/g, ' ')}`;
  return t && t !== j.wf ? t : cap1(/ /.test(j.wf) ? j.wf : j.wf.replace(/[-_]/g, ' '));
};
// Times are seconds after T0. START and END are the ends of the half day the
// page keeps, and END is always now by the server's clock. `live` means T is
// END; otherwise the page shows T, moving (`playing`) or stopped.
const OTHER = 'Everything else',
  MAX_LANES = VIEW.lanes,
  KEEP = 43200;
let T0 = 0,
  skew = 0,
  START = 0,
  END = 0,
  T = 0,
  ETA = {},
  J = [],
  byId = new Map(),
  lanes = [],
  laneBy = {},
  live = false,
  playing = false,
  speed = 120,
  pick = null,
  kind = null,
  word = '',
  open = null,
  all = false,
  allR = false;
const nowT = () => (Date.now() + skew - T0) / 1000,
  moving = () => live || playing;

let G = null;
/* ---------- jobs become people, the scene draws them ---------- */
const top2 = $('top'),
  g = top2.getContext('2d'),
  pool = $('pool'),
  SMALL = () => W < 640;
let W = 0,
  H = 0,
  views = new Map(),
  hover = null,
  intro = still ? 0 : 2.2,
  hero = null,
  P = { L: 43, Z: 45, dl: 13.5, nx: -18.6, re: 9, rf: 7 },
  fans = new Map(),
  day = [],
  per = 10,
  col = null,
  ptr = null,
  feed = [],
  feedNew = false;
function size() {
  W = pool.clientWidth;
  H = pool.clientHeight;
  const r = Math.min(devicePixelRatio || 1, 2);
  top2.width = W * r;
  top2.height = H * r;
  g.setTransform(r, 0, 0, r, 0, 0);
  if (G) {
    G.resize(W, H, pool.querySelector('header').offsetHeight - (W < 640 ? -12 : 46), W < 640 ? 84 : 52);
    P = G.P;
  }
}
const who = (j) => (j.app === OTHER ? j.home : j.app);
const at = (j, t) => (j.c > t || (j.e != null && j.e <= t) ? 0 : j.s == null || j.s > t ? 1 : j.h == null || j.h > t ? 2 : 3); // 1 queued, 2 holding, 3 running
const hit = (j) => (!pick || j.app === pick) && (kind == null || j.kind === kind) && (!word || j.text.includes(word));
function prog(j, t) {
  const el = t - j.h;
  if (j.e != null) return clamp(el / Math.max(1, j.e - j.h), 0, 1);
  const f = el / j.exp;
  return f < 0.85 ? f : 0.85 + 0.11 * (1 - Math.exp(-(f - 0.85) * 2));
}
function slot(L, j) {
  let s = 0;
  while (L.slots[s]) s++;
  L.slots[s] = j;
  return s;
}
function snap() {
  views.clear();
  fans.clear();
  for (const L of lanes) L.slots = [];
  tick(0, true);
  for (const L of lanes) L.hh = L.want;
  layout();
  tick(0, true);
  feed = J.filter((j) => j.s != null && j.e != null && j.e <= T)
    .sort((a, b) => b.e - a.e)
    .slice(0, 30);
  feedNew = true;
}
function layout() {
  let z = 0;
  const m = Math.min((P.Z / lanes.length) * 0.62, 1.62),
    s = lanes.reduce((a, L) => a + L.hh - 0.9, 0) || 1;
  for (const L of lanes) {
    L.z = z;
    L.h = m + ((L.hh - 0.9) / s) * (P.Z - m * lanes.length);
    z += L.h;
  }
}
let lastT = 0,
  st = {};
const enter = (v, j, jump) => {
  v.s = slot(j.lane, j);
  v.p = 0;
  v.dv = jump ? 1 : 0;
};
let rate = 1;
function tick(dt, jump) {
  for (const L of lanes) {
    L.q = [];
    L.b = [];
    L.n = 0;
    L.done = [];
  }
  let lw = 0,
    dn = 0,
    fl = 0;
  for (const j of J) {
    const a = at(j, T),
      L = j.lane;
    j.on = hit(j);
    if (a === 0) {
      if (j.e != null && j.e <= T) {
        if (j.s != null) L.done.push(j);
        if (j.e > T - 3600 && j.s != null) {
          dn++;
          if (j.r === 'f') fl++;
        }
        const v = views.get(j);
        if (v && v.k !== 4) {
          if (j.s != null) {
            if (v.k !== 3) enter(v, j);
            v.k = 4;
          } else {
            if (v.s != null) L.slots[v.s] = null;
            views.delete(j);
          }
        } else if (!v && !jump && j.s != null && (j.e > lastT || j.news)) {
          const n = { j, k: 1, x: -1.2, y: VIEW.block, z: L.z + L.h / 2, a: 1, sc: 0.7 };
          enter(n, j);
          n.k = 4;
          views.set(j, n);
        }
        j.news = false;
      } else if (views.has(j)) {
        const v = views.get(j);
        if (v.s != null) L.slots[v.s] = null;
        views.delete(j);
      }
      continue;
    }
    if (a < 3) lw = Math.max(lw, T - j.c);
    if (a === 1) L.q.push(j);
    else if (a === 2) L.b.push(j);
    else L.n++;
    let v = views.get(j);
    if (!v) {
      v = { j, k: a, x: -P.dl - 1, y: VIEW.deck, z: L.z + L.h / 2, a: jump ? 1 : 0, p: 0, sc: 0.7 };
      views.set(j, v);
      if (a === 3) {
        enter(v, j, jump);
        if (jump) v.p = prog(j, T);
      }
    } else if (v.k !== a) {
      if (a === 3) enter(v, j);
      else if (v.k === 3 && v.s != null) {
        L.slots[v.s] = null;
        v.s = null;
      }
      v.k = a;
    }
  }
  lastT = T;
  const kk = jump ? 1 : 1 - Math.exp(-dt * 4);
  for (const L of lanes) {
    let m = L.slots.length;
    while (m && !L.slots[m - 1]) m--;
    L.slots.length = m;
    L.m = Math.max(1, m);
    L.want =
      1 + 0.6 * (L.m - 1) + Math.min(1.6, L.q.length / 36) + Math.min(0.6, L.b.length / 12) + (L.n + L.b.length + L.q.length ? 0.25 : 0);
    L.hh = mix(L.hh || L.want, L.want, kk);
    L.lit = mix(L.lit ?? 0, pick && pick !== L.name ? 0 : L.n ? 1 : L.b.length ? 0.6 : 0.34, kk);
    L.flash = Math.max(0, (L.flash || 0) - dt * 1.1);
  }
  layout();
  for (const L of lanes) {
    // first on the block, the rest behind it, the queue behind them
    const mid = L.z + L.h / 2;
    L.b.sort((a, b) => a.s - b.s);
    L.q.sort((a, b) => a.c - b.c);
    const hr = Math.max(1, Math.min(L.b.length, Math.floor((L.h - 0.55) / 0.8))),
      hc = Math.ceil(L.b.length / hr),
      hs = Math.min(1.02, (P.dl * 0.45) / Math.max(1, hc));
    L.b.forEach((j, i) => {
      const v = views.get(j),
        c = Math.floor(i / hr);
      v.tx = c ? -2.5 - (c - 1) * hs : -1.1;
      v.ty = c ? VIEW.deck : VIEW.block;
      v.tz = mid + ((i % hr) - (hr - 1) / 2) * 0.8;
      v.ts = 0.78;
    });
    const x0 = -2.35 - Math.max(0, hc - 1) * hs,
      room = P.dl + x0 - (L.q.length > 5 ? (SMALL() ? 1.9 : 3.2) : 0.3);
    let c = 0.86,
      rows = 1;
    for (; c > 0.2; c -= 0.04) {
      rows = Math.max(1, Math.floor((L.h - 0.4) / c));
      if (Math.ceil(L.q.length / rows) * c <= room) break;
    }
    rows = Math.min(rows, Math.max(1, Math.ceil(Math.sqrt(L.q.length * 1.4))));
    if (Math.ceil(L.q.length / rows) * c > room) rows = Math.max(1, Math.floor((L.h - 0.4) / c));
    L.qx = x0 - Math.ceil(L.q.length / rows) * c - 0.25;
    L.q.forEach((j, i) => {
      const v = views.get(j);
      v.tx = x0 - (Math.floor(i / rows) + 0.5) * c;
      v.ty = VIEW.deck;
      v.tz = mid + ((i % rows) - (rows - 1) / 2) * c;
      v.ts = Math.min(0.74, c * 0.9);
    });
  }
  const ks = jump ? 1 : 1 - Math.exp(-dt * 5);
  for (const v of views.values()) {
    const j = v.j,
      L = j.lane;
    v.a = mix(v.a, 1, ks);
    v.on = j.on;
    v.old = clamp((T - j.c) / 14400, 0, 1);
    if (v.k < 3) {
      v.x = mix(v.x, v.tx, ks);
      v.y = mix(v.y, v.ty, ks);
      v.z = mix(v.z, v.tz, ks);
      v.sc = mix(v.sc, v.ts, ks);
      continue;
    }
    const tz = L.z + 0.36 + ((L.h - 0.72) * (v.s + 0.5)) / L.m,
      ts = clamp((L.h / L.m) * 0.64, 0.78, 1.5);
    v.z = mix(v.z, tz, jump ? 1 : 1 - Math.exp(-dt * 7));
    v.sc = mix(v.sc, ts, ks);
    if (v.dv < 1) {
      const o = v.dv;
      v.dv = Math.min(1, v.dv + (dt * Math.max(rate, 0.05)) / 0.55);
      v.x = mix(-1.1, 1.9, v.dv);
      if (o < 0.82 && v.dv >= 0.82 && G) G.splash(1.9, v.z, 0.55 + v.sc * 0.5);
      continue;
    }
    v.late = v.k === 3 && j.e == null && T - j.h > j.exp * 1.15;
    const p = v.k === 4 ? 1.01 : prog(j, T);
    v.p = jump ? p : v.p + clamp(p - v.p, -1.2 * dt, (live ? 0.34 : 1.15) * dt);
    v.x = 1.9 + v.p * (P.L - 2.9) + (live && !still ? Math.sin(A * 0.24 + (j.id % 29)) * 0.5 * clamp(Math.min(v.p, 1 - v.p) * 9, 0, 1) : 0);
    if (v.k === 4 && v.p >= 1) {
      L.slots[v.s] = null;
      views.delete(j);
      j.last = v; // where they crossed the line
      L.flash = 1;
      L.fr = j.r;
      L.when = A;
      if (j.kind === 3 && j.r === 's') G?.wave();
      if (G) G.splash(P.L - 0.7, v.z, j.r === 'f' ? 0.9 : 0.5);
      feed.unshift(j);
      feed.length = Math.min(feed.length, 30);
      feedNew = true;
    }
  }
  seat(dt, jump);
  let r = 0,
    h = 0,
    q = 0;
  for (const L of lanes) {
    r += L.n;
    h += L.b.length;
    q += L.q.length;
  }
  st = { r, h, q, lw, dn, fl };
}
/* ---------- the seats ---------- */
// Behind the finish each lane has its own section, and the people in it are its last
// finishers, newest in the front row, still wearing the cap they swam in. Passed sits
// up, failed has its head in its hands. They get up when a teammate touches the wall.
let turn = 0;
function seat(dt, jump) {
  if (!G) return;
  turn++;
  const k = jump || still ? 1 : 1 - Math.exp(-dt * 3.2),
    km = jump || still ? 1 : 1 - Math.exp(-dt * 7);
  for (const L of lanes) {
    const wide = Math.max(1, Math.floor((L.h - 0.35) / 0.6)),
      mid = L.z + L.h / 2,
      since = A - (L.when ?? -99);
    const close = L.slots.some((j) => j && j.e != null && j.e > T && j.e - T < 0.2 * speed);
    for (let i = 0; i < Math.min(L.done.length, wide * P.re); i++) {
      const j = L.done[i],
        row = Math.floor(i / wide),
        spot = G.endRow(row, L);
      if (!spot) break; // the lane is full
      const [x, y] = spot,
        z = mid + ((i % wide) - (wide - 1) / 2) * 0.6 + (((j.id % 7) - 3) / 3) * 0.05;
      let f = fans.get(j);
      if (!f) {
        const fresh = !jump && T - j.e < Math.max(90, speed);
        f = { j, x: fresh ? P.L + 0.4 : x, y: fresh ? VIEW.deck : y, z: fresh ? mid : z, a: jump ? 1 : 0, up: 0, dn: 0, lum: 1 };
        // on the track nobody appears out of nowhere: they slow down and walk on
        if (VIEW.walk && fresh && j.last) Object.assign(f, { x: j.last.x, z: j.last.z, w: j.last.w, sc: j.last.sc, ms: 3, a: 1 });
        fans.set(j, f);
      }
      f.turn = turn;
      f.x = mix(f.x, x, k);
      f.y = mix(f.y, y, k);
      f.z = mix(f.z, z, k);
      f.a = mix(f.a, 1, km);
      const own = (j.id % 13) / 13,
        t = since - 0.15 - row * 0.09 - own * 0.35,
        cheer = L.fr === 's' && t > 0 && t < 2.6 ? 1 : 0,
        sad = L.fr === 'f' && t > 0 && t < 4 ? 0.75 : 0,
        bad = j.r === 'f',
        lit = hover?.j === j || (open === j && !hover);
      f.up = mix(f.up, lit ? 1 : bad ? 0 : Math.max(cheer, close && own < 0.5 ? 0.8 : 0), km);
      f.dn = mix(f.dn, lit ? 0 : bad ? 0.95 : sad, km);
      f.lum = mix(f.lum, (j.on ? mix(1.1, 0.5, clamp((T - j.e) / 21600, 0, 1)) : 0.14) + (lit ? 1.7 : 0), km);
      f.big = mix(f.big ?? 1, lit ? 1.28 : 1, km);
    }
  }
  for (const [j, f] of fans) if (f.turn !== turn) fans.delete(j);
}
// The long stand is the half day: each column of seats is a few minutes, the oldest
// on the left, and one person stands for `per` finished jobs. Rounding is carried
// along the row, so the red shirts add up to the real share of failures.
let dayKey = '';
function fill() {
  if (!G) return;
  const n = G.cols(),
    w = KEEP / n,
    first = Math.ceil(START / w),
    key = [Math.floor(T / (live ? 5 : w / 12)), n, J.length, pick, kind, word, P.L].join();
  if (key === dayKey) return;
  dayKey = key;
  const c = Array.from({ length: n }, (_, i) => ({ id: first + i, from: (first + i) * w, to: (first + i + 1) * w, all: 0, s: 0, f: 0, c: 0, who: [], lum: 0.8 }));
  for (const j of J)
    if (j.e != null && j.s != null) {
      const o = c[Math.floor(j.e / w) - first];
      if (!o) continue;
      o.all++;
      if (j.e <= T && hit(j)) o[j.r || 'c']++;
    }
  // the scale is the whole half day's, so a replay or a filter does not change it
  const full = c.map((o) => o.all).sort((a, b) => a - b);
  per = Math.max(1, Math.ceil(full[Math.floor(n * 0.8)] / P.rf));
  const left = { s: 0, f: 0, c: 0 };
  for (const o of c) {
    o.at = (o.from + w / 2 - START) / KEEP; // how far along the stand
    for (const r of ['f', 'c', 's']) {
      left[r] += o[r] / per;
      while (left[r] >= 0.5) {
        o.who.push(r);
        left[r]--;
      }
    }
    // not all the red ones in the front row
    for (let i = o.who.length - 1; i > 0; i--) {
      const k = (o.id * 7 + i * 5) % (i + 1);
      [o.who[i], o.who[k]] = [o.who[k], o.who[i]];
    }
  }
  day = c;
}
let fz = 0;
function board(ms) {
  if (!G || !feedNew || ms - fz < 260) return;
  fz = ms;
  feedNew = false;
  const it = feed.map((j) => ({
    app: who(j),
    name: j.say.length > 30 ? j.say.slice(0, 29) + '…' : j.say,
    r: j.r,
    time: dur(j.e - j.h),
    id: j.id,
  }));
  G.ribbon(it);
  const i = it.findIndex((x) => x.id === board.last);
  if (i > 0 && !still) {
    let w = 0;
    for (let k = 0; k < i; k++) w += it[k].w || 0;
    G.slide(Math.min(w, 1600));
  }
  board.last = it[0]?.id;
}
let cam = 'stands',
  tour = -1,
  tourAt = 0,
  heroAt = 0,
  fin = 0,
  seen = [];
const near3 = () => cam !== 'stands' && cam !== 'top',
  rides = () => cam === 'swim' || cam === 'under';
function shoot(c, byTour) {
  $('tip').style.opacity = 0;
  hover = null;
  intro = 0;
  if (!byTour) tour = -1;
  cam = c;
  G?.shot(c);
  if (rides()) star();
  if (c === 'start' || c === 'finish') aimLane(c);
  document.querySelectorAll('[data-c]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.c === (tour >= 0 ? 'tour' : c)));
  $('names').style.opacity = near3() ? 0 : 1;
  $('names').style.pointerEvents = near3() ? 'none' : '';
  $('names').inert = near3();
  if (still) frame0();
}
const TOUR = [
  ['stands', 9],
  ['start', 7.5],
  ['sweep', 11.5],
  ['swim', 9],
  ['under', 8.5],
  ['finish', 8],
  ['top', 6],
];
function nextStop(ms) {
  tour = (tour + 1) % TOUR.length;
  tourAt = ms + TOUR[tour][1] * 1000;
  shoot(TOUR[tour][0], true);
}
function aimLane(c) {
  // the busiest blocks, or the swimmer about to touch
  if (c === 'start') {
    const L = lanes.reduce((a, b) => (b.b.length * 3 + b.q.length + b.n > a.b.length * 3 + a.q.length + a.n ? b : a));
    G?.focus(L.z + L.h / 2);
    return;
  }
  let b = null;
  for (const v of views.values()) if (v.k === 3 && v.on && !v.late && v.p > 0.55 && v.p < 0.93 && (!b || v.p > b.p)) b = v;
  if (b) {
    hero = b;
    heroAt = performance.now();
    G?.focus(b.z);
  } else G?.focus(P.Z * 0.75);
}
const seenOn = (v) => {
  const p = G.project(v.x, 0.2, v.z);
  return p[2] > 0 && p[0] > 30 && p[0] < W - 30 && p[1] > 110 && p[1] < H - 90;
};
function star() {
  // the one swimmer the camera rides with and the words are about
  let b = null,
    m = -1e9;
  for (const v of views.values())
    if (v.k === 3 && v.on && v.dv >= 1) {
      const j = v.j,
        f = v.p,
        left = (j.e ?? j.h + j.exp) - T;
      const s =
        (f > 0.06 && f < 0.75 ? 60 : 0) +
        (left > (live ? 1 : speed) * (rides() ? 9 : 6) ? 80 : 0) +
        Math.min(30, j.lane.h * 8) +
        (j.title && j.title !== j.wf ? 20 : 0) -
        (seen.includes(j.id) ? 90 : 0) -
        (seen.includes('L' + j.app) ? 35 : 0) -
        (v.late ? 25 : 0) -
        (rides() ? 0 : Math.abs(f - 0.4) * 20) -
        (G && (cam === 'sweep' || cam === 'finish') && !seenOn(v) ? 300 : 0) +
        (j.id % 7);
      if (s > m) {
        m = s;
        b = v;
      }
    }
  hero = b;
  if (b) {
    seen.push(b.j.id, 'L' + b.j.app);
    seen = seen.slice(-14);
  }
  return b;
}
function direct(ms) {
  if (tour >= 0 && ms > tourAt && !open && !still) nextStop(ms);
  const o = open && views.get(open);
  if (o) {
    hero = o;
    heroAt = ms;
    fin = 0;
  } else if (fin) {
    if (ms > fin) {
      fin = 0;
      star();
      heroAt = ms;
    }
  } else {
    const v = hero && views.get(hero.j);
    if (v) hero = v;
    else if (hero && hero.j.e != null && hero.j.e <= T && hero.j.e > T - (live ? 90 : speed * 3 + 5) && moving()) {
      fin = ms + 2100;
    } else hero = null;
    if (
      !fin &&
      (!hero ||
        !hero.on ||
        (!rides() && cam !== 'finish' && !still && ms - heroAt > 7000) ||
        (cam === 'sweep' && ms - heroAt > 1200 && !seenOn(hero)))
    ) {
      star();
      heroAt = ms;
    }
  }
  // The light comes in for the one being pointed at, or the one whose card is open.
  const lit = hover || o || (open && fans.get(open)) || null;
  for (const v of views.values()) v.hot = v === lit;
  if (!G) return;
  if (lit) G.spot(lit.x + (lit.k >= 3 ? -0.25 * lit.sc : 0), lit.z, lit.k >= 3 ? 1.75 * lit.sc : 0.9, 1);
  else G.spot(null);
  if (rides()) G.hero((VIEW.walk && hero && !views.has(hero.j) && fans.get(hero.j)) || hero);
}
function paint() {
  g.clearRect(0, 0, W, H);
  if (!G) return;
  const rects = [],
    free = (x, y, w, h) => {
      for (const r of rects) if (x < r[0] + r[2] && x + w > r[0] && y < r[1] + r[3] && y + h > r[1]) return false;
      rects.push([x, y, w, h]);
      return true;
    };
  g.textBaseline = 'middle';
  g.lineJoin = 'round';
  if (!near3()) {
    // the hours, over the long stand
    const d = new Date(T0 + START * 1000),
      wide = G.onDay(1, P.rf - 1)[0] - G.onDay(0, P.rf - 1)[0];
    d.setMinutes(0, 0, 0);
    g.font = '500 14px "Sofia Sans",system-ui,sans-serif';
    g.textAlign = 'center';
    g.fillStyle = '#b9cad0';
    for (let i = 0; i < 13; i++) {
      d.setHours(d.getHours() + 1);
      const s = (d - T0) / 1000,
        f = (s - START) / (END - START);
      if (!G.settled() || f > 0.97 || f < 0.03 || d.getHours() % (wide < 520 ? 3 : 2)) continue;
      const p = G.onDay(f, P.rf - 1, VIEW.hours);
      g.fillText(d.toLocaleTimeString([], { hour: 'numeric' }), p[0], p[1] - 7);
    }
    g.font = '600 21px "Sofia Sans Extra Condensed","Arial Narrow",sans-serif';
    g.textAlign = 'right';
    for (const L of lanes)
      if (L.q.length > 5) {
        const p = G.project(L.qx, 0.8, L.z + L.h / 2),
          n = L.el;
        if (
          p[0] - g.measureText(L.q.length).width - 4 <
          (L.nx || 0) + Math.max(n.firstChild.offsetWidth, n.classList.contains('thin') ? 0 : n.lastChild.offsetWidth)
        )
          continue;
        g.lineWidth = 4;
        g.strokeStyle = 'rgba(4,8,10,.8)';
        g.strokeText(L.q.length, p[0], p[1]);
        g.fillStyle = pick && pick !== L.name ? '#3a4c54' : '#dbe7ea';
        g.fillText(L.q.length, p[0], p[1]);
      }
  }
}

/* ---------- names, tip, card, lists ---------- */
function names() {
  $('names').innerHTML = lanes
    .map((L, i) => `<button data-i="${i}" aria-pressed="false"><b>${esc(L.name)}</b><small></small></button>`)
    .join('');
  lanes.forEach((L, i) => (L.el = $('names').children[i]));
  $('names').onclick = (e) => {
    const b = e.target.closest('button');
    if (b) choose(lanes[b.dataset.i].name);
  };
}
function choose(n) {
  pick = pick === n ? null : n;
  all = false;
  for (const L of lanes) L.el.setAttribute('aria-pressed', L.name === pick);
  $('only').hidden = !pick;
  $('only').textContent = pick ? `Only ${pick}. Show all` : '';
  lists();
  if (still) frame0();
}
$('only').onclick = () => choose(pick);
$('find').oninput = (e) => {
  word = e.target.value.trim().toLowerCase().replace(/^#/, '');
  all = false;
  lists();
  if (still) frame0();
};
function moveNames() {
  if (!G || near3()) return;
  for (const L of lanes) {
    const a = G.project(P.nx, 0.35, L.z),
      b = G.project(P.nx, 0.35, L.z + L.h),
      h = Math.abs(b[1] - a[1]),
      x = (a[0] + b[0]) / 2;
    L.nx = Math.max(SMALL() ? 10 : 16, x);
    L.el.style.cssText = `transform:translate(${L.nx.toFixed(1)}px,${Math.min(a[1], b[1]).toFixed(1)}px);height:${h.toFixed(1)}px`;
    L.el.firstChild.style.fontSize = clamp(h * 0.98, 14, SMALL() ? 17 : 24).toFixed(1) + 'px';
    const c = (h < 38 ? 'thin ' : '') + (L.n + L.b.length + L.q.length ? '' : 'idle');
    if (L.el.className !== c) L.el.className = c;
  }
}
let capHtml = '';
function caption() {
  const c = $('cap'),
    v = hero,
    on = v && !hover && !open && intro <= 0 && (rides() || cam === 'finish');
  c.style.opacity = on ? 1 : 0;
  c.disabled = !on;
  if (!v) return;
  const j = v.j,
    a = at(j, T),
    n = J.reduce((x, k) => x + (k !== j && k.run === j.run && at(k, T) === 3), 0),
    col = a ? (a === 2 ? '--hold' : '--run') : j.r === 'f' ? '--fail' : '--run',
    P0 = a === 3 ? v.p * 100 : a ? 0 : 100;
  const h = `<i style="--k:${KIND[j.kind][1]}"></i><div><b>${esc(about(j))}</b><div><span>${esc(who(j))}, ${esc(j.say)}${j.pr ? ' #' + j.pr : ''}<q>. </q></span><span><em style="--s:var(${col})">${say(j)}</em>${n && a ? `. ${n} more from this run ${VIEW.out}` : ''}</span></div></div><u style="--s:var(${col});--p:${P0.toFixed(1)}%"></u>`;
  if (h !== capHtml) c.innerHTML = capHtml = h;
}
$('cap').onclick = (e) => {
  e.stopPropagation();
  if (hero) show(hero.j);
};
const say = (j) => {
  const a = at(j, T);
  if (a === 1) return `Queued ${dur(T - j.c)}`;
  if (a === 2) return `Holding for a slot ${dur(T - j.s)}`;
  if (a === 3) {
    const el = T - j.h,
      l = j.exp - el;
    return l > 5 ? `About ${dur(l)} left, ${dur(el)} in` : `Running long: ${dur(el)} in, usually ${dur(j.exp)}`;
  }
  const t = j.h != null && j.e != null ? dur(j.e - j.h) : '';
  return j.r === 'f' ? `Failed after ${t}` : j.r === 'c' ? 'Canceled' : `Passed in ${t}`;
};
function near(x, y) {
  if (!G) return null;
  let b = null,
    d = near3() ? 60 : 17;
  for (const v of views.values()) {
    const p = G.project(v.x, v.k < 3 ? v.y + v.sc * 0.8 : VIEW.hit[0], v.z);
    if (p[2] < 0) continue;
    const q = Math.hypot((p[0] - x) * (v.k >= 3 ? VIEW.hit[1] : 1), (p[1] - y) * (v.k >= 3 ? VIEW.hit[2] : 1));
    if (q < d * (v === hover ? 1.7 : 1)) {
      d = q;
      b = v;
    }
  }
  if (cam === 'under') return b;
  if (b && d < 9) return b;
  for (const f of fans.values()) {
    const p = G.project(f.x, f.y + VIEW.fan, f.z),
      q = Math.hypot(p[0] - x, p[1] - y);
    if (p[2] > 0 && q < d * (f === hover ? 1.7 : 1)) {
      d = q;
      b = f;
    }
  }
  return b;
}
function column(x, y) {
  // the few minutes of the long stand under the pointer
  if (!G || cam === 'under' || !day.length) return null;
  let b = null,
    d = 14;
  for (const o of day) {
    const lo = G.onDay(o.at, 0),
      hi = G.onDay(o.at, P.rf - 1, 0.9);
    if (lo[2] < 0 || hi[2] < 0 || y > lo[1] + 3 || y < hi[1] - 3) continue;
    const q = Math.abs(mix(lo[0], hi[0], (lo[1] - y) / Math.max(1, lo[1] - hi[1])) - x);
    if (q < d) {
      d = q;
      b = o;
    }
  }
  return b;
}
const clockAt = (s) => new Date(T0 + s * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
let tipHtml = '',
  asked = 0;
function point() {
  const p = $('tip');
  hover = ptr && !down ? near(ptr.x, ptr.y) : null;
  const c = ptr && !down && !hover ? column(ptr.x, ptr.y) : null;
  col = c && c.from < T ? c : null;
  pool.style.cursor = hover || col ? 'pointer' : '';
  if (!hover && !col) {
    p.style.opacity = 0;
    return;
  }
  let h;
  if (hover) {
    const j = hover.j,
      a = at(j, T),
      c = a === 2 ? '--hold' : !a && j.r === 'f' ? '--fail' : a === 3 || j.r === 's' ? '--run' : '--dim';
    h = `<b>${esc(about(j))}</b><span><i style="--k:${KIND[j.kind][1]}"></i>${esc(who(j))}, ${esc(j.say)}${j.pr ? ' #' + j.pr : ''}</span><em style="color:var(${c})">${say(j)}${a ? '' : `, ${dur(T - j.e)} ago`}</em>${a === 3 ? `<u><s style="width:${(prog(j, T) * 100).toFixed(1)}%"></s></u>` : ''}`;
  } else {
    const n = col.s + col.f + col.c;
    h = `<b>${clockAt(col.from)} to ${clockAt(Math.min(col.to, T))}</b><span>${n || 'No'} ${n === 1 ? 'job' : 'jobs'} finished${pick ? ` in ${esc(pick)}` : ''}</span>${col.f ? `<em style="color:var(--fail)">${col.f} failed</em>` : ''}<span class="how">One person is ${per === 1 ? 'one job' : `${per} jobs`}. Click to replay from here.</span>`;
  }
  if (h !== tipHtml) p.innerHTML = tipHtml = h;
  p.style.opacity = 1;
  p.style.left = clamp(ptr.x + 18, 4, W - p.offsetWidth - 4) + 'px';
  p.style.top = clamp(ptr.y + 18, 4, H - p.offsetHeight - 4) + 'px';
}
let down = null,
  moved = false,
  last3 = null;
pool.addEventListener('pointerdown', (e) => {
  if (e.target.closest('button')) return;
  down = [e.clientX, e.clientY];
  moved = false;
});
addEventListener('pointerup', () => {
  down = null;
  pool.classList.remove('drag');
});
addEventListener('pointercancel', () => (down = null));
pool.addEventListener('pointermove', (e) => {
  const r = pool.getBoundingClientRect(),
    x = e.clientX - r.left,
    y = e.clientY - r.top;
  if (!G) return;
  if (down) {
    const dx = e.clientX - down[0],
      dy = e.clientY - down[1];
    if (moved || Math.hypot(dx, dy) > 5) {
      moved = true;
      intro = 0;
      pool.classList.add('drag');
      G.turn(dx, e.pointerType === 'touch' ? 0 : dy);
      down = [e.clientX, e.clientY];
      $('tip').style.opacity = 0;
      if (still) frame0();
    }
    return;
  }
  G.look((x / W) * 2 - 1, (y / H) * 2 - 1);
  const w = G.pick(x, y);
  if (w && !still && w.x > 0 && w.x < P.L && w.z > 0 && w.z < P.Z) {
    const d = last3 ? w.distanceTo(last3) : 0;
    G.splat(w.x, w.z, 0.45, clamp(d * 0.16, 0.01, 0.2), 0.02);
    last3 = w;
  }
  ptr = e.target.closest('button,a') ? null : { x, y };
  if (!still) point();
  else if (!asked) asked = requestAnimationFrame(() => {
    asked = 0;
    point();
    frame0();
  });
});
pool.addEventListener('pointerleave', () => {
  ptr = last3 = null;
  point();
  if (still) frame0();
});
pool.addEventListener('click', (e) => {
  if (e.target.closest('button') || moved || !G) return;
  const r = pool.getBoundingClientRect(),
    x = e.clientX - r.left,
    y = e.clientY - r.top,
    v = near(x, y),
    c = !v && column(x, y);
  if (c && c.from < T) {
    go(c.from, true);
    return;
  }
  if (v) {
    $('tip').style.opacity = 0;
    show(v.j);
    return;
  }
  const w = G.pick(x, y);
  if (w && w.x > 0 && w.x < P.L && w.z > 0 && w.z < P.Z) G.splash(w.x, w.z, 0.9);
});
document
  .querySelectorAll('[data-c]')
  .forEach((b) => (b.onclick = () => (b.dataset.c === 'tour' ? ((tour = -1), nextStop(performance.now())) : shoot(b.dataset.c))));
$('kinds').innerHTML = KIND.map(([n, c], i) => `<button data-k="${i}" aria-pressed="false" style="--k:${c}">${n}</button>`).join('');
$('kinds').onclick = (e) => {
  e.stopPropagation();
  const b = e.target.closest('button');
  if (!b) return;
  const i = +b.dataset.k;
  kind = kind === i ? null : i;
  $('kinds').className = kind == null ? '' : 'some';
  for (const o of $('kinds').children) o.setAttribute('aria-pressed', +o.dataset.k === kind);
  all = false;
  lists();
  if (still) frame0();
};
function show(j, again) {
  open = j;
  const c = $('card');
  c.setAttribute('aria-live', again ? 'off' : 'polite');
  const q = (j.s != null && j.s <= T ? j.s : Math.min(T, j.e ?? T)) - j.c,
    on = j.s != null && j.s <= T,
    h = on ? Math.min(T, j.h ?? T) - j.s : 0,
    ran = on && j.h != null && j.h <= T ? Math.min(T, j.e ?? T) - j.h : 0;
  c.innerHTML = `<button id="shut" aria-label="Close">×</button><h3>${esc(about(j))}</h3><p>${esc(who(j))}, ${esc(j.say)}</p><div class="seg"><u style="flex:${q || 0.01};background:#c9d6da"></u><u style="flex:${h || 0.01};background:var(--hold)"></u><u style="flex:${ran || 0.01};background:var(--run)"></u></div><div class="key"><span><b>${dur(q)}</b>queued</span><span><b>${dur(h)}</b>holding</span><span><b>${dur(ran)}</b>running</span></div><p style="margin:12px 0 0">${say(j)}. ${esc(j.short)}, ${esc(j.wf)}${j.pr ? `, #${j.pr}` : ''}${j.br ? `, ${esc(j.br)}` : ''}${on && j.host ? `, on ${esc(j.host)}` : ''}.</p>${at(j, T) === 3 && G ? `<button id="ride">${VIEW.ride}</button>` : ''}<a href="https://github.com/${j.repo.split('/').map(encodeURIComponent).join('/')}/actions/runs/${j.run}/job/${j.id}" target="_blank" rel="noopener">Open on GitHub</a>`;
  c.hidden = false;
  $('shut').onclick = () => {
    c.hidden = true;
    open = null;
  };
  if ($('ride')) $('ride').onclick = () => shoot('swim');
}
addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (open) $('shut').click();
    else if (near3()) shoot('stands');
  }
  if (e.key === ' ' && !e.target.closest('input,button,a')) {
    e.preventDefault();
    $('play').click();
  }
});
const pickRow = (e) => {
  const b = e.target.closest('[data-j]');
  if (b) show(byId.get(+b.dataset.j));
};
$('run').onclick = (e) => {
  if (e.target.closest('.more')) {
    allR = true;
    lists();
  } else pickRow(e);
};
$('wait').onclick = (e) => {
  if (e.target.closest('.more')) {
    all = true;
    lists();
  } else pickRow(e);
};
function lists() {
  const f = document.activeElement?.closest?.('#lists [data-j]')?.dataset.j;
  const A = J.filter((j) => at(j, T) && hit(j)),
    R = A.filter((j) => at(j, T) > 1).sort((a, b) => at(b, T) - at(a, T) || (at(a, T) === 3 ? prog(b, T) - prog(a, T) : a.s - b.s)),
    q = new Map();
  for (const j of A)
    if (at(j, T) === 1) {
      const k = q.get(j.run) || { j, n: 0, c: j.c };
      k.n++;
      k.c = Math.min(k.c, j.c);
      q.set(j.run, k);
    }
  const Q = [...q.values()].sort((a, b) => a.c - b.c),
    nj = Q.reduce((a, k) => a + k.n, 0);
  $('cR').textContent = R.length;
  $('cQ').textContent = nj ? `${nj} ${nj > 1 ? 'jobs' : 'job'} in ${Q.length} ${Q.length > 1 ? 'runs' : 'run'}` : '';
  $('run').innerHTML =
    R.slice(0, allR ? R.length : 16)
      .map((j) => {
        const h = at(j, T) === 2;
        return `<button class="row" data-j="${j.id}"><p><b>${esc(who(j))}</b> ${esc(j.say)}</p><div class="pb${h ? ' hd' : ''}"><u style="width:${h ? 0 : Math.max(3, prog(j, T) * 100)}%"></u></div><em style="color:var(--${h ? 'hold' : 'run'})">${dur(T - (h ? j.s : j.h))}</em></button>`;
      })
      .join('') + (R.length > 16 && !allR ? `<button class="more">Show all ${R.length} jobs</button>` : '') ||
    '<p class="none">Nothing is running.</p>';
  const N = all ? Q.length : 16;
  $('wait').innerHTML =
    Q.slice(0, N)
      .map((k) => {
        const E = live && ETA[k.j.run],
          e = E && E.length ? (E[1] < 60 ? 'next to start' : `in ${dur(E[0])} to ${dur(E[1])}`) : '';
        return `<button class="row" data-j="${k.j.id}"><p><b>${esc(who(k.j))}</b> ${esc(k.j.wf)}${k.j.pr ? ' #' + k.j.pr : ''}${k.j.title && k.j.title !== k.j.wf ? `<br><i>${esc(k.j.title)}</i>` : ''}</p><span>${k.n} ${k.n > 1 ? 'jobs' : 'job'}</span><em>${dur(T - k.c)}</em><span>${e}</span></button>`;
      })
      .join('') + (Q.length > N ? `<button class="more">Show all ${Q.length} runs</button>` : '') ||
    '<p class="none">Nobody is waiting.</p>';
  if (f) document.querySelector(`#lists [data-j="${f}"]`)?.focus({ preventScroll: true });
}

/* ---------- time ---------- */
let series = [];
function measure() {
  series = [];
  for (let i = 0; i <= 288; i++) {
    const t = START + (i * (END - START)) / 288,
      s = [0, 0, 0];
    for (const j of J) {
      const a = at(j, t);
      if (a) s[a - 1]++;
    }
    series.push(s);
  }
}
function chart() {
  const c = $('chart'),
    w = c.clientWidth,
    h = c.clientHeight,
    r = Math.min(devicePixelRatio || 1, 2),
    k = c.getContext('2d');
  c.width = w * r;
  c.height = h * r;
  k.setTransform(r, 0, 0, r, 0, 0);
  const B = h - 18,
    mx = Math.max(...series.map((s) => s[0] + s[1] + s[2]), 1),
    X = (s) => ((s - START) / (END - START)) * w,
    Y = (v) => B - (v / mx) * (B - 14);
  const area = (f, b, col) => {
    k.fillStyle = col;
    k.beginPath();
    series.forEach((s, i) => k.lineTo(X(START + (i * (END - START)) / (series.length - 1)), Y(f(s))));
    for (let i = series.length; i--;) k.lineTo(X(START + (i * (END - START)) / (series.length - 1)), Y(b(series[i])));
    k.fill();
  };
  area(
    (s) => s[2],
    () => 0,
    'rgb(94,190,193)',
  );
  area(
    (s) => s[2] + s[1],
    (s) => s[2],
    `rgb(${C.hold})`,
  );
  area(
    (s) => s[2] + s[1] + s[0],
    (s) => s[2] + s[1],
    '#4a5d65',
  );
  k.fillStyle = '#0b1215b0';
  k.fillRect(X(T), 0, w, B);
  k.font = '500 13px "Sofia Sans",system-ui,sans-serif';
  k.textBaseline = 'alphabetic';
  let d = new Date(T0 + START * 1000);
  d.setMinutes(0, 0, 0);
  const every = w < 560 ? 3 : w < 900 ? 2 : 1;
  for (let i = 0; i < 15; i++) {
    d.setHours(d.getHours() + 1);
    const s = (d - T0) / 1000;
    if (s > END) break;
    if (d.getHours() % every) continue;
    const l = d.toLocaleTimeString([], { hour: 'numeric' }),
      x = X(s);
    if (x < 14 || x > w - 22) continue;
    k.fillStyle = '#93a8af';
    k.textAlign = 'center';
    k.fillText(l, x, h - 3);
  }
  k.fillStyle = '#fff';
  k.fillRect(clamp(X(T) - 1, 0, w - 2), 0, 2, B);
  const pk = series.reduce((a, s, i) => (s[0] > series[a][0] ? i : a), 0),
    px = X(START + (pk * (END - START)) / (series.length - 1));
  k.textAlign = px > w - 90 ? 'right' : 'left';
  k.fillStyle = '#c9d6da';
  k.fillText(`${series[pk][0]} queued`, px + (px > w - 90 ? -6 : 6), 11);
}
function text() {
  const d = new Date(T0 + T * 1000),
    clock = (x) => x.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
    gone = live && trouble();
  $('when').className = gone ? 'lost' : live ? 'live' : '';
  $('when').textContent =
    gone ||
    (live
      ? `Live, ${clock(d)}`
      : catching
        ? 'Catching up to now'
        : `${playing ? 'Replay' : 'Stopped at'} ${d.toLocaleDateString([], { weekday: 'long' })}, ${clock(d)}`);
  $('nR').textContent = st.r;
  $('nH').textContent = st.h;
  $('nQ').textContent = st.q;
  $('nW').textContent = dur(st.lw);
  $('nD').textContent = st.dn;
  $('nF').textContent = st.fl;
  for (const L of lanes) {
    const p = [];
    if (L.n) p.push(L.n + ' running');
    if (L.b.length) p.push(L.b.length + ' holding');
    if (L.q.length) p.push(L.q.length + ' queued');
    L.el.lastChild.textContent = p.slice(0, 2).join(', ') || 'idle';
  }
  $('scrub').min = Math.floor(START);
  $('scrub').max = Math.ceil(END);
  $('scrub').value = T;
  $('scrub').setAttribute('aria-valuetext', d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
  $('play').textContent = moving() ? 'Pause' : 'Play';
  $('now').setAttribute('aria-pressed', live);
  document.querySelectorAll('[data-s]').forEach((o) => o.setAttribute('aria-pressed', !live && !catching && +o.dataset.s === speed));
}
let A = 0,
  catching = false;
function go(t, p) {
  live = catching = false;
  T = clamp(t, START, END);
  playing = p;
  snap();
  lastT = T;
  G?.wake(0.8);
  text();
  chart();
  lists();
  if (still) frame0();
}
function goLive(jump) {
  live = true;
  playing = catching = false;
  if (jump) {
    T = END = nowT();
    snap();
    lastT = T;
    G?.wake(0.8);
  }
  text();
  chart();
  lists();
  if (still) frame0();
}
$('play').onclick = () => {
  if (moving()) {
    live = playing = catching = false;
  } else playing = true;
  text();
  lists();
};
$('now').onclick = () => {
  if (!live) goLive(true);
};
$('scrub').oninput = (e) => (+e.target.value > END - 60 ? goLive(true) : go(+e.target.value, false));
document.querySelectorAll('[data-s]').forEach(
  (b) =>
    (b.onclick = () => {
      speed = +b.dataset.s;
      if (live || catching) go(END - 7200, true);
      else {
        playing = true;
        text();
      }
    }),
);

let pv = 0,
  tt = 0,
  lt = 0,
  mt = 0,
  ht = 0,
  cur = 0;
const model = () => ({ lanes, views: views.values(), fans: fans.values(), day, col: col?.at });
function step(ms) {
  const away = ms - pv > 4000 && pv,
    dt = Math.min(0.05, (ms - pv) / 1000 || 0.016);
  // The way into the present is timed by the clock, not by frames: on a slow
  // machine it would otherwise take a minute to get there.
  const real = Math.min(0.6, pv ? (ms - pv) / 1000 : 0.016);
  pv = ms;
  const t = ms / 1000;
  END = nowT();
  START = END - KEEP;
  if (live) T = END;
  else if (playing) {
    T = Math.min(END, T + (catching ? real : dt) * speed);
    if (T >= END - 1) goLive();
  }
  if (away) {
    snap();
    lastT = T;
  } // a tab that was asleep: show now, don't act out the hour it missed
  rate += ((moving() ? 1 : 0.045) - rate) * Math.min(1, dt * 3);
  A += dt * rate;
  cur += ((live ? 1.3 : 0) - cur) * Math.min(1, dt * 2);
  tick(dt);
  if (G) {
    if (intro > 0) {
      intro -= real;
      if (intro <= 0) {
        cam = 'stands';
        G.shot('stands');
        $('names').style.opacity = 1;
      }
    }
    if (ptr && ms - ht > 90) {
      ht = ms;
      point();
    }
    direct(ms);
    fill();
    board(ms);
    G.frame(t, dt, model(), A, rate, cur);
  }
  paint();
  moveNames();
  if (ms - tt > 120) {
    tt = ms;
    text();
    caption();
    if (playing) chart();
  }
  if (moving() && ms - lt > (live ? 1500 : 900)) {
    lt = ms;
    if (!$('lists').matches(':active')) lists();
    const c = $('card');
    if (open && !c.matches(':active') && !c.contains(document.activeElement)) show(open, true);
  }
  if (ms - mt > 60000) {
    mt = ms;
    prune();
    measure();
    chart();
  }
}
function frame0() {
  tick(0, true);
  if (G) {
    direct(0);
    fill();
    feedNew = true;
    fz = -1e9;
    board(0);
    G.frame(4, 0, model());
  }
  paint();
  moveNames();
  text();
  caption();
  chart();
}
function loop(ms) {
  step(ms);
  requestAnimationFrame(loop);
}

/* ---------- the feed ---------- */
let usual = {},
  okAt = 0,
  collected = 0,
  signedOut = false;
const med = (a) => {
  const b = [...a].sort((x, y) => x - y);
  return b[b.length >> 1];
};
const expect = (j) => Math.max(60, med(usual[j.app + j.name] || usual[j.app + j.wf] || [1200]));
function learn(j) {
  if (j.r !== 's' || j.h == null || j.e == null || j.learned) return;
  j.learned = true;
  for (const k of [j.app + j.name, j.app + j.wf]) {
    const a = (usual[k] ??= []);
    a.push(j.e - j.h);
    if (a.length > 60) a.shift();
  }
}
function merge(p) {
  const off = Math.round((p.t0 - T0) / 1000),
    t = nowT(),
    sh = (v) => (v == null ? null : v + off),
    seen = new Set();
  ETA = p.eta;
  collected = p.collectedAt;
  for (const [id, r, name, c, s, h, e, res, host] of p.jobs) {
    const [run, app, repo, wf, pr, br, title] = p.runs[r];
    let j = byId.get(id);
    if (!j) {
      j = {
        id,
        run,
        repo,
        short: repo.split('/').pop(),
        wf,
        pr,
        br,
        title,
        name,
        say: nice(name),
        kind: kindOf(name, wf),
        text: [name, app, repo, wf, pr, br, title].join(' ').toLowerCase(),
      };
      j.lane = laneBy[app] || laneBy[OTHER];
      j.app = j.lane?.name ?? app;
      j.home = app === OTHER ? j.short : app; // its own app's name, also when it shares a lane
      j.news = e != null && sh(e) > t - 240;
      byId.set(id, j);
      J.push(j);
    }
    Object.assign(j, { c: sh(c), s: sh(s), h: sh(h), e: sh(e), r: res, host });
    if (e == null) {
      seen.add(id);
      j.miss = null;
    }
  }
  // The feed names every open job each time. One it stops naming has finished and
  // the next answer says how; past that, nobody is following it any more.
  for (const j of J)
    if (j.e == null && !seen.has(j.id)) {
      j.miss ??= t;
      if (t - j.miss > 120) {
        j.e = t;
        j.s = j.h = null;
        j.r = 'c';
      }
    }
  for (const j of J) learn(j);
  J.sort((a, b) => (b.e ?? Infinity) - (a.e ?? Infinity) || b.id - a.id); // the seats are filled newest first
}
function prune() {
  const old = (j) => j.e != null && j.e < START - 60 && j !== open;
  if (J.some(old)) {
    for (const j of J)
      if (old(j)) {
        byId.delete(j.id);
        views.delete(j);
      }
    J = J.filter((j) => !old(j));
  }
}
function trouble() {
  if (signedOut) return 'Signed out. Reload the page to sign in.';
  const at = (x) => new Date(x).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (Date.now() - okAt > 75000) return `No answer since ${at(okAt)}. Trying again.`;
  return collected && Date.now() + skew - collected > 240000 ? `The collector stopped at ${at(collected)}.` : '';
}
async function ask(minutes) {
  const r = await fetch(`/api/lanes?minutes=${minutes}`, { cache: 'no-store', headers: { accept: 'application/json' } });
  signedOut = r.status === 401 || r.status === 403 || r.redirected;
  if (!r.ok || r.redirected) throw new Error(`/api/lanes answered ${r.status}`);
  const p = await r.json();
  skew = p.now - Date.now();
  okAt = Date.now();
  return p;
}
let asking = false,
  again = false;
async function pull() {
  if (asking) {
    again = true;
    return;
  }
  asking = true;
  try {
    merge(await ask(clamp(Math.ceil((Date.now() - okAt) / 60000) + 10, 15, KEEP / 60)));
    for (const j of J) if (j.exp == null) j.exp = expect(j);
    if (still && live) goLive(true);
  } catch (e) {
    console.warn(e.message);
  }
  asking = false;
  if (again) {
    again = false;
    pull();
  }
}
function listen() {
  new EventSource('/api/stream?view=beat').onmessage = pull;
  setInterval(() => {
    if (Date.now() - okAt > 25000) pull();
  }, 10000); // the stream can die quietly behind a proxy
  addEventListener('visibilitychange', () => {
    if (!document.hidden) pull();
  });
}

async function start() {
  const p = await ask(KEEP / 60);
  T0 = p.t0;
  END = nowT();
  START = END - KEEP;
  const n = {};
  for (const j of p.jobs) {
    const a = p.runs[j[1]][1];
    n[a] = (n[a] || 0) + 1;
  }
  const top = Object.keys(n)
    .filter((a) => a !== OTHER)
    .sort((a, b) => n[b] - n[a])
    .slice(0, MAX_LANES - 1);
  lanes = [OTHER, ...top].map((name) => ({ name, slots: [], hh: 1, z: 0, h: 1 }));
  laneBy = Object.fromEntries(lanes.map((L) => [L.name, L]));
  merge(p);
  for (const j of J) {
    j.exp = expect(j);
    j.news = false;
  }
  measure();
  names();
  try {
    await Promise.race([document.fonts?.load('600 40px "Sofia Sans Extra Condensed"'), new Promise((r) => setTimeout(r, 1500))]);
    const { createScene } = await import(VIEW.scene);
    G = createScene({ water: $('water'), still, laneCount: lanes.length });
  } catch (e) {
    console.error(e);
    $('names').hidden = true;
    $('water').insertAdjacentHTML('afterend', `<p id="off">This browser could not start the 3D ${VIEW.what}. The lists below show every job.</p>`);
  }
  size();
  if (still) goLive(true);
  else {
    speed = 120;
    go(END - 600, true);
    catching = true;
  }
  if (!G || still) $('names').style.opacity = 1;
  if (G && !still) {
    cam = 'under';
    star();
    G.shot('under');
    G.hero(hero);
    G.cut();
  }
  new ResizeObserver(() => {
    if (pool.clientWidth !== W || pool.clientHeight !== H) {
      size();
      snap();
      G?.cut();
      moveNames();
      chart();
      if (still) frame0();
    }
  }).observe(pool);
  document.fonts?.ready.then(chart);
  listen();
  if (still) {
    frame0();
    setInterval(() => {
      if (live && !open) {
        END = nowT();
        START = END - KEEP;
        goLive(true);
      }
    }, 5000);
  } else requestAnimationFrame(loop);
}
start().catch((e) => {
  $('when').textContent = signedOut ? 'Signed out. Reload the page to sign in.' : 'The jobs did not load. Reload the page to try again.';
  console.error(e);
});
