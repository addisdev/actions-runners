import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import http from 'node:http';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppToken, appJwt } from '../lib/app-token.js';
import { GitHub, etagFor } from '../lib/github.js';
import { PERMISSIONS, manifest, setupServer } from '../scripts/github-app-setup.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
let dir, keyFile;
before(() => { dir = mkdtempSync(join(tmpdir(), 'app-token-')); keyFile = join(dir, 'key.pem'); writeFileSync(keyFile, privateKey, { mode: 0o600 }); });
after(() => rmSync(dir, { recursive: true, force: true }));

const reply = (status, body, headers = {}) => new Response(status === 304 ? null : JSON.stringify(body), { status, headers });
const reset = Math.floor(Date.now() / 1000) + 1800;
const rate = (limit, left) => ({ 'x-ratelimit-limit': `${limit}`, 'x-ratelimit-remaining': `${left}`, 'x-ratelimit-reset': `${reset}` });

/** GitHub, as far as these tests need it: tokens app-1, app-2, ... for the App, `me` for the login. */
function fakeGitHub({ answer = () => ({ v: 1 }), refuse = () => false, fail = () => null, etag = (auth, body) => etagFor(auth, body) } = {}) {
  const calls = []; let minted = 0;
  const f = async (url, { method = 'GET', headers = {}, body } = {}) => {
    const path = url.replace('https://api.github.com', ''); const auth = headers.Authorization;
    calls.push({ method, path, auth, body, prior: headers['If-None-Match'] });
    if (path.startsWith('/app/installations?')) return reply(200, [{ id: 7 }]);
    if (path === '/app/installations/7/access_tokens') return reply(201, { token: `app-${++minted}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    const isApp = auth.startsWith('Bearer app-'); const h = isApp ? rate(7100, 7000) : rate(5000, 10);
    if (isApp && refuse(method, path)) return reply(403, { message: 'Resource not accessible by integration' }, h);
    const [bad, message, extra] = fail(auth.slice(7), path) ?? []; if (bad) return reply(bad, { message }, { ...h, ...extra });
    const data = answer(path); const tag = etag(auth, JSON.stringify(data));
    return headers['If-None-Match'] === tag ? reply(304, null, h) : reply(200, data, { ...h, etag: tag });
  };
  return { f, calls, api: () => calls.filter((c) => !c.path.startsWith('/app/')) };
}
const who = (calls) => calls.map((c) => c.auth.slice('Bearer '.length));
async function withGitHub(opts, fn) {
  const real = globalThis.fetch; const fake = fakeGitHub(opts); globalThis.fetch = fake.f; const logs = [];
  try {
    const app = new AppToken({ appId: 42, keyFile, fetch: fake.f }); const gh = new GitHub({ log: (m) => logs.push(m), app });
    gh.token = 'me'; gh.loginSource = 'gh-keychain'; await fn({ gh, app, logs, ...fake });
  } finally { globalThis.fetch = real; }
}

describe('AppToken', () => {
  test('signs a JWT GitHub accepts: RS256, dated back, under ten minutes', () => {
    const now = 1_800_000_000_000; const [h, b, sig] = appJwt({ appId: 42, key: privateKey, now }).split('.');
    assert.ok(createVerify('RSA-SHA256').update(`${h}.${b}`).verify(publicKey, sig, 'base64url'));
    const claims = JSON.parse(Buffer.from(b, 'base64url')); assert.equal(claims.iss, '42'); assert.equal(claims.iat, now / 1000 - 60); assert.ok(claims.exp - claims.iat <= 600);
  });
  test('is off unless both settings are there', () => {
    assert.equal(AppToken.fromEnv({}), null); assert.equal(AppToken.fromEnv({ FLEET_GITHUB_APP_ID: '1' }), null);
    assert.ok(AppToken.fromEnv({ FLEET_GITHUB_APP_ID: '1', FLEET_GITHUB_APP_KEY_FILE: '/k' }));
  });
  test('ten callers share one token, and it is replaced before it ends', async () => {
    let now = Date.now(); const { f, calls } = fakeGitHub(); const t = new AppToken({ appId: 42, keyFile, fetch: f, now: () => now });
    assert.deepEqual([...new Set(await Promise.all(Array.from({ length: 10 }, () => t.token())))], ['app-1']);
    now += 50 * 60_000; assert.equal(await t.token(), 'app-1'); now += 6 * 60_000; assert.equal(await t.token(), 'app-2');
    assert.equal(calls.filter((c) => c.path.endsWith('access_tokens')).length, 2);
  });
  test('refuses a key others can read, and says what to do', async () => {
    const open = join(dir, 'open.pem'); writeFileSync(open, privateKey); chmodSync(open, 0o644);
    await assert.rejects(new AppToken({ appId: 1, keyFile: open, fetch: fakeGitHub().f }).token(), /chmod 600/);
  });
  test('asks which installation when there is not exactly one', async () => {
    const t = new AppToken({ appId: 1, keyFile, fetch: async () => reply(200, []) }); await assert.rejects(t.token(), /install it on the account first/);
  });
});

describe('GitHub with an App', () => {
  test('reads as the App, reads billing as the login, and keeps their allowances apart', () => withGitHub({}, async ({ gh, api }) => {
    await gh.get('repos/o/r/actions/runs'); assert.equal(gh.tokenSource, 'app'); await gh.get('users/o/settings/billing/usage?year=2026');
    assert.deepEqual(api().map((c) => c.auth), ['Bearer app-1', 'Bearer me']);
    assert.equal(gh.rate.limit, 7100, 'the login being nearly empty does not slow the App'); assert.equal(gh.rate.remaining, 7000);
    assert.equal(gh.windows.list.length, 2, 'same reset, two windows'); assert.equal(gh.cadenceMs({ share: 0.5, appShare: 0.8 }), 0);
  }));
  test('a renamed repository: the redirect is paid from the allowance that asked, and no more', () => withGitHub({ fail: (t, p) => (p.startsWith('/repos/o/old') ? [301, 'Moved', { location: p.replace('/repos/o/old', 'https://api.github.com/repositories/77') }] : null) }, async ({ gh, app, api }) => {
    await gh.get('repos/o/old/actions/runs'); app.drop(); assert.equal((await gh.get('repos/o/old/actions/runs')).status, 304);
    assert.deepEqual(api().map((c) => c.path), ['/repos/o/old/actions/runs', '/repositories/77/actions/runs', '/repositories/77/actions/runs']); assert.deepEqual(who(api()), ['app-1', 'app-1', 'app-2']);
    assert.equal(gh.windows.list.length, 1, 'nothing booked to the login'); assert.equal(gh.window.spent, 2);
  }));
  test('a new token does not make unchanged answers cost again', () => withGitHub({}, async ({ gh, app, api }) => {
    await gh.get('repos/o/r/actions/runs'); app.drop(); const again = await gh.get('repos/o/r/actions/runs');
    assert.deepEqual(api().map((c) => c.auth), ['Bearer app-1', 'Bearer app-2']); assert.equal(again.status, 304); assert.deepEqual(again.data, { v: 1 });
  }));
  test('that also holds across a restart', () => withGitHub({}, async ({ gh, app, f }) => {
    await gh.get('repos/o/r/actions/runs'); const next = new GitHub({ app }); next.importCache(JSON.parse(JSON.stringify(gh.exportCache()))); app.drop();
    globalThis.fetch = f; assert.equal((await next.get('repos/o/r/actions/runs')).status, 304);
  }));
  test('an answer that changed is still seen after a new token', () => { let v = 1; return withGitHub({ answer: () => ({ v }) }, async ({ gh, app }) => {
    await gh.get('repos/o/r/pulls/1'); app.drop(); v = 2; const r = await gh.get('repos/o/r/pulls/1'); assert.equal(r.status, 200); assert.equal(r.data.v, 2);
  }); });
  test('an ETag that does not follow the formula is sent back as it came', () => withGitHub({ etag: () => '"blob"' }, async ({ gh, app, api }) => {
    await gh.get('repos/o/r/contents/a'); app.drop(); assert.equal((await gh.get('repos/o/r/contents/a')).status, 304); assert.equal(api()[1].prior, '"blob"');
  }));
  test('no permission: the login does it, once told, and the POST happens once', () => withGitHub({ refuse: (m, p) => p.endsWith('/registration-token') }, async ({ gh, api, logs }) => {
    for (const r of ['r', 'r', 's']) await gh.post(`repos/o/${r}/actions/runners/registration-token`); await gh.post('repos/o/r/actions/runs/5/rerun');
    assert.deepEqual(who(api()), ['app-1', 'me', 'me', 'app-1', 'me', 'app-1'], 'one refusal speaks for one repository'); assert.equal(logs.filter((l) => /may not POST/.test(l)).length, 1);
  }));
  test('a broken key falls back to the login and says so', () => withGitHub({}, async ({ gh, app, api, logs }) => {
    app.keyFile = join(dir, 'gone.pem'); await gh.get('repos/o/r/actions/runs'); assert.equal(api()[0].auth, 'Bearer me'); assert.equal(gh.tokenSource, 'gh-keychain'); assert.match(logs[0], /using the login/);
  }));
  test('a token GitHub refuses is replaced once; when the new one is refused too, the login stands in', () => {
    let dead = (t) => t === 'app-1';
    return withGitHub({ fail: (t) => (dead(t) ? [401, 'Bad credentials'] : null) }, async ({ gh, api, calls, logs }) => {
      await gh.get('repos/o/r/actions/runs'); assert.deepEqual(who(api()), ['app-1', 'app-2']); assert.equal(gh.tokenSource, 'app');
      dead = (t) => t.startsWith('app-'); await Promise.all(Array.from({ length: 30 }, (_, i) => gh.get(`repos/o/r${i}/actions/runs`)));
      assert.equal(calls.filter((c) => c.path.endsWith('access_tokens')).length, 3, 'thirty refusals, one new token'); assert.equal(gh.tokenSource, 'gh-keychain');
      const n = api().length; await gh.get('repos/o/z'); assert.deepEqual(who(api().slice(n)), ['me']); assert.equal(logs.filter((l) => /refuses a new token/.test(l)).length, 1);
    });
  });
  test('a suspended App: the login answers, for every repository', () => withGitHub({ fail: (t) => (t === 'me' ? null : [403, 'This installation has been suspended']) }, async ({ gh, api, logs }) => {
    await gh.get('repos/o/r/actions/runs'); await gh.get('repos/o/s/actions/runs'); assert.deepEqual(who(api()), ['app-1', 'me', 'me']); assert.match(logs[0], /suspended/);
  }));
  test('a repository the App is not installed on is read as the login; a real 404 stays one', () => {
    const fail = (t, p) => (p.includes('/gone') || t !== 'me' && p.includes('/o/out/') ? [404, 'Not Found'] : null);
    return withGitHub({ fail }, async ({ gh, api, logs }) => {
      await gh.get('repos/o/out/actions/runs'); await gh.get('repos/O/Out/pulls'); assert.deepEqual(who(api()), ['app-1', 'me', 'me']); assert.equal(logs.length, 1);
      await gh.get('repos/o/in/actions/runs'); const n = api().length; await assert.rejects(gh.get('repos/o/in/gone'), { status: 404 }); assert.deepEqual(who(api().slice(n)), ['app-1'], 'the App has read this one before');
      await assert.rejects(gh.get('repos/o/new/gone'), { status: 404 }); await gh.get('repos/o/new/pulls'); assert.equal(who(api()).at(-1), 'app-1', 'neither could read it, so nothing was learned');
    });
  });
  test('a POST the App is refused for going too fast is not sent again', () => withGitHub({ fail: () => [403, 'You have exceeded a secondary rate limit', { 'retry-after': '60' }] }, async ({ gh, api }) => {
    await assert.rejects(gh.post('repos/o/r/actions/runs/5/rerun'), { status: 403 }); assert.equal(api().length, 1);
  }));
  test('a short wait never cuts a long one short', () => withGitHub({ fail: (t, p) => [403, 'secondary rate limit', { 'retry-after': p.endsWith('/long') ? '2400' : '60' }] }, async ({ gh, api }) => {
    await Promise.allSettled([gh.get('repos/o/r/long'), gh.get('repos/o/r/short')]); assert.equal(api().length, 2); assert.ok(gh.backoffUntil > Date.now() + 2_300_000);
  }));
  test('lists what the App is installed on, newest push first', () => withGitHub({ answer: () => ({ repositories: [{ name: 'a', pushed_at: '2026-01-01T00:00:00Z' }, { name: 'b', pushed_at: '2026-02-01T00:00:00Z' }] }) }, async ({ gh, api }) => {
    assert.deepEqual((await gh.ownedRepos()).map((r) => r.name), ['b', 'a']); assert.match(api()[0].path, /^\/installation\/repositories/);
  }));
  test('a watched organization is listed after the owner, and one that is down keeps its last list', () => {
    let down = false; const answer = (p) => (p.startsWith('/orgs/acme/') ? [{ name: 'p', full_name: 'acme/p' }, { name: 'a', full_name: 'o/a' }] : { repositories: [{ name: 'a', full_name: 'o/a' }] });
    return withGitHub({ answer, fail: (t, p) => (down && p.startsWith('/orgs/') ? [404, 'Not Found'] : null) }, async ({ gh, logs, api }) => {
      const names = async () => (await gh.ownedRepos()).map((r) => r.full_name);
      assert.deepEqual(await names(), ['o/a']); assert.ok(!api().some((c) => c.path.startsWith('/orgs/')), 'off until an organization is named');
      gh.watchOwners = ['acme']; assert.deepEqual(await names(), ['o/a', 'acme/p']);
      down = true; assert.deepEqual(await names(), ['o/a', 'acme/p']); assert.match(logs.at(-1), /could not list acme's/);
      assert.deepEqual(['acme/p', 'ACME/p', 'o/a', 'acme-two/p', null].map((r) => gh.watchOnly(r)), [true, true, false, false, false]);
    });
  });
  test('without an App nothing changes', () => withGitHub({}, async ({ api }) => { const gh = new GitHub({}); gh.token = 'me'; await gh.get('repos/o/r'); assert.equal(api()[0].auth, 'Bearer me'); assert.equal(gh.window.spent, 1); assert.ok(!('who' in gh.windows.list[0])); }));
});

describe('the setup page', () => {
  test('asks for no write but Actions', () => {
    assert.deepEqual(Object.entries(PERMISSIONS).filter(([, v]) => v !== 'read'), [['actions', 'write']]); assert.equal(manifest({ name: 'x', hookUrl: 'https://h', port: 1 }).public, false);
  });
  test('keeps the key to itself, only for the page it started, and never over an older key', async () => {
    const out = join(dir, 'app'); const logs = []; let finished = null; const gh = fakeGitHub({ answer: () => ({ total_count: 62 }) });
    const f = async (url, o) => (url.includes('/app-manifests/') ? reply(201, { id: 42, slug: 'ci', name: 'CI', pem: privateKey, webhook_secret: 'hush' }) : gh.f(url, o));
    const { server, state, files } = setupServer({ name: 'CI', hookUrl: 'https://h/x', port: 0, out, fetch: f, done: (a) => { finished = a; }, log: (m) => logs.push(m) });
    await new Promise((r) => server.listen(0, '127.0.0.1', r)); const at = (p, h) => fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: h });
    try {
      const odd = await new Promise((ok, no) => http.get({ port: server.address().port, host: '127.0.0.1', path: '//' }, (r) => { r.resume(); ok(r.statusCode); }).on('error', no)); assert.equal(odd, 400, 'and it is still up');
      const first = await (await at('/')).text(); assert.ok(first.includes(`state=${state}`)); assert.ok(!first.includes('<script'));
      assert.equal((await at('/created?code=c&state=wrong')).status, 400); assert.ok(!existsSync(files.key));
      const made = await (await at(`/created?code=c&state=${state}`)).text(); assert.ok(made.includes('/apps/ci/installations/new'));
      assert.equal(readFileSync(files.key, 'utf8'), privateKey); assert.equal(statSync(files.key).mode & 0o777, 0o600); assert.equal(statSync(files.secret).mode & 0o777, 0o600);
      assert.equal((await at(`/created?code=c&state=${state}`)).status, 500, 'a second key is refused');
      assert.match(await (await at('/installed')).text(), /62 repositories, 7100 calls/); assert.equal(finished.id, 42);
      for (const bad of ['PRIVATE KEY', 'hush', 'app-1']) assert.ok(!(logs.join('\n') + first + made).includes(bad), bad);
    } finally { server.close(); }
  });
});
