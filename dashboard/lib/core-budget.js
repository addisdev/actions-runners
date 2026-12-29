// What if heavy jobs were admitted by the cores they use instead of by count?
//
// Two parts, both read-only. fitCores() turns core samples (lib/core-samples.js)
// into cores per job class. replay() runs the recorded slot log through the
// heavy lane twice, once with the limit that was in force (a count) and once
// with a budget of cores, everything else the same. The hook knows nothing of
// this file: it answers a question, it decides nothing.
//
// A class is "owner/repo:job", the job id the hook sees. Two workflows of one
// repository that share a job id are one class here, as they are in the hook.

const DAY_S = 86_400;
const HOUR_MS = 3_600_000;
// At this share of the host's cores a sample no longer says how much its jobs
// wanted, only that it was at least this much.
const FULL = 0.95;
export const MIN_DAYS = 3;
export const MIN_CLASS_SAMPLES = 60;
// Heavy slot time that may rest on classes with too few samples of their own.
export const MAX_UNKNOWN_SHARE = 0.2;

const BASE = '(host)';
const LIGHT = '(light jobs)';
const POOLED = '(other heavy)';

const isLight = (lane) => lane === 'light';

const pct = (values, p) => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
};

function occupancy(slots) {
  const m = new Map();
  for (const [cls, lane] of slots) {
    const k = isLight(lane) ? LIGHT : cls;
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
}

/**
 * Cores per job class, by non-negative least squares:
 *
 *   cores in use = the host itself + sum of (jobs of a class running x its cores)
 *
 * Cores are an average over the minute and slots are read at its end, so a
 * minute's jobs are the mean of the slots at both ends. Light jobs are one term.
 * A full host is a lower bound: it counts only while the fit says less than it
 * used. Classes that always run together cannot be told apart, so each leans
 * lightly on the heavy average rather than taking an arbitrary split.
 *
 * @param {Array<{ts,interval_s,cores_used,cores_total,slots:Array}>} samples - oldest first
 */
export function fitCores(samples, { minSamples = MIN_CLASS_SAMPLES } = {}) {
  const rows = [];
  let prev = null;
  for (const s of samples) {
    const jobs = occupancy(s.slots);
    // Only when the sample before it is the start of this one's interval.
    if (prev && s.interval_s <= 180 && Math.abs(s.ts - s.interval_s * 1000 - prev.ts) < 5000) {
      const mean = new Map();
      for (const m of [prev.jobs, jobs]) for (const [k, n] of m) mean.set(k, (mean.get(k) ?? 0) + n / 2);
      rows.push({ y: s.cores_used, full: s.cores_used >= FULL * s.cores_total, jobs: mean });
    }
    prev = { ts: s.ts, jobs };
  }
  const seen = new Map();
  for (const r of rows) for (const k of r.jobs.keys()) seen.set(k, (seen.get(k) ?? 0) + 1);
  const coresTotal = samples.at(-1)?.cores_total ?? null;
  const out = {
    days: samples.reduce((a, s) => a + Math.min(s.interval_s, 180), 0) / DAY_S,
    samples: rows.length,
    fullShare: rows.length ? rows.filter((r) => r.full).length / rows.length : 0,
    coresTotal,
    typicalMiss: null,
    base: 0,
    light: 0,
    heavyAverage: null,
    classes: new Map(),
  };
  if (!rows.length) return out;

  const heavy = [...seen.keys()].filter((k) => k !== LIGHT);
  const known = heavy.filter((k) => seen.get(k) >= minSamples);
  const isKnown = new Set(known);

  const solve = (names, column, toward) => {
    const at = new Map(names.map((n, i) => [n, i]));
    const x = rows.map((r) => {
      const v = new Array(names.length).fill(0);
      v[0] = 1;
      for (const [k, n] of r.jobs) v[at.get(column(k))] += n;
      return v;
    });
    let c = names.map((n) => (n === BASE ? 0 : 1));
    let used = '';
    for (let round = 0; round < 25; round += 1) {
      const says = x.map((v) => v.reduce((a, b, i) => a + b * c[i], 0));
      const keep = rows.map((r, i) => !r.full || says[i] < r.y);
      const key = keep.map((k) => (k ? 1 : 0)).join('');
      if (key === used) break;
      used = key;
      const n = names.length;
      const A = Array.from({ length: n }, () => new Array(n).fill(0));
      const b = new Array(n).fill(0);
      x.forEach((v, r) => {
        if (!keep[r]) return;
        for (let i = 0; i < n; i += 1) {
          if (!v[i]) continue;
          b[i] += v[i] * rows[r].y;
          for (let j = 0; j < n; j += 1) A[i][j] += v[i] * v[j];
        }
      });
      if (toward != null) {
        names.forEach((name, i) => {
          if (name === BASE || name === LIGHT) return;
          A[i][i] += 5;
          b[i] += 5 * toward;
        });
      }
      // Coordinate descent, each figure kept between zero and the whole host.
      for (let sweep = 0; sweep < 5000; sweep += 1) {
        let moved = 0;
        for (let i = 0; i < n; i += 1) {
          if (!A[i][i]) continue;
          let g = b[i];
          for (let j = 0; j < n; j += 1) if (j !== i) g -= A[i][j] * c[j];
          const next = Math.min(coresTotal, Math.max(0, g / A[i][i]));
          moved = Math.max(moved, Math.abs(next - c[i]));
          c[i] = next;
        }
        if (moved < 1e-5) break;
      }
    }
    const says = x.map((v) => v.reduce((a, b, i) => a + b * c[i], 0));
    return { c: new Map(names.map((n, i) => [n, c[i]])), says };
  };

  const first = solve([BASE, LIGHT, POOLED], (k) => (k === LIGHT ? LIGHT : POOLED), null);
  out.heavyAverage = heavy.length ? first.c.get(POOLED) : null;
  const names = [BASE, LIGHT, ...known, ...(known.length < heavy.length ? [POOLED] : [])];
  const fit = solve(names, (k) => (k === LIGHT || isKnown.has(k) ? k : POOLED), out.heavyAverage);
  out.base = fit.c.get(BASE);
  out.light = fit.c.get(LIGHT);
  out.typicalMiss = pct(rows.flatMap((r, i) => (r.full ? [] : [Math.abs(r.y - fit.says[i])])), 50);
  for (const k of heavy) {
    const full = rows.filter((r) => r.full && r.jobs.has(k)).length;
    out.classes.set(k, {
      samples: seen.get(k),
      cores: isKnown.has(k) ? fit.c.get(k) : null, // null: too few samples of its own
      // Mostly seen on a full host, where nothing shows how much more it wanted.
      atLeast: full > seen.get(k) / 2,
    });
  }
  return out;
}

/** A job's cores: its class's own figure, or the average where there is none. */
export function coresOf(fit, job) {
  if (isLight(job.lane)) return fit.light;
  return fit.classes.get(job.cls)?.cores ?? fit.heavyAverage ?? 0;
}

const STARTS = new Set(['admitted', 'timeout']);
const HOLDS = new Set(['held', 'continued-hold', 'hold-reason', 'budget-spent']);
const MEMORY = /^memory pressure at |swap-ins\/s, above /;
const DISK = /GB (?:plain )?disk free, below /;

/**
 * The slot log as jobs, the limits in force over time, and the stretches in
 * which memory or disk held jobs whatever the limits said.
 * @param {Array} events - admission_events_dedup rows of one host, oldest first
 */
export function jobsFromEvents(events, { until = Infinity } = {}) {
  const jobs = [];
  const open = new Map();
  const holding = new Map();
  const limits = [];
  const blocks = [];
  let gaveUp = 0;
  for (const e of events) {
    const hold = holding.get(e.runner);
    if (hold) {
      blocks.push({ from: hold.ts, to: Math.min(e.ts, until), all: hold.all });
      holding.delete(e.runner);
    }
    if (HOLDS.has(e.event) && (MEMORY.test(e.reason ?? '') || DISK.test(e.reason ?? ''))) {
      holding.set(e.runner, { ts: e.ts, all: DISK.test(e.reason) });
    }
    if (e.heavy_limit != null) {
      const last = limits.at(-1);
      if (!last || last.heavy !== e.heavy_limit || last.light !== e.light_limit || last.total !== e.total_limit) {
        limits.push({ ts: e.ts, heavy: e.heavy_limit, light: e.light_limit, total: e.total_limit });
      }
    }
    if (STARTS.has(e.event)) {
      const job = {
        cls: `${e.repo || '?'}:${e.job || '?'}`,
        lane: e.lane || 'heavy',
        run: e.run_id,
        arrival: e.ts - (e.waited_s ?? 0) * 1000,
        start: e.ts,
        ranS: null,
      };
      jobs.push(job);
      open.set(e.runner, job);
    } else if (e.event === 'released') {
      const job = open.get(e.runner);
      if (job && job.run === e.run_id) job.ranS = Math.max(1, e.ran_s || (e.ts - job.start) / 1000);
      open.delete(e.runner);
    } else if (e.event === 'cancelled' || e.event === 'orphaned') {
      gaveUp += 1;
    }
  }
  // A job whose end was never logged, or that still runs: its class's median.
  const runs = new Map();
  for (const j of jobs) {
    if (j.ranS == null) continue;
    for (const k of [j.cls, isLight(j.lane) ? LIGHT : POOLED]) {
      if (!runs.has(k)) runs.set(k, []);
      runs.get(k).push(j.ranS);
    }
  }
  const median = new Map([...runs].map(([k, v]) => [k, pct(v, 50)]));
  let guessed = 0;
  for (const j of jobs) {
    j.expectedS = median.get(j.cls) ?? null;
    if (j.ranS == null) {
      j.ranS = j.expectedS ?? median.get(isLight(j.lane) ? LIGHT : POOLED) ?? 1;
      guessed += 1;
    }
  }
  return { jobs, limits, blocks, gaveUp, guessed };
}

// How fast every job runs while together they want `demand` cores.
const speedAt = (demand, cores) => (demand > cores ? cores / demand : 1);

/**
 * Each job's length had the host never been short of cores: its recorded slot
 * time, less what the jobs beside it cost it. Sets job.cores and job.workS.
 */
export function workOf(jobs, fit) {
  const marks = [];
  for (const j of jobs) {
    j.cores = coresOf(fit, j);
    marks.push({ ts: j.start, j, begin: true }, { ts: j.start + j.ranS * 1000, j, begin: false });
  }
  marks.sort((a, b) => a.ts - b.ts);
  let demand = fit.base;
  let done = 0;
  let at = marks[0]?.ts ?? 0;
  for (const m of marks) {
    done += ((m.ts - at) / 1000) * speedAt(demand, fit.coresTotal);
    at = m.ts;
    if (m.begin) { m.j.workS = -done; demand += m.j.cores; } else { m.j.workS += done; demand -= m.j.cores; }
  }
  return jobs;
}

/**
 * One pass of the lanes over the jobs.
 *
 * The host shares its cores evenly: when the running jobs want more than it
 * has, all of them slow by the same factor. The light, total and Simulator
 * limits and the recorded memory and disk holds apply to both rules.
 *
 * @param {object} o
 * @param {number|null} o.budget - cores the heavy jobs may use together; null: the count in force
 * @param {'fifo'|'short'} o.order - FLEET_ADMIT_ORDER: 'short' is enforce
 * @param {boolean} o.endless - keep the heavy line full, to see what the lane can carry
 */
export function simulate({
  jobs, limits, blocks, fit, from, until, budget = null, order = 'fifo', ageS = 600, simulatorMax = 0, endless = false,
}) {
  const byArrival = [...jobs].sort((a, b) => a.arrival - b.arrival);
  const supply = endless ? byArrival.filter((j) => !isLight(j.lane)) : [];
  const arrivals = endless ? byArrival.filter((j) => isLight(j.lane)) : byArrival;
  const changes = [...limits.map((l) => l.ts), ...blocks.flatMap((b) => [b.from, b.to])].sort((a, b) => a - b);
  const byStart = [...blocks].sort((a, b) => a.from - b.from);
  const lines = { heavy: [], light: [] };
  let running = [];
  const finished = [];
  let t = arrivals[0]?.arrival ?? supply[0]?.arrival ?? 0;
  if (endless) t = Math.min(t, supply[0]?.arrival ?? t);
  let next = 0;
  let change = 0;
  let fed = 0;
  let limitAt = 0;
  let blockAt = 0;
  let active = [];
  let peakHeavy = 0;
  let heavyMs = 0;

  const pickHeavy = (simBusy) => {
    let best = null;
    for (const w of lines.heavy) {
      if (simulatorMax > 0 && w.lane === 'simulator' && simBusy >= simulatorMax) continue;
      if (order !== 'short') return w;
      if (t - w.arrival >= ageS * 1000) return w; // the oldest past the bound; arrivals are in order
      if (!best || (w.expectedS ?? Infinity) < (best.expectedS ?? Infinity)) best = w;
    }
    return best;
  };

  const admit = () => {
    while (limitAt + 1 < limits.length && limits[limitAt + 1].ts <= t) limitAt += 1;
    while (blockAt < byStart.length && byStart[blockAt].from <= t) { active.push(byStart[blockAt]); blockAt += 1; }
    active = active.filter((b) => b.to > t);
    if (active.some((b) => b.all)) return;
    const limit = limits[limitAt];
    const heavyHeld = active.length > 0;
    for (;;) {
      if (running.length >= limit.total) return;
      const heavy = running.filter((r) => !isLight(r.job.lane));
      let job = null;
      if (lines.light.length && running.length - heavy.length < limit.light) {
        [job] = lines.light;
      } else if (!heavyHeld) {
        while (endless && supply.length && lines.heavy.length < 20) {
          lines.heavy.push({ ...supply[fed % supply.length], arrival: t });
          fed += 1;
        }
        job = pickHeavy(heavy.filter((r) => r.job.lane === 'simulator').length);
        if (job && budget == null && heavy.length >= limit.heavy) job = null;
        // One heavy job always runs, however many cores it wants.
        if (job && budget != null && heavy.length
          && heavy.reduce((a, r) => a + r.job.cores, 0) + job.cores > budget + 1e-9) job = null;
      }
      if (!job) return;
      const line = isLight(job.lane) ? lines.light : lines.heavy;
      line.splice(line.indexOf(job), 1);
      running.push({ job, start: t, left: Math.max(job.workS, 0.001) });
      peakHeavy = Math.max(peakHeavy, running.filter((r) => !isLight(r.job.lane)).length);
    }
  };

  admit();
  for (;;) {
    const speed = speedAt(fit.base + running.reduce((a, r) => a + r.job.cores, 0), fit.coresTotal);
    const ends = running.reduce((a, r) => Math.min(a, r.left), Infinity);
    const to = Math.min(
      arrivals[next]?.arrival ?? Infinity,
      changes[change] ?? Infinity,
      t + (ends / speed) * 1000,
      endless ? until : Infinity,
    );
    if (to === Infinity) break;
    const s = Math.max(0, to - t) / 1000;
    const inWindow = Math.max(0, Math.min(to, until) - Math.max(t, from));
    heavyMs += inWindow * running.filter((r) => !isLight(r.job.lane)).length;
    for (const r of running) r.left -= s * speed;
    t = Math.max(t, to);
    running = running.filter((r) => {
      if (r.left > 1e-6) return true;
      finished.push({ job: r.job, start: r.start, end: t });
      return false;
    });
    while (change < changes.length && changes[change] <= t) change += 1;
    while (next < arrivals.length && arrivals[next].arrival <= t) {
      const j = arrivals[next];
      lines[isLight(j.lane) ? 'light' : 'heavy'].push(j);
      next += 1;
    }
    if (endless && t >= until) break;
    admit();
  }
  // Jobs still running when an endless pass stops did start: they count too.
  const started = [...finished, ...running.map((r) => ({ job: r.job, start: r.start, end: null }))];
  return { started, peakHeavy, meanHeavy: heavyMs / (until - from) };
}

function measure(sim, { from, until, endless = false }) {
  const days = (until - from) / (DAY_S * 1000);
  const heavy = sim.started.filter((r) => !isLight(r.job.lane));
  const light = sim.started.filter((r) => isLight(r.job.lane));
  const inside = (r) => r.start >= from && r.start < until;
  // Waits are counted for the jobs that asked inside the window.
  const asked = (r) => r.job.arrival >= from && r.job.arrival < until;
  const waitedH = (list) => list.filter(asked).reduce((a, r) => a + (r.start - r.job.arrival), 0) / HOUR_MS;
  const lengths = heavy.filter((r) => inside(r) && r.end != null).map((r) => (r.end - r.start) / 60_000);
  const out = {
    heavyPerDay: heavy.filter(inside).length / days,
    slotMinP50: pct(lengths, 50),
    slotMinP90: pct(lengths, 90),
    peakHeavy: sim.peakHeavy,
    meanHeavy: sim.meanHeavy,
  };
  if (endless) return out;
  const classes = new Map();
  for (const r of heavy.filter(asked)) {
    const c = classes.get(r.job.cls) ?? { jobs: 0, waitedH: 0 };
    c.jobs += 1;
    c.waitedH += (r.start - r.job.arrival) / HOUR_MS;
    classes.set(r.job.cls, c);
  }
  return { ...out, heavyWaitedH: waitedH(heavy), lightWaitedH: waitedH(light), classes };
}

/**
 * The whole comparison, or why there is not enough data for one.
 * @param {object} o - fit, events (one host, oldest first, from before `from`), from, until
 */
export function coreBudgetReport({
  fit, events, from, until, budget = 16, order = 'fifo', ageS = 600, simulatorMax = 0,
  minDays = MIN_DAYS, maxUnknownShare = MAX_UNKNOWN_SHARE,
}) {
  const missing = [];
  if (fit.days < minDays) missing.push(`core samples cover ${fit.days.toFixed(1)} days; at least ${minDays} are needed`);
  const log = jobsFromEvents(events, { until });
  if (!log.limits.length) missing.push('the slot log has no lane limits in this window (FLEET_ADMIT_LANES is off, or nothing ran)');
  const inWindow = log.jobs.filter((j) => j.start >= from && j.start < until && !isLight(j.lane));
  if (!inWindow.length) missing.push('no heavy job started in this window');
  const slotS = inWindow.reduce((a, j) => a + j.ranS, 0);
  const unknown = new Map();
  for (const j of inWindow) {
    if (fit.classes.get(j.cls)?.cores != null) continue;
    unknown.set(j.cls, (unknown.get(j.cls) ?? 0) + j.ranS);
  }
  const unknownShare = slotS ? [...unknown.values()].reduce((a, b) => a + b, 0) / slotS : 0;
  if (inWindow.length && unknownShare > maxUnknownShare) {
    missing.push(`${Math.round(unknownShare * 100)}% of heavy slot time is in classes with too few samples; at most ${Math.round(maxUnknownShare * 100)}% may be`);
  }
  const base = { from, until, budget, order, unknown: [...unknown.keys()].sort(), unknownShare };
  if (missing.length) return { ok: false, missing, ...base };

  workOf(log.jobs, fit);
  const shared = { ...log, fit, from, until, order, ageS, simulatorMax };
  const run = (b, endless) => measure(simulate({ ...shared, budget: b, endless }), { from, until, endless });
  const count = run(null, false);
  const cores = run(budget, false);
  const classes = [...new Set([...count.classes.keys(), ...cores.classes.keys()])].map((cls) => {
    const a = count.classes.get(cls) ?? { jobs: 0, waitedH: 0 };
    const b = cores.classes.get(cls) ?? { jobs: 0, waitedH: 0 };
    return { cls, cores: fit.classes.get(cls)?.cores ?? null, jobs: a.jobs, countWaitedH: a.waitedH, budgetWaitedH: b.waitedH, changeH: b.waitedH - a.waitedH };
  }).sort((a, b) => a.changeH - b.changeH);
  const asked = log.jobs.filter((j) => !isLight(j.lane) && j.arrival >= from && j.arrival < until);
  return {
    ok: true,
    ...base,
    recorded: {
      heavyPerDay: inWindow.length / ((until - from) / (DAY_S * 1000)),
      heavyWaitedH: asked.reduce((a, j) => a + (j.start - j.arrival), 0) / HOUR_MS,
      slotMinP50: pct(inWindow.map((j) => j.ranS / 60), 50),
      slotMinP90: pct(inWindow.map((j) => j.ranS / 60), 90),
    },
    count,
    budgeted: cores,
    fullLine: { count: run(null, true), budgeted: run(budget, true) },
    classes,
    gaveUp: log.gaveUp,
    guessed: log.guessed,
    simulatorMax,
    simulatorJobs: inWindow.filter((j) => j.lane === 'simulator').length,
  };
}
