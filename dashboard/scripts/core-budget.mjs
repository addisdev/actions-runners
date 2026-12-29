#!/usr/bin/env node
// Would admitting heavy jobs by the cores they use, instead of by count, run
// more of them? Reads fleet.db, changes nothing (lib/core-budget.js).
//
//   node dashboard/scripts/core-budget.mjs [--days 7] [--budget 16] [--host ID]
//     [--db PATH] [--until DATE] [--order fifo|short] [--age SECONDS]
//     [--simulator-max N] [--json]
//
// Run it where the database is, the coordinator. It needs core samples
// (FLEET_CORE_SAMPLES=1 on the host in question) and a slot log with lanes.
// --order and --simulator-max default to this machine's fleet.env, so give them
// when --host is another machine. Exit 0: a comparison. 3: not enough data yet.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { fitCores, coreBudgetReport, MIN_CLASS_SAMPLES } from '../lib/core-budget.js';
import { parseEnvFile } from '../lib/admit-gate.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const fail = (msg, code = 2) => { console.error(`core-budget: ${msg}`); process.exit(code); };

let args;
try {
  ({ values: args } = parseArgs({
    options: {
      days: { type: 'string', default: '7' }, budget: { type: 'string', default: '16' },
      host: { type: 'string' }, db: { type: 'string' }, until: { type: 'string' },
      order: { type: 'string' }, age: { type: 'string' }, 'simulator-max': { type: 'string' },
      json: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false },
    },
  }));
} catch (err) { fail(err.message); }
if (args.help) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 14).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(0);
}

const envFile = join(process.env.FLEET_ROOT ?? join(HERE, '..', '..'), 'fleet.env');
const env = { ...process.env, ...(existsSync(envFile) ? parseEnvFile(readFileSync(envFile, 'utf8')) : {}) };
const number = (name, value, min) => {
  const n = Number(value);
  if (value === '' || !Number.isFinite(n) || n < min) fail(`--${name} must be a number, ${min} or more`);
  return n;
};
const days = number('days', args.days, 1);
const budget = number('budget', args.budget, 1);
const ageS = number('age', args.age ?? (env.FLEET_ADMIT_ORDER_AGE_S || 600), 0);
const simulatorMax = number('simulator-max', args['simulator-max'] ?? (env.FLEET_ADMIT_SIMULATOR_MAX_CONCURRENT || 0), 0);
const order = args.order ?? (env.FLEET_ADMIT_ORDER === 'enforce' ? 'short' : 'fifo');
if (!['fifo', 'short'].includes(order)) fail('--order is fifo or short');
const until = args.until ? Date.parse(args.until) : Date.now();
if (!Number.isFinite(until)) fail('--until is not a date');
const from = until - days * 86_400_000;

const path = args.db ?? env.FLEET_DB ?? join(HERE, '..', 'fleet.db');
if (!existsSync(path)) fail(`no database at ${path}`);
const db = new DatabaseSync(path, { readOnly: true });
if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'core_samples'").get()) {
  fail('not enough data yet: this database has no core samples. Set FLEET_CORE_SAMPLES=1 and run fleetctl.sh install', 3);
}
const hosts = db.prepare('SELECT DISTINCT host_id FROM core_samples WHERE ts >= ? AND ts < ?').all(from, until).map((r) => r.host_id);
const host = args.host ?? (hosts.length === 1 ? hosts[0] : null);
if (!host && !hosts.length) fail('not enough data yet: no core samples in this window. Is FLEET_CORE_SAMPLES=1?', 3);
if (!host) fail(`samples from several hosts; pick one with --host: ${hosts.join(', ')}`);

const samples = db.prepare(`
  SELECT ts, interval_s, cores_used, cores_total, slots FROM core_samples
  WHERE host_id = ? AND ts >= ? AND ts < ? ORDER BY ts`).all(host, from, until)
  .map((s) => ({ ...s, slots: JSON.parse(s.slots) }));
// Six hours more before the window, so the lanes are as full at its start as they were.
const events = db.prepare(`
  SELECT ts, event, runner, repo, run_id, job, waited_s, ran_s, reason, lane, heavy_limit, light_limit, total_limit
  FROM admission_events_dedup WHERE host_id = ? AND ts >= ? AND ts < ? ORDER BY ts, id`)
  .all(host, from - 6 * 3_600_000, until);
db.close();

const fit = fitCores(samples);
const report = coreBudgetReport({ fit, events, from, until, budget, order, ageS, simulatorMax });

if (args.json) {
  const plain = (k, v) => (v instanceof Map ? Object.fromEntries(v) : v);
  console.log(JSON.stringify({ host, days, fit, report }, plain, 2));
  process.exit(report.ok ? 0 : 3);
}

const n = (v, d = 1) => (v == null ? '-' : v.toFixed(d));
const signed = (v, d = 1) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}`;
const change = (a, b) => (a > 0 && b != null ? `${signed(((b - a) / a) * 100, 0)}%` : '-');
const row = (...cells) => console.log(cells.map((c, i) => (i ? String(c).padStart(14) : String(c).padEnd(44))).join('').trimEnd());

console.log(`${host}: ${days} days to ${new Date(until).toISOString().slice(0, 16)}Z, ${fit.coresTotal ?? '?'} cores`);
console.log(`core samples: ${n(fit.days)} days, ${fit.samples} usable minutes, ${n(fit.fullShare * 100, 0)}% of them with the host full`);
if (fit.typicalMiss != null) console.log(`fit: the host itself ${n(fit.base)} cores, a light job ${n(fit.light)}, typical miss ${n(fit.typicalMiss)} cores a minute`);
console.log('');
row('Cores per heavy job', 'cores', 'minutes seen');
const classes = [...fit.classes].sort((a, b) => (b[1].cores ?? -1) - (a[1].cores ?? -1));
for (const [cls, c] of classes.filter(([, c]) => c.cores != null)) row(cls, `${c.atLeast ? 'at least ' : ''}${n(c.cores)}`, c.samples);
const few = classes.filter(([, c]) => c.cores == null);
if (few.length) console.log(`not enough data yet for ${few.length} class(es), under ${MIN_CLASS_SAMPLES} minutes each (the heavy average, ${n(fit.heavyAverage)}, stands in): ${few.map(([k]) => k).join(', ')}`);
console.log('');

if (!report.ok) {
  console.log('Replay: not enough data yet.');
  for (const m of report.missing) console.log(`  - ${m}`);
  process.exit(3);
}

const { recorded: r, count: a, budgeted: b, fullLine: f } = report;
row(`Replay (order: ${order})`, 'recorded', 'count rule', `${budget} cores`, 'change');
row('heavy jobs admitted a day', n(r.heavyPerDay), n(a.heavyPerDay), n(b.heavyPerDay), change(a.heavyPerDay, b.heavyPerDay));
row('hours heavy jobs waited', n(r.heavyWaitedH), n(a.heavyWaitedH), n(b.heavyWaitedH), change(a.heavyWaitedH, b.heavyWaitedH));
row('hours light jobs waited', '', n(a.lightWaitedH), n(b.lightWaitedH), change(a.lightWaitedH, b.lightWaitedH));
row('heavy slot, median minutes', n(r.slotMinP50), n(a.slotMinP50), n(b.slotMinP50), change(a.slotMinP50, b.slotMinP50));
row('heavy slot, 90th percentile minutes', n(r.slotMinP90), n(a.slotMinP90), n(b.slotMinP90), change(a.slotMinP90, b.slotMinP90));
row('heavy jobs at once, mean / most', '', `${n(a.meanHeavy)} / ${a.peakHeavy}`, `${n(b.meanHeavy)} / ${b.peakHeavy}`);
console.log('');
row('With a heavy line that never empties', '', 'count rule', `${budget} cores`, 'change');
row('heavy jobs admitted a day', '', n(f.count.heavyPerDay), n(f.budgeted.heavyPerDay), change(f.count.heavyPerDay, f.budgeted.heavyPerDay));
row('heavy slot, 90th percentile minutes', '', n(f.count.slotMinP90), n(f.budgeted.slotMinP90), change(f.count.slotMinP90, f.budgeted.slotMinP90));
row('heavy jobs at once, mean / most', '', `${n(f.count.meanHeavy)} / ${f.count.peakHeavy}`, `${n(f.budgeted.meanHeavy)} / ${f.budgeted.peakHeavy}`);

const show = (title, list) => {
  console.log('');
  row(title, 'jobs', 'count rule h', `${budget} cores h`, 'change h');
  if (!list.length) console.log('none');
  for (const c of list.slice(0, 12)) row(c.cls, c.jobs, n(c.countWaitedH), n(c.budgetWaitedH), signed(c.changeH));
  if (list.length > 12) console.log(`and ${list.length - 12} more (--json lists them all)`);
};
show('Classes that wait less', report.classes.filter((c) => c.changeH <= -0.05));
show('Classes that wait more', report.classes.filter((c) => c.changeH >= 0.05).reverse());

console.log('');
console.log('Read it with care: trust the change only as far as "count rule" matches "recorded". The replay slows jobs for');
console.log('cores alone. It repeats the memory and disk holds that were logged and cannot see new ones, so weigh "heavy');
console.log('jobs at once" against the host\'s memory.');
if (classes.some(([, c]) => c.atLeast)) {
  console.log('"at least": the class ran mostly while the host was full, so it may want more cores than shown, and the core');
  console.log('budget then looks better here than it would be.');
}
if (report.guessed) console.log(`${report.guessed} job(s) had no logged end; their class's median stands in.`);
if (report.gaveUp) console.log(`${report.gaveUp} job(s) were canceled while they waited and are left out of the replay.`);
if (report.simulatorJobs && !simulatorMax) console.log(`${report.simulatorJobs} Simulator job(s), and no Simulator limit given: use --simulator-max.`);
