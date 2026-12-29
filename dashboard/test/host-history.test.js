// Every host's memory vitals over time: the columns on host_heartbeats, what a
// heartbeat stores in them, and the by-day read behind `cockpit hosts --history`.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { INSERT_HEARTBEAT, openDb } from '../lib/db.js';
import { createDbReadWorker } from '../lib/db-read-worker.js';
import { HISTORY_MAX_DAYS, hostHistory } from '../lib/host-history.js';
import { hostRoutes } from '../lib/routes-hosts.js';

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const file = () => {
  const dir = mkdtempSync(join(tmpdir(), 'host-history-'));
  dirs.push(dir);
  return join(dir, 'fleet.db');
};
const rows = (db) => db.prepare(
  'SELECT mem_free_pct, swap_used_mb, swapins_per_sec, pressure FROM host_heartbeats ORDER BY ts').all().map((r) => ({ ...r }));

test('an old database gains the columns, and its rows read as null', () => {
  const path = file();
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE host_heartbeats (host_id TEXT NOT NULL, ts INTEGER NOT NULL, load1 REAL, mem_free_pct INTEGER,
      disk_free_gb REAL, runner_count INTEGER, busy_count INTEGER, PRIMARY KEY (host_id, ts));
    INSERT INTO host_heartbeats VALUES ('mac-2', 1, 2.5, 40, 100, 3, 1);`);
  old.close();
  openDb(path).close();
  const db = openDb(path); // a second start changes nothing
  assert.deepEqual(rows(db), [{ mem_free_pct: 40, swap_used_mb: null, swapins_per_sec: null, pressure: null }]);
  // A coordinator rolled back to the older insert still writes to the new table.
  db.prepare(`INSERT INTO host_heartbeats (host_id, ts, load1, mem_free_pct, disk_free_gb, runner_count, busy_count)
    VALUES ('mac-2', 2, 1, 41, 100, 3, 1)`).run();
  assert.equal(rows(db)[1].swap_used_mb, null);
  db.close();
});

test('a heartbeat stores the vitals it carries, and null for what an older agent does not send', async () => {
  const db = openDb(file());
  const beat = async (host) => {
    const seen = {};
    const ctx = {
      CONFIG: { databaseUrl: null }, MAX_HOST_RUNNERS: 256, db, num: (v) => (Number.isFinite(v) ? v : null),
      warn: (...a) => assert.fail(a.join(' ')), authorizeHost: () => ({ ok: true }),
      stmt: { upsertHost: { run() {} }, insertHeartbeat: db.prepare(INSERT_HEARTBEAT) },
      hostState: new Map(), claimLocalCommands: () => [],
    };
    const req = {
      headers: { authorization: `Bearer ${'a'.repeat(64)}` },
      async* [Symbol.asyncIterator]() { yield JSON.stringify({ id: 'mac-2', name: 'mac-2', runners: [], host }); },
    };
    await hostRoutes(ctx)['POST /api/host/heartbeat']({ req, res: { writeHead(s) { seen.status = s; }, end() {} } });
    assert.equal(seen.status, 200);
    const [row] = rows(db);
    db.exec('DELETE FROM host_heartbeats');
    return row;
  };
  assert.deepEqual(await beat({ memFreePct: 30, swapUsedMb: 5922.44, swapinsPerSec: 2.5, memPressure: 'warning' }),
    { mem_free_pct: 30, swap_used_mb: 5922, swapins_per_sec: 2.5, pressure: 'warning' });
  const none = { mem_free_pct: 30, swap_used_mb: null, swapins_per_sec: null, pressure: null };
  assert.deepEqual(await beat({ memFreePct: 30 }), none);
  assert.deepEqual(await beat({ memFreePct: 30, swapUsedMb: 'x', swapinsPerSec: null, memPressure: { a: 1 } }), none);
  db.close();
});

describe('vitals by day', () => {
  const now = new Date(2026, 11, 29, 15, 0, 0).getTime();
  const day = (d, minute = 0) => new Date(2026, 11, d, 1, minute, 0).getTime();
  const path = file();
  const db = openDb(path);
  after(() => db.close());
  db.prepare("INSERT INTO hosts (host_id) VALUES ('mac-2')").run();
  const insert = db.prepare(INSERT_HEARTBEAT);
  for (let i = 1; i <= 10; i++) {
    insert.run('mac-2', day(29, i), 1, i * 10, 100 + i, 3, i % 2, i * 1000, i, 'normal');
  }
  insert.run('mac-2', day(28), 1, 50, 90, 3, 2, null, null, null); // before the columns
  insert.run('mac-2', day(26), 1, 50, 90, 3, 2, null, null, null); // before the window
  const sample = db.prepare(`INSERT INTO host_samples (ts, mem_free_pct, swapins_per_sec, swap_used_mb, disk_free_gb, busy_runners, host_id)
    VALUES (?,?,?,?,?,?,?)`);
  sample.run(day(29, 1), 70, 0, 512, 700, 4, 'mac-1');
  sample.run(day(28, 1), 70, 0, 512, 700, 4, null);

  test('one row per host and day, the coordinator from its own samples', () => {
    const r = hostHistory(db, { days: 3, now });
    assert.deepEqual(r.hosts.map((h) => [h.id, h.days.map((d) => d.day)]),
      [['mac-1', ['2026-12-29']], ['mac-2', ['2026-12-28', '2026-12-29']]]);
    assert.deepEqual(r.hosts[0].days[0], { day: '2026-12-29', samples: 1, memFreePctP10: 70, swapSamples: 1,
      swapinsPerSecP50: 0, swapinsPerSecP90: 0, swapUsedMbP50: 512, diskFreeGbP10: 700, busyAvg: 4 });
    assert.deepEqual(r.hosts[1].days[1], { day: '2026-12-29', samples: 10, memFreePctP10: 10, swapSamples: 10,
      swapinsPerSecP50: 5, swapinsPerSecP90: 9, swapUsedMbP50: 5000, diskFreeGbP10: 101, busyAvg: 0.5 });
  });

  test('a day from before the columns has no swap figures, not zeros', () => {
    const [old] = hostHistory(db, { days: 3, now }).hosts[1].days;
    assert.deepEqual([old.samples, old.memFreePctP10, old.swapSamples, old.swapinsPerSecP50, old.swapinsPerSecP90, old.swapUsedMbP50],
      [1, 50, 0, null, null, null]);
  });

  test('the window is whole days, between 1 and the most it reads', () => {
    assert.equal(hostHistory(db, { days: 1, now }).since, new Date(2026, 11, 29).getTime());
    assert.equal(hostHistory(db, { days: 1000, now }).days, HISTORY_MAX_DAYS);
    assert.equal(hostHistory(db, { days: NaN, now }).days, 7);
  });

  test('the read thread gives the same answer', async () => {
    const w = createDbReadWorker({ dbPath: path });
    try {
      assert.deepEqual(await w.run('hostHistory', { days: 3, now }), hostHistory(db, { days: 3, now }));
    } finally { await w.close(); }
  });
});
