// How the dashboard daemon answers: JSON, and the front-end's files.
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };

const VENDORED = /^\/vendor\/(fonts|three-[\d.]+)\//;

// Security headers added to every response (both API and static).
// The dashboard is intentionally loopback-only by default; these headers defend
// the case where an operator forwards the port or binds to a LAN interface.
export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  // Read routes stay unauthenticated on loopback (by design), so no
  // strict-transport-security — the dashboard is http only.
  // Content-Security-Policy is kept permissive: the UI uses inline scripts and
  // styles from the same origin, and tightening it would require a nonce build
  // step we do not have. Operators who forward to LAN should add a reverse
  // proxy that sets a stricter CSP.
};

export function json(res, body, status = 200, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(text);
}

const PAGES = { __proto__: null, '/': '/index.html', '/lanes': '/lanes.html', '/track': '/track.html' };

export async function serveStatic(res, urlPath) {
  const page = PAGES[urlPath] ?? urlPath;
  const rel = normalize(page).replace(/^(\.\.[/\\])+/, '');
  const file = join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC) || !existsSync(file)) {
    res.writeHead(404, { ...SECURITY_HEADERS, 'content-type': 'text/plain' });
    return res.end('not found');
  }
  const body = await readFile(file);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    ...(rel === '/sw.js' ? { 'service-worker-allowed': '/' } : {}),
    'content-type': MIME[extname(file)] ?? 'application/octet-stream',
    // A vendored library or font carries its version in its path or never changes,
    // and three.js is 700 KB: worth keeping. Everything of ours is asked for again.
    'cache-control': VENDORED.test(rel) ? 'private, max-age=31536000, immutable' : 'no-cache',
  });
  res.end(body);
}
