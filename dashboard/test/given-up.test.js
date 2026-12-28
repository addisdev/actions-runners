// Jobs GitHub gave up on: re-run only when nothing in the run failed by itself,
// and only on an open pull request that is still at the run's commit.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  createGivenUpRerun, givenUpCandidates, neverRan, onlyGivenUp, saysGivenUp,
  MAX_ATTEMPTS, MIN_RATE_REMAINING,
} from '../lib/given-up.js';
import { SCHEMA } from '../lib/settings.js';

const MIN = 60_000;
const NOW = Date.parse('2026-12-28T15:35:00Z');
const iso = (t) => new Date(t).toISOString();
const REPO = 'acme/northwind';
const LOST = 'The job was not acquired by Runner of type self-hosted even after multiple attempts';

const run = (o = {}) => ({
  id: 7, status: 'completed', conclusion: 'failure', event: 'pull_request', name: 'CI', workflow_id: 1,
  head_branch: 'feat/x', head_sha: 'aaa', run_attempt: 1, created_at: iso(NOW - 30 * MIN),
  updated_at: iso(NOW - 2 * MIN), head_repository: { owner: { login: 'acme' } }, ...o,
});
const passed = { id: 1, name: 'build', conclusion: 'success', runner_name: 'host-a', steps: [{}],
  created_at: iso(NOW - 30 * MIN), started_at: iso(NOW - 29 * MIN), completed_at: iso(NOW - 20 * MIN) };
const lost = { id: 2, name: 'postgres', conclusion: 'cancelled', runner_name: '', steps: [],
  created_at: iso(NOW - 30 * MIN), started_at: iso(NOW - 4 * MIN), completed_at: iso(NOW - 4 * MIN) };
const gate = { id: 3, name: 'gate', conclusion: 'failure', runner_name: 'host-b', steps: [{}],
  created_at: iso(NOW - 4 * MIN + 1000), started_at: iso(NOW - 3 * MIN), completed_at: iso(NOW - 2 * MIN) };
const broken = { ...passed, id: 4, name: 'lint', conclusion: 'failure' };

function setup({ jobs = [passed, lost, gate], notes = { 2: [LOST] }, prs = [{ number: 12, head: { sha: 'aaa' } }],
  fresh = run(), act = true, remaining = 5000, fail = {} } = {}) {
  const calls = { posts: [], reads: 0 };
  const cfg = { act };
  const step = (name, value) => { calls.reads++; if (fail[name]) throw new Error('502'); return value; };
  const gh = {
    rate: { remaining },
    async jobsForRun() { return step('jobs', jobs); },
    async failureAnnotations(repo, id) { return step('notes', notes[id] ?? []); },
    async get(path) {
      assert.match(path, /^repos\/acme\/northwind\/pulls\?state=open&head=acme%3Afeat%2Fx/);
      return { data: step('prs', prs) };
    },
    async run() { return step('run', fresh); },
    async post(path) { calls.posts.push(path); if (fail.post) throw new Error('403'); },
  };
  const records = [];
  const rerun = createGivenUpRerun({ gh, config: () => cfg, record: (i) => records.push(i), intervalMs: 0 });
  const go = (runs = [run()], now = NOW) => rerun.maybeRun(runs.map((r) => ({ repo: REPO, run: r })), now);
  return { calls, cfg, records, rerun, go, fail };
}

describe('what counts as given up', () => {
  test('GitHub\'s words about a self-hosted runner, not about its own machines', () => {
    assert.equal(saysGivenUp([LOST]), true);
    assert.equal(saysGivenUp([LOST.replace('self-hosted', 'hosted')]), false);
    assert.equal(saysGivenUp(['The run was canceled by @someone.']), false);
    assert.equal(saysGivenUp([]), false);
  });
  test('a job with a runner or a step was reached', () => {
    assert.equal(neverRan(lost), true);
    assert.equal(neverRan({ ...lost, runner_name: null }), true);
    assert.equal(neverRan({ ...lost, runner_name: 'host-a' }), false);
    assert.equal(neverRan({ ...lost, steps: [{}] }), false);
    assert.equal(neverRan({ ...lost, conclusion: 'skipped' }), false);
  });
  test('a gate after it is not a failure of its own; one before it, or long after, is', () => {
    assert.equal(onlyGivenUp([passed, lost, gate], [lost]), true);
    assert.equal(onlyGivenUp([passed, lost], [lost]), true);
    assert.equal(onlyGivenUp([passed, lost, gate, broken], [lost]), false);
    assert.equal(onlyGivenUp([lost, { ...gate, created_at: iso(NOW + 10 * MIN) }], [lost]), false);
    assert.equal(onlyGivenUp([passed, gate], []), false);
  });
  test('a gate that waited for a runner is judged by when it was ready', () => {
    assert.equal(onlyGivenUp([lost, { ...gate, started_at: iso(NOW + 60 * MIN) }], [lost]), true);
  });
});

describe('candidates', () => {
  const pick = (...rs) => givenUpCandidates(rs.map((r) => ({ repo: REPO, run: r })), { now: NOW }).map((c) => c.run.id);
  test('only a finished, red, recent pull request run', () => {
    assert.deepEqual(pick(run()), [7]);
    assert.deepEqual(pick(run({ conclusion: 'cancelled' })), [7]);
    for (const o of [{ status: 'in_progress' }, { conclusion: 'success' }, { event: 'push' }, { event: 'release' },
      { event: 'workflow_dispatch' }, { event: 'pull_request_target' }, { updated_at: iso(NOW - 180 * MIN) },
      { updated_at: null }, { head_branch: null }, { run_attempt: MAX_ATTEMPTS }]) {
      assert.deepEqual(pick(run(o)), [], JSON.stringify(o));
    }
  });
  test('not when a newer run of that workflow exists for the branch', () => {
    const newer = { id: 8, status: 'queued', conclusion: null, created_at: iso(NOW - MIN) };
    assert.deepEqual(pick(run(), run(newer)), []);
    assert.deepEqual(pick(run(), run({ ...newer, workflow_id: 2 })), [7]);
    assert.deepEqual(pick(run(), run({ ...newer, head_branch: 'feat/y' })), [7]);
  });
});

describe('the pass', () => {
  test('re-runs the failed jobs, once', async () => {
    const s = setup();
    const r = await s.go();
    assert.deepEqual(s.calls.posts, ['repos/acme/northwind/actions/runs/7/rerun-failed-jobs']);
    assert.deepEqual([r.items[0].pr, r.items[0].jobs, r.items[0].outcome], [12, ['postgres'], 're-run requested']);
    await s.go();
    assert.equal(s.calls.posts.length, 1);
    assert.equal(s.records.length, 1);
  });

  test('off by default: lists it once and sends nothing, then acts when turned on', async () => {
    assert.equal(SCHEMA.rerunGivenUp.default, false);
    const s = setup({ act: false });
    await s.go();
    await s.go();
    assert.deepEqual(s.calls.posts, []);
    assert.deepEqual(s.records.map((r) => [r.act, r.outcome]), [[false, 'would re-run']]);
    s.cfg.act = true;
    await s.go();
    assert.equal(s.calls.posts.length, 1);
  });

  test('leaves a run alone, and does not ask twice', async () => {
    const cases = {
      'a failure of its own': { jobs: [passed, lost, broken] },
      'cancelled by a person': { notes: { 2: ['The run was canceled by @someone.'] } },
      'no job given up': { jobs: [passed, broken] },
      'PR closed': { prs: [] },
      'PR moved on': { prs: [{ number: 12, head: { sha: 'bbb' } }] },
    };
    for (const [name, o] of Object.entries(cases)) {
      const s = setup(o);
      await s.go();
      const reads = s.calls.reads;
      await s.go();
      assert.deepEqual([s.calls.posts.length, s.records.length, s.calls.reads], [0, 0, reads], name);
    }
  });

  test('somebody re-ran it first: left', async () => {
    for (const fresh of [run({ status: 'queued' }), run({ run_attempt: 2 })]) {
      const s = setup({ fresh });
      await s.go();
      assert.deepEqual(s.calls.posts, []);
      assert.equal(s.records[0].outcome, 'left: already running again');
    }
  });

  test('a second attempt given up again is re-run, a third is left', async () => {
    const s = setup({ fresh: run({ run_attempt: 2 }) });
    await s.go([run({ run_attempt: 2 })]);
    await s.go([run({ run_attempt: 3 })]);
    assert.equal(s.calls.posts.length, 1);
  });

  test('a failed lookup is asked again; a refused re-run is not repeated', async () => {
    const s = setup({ fail: { prs: true } });
    await s.go();
    assert.equal(s.records.length, 0);
    s.fail.prs = false;
    s.fail.post = true;
    await s.go();
    await s.go();
    assert.equal(s.calls.posts.length, 1);
    assert.deepEqual([s.records.length, s.records[0].ok], [1, false]);
  });

  test('no annotation yet: asked three times, then left', async () => {
    const notes = {};
    const s = setup({ notes });
    await s.go();
    notes[2] = [LOST];
    await s.go();
    assert.equal(s.calls.posts.length, 1);

    const never = setup({ notes: {} });
    for (let i = 0; i < 5; i++) await never.go();
    assert.deepEqual([never.calls.posts.length, never.calls.reads], [0, 6]);
  });

  test('waits while the API allowance is low', async () => {
    const s = setup({ remaining: MIN_RATE_REMAINING - 1 });
    assert.match((await s.go()).skipped, /headroom low/);
    assert.equal(s.calls.reads, 0);
  });
});
