import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { openDb } from '../lib/db.js';
import { createDbReadWorker } from '../lib/db-read-worker.js';
import { buildLanes, laneNamer } from '../lib/lanes.js';
import { serveStatic } from '../lib/respond.js';

const NOW = Date.parse('2026-12-29T20:00:00Z');
const SINCE = NOW - 15 * 60_000;
const at = (s) => new Date(SINCE + s * 1000).toISOString().replace('.000Z', 'Z');
const NONE = { jobs: [], admitted: [] };

const job = (id, over = {}) => ({
  id, name: 'build', status: 'in_progress', conclusion: null,
  createdAt: at(0), startedAt: at(60), completedAt: null, runnerName: 'mac-web', ...over,
});
const run = (id, jobs, over = {}) => ({
  id, repo: 'contoso/web', workflowName: 'ci', prNumber: 7, branch: 'fix', displayTitle: 'Fix it', jobs, ...over,
});
const build = (snapshot, finished = NONE) => buildLanes({ snapshot, finished, sinceMs: SINCE, now: NOW });
const only = (out) => { assert.equal(out.jobs.length, 1); return out.jobs[0]; };

describe('laneNamer', () => {
  test('names a repo from its own name when nothing says otherwise', () => {
    assert.equal(laneNamer()('contoso/order-desk'), 'Order desk');
  });
  test('exact names, prefixes and a last resort, first match first', () => {
    const of = laneNamer('web=Shop; api-*=Backend;contoso/docs=Docs;*=The rest');
    assert.equal(of('contoso/web'), 'Shop');
    assert.equal(of('Contoso/API-orders'), 'Backend');
    assert.equal(of('contoso/docs'), 'Docs');
    assert.equal(of('northwind/docs'), 'The rest');
  });
  test('ignores a rule it cannot read', () => {
    assert.equal(laneNamer('=x;y=;;web')('contoso/web'), 'Web');
  });
});

describe('buildLanes', () => {
  test('a queued job has not started, whatever startedAt GitHub gives it', () => {
    const j = only(build({ active: [run(1, [job(10, { status: 'queued', startedAt: at(0), runnerName: null })])] }));
    assert.deepEqual(j.slice(3, 8), [0, null, null, null, '']);
  });

  test('a job the admission hook holds has started and is not running', () => {
    const snapshot = { active: [run(1, [job(10)])], admission: { waiting: [{ runner: 'mac-web' }] } };
    assert.deepEqual(only(build(snapshot)).slice(3, 8), [0, 60, null, null, '']);
  });

  test('a held job runs from the moment it was admitted', () => {
    const admitted = [{ runner: 'mac-web', run_id: '1', ts: SINCE + 200_000 }];
    assert.deepEqual(only(build({ active: [run(1, [job(10)])] }, { jobs: [], admitted })).slice(3, 8), [0, 60, 200, null, '']);
  });

  test('an admission of the same runner for another run says nothing about this one', () => {
    const admitted = [{ runner: 'mac-web', run_id: '2', ts: SINCE + 200_000 }];
    assert.equal(only(build({ active: [run(1, [job(10)])] }, { jobs: [], admitted }))[5], 60);
  });

  test('the finished answer wins over a snapshot that still has the job running', () => {
    const jobs = [{
      id: 10, run_id: 1, repo: 'contoso/web', name: 'build', conclusion: 'failure', created_at: at(0),
      started_at: at(60), completed_at: at(300), runner_name: 'mac-web', hold_s: 30, workflow_name: 'ci',
    }];
    assert.deepEqual(only(build({ active: [run(1, [job(10)])] }, { jobs, admitted: [] })).slice(3, 8), [0, 60, 90, 300, 'f']);
  });

  test('leaves out skipped jobs, and finished jobs from before the window', () => {
    const out = build({
      active: [run(1, [
        job(10, { status: 'completed', conclusion: 'skipped', runnerName: null, completedAt: at(0) }),
        job(11, { status: 'completed', conclusion: 'success', completedAt: at(-30) }),
      ])],
    });
    assert.equal(out.jobs.length, 0);
  });

  test('says how long the queue expects to wait, per run', () => {
    assert.deepEqual(build({ queue: [{ id: 5, etaStartMs: [1000, 61000] }, { id: 6, etaStartMs: null }] }).eta, { 5: [1, 61] });
  });
});

test('the read worker finds jobs that finished in the window, in its first second too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lanes-'));
  const dbPath = join(dir, 'fleet.db');
  const db = openDb(dbPath);
  const add = (id, end) => db.prepare(`INSERT INTO jobs (id, run_id, repo, name, status, conclusion, created_at, started_at, completed_at)
    VALUES (?, 1, 'contoso/web', 'build', 'completed', 'success', ?, ?, ?)`).run(id, at(-60), at(-50), end);
  add(1, at(-1)); add(2, at(0)); add(3, at(30));
  const w = createDbReadWorker({ dbPath });
  try {
    const got = await w.run('lanes', { sinceMs: SINCE + 400 });
    assert.deepEqual(got.jobs.map((j) => j.id), [2, 3]);
  } finally {
    await w.close();
    db.close?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('the page', () => {
  const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
  const read = (f) => readFileSync(join(PUBLIC, f), 'utf8');
  test('loads nothing from another site', () => {
    for (const f of ['lanes.html', 'track.html', 'lanes.css', 'lanes.js', 'lanes-kit.js', 'lanes-people.js', 'lanes-scene.js', 'lanes-track.js']) {
      const away = (read(f).match(/https?:\/\/[^\s"'`)]+/g) ?? []).filter((u) => !u.startsWith('https://github.com/'));
      assert.deepEqual(away, [], f);
    }
  });
  test('the pool and the track have the same controls', () => {
    const ids = (f) => [...read(f).matchAll(/ (?:id|data-c|data-s)="[^"]*"/g)].map((m) => m[0]);
    assert.deepEqual(ids('track.html'), ids('lanes.html'));
  });
  test('/lanes and /track are served without their extension', async () => {
    for (const [path, title] of [['/lanes', 'CI lanes'], ['/track', 'CI track']]) {
      let status = 0, body = '';
      await serveStatic({ writeHead: (s) => { status = s; }, end: (b) => { body = String(b); } }, path);
      assert.equal(status, 200, path);
      assert.match(body, new RegExp(`<title>${title}</title>`));
    }
  });
  test('the service worker does not file either page as the dashboard\'s shell', () => {
    assert.match(read('sw.js'), /\(lanes\|track\|vendor\\\/three-\)[^\n]*return;/);
  });
});
