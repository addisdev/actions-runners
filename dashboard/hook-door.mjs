#!/usr/bin/env node
// The door GitHub knocks on (docs/github-app.md). A process of its own, so a busy dashboard never keeps GitHub waiting
// (it gives up after 10 seconds) and nothing of the dashboard is behind the public address.
//
// It takes one thing, a signed POST to the hook path, checks the signature before reading anything into it, answers, and
// hands the same signed bytes to the dashboard, which checks them again. Every minute it knocks on its own public
// address; only while that works does the dashboard rely on events. Nothing is written to disk.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { sign, signatureOk } from './lib/hook-feed.js';

// GitHub's events for runs and jobs are 10 to 40 KB. All that is being read at once is bounded too: a body is held before
// its signature can be checked, and anyone can send one.
const MAX_BODY = 1024 * 1024;
const MAX_READING = 16 * 1024 * 1024;
const MAX_WAITING = 2000;

export function readSecret(file) {
  if (statSync(file).mode & 0o077) throw new Error(`${file} can be read by others: chmod 600`);
  const s = readFileSync(file, 'utf8').trim();
  if (s.length < 16) throw new Error(`${file} holds no usable secret`);
  return s;
}

export function createDoor({ secret, publicUrl, dashboardUrl, fetch: f = fetch, log = console.log, events = ['workflow_job', 'workflow_run'], retryMs = 2000 }) {
  const id = randomBytes(8).toString('hex'); const path = new URL(publicUrl).pathname;
  const waiting = []; let sending = false; let dropped = 0; let missedBeats = 0; let reading = 0;
  const say = (res, code, text = '') => { res.writeHead(code, { 'content-type': 'text/plain', 'cache-control': 'no-store' }); res.end(text); };

  async function hand(item) {
    const res = await f(`${dashboardUrl}/api/github-event`, { method: 'POST', body: item.raw, signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', 'x-github-event': item.event, 'x-github-delivery': item.delivery, 'x-hub-signature-256': item.signature } });
    // A refusal will not turn into a yes: only trouble on the dashboard's side is worth another try.
    if (res.status >= 500) throw new Error(`dashboard answered ${res.status}`);
    if (!res.ok) log(`dashboard refused a ${item.event}: ${res.status}`);
  }
  async function drain() {
    if (sending) return; sending = true;
    while (waiting.length) {
      try { await hand(waiting[0]); waiting.shift(); } catch { await new Promise((r) => { setTimeout(r, retryMs); }); }
    }
    sending = false;
  }
  function take(item) {
    waiting.push(item);
    // Past this the oldest go, and the next beat has a new id, so the dashboard asks GitHub about everything.
    if (waiting.length > MAX_WAITING) { waiting.splice(1, 1); dropped++; }
    drain();
  }

  async function answer(req, res) {
    if (!URL.canParse(req.url, 'http://door')) return say(res, 400);
    const at = new URL(req.url, 'http://door').pathname;
    if (req.method === 'GET' && at === `${path}/health`) return say(res, 200, id);
    if (req.method !== 'POST' || at !== path) return say(res, 404);
    const signature = String(req.headers['x-hub-signature-256'] ?? ''); const event = String(req.headers['x-github-event'] ?? ''); const delivery = String(req.headers['x-github-delivery'] ?? '');
    // Turned away on the headers alone, so nothing of these is ever held.
    const stop = (code) => { say(res, code); req.resume(); };
    if (!/^sha256=[0-9a-f]{64}$/.test(signature) || !/^[\w-]{8,64}$/.test(delivery)) return stop(401);
    if (!events.includes(event)) return stop(202);
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) { say(res, 413); return req.destroy(); }
    const parts = []; let size = 0;
    try {
      for await (const c of req) {
        size += c.length; reading += c.length; parts.push(c);
        if (size > MAX_BODY || reading > MAX_READING) { say(res, size > MAX_BODY ? 413 : 503); return req.destroy(); }
      }
    } catch { return undefined; } finally { reading -= size; }
    const raw = Buffer.concat(parts);
    if (!signatureOk(secret, raw, signature)) return say(res, 401);
    say(res, 202);
    return take({ raw, event, delivery, signature });
  }
  const server = http.createServer({ requestTimeout: 15_000, headersTimeout: 10_000, connectionsCheckingInterval: 5_000 },
    (req, res) => answer(req, res).catch((err) => { log(`could not answer: ${err.message}`); res.destroy(); }));
  server.maxConnections = 200;

  /** Knock on the public address; tell the dashboard only if this very process answered. */
  async function knock() {
    const res = await f(`${publicUrl}/health`, { signal: AbortSignal.timeout(10_000), headers: { 'cache-control': 'no-cache' } });
    if (!res.ok || (await res.text()).trim() !== id) throw new Error(`the public address did not reach this door (${res.status})`);
    const raw = JSON.stringify({ id: `${id}.${dropped}.${missedBeats}`, at: Date.now() });
    await hand({ raw, event: 'door-beat', delivery: `beat-${randomBytes(8).toString('hex')}`, signature: sign(secret, raw) });
  }
  // After a knock that failed the id is a new one: GitHub may have found the door shut as well.
  const beat = () => knock().catch((err) => { missedBeats++; throw err; });
  return { server, beat, id, waiting };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { FLEET_HOOK_SECRET_FILE: file, FLEET_HOOK_URL: publicUrl, FLEET_HOOK_PORT: port = '7879', FLEET_PORT = '7878' } = process.env;
  if (!file || !/^https:\/\//.test(publicUrl ?? '')) { console.error('FLEET_HOOK_SECRET_FILE and FLEET_HOOK_URL (https) are needed'); process.exit(2); }
  const log = (m) => console.log(new Date().toISOString(), m);
  const door = createDoor({ secret: readSecret(file), publicUrl: publicUrl.replace(/\/$/, ''), dashboardUrl: `http://127.0.0.1:${FLEET_PORT}`, log });
  let ok = null;
  const beat = () => door.beat().then(() => { if (ok !== true) log('the public address works'); ok = true; }, (e) => { if (ok !== false) log(`events are off: ${e.message}`); ok = false; });
  door.server.listen(Number(port), '127.0.0.1', () => { log(`listening on 127.0.0.1:${port}`); beat(); setInterval(beat, 60_000); });
}
