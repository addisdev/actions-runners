// Annotation classification (lib/failures.js) for causes a workflow, not
// GitHub, names. Held-timeout classification lives in verdict.test.js.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { classifyAnnotations, FAILURE_CLASSES, workPassedFromSteps, runFailureClass } from '../lib/failures.js';
import { NOT_YOUR_CODE } from '../lib/verdict.js';

describe('host-diagnosed classification', () => {
  test("a workflow's host diagnosis wins over the step's exit code", () => {
    assert.equal(classifyAnnotations([
      'Process completed with exit code 70.',
      "CoreSimulator on build-host is older than this Xcode needs — run 'sudo xcodebuild -runFirstLaunch' there, then re-run. The runner host needs attention, this is not a code failure",
    ]), 'host-broken');
    assert.equal(classifyAnnotations(['Simulator would not boot after 3 attempts — the runner host needs attention, this is not a code failure']), 'host-broken');
  });

  test('a failure the workflow pinned on the code stays job-failed', () => {
    assert.equal(classifyAnnotations(['UnitTests failed again when retried alone after the runner died — a failure of the code, not the host']), 'job-failed');
    assert.equal(classifyAnnotations(['Unit tests failed on their own merits — not retrying']), 'job-failed');
  });

  test('the class blames the host and is not your code', () => {
    assert.equal(FAILURE_CLASSES['host-broken'].blame, 'host');
    assert.ok(NOT_YOUR_CODE.includes('host-broken'));
  });
});

describe('a held job\'s work, and a run red for a hold', () => {
  // agents run 47752325867 attempt 3, kit-library on forge-agents-4.
  const steps = (own) => [
    { name: 'Set up job', conclusion: 'success' },
    { name: 'Set up runner', conclusion: 'success' },
    ...own,
    { name: 'Post Run actions/checkout@3d3c42e', conclusion: 'success' },
    { name: 'Complete runner', conclusion: 'success' },
    { name: 'Complete job', conclusion: 'success' },
  ];

  test('every own step passed: the work passed', () => {
    assert.equal(workPassedFromSteps(steps([
      { name: 'Run actions/checkout@3d3c42e', conclusion: 'success' },
      { name: "Library on Apple's Python (3.9)", conclusion: 'success' },
      { name: 'pyflakes', conclusion: 'success' },
    ])), true);
  });

  test('cancelled while still held: its steps were skipped, the work never ran', () => {
    assert.equal(workPassedFromSteps(steps([
      { name: 'Run actions/checkout@3d3c42e', conclusion: 'skipped' },
      { name: 'pyflakes', conclusion: 'skipped' },
    ])), false);
  });

  test('a step cancelled mid-run, or one that failed, is no pass', () => {
    assert.equal(workPassedFromSteps(steps([{ name: 'test', conclusion: 'cancelled' }])), false);
    assert.equal(workPassedFromSteps(steps([{ name: 'a', conclusion: 'success' }, { name: 'b', conclusion: 'failure' }])), false);
  });

  test('no steps to judge is unknown', () => {
    assert.equal(workPassedFromSteps([]), null);
    assert.equal(workPassedFromSteps(undefined), null);
    assert.equal(workPassedFromSteps(steps([])), null);
  });

  const held = { cls: 'admission-hold', startedAt: '2026-12-07T14:38:59Z', completedAt: '2026-12-07T15:09:08Z', heldS: 1535, workPassed: true };
  const gate = { cls: 'job-failed', startedAt: '2026-12-07T15:09:10Z', completedAt: '2026-12-07T15:09:14Z' };

  test('a gate that failed only after the held job ended is the hold\'s, not the code\'s', () => {
    assert.deepEqual(runFailureClass([gate, held]), { cls: 'admission-hold', heldS: 1535, workPassed: true });
  });

  test('a failure of its own beside the hold is the code\'s, whichever ended last', () => {
    const test1 = { cls: 'job-failed', startedAt: '2026-12-07T14:50:00Z', completedAt: '2026-12-07T14:55:00Z' };
    assert.deepEqual(runFailureClass([held, test1, gate]), { cls: 'job-failed', heldS: null, workPassed: null });
    const late = { ...test1, completedAt: '2026-12-07T15:20:00Z' };
    assert.equal(runFailureClass([held, late]).cls, 'job-failed');
  });

  test('a failure long after the hold is not downstream of it', () => {
    const later = { cls: 'job-failed', startedAt: '2026-12-07T15:30:00Z', completedAt: '2026-12-07T15:31:00Z' };
    assert.equal(runFailureClass([held, later]).cls, 'job-failed');
  });

  test('work passed only when every held job\'s work passed', () => {
    const notRun = { ...held, workPassed: false, heldS: 1800 };
    assert.deepEqual(runFailureClass([held, notRun, gate]), { cls: 'admission-hold', heldS: 1800, workPassed: false });
    assert.equal(runFailureClass([{ ...held, workPassed: null }, gate]).workPassed, null);
  });

  test('no red jobs, no class; a run without holds keeps its newest class', () => {
    assert.equal(runFailureClass([]), null);
    assert.equal(runFailureClass([{ cls: 'runner-lost', completedAt: '2026-12-07T10:00:00Z' }, { cls: 'job-failed', completedAt: '2026-12-07T09:00:00Z' }]).cls, 'runner-lost');
  });
});
