// The dashboard's read-only routes: history, analytics, speed, lint, forecasts.
//
// Each answers from the database or from the last snapshot, without a token, and
// changes nothing. fleetd.js puts them in its table of routes.
import os from 'node:os';
import { analytics, repoDetail } from './analytics.js';
import { adviseAll } from './concurrency-advisor.js';
import { buildFleetRunners } from './fleet.js';
import { buildBaseline, forecastDemand, extractSchedules, evaluateGate } from './forecast.js';
import { lintAll, isLintableRepo } from './lint.js';
import { loadByBusy } from './load-table.js';
import { classifyQueuedRuns } from './queue-cause.js';
import { json } from './respond.js';
import { compareScenarios } from './simulator.js';
import { speedMeasures } from './speed.js';
import { markGitHubDisagreement } from './state.js';
import { timeline } from './timeline.js';

export function reportRoutes(ctx) {
  const {
    CONFIG, warn, db, settings, lanePins, nightly, admission, jobClass, jobTimeouts,
    lintRepoFacts, stmt, hostState,
  } = ctx;

  return {
  '/api/timeline': ({ res, url }) => {
    const { snapshot } = ctx;
    const days = Math.min(Math.max(Number(url.searchParams.get('days') ?? 7) || 7, 1), 30);
    return json(res, timeline(db, { days, cores: snapshot.host?.cores ?? null }));
  },

  '/api/history': ({ res, url }) => {
    const repo = url.searchParams.get('repo');
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 100), 500);
    const rows = repo
      ? db.prepare(`SELECT * FROM runs WHERE repo = ? ORDER BY run_started_at DESC LIMIT ?`).all(repo, limit)
      : db.prepare(`SELECT * FROM runs ORDER BY run_started_at DESC LIMIT ?`).all(limit);
    return json(res, rows);
  },

  '/api/queue-history': ({ res, url }) => {
    const hours = Math.min(Math.max(Number(url.searchParams.get('hours') ?? 24), 1), 24 * 90);
    const repo = url.searchParams.get('repo');
    const runIdRaw = url.searchParams.get('runId');
    const runId = runIdRaw == null ? null : Number(runIdRaw);
    if (runIdRaw != null && !Number.isInteger(runId)) {
      return json(res, { error: 'runId must be an integer' }, 400);
    }
    const clauses = ['ts >= ?'];
    const args = [Date.now() - hours * 60 * 60 * 1000];
    if (repo) {
      clauses.push('repo = ?');
      args.push(repo);
    }
    if (runId != null) {
      clauses.push('run_id = ?');
      args.push(runId);
    }
    args.push(500);
    try {
      const rows = db.prepare(`
        SELECT id, ts, run_id, repo, cause, confidence, evidence, recommended, resolved_at
        FROM queue_events
        WHERE ${clauses.join(' AND ')}
        ORDER BY ts DESC
        LIMIT ?`).all(...args);
      return json(res, { hours, repo: repo ?? null, runId, rows });
    } catch (err) {
      return json(res, { error: err.message }, 500);
    }
  },

  '/api/analytics': ({ res, url }) => {
    const { snapshot } = ctx;
    const days = Math.min(Math.max(Number(url.searchParams.get('days') ?? 30), 1), 365);
    // How many runners serve each repo, so the second-runner verdict can say
    // "you already have two and they cannot help" rather than only "one would".
    const runnersByRepo = new Map();
    for (const r of snapshot.runners) {
      if (!r.registered) continue;
      runnersByRepo.set(r.repo, (runnersByRepo.get(r.repo) ?? 0) + 1);
    }
    try {
      return json(res, analytics(db, { days, runnersByRepo }));
    } catch (err) {
      warn('analytics:', err.message);
      return json(res, { error: err.message }, 500);
    }
  },

  '/api/billing': ({ res }) => {
    try {
      const latest = db.prepare(
        'SELECT ts, minutes_used, minutes_limit, storage_gb, storage_limit_gb, raw FROM billing_snapshots ORDER BY ts DESC LIMIT 1'
      ).get();
      if (!latest) return json(res, { available: false, reason: 'no data yet' });
      let rawParsed = null;
      try { rawParsed = JSON.parse(latest.raw ?? 'null'); } catch { /* ignore */ }
      if (rawParsed?.unavailable) {
        return json(res, { available: false, reason: rawParsed.reason });
      }
      return json(res, {
        available: true,
        ts: latest.ts,
        minutesUsed: latest.minutes_used,
        minutesLimit: latest.minutes_limit,
        storageGb: latest.storage_gb,
        storageLimitGb: latest.storage_limit_gb,
        // Usage fractions for UI meters, null when the limit is unknown.
        minutesFrac: latest.minutes_used != null && latest.minutes_limit
          ? latest.minutes_used / latest.minutes_limit : null,
      });
    } catch (err) {
      warn('billing api:', err.message);
      return json(res, { error: err.message }, 500);
    }
  },

  '/api/autoscale': ({ res }) => {
    const { snapshot } = ctx;
    try {
      const decisions = db.prepare(
        'SELECT ts, repo, action, reason FROM autoscale_decisions ORDER BY ts DESC LIMIT 50'
      ).all();
      return json(res, { decisions, capacity: snapshot.capacity, sizing: snapshot.sizing });
    } catch (err) {
      warn('autoscale api:', err.message);
      return json(res, { error: err.message }, 500);
    }
  },

  '/api/admission': ({ res, url }) => {
    try {
      const limit = Math.min(Number(url.searchParams.get('limit') ?? 60) || 60, 500);
      return json(res, {
        ...admission.summary(),
        recent: admission.recent(limit),
      });
    } catch (err) {
      warn('admission api:', err.message);
      return json(res, { error: err.message }, 500);
    }
  },

  // The lane hooks/job-started.sh should put a job in: { class, p50Ms, p90Ms,
  // n, timeoutS }; timeoutS (the job's timeout-minutes in seconds, or null)
  // and p90Ms set how long the hook may hold it.
  // Read-only, from this database's own history; cheap and cached.
  '/api/job-class': ({ res, url }) => {
    try {
      const cls = jobClass.lookup({
        repo: url.searchParams.get('repo'),
        job: url.searchParams.get('job'),
        shortS: url.searchParams.get('short_s'),
      });
      let timeoutS = null;
      try {
        timeoutS = jobTimeouts.lookup(cls.repo, cls.job, url.searchParams.get('workflow'));
      } catch (err) { warn('job-class timeout:', err.message); }
      return json(res, { ...cls, timeoutS });
    } catch (err) {
      if (!err.status) warn('job-class api:', err.message);
      return json(res, { error: err.message }, err.status ?? 500);
    }
  },

  // Host load1 p50/p90 by busy runners, for tuning the heavy-lane limit
  // (`cockpit load`).
  '/api/load-by-busy': ({ res, url }) => {
    try {
      return json(res, {
        ...loadByBusy(db, { days: url.searchParams.get('days') ?? 7, hostId: CONFIG.replicaId }),
        cores: os.cpus().length,
        lanes: admission.summary().lanes,
      });
    } catch (err) {
      warn('load-by-busy api:', err.message);
      return json(res, { error: err.message }, 500);
    }
  },

  // Tonight's nightly dispatches and their runs (lib/nightly.js).
  '/api/nightly': ({ res }) => {
    try {
      return json(res, nightly());
    } catch (err) {
      warn('nightly api:', err.message);
      return json(res, { error: err.message }, 500);
    }
  },

  // The CI speed plan's measures over a window (lib/speed.js): `cockpit speed`.
  '/api/speed': ({ res, url }) => {
    try {
      const until = url.searchParams.get('until');
      const pins = url.searchParams.get('refresh') === '1' ? lanePins.refresh() : lanePins.current();
      return json(res, {
        ...speedMeasures(db, {
          days: url.searchParams.get('days') ?? 14,
          until: until ? (Date.parse(until) || Number(until) || Date.now()) : Date.now(),
        }),
        lanePins: pins,
      });
    } catch (err) {
      warn('speed api:', err.message);
      return json(res, { error: err.message }, 500);
    }
  },

  '/api/repo': ({ res, url }) => {
    const name = url.searchParams.get('name');
    if (!name) return json(res, { error: 'name required' }, 400);
    try {
      return json(res, repoDetail(db, name, { days: 30 }));
    } catch (err) {
      warn('repoDetail:', err.message);
      return json(res, { error: err.message }, 500);
    }
  },

  '/api/lint': ({ res }) => {
    const { snapshot } = ctx;
    // Label sets come from every runner GitHub knows about for the repo, not
    // just the ones on this host: a repo whose `release` jobs are served by a
    // runner on another machine would otherwise have a perfectly good workflow
    // reported as unmatched.
    const runnersByRepo = new Map();
    const addRunner = (repo, labels) => {
      if (!runnersByRepo.has(repo)) runnersByRepo.set(repo, []);
      runnersByRepo.get(repo).push({ labels: (labels ?? []).map((l) => String(l).toLowerCase()) });
    };
    for (const r of snapshot.runners) if (r.registered) addRunner(r.repo, r.labels);
    for (const e of snapshot.elsewhere) addRunner(e.repo, e.labels);

    const repoFacts = lintRepoFacts();
    // Archived and no-longer-owned repos are not linted, so they are not
    // counted as checked either.
    const files = stmt.workflowFiles.all().filter((f) => isLintableRepo(repoFacts, f.repo));
    try {
      const findings = lintAll({ files, runnersByRepo, repos: repoFacts });
      return json(res, {
        // `files` counts distinct workflow files; `checks` counts file×ref pairs
        // actually linted. Reporting only the latter as "files" would claim 54
        // workflows exist when there are 27 on two branches each.
        files: new Set(files.map((f) => `${f.repo}\n${f.path}`)).size,
        checks: files.length,
        refs: [...new Set(files.map((f) => f.ref))].filter((r) => r && r !== '__default__').sort(),
        repos: new Set(files.map((f) => f.repo)).size,
        findings,
      });
    } catch (err) {
      warn('lint:', err.message);
      return json(res, { error: err.message }, 500);
    }
  },

  '/api/concurrency': ({ res }) => {
    const { snapshot } = ctx;
    const runnersByRepo = new Map();
    for (const r of snapshot.runners) {
      if (r.registered) {
        if (!runnersByRepo.has(r.repo)) runnersByRepo.set(r.repo, []);
        runnersByRepo.get(r.repo).push(r);
      }
    }
    const files = stmt.workflowFiles.all();
    const limits = settings.limits();
    try {
      const findings = adviseAll({
        files,
        runnersByRepo,
        hostCap: limits.maxTotalRunners ?? 16,
        perRepoCap: limits.maxInstancesPerRepo,
      });
      return json(res, { findings });
    } catch (err) {
      warn('concurrency-advisor:', err.message);
      return json(res, { error: err.message }, 500);
    }
  },

  '/api/queue-causes': ({ res }) => {
    const { snapshot } = ctx;
    // Classify why each queued run is not being picked up.
    const fleetRunners = buildFleetRunners(
      snapshot.runners ?? [], snapshot.elsewhere ?? [], hostState
    );
    markGitHubDisagreement(fleetRunners, snapshot.active ?? []);
    const lintFindings = (() => {
      try {
        const runnersByRepo = new Map();
        for (const r of fleetRunners) if (r.registered) {
          if (!runnersByRepo.has(r.repo)) runnersByRepo.set(r.repo, []);
          runnersByRepo.get(r.repo).push({ labels: r.labels.map((l) => l.toLowerCase()) });
        }
        return lintAll({ files: stmt.workflowFiles.all(), runnersByRepo, repos: lintRepoFacts() });
      } catch { return []; }
    })();
    // Whole findings, matched per run by workflow file and job labels.
    const causes = classifyQueuedRuns({
      ...snapshot,
      runners: fleetRunners,
      capacity: snapshot.fleetCapacity ?? snapshot.capacity,
    }, lintFindings.filter((f) => f.severity === 'critical'));
    return json(res, { causes: Object.fromEntries(causes) });
  },

  // Read-only, and bounded on both axes: at most 90 days of history and at most
  // 8 runners per repo in a scenario. A simulation is a replay over a table this
  // daemon already holds, but it is still the one endpoint where a caller
  // chooses how much work to do, so the limits are not optional.
  '/api/simulate': ({ res, url }) => {
    const { snapshot } = ctx;
    const days = Math.min(Math.max(Number(url.searchParams.get('days') ?? 30), 1), 90);
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const jobs = db.prepare(`
      SELECT id, repo, started_at, queued_ms, duration_ms FROM jobs
      WHERE started_at >= ? AND queued_ms IS NOT NULL AND duration_ms IS NOT NULL
      ORDER BY started_at`).all(since);

    // Current shape, from the live fleet.
    const current = new Map();
    for (const r of snapshot.runners ?? []) {
      if (!r.registered) continue;
      current.set(r.repo, (current.get(r.repo) ?? 0) + 1);
    }

    // The proposal. `?add=repo:n` overrides one repo; with nothing given, the
    // sizing recommendation is used, which makes the default view "what would
    // happen if I did what the Capacity tab suggests".
    const proposed = new Map(current);
    const addParams = url.searchParams.getAll('add');
    if (addParams.length) {
      for (const spec of addParams) {
        const idx = spec.lastIndexOf(':');
        if (idx < 1) continue;
        const repo = spec.slice(0, idx);
        const n = Number(spec.slice(idx + 1));
        if (!current.has(repo) || !Number.isInteger(n)) continue;
        proposed.set(repo, Math.min(Math.max(n, 0), 8));
      }
    } else {
      for (const row of snapshot.sizing ?? []) {
        if (row.delta > 0) proposed.set(row.repo, Math.min(row.want, 8));
      }
    }

    const limits = settings.limits();
    try {
      const out = compareScenarios(jobs, current, proposed, {
        hostCap: limits.maxTotalRunners ?? 16,
        idleTtlMs: limits.idleTtlMs,
      });
      return json(res, {
        days,
        jobsConsidered: jobs.length,
        currentCounts: Object.fromEntries(current),
        proposedCounts: Object.fromEntries(proposed),
        ...out,
        // Said explicitly because the numbers look identical to the measured
        // ones on the Analytics tab and they are not the same thing: these come
        // from replaying real arrivals against a fleet shape that never existed.
        note: 'Replay of real job arrivals and durations against a hypothetical runner count. '
          + 'Queue waits are simulated; job durations are measured.',
      });
    } catch (err) {
      warn('simulate:', err.message);
      return json(res, { error: err.message }, 500);
    }
  },

  '/api/forecast': ({ res, url }) => {
    const hoursAhead = Math.min(Math.max(Number(url.searchParams.get('hours') ?? 12), 1), 48);
    const days = Math.min(Math.max(Number(url.searchParams.get('days') ?? 60), 7), 180);
    const since = new Date(Date.now() - days * 86400000).toISOString();
    try {
      const jobs = db.prepare(`
        SELECT id, repo, started_at, queued_ms, duration_ms FROM jobs
        WHERE started_at >= ? AND duration_ms IS NOT NULL
        ORDER BY started_at`).all(since);

      const baseline = buildBaseline(jobs);
      const schedules = extractSchedules(stmt.workflowFiles.all());
      const predictions = forecastDemand({ baseline, schedules, hoursAhead });

      // The gate, reported alongside the predictions rather than hidden. Nothing
      // acts on a forecast until this passes, and showing the numbers is what
      // lets the operator decide whether to believe them.
      const evals = db.prepare(
        'SELECT predicted_peak, actual_peak, false_positive FROM forecast_evals ORDER BY ts DESC LIMIT 500'
      ).all();
      const gate = evaluateGate(evals);

      return json(res, {
        hoursAhead,
        historyDays: days,
        weeksCovered: baseline.weeksCovered,
        bucketsLearned: baseline.buckets.size,
        schedulesFound: schedules.length,
        predictions,
        gate,
        shadowMode: !settings.get('prewarm'),
        prewarmEnabled: settings.get('prewarm'),
        note: settings.get('prewarm')
          ? 'Pre-warming is enabled, but acts only after this evidence gate passes and every planner guard succeeds.'
          : 'Forecasts are shadow-only: they are recorded and scored, and nothing acts on them. '
            + 'Pre-warming stays locked until the gate below passes.',
      });
    } catch (err) {
      warn('forecast:', err.message);
      return json(res, { error: err.message }, 500);
    }
  },
  };
}
