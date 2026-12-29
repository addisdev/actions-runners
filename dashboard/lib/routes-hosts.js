// The other machines of the fleet: their heartbeats, what they did, and the list of them.
//
// Agents POST here with their own token (authorizeHost); a command for a host rides
// back on its heartbeat, so no host needs an inbound port. See dashboard/agent.js.
// fleetd.js puts these in its table of routes.
import { bearerToken } from './auth.js';
import { storeCoreSamples } from './core-samples.js';
import { getMeta } from './db.js';
import { hostDrainState } from './local.js';
import { mergeHostSnapshots, STALE_HEARTBEAT_MS } from './placement.js';
import { json } from './respond.js';
import { ingestShippedOutcomes } from './test-results.js';

// What hostVitals (lib/local.js) says of memory pressure; anything else is not stored.
const PRESSURE = new Set(['normal', 'warning', 'critical']);

export function hostRoutes(ctx) {
  const {
    MAX_HOST_RUNNERS, CONFIG, warn, ha, db, gh, authorizeHost, admission, stmt, num,
    hostState, LOCAL_HOST_ID, remoteHosts, syncHaHosts, claimLocalCommands,
    recordScaleUpMeta, dbReadWorker,
  } = ctx;

  return {
  // Host federation. Agents POST here; nothing polls them, so no host needs an
  // inbound port. See dashboard/agent.js.
  'POST /api/host/heartbeat': async ({ req, res }) => {
    if (!bearerToken(req)) return json(res, { error: 'missing bearer token' }, 401);
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      // Larger than the settings limit because a heartbeat carries every runner
      // on the host, but still bounded — a buggy agent must not be able to make
      // the coordinator hold an unbounded string.
      if (raw.length > 512 * 1024) return json(res, { error: 'body too large' }, 413);
    }
    let body;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      return json(res, { error: 'malformed JSON' }, 400);
    }

    const name = String(body?.name ?? '').trim();
    if (!name || name.length > 128) return json(res, { error: 'name is required' }, 400);
    const hostId = String(body?.id ?? name).trim();
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(hostId)) {
      return json(res, { error: 'id must contain only letters, numbers, dot, underscore, or dash' }, 400);
    }
    const auth = authorizeHost(req, hostId);
    if (!auth.ok) return json(res, { error: auth.error }, auth.status);
    // 256, not 64: an agent host reports every runner it has, and a former
    // coordinator (ultra, 80 runners when forge took over on 2026-11-24) is far
    // past 64. The body cap above still bounds the request.
    if (!Array.isArray(body.runners) || body.runners.length > MAX_HOST_RUNNERS) {
      return json(res, { error: `runners must be an array of at most ${MAX_HOST_RUNNERS}` }, 400);
    }

    const now = Date.now();
    const hostVitalsIn = body.host ?? {};
    try {
      stmt.upsertHost.run(
        hostId,
        String(hostVitalsIn.hostname ?? name),
        String(hostVitalsIn.platform ?? ''),
        String(body.fleetRoot ?? ''),
        now, now,
        String(body.version ?? 1),
        JSON.stringify(body.labels ?? []),
        JSON.stringify({
          id: hostId,
          name,
          runners: body.runners,
          host: hostVitalsIn,
          capacity: body.capacity ?? null,
          admission: body.admission ?? null,
          xcode: body.xcode ?? null,
          repos: body.repos ?? [],
          // Persisted with the rest so a coordinator restart does not put a
          // deliberately drained host back into rotation the moment it comes up,
          // before that host's next heartbeat has had a chance to say otherwise.
          drained: Boolean(body.drained),
          off: Boolean(body.off),
        })
      );
      stmt.insertHeartbeat.run(
        hostId, now,
        num(hostVitalsIn.load1), num(hostVitalsIn.memFreePct), num(hostVitalsIn.diskFreeGb),
        body.runners.length,
        body.runners.filter((r) => r?.ghBusy || r?.workingLocally).length,
        Number.isFinite(hostVitalsIn.swapUsedMb) ? Math.round(hostVitalsIn.swapUsedMb) : null,
        num(hostVitalsIn.swapinsPerSec),
        PRESSURE.has(hostVitalsIn.memPressure) ? hostVitalsIn.memPressure : null
      );
      hostState.set(hostId, {
        id: hostId,
        name,
        lastHeartbeat: now,
        labels: body.labels ?? [],
        runners: body.runners,
        repos: body.repos ?? [],
        host: body.host ?? {},
        capacity: body.capacity ?? null,
        admission: body.admission ?? null,
        xcode: body.xcode ?? null,
        runnerCount: body.runners.length,
        version: body.version ?? 1,
        drained: Boolean(body.drained),
        off: Boolean(body.off),
      });
      if (CONFIG.databaseUrl) await ha.upsertHost(hostId, body, now);
    } catch (err) {
      warn('host heartbeat:', err.message);
      return json(res, { error: 'could not record heartbeat' }, 500);
    }

    // Queued commands ride back on the response, which is what lets the
    // coordinator drive a host that has no inbound port.
    let commands = [];
    try {
      const claimed = CONFIG.databaseUrl
        ? await ha.claimCommands(hostId, now)
        : claimLocalCommands(hostId, now);
      for (const c of claimed) {
        const args = typeof c.args === 'string' ? JSON.parse(c.args ?? '{}') : (c.args ?? {});
        try {
          if (c.action === 'runner.register') {
            args.token = await gh.registrationToken(args.repo);
          } else if (c.action === 'runner.deregister') {
            args.token = await gh.removalToken(args.repo);
          }
        } catch (err) {
          // Release a claim that never reached the host. A later heartbeat can
          // retry after a transient GitHub or rate-limit failure without
          // storing the short-lived token or consuming a delivery attempt.
          if (CONFIG.databaseUrl) await ha.releaseCommandClaim(c.id);
          else stmt.releaseCommandClaim.run(c.id);
          warn(`host command token ${c.id}:`, err.message);
          continue;
        }
        commands.push({
          id: c.id,
          key: c.idempotency_key ?? null,
          action: c.action,
          args,
        });
      }
    } catch (err) {
      warn('host commands:', err.message);
    }

    // Admission decisions made on that host. Its hooks write NDJSON locally,
    // exactly as here, and the agent ships the lines that are new since its
    // last accepted heartbeat. Acknowledged by count so the agent advances its
    // read offset only when they landed: an older coordinator that ignores the
    // field sends no count, and the lines are offered again next time.
    let admissionAccepted;
    if (Array.isArray(body.admissionLines)) {
      try {
        admission.ingestLines(body.admissionLines.slice(0, 2000), hostId);
        admissionAccepted = Math.min(body.admissionLines.length, 2000);
      } catch (err) {
        warn(`admission lines from ${hostId}:`, err.message);
      }
    }

    // Playwright outcomes that host's job hooks spooled (hooks/job-completed.sh),
    // acknowledged by count the same way. Without this, a test run on any host
    // but the coordinator never reached test_outcomes.
    let testOutcomesAccepted;
    if (Array.isArray(body.testOutcomeLines)) {
      try {
        testOutcomesAccepted = ingestShippedOutcomes(db, body.testOutcomeLines).accepted;
      } catch (err) {
        warn(`test outcomes from ${hostId}:`, err.message);
      }
    }

    // Cores in use on that host, where its FLEET_CORE_SAMPLES is on.
    let coreSamplesAccepted;
    if (Array.isArray(body.coreSamples)) {
      try {
        coreSamplesAccepted = storeCoreSamples(db, hostId, body.coreSamples);
      } catch (err) {
        warn(`core samples from ${hostId}:`, err.message);
      }
    }

    return json(res, {
      ok: true,
      commands,
      ...(admissionAccepted != null ? { admissionAccepted } : {}),
      ...(testOutcomesAccepted != null ? { testOutcomesAccepted } : {}),
      ...(coreSamplesAccepted != null ? { coreSamplesAccepted } : {}),
    });
  },

  'POST /api/host/results': async ({ req, res }) => {
    if (!bearerToken(req)) return json(res, { error: 'missing bearer token' }, 401);
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 512 * 1024) return json(res, { error: 'body too large' }, 413);
    }
    let body;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      return json(res, { error: 'malformed JSON' }, 400);
    }

    const host = String(body?.host ?? '').trim();
    if (!host) return json(res, { error: 'host is required' }, 400);
    const auth = authorizeHost(req, host);
    if (!auth.ok) return json(res, { error: auth.error }, auth.status);
    const results = Array.isArray(body?.results) ? body.results : [];
    const now = Date.now();
    let recorded = 0;
    for (const r of results.slice(0, 64)) {
      const commandId = Number(r?.id);
      if (!Number.isSafeInteger(commandId) || commandId <= 0) continue;
      try {
        const command = CONFIG.databaseUrl
          ? await ha.commandById(commandId)
          : stmt.commandById.get(commandId);
        if (!command || command.host_id !== host) {
          warn(`host result ${commandId}: command does not belong to ${host}`);
          continue;
        }
        if (command.status !== 'sent') {
          warn(`host result ${commandId}: refusing completion from status ${command.status}`);
          continue;
        }
        const resultText = String(r.error ?? r.output ?? '').slice(0, 4000);
        const completed = CONFIG.databaseUrl
          ? await ha.completeCommand(commandId, Boolean(r.ok), resultText, now)
          : stmt.completeCommand.run(now, r.ok ? 'done' : 'failed', resultText, commandId).changes === 1;
        if (!completed) continue;
        recorded++;
        if (r.ok && command.action === 'runner.register') {
          const args = typeof command.args === 'string'
            ? JSON.parse(command.args ?? '{}')
            : (command.args ?? {});
          let lastUpByRepo = {};
          try {
            lastUpByRepo = JSON.parse(getMeta(db, 'autoscale_last_up', '{}')) ?? {};
          } catch { /* start a clean cooldown map */ }
          const nextCooldowns = recordScaleUpMeta(lastUpByRepo, {
            repo: args.repo,
            role: args.cooldown?.role ?? null,
            mode: args.cooldown?.mode ?? 'sustained',
          }, now);
          if (CONFIG.databaseUrl) await ha.setMeta('autoscale_last_up', nextCooldowns);
          ctx.lastAutoscale = {
            at: now,
            action: command.action,
            acted: true,
            host,
            reason: `remote registration completed for ${args.repo}`,
            mode: args.cooldown?.mode ?? 'sustained',
          };
        }
      } catch (err) {
        warn('host result:', err.message);
      }
    }
    return json(res, { ok: true, recorded });
  },

  // Every host's vitals by day (lib/host-history.js): `cockpit hosts --history N`.
  // On the read thread: 90 days of heartbeats is 260,000 rows a host.
  '/api/hosts/history': async ({ res, url }) => {
    try {
      return json(res, await dbReadWorker.run('hostHistory', { days: Number(url.searchParams.get('days') ?? 7) }));
    } catch (err) {
      warn('hosts history api:', err.message);
      return json(res, { error: err.message }, 500);
    }
  },

  '/api/hosts': async ({ res }) => {
    await syncHaHosts().catch((err) => warn('shared hosts route:', err.message));
    const { snapshot } = ctx;
    // The local host is included as a first-class member rather than as a special
    // case. A federated view where "this machine" is rendered differently is a
    // view that has to be read twice.
    const local = {
      id: LOCAL_HOST_ID,
      name: `${CONFIG.hostName} (this machine)`,
      local: true,
      lastHeartbeat: snapshot.ts ?? Date.now(),
      labels: CONFIG.hostLabels,
      runners: snapshot.runners ?? [],
      repos: [...new Set((snapshot.runners ?? []).map((r) => r.repo))],
      host: snapshot.host ?? {},
      capacity: snapshot.capacity ?? null,
      runnerCount: (snapshot.runners ?? []).length,
      // Read here rather than cached on the snapshot: a host-level drain is a
      // file somebody just created by hand, and the point of it is to take effect
      // now rather than on the next tick.
      drained: Boolean(hostDrainState(CONFIG.root)),
      off: hostDrainState(CONFIG.root) === 'off',
    };
    const merged = mergeHostSnapshots({ hosts: [local, ...remoteHosts()] });
    for (const h of merged.hosts) h.impact = snapshot.hostImpact?.[h.id] ?? null;

    // Recent placement decisions for the Hosts tab. Operators need to see why
    // a host was chosen or refused, and which commands are in-flight.
    let recentPlacements = [];
    let pendingCommands = [];
    try {
      recentPlacements = CONFIG.databaseUrl
        ? await ha.recentPlacements(50)
        : stmt.recentPlacements.all();
      pendingCommands = CONFIG.databaseUrl
        ? await ha.recentCommands(20)
        : db.prepare(
            "SELECT host_id, action, status, ts, started_at, attempts FROM host_commands "
            + "WHERE status IN ('pending','sent') ORDER BY ts DESC LIMIT 20"
          ).all();
    } catch { /* table may not exist on a very old db; degrade gracefully */ }

    return json(res, {
      ...merged,
      // Federation is off unless an agent has actually reported. Said explicitly
      // so a single-host fleet does not present an empty Hosts tab as a problem.
      federated: hostState.size > 0,
      staleHeartbeatMs: STALE_HEARTBEAT_MS,
      recentPlacements,
      pendingCommands,
    });
  },
  };
}
