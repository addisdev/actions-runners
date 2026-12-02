// CI speed plan S2: the nightly dispatcher's report, as alert rows.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../lib/db.js';
import { nightlyReport, parseManifest, easternEpoch, easternDate } from '../lib/nightly.js';

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// 2026-12-02 is EST (UTC-5): 00:30 Eastern is 05:30Z.
const NIGHT = '2026-12-02';
const at = (hhmm) => easternEpoch(NIGHT, hhmm);

function setup({ log = [], listedAt = at('00:00') } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nightly-'));
  dirs.push(dir);
  const manifestPath = join(dir, 'nightly-dispatch.tsv');
  writeFileSync(manifestPath, [
    '# comment',
    '00:30  heavy  o/a  ci.yml  develop',
    '01:00  light  o/b  e2e.yml  develop  0',
  ].join('\n'));
  utimesSync(manifestPath, new Date(listedAt), new Date(listedAt));
  const logPath = join(dir, 'nightly-dispatch.ndjson');
  writeFileSync(logPath, log.map((l) => JSON.stringify({ night: NIGHT, ...l })).join('\n') + (log.length ? '\n' : ''));
  const db = openDb(join(dir, 'test.db'));
  return { manifestPath, logPath, db };
}
const run = (db, o) => db.prepare(`INSERT INTO runs (id, repo, event, status, created_at, workflow_path, html_url)
  VALUES (?,?,?,?,?,?,?)`).run(o.id, o.repo, o.event ?? 'workflow_dispatch', o.status, new Date(o.created).toISOString(),
  `.github/workflows/${o.wf}`, 'u');

describe('nightly helpers', () => {
  test('Eastern slots in winter and summer', () => {
    assert.equal(new Date(easternEpoch('2026-12-02', '00:30')).toISOString(), '2026-12-02T05:30:00.000Z');
    assert.equal(new Date(easternEpoch('2026-07-02', '00:30')).toISOString(), '2026-07-02T04:30:00.000Z');
    assert.equal(easternDate(Date.parse('2026-12-02T04:59:00Z')), '2026-12-01');
  });

  test('the manifest parser skips comments and short lines', () => {
    assert.deepEqual(parseManifest('# x\n00:30 heavy o/a ci.yml develop\nbad line\n01:00 light o/b x.yml main 0 # note'),
      [{ slot: '00:30', lane: 'heavy', repo: 'o/a', workflow: 'ci.yml', ref: 'develop', idleHours: 26 },
        { slot: '01:00', lane: 'light', repo: 'o/b', workflow: 'x.yml', ref: 'main', idleHours: 0 }]);
  });
});

describe('nightlyReport', () => {
  test('no manifest, no report', () => {
    const { db } = setup();
    assert.deepEqual(nightlyReport({ manifestPath: '/nope', db }).alerts, []);
  });

  test('an entry with no record 45 minutes after its slot alerts; before that it does not', () => {
    const s = setup();
    assert.equal(nightlyReport({ ...s, now: at('01:10') }).alerts.length, 0);
    const r = nightlyReport({ ...s, now: at('01:20') });
    assert.deepEqual(r.alerts.map((a) => a.key), ['nightly:o/a:ci.yml']);
    assert.match(r.alerts[0].title, /Nightly not dispatched: a ci.yml/);
  });

  test('a manifest installed after the slot owes nothing for it', () => {
    const s = setup({ listedAt: at('17:00') });
    assert.equal(nightlyReport({ ...s, now: at('18:00') }).alerts.length, 0);
  });

  test('skipped-idle is quiet; three failures alert with the error', () => {
    const t = at('00:31') / 1000;
    const s = setup({ log: [
      { ts: t, result: 'failed', repo: 'o/a', workflow: 'ci.yml', detail: 'HTTP 403' },
      { ts: t + 600, result: 'failed', repo: 'o/a', workflow: 'ci.yml', detail: 'HTTP 403' },
      { ts: t + 1200, result: 'failed', repo: 'o/a', workflow: 'ci.yml', detail: 'HTTP 403' },
      { ts: at('01:01') / 1000, result: 'skipped-idle', repo: 'o/b', workflow: 'e2e.yml' },
    ] });
    const r = nightlyReport({ ...s, now: at('03:00') });
    assert.equal(r.alerts.length, 1);
    assert.match(r.alerts[0].body, /refused the dispatch 3 times.*HTTP 403/);
  });

  test('two failures are still being retried: quiet', () => {
    const t = at('00:31') / 1000;
    const s = setup({ log: [
      { ts: t, result: 'failed', repo: 'o/a', workflow: 'ci.yml', detail: 'x' },
      { ts: t + 600, result: 'failed', repo: 'o/a', workflow: 'ci.yml', detail: 'x' },
      { ts: at('01:01') / 1000, result: 'dispatched', repo: 'o/b', workflow: 'e2e.yml' },
    ] });
    assert.equal(nightlyReport({ ...s, now: at('01:30') }).alerts.length, 0);
  });

  test('a dispatch with a started run is quiet; no run or a queued run after 2 h alerts', () => {
    const s = setup({ log: [
      { ts: at('00:31') / 1000, result: 'dispatched', repo: 'o/a', workflow: 'ci.yml' },
      { ts: at('01:01') / 1000, result: 'dispatched', repo: 'o/b', workflow: 'e2e.yml' },
    ] });
    run(s.db, { id: 1, repo: 'o/a', status: 'in_progress', created: at('00:31') + 5000, wf: 'ci.yml' });
    assert.equal(nightlyReport({ ...s, now: at('02:00') }).alerts.length, 0, 'inside 2 h');
    const r = nightlyReport({ ...s, now: at('03:10') });
    assert.deepEqual(r.alerts.map((a) => a.title), ['Nightly dispatched but no run: b e2e.yml']);
    run(s.db, { id: 2, repo: 'o/b', status: 'queued', created: at('01:01') + 5000, wf: 'e2e.yml' });
    assert.deepEqual(nightlyReport({ ...s, now: at('03:10') }).alerts.map((a) => a.title),
      ['Nightly still queued 2 h after dispatch: b e2e.yml']);
    assert.equal(nightlyReport({ ...s, now: at('03:10') }).entries[0].run.id, 1);
  });

  test('a run from another trigger does not count as the dispatch', () => {
    const s = setup({ log: [{ ts: at('00:31') / 1000, result: 'dispatched', repo: 'o/a', workflow: 'ci.yml' },
      { ts: at('01:01') / 1000, result: 'skipped-idle', repo: 'o/b', workflow: 'e2e.yml' }] });
    run(s.db, { id: 3, repo: 'o/a', event: 'schedule', status: 'completed', created: at('00:40'), wf: 'ci.yml' });
    assert.equal(nightlyReport({ ...s, now: at('03:00') }).alerts.length, 1);
  });

  test('missed slots alert', () => {
    const s = setup({ log: [
      { ts: at('06:10') / 1000, result: 'missed', repo: 'o/a', workflow: 'ci.yml', detail: 'slot passed' },
      { ts: at('06:10') / 1000, result: 'missed', repo: 'o/b', workflow: 'e2e.yml', detail: 'slot passed' },
    ] });
    assert.equal(nightlyReport({ ...s, now: at('07:00') }).alerts.length, 2);
  });
});
