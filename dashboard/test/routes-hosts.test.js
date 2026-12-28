// The host routes keep nothing of their own: what they change in the daemon goes
// through the context fleetd.js hands them (lib/routes-hosts.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostRoutes } from '../lib/routes-hosts.js';

test('a runner another host added starts the cooldown and is the last autoscale the daemon reports', async () => {
  const command = { id: 7, host_id: 'mac-2', status: 'sent', action: 'runner.register',
    args: JSON.stringify({ repo: 'o/r', cooldown: { role: 'ci', mode: 'burst' } }) };
  const seen = {};
  const ctx = {
    CONFIG: { databaseUrl: null },
    warn: (...a) => assert.fail(a.join(' ')),
    db: { prepare: () => ({ get: () => undefined }) },
    authorizeHost: () => ({ ok: true }),
    stmt: { commandById: { get: () => command }, completeCommand: { run: () => ({ changes: 1 }) } },
    recordScaleUpMeta: (last, plan) => { seen.plan = plan; return {}; },
    set lastAutoscale(value) { seen.last = value; },
  };
  const req = {
    headers: { authorization: `Bearer ${'a'.repeat(64)}` },
    async* [Symbol.asyncIterator]() { yield JSON.stringify({ host: 'mac-2', results: [{ id: 7, ok: true }] }); },
  };
  const res = { writeHead(status) { seen.status = status; }, end(text) { seen.body = JSON.parse(text); } };

  await hostRoutes(ctx)['POST /api/host/results']({ req, res });

  assert.equal(seen.status, 200);
  assert.deepEqual(seen.body, { ok: true, recorded: 1 });
  assert.deepEqual(seen.plan, { repo: 'o/r', role: 'ci', mode: 'burst' });
  assert.equal(seen.last?.host, 'mac-2');
  assert.equal(seen.last?.acted, true);
});
