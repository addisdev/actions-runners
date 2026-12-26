#!/usr/bin/env node
// Set up the GitHub App the dashboard can use instead of a person's login (docs/github-app.md).
//
//   node dashboard/scripts/github-app-setup.mjs --name "<App name>" --hook-url https://hooks.example.com/github
//
// Run it on the coordinator. It serves one page on 127.0.0.1 with GitHub's form filled in; a person presses "Create
// GitHub App" on GitHub and then "Install". GitHub hands the new key to this script, which writes it to a folder only
// this user can read. The key is never printed, and no other Mac sees it: to press the buttons from another Mac, open
// the page through `ssh -L 8899:127.0.0.1:8899 <coordinator>`.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AppToken } from '../lib/app-token.js';

export const PERMISSIONS = {
  metadata: 'read', contents: 'read', checks: 'read', statuses: 'read', pull_requests: 'read', administration: 'read', actions: 'write',
};
export const EVENTS = ['workflow_job', 'workflow_run', 'check_suite', 'pull_request', 'push', 'repository'];

export function manifest({ name, hookUrl, port, homepage = 'https://github.com/settings/apps' }) {
  return {
    name, url: homepage, public: false,
    hook_attributes: { url: hookUrl, active: true },
    redirect_url: `http://127.0.0.1:${port}/created`,
    setup_url: `http://127.0.0.1:${port}/installed`,
    default_permissions: PERMISSIONS, default_events: EVENTS,
  };
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (title, body) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${esc(title)}</title><style>body{background:#111;color:#eee;font:17px/1.5 -apple-system,sans-serif;max-width:34rem;margin:12vh auto;padding:0 1.5rem}
button,a.go{display:inline-block;background:#2f6f4f;color:#fff;border:0;border-radius:10px;padding:.8rem 1.4rem;font:inherit;text-decoration:none;cursor:pointer}
li{margin:.3rem 0}small{color:#aaa}</style><h1>${esc(title)}</h1>${body}</html>`;

export function setupServer({ name, hookUrl, port, out, fetch: f = fetch, done = () => {}, log = console.log }) {
  const state = randomBytes(16).toString('hex');
  let app = null;
  const files = { key: join(out, 'key.pem'), secret: join(out, 'webhook-secret'), app: join(out, 'app.json') };
  const send = (res, code, html) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }); res.end(html); };

  const server = http.createServer(async (req, res) => {
    // Only the page itself, by its own name: another site open in the same browser gets nothing here.
    if (req.method !== 'GET' || !/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host ?? '')) return send(res, 403, page('Not here', ''));
    if (!URL.canParse(req.url, `http://127.0.0.1:${port}`)) return send(res, 400, page('Not an address', ''));
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    try {
      if (url.pathname === '/') {
        return send(res, 200, page('Give the CI dashboard its own GitHub allowance', `
<p>GitHub opens with everything filled in. Press <b>Create GitHub App</b> there, then <b>Install</b> and choose <b>All repositories</b>.</p>
<ul><li>It can read code, checks, pull requests and runner lists.</li><li>It can re-run and cancel Actions runs.</li><li>It cannot push code, merge, or change settings.</li></ul>
<form method="post" action="https://github.com/settings/apps/new?state=${state}"><input type="hidden" name="manifest" value="${esc(JSON.stringify(manifest({ name, hookUrl, port })))}">
<button>Open GitHub</button></form><p><small>To undo it: github.com/settings/apps, choose the App, Advanced, Delete.</small></p>`));
      }
      if (url.pathname === '/created') {
        if (url.searchParams.get('state') !== state) return send(res, 400, page('That did not start here', '<p>Open the first page again and press the button there.</p>'));
        const r = await f(`https://api.github.com/app-manifests/${encodeURIComponent(url.searchParams.get('code') ?? '')}/conversions`, {
          method: 'POST', headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'fleet-dashboard' }, signal: AbortSignal.timeout(20_000),
        });
        const got = await r.json();
        if (!r.ok || !got.pem) throw new Error(`GitHub did not hand over the App (${r.status})`);
        mkdirSync(out, { recursive: true, mode: 0o700 }); chmodSync(out, 0o700);
        // flag wx: a key that is already here is never written over.
        writeFileSync(files.key, got.pem, { mode: 0o600, flag: 'wx' });
        writeFileSync(files.secret, got.webhook_secret ?? '', { mode: 0o600, flag: 'wx' });
        app = { id: got.id, slug: got.slug, name: got.name, owner: got.owner?.login ?? null };
        writeFileSync(files.app, `${JSON.stringify(app, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
        log(`created ${app.name} (App id ${app.id}); key written, not shown`);
        return send(res, 200, page('One press left', `<p>The App exists. Now install it: choose <b>All repositories</b>, so new ones are included.</p>
<p><a class="go" href="https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new">Install it</a></p>`));
      }
      if (url.pathname === '/installed') {
        if (!app) return send(res, 400, page('Nothing to finish', ''));
        const t = new AppToken({ appId: app.id, keyFile: files.key, fetch: f });
        const { token } = await t.mint();
        const r = await f('https://api.github.com/installation/repositories?per_page=1', { headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'User-Agent': 'fleet-dashboard' } });
        const n = (await r.json()).total_count; const limit = r.headers.get('x-ratelimit-limit');
        log(`installed on ${n} repositories; allowance ${limit} calls an hour\nFLEET_GITHUB_APP_ID=${app.id}\nFLEET_GITHUB_APP_KEY_FILE=${files.key}`);
        send(res, 200, page('Done', `<p>It works: ${esc(n)} repositories, ${esc(limit)} calls an hour of its own. You can close this page.</p>`));
        return done(app);
      }
      return send(res, 404, page('Nothing here', ''));
    } catch (err) {
      log(`failed: ${err.message}`);
      return send(res, 500, page('That did not work', `<p>${esc(err.message)}</p>`));
    }
  });
  return { server, state, files };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const opt = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
  const name = opt('name'); const hookUrl = opt('hook-url'); const port = Number(opt('port', 8899));
  const out = opt('out', join(homedir(), '.config/fleet/github-app'));
  if (!name || !/^https:\/\//.test(hookUrl ?? '')) { console.error('usage: github-app-setup.mjs --name "<App name>" --hook-url https://… [--port 8899] [--out DIR]'); process.exit(2); }
  if (existsSync(join(out, 'key.pem'))) { console.error(`${out} already holds a key; not touching it`); process.exit(1); }
  const { server } = setupServer({ name, hookUrl, port, out, done: () => setTimeout(() => process.exit(0), 1000) });
  server.listen(port, '127.0.0.1', () => console.log(`open http://127.0.0.1:${port}/`));
}
