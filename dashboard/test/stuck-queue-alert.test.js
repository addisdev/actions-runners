// When a stuck queue interrupts someone: the whole path from a queued run to an
// alert row, on a fixed clock. The 16-minute case stands in for holding the real
// queue still on purpose.

import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../lib/db.js';
import { Alerts } from '../lib/alerts.js';
import { deriveDrift } from '../lib/state.js';
import { classifyQueueCause, queuedJobLabels } from '../lib/queue-cause.js';
import { rungOf } from '../lib/timeline.js';
import { makeRunner } from './fixtures/index.js';

const T0 = Date.parse('2026-12-01T12:00:00Z');
const MIN = 60 * 1000;
const dirs = [];
let db;
let logged;
let alerts;

function makeAlerts(config = {}) {
  logged = [];
  const log = (...args) => logged.push(args.join(' '));
  return new Alerts({ db, config: { macos: false, webhook: null, ...config }, log, warn: log });
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-stuck-queue-'));
  dirs.push(dir);
  db = openDb(join(dir, 'test.db'));
  alerts = makeAlerts();
});
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const iso = (t) => new Date(t).toISOString();
let nextId = 1;
/** A run queued since `since`, with one queued job of the same age. */
function queued(repo, since, over = {}) {
  const id = nextId++;
  return {
    id, repo, workflowName: `wf-${id}`, status: 'queued', createdAt: iso(since), startedAt: iso(since), updatedAt: iso(since),
    jobs: [{ status: 'queued', createdAt: iso(since), labels: ['self-hosted', 'macOS'] }],
    ...over,
  };
}
const busy = (repo, over = {}) =>
  makeRunner({ name: `mac-${repo.split('/').pop()}`, repo, ghBusy: true, workingLocally: true, ...over });
const dead = (repo) => busy(repo, { launchdState: 'dead', ghStatus: 'offline', pid: null, ghBusy: false, workingLocally: false });

function driftAt(now, active, runners, capacity = { ok: true, reasons: [] }) {
  return deriveDrift({
    runners, elsewhere: [], active, repos: [], now,
    classify: (run) => classifyQueueCause({ run, runners, capacity, runLabels: queuedJobLabels(run) }),
  }).filter((d) => d.kind === 'stuck-queue');
}
const tick = (now, active, runners, capacity) =>
  alerts.evaluate({ drift: driftAt(now, active, runners, capacity) }, now);
const rows = () => db.prepare("SELECT * FROM alerts WHERE rule = 'stuck-queue' ORDER BY id").all();
const openKeys = () => [...alerts.open.keys()].sort();

const WEB = 'acme/web';
const API = 'acme/api';

describe('a queue that clears by itself speaks after 15 minutes', () => {
  test('14 minutes raises nothing, and drift still shows it', () => {
    const run = queued(WEB, T0);
    const { opened } = tick(T0 + 14 * MIN, [run], [busy(WEB)]);
    assert.equal(opened.length, 0);
    assert.equal(rows().length, 0);

    const [shown] = driftAt(T0 + 14 * MIN, [run], [busy(WEB)]);
    assert.equal(shown.cause, 'repo-capacity', 'the page keeps its row, and its reason');
    assert.match(shown.detail, /queued 14m/);
  });

  test('16 minutes raises one, and only once while it lasts', () => {
    const run = queued(WEB, T0);
    for (let m = 1; m < 15; m++) assert.equal(tick(T0 + m * MIN, [run], [busy(WEB)]).opened.length, 0);
    const { opened } = tick(T0 + 16 * MIN, [run], [busy(WEB)]);
    assert.equal(opened.length, 1);
    assert.equal(opened[0].rule, 'stuck-queue');
    assert.equal(opened[0].severity, 'warning');
    assert.match(opened[0].title, /Every runner for this repo is busy: web/);
    assert.match(opened[0].body, /waiting 16m/);

    for (let m = 17; m < 90; m++) assert.equal(tick(T0 + m * MIN, [run], [busy(WEB)]).opened.length, 0);
    assert.equal(rows().length, 1);
  });

  test('a run 40 minutes old whose last job was queued a minute ago is not stuck', () => {
    const run = queued(WEB, T0, {
      jobs: [
        { status: 'completed', createdAt: iso(T0), labels: ['self-hosted'] },
        { status: 'queued', createdAt: iso(T0 + 39 * MIN), labels: ['self-hosted'] },
      ],
    });
    assert.equal(tick(T0 + 40 * MIN, [run], [busy(WEB)]).opened.length, 0);
    assert.equal(tick(T0 + 55 * MIN, [run], [busy(WEB)]).opened.length, 1);
  });

  test('a run whose job list is not known is judged by its own age', () => {
    const run = queued(WEB, T0, { jobs: [] });
    assert.equal(tick(T0 + 14 * MIN, [run], [busy(WEB)]).opened.length, 0);
    assert.equal(tick(T0 + 16 * MIN, [run], [busy(WEB)]).opened.length, 1);
  });

  test('the window is configurable', () => {
    alerts = makeAlerts({ stuckQueueAfterMs: 30 * MIN });
    const run = queued(WEB, T0);
    assert.equal(tick(T0 + 29 * MIN, [run], [busy(WEB)]).opened.length, 0);
    assert.equal(tick(T0 + 30 * MIN, [run], [busy(WEB)]).opened.length, 1);
  });
});

describe('one alert per repository', () => {
  test('ten stuck runs raise one, which names how many', () => {
    const runs = Array.from({ length: 10 }, () => queued(WEB, T0));
    const { opened } = tick(T0 + 16 * MIN, runs, [busy(WEB)]);
    assert.equal(opened.length, 1);
    assert.match(opened[0].body, /^10 runs stuck/);
    assert.match(opened[0].body, /and 5 more/);
  });

  test('two repositories raise two, even with the same name under two owners', () => {
    const runs = [queued(WEB, T0), queued('other/web', T0)];
    assert.equal(tick(T0 + 16 * MIN, runs, [busy(WEB), busy('other/web')]).opened.length, 2);
  });

  test('busy and saturated trading places is not a new alert', () => {
    const run = queued(WEB, T0);
    const full = { ok: false, reasons: ['load/core 2.8 (limit 2.0)'] };
    for (let m = 16; m < 60; m++) tick(T0 + m * MIN, [run], [busy(WEB)], m % 2 ? full : undefined);
    assert.equal(rows().length, 1);
    assert.match(alerts.snapshot().open[0].title, /saturated/, 'its words follow the current cause');
  });

  const item = (cause, confidence, over = {}) => ({
    kind: 'stuck-queue', subject: 'web · ci', detail: 'queued 20m', repo: WEB, cause, confidence, waitedMs: 20 * MIN, ...over,
  });

  test('a guess stays informational; a surer cause replaces it, and is not taken back', () => {
    const evaluate = (m, ...drift) => alerts.evaluate({ drift }, T0 + m * MIN);
    assert.equal(evaluate(0, item('concurrency-block', 'low')).opened[0].severity, 'info');

    // A new key, because Cockpit announces a key once and would miss the change.
    const louder = evaluate(1, item('host-saturation', 'high'));
    assert.equal(louder.opened[0].severity, 'warning');
    assert.equal(louder.closed.length, 1);
    assert.equal(alerts.open.size, 1);

    const back = evaluate(2, item('concurrency-block', 'low'));
    assert.deepEqual([back.opened.length, back.closed.length], [0, 0]);
    assert.deepEqual(openKeys(), [`drift:stuck-queue:waiting:${WEB}`]);
  });

  test('alerts left open by the per-workflow rule close at once', () => {
    db.prepare(`INSERT INTO alerts (key, rule, severity, title, body, opened_at, notified)
      VALUES ('drift:stuck-queue:host-saturation:web · ci', 'stuck-queue', 'warning', 't', 'b', ?, 1)`).run(T0);
    alerts = makeAlerts();
    const { opened, closed } = tick(T0 + 16 * MIN, [queued(WEB, T0)], [busy(WEB)]);
    assert.deepEqual([opened.length, closed.length], [1, 1]);
    assert.deepEqual(openKeys(), [`drift:stuck-queue:waiting:${WEB}`]);
  });
});

describe('what waiting will not fix speaks at once', () => {
  const oneRun = (runner, labels = ['self-hosted', 'macOS']) => {
    const run = queued(WEB, T0, { jobs: [{ status: 'queued', createdAt: iso(T0), labels }] });
    return tick(T0 + 6 * MIN, [run], runner ? [runner] : []).opened;
  };

  test('a dead runner service', () => {
    const [a, ...rest] = oneRun(dead(WEB));
    assert.equal(rest.length, 0);
    assert.equal(a.severity, 'critical');
    // The shape Cockpit's Repair button and the timeline read.
    assert.ok(a.key.includes(':runner-down:'));
    assert.equal(rungOf(a.rule, a.key), 'dead-service');
  });

  test('no runner at all, no runner for the role, and labels nothing carries', () => {
    assert.equal(oneRun(null)[0].key, `drift:stuck-queue:unserved:${WEB}`);
    assert.equal(oneRun(busy(WEB), ['self-hosted', 'macOS', 'release'])[0].key, `drift:stuck-queue:role-unserved:${WEB}`);
    const [mismatch] = oneRun(busy(WEB), ['self-hosted', 'macOS', 'xcode-99']);
    assert.equal(mismatch.key, `drift:stuck-queue:label-mismatch:${WEB}`);
    assert.equal(rungOf(mismatch.rule, mismatch.key), 'config-drift');
  });

  test('a service that dies while its queue is already alerting raises its own', () => {
    const run = queued(WEB, T0);
    tick(T0 + 16 * MIN, [run], [busy(WEB)]);
    const { opened } = tick(T0 + 17 * MIN, [run], [dead(WEB)]);
    assert.equal(opened.length, 1);
    assert.equal(opened[0].severity, 'critical');
  });

  test('a repository that already has one does not get a second about its queue', () => {
    const release = queued(WEB, T0, { jobs: [{ status: 'queued', createdAt: iso(T0), labels: ['self-hosted', 'release'] }] });
    tick(T0 + 16 * MIN, [release, queued(WEB, T0)], [busy(WEB)]);
    assert.deepEqual(openKeys(), [`drift:stuck-queue:role-unserved:${WEB}`]);
  });

  test('a blocked account has its own rule, which does not wait', () => {
    const insert = db.prepare(`INSERT INTO jobs (id, run_id, repo, name, status, conclusion, started_at, failure_class)
      VALUES (?, ?, ?, 'ci', 'completed', 'failure', ?, 'account-blocked')`);
    insert.run(1, 1, WEB, iso(T0));
    insert.run(2, 2, API, iso(T0));
    const { opened } = tick(T0 + MIN, [], []);
    assert.ok(opened.some((a) => a.rule === 'account-blocked-recurring' && a.severity === 'critical'));
  });
});

describe('clearing and coming back', () => {
  test('it closes when the last stuck run clears, dated to that moment', () => {
    const [a, b] = [queued(WEB, T0), queued(WEB, T0)];
    tick(T0 + 16 * MIN, [a, b], [busy(WEB)]);
    for (let m = 17; m < 40; m++) assert.equal(tick(T0 + m * MIN, [b], [busy(WEB)]).closed.length, 0, 'one is still stuck');

    let closed = 0;
    for (let m = 40; m <= 55; m++) closed += tick(T0 + m * MIN, [], [busy(WEB)]).closed.length;
    assert.equal(closed, 1);
    assert.equal(rows()[0].closed_at, T0 + 40 * MIN, 'the interval is the outage, not the outage plus the wait');
  });

  test('one tick without an answer, or the next run getting stuck, is the same alert', () => {
    const a = queued(WEB, T0);
    const b = queued(WEB, T0 + 10 * MIN);
    tick(T0 + 16 * MIN, [a, b], [busy(WEB)]);
    tick(T0 + 17 * MIN, [], [busy(WEB)]);
    assert.ok(alerts.snapshot().open[0].clearing_since);
    // `a` starts; `b` is 8 minutes in, and stuck at 25.
    for (let m = 18; m < 40; m++) {
      const { opened, closed } = tick(T0 + m * MIN, [b], [busy(WEB)]);
      assert.deepEqual([opened.length, closed.length], [0, 0]);
    }
    assert.equal(alerts.snapshot().open[0].clearing_since, undefined);
    assert.equal(rows().length, 1);
  });

  test('a runner that comes back closes its alert at once, and dying again opens a new one', () => {
    const run = queued(WEB, T0);
    tick(T0 + 6 * MIN, [run], [dead(WEB)]);
    const back = tick(T0 + 7 * MIN, [run], [busy(WEB)]);
    assert.deepEqual([back.opened.length, back.closed.length], [0, 1], 'and the young queue behind it still waits its turn');
    assert.equal(tick(T0 + 9 * MIN, [run], [dead(WEB)]).opened.length, 1);
  });

  test('a queue that gets stuck again later is a new alert', () => {
    tick(T0 + 16 * MIN, [queued(WEB, T0)], [busy(WEB)]);
    for (let m = 17; m <= 33; m++) tick(T0 + m * MIN, [], [busy(WEB)]);
    assert.equal(alerts.open.size, 0);
    assert.equal(tick(T0 + 80 * MIN, [queued(WEB, T0 + 60 * MIN)], [busy(WEB)]).opened.length, 1);
    assert.equal(rows().length, 2);
  });

  test('a restart neither repeats an open alert nor starts the wait again', () => {
    const run = queued(WEB, T0);
    tick(T0 + 16 * MIN, [run], [busy(WEB)]);
    alerts = makeAlerts();
    assert.equal(tick(T0 + 17 * MIN, [run, queued(API, T0)], [busy(WEB), busy(API)]).opened.length, 1, 'only the other repository');
  });
});
