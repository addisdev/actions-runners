// The dashboard's routes that press, pair or change something, and what they show first.
//
// Every one that writes asks for the token itself (authorizeRequest), refuses a
// read-only daemon, and /api/pair and the alert routes check the Origin. fleetd.js
// puts them in its table of routes.
import { ActionError } from './actions.js';
import {
  createPairingCode, exchangeCode, listDevices, revokeDevice, PAIRING_CODE_TTL_MS,
} from './devices.js';
import { pairingUrl, sameOrigin, isLocalRequest, clientAddress } from './remote.js';
import { json } from './respond.js';
import { ALL_SCOPES, parseScopes } from './scopes.js';
import { SCHEMA as SETTINGS_SCHEMA, ENV_ONLY } from './settings.js';

export function controlRoutes(ctx) {
  const {
    CONFIG, log, warn, ha, db, settings, principalFor, authConfig, authorizeRequest,
    ACTIONS, alerts, runAction, refreshStandbySnapshot, fastTick,
  } = ctx;

  return {
  // The catalogue is readable without a token: knowing which buttons exist is
  // not the same as being able to press them, and the UI needs it to render.
  '/api/actions': ({ res }) => {
    return json(res, {
      readOnly: CONFIG.readOnly,
      actions: Object.entries(ACTIONS).map(([id, a]) => ({
        id, label: a.label, danger: a.danger, confirm: a.confirm ?? null,
      })),
      recent: db.prepare(
        'SELECT ts, action, args, command, exit_code, ok, output FROM action_log ORDER BY ts DESC LIMIT 25'
      ).all(),
    });
  },

  // Readable without a token, like /api/actions: seeing the current thresholds
  // is how you understand why a scale-up was refused, and that is diagnosis
  // rather than control. Writing needs the token.
  'GET /api/settings': ({ res }) => {
    const values = settings.all();
    const meta = settings.meta();
    return json(res, {
      readOnly: CONFIG.readOnly,
      envOnly: ENV_ONLY,
      settings: Object.entries(SETTINGS_SCHEMA).map(([key, spec]) => ({
        key,
        label: spec.label,
        type: spec.type,
        value: values[key],
        default: spec.default,
        min: spec.min ?? null,
        max: spec.max ?? null,
        // Which of the three layers this value came from. Without it, "why is
        // this 8 when the plist says 3" has no answer visible anywhere.
        source: meta[key]?.source ?? 'default',
        updatedAt: meta[key]?.updatedAt ?? null,
      })),
    });
  },

  'POST /api/settings': async ({ req, res }) => {
    if (CONFIG.readOnly) return json(res, { error: 'this daemon is running read-only' }, 403);
    const auth = authorizeRequest(req);
    if (!auth.ok) return json(res, { error: auth.error }, auth.status);

    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16384) return json(res, { error: 'body too large' }, 413);
    }
    let parsed;
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      return json(res, { error: 'malformed JSON' }, 400);
    }

    try {
      // reset removes the row so the environment or default applies again,
      // which is not the same as writing the default value back.
      const value = parsed.reset ? settings.reset(parsed.key) : settings.set(parsed.key, parsed.value);
      if (CONFIG.databaseUrl) {
        await ha.setMeta(
          `setting.${parsed.key}`,
          parsed.reset ? { __fleetReset: true } : value
        );
      }
      log(`setting ${parsed.key} = ${JSON.stringify(value)}${parsed.reset ? ' (reset)' : ''}`);
      // Grouping and capacity are read on the next tick; force one so the change
      // is visible immediately rather than up to 45 seconds later.
      if (ha.isLeader) fastTick().catch(() => {});
      else refreshStandbySnapshot().catch(() => {});
      return json(res, { ok: true, key: parsed.key, value });
    } catch (err) {
      return json(res, { error: err.message }, 400);
    }
  },

  'POST /api/action': async ({ req, res }) => {
    if (CONFIG.readOnly) return json(res, { error: 'this daemon is running read-only' }, 403);

    const auth = authorizeRequest(req);
    if (!auth.ok) return json(res, { error: auth.error }, auth.status);

    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16384) return json(res, { error: 'body too large' }, 413);
    }

    let parsed;
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      return json(res, { error: 'malformed JSON' }, 400);
    }

    const def = Object.prototype.hasOwnProperty.call(ACTIONS, parsed.action)
      ? ACTIONS[parsed.action]
      : null;
    if (!def) return json(res, { error: `unknown action: ${parsed.action}` }, 404);

    const args = parsed.args ?? {};
    try {
      return json(res, await runAction(parsed.action, args, principalFor(req).principal?.name ?? null));
    } catch (err) {
      const status = err instanceof ActionError ? err.status : 500;
      return json(res, { ok: false, error: err.message }, status);
    }
  },

  // ------------------------------------------------------------------ pairing
  // POST /api/pair/start — authenticated call from an already-authed session.
  // Returns a 6-digit code and a URL the remote device can scan as a QR code.
  'POST /api/pair/start': async ({ req, res }) => {
    if (CONFIG.readOnly) return json(res, { error: 'read-only mode' }, 403);
    const pairAuth = authorizeRequest(req);
    if (!pairAuth.ok) return json(res, { error: pairAuth.error }, pairAuth.status);
    // Optional { scopes }: a code for a chat tool's OAuth sign-in can grant
    // less than a browser pairing does. Only a session holding every scope
    // may hand out every scope.
    let scopes = null;
    let startBody = '';
    for await (const chunk of req) {
      startBody += chunk;
      if (startBody.length > 1024) return json(res, { error: 'body too large' }, 413);
    }
    if (startBody.trim()) {
      let parsed;
      try { parsed = JSON.parse(startBody); } catch { return json(res, { error: 'malformed JSON' }, 400); }
      if (parsed.scopes != null) {
        scopes = parseScopes(parsed.scopes);
        if (!scopes) return json(res, { error: 'scopes must be a comma-separated list of read, act, act:danger' }, 400);
      }
    }
    const pairer = principalFor(req).principal;
    if (pairer && !ALL_SCOPES.every((s) => pairer.scopes.includes(s))) {
      return json(res, { error: 'only the master token or a fully scoped device can start a pairing' }, 403);
    }
    const code = createPairingCode({ scopes });
    const target = pairingUrl(req, { port: CONFIG.port, bindHost: CONFIG.host });
    return json(res, {
      code,
      url: `${target.url}/#pair=${code}`,
      alternatives: target.alternatives.map((u) => `${u}/#pair=${code}`),
      warning: target.warning,
      expiresAt: Date.now() + PAIRING_CODE_TTL_MS,
    });
  },

  // POST /api/pair — the remote device submits its pairing code.
  // Rate-limited; no token, since getting one is the point. The Origin check
  // still applies so a page in another tab cannot spend guesses for someone.
  'POST /api/pair': async ({ req, res }) => {
    if (CONFIG.readOnly) return json(res, { error: 'read-only mode' }, 403);
    const pairOrigin = sameOrigin(req, authConfig());
    if (!pairOrigin.ok) return json(res, { error: pairOrigin.error }, pairOrigin.status);
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 1024) return json(res, { error: 'body too large' }, 413);
    }
    let parsed;
    try { parsed = JSON.parse(body || '{}'); } catch { return json(res, { error: 'malformed JSON' }, 400); }
    const ip = clientAddress(req);
    const result = exchangeCode(CONFIG.deviceTokensFile, parsed.code, parsed.name ?? 'device', ip);
    if (result.error) {
      if (result.rateLimited) warn(`pairing: rate limit hit (client ${ip})`);
      return json(res, { error: result.error }, result.rateLimited ? 429 : 403);
    }
    log(`device paired: ${result.name} (client ${ip})`);
    return json(res, { ok: true, token: result.token, name: result.name });
  },

  // GET /api/devices — list paired devices (auth required)
  'GET /api/devices': ({ req, res }) => {
    const devAuth = authorizeRequest(req);
    if (!devAuth.ok) return json(res, { error: devAuth.error }, devAuth.status);
    return json(res, { devices: listDevices(CONFIG.deviceTokensFile) });
  },

  // POST /api/devices/revoke — revoke a device token (auth required)
  'POST /api/devices/revoke': async ({ req, res }) => {
    if (CONFIG.readOnly) return json(res, { error: 'read-only mode' }, 403);
    const devAuth = authorizeRequest(req);
    if (!devAuth.ok) return json(res, { error: devAuth.error }, devAuth.status);
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 1024) return json(res, { error: 'body too large' }, 413);
    }
    let parsed;
    try { parsed = JSON.parse(body || '{}'); } catch { return json(res, { error: 'malformed JSON' }, 400); }
    const revoked = revokeDevice(CONFIG.deviceTokensFile, parsed.key);
    if (!revoked) return json(res, { error: 'device not found' }, 404);
    log(`device revoked: key=${parsed.key}`);
    return json(res, { ok: true });
  },

  '/api/alerts': ({ res }) => {
    const { snapshot } = ctx;
    if (!alerts) return json(res, { disabled: true, open: [], recent: [], channels: {} });
    if (CONFIG.databaseUrl && !ha.isLeader && snapshot.alertState) {
      return json(res, snapshot.alertState);
    }
    return json(res, alerts.snapshot());
  },

  // No token from the machine the daemon runs on. Dismissing changes what this
  // page and the notifier tell you; it starts nothing and stops nothing — so a
  // prompt to go and run `./fleetctl.sh token` buys
  // nothing that reading the same alert on the same page had not already given
  // away, and it costs the one thing this control needs, which is being one
  // click. From anywhere else the token still applies, because hiding alerts on
  // a dashboard other people are reading is a different act. Either way the
  // Origin check runs: without a token it is the only thing standing between
  // this route and a page in another tab.
  'POST /api/alerts/dismiss': async ({ req, res, url }) => {
    if (!alerts) return json(res, { error: 'alerting is disabled (FLEET_ALERTS=0)' }, 409);
    if (CONFIG.readOnly) return json(res, { error: 'this daemon is running read-only' }, 403);
    const origin = sameOrigin(req, { port: CONFIG.port, host: CONFIG.host });
    if (!origin.ok) return json(res, { error: origin.error }, origin.status);
    if (!isLocalRequest(req)) {
      const auth = authorizeRequest(req);
      if (!auth.ok) return json(res, { error: auth.error }, auth.status);
    }

    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16384) return json(res, { error: 'body too large' }, 413);
    }
    let parsed;
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      return json(res, { error: 'malformed JSON' }, 400);
    }

    const key = typeof parsed.key === 'string' ? parsed.key : '';
    if (!key) return json(res, { error: 'key is required' }, 400);

    if (url.pathname === '/api/alerts/restore') {
      if (CONFIG.databaseUrl) {
        await ha.setMeta(`dismissal.${key}`, { dismissed: false, at: Date.now() });
        if (!ha.isLeader) return json(res, { ok: true, key, queued: true });
      }
      if (!alerts.restore(key)) return json(res, { error: `${key} is not a dismissed open alert` }, 404);
      log(`restored ${key}`);
      return json(res, { ok: true, key });
    }

    if (CONFIG.databaseUrl) {
      const { snapshot } = ctx;
      const known = (snapshot.alertState?.open ?? []).some((a) => a.key === key);
      if (!ha.isLeader && !known) return json(res, { error: `${key} is not an open alert` }, 404);
      await ha.setMeta(`dismissal.${key}`, { dismissed: true, at: Date.now() });
      if (!ha.isLeader) return json(res, { ok: true, key, queued: true, dismissed_at: Date.now() });
    }
    const dismissed = alerts.dismiss(key);
    if (!dismissed) return json(res, { error: `${key} is not an open alert` }, 404);
    return json(res, { ok: true, ...dismissed });
  },
  };
}
