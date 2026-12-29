// The core budget question (lib/core-budget.js) and the samples it rests on
// (lib/core-samples.js), with made-up jobs whose answers are known.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../lib/db.js';
import {
  coresBetween, cpuTotals, readSlots, startCoreSampler, storeCoreSamples, CORE_SAMPLE_BACKLOG,
} from '../lib/core-samples.js';
import { fitCores, jobsFromEvents, workOf, simulate, coreBudgetReport } from '../lib/core-budget.js';
import { hostRoutes } from '../lib/routes-hosts.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const T0 = Date.UTC(2026, 0, 5);
const MIN = 60_000;
const DAY = 86_400_000;
const near = (a, b, by) => assert.ok(Math.abs(a - b) <= by, `${a} is not within ${by} of ${b}`);

const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'cores-')); dirs.push(d); return d; };
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// A minute-by-minute history: jobs(i) lists the jobs running at minute i.
function history(minutes, jobs, cores, { total = 18, base = 1 } = {}) {
  const want = (list) => list.reduce((a, [c]) => a + cores[c], base);
  return Array.from({ length: minutes }, (_, i) => {
    const mean = (want(jobs(i)) + want(jobs(Math.max(0, i - 1)))) / 2;
    return { ts: T0 + i * MIN, interval_s: 60, cores_total: total, cores_used: Math.min(total, mean), slots: jobs(i) };
  });
}

describe('core samples', () => {
  test('cores in use are the busy share of the counters times the cores', () => {
    const cpu = (busy, idle) => ({ times: { user: busy, nice: 0, sys: 0, irq: 0, idle } });
    const a = cpuTotals([cpu(100, 100), cpu(0, 200)]);
    const b = cpuTotals([cpu(1100, 100), cpu(500, 700)]);
    assert.equal(coresBetween(a, b), 1.5);
    assert.equal(coresBetween(b, a), null, 'counters that went back say nothing');
    assert.equal(coresBetween(a, a), null, 'no time passed');
  });

  test('slots are read as the hook writes them, without the dead ones', async () => {
    const root = tmp();
    assert.deepEqual(await readSlots(root), [], 'no admission folder');
    const slots = join(root, '.admission', 'slots');
    mkdirSync(slots, { recursive: true });
    const slot = (name, pid, job, lane) => writeFileSync(join(slots, name),
      `pid=${pid}\nowner=worker\nts=1\nrunner=${name}\nrepo=contoso/app\nrun=7\njob=${job}\nlane=${lane}\n`);
    slot('a', 11, 'test', 'heavy');
    slot('b', 12, 'lint', 'light');
    slot('c', 13, 'gone', 'heavy');
    slot('d', 14, 'old-hook', '');
    assert.deepEqual(await readSlots(root, { alive: (pid) => pid !== 13 }), [
      ['contoso/app:lint', 'light'], ['contoso/app:old-hook', 'heavy'], ['contoso/app:test', 'heavy'],
    ]);
  });

  test('the sampler hands over what it measured, and stops', async () => {
    let busy = 0;
    const got = await new Promise((resolve) => {
      const stop = startCoreSampler({
        root: tmp(), everyMs: 10, onSample: (s) => { stop(); resolve(s); },
        cpu: () => { busy += 50; return { busy, total: busy * 2, cores: 4 }; },
      });
      setTimeout(() => {}, 1000).unref();
      // The sampler's own timer is unref'd: keep the process here for it.
      const hold = setInterval(() => {}, 5);
      setTimeout(() => clearInterval(hold), 500);
    });
    assert.equal(got.coresUsed, 2);
    assert.equal(got.coresTotal, 4);
    assert.deepEqual(got.slots, []);
  });

  test('a sample offered twice is stored once, and a bad one is dropped but taken', () => {
    const db = openDb(join(tmp(), 'f.db'));
    const s = { ts: T0, intervalS: 60, coresUsed: 3, coresTotal: 8, slots: [['contoso/app:test', 'heavy']] };
    const bad = [null, { ...s, coresUsed: 9 }, { ...s, ts: 'x' }, { ...s, slots: [['x']] }];
    assert.equal(storeCoreSamples(db, 'mac-2', [s, s, ...bad]), 6);
    storeCoreSamples(db, 'mac-1', [s]);
    const rows = db.prepare('SELECT host_id, cores_used, slots FROM core_samples ORDER BY host_id').all();
    assert.deepEqual(rows.map((r) => r.host_id), ['mac-1', 'mac-2'], 'two hosts in one second both stay');
    assert.equal(rows[0].slots, '[["contoso/app:test","heavy"]]');
    assert.equal(storeCoreSamples(db, 'mac-1', new Array(500).fill(null)), CORE_SAMPLE_BACKLOG);
    db.close();
  });

  test('a heartbeat with samples stores them and says how many it took; one without says nothing', async () => {
    const db = openDb(join(tmp(), 'f.db'));
    const beat = async (extra) => {
      const seen = {};
      const ctx = {
        CONFIG: { databaseUrl: null }, MAX_HOST_RUNNERS: 256, db, num: (v) => v ?? null,
        warn: (...a) => assert.fail(a.join(' ')), authorizeHost: () => ({ ok: true }),
        stmt: { upsertHost: { run() {} }, insertHeartbeat: { run() {} } },
        hostState: new Map(), claimLocalCommands: () => [],
      };
      const req = {
        headers: { authorization: `Bearer ${'a'.repeat(64)}` },
        async* [Symbol.asyncIterator]() { yield JSON.stringify({ id: 'mac-2', name: 'mac-2', runners: [], ...extra }); },
      };
      await hostRoutes(ctx)['POST /api/host/heartbeat']({ req, res: { writeHead() {}, end(t) { seen.body = JSON.parse(t); } } });
      return seen.body;
    };
    const s = { ts: T0, intervalS: 60, coresUsed: 3, coresTotal: 8, slots: [] };
    assert.equal((await beat({ coreSamples: [s] })).coreSamplesAccepted, 1);
    assert.deepEqual(await beat({}), { ok: true, commands: [] });
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM core_samples WHERE host_id = 'mac-2'").get().n, 1);
    db.close();
  });
});

describe('cores per job class', () => {
  const cores = { 'o/a:build': 9, 'o/a:test': 2, 'o/b:web': 3, 'o/c:lint': 0.5 };
  const mix = (i) => {
    const on = [];
    if (i % 90 < 40) on.push(['o/a:build', 'heavy']);
    if (i % 70 < 45) on.push(['o/a:test', 'heavy']);
    if (i % 55 < 20) on.push(['o/b:web', 'simulator']);
    if (i % 9 < 4) on.push(['o/c:lint', 'light']);
    return on;
  };

  test('finds what each class uses from the host total', () => {
    const fit = fitCores(history(5 * 1440, mix, cores));
    near(fit.days, 5, 0.01);
    near(fit.base, 1, 0.1);
    near(fit.light, 0.5, 0.1);
    near(fit.classes.get('o/a:build').cores, 9, 0.15);
    near(fit.classes.get('o/a:test').cores, 2, 0.15);
    near(fit.classes.get('o/b:web').cores, 3, 0.15);
    assert.equal(fit.classes.has('o/c:lint'), false, 'light jobs are one term');
    assert.equal(fit.classes.get('o/a:build').atLeast, false);
  });

  test('two jobs of one class count twice', () => {
    const two = (i) => (i % 60 < 30 ? [['o/a:test', 'heavy'], ['o/a:test', 'heavy']] : []);
    near(fitCores(history(3000, two, cores)).classes.get('o/a:test').cores, 2, 0.1);
  });

  test('a full host does not make a class look small', () => {
    // Together they want 21 of 18 cores; alone each shows its own figure.
    const big = { 'o/a:x': 12, 'o/a:y': 8 };
    const both = (i) => [...(i % 60 < 40 ? [['o/a:x', 'heavy']] : []), ...(i % 90 < 45 ? [['o/a:y', 'heavy']] : [])];
    const fit = fitCores(history(4000, both, big));
    assert.ok(fit.fullShare > 0.2);
    near(fit.classes.get('o/a:x').cores, 12, 0.3);
    near(fit.classes.get('o/a:y').cores, 8, 0.3);
  });

  test('a class seen mostly on a full host is marked as a lower bound', () => {
    const fit = fitCores(history(2000, (i) => (i % 50 < 25 ? [['o/a:x', 'heavy']] : []), { 'o/a:x': 40 }));
    assert.equal(fit.classes.get('o/a:x').atLeast, true);
    assert.ok(fit.classes.get('o/a:x').cores >= 16);
  });

  test('a class with too few samples gets no figure of its own', () => {
    const rare = (i) => [...mix(i), ...(i > 100 && i < 120 ? [['o/d:rare', 'heavy']] : [])];
    const fit = fitCores(history(3000, rare, { ...cores, 'o/d:rare': 5 }));
    assert.equal(fit.classes.get('o/d:rare').cores, null);
    assert.ok(fit.classes.get('o/d:rare').samples < 60);
  });

  test('a gap between samples is not read as a minute of work', () => {
    const rows = history(400, mix, cores).filter((_, i) => i < 100 || i > 300);
    assert.equal(fitCores(rows).samples, rows.length - 2);
  });

  test('no samples is no fit, not an error', () => {
    const fit = fitCores([]);
    assert.equal(fit.samples, 0);
    assert.equal(fit.days, 0);
  });
});

// A slot log line; ts in minutes from T0.
const ev = (min, event, runner, job, o = {}) => ({
  ts: T0 + min * MIN, event, runner, repo: 'o/a', run_id: `${runner}-${o.run ?? 1}`, job, lane: 'heavy',
  waited_s: 0, ran_s: 0, heavy_limit: 4, light_limit: 12, total_limit: 14, ...o,
});
const fitWith = (cores, o = {}) => ({
  days: 7, samples: 9999, fullShare: 0, coresTotal: 18, base: 0, light: 0.5, heavyAverage: 3, typicalMiss: 0,
  classes: new Map(Object.entries(cores).map(([k, c]) => [k, { samples: 999, cores: c }])), ...o,
});

describe('the slot log as jobs', () => {
  test('a job is its admission and its release; its arrival is its wait earlier', () => {
    const { jobs, guessed } = jobsFromEvents([
      ev(0, 'held', 'r1', 'test'), ev(5, 'admitted', 'r1', 'test', { waited_s: 300 }),
      ev(25, 'released', 'r1', 'test', { ran_s: 1200 }),
      ev(30, 'admitted', 'r1', 'test', { run: 2 }),
    ]);
    assert.equal(jobs.length, 2);
    assert.equal(jobs[0].arrival, T0);
    assert.equal(jobs[0].ranS, 1200);
    assert.equal(jobs[1].ranS, 1200, 'no logged end: the median of its class');
    assert.equal(guessed, 1);
  });

  test('memory and disk holds become stretches; a full lane does not', () => {
    const { blocks, limits, gaveUp } = jobsFromEvents([
      ev(0, 'held', 'r1', 'test', { reason: 'memory pressure at kernel level 4, at or above the heavy-job limit of 4' }),
      ev(3, 'hold-reason', 'r1', 'test', { reason: '4 heavy job(s) already running, at the heavy limit of 4' }),
      ev(4, 'held', 'r2', 'test', { reason: '140 GB disk free, below the 150 GB floor' }),
      ev(6, 'cancelled', 'r2', 'test'),
      ev(8, 'admitted', 'r1', 'test', { heavy_limit: 2 }),
    ]);
    assert.deepEqual(blocks, [
      { from: T0, to: T0 + 3 * MIN, all: false }, { from: T0 + 4 * MIN, to: T0 + 6 * MIN, all: true },
    ]);
    assert.deepEqual(limits.map((l) => l.heavy), [4, 2]);
    assert.equal(gaveUp, 1);
  });
});

describe('the replay', () => {
  // n jobs that all arrive at minute 0, each `run` minutes long on an idle host.
  const batch = (n, job, run, o = {}) => Array.from({ length: n }, (_, i) => [
    ev(i * 100, 'admitted', `${job}${i}`, job, { waited_s: i * 6000, ...o }),
    ev(i * 100 + run, 'released', `${job}${i}`, job, { ran_s: run * 60, ...o }),
  ]).flat().sort((a, b) => a.ts - b.ts);
  const sim = (events, fit, o = {}) => {
    const log = jobsFromEvents(events);
    workOf(log.jobs, fit);
    return simulate({ ...log, fit, from: T0, until: T0 + DAY, ...o });
  };
  const waits = (r) => r.started.map((x) => Math.round((x.start - x.job.arrival) / MIN)).sort((a, b) => a - b);

  test('by count four start; by cores as many small jobs as fit', () => {
    const fit = fitWith({ 'o/a:test': 2 });
    const events = batch(8, 'test', 10);
    const count = sim(events, fit);
    assert.deepEqual(waits(count), [0, 0, 0, 0, 10, 10, 10, 10]);
    assert.equal(count.peakHeavy, 4);
    const cores = sim(events, fit, { budget: 16 });
    assert.deepEqual(waits(cores), new Array(8).fill(0));
    assert.equal(cores.peakHeavy, 8);
  });

  test('by cores fewer big jobs start, but always one', () => {
    const events = batch(3, 'build', 10);
    assert.deepEqual(waits(sim(events, fitWith({ 'o/a:build': 9 }), { budget: 16 })), [0, 10, 20]);
    assert.deepEqual(waits(sim(events, fitWith({ 'o/a:build': 17 }), { budget: 16 })), [0, 10, 20]);
  });

  test('jobs that together want more cores than there are all run longer', () => {
    const r = sim(batch(4, 'build', 10), fitWith({ 'o/a:build': 9 }));
    for (const x of r.started) near((x.end - x.start) / MIN, 20, 0.01); // 36 wanted, 18 there
  });

  test('what company cost a recorded job is taken out before the replay', () => {
    const fit = fitWith({ 'o/a:build': 18 });
    const { jobs } = jobsFromEvents([
      ev(0, 'admitted', 'r1', 'build'), ev(0, 'admitted', 'r2', 'build'),
      ev(20, 'released', 'r1', 'build', { ran_s: 1200 }), ev(20, 'released', 'r2', 'build', { ran_s: 1200 }),
    ]);
    workOf(jobs, fit);
    for (const j of jobs) near(j.workS, 600, 0.01);
  });

  test('the total, Simulator and memory limits hold under both rules', () => {
    const fit = fitWith({ 'o/a:test': 1 });
    const total = batch(8, 'test', 10, { total_limit: 3 });
    assert.equal(sim(total, fit, { budget: 16 }).peakHeavy, 3);
    const sims = batch(6, 'test', 10, { lane: 'simulator' });
    assert.equal(sim(sims, fit, { budget: 16, simulatorMax: 2 }).peakHeavy, 2);
    const log = jobsFromEvents(batch(2, 'test', 10));
    workOf(log.jobs, fit);
    const blocks = [{ from: T0 - MIN, to: T0 + 30 * MIN, all: false }];
    for (const budget of [null, 16]) {
      assert.deepEqual(waits(simulate({ ...log, blocks, fit, from: T0, until: T0 + DAY, budget })), [30, 30]);
    }
  });

  test('light jobs keep their own lane', () => {
    const fit = fitWith({ 'o/a:build': 9 });
    const events = [...batch(3, 'build', 10), ...batch(3, 'lint', 1, { lane: 'light' })].sort((a, b) => a.ts - b.ts);
    const light = sim(events, fit, { budget: 16 }).started.filter((x) => x.job.lane === 'light');
    assert.deepEqual(light.map((x) => x.start - x.job.arrival), [0, 0, 0]);
  });

  test('short order takes the shorter job first, until one has waited too long', () => {
    const fit = fitWith({ 'o/a:long': 17, 'o/a:short': 17 });
    const events = [
      ev(0, 'admitted', 'r0', 'long'), ev(30, 'released', 'r0', 'long', { ran_s: 1800 }),
      ev(30, 'admitted', 'r1', 'long', { waited_s: 1740 }), ev(60, 'released', 'r1', 'long', { ran_s: 1800 }),
      ev(60, 'admitted', 'r2', 'short', { waited_s: 3480 }), ev(65, 'released', 'r2', 'short', { ran_s: 300 }),
    ];
    const firstAfter = (o) => sim(events, fit, { budget: 16, ...o }).started.sort((a, b) => a.start - b.start)[1].job.cls;
    assert.equal(firstAfter({ order: 'fifo' }), 'o/a:long');
    assert.equal(firstAfter({ order: 'short', ageS: 7200 }), 'o/a:short');
    assert.equal(firstAfter({ order: 'short', ageS: 600 }), 'o/a:long');
  });
});

describe('the report', () => {
  const window = { from: T0, until: T0 + 7 * DAY };
  // Eight 30-minute jobs every hour, recorded four at a time.
  const week = [];
  for (let h = 0; h < 7 * 24; h += 1) {
    for (let i = 0; i < 8; i += 1) {
      const late = i < 4 ? 0 : 30;
      const o = { run: h, waited_s: late * 60 };
      week.push(ev(h * 60 + late, 'admitted', `r${i}`, i % 2 ? 'test' : 'web', o));
      week.push(ev(h * 60 + late + 30 - 0.01, 'released', `r${i}`, i % 2 ? 'test' : 'web', { ...o, ran_s: 1800 }));
    }
  }
  week.sort((a, b) => a.ts - b.ts);

  test('light jobs on cores: more run, and nobody waits', () => {
    const r = coreBudgetReport({ fit: fitWith({ 'o/a:test': 2, 'o/a:web': 2 }), events: week, ...window });
    assert.equal(r.ok, true);
    near(r.recorded.heavyWaitedH, 7 * 24 * 2, 0.01);
    near(r.count.heavyWaitedH, r.recorded.heavyWaitedH, 1);
    near(r.budgeted.heavyWaitedH, 0, 0.01);
    near(r.fullLine.count.heavyPerDay, 192, 4);
    near(r.fullLine.budgeted.heavyPerDay, 384, 8);
    assert.equal(r.fullLine.budgeted.slotMinP90, r.fullLine.count.slotMinP90);
    assert.deepEqual(r.classes.map((c) => c.cls).sort(), ['o/a:test', 'o/a:web']);
    assert.ok(r.classes.every((c) => c.changeH < 0));
  });

  test('under three days of samples it says so and gives no comparison', () => {
    const r = coreBudgetReport({ fit: fitWith({ 'o/a:test': 2, 'o/a:web': 2 }, { days: 2.4 }), events: week, ...window });
    assert.equal(r.ok, false);
    assert.match(r.missing[0], /2\.4 days; at least 3/);
    assert.equal(r.count, undefined);
  });

  test('too much heavy time in unknown classes is not enough data either', () => {
    const r = coreBudgetReport({ fit: fitWith({ 'o/a:test': 2, 'o/a:web': null }), events: week, ...window });
    assert.equal(r.ok, false);
    assert.match(r.missing[0], /50% of heavy slot time/);
    assert.deepEqual(r.unknown, ['o/a:web']);
  });

  test('an empty slot log is not enough data', () => {
    assert.equal(coreBudgetReport({ fit: fitWith({}), events: [], ...window }).ok, false);
  });

  test('the script prints both answers, reads only, and exits 3 without enough data', () => {
    const path = join(tmp(), 'f.db');
    const db = openDb(path);
    const script = join(HERE, '..', 'scripts', 'core-budget.mjs');
    const args = [script, '--db', path, '--until', new Date(window.until).toISOString(), '--order', 'fifo', '--simulator-max', '0'];
    assert.equal(spawnSync(process.execPath, args).status, 3, 'no samples at all');
    const put = db.prepare(`INSERT INTO admission_events
      (ts, event, runner, repo, run_id, job, lane, waited_s, ran_s, heavy_limit, light_limit, total_limit, host_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'mac-1')`);
    db.exec('BEGIN');
    for (const e of week) {
      put.run(Math.round(e.ts), e.event, e.runner, e.repo, e.run_id, e.job, e.lane, e.waited_s, e.ran_s, e.heavy_limit, e.light_limit, e.total_limit);
    }
    const half = (i) => (i % 60 < 30 ? [['o/a:test', 'heavy']] : [['o/a:web', 'heavy'], ['o/a:web', 'heavy']]);
    const rows = history(7 * 1440, half, { 'o/a:test': 2, 'o/a:web': 2 })
      .map((s) => ({ ts: s.ts, intervalS: 60, coresUsed: s.cores_used, coresTotal: 18, slots: s.slots }));
    for (const s of rows.slice(0, 1440)) storeCoreSamples(db, 'mac-1', [s]);
    db.exec('COMMIT');
    const early = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(early.status, 3);
    assert.match(early.stdout, /not enough data yet/);
    db.exec('BEGIN');
    for (const s of rows.slice(1440)) storeCoreSamples(db, 'mac-1', [s]);
    db.exec('COMMIT');
    db.close();
    const out = execFileSync(process.execPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    assert.match(out, /heavy jobs admitted a day/);
    assert.match(out, /Classes that wait less/);
    const json = JSON.parse(execFileSync(process.execPath, [...args, '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    assert.equal(json.report.ok, true);
    near(json.fit.classes['o/a:web'].cores, 2, 0.2);
  });
});
