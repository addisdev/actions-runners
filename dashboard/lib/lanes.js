// The feed behind the swim lanes page (public/lanes.html): every job as a few
// numbers, so a browser can hold half a day of them and be told about each
// change as it happens.
//
// Two sources, because neither has it all. The snapshot is the freshest word on
// a run that is still going, but a run leaves it the moment it completes. The
// database has every finished job, but its open rows include ones the collector
// stopped following when their run went away, and those would swim forever. So
// finished jobs come from the database, open ones only from the snapshot, and
// where both know a job the finished answer wins.

const ms = (s) => { const n = s ? Date.parse(s) : NaN; return Number.isFinite(n) ? n : null; };
const bare = (repo) => String(repo ?? '').split('/').pop();

export const MAX_MINUTES = 24 * 60;

/**
 * FLEET_LANE_NAMES: `repo=Name;prefix-*=Name;*=Name`. Several repos may share a
 * lane, the first match wins, and a repo nothing matches gets its own name.
 * @returns {(repo: string) => string}
 */
export function laneNamer(spec = '') {
  const rules = String(spec).split(';').map((r) => {
    const i = r.indexOf('=');
    const key = r.slice(0, Math.max(0, i)).trim().toLowerCase();
    const name = r.slice(i + 1).trim();
    if (i < 1 || !key || !name) return null;
    return key.endsWith('*') ? { prefix: key.slice(0, -1), name } : { exact: key, name };
  }).filter(Boolean);
  return (repo) => {
    const full = String(repo ?? '').toLowerCase();
    const short = bare(full);
    for (const r of rules) {
      if (r.exact ? r.exact === short || r.exact === full : short.startsWith(r.prefix)) return r.name;
    }
    const plain = bare(repo).replace(/[-_.]+/g, ' ').trim();
    return plain ? plain[0].toUpperCase() + plain.slice(1) : 'Unknown';
  };
}

/** The database's half. Runs on the read worker (lib/db-read-thread.js). */
export function finishedJobs(db, { sinceMs }) {
  // GitHub writes whole seconds and `Z`; a cutoff with milliseconds would sort
  // after the same second and lose the jobs that finished in it.
  const since = `${new Date(sinceMs).toISOString().slice(0, 19)}Z`;
  const jobs = db.prepare(`
    SELECT j.id, j.run_id, j.repo, j.name, j.conclusion, j.created_at, j.started_at, j.completed_at,
           j.runner_name, j.hold_s, r.workflow_name, r.pr_number, r.head_branch, r.display_title
    FROM jobs j LEFT JOIN runs r ON r.id = j.run_id
    WHERE j.completed_at >= ? AND j.id > 0`).all(since);
  // A job is admitted before it finishes, so an hour of slack in front of the
  // window covers the ones that finished just inside it.
  const admitted = db.prepare(`
    SELECT ts, runner, run_id FROM admission_events
    WHERE ts >= ? AND event = 'admitted'`).all(sinceMs - 3600_000);
  return { jobs, admitted };
}

const fromSnapshot = (run, j) => ({
  id: j.id, run_id: run.id, repo: run.repo, name: j.name, status: j.status, conclusion: j.conclusion,
  created_at: j.createdAt, started_at: j.startedAt, completed_at: j.completedAt, runner_name: j.runnerName,
  hold_s: null, workflow_name: run.workflowName, pr_number: run.prNumber, head_branch: run.branch,
  display_title: run.displayTitle,
});

/**
 * @param {{ snapshot: object, finished: { jobs: object[], admitted: object[] },
 *           sinceMs: number, now: number, laneOf?: (repo: string) => string }} input
 * Times are whole seconds after `t0`. A job is
 * [id, run index, name, queued, started, running since, finished, result, host]:
 * `started` is when a runner took it and `running since` when admission let it
 * work, so the gap between them is time spent holding for a slot. `result` is
 * s(uccess), f(ailed) or c(anceled), and '' while it is open.
 */
export function buildLanes({ snapshot, finished, sinceMs, now, laneOf = laneNamer() }) {
  const rows = new Map();
  for (const run of snapshot.active ?? []) {
    for (const j of run.jobs ?? []) {
      if (j.status === 'completed' && !(ms(j.completedAt) >= sinceMs)) continue;
      rows.set(j.id, fromSnapshot(run, j));
    }
  }
  for (const j of finished.jobs) rows.set(j.id, { ...j, status: 'completed' });

  const admitted = new Map();
  for (const a of finished.admitted) {
    const k = `${a.runner}|${a.run_id}`;
    if (!admitted.has(k)) admitted.set(k, []);
    admitted.get(k).push(a.ts);
  }
  const waiting = new Set((snapshot.admission?.waiting ?? []).map((w) => w.runner));
  const hostOf = new Map((snapshot.fleetRunners ?? snapshot.runners ?? []).map((r) => [r.name, r.hostName ?? r.hostId]));

  const runs = [];
  const runIndex = new Map();
  const jobs = [];
  const sec = (t) => (t == null ? null : Math.round((t - sinceMs) / 1000));
  for (const r of rows.values()) {
    const created = ms(r.created_at);
    if (created == null) continue;
    const done = r.status === 'completed';
    const end = done ? ms(r.completed_at) : null;
    if (done && end == null) continue;
    // Skipped by an `if:`, or canceled before it ever queued: it never waited and
    // never ran, so there is nothing to draw.
    if (done && !r.runner_name && (r.conclusion === 'skipped' || end - created < 5000)) continue;
    // GitHub stamps a queued job's startedAt with its creation time.
    let start = r.runner_name && r.status !== 'queued' ? ms(r.started_at) : null;
    if (start != null && end != null) start = Math.min(start, end);
    let working = null;
    if (start != null) {
      const let_in = (admitted.get(`${r.runner_name}|${r.run_id}`) ?? []).filter((t) => t >= start - 5000 && t <= (end ?? now));
      const first = let_in.length ? Math.min(...let_in) : null;
      if (done) working = Math.min(Math.max(start + (r.hold_s ?? 0) * 1000, first ?? start), end);
      else if (!waiting.has(r.runner_name)) working = Math.max(start, first ?? start);
    }
    if (!runIndex.has(r.run_id)) {
      runIndex.set(r.run_id, runs.length);
      runs.push([r.run_id, laneOf(r.repo), r.repo, r.workflow_name ?? '', r.pr_number ?? null, r.head_branch ?? '', r.display_title ?? '']);
    }
    const result = !done ? '' : r.conclusion === 'success' ? 's' : ['failure', 'timed_out', 'startup_failure'].includes(r.conclusion) ? 'f' : 'c';
    jobs.push([r.id, runIndex.get(r.run_id), r.name ?? '', sec(created), sec(start), sec(working), sec(end), result, hostOf.get(r.runner_name) ?? '']);
  }

  const eta = {};
  for (const q of snapshot.queue ?? []) {
    if (Array.isArray(q.etaStartMs)) eta[q.id] = q.etaStartMs.map((v) => Math.round(v / 1000));
  }
  return { t0: sinceMs, now, collectedAt: snapshot.ts ?? null, runs, jobs, eta };
}
