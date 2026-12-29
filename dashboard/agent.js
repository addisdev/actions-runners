#!/usr/bin/env node
// fleet-agent — reports one host's runners to a coordinator dashboard.
//
//   FLEET_COORDINATOR=http://coordinator:7878 FLEET_AGENT_TOKEN=... node agent.js
//
// OUTBOUND ONLY, AND THAT IS THE POINT.
//
// This opens connections to the coordinator and never listens. Nothing has to be
// port-forwarded, no inbound firewall rule is needed, and a laptop on a home
// network can join a fleet without being reachable from it. The alternative —
// the coordinator polling each host — needs every host to expose a control plane
// that executes shell commands, which is a much larger thing to secure and the
// reason the main dashboard binds to loopback by default.
//
// Commands travel back on the SAME connection, as the response to a heartbeat.
// The coordinator queues work in host_commands and this drains it. That gives
// remote control without an inbound port, at the cost of up to one heartbeat
// interval of latency — which is nothing next to the time it takes to register a
// runner.
//
// WHAT THIS AGENT MAY DO
//
// Only the actions in the allowlist below, and only after checking they are
// enabled for this host. A coordinator is not trusted to send arbitrary
// commands: it can be compromised, misconfigured, or simply running a newer
// version that knows about actions this host has not agreed to. So the host is
// the one that decides, which is the only arrangement where a mistake on the
// coordinator cannot become a shell on every host in the fleet.
import os from 'node:os';
import { execFile } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  existsSync, statSync, readFileSync, writeFileSync, renameSync, chmodSync,
} from 'node:fs';

import { discoverRunnerDirs, launchdJobs, runnerProcesses, hostVitals, hostDrainState } from './lib/local.js';
import { headroom } from './lib/capacity.js';
import { admissionSettings, admissionReport } from './lib/admit-gate.js';
// Shared with buildRunners so a duplicate is numbered the same way on every host.
import { instanceOf } from './lib/state.js';
import { loadOffset, saveOffset, readPending, advance } from './lib/admission-ship.js';
import { startCoreSampler, CORE_SAMPLE_BACKLOG } from './lib/core-samples.js';
import { createShmSampler, lowFreeFromEnv } from './lib/shm.js';
import { autonomyStep, AUTONOMY_DEFAULT_MS } from './lib/agent-autonomy.js';
import { drainsToReassert, reassertArgs, markerStillHeld } from './lib/host-switch.js';
import { createXcodeFacts, DEFAULT_CHECK_MS } from './lib/xcode-label.js';

const HERE = dirname(fileURLToPath(import.meta.url));

// A tiers drain or resume names every overflow runner on the host at once;
// ultra had 80 when it became a standby (2026-11-24), so 64 was too few.
const MAX_COMMAND_NAMES = 256;

const CONFIG = {
  // `||`, not `??`: agentctl.sh writes both keys into the plist and leaves the
  // unused one as an empty string, which `??` treats as set. A host configured
  // with FLEET_COORDINATOR alone then reported to nobody.
  coordinators: (process.env.FLEET_COORDINATORS || process.env.FLEET_COORDINATOR || '')
    .split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
  token: process.env.FLEET_AGENT_TOKEN
    ?? (process.env.FLEET_AGENT_TOKEN_FILE && existsSync(process.env.FLEET_AGENT_TOKEN_FILE)
      ? readFileSync(process.env.FLEET_AGENT_TOKEN_FILE, 'utf8').trim()
      : ''),
  root: process.env.FLEET_ROOT ?? join(os.homedir(), 'actions-runners'),
  // Named so a fleet can distinguish two hosts with the same hostname, which
  // happens more often than it should.
  hostName: process.env.FLEET_HOST_NAME ?? os.hostname().replace(/\.local$/, ''),
  hostId: process.env.FLEET_HOST_ID
    ?? process.env.FLEET_HOST_NAME
    ?? os.hostname().replace(/\.local$/, ''),
  heartbeatMs: Number(process.env.FLEET_HEARTBEAT_MS ?? 30_000),
  commandResultsFile: process.env.FLEET_AGENT_RESULTS_FILE
    ?? join(HERE, '.fleet-agent-command-results.json'),
  labels: (process.env.FLEET_HOST_LABELS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  // Where this host's job hooks log their admission decisions (hooks/common.sh
  // uses the same default), and how far the coordinator has accepted it.
  admissionLog: process.env.FLEET_ADMISSION_LOG
    ?? join(process.env.FLEET_ROOT ?? join(os.homedir(), 'actions-runners'), 'dashboard', 'logs', 'admission.ndjson'),
  admissionOffsetFile: process.env.FLEET_AGENT_ADMISSION_OFFSET_FILE
    ?? join(HERE, '.fleet-agent-admission-offset'),
  // The Playwright outcomes this host's job hooks spool (hooks/job-completed.sh),
  // shipped the same way: the coordinator's daemon reads only its own spool.
  testOutcomesSpool: process.env.FLEET_TEST_OUTCOMES_SPOOL
    ?? join(process.env.FLEET_ROOT ?? join(os.homedir(), 'actions-runners'), '.playwright-outcomes.ndjson'),
  testOutcomesOffsetFile: process.env.FLEET_AGENT_TEST_OUTCOMES_OFFSET_FILE
    ?? join(HERE, '.fleet-agent-test-outcomes-offset'),
  // hooks/shm-reap.sh's log. Summarised into the vitals (lib/shm.js), not
  // shipped line by line: the coordinator needs counts, not rows.
  shmLog: process.env.FLEET_SHM_LOG
    ?? join(process.env.FLEET_ROOT ?? join(os.homedir(), 'actions-runners'), 'dashboard', 'logs', 'shm.ndjson'),
  // Commands are OPT-IN. An agent that only reports is useful on its own, and it
  // is the right default: joining a fleet should not silently grant remote
  // execution.
  allowCommands: process.env.FLEET_AGENT_ALLOW_COMMANDS === '1',
  // runner.register is a separate opt-in. It downloads a runner tarball,
  // installs a LaunchAgent, and calls the GitHub runner registration API —
  // higher blast radius than drain or health. Set both flags to enable it.
  allowRegister: process.env.FLEET_AGENT_ALLOW_REGISTER === '1',
  // Removal is deliberately separate from registration. It is destructive and
  // should remain disabled on a reporting-only or scale-up-only host.
  allowDeregister: process.env.FLEET_AGENT_ALLOW_DEREGISTER === '1',
  // Optional narrower allowlist on top of FLEET_AGENT_ALLOW_COMMANDS, e.g.
  // "runner.drain,runner.resume,tiers.drain,tiers.resume" for a host that
  // grants drain/resume and nothing else (no restarts, no health repair).
  // Empty means every action in ALLOWED_COMMANDS.
  commandAllowlist: (process.env.FLEET_AGENT_COMMANDS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  // The tiers autonomy rule (lib/agent-autonomy.js): after this long with no
  // successful heartbeat, resume every runner the tiers controller drained.
  // 0 turns it off.
  autonomyMs: Number(process.env.FLEET_AGENT_AUTONOMY_S ?? AUTONOMY_DEFAULT_MS / 1000) * 1000,
  // Stop a drained runner that is running anyway (lib/host-switch.js). Local
  // markers enforced locally, so not gated on FLEET_AGENT_ALLOW_COMMANDS.
  holdDrains: process.env.FLEET_HOLD_DRAINS !== '0',
  // Cores in use and slots held, once a minute (lib/core-samples.js).
  coreSamples: process.env.FLEET_CORE_SAMPLES === '1',
  // Spelled exactly as headroom() reads them, because it merges this object over
  // CAPACITY_DEFAULTS and silently ignores anything it does not recognise. The
  // earlier names — maxRunners, maxLoadPerCore — were therefore dropped on the
  // floor: a host configured to allow 8 runners advertised headroom up to the
  // default 32, and a deliberately strict load limit of 2 was replaced by the
  // default 4. The agent reported capacity its operator had refused.
  //
  // FLEET_MIN_FREE_MEM_PCT is gone rather than renamed. headroom() has no
  // free-memory gate — it uses kernel memory pressure and swap-in rate, because
  // free memory on macOS reads as almost nothing on a healthy machine — so the
  // knob could not be wired to anything and only implied a limit that was never
  // applied.
  limits: {
    maxTotalRunners: Number(process.env.FLEET_MAX_TOTAL_RUNNERS ?? 8),
    ceiling: Number(process.env.FLEET_CEILING ?? 3),
    loadPerCore: Number(process.env.FLEET_LOAD_PER_CORE ?? 2),
    minFreeDiskGb: Number(process.env.FLEET_MIN_FREE_DISK_GB ?? 50),
    maxInstancesPerRepo: Number(process.env.FLEET_MAX_INSTANCES_PER_REPO ?? 4),
  },
};

// Exactly what a coordinator may ask this host to do, and the script that does
// it. A denylist would be wrong here for the usual reason: the next action added
// to the coordinator would be permitted by default.
//
// Notably absent: anything that removes a runner from GitHub. Deregistration is
// destructive and irreversible from the host's point of view, and a coordinator
// bug that deregistered a fleet would be a bad afternoon. It stays a local
// decision.
// Each args function receives the coordinator's arguments and a resolver that
// turns a runner name into the directory name on THIS host, because that is what
// drain-runner.sh takes and the two are not interchangeable: the name is the
// GitHub agent name and the directory is where the runner lives. Passing the
// former where the latter was expected made every remote drain a no-op.
//
// runner.register is in a separate opt-in category (FLEET_AGENT_ALLOW_REGISTER)
// because it is higher blast radius than drain or health: it downloads a
// 121 MB tarball, installs a LaunchAgent, and contacts GitHub's runner API.
// An operator who wants reporting + drain/resume but not remote provisioning
// gets that by default.
const ALLOWED_COMMANDS = {
  'runner.drain': { script: 'scripts/drain-runner.sh', args: (a, resolve) => [resolve(a.name), '--drain'] },
  'runner.resume': { script: 'scripts/drain-runner.sh', args: (a, resolve) => [resolve(a.name), '--resume'] },
  'runner.restart': { script: 'scripts/restart-runner.sh', args: (a, resolve) => [resolve(a.name)] },
  'runner.deregisterPreview': { script: 'scripts/deregister.sh', args: (a, resolve) => [resolve(a.name)] },
  'health.check': { script: 'health.sh', args: () => [] },
  'fleet.health': { script: 'health.sh', args: () => [] },
  'fleet.healthRepair': { script: 'health.sh', args: () => ['--repair'] },
  'host.drain': { script: 'scripts/host-drain.sh', args: () => ['--drain'] },
  'host.resume': { script: 'scripts/host-drain.sh', args: () => ['--resume'] },
  // One drain-runner.sh per runner on the host, so longer than the default.
  'host.off': { script: 'scripts/host-drain.sh', args: () => ['--off'], timeout: 600_000 },
  'host.on': { script: 'scripts/host-drain.sh', args: () => ['--on'], timeout: 600_000 },
};

// The standby-tiers controller's batch actions (dashboard/lib/tiers.js): one
// command per host per tick, naming every runner to drain or resume. Always
// run with --by=tiers, so drain-runner.sh itself refuses to touch a runner an
// operator drained, whatever the coordinator sends.
const TIERS_COMMANDS = { 'tiers.drain': '--drain', 'tiers.resume': '--resume' };
const commandAllowed = (action) => !CONFIG.commandAllowlist.length || CONFIG.commandAllowlist.includes(action);

// runner.register is separate from ALLOWED_COMMANDS because it does not fit
// the generic spec.args shape: it passes a registration token via env rather
// than a positional argument (tokens are long, opaque, and must not appear in
// argv where `ps` can see them), and it requires its own idempotency and
// headroom checks before invoking register.sh.
const REPO_RE = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;
const LABEL_RE = /^[a-zA-Z0-9_.-]{1,50}$/;

const log = (...a) => console.log(new Date().toISOString(), ...a);
const warn = (...a) => console.warn(new Date().toISOString(), 'warn:', ...a);

function loadCommandResults() {
  try {
    const parsed = JSON.parse(readFileSync(CONFIG.commandResultsFile, 'utf8'));
    return new Map(Object.entries(parsed && typeof parsed === 'object' ? parsed : {}));
  } catch {
    return new Map();
  }
}

const commandResults = loadCommandResults();

function commandCacheKey(command) {
  return command.key
    ? `key:${command.key}`
    : `id:${command.id}:${command.action}`;
}

function rememberCommandResult(command, result) {
  commandResults.set(commandCacheKey(command), result);
  while (commandResults.size > 256) commandResults.delete(commandResults.keys().next().value);
  const temp = `${CONFIG.commandResultsFile}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(Object.fromEntries(commandResults), null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, CONFIG.commandResultsFile);
  chmodSync(CONFIG.commandResultsFile, 0o600);
}

function fail(message) {
  console.error(`fleet-agent: ${message}`);
  process.exit(1);
}

if (!CONFIG.coordinators.length) fail('FLEET_COORDINATOR or FLEET_COORDINATORS is not set — nothing to report to.');
if (!CONFIG.token) fail('FLEET_AGENT_TOKEN is not set. The coordinator will reject an unauthenticated agent.');
if (!existsSync(CONFIG.root)) fail(`FLEET_ROOT does not exist: ${CONFIG.root}`);

// Previous swap counters, kept across heartbeats so a rate can be derived from
// two readings. The first beat after start has nothing to compare against and
// reports null, which headroom() treats as unknown rather than as zero.
let lastSwapCounters = null;
const sampleShm = createShmSampler({ logPath: CONFIG.shmLog, lowFree: lowFreeFromEnv() });
// The Xcode this host gives its jobs, read once a day (lib/xcode-label.js). The
// coordinator holds the runners' labels and does the comparing.
const sampleXcode = createXcodeFacts({
  root: CONFIG.root,
  script: join(HERE, '..', 'scripts', 'xcode-label.sh'),
  everyMs: Number(process.env.FLEET_XCODE_CHECK_HOURS ?? 24) * 3_600_000 || DEFAULT_CHECK_MS,
  onError: (err) => warn('xcode facts:', err.message),
});

// One host's state, in the same shape the coordinator's own collector produces,
// so mergeHostSnapshots has nothing special to do for local versus remote.
async function collect() {
  const dirs = discoverRunnerDirs(CONFIG.root);
  // All three shell out and are async. Without the await these were Promises,
  // jobs.get() threw on the first runner, and collect() rejected on every tick —
  // an agent that started cleanly and then never reported anything.
  const [jobs, procs, vitals, shm, xcode] = await Promise.all([
    launchdJobs(), runnerProcesses(), hostVitals(),
    sampleShm().catch((err) => { warn('shm sample:', err.message); return null; }),
    sampleXcode().catch(() => null),
  ]);

  const runners = dirs.map((d) => {
    const label = `actions.runner.${d.repo.replace('/', '-')}.${d.name}`;
    const job = jobs.get(label);
    const proc = procs.listeners.get(d.dir);
    return {
      name: d.name,
      repo: d.repo,
      dir: d.dir,
      dirName: d.dirName,
      instance: instanceOf(d.dirName, d.repo),
      // Deliberately absent, not empty. Labels live on the GitHub side and this
      // process does not call the API, so the honest report is "unknown" —
      // sending [] claimed as fact that the runner has no labels, which is never
      // true (every runner carries self-hosted at minimum) and would read to any
      // label-matching rule as a runner that can serve nothing.
      launchdLabel: label,
      // Same three words buildRunners uses. 'stopped'/'missing' meant a remote
      // runner's state did not compare against a local one, and any rule keyed
      // on the local vocabulary would have read a dead remote runner as fine.
      launchdState: job ? (job.pid ? 'running' : 'dead') : 'not-loaded',
      lastExit: job?.lastExit ?? null,
      pid: proc?.pid ?? null,
      rssMb: proc ? Math.round(proc.rssKb / 1024) : null,
      workingLocally: procs.workers.has(d.dir),
      drainState: d.drainState ?? null,
      // Who drained it (drain-runner.sh --by). The tiers controller resumes
      // only its own drains, so it needs to tell them from an operator's.
      drainBy: d.drainBy ?? null,
      version: d.version ?? null,
      createdAt: (() => {
        try { return statSync(d.dir).birthtimeMs; } catch { return null; }
      })(),
      // GitHub state is deliberately NOT collected here. The agent has no
      // guarantee of a working `gh`, and the coordinator already talks to the
      // GitHub API for every repo in the fleet — asking 20 hosts to make the
      // same calls would multiply the rate-limit cost by 20 to learn one answer.
      registered: true,
    };
  });

  // The same derivation the coordinator does for itself. headroom() gates on
  // swap-in RATE, and hostVitals reports cumulative counters, so without this the
  // remote capacity report silently skipped that check: a host thrashing hard
  // enough to refuse locally still advertised headroom when it was a remote one.
  // A counter reset across a reboot shows as a negative delta and is discarded
  // rather than reported as a large negative rate.
  let swapinsPerSec = null;
  let swapoutsPerSec = null;
  const at = Date.now();
  if (lastSwapCounters) {
    const dt = (at - lastSwapCounters.at) / 1000;
    const di = vitals.swapins - lastSwapCounters.swapins;
    const doo = vitals.swapouts - lastSwapCounters.swapouts;
    if (dt > 0 && di >= 0 && doo >= 0) {
      swapinsPerSec = di / dt;
      swapoutsPerSec = doo / dt;
    }
  }
  lastSwapCounters = { at, swapins: vitals.swapins, swapouts: vitals.swapouts };

  const host = {
    ...vitals,
    swapinsPerSec,
    swapoutsPerSec,
    runnerCount: runners.length,
    listeners: procs.listeners.size,
    workers: procs.workers.size,
    shm,
  };

  return {
    id: CONFIG.hostId,
    name: CONFIG.hostName,
    labels: CONFIG.labels,
    version: 1,
    reportedAt: Date.now(),
    // The coordinator stores this against the host. Runner directories differ
    // per host, and knowing where a remote fleet lives is the difference between
    // a usable path in a diagnosis and a guess.
    fleetRoot: CONFIG.root,
    // Reported by the host that owns the decision. The placer already refuses a
    // drained host and the Hosts tab already flags one, but nothing set this, so
    // "take this Mac out of rotation" was a state the fleet could display and
    // never reach.
    drained: Boolean(hostDrainState(CONFIG.root)),
    off: hostDrainState(CONFIG.root) === 'off',
    runners,
    repos: [...new Set(runners.map((r) => r.repo))],
    host,
    // Computed HERE, on the host, rather than centrally. The host is the only
    // place that knows its own load and disk, and a coordinator deciding
    // capacity from a 30-second-old copy would be deciding from stale data at
    // exactly the moment it matters.
    capacity: headroom({ host, runners, limits: CONFIG.limits }),
    // Whether this host's admission hook would hold every job it took right
    // now (the disk floor). The coordinator keeps such a host's runners
    // offline, so GitHub gives the job to a runner that can start it
    // (lib/admit-gate.js, lib/tiers.js). Read from this host's fleet.env, the
    // file the hook itself reads.
    admission: admissionReport(host, admissionSettings({ root: CONFIG.root })),
    // The selected Xcode and any runner's own DEVELOPER_DIR Xcode, refreshed
    // daily; the coordinator checks the runners' xcode-* labels against it.
    xcode,
  };
}

// Handle runner.register separately from the generic command runner: it uses
// environment variables for sensitive values (token must not appear in argv
// where `ps` can see it), and it performs its own idempotency and headroom
// checks before invoking register.sh.
async function runRegister(cmd) {
  if (!CONFIG.allowCommands) {
    return { id: cmd.id, ok: false, error: 'remote commands disabled (set FLEET_AGENT_ALLOW_COMMANDS=1)' };
  }
  if (!CONFIG.allowRegister) {
    return { id: cmd.id, ok: false, error: 'remote registration disabled (set FLEET_AGENT_ALLOW_REGISTER=1)' };
  }

  const a = cmd.args ?? {};
  const repo = String(a.repo ?? '');
  const labels = Array.isArray(a.labels) ? a.labels : [];
  const instance = Number(a.instance ?? 1);
  const token = String(a.token ?? '');

  if (!REPO_RE.test(repo)) return { id: cmd.id, ok: false, error: 'malformed repo' };
  if (!Number.isInteger(instance) || instance < 1 || instance > 8) {
    return { id: cmd.id, ok: false, error: 'invalid instance number' };
  }
  if (labels.some((l) => !LABEL_RE.test(String(l)))) {
    return { id: cmd.id, ok: false, error: 'malformed label' };
  }
  if (!token) return { id: cmd.id, ok: false, error: 'registration token is required' };
  if (hostDrainState(CONFIG.root) === 'off') {
    return { id: cmd.id, ok: false, error: 'this host is switched off — switch it on before adding runners' };
  }

  const registerScript = join(CONFIG.root, 'register.sh');
  if (!existsSync(registerScript)) {
    return { id: cmd.id, ok: false, error: 'register.sh not found on this host' };
  }

  // Idempotency: if a runner for this repo and instance already exists, treat
  // the command as a success. A command that was sent, executed, and whose
  // result POST was lost will be retried by the coordinator — this prevents the
  // retry from registering a second runner.
  const name = String(repo).split('/').pop();
  const suffix = instance > 1 ? `-${instance}` : '';
  const runnerDir = join(CONFIG.root, `${name}${suffix}`);
  if (existsSync(join(runnerDir, '.runner'))) {
    return { id: cmd.id, ok: true, output: `runner already exists at ${runnerDir} — nothing to do` };
  }

  // Check local headroom immediately before invoking register.sh. The
  // coordinator checked capacity at placement time, but load can change in
  // the seconds between queuing and execution.
  const dirs = discoverRunnerDirs(CONFIG.root);
  const [jobs, procs, vitals] = await Promise.all([launchdJobs(), runnerProcesses(), hostVitals()]);
  const runners = dirs.map((d) => ({
    name: d.name, repo: d.repo, workingLocally: procs.workers.has(d.dir),
  }));
  const host = { ...vitals, runnerCount: runners.length };
  const hr = headroom({ host, runners, limits: CONFIG.limits });
  if (!hr.ok) {
    return { id: cmd.id, ok: false, error: `no headroom: ${hr.reasons.join('; ')}` };
  }

  // Per-repo cap, matching the coordinator's constraint.
  const MAX_INSTANCES = CONFIG.limits.maxInstancesPerRepo;
  const existing = dirs.filter((d) => d.repo === repo);
  if (existing.length >= MAX_INSTANCES) {
    return { id: cmd.id, ok: false, error: `at per-repo cap of ${MAX_INSTANCES} runners` };
  }

  const positionalArgs = [repo, ...labels];
  const env = {
    ...process.env,
    RUNNER_TOKEN: token,
    ...(instance > 1 ? { RUNNER_INSTANCE: String(instance) } : {}),
  };

  log(`runner.register: ${repo} instance ${instance}${labels.length ? ` [${labels.join(',')}]` : ''}`);

  return new Promise((res) => {
    execFile(registerScript, positionalArgs, {
      cwd: CONFIG.root, timeout: 300_000, maxBuffer: 4 * 1024 * 1024, env,
    }, (err, stdout, stderr) => {
      res({
        id: cmd.id,
        ok: !err,
        error: err ? (err.killed ? 'timed out' : err.message) : null,
        output: String(stdout ?? '').slice(-4000) + String(stderr ?? '').slice(-2000),
      });
    });
  });
}

async function runDeregister(cmd) {
  if (!CONFIG.allowCommands) {
    return { id: cmd.id, ok: false, error: 'remote commands disabled (set FLEET_AGENT_ALLOW_COMMANDS=1)' };
  }
  if (!CONFIG.allowDeregister) {
    return { id: cmd.id, ok: false, error: 'remote deregistration disabled (set FLEET_AGENT_ALLOW_DEREGISTER=1)' };
  }

  const a = cmd.args ?? {};
  const token = String(a.token ?? '');
  if (!token) return { id: cmd.id, ok: false, error: 'removal token is required' };

  const dirs = discoverRunnerDirs(CONFIG.root);
  const target = dirs.find((d) => d.name === a.name || d.dirName === a.name);
  if (!target) return { id: cmd.id, ok: false, error: `no runner named ${a.name} on this host` };

  const script = join(CONFIG.root, 'scripts', 'deregister.sh');
  return new Promise((resolve) => {
    execFile(script, [target.dirName, '--apply'], {
      cwd: CONFIG.root,
      timeout: 300_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, RUNNER_TOKEN: token },
    }, (err, stdout, stderr) => {
      resolve({
        id: cmd.id,
        ok: !err,
        error: err ? (err.killed ? 'timed out' : err.message) : null,
        output: String(stdout ?? '').slice(-4000) + String(stderr ?? '').slice(-2000),
      });
    });
  });
}

function drainRunner(dirName, flag) {
  return new Promise((resolve) => {
    execFile(join(CONFIG.root, 'scripts', 'drain-runner.sh'), [dirName, flag, '--by=tiers'],
      { cwd: CONFIG.root, timeout: 60_000, maxBuffer: 256 * 1024 },
      (err, stdout, stderr) => resolve({
        ok: !err,
        output: `${String(stdout ?? '').trim()}${stderr ? ` ${String(stderr).trim()}` : ''}`.slice(-400),
      }));
  });
}

let drainHoldSeen = new Map();
let holdingDrains = false;

async function holdDrains(runners) {
  if (!CONFIG.holdDrains || holdingDrains) return;
  holdingDrains = true;
  try {
    const { due, seen } = drainsToReassert({ runners, now: Date.now(), seen: drainHoldSeen });
    drainHoldSeen = seen;
    for (const d of due) {
      let marker = null;
      try { marker = readFileSync(join(CONFIG.root, d.dirName, '.drain'), 'utf8'); } catch { /* gone */ }
      if (!markerStillHeld(marker, d.by)) continue;
      const r = await new Promise((resolve) => {
        execFile(join(CONFIG.root, 'scripts', 'drain-runner.sh'), reassertArgs(d),
          { cwd: CONFIG.root, timeout: 60_000, maxBuffer: 256 * 1024 },
          (err, stdout, stderr) => resolve({
            ok: !err,
            output: `${String(stdout ?? '').trim()}${stderr ? ` ${String(stderr).trim()}` : ''}`.slice(-400),
          }));
      });
      log(`drain held: ${d.dirName} is drained but was running — ${r.ok ? 'drained again' : 'failed'}: ${r.output}`);
    }
  } catch (err) {
    warn('drain hold:', err.message);
  } finally {
    holdingDrains = false;
  }
}

async function runTiersCommand(cmd) {
  if (!CONFIG.allowCommands) {
    return { id: cmd.id, ok: false, error: 'this agent is report-only (set FLEET_AGENT_ALLOW_COMMANDS=1 to enable)' };
  }
  const names = Array.isArray(cmd.args?.names) ? cmd.args.names.map(String) : [];
  if (!names.length || names.length > MAX_COMMAND_NAMES) return { id: cmd.id, ok: false, error: `names must list 1 to ${MAX_COMMAND_NAMES} runners` };
  const dirs = discoverRunnerDirs(CONFIG.root);
  const flag = TIERS_COMMANDS[cmd.action];
  const lines = [];
  let failed = 0;
  // Sequentially: each is a launchctl call, and a burst of them is how a
  // host ends up in a state nobody predicted.
  for (const name of names) {
    const d = dirs.find((x) => x.name === name || x.dirName === name);
    if (!d) {
      failed += 1;
      lines.push(`${name}: no such runner on this host`);
      continue;
    }
    const r = await drainRunner(d.dirName, flag);
    if (!r.ok) failed += 1;
    lines.push(`${d.dirName}: ${r.output}`);
  }
  return {
    id: cmd.id,
    ok: failed === 0,
    error: failed ? `${failed} of ${names.length} failed` : null,
    output: lines.join('\n').slice(-4000),
  };
}

async function runCommand(cmd) {
  if (!commandAllowed(cmd.action)) {
    return { id: cmd.id, ok: false, error: `action not allowed on this host (FLEET_AGENT_COMMANDS): ${cmd.action}` };
  }
  // runner.register has its own handler because it needs custom validation,
  // idempotency, and env-var-based secret passing.
  if (cmd.action === 'runner.register') return runRegister(cmd);
  if (cmd.action === 'runner.deregister') return runDeregister(cmd);
  if (TIERS_COMMANDS[cmd.action]) return runTiersCommand(cmd);

  const spec = ALLOWED_COMMANDS[cmd.action];
  if (!spec) {
    // Refused by name, and reported back. A coordinator asking for something
    // unknown is worth surfacing — it usually means the two are on different
    // versions, and silent refusal would make that invisible.
    return { id: cmd.id, ok: false, error: `action not allowed on this host: ${cmd.action}` };
  }
  if (!CONFIG.allowCommands) {
    return { id: cmd.id, ok: false, error: 'this agent is report-only (set FLEET_AGENT_ALLOW_COMMANDS=1 to enable)' };
  }

  const script = join(CONFIG.root, spec.script);
  if (!existsSync(script)) {
    return { id: cmd.id, ok: false, error: `script not present on this host: ${spec.script}` };
  }

  // Resolved from what this host can actually see on disk. A name the
  // coordinator believes in but this host does not have is refused here rather
  // than becoming an argument to a script.
  const resolve = (name) => {
    if (!name) throw new Error('no runner name given');
    const dirs = discoverRunnerDirs(CONFIG.root);
    const match = dirs.find((d) => d.name === name || d.dirName === name);
    if (!match) throw new Error(`no runner named ${name} on this host`);
    return match.dirName;
  };

  let args;
  try {
    args = spec.args(cmd.args ?? {}, resolve);
  } catch (err) {
    return { id: cmd.id, ok: false, error: `bad arguments: ${err.message}` };
  }
  // Every argument is validated against what this host can see, not against
  // what the coordinator claims. A runner name is a directory name here, and
  // anything with a slash or a traversal in it is refused before exec.
  for (const a of args) {
    if (typeof a !== 'string' || !a.length) return { id: cmd.id, ok: false, error: 'empty argument' };
    if (a.startsWith('-') && !a.startsWith('--')) return { id: cmd.id, ok: false, error: `suspicious argument: ${a}` };
    if (a.includes('/') || a === '..' || a === '.') return { id: cmd.id, ok: false, error: `unsafe argument: ${a}` };
  }

  return new Promise((resolve) => {
    execFile(script, args, { cwd: CONFIG.root, timeout: spec.timeout ?? 120_000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          id: cmd.id,
          ok: !err,
          error: err ? (err.killed ? 'timed out' : err.message) : null,
          output: String(stdout ?? '').slice(-4000) + String(stderr ?? '').slice(-2000),
        });
      });
  });
}

let consecutiveFailures = 0;
let coordinatorCursor = 0;

// The tiers autonomy rule. Counted from start, so an agent that never reaches
// its coordinator still releases the controller's drains after afterMs.
let lastHeartbeatOkAt = Date.now();
let autonomous = false;
let releasing = false;

async function applyAutonomy() {
  if (releasing) return;
  releasing = true;
  try {
    const step = autonomyStep({
      now: Date.now(),
      lastOkAt: lastHeartbeatOkAt,
      autonomous,
      afterMs: CONFIG.autonomyMs,
      runners: discoverRunnerDirs(CONFIG.root),
      hostOff: hostDrainState(CONFIG.root) === 'off',
    });
    if (step.left) log('coordinator reachable again — following the tiers controller');
    if (step.entered) {
      log(`no successful heartbeat for ${Math.round(step.silentMs / 1000)}s — resuming runners the tiers controller drained`);
    }
    autonomous = step.autonomous;
    for (const dirName of step.release) {
      const r = await drainRunner(dirName, '--resume');
      log(`autonomy: resume ${dirName}: ${r.ok ? 'ok' : 'failed'} ${r.output}`);
    }
  } catch (err) {
    warn('autonomy:', err.message);
  } finally {
    releasing = false;
  }
}

async function postToCoordinator(path, payload) {
  let lastError = null;
  for (let offset = 0; offset < CONFIG.coordinators.length; offset++) {
    const index = (coordinatorCursor + offset) % CONFIG.coordinators.length;
    const base = CONFIG.coordinators[index];
    try {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${CONFIG.token}` },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        coordinatorCursor = index;
        return { res, base };
      }
      lastError = new Error(`${base} returned ${res.status}`);
      if (res.status === 401 || res.status === 403) continue;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error('no coordinator available');
}

// Samples the coordinator has not taken yet, oldest first. In memory: a restart
// loses at most what an unreachable coordinator had not heard.
let coreSamples = [];

async function heartbeat() {
  let payload;
  try {
    payload = await collect();
  } catch (err) {
    warn('collection failed:', err.message);
    await applyAutonomy();
    return;
  }
  holdDrains(payload.runners);

  // New admission decisions ride along; see lib/admission-ship.js.
  let pending = null;
  try {
    pending = readPending(CONFIG.admissionLog, loadOffset(CONFIG.admissionOffsetFile, CONFIG.admissionLog));
    if (pending.lines.length) payload.admissionLines = pending.lines;
  } catch (err) {
    warn('admission log:', err.message);
    pending = null;
  }

  // Test outcomes ride along too, smaller per beat so the two together stay
  // well inside the coordinator's 512 KB heartbeat limit. First start reads
  // from the end of the spool: what is already there went to the database of
  // whichever host was the coordinator when it was written.
  let outcomes = null;
  try {
    outcomes = readPending(
      CONFIG.testOutcomesSpool,
      loadOffset(CONFIG.testOutcomesOffsetFile, CONFIG.testOutcomesSpool),
      { maxLines: 300, maxBytes: 96 * 1024 },
    );
    if (outcomes.lines.length) payload.testOutcomeLines = outcomes.lines;
  } catch (err) {
    warn('test outcomes spool:', err.message);
    outcomes = null;
  }

  if (coreSamples.length) payload.coreSamples = [...coreSamples];

  try {
    const { res, base } = await postToCoordinator('/api/host/heartbeat', payload);
    lastHeartbeatOkAt = Date.now();
    if (autonomous) await applyAutonomy();

    if (consecutiveFailures > 0) {
      log(`reconnected to coordinator after ${consecutiveFailures} failed heartbeat(s)`);
      consecutiveFailures = 0;
    }

    // Commands ride back on the heartbeat response. Results are posted on the
    // next beat rather than immediately, which keeps the agent to one outbound
    // endpoint and one shape of request.
    const body = await res.json().catch(() => ({}));
    if (pending && typeof body.admissionAccepted === 'number') {
      try {
        saveOffset(CONFIG.admissionOffsetFile, advance(pending, body.admissionAccepted));
      } catch (err) {
        warn('admission offset:', err.message);
      }
    }
    if (outcomes && typeof body.testOutcomesAccepted === 'number') {
      try {
        saveOffset(CONFIG.testOutcomesOffsetFile, advance(outcomes, body.testOutcomesAccepted));
      } catch (err) {
        warn('test outcomes offset:', err.message);
      }
    }
    if (payload.coreSamples && body.coreSamplesAccepted > 0) {
      const taken = new Set(payload.coreSamples.slice(0, body.coreSamplesAccepted));
      coreSamples = coreSamples.filter((s) => !taken.has(s));
    }
    const commands = Array.isArray(body.commands) ? body.commands : [];
    if (!commands.length) return;

    log(`coordinator sent ${commands.length} command(s)`);
    // Sequentially, deliberately. These restart services and register runners;
    // two at once on one host is how a fleet ends up in a state nobody predicted.
    const results = [];
    for (const cmd of commands) {
      const cached = commandResults.get(commandCacheKey(cmd));
      const result = cached ?? await runCommand(cmd);
      if (!cached) rememberCommandResult(cmd, result);
      log(`${cmd.action}: ${result.ok ? 'ok' : `failed — ${result.error}`}`);
      results.push(result);
    }

    await postToCoordinator('/api/host/results', {
      host: CONFIG.hostId,
      name: CONFIG.hostName,
      results,
    })
      .catch((err) => warn(`could not report results via ${base}:`, err.message));
  } catch (err) {
    consecutiveFailures++;
    // Deliberately not fatal, and deliberately not escalating. A coordinator
    // that is down or unreachable must not stop this host's runners from working
    // — they take jobs directly from GitHub and do not need this process at all.
    // The agent's only job is reporting, so the correct response to a network
    // problem is to keep trying quietly.
    if (consecutiveFailures === 1 || consecutiveFailures % 10 === 0) {
      warn(`heartbeat failed (${consecutiveFailures} in a row): ${err.message}`);
    }
    await applyAutonomy();
  }
}

log(`fleet-agent starting — host=${CONFIG.hostName} id=${CONFIG.hostId} root=${CONFIG.root}`);
log(`reporting to ${CONFIG.coordinators.join(', ')} every ${CONFIG.heartbeatMs / 1000}s`);
if (CONFIG.allowCommands) {
  const cmds = [...Object.keys(ALLOWED_COMMANDS), ...Object.keys(TIERS_COMMANDS)];
  if (CONFIG.allowRegister) cmds.push('runner.register');
  log(`remote commands ENABLED: ${cmds.join(', ')}`);
} else {
  log('remote commands disabled (report-only) — set FLEET_AGENT_ALLOW_COMMANDS=1 to enable');
}
if (CONFIG.allowCommands && CONFIG.commandAllowlist.length) {
  log(`remote commands limited to: ${CONFIG.commandAllowlist.join(', ')}`);
}
log(CONFIG.autonomyMs > 0
  ? `tiers autonomy: resume the controller's drains after ${CONFIG.autonomyMs / 1000}s without a heartbeat`
  : 'tiers autonomy disabled (FLEET_AGENT_AUTONOMY_S=0)');
if (CONFIG.allowCommands && !CONFIG.allowRegister) {
  log('runner.register disabled — set FLEET_AGENT_ALLOW_REGISTER=1 to allow remote provisioning');
}

if (CONFIG.coreSamples) {
  log('core samples: on (FLEET_CORE_SAMPLES)');
  startCoreSampler({
    root: CONFIG.root,
    warn,
    onSample: (s) => { coreSamples = [...coreSamples, s].slice(-CORE_SAMPLE_BACKLOG); },
  });
}

await heartbeat();
setInterval(heartbeat, CONFIG.heartbeatMs);
