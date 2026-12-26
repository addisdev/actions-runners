import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { HookFeed, later, sign, signatureOk } from '../lib/hook-feed.js';
import { createDoor } from '../hook-door.mjs';

const R = 'o/r'; const MIN = 60_000;
const run = (id, status, o = {}) => ({ id, status, run_attempt: 1, updated_at: '2026-01-01T00:00:00Z', ...o });
const job = (id, runId, status, o = {}) => ({ id, run_id: runId, status, run_attempt: 1, ...o });
const iso = (t) => new Date(t).toISOString();
function setup(opts = {}) {
  let t = Date.parse('2026-01-01T00:00:00Z'); let n = 0; const feed = new HookFeed({ now: () => t, random: () => 1, covered: (r) => r !== 'o/elsewhere', ...opts });
  const other = () => feed.deliver({ id: `other${++n}`, event: 'workflow_run', payload: { repository: { full_name: 'o/other' }, workflow_run: { id: 999, status: 'queued', run_attempt: 1, updated_at: iso(t) } } });
  // The door works and GitHub has sent something: what it takes to be relied on.
  return { feed, go: (ms) => { t += ms; }, at: () => t, iso: (ms = 0) => iso(t + ms), other, knock: (id = 'door') => feed.beat({ id }), beat: (id = 'door') => { feed.beat({ id }); other(); },
    run: (r, id = `d${++n}`) => feed.deliver({ id, event: 'workflow_run', payload: { repository: { full_name: R }, workflow_run: r } }),
    job: (j, id = `d${++n}`) => feed.deliver({ id, event: 'workflow_job', payload: { repository: { full_name: R }, workflow_job: j } }) };
}
const all = { runs: true, runners: true }; const none = { runs: false, runners: false };

describe('signature', () => {
  test('takes GitHub\'s documented example and nothing near it', () => {
    const raw = Buffer.from('Hello, World!'); const good = 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';
    assert.equal(signatureOk("It's a Secret to Everybody", raw, good), true); assert.equal(sign("It's a Secret to Everybody", raw), good);
    for (const bad of [undefined, '', 'sha256=', good.slice(0, -1), good.replace('7', '8'), good.replace('sha256', 'sha1')]) assert.equal(signatureOk("It's a Secret to Everybody", raw, bad), false);
    assert.equal(signatureOk('', raw, sign('', raw)), false, 'no secret, no entry');
  });
});

describe('later', () => {
  test('attempt, then how far it got, then time', () => {
    assert.equal(later(run(1, 'completed'), run(1, 'queued', { run_attempt: 2 })).run_attempt, 2); assert.equal(later(run(1, 'completed'), run(1, 'in_progress', { updated_at: '2027-01-01T00:00:00Z' })).status, 'completed');
    assert.equal(later(run(1, 'queued', { n: 1 }), run(1, 'queued', { n: 2, updated_at: '2026-01-02T00:00:00Z' })).n, 2); assert.equal(later(null, run(1, 'queued')).id, 1);
  });
});

describe('HookFeed', () => {
  test('without a working door everything is asked, as before', () => {
    const s = setup(); s.feed.sawRuns(R, [run(1, 'queued')], s.at()); assert.deepEqual(s.feed.due(R), all); assert.equal(s.feed.jobs(run(1, 'queued')), null);
    s.beat(); assert.equal(s.feed.healthy, true); s.go(4 * MIN); assert.equal(s.feed.healthy, false); assert.deepEqual(s.feed.due(R), all);
  });
  test('without one, an answer is taken as it is, however soon after the last', () => {
    const s = setup(); s.feed.sawRuns(R, [run(1, 'completed'), run(2, 'queued')], s.at()); s.feed.sawJobs(R, run(2, 'queued'), [job(1, 2, 'completed'), job(2, 2, 'queued')], s.at()); s.go(4000);
    assert.deepEqual(s.feed.sawRuns(R, [run(1, 'in_progress')], s.at()).map((r) => [r.id, r.status]), [[1, 'in_progress']]);
    assert.deepEqual(s.feed.sawJobs(R, run(2, 'queued'), [job(1, 2, 'in_progress')], s.at()).map((j) => [j.id, j.status]), [[1, 'in_progress']]);
  });
  test('a door that works is not enough: only once an event has come through is it relied on', () => {
    const s = setup(); s.knock(); s.go(1); s.feed.sawRuns(R, [], s.at()); s.feed.sawRunners(R, [], s.at()); for (let i = 0; i < 30; i++) { s.go(MIN); s.knock(); assert.deepEqual(s.feed.due(R), all); }
    s.other(); assert.equal(s.feed.healthy, true); assert.deepEqual(s.feed.due(R), all, 'what was asked before that is suspect'); s.go(1); s.feed.sawRuns(R, [], s.at()); s.feed.sawRunners(R, [], s.at()); assert.deepEqual(s.feed.due(R), none);
  });
  test('changes no event told of end the trust, and it takes a wait and a new event to win it back', () => {
    const s = setup(); s.beat(); s.go(1); s.feed.sawRuns(R, [run(1, 'queued', { updated_at: s.iso() })], s.at()); const began = s.iso(2 * MIN);
    for (let i = 0; i < 10; i++) { s.go(MIN); s.knock(); } assert.equal(s.feed.healthy, true); s.feed.sawRuns(R, [run(1, 'in_progress', { updated_at: began })], s.at());
    assert.equal(s.feed.healthy, false); assert.deepEqual(s.feed.due(R), all); s.other(); assert.equal(s.feed.healthy, false, 'one event does not make up for it at once');
    for (let i = 0; i < 16; i++) { s.go(MIN); s.knock(); } assert.equal(s.feed.healthy, false); s.other(); assert.equal(s.feed.healthy, true);
  });
  test('the odd lost event does not', () => {
    const s = setup(); s.beat(); s.go(1); s.feed.sawRuns(R, [], s.at()); const at = s.iso(MIN); for (let id = 1; id <= 20; id++) { s.go(1000); if (id > 2) s.run(run(id, 'queued', { updated_at: at })); }
    for (let i = 0; i < 10; i++) { s.go(MIN); s.knock(); } s.feed.sawRuns(R, Array.from({ length: 20 }, (_, i) => run(i + 1, 'queued', { updated_at: at })), s.at()); assert.equal(s.feed.counts.missed, 2); assert.equal(s.feed.healthy, true);
  });
  test('a repository GitHub sends nothing for is asked every time; its name in another case is still its name', () => {
    const s = setup(); s.beat(); s.go(1); for (const r of ['o/elsewhere', R]) { s.feed.sawRuns(r, [], s.at()); s.feed.sawRunners(r, [], s.at()); }
    assert.deepEqual(s.feed.due('o/elsewhere'), all); assert.deepEqual(s.feed.due(R), none); s.run(run(5, 'queued', { updated_at: s.iso() })); assert.equal(s.feed.runs('O/R').length, 1); assert.deepEqual(s.feed.due('O/R'), none);
  });
  test('what changes in such a repository is no missed event, or one of them would end the trust for all', () => {
    const s = setup(); s.beat(); s.go(1); const far = 'o/elsewhere'; for (const r of [far, R]) { s.feed.sawRuns(r, [], s.at()); s.feed.sawRunners(r, [], s.at()); } const began = s.iso(MIN);
    for (let i = 0; i < 5; i++) { s.go(MIN); s.knock(); } s.feed.sawRuns(far, [run(1, 'queued', { updated_at: began })], s.at()); assert.equal(s.feed.counts.missed, 0); assert.equal(s.feed.healthy, true); assert.equal(s.feed.due(R).runs, false);
  });
  test('with one, a repository is asked once, then every ten minutes; its runners every two', () => {
    const s = setup(); s.beat(); s.go(1); s.feed.sawRuns(R, [], s.at()); s.feed.sawRunners(R, [], s.at()); assert.deepEqual(s.feed.due(R), none);
    for (let i = 0; i < 2; i++) { s.go(MIN); s.beat(); } assert.deepEqual(s.feed.due(R), { runs: false, runners: true });
    for (let i = 0; i < 8; i++) { s.go(MIN); s.beat(); } assert.equal(s.feed.due(R).runs, true);
  });
  test('after the door was away, or is a new one, everything is asked again', () => {
    const s = setup(); s.beat(); s.go(1); s.feed.sawRuns(R, [], s.at()); s.feed.sawRunners(R, [], s.at()); s.go(4 * MIN); s.beat(); assert.deepEqual(s.feed.due(R), all);
    s.go(1); s.feed.sawRuns(R, [], s.at()); s.feed.sawRunners(R, [], s.at()); assert.deepEqual(s.feed.due(R), none); s.beat('another'); assert.deepEqual(s.feed.due(R), all);
  });
  test('a run goes queued, running, done from events alone, in any order, each once', () => {
    const s = setup(); s.beat(); s.go(1); s.feed.sawRuns(R, [], s.at()); s.go(1);
    assert.equal(s.run(run(5, 'in_progress'), 'a'), 'applied'); s.run(run(5, 'queued'), 'b'); assert.equal(s.feed.runs(R)[0].status, 'in_progress');
    s.run(run(5, 'completed', { conclusion: 'success' }), 'c'); assert.equal(s.run(run(5, 'queued', { run_attempt: 9 }), 'c'), 'repeat'); assert.equal(s.feed.runs(R)[0].conclusion, 'success'); assert.equal(s.feed.due(R).runs, false);
  });
  test('an answer older than an event does not undo it; a newer one replaces it', () => {
    const s = setup(); s.beat(); const asked = s.at(); s.go(5); s.run(run(1, 'completed')); s.run(run(2, 'queued'));
    assert.deepEqual(s.feed.sawRuns(R, [run(1, 'in_progress')], asked).map((r) => [r.id, r.status]), [[1, 'completed'], [2, 'queued']]);
    s.go(5000); assert.deepEqual(s.feed.sawRuns(R, [run(1, 'in_progress')], s.at()).map((r) => [r.id, r.status]), [[1, 'completed'], [2, 'queued']], 'GitHub can be seconds behind its own events');
    s.go(20_000); assert.deepEqual(s.feed.sawRuns(R, [run(1, 'completed')], s.at()).map((r) => r.id), [1], 'run 2 is gone at GitHub, so it goes here');
    s.go(20_000); assert.equal(s.feed.sawRuns(R, [run(1, 'in_progress')], s.at())[0].status, 'completed', 'an attempt that is over stays over, however far behind the answer is');
    assert.equal(s.feed.sawRuns(R, [run(1, 'queued', { run_attempt: 2 })], s.at())[0].status, 'queued', 'a new attempt is another matter');
    s.run(run(3, 'in_progress', { updated_at: s.iso() })); s.go(20_000); assert.equal(s.feed.sawRuns(R, [run(3, 'queued')], s.at())[0].status, 'queued', 'for anything else, past those seconds GitHub is right');
  });
  test('a copy of an old event brings nothing back', () => {
    const s = setup(); s.beat(); const old = run(7, 'queued', { updated_at: s.iso() }); s.go(MIN); s.feed.sawRuns(R, [], s.at()); s.go(1); assert.equal(s.run(old, 'another-id'), 'old');
    assert.equal(s.job(job(1, 7, 'queued', { created_at: old.updated_at }), 'and-another'), 'old'); assert.deepEqual(s.feed.runs(R), []); assert.equal(s.feed.due(R).runs, false);
  });
  test('a job of a run nobody announced makes us ask', () => { const s = setup(); s.beat(); s.go(1); s.feed.sawRuns(R, [], s.at()); s.job(job(9, 77, 'queued')); assert.equal(s.feed.due(R).runs, true); });
  test('jobs are asked for once, then kept by events; steps are refreshed every five minutes', () => {
    const s = setup(); s.beat(); s.go(1); const r = run(5, 'in_progress'); s.feed.sawRuns(R, [r], s.at()); s.job(job(1, 5, 'queued')); assert.equal(s.feed.jobs(r), null, 'one event is not the whole list');
    s.feed.sawJobs(R, r, [job(1, 5, 'queued'), job(2, 5, 'queued')], s.at()); s.go(1); s.job(job(1, 5, 'completed')); s.job(job(3, 5, 'queued'));
    assert.equal(s.feed.jobs({ id: 5, runAttempt: 1 }).length, 3, 'the collector\'s own shape');
    assert.deepEqual(s.feed.jobs(r).map((j) => [j.id, j.status]), [[1, 'completed'], [2, 'queued'], [3, 'queued']]); for (let i = 0; i < 5; i++) { s.go(MIN); s.beat(); } assert.equal(s.feed.jobs(r), null);
  });
  test('a re-run starts a new job list', () => {
    const s = setup(); s.beat(); s.go(1); s.feed.sawJobs(R, run(5, 'completed'), [job(1, 5, 'completed')], s.at()); s.go(1); s.job(job(8, 5, 'queued', { run_attempt: 2 }));
    assert.equal(s.feed.jobs({ id: 5, runAttempt: 1 }), null, 'the collector\'s own shape of the old attempt');
    assert.equal(s.feed.jobs(run(5, 'queued', { run_attempt: 2 })), null); assert.deepEqual(s.feed.sawJobs(R, run(5, 'queued', { run_attempt: 2 }), [job(8, 5, 'queued', { run_attempt: 2 })], s.at()).map((j) => j.id), [8]);
  });
  test('a copy of a job is as old as the last word on it', () => {
    const s = setup(); s.beat(); s.go(1); const r = run(5, 'in_progress'); s.feed.sawJobs(R, r, [job(1, 5, 'queued'), job(2, 5, 'queued')], s.at()); const asked = s.at(); s.go(MIN); s.job(job(2, 5, 'in_progress')); const told = s.at(); s.go(MIN);
    assert.deepEqual(s.feed.jobs(r).map((j) => s.feed.heardAt(j)), [asked, told]);
  });
  test('a runner is busy while any job has it, whatever order the news comes in', () => {
    const s = setup(); s.beat(); s.go(1); s.feed.sawRuns(R, [run(5, 'in_progress')], s.at()); s.feed.sawRunners(R, [{ name: 'm1', busy: true }], s.at()); const m1 = () => s.feed.runners(R)[0].busy; const on = { runner_name: 'm1' };
    s.go(1000); const end = s.iso(); s.job(job(2, 5, 'in_progress', on)); s.job(job(1, 5, 'completed', { ...on, completed_at: end })); assert.equal(m1(), true, 'the end of the job before arrives last');
    s.go(1000); s.job(job(2, 5, 'completed', { ...on, completed_at: s.iso() })); assert.equal(m1(), false);
    const asked = s.at(); s.go(3000); s.job(job(3, 5, 'in_progress', on)); s.feed.sawRunners(R, [{ name: 'm1', busy: false }], asked); assert.equal(m1(), true, 'the answer was asked for before the job began');
    s.go(MIN); s.feed.sawRunners(R, [{ name: 'm1', busy: false }], s.at()); assert.equal(m1(), false, 'a later answer is right: that job\'s end was lost');
  });
  test('after a gap on a standby everything is asked', () => { const s = setup(); s.beat(); s.go(1); s.feed.sawRuns(R, [], s.at()); s.feed.sawRunners(R, [], s.at()); s.feed.clear(); assert.deepEqual(s.feed.due(R), all); });
  test('a job marks its runner busy and free', () => {
    const s = setup(); s.beat(); s.go(1); s.feed.sawRuns(R, [run(5, 'in_progress')], s.at()); s.feed.sawRunners(R, [{ name: 'm1', busy: false }], s.at());
    s.job(job(1, 5, 'in_progress', { runner_name: 'm1' })); assert.equal(s.feed.runners(R)[0].busy, true); s.job(job(1, 5, 'completed', { runner_name: 'm1', completed_at: s.iso() })); assert.equal(s.feed.runners(R)[0].busy, false);
  });
  test('forgets what is over and what is no longer watched', () => {
    const s = setup(); s.beat(); s.run(run(5, 'queued')); s.job(job(1, 5, 'queued')); s.go(11 * MIN); s.feed.trim([R], new Set([5])); assert.equal(s.feed.jobsByRun.size, 1); s.feed.trim([], new Set()); assert.equal(s.feed.jobsByRun.size, 0); assert.equal(s.feed.repos.size, 0);
  });
  test('other events and broken ones are ignored', () => { const s = setup(); for (const [event, payload] of [['push', { repository: { full_name: R } }], ['workflow_run', {}], ['workflow_job', { repository: { full_name: R }, workflow_job: {} }], ['workflow_run', null]]) assert.equal(s.feed.deliver({ id: `${event}${JSON.stringify(payload)}`, event, payload }), 'ignored'); });
});

describe('the door', () => {
  async function open({ dashboard = () => 202 } = {}) {
    const got = []; const secret = 'a-long-enough-secret'; let base; const logs = [];
    const f = async (url, o = {}) => {
      if (url.startsWith('http://dash')) { const status = dashboard(got.length); if (status < 500) got.push({ event: o.headers['x-github-event'], raw: Buffer.from(o.body).toString(), ok: signatureOk(secret, Buffer.from(o.body), o.headers['x-hub-signature-256']) }); return new Response(null, { status }); }
      return fetch(url.replace('https://hooks.test', base), o);
    };
    const door = createDoor({ secret, publicUrl: 'https://hooks.test/github', dashboardUrl: 'http://dash', fetch: f, log: (m) => logs.push(m), retryMs: 10 });
    await new Promise((r) => door.server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${door.server.address().port}`;
    const post = (body, h = {}, path = '/github') => fetch(base + path, { method: 'POST', body, headers: { 'x-github-event': 'workflow_job', 'x-github-delivery': 'abcd-1234', 'x-hub-signature-256': sign(secret, body), ...h } }).then((r) => r.status);
    return { ...door, got, post, base: () => base, logs, close: () => { door.server.closeAllConnections(); door.server.close(); } };
  }
  const settle = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => { setTimeout(r, 10); }); };
  test('a signed event is answered and handed on as it came; anything else is turned away', async () => {
    const d = await open(); try {
      assert.equal(await d.post('{"a":1}'), 202); await settle(() => d.got.length); assert.deepEqual(d.got, [{ event: 'workflow_job', raw: '{"a":1}', ok: true }]);
      assert.equal(await d.post('{"a":2}', { 'x-hub-signature-256': sign('wrong-secret-here', '{"a":2}') }), 401); assert.equal(await d.post('{}', {}, '/api/state'), 404); assert.equal((await fetch(`${d.base()}/github`)).status, 404); assert.equal((await fetch(`${d.base()}/`)).status, 404);
      assert.equal(await d.post('{"b":1}', { 'x-github-event': 'ping' }), 202); assert.equal(await d.post('x'.repeat(1024 * 1024 + 1)).catch(() => 413), 413); assert.equal(d.got.length, 1);
    } finally { d.close(); }
  });
  test('no request stops it, and what no signature comes with is never held', async () => {
    const d = await open(); try {
      const { port } = d.server.address(); const odd = await new Promise((ok, no) => { http.get({ host: '127.0.0.1', port, path: '//' }, (r) => { r.resume(); ok(r.statusCode); }).on('error', no); }); assert.equal(odd, 400);
      for (const h of [{ 'x-hub-signature-256': '' }, { 'x-hub-signature-256': 'sha256=short' }, { 'x-github-delivery': '../x' }]) {
        // Answered before the body is there: only its headers were needed.
        const code = await new Promise((ok, no) => { const q = http.request({ host: '127.0.0.1', port, path: '/github', method: 'POST', headers: { 'content-length': 900_000, 'x-github-event': 'workflow_job', 'x-github-delivery': 'abcd-1234', 'x-hub-signature-256': sign('x', ''), ...h } }, (r) => { ok(r.statusCode); q.destroy(); }); q.on('error', no); q.write('{'); });
        assert.equal(code, 401);
      }
      const cut = http.request({ host: '127.0.0.1', port, path: '/github', method: 'POST', headers: { 'content-length': 900, 'x-github-event': 'workflow_job', 'x-github-delivery': 'abcd-1234', 'x-hub-signature-256': sign('x', '') } }); cut.on('error', () => {}); cut.write('{'); await new Promise((r) => { setTimeout(r, 30); }); cut.destroy();
      assert.equal(await d.post('{"a":1}'), 202); await settle(() => d.got.length); assert.equal(d.got.length, 1);
    } finally { d.close(); }
  });
  test('after a knock that failed it is a new door, so everything is asked again', async () => {
    const d = await open(); try {
      await d.beat(); d.server.maxConnections = 200; const base = d.server.listeners('request')[0]; d.server.removeAllListeners('request'); d.server.on('request', (q, r) => { r.statusCode = 502; r.end(); }); await assert.rejects(d.beat(), /did not reach this door \(502\)/);
      d.server.removeAllListeners('request'); d.server.on('request', base); await d.beat(); const [a, b] = d.got.map((g) => JSON.parse(g.raw).id); assert.notEqual(a, b);
    } finally { d.close(); }
  });
  test('while the dashboard is away, GitHub is still answered and nothing is lost', async () => {
    let down = 3; const d = await open({ dashboard: () => (down-- > 0 ? 503 : 202) }); try { for (const n of [1, 2]) assert.equal(await d.post(`{"n":${n}}`, { 'x-github-delivery': `delivery-${n}` }), 202); await settle(() => d.got.length === 2); assert.deepEqual(d.got.map((g) => g.raw), ['{"n":1}', '{"n":2}']); } finally { d.close(); }
  });
  test('it vouches for itself only when its own public address answers', async () => {
    const d = await open(); try { await d.beat(); assert.equal(d.got[0].event, 'door-beat'); assert.equal(d.got[0].ok, true); assert.ok(JSON.parse(d.got[0].raw).id.startsWith(d.id)); } finally { d.close(); }
    const other = createDoor({ secret: 'a-long-enough-secret', publicUrl: 'https://hooks.test/github', dashboardUrl: 'http://dash', fetch: async () => new Response('someone else') }); await assert.rejects(other.beat(), /did not reach this door/);
  });
});
