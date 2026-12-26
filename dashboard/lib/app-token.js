// A GitHub App's own allowance, instead of a person's.
//
// Every token of one login shares one 5,000 calls an hour, so a coordinator that
// reads GitHub all day takes them from the people and agents on that login. A
// GitHub App installed on the account has its own: 5,000 an hour, plus 50 for
// each repository past 20, up to 12,500.
//
// The App's private key signs a short-lived JWT, the JWT buys an installation
// token, and that token lasts an hour. Only this module reads the key.
import { createSign } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

const API = 'https://api.github.com';
// A token is replaced this long before it ends, so a slow call never carries a dead one.
const RENEW_BEFORE_MS = 5 * 60_000;

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

/** The JWT that proves this is the App. Dated a minute back: GitHub refuses one from a clock running ahead. */
export function appJwt({ appId, key, now = Date.now() }) {
  const at = Math.floor(now / 1000);
  const body = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: at - 60, exp: at + 540, iss: String(appId) })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(key, 'base64url')}`;
}

export class AppToken {
  constructor({ appId, keyFile, installationId = null, fetch: f = fetch, now = Date.now }) {
    Object.assign(this, { appId, keyFile, installationId, fetch: f, now });
    this.current = null; // { token, expiresAt }
    this.asking = null;
  }

  /** From the environment, or null when no App is set up: then nothing here is used. */
  static fromEnv(env = process.env, opts = {}) {
    const appId = env.FLEET_GITHUB_APP_ID?.trim();
    const keyFile = env.FLEET_GITHUB_APP_KEY_FILE?.trim();
    if (!appId || !keyFile) return null;
    return new AppToken({ appId, keyFile, installationId: env.FLEET_GITHUB_APP_INSTALLATION_ID?.trim() || null, ...opts });
  }

  key() {
    // A key others on the Mac can read is a key to replace, not one to use quietly.
    const { mode } = statSync(this.keyFile);
    if (mode & 0o077) throw new Error(`${this.keyFile} can be read by others: chmod 600`);
    return readFileSync(this.keyFile, 'utf8');
  }

  async call(method, path, body) {
    const res = await this.fetch(`${API}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'fleet-dashboard',
        Authorization: `Bearer ${appJwt({ appId: this.appId, key: this.key(), now: this.now() })}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(`${method} ${path}: ${res.status} ${data?.message ?? ''}`.trim()), { status: res.status });
    return data;
  }

  async installation() {
    if (this.installationId) return this.installationId;
    const list = await this.call('GET', '/app/installations?per_page=100');
    if (list.length !== 1) {
      throw new Error(`the GitHub App has ${list.length} installations; ${list.length ? 'set FLEET_GITHUB_APP_INSTALLATION_ID' : 'install it on the account first'}`);
    }
    this.installationId = String(list[0].id);
    return this.installationId;
  }

  /** A new token. `repositories` and `permissions` make it narrower than the App itself, never wider. */
  async mint({ repositories, permissions } = {}) {
    const narrow = repositories || permissions ? { ...(repositories && { repositories }), ...(permissions && { permissions }) } : undefined;
    const got = await this.call('POST', `/app/installations/${await this.installation()}/access_tokens`, narrow);
    return { token: got.token, expiresAt: Date.parse(got.expires_at) };
  }

  /** This daemon's token. Callers that ask at the same moment share one new token. */
  async token() {
    if (this.current && this.current.expiresAt - this.now() > RENEW_BEFORE_MS) return this.current.token;
    this.asking ??= this.mint().then((t) => { this.current = t; return t.token; }).finally(() => { this.asking = null; });
    return this.asking;
  }

  /** GitHub refused this token: get a new one next time. A late refusal of an older one leaves the new one alone. */
  drop(token = this.current?.token) { if (this.current?.token === token) this.current = null; }
}
