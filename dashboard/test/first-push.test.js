// "First push green" (lib/first-push.js): one test for each rule of its definition.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../lib/db.js';
import { firstPushGreen } from '../lib/first-push.js';
import { speedMeasures } from '../lib/speed.js';

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const T0 = Date.parse('2026-11-20T12:00:00Z');
const at = (min) => new Date(T0 + min * 60_000).toISOString().replace('.000Z', 'Z');
const WINDOW = { sinceIso: '2026-11-17T00:00:00.000Z', untilIso: '2026-12-01T00:00:00.000Z' };

function fleet() {
  const dir = mkdtempSync(join(tmpdir(), 'first-push-'));
  dirs.push(dir);
  const db = openDb(join(dir, 'test.db'));
  let id = 0;
  // jobs: [name, conclusion, { cls, from, to, created }], minutes after T0
  const run = (sha, conclusion, { repo = 'contoso/app', pr = 1, workflow = 'ci', event = 'pull_request',
    attempt = 1, status = 'completed', created = 0, jobs = [] } = {}) => {
    const runId = ++id;
    db.prepare(`INSERT INTO runs (id, repo, event, status, conclusion, head_sha, pr_number, run_attempt, workflow_path, created_at, run_started_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(runId, repo, event, status, conclusion, sha, pr, attempt, `.github/workflows/${workflow}.yml`, at(created), at(created));
    for (const [name, result, { cls = null, from = 1, to = 5, created: made = from } = {}] of jobs) {
      db.prepare(`INSERT INTO jobs (id, run_id, repo, name, status, conclusion, failure_class, created_at, started_at, completed_at)
        VALUES (?,?,?,?,'completed',?,?,?,?,?)`).run(++id, runId, repo, name, result, cls, at(made), at(from), at(to));
    }
  };
  return { db, run, read: () => firstPushGreen(db, WINDOW) };
}
const failed = (cls = 'job-failed', o = {}) => ['test', 'failure', { cls, ...o }];

describe('first push green', () => {
  test('green when no workflow failed and one passed; red when any failed or timed out', () => {
    const f = fleet();
    f.run('a', 'success');
    f.run('a', 'skipped', { workflow: 'docs' });
    f.run('a', 'cancelled', { workflow: 'e2e' });
    f.run('b', 'success');
    f.run('b', 'failure', { workflow: 'e2e', jobs: [failed()] });
    f.run('c', 'timed_out', { jobs: [['test', 'timed_out', { cls: 'job-failed' }]] });
    const r = f.read();
    assert.deepEqual([r.commits, r.green, r.red, r.greenPct], [3, 1, 2, 33.3]);
  });

  test('a commit whose runs were all cancelled or skipped was replaced, and is outside the share', () => {
    const f = fleet();
    f.run('a', 'cancelled');
    f.run('a', 'skipped', { workflow: 'docs' });
    f.run('b', 'success');
    const r = f.read();
    assert.deepEqual([r.commits, r.replaced, r.green, r.greenPct], [2, 1, 1, 100]);
  });

  test('a job that failed in a run cancelled later leaves the commit replaced, and is counted', () => {
    const f = fleet();
    f.run('a', 'cancelled', { jobs: [failed(), ['e2e', 'cancelled']] });
    f.run('b', 'cancelled', { jobs: [failed('runner-lost')] });
    const r = f.read();
    assert.deepEqual([r.red, r.replaced, r.notTheCode, r.failedThenCancelled], [0, 1, 1, 1]);
  });

  test('a run the host or the account ended is not red', () => {
    for (const cls of ['runner-lost', 'host-broken', 'account-blocked', 'account-quota', 'no-runner']) {
      const f = fleet();
      f.run('a', 'failure', { jobs: [failed(cls)] });
      f.run('b', 'failure', { jobs: [failed(cls)] });
      f.run('b', 'success', { workflow: 'docs' });
      const r = f.read();
      assert.deepEqual([r.red, r.notTheCode, r.green], [0, 1, 1], cls);
    }
  });

  test('a gate that failed because a held job was cancelled is not red; a failure of its own beside it is', () => {
    const held = ['e2e', 'cancelled', { cls: 'admission-hold', from: 1, to: 30 }];
    const f = fleet();
    f.run('a', 'failure', { jobs: [held, ['gate', 'failure', { cls: 'job-failed', from: 30, to: 31 }]] });
    f.run('b', 'failure', { jobs: [held, ['lint', 'failure', { cls: 'job-failed', from: 1, to: 3 }]] });
    const r = f.read();
    assert.deepEqual([r.notTheCode, r.red], [1, 1]);
  });

  test('a failure with no cause on record, or no jobs, is red', () => {
    const f = fleet();
    f.run('a', 'failure', { jobs: [failed('unknown')] });
    f.run('b', 'failure', { jobs: [failed(null)] });
    f.run('c', 'failure');
    assert.equal(f.read().red, 3);
  });

  test('a re-run keeps its first attempt\'s result, though the run now reads success', () => {
    const f = fleet();
    const second = { from: 60, to: 65 };
    f.run('a', 'success', { attempt: 2, jobs: [failed(), ['lint', 'success'], ['test', 'success', second], ['lint', 'success', { ...second, to: 5 }]] });
    f.run('b', 'success', { attempt: 2, jobs: [failed('runner-lost'), ['test', 'success', second]] });
    f.run('c', 'failure', { attempt: 2, jobs: [['test', 'success'], failed('job-failed', second)] });
    f.run('d', 'success', { attempt: 2, jobs: [['test', 'cancelled'], ['test', 'success', second]] });
    f.run('e', 'success', { attempt: 2, jobs: [['test', 'success', second]] }); // attempt 1 is not on record
    const r = f.read();
    assert.deepEqual([r.red, r.notTheCode, r.green, r.noFirstResult, r.replaced], [1, 1, 1, 2, 0]);
  });

  test('two jobs of one attempt may share a name', () => {
    const f = fleet();
    f.run('a', 'success', { attempt: 2, jobs: [
      ['test', 'success', { created: 0 }], ['test', 'failure', { cls: 'job-failed', created: 0 }],
      ['test', 'success', { from: 60, to: 65 }]] });
    assert.equal(f.read().red, 1);
  });

  test('a second run of a workflow on the same commit counts only when the first had no result', () => {
    const f = fleet();
    f.run('a', 'cancelled');
    f.run('a', 'success', { created: 1 });
    f.run('b', 'success');
    f.run('b', 'failure', { created: 60, jobs: [failed()] });
    f.run('c', 'failure', { jobs: [failed()] });
    f.run('c', 'success', { created: 60 });
    const r = f.read();
    assert.deepEqual([r.green, r.red], [2, 1]);
  });

  test('still running with nothing red is unfinished; red already is red', () => {
    const f = fleet();
    f.run('a', 'success');
    f.run('a', null, { workflow: 'e2e', status: 'in_progress' });
    f.run('b', 'failure', { jobs: [failed()] });
    f.run('b', null, { workflow: 'e2e', status: 'queued' });
    const r = f.read();
    assert.deepEqual([r.unfinished, r.red, r.green], [1, 1, 0]);
  });

  test('one commit per repo, pull request and sha; a run without its PR joins the commit; other events and days do not count', () => {
    const f = fleet();
    f.run('a', 'success', { pr: 1 });
    f.run('a', 'success', { pr: 2 });
    f.run('a', 'success', { pr: null, workflow: 'docs' });
    f.run('a', 'success', { repo: 'contoso/web' });
    f.run('p', 'failure', { event: 'push', jobs: [failed()] });
    f.run('old', 'failure', { created: -30 * 1440, jobs: [failed()] });
    f.run('new', 'failure', { created: 30 * 1440, jobs: [failed()] });
    const r = f.read();
    assert.deepEqual([r.commits, r.green, r.red], [3, 3, 0]);
  });

  test('the five repos with the most commits, and the line in cockpit speed', () => {
    const f = fleet();
    for (let n = 1; n <= 6; n++) for (let i = 0; i < n; i++) f.run(`s${i}`, i ? 'success' : 'failure', { repo: `contoso/r${n}` });
    const r = f.read();
    assert.deepEqual(r.byRepo.map((x) => x.repo), [6, 5, 4, 3, 2].map((n) => `contoso/r${n}`));
    assert.deepEqual([r.byRepo[0].green, r.byRepo[0].red, r.byRepo[0].greenPct], [5, 1, 83.3]);
    const m = speedMeasures(f.db, { days: 14, until: Date.parse('2026-12-01T00:00:00Z') });
    assert.deepEqual(m.firstPush, r);
    const line = m.measures.find((x) => x.id === 'firstPushGreenPct');
    assert.deepEqual([line.value, line.unit, line.met, line.detail], [71.4, '%', null, '15 of 21 commits']);
  });

  test('nothing in the window is no share, not zero', () => {
    const r = fleet().read();
    assert.deepEqual([r.commits, r.greenPct, r.byRepo], [0, null, []]);
  });

  test('reads the window by index, never the whole of runs or jobs', () => {
    const { db } = fleet();
    const plans = [];
    firstPushGreen({ prepare(sql) {
      plans.push(...db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('a', 'a', 'b').map((p) => p.detail));
      return db.prepare(sql);
    } }, WINDOW);
    assert.equal(plans.some((p) => /^SCAN/.test(p)), false, plans.join('\n'));
    assert.ok(plans.some((p) => p.includes('idx_runs_started')) && plans.some((p) => p.includes('idx_jobs_run')));
  });
});
