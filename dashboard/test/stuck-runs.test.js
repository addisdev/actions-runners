// Queued runs GitHub will never start leave the queue, and are still named.
//
// 2026-12-07: five runs were left "queued" on GitHub with no jobs. Eighteen days
// later they still headed the queue ("oldest 440 h") and every wait estimate,
// and GitHub refused to cancel, force-cancel or delete them.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STUCK_QUEUED_RUN_DAYS, stuckQueuedRunMs, isStuckQueuedRun, takeStuckQueuedRuns, stuckRunsLine,
} from '../lib/stuck-runs.js';
import { computeVerdict } from '../lib/verdict.js';

const DAY = 24 * 3600_000;
const NOW = Date.parse('2026-12-25T22:00:00Z');
const WEEK = 7 * DAY;
const ago = (ms) => new Date(NOW - ms).toISOString();

const run = (over = {}) => ({
  id: 1,
  repo: 'acme/northwind',
  project: 'northwind',
  workflowName: 'ci',
  branch: 'feature/guards',
  status: 'queued',
  createdAt: ago(18 * DAY),
  startedAt: ago(18 * DAY),
  url: 'https://github.example/acme/northwind/actions/runs/1',
  jobs: [],
  jobsListed: true,
  ...over,
});

describe('the age setting', () => {
  test('seven days unless told otherwise', () => {
    assert.equal(STUCK_QUEUED_RUN_DAYS, 7);
    assert.equal(stuckQueuedRunMs(undefined), WEEK);
    assert.equal(stuckQueuedRunMs(''), WEEK);
    assert.equal(stuckQueuedRunMs('3'), 3 * DAY);
    assert.equal(stuckQueuedRunMs('0.5'), DAY / 2);
  });

  test('0 turns the rule off; nonsense falls back to the default', () => {
    assert.equal(stuckQueuedRunMs('0'), 0);
    assert.equal(stuckQueuedRunMs('never'), WEEK);
    assert.equal(stuckQueuedRunMs('-2'), WEEK);
  });
});

describe('which run is stuck', () => {
  const opts = { now: NOW, minAgeMs: WEEK };

  test('queued for 18 days with an empty job list', () => {
    assert.equal(isStuckQueuedRun(run(), opts), true);
  });

  test('not a young run: GitHub makes the run before its jobs', () => {
    assert.equal(isStuckQueuedRun(run({ createdAt: ago(2 * 60_000), startedAt: ago(2 * 60_000) }), opts), false);
    assert.equal(isStuckQueuedRun(run({ createdAt: ago(6 * DAY), startedAt: ago(6 * DAY) }), opts), false);
  });

  test('not a run with a job, however old', () => {
    assert.equal(isStuckQueuedRun(run({ jobs: [{ id: 9, status: 'queued' }] }), opts), false);
  });

  test('not a run whose job list could not be read this tick', () => {
    assert.equal(isStuckQueuedRun(run({ jobsListed: undefined }), opts), false);
  });

  test('not a run in any other state', () => {
    assert.equal(isStuckQueuedRun(run({ status: 'in_progress' }), opts), false);
    assert.equal(isStuckQueuedRun(run({ status: 'waiting' }), opts), false);
  });

  test('a new attempt of an old run is a young wait', () => {
    assert.equal(isStuckQueuedRun(run({ startedAt: ago(10 * 60_000) }), opts), false);
  });

  test('nothing is stuck while the rule is off', () => {
    assert.equal(isStuckQueuedRun(run(), { now: NOW, minAgeMs: 0 }), false);
  });

  test('a run with no readable dates stays in the queue', () => {
    assert.equal(isStuckQueuedRun(run({ createdAt: null, startedAt: null }), opts), false);
  });
});

describe('taking them out of the active list', () => {
  test('in place, order kept, and the rows say what was taken', () => {
    const live = run({ id: 2, workflowName: 'web-ci', createdAt: ago(60_000), startedAt: ago(60_000) });
    const building = run({ id: 3, status: 'in_progress', jobs: [{ id: 5, status: 'in_progress' }] });
    const stuckA = run({ id: 4 });
    const stuckB = run({ id: 5, repo: 'acme/tailspin', project: 'tailspin', workflowName: 'fold-lane' });
    const active = [stuckA, live, stuckB, building];
    const same = active;

    const taken = takeStuckQueuedRuns(active, { now: NOW, minAgeMs: WEEK });

    assert.equal(active, same);
    assert.deepEqual(active.map((r) => r.id), [2, 3]);
    assert.deepEqual(taken.map((r) => r.id), [4, 5]);
    assert.deepEqual(taken[1], {
      id: 5,
      repo: 'acme/tailspin',
      project: 'tailspin',
      workflowName: 'fold-lane',
      branch: 'feature/guards',
      createdAt: ago(18 * DAY),
      url: 'https://github.example/acme/northwind/actions/runs/1',
      queuedSinceMs: 18 * DAY,
    });
  });

  test('nothing taken leaves the list as it was', () => {
    const active = [run({ id: 2, createdAt: ago(60_000), startedAt: ago(60_000) })];
    assert.deepEqual(takeStuckQueuedRuns(active, { now: NOW, minAgeMs: WEEK }), []);
    assert.equal(active.length, 1);
  });
});

describe('the status line', () => {
  const row = (id, repo, workflowName, days) => ({ id, repo, workflowName, queuedSinceMs: days * DAY });

  test('nothing to say when nothing is stuck', () => {
    assert.equal(stuckRunsLine([]), null);
    assert.equal(stuckRunsLine(undefined), null);
  });

  test('one run', () => {
    assert.equal(
      stuckRunsLine([row(1, 'acme/northwind', 'ci', 18.4)]),
      '1 run is stuck on GitHub with no jobs (oldest 18 d), left out of the queue: northwind · ci. Only GitHub can remove them.'
    );
  });

  test('names four and counts the rest', () => {
    const rows = [
      row(1, 'acme/northwind', 'ci', 18), row(2, 'acme/tailspin', 'ci', 18), row(3, 'acme/tailspin', 'fold-lane', 18),
      row(4, 'acme/contoso', 'web-ci', 9), row(5, 'acme/contoso', 'CI', 9), row(6, 'acme/fabrikam', 'ci', 8),
    ];
    const line = stuckRunsLine(rows);
    assert.match(line, /^6 runs are stuck on GitHub with no jobs \(oldest 18 d\)/);
    assert.match(line, /northwind · ci, tailspin · ci, tailspin · fold-lane, contoso · web-ci, and 2 more\./);
  });
});

describe('the verdict', () => {
  const stuckRuns = [{ id: 1, repo: 'acme/northwind', workflowName: 'ci', queuedSinceMs: 18 * DAY }];

  test('an otherwise clear fleet stays clear and names the stuck run', () => {
    const { verdict, counts } = computeVerdict({ stuckRuns }, {}, { now: NOW });
    assert.equal(verdict.id, 'clear');
    assert.equal(counts.queued, 0);
    assert.equal(verdict.evidence.length, 1);
    assert.match(verdict.evidence[0], /1 run is stuck on GitHub with no jobs/);
  });

  test('a real queue reads its own oldest wait, not the stuck run\'s', () => {
    const queue = [{
      id: 2, repo: 'acme/northwind', workflowName: 'web-ci', cause: 'host-saturation', confidence: 'high',
      queuedSinceMs: 9 * 60_000,
    }];
    const { verdict, counts } = computeVerdict({ stuckRuns, queue }, {}, { now: NOW });
    assert.equal(verdict.id, 'waiting');
    assert.equal(counts.queued, 1);
    assert.match(verdict.sentence, /1 queued, oldest 9 min/);
    assert.match(verdict.evidence.at(-1), /left out of the queue: northwind · ci/);
  });

  test('no line when nothing is stuck', () => {
    const { verdict } = computeVerdict({ stuckRuns: [] }, {}, { now: NOW });
    assert.deepEqual(verdict.evidence, []);
  });
});

describe('the fast tick', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'fleetd.js'), 'utf8');

  test('marks a job list as read only when the call succeeded', () => {
    const at = src.indexOf('const raw = feed.jobs(run) ??');
    assert.ok(at > 0, 'the line that reads a run\'s jobs');
    const fetch = src.slice(at);
    const ok = fetch.slice(0, fetch.indexOf('} catch {'));
    const failed = fetch.slice(fetch.indexOf('} catch {'), fetch.indexOf('activeRunJobs ='));
    assert.match(ok, /run\.jobsListed = true;/);
    assert.doesNotMatch(failed, /jobsListed/);
  });

  test('takes stuck runs out after the job lists are in and before the queue is built', () => {
    const jobs = src.indexOf('activeRunJobs = [...stepsByRun.values()];');
    const take = src.indexOf('takeStuckQueuedRuns(active,');
    const queue = src.indexOf("    queue: active\n      .filter((r) => r.status === 'queued')");
    assert.ok(jobs > 0 && take > jobs, 'taken after the job lists');
    assert.ok(queue > take, 'taken before the snapshot queue');
    assert.match(src.slice(take, queue), /\n    stuckRuns,\n/);
  });
});
