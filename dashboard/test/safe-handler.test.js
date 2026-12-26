import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { safeHandler } from '../lib/safe-handler.js';

const warned = []; let server, port; let read;
before(async () => {
  server = http.createServer(safeHandler(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/broken') throw new Error('a mistake');
    if (url.pathname === '/late') { res.writeHead(200); res.write('half'); throw new Error('too late to say so'); }
    let body = ''; try { for await (const c of req) body += c; } finally { read?.(); }
    res.end(body);
  }, { warn: (m) => warned.push(m) }));
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); }); port = server.address().port;
});
after(() => { server.closeAllConnections(); server.close(); });
const raw = (path) => new Promise((ok, no) => { http.get({ host: '127.0.0.1', port, path }, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => ok({ status: r.statusCode, body: b })); r.on('error', no); }).on('error', no); });

test('a caller that hangs up half way through a body is not a problem', async () => {
  const done = new Promise((r) => { read = r; });
  const s = net.connect(port, '127.0.0.1', () => { s.write('POST /x HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\nhalf'); setTimeout(() => s.destroy(), 30); });
  await done; assert.equal((await fetch(`http://127.0.0.1:${port}/x`, { method: 'POST', body: 'whole' }).then((r) => r.text())), 'whole'); assert.deepEqual(warned, []);
});
test('an address that is none is a 400, and is not logged', async () => { assert.equal((await raw('//')).status, 400); assert.deepEqual(warned, []); });
test('a mistake is a 500 that says nothing of itself to the caller, and all of it to the log', async () => {
  const r = await raw('/broken'); assert.equal(r.status, 500); assert.ok(!r.body.includes('a mistake')); assert.match(warned[0], /GET \/broken: Error: a mistake/);
});
test('when the answer has begun, it is cut off', async () => { await assert.rejects(raw('/late')); assert.equal((await fetch(`http://127.0.0.1:${port}/x`, { method: 'POST', body: 'ok' })).status, 200); });
