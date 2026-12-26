// Queued runs GitHub will never start.
//
// A run can be left "queued" on GitHub with no jobs at all: the run exists, the
// job list answers `total_count: 0`, and cancel, force-cancel and delete are all
// refused ("Cannot cancel a workflow run that has not been queued yet"). Five
// such runs made on 2026-12-07 were still there 18 days later. No runner can
// take one, because there is no job to take.
//
// Left in the queue they are not harmless to read: they put "oldest 440 h" at
// the top of the status line, sit first in every wait estimate, and keep their
// repositories listed as waiting for a runner. So once a run has been queued
// with an empty job list for `minAgeMs`, it leaves the queue and is reported
// beside it as stuck.
//
// A young run with no jobs is normal (GitHub makes the run first and its jobs a
// moment later, and a run waiting on a concurrency group has none either), which
// is why age is part of the rule. A job list that could not be read is not an
// empty one: only a run whose list was read this tick (`jobsListed`) qualifies.

const DAY_MS = 24 * 3600_000;

export const STUCK_QUEUED_RUN_DAYS = 7;

/**
 * The age, in ms, at which a jobless queued run counts as stuck. 0 turns the
 * rule off. Anything unreadable falls back to the default.
 *
 * @param {string|number|null|undefined} days  FLEET_STUCK_QUEUED_RUN_DAYS
 * @returns {number}
 */
export function stuckQueuedRunMs(days) {
  if (days == null || days === '') return STUCK_QUEUED_RUN_DAYS * DAY_MS;
  const n = Number(days);
  if (!Number.isFinite(n) || n < 0) return STUCK_QUEUED_RUN_DAYS * DAY_MS;
  return n * DAY_MS;
}

// Queued since the later of its creation and its latest attempt, the same clock
// the queue's own `queuedSinceMs` uses: a re-run of an old run is a young wait.
// A missing date is unknown, not 1970: `new Date(null)` is the epoch.
const ts = (v) => (v == null || v === '' ? NaN : new Date(v).getTime());

function queuedSince(run) {
  const created = ts(run.createdAt);
  const started = ts(run.startedAt ?? run.createdAt);
  const since = Math.max(Number.isFinite(created) ? created : -Infinity,
    Number.isFinite(started) ? started : -Infinity);
  return Number.isFinite(since) ? since : null;
}

/**
 * @param {object} run  shaped run with `jobs` attached by the fast tick
 * @param {{ now: number, minAgeMs: number }} opts
 * @returns {boolean}
 */
export function isStuckQueuedRun(run, { now, minAgeMs }) {
  if (!(minAgeMs > 0)) return false;
  if (run?.status !== 'queued') return false;
  if (run.jobsListed !== true || (run.jobs ?? []).length) return false;
  const since = queuedSince(run);
  return since != null && now - since >= minAgeMs;
}

/**
 * Take the stuck runs out of `active`, in place, and return what was taken as
 * small rows for the snapshot. Order is kept on both sides.
 *
 * @param {object[]} active
 * @param {{ now: number, minAgeMs: number }} opts
 * @returns {{ id: number, repo: string, project: string|null, workflowName: string|null,
 *   branch: string|null, createdAt: string, url: string|null, queuedSinceMs: number }[]}
 */
export function takeStuckQueuedRuns(active, { now, minAgeMs }) {
  const taken = [];
  let kept = 0;
  for (const run of active) {
    if (isStuckQueuedRun(run, { now, minAgeMs })) {
      taken.push({
        id: run.id,
        repo: run.repo,
        project: run.project ?? null,
        workflowName: run.workflowName ?? null,
        branch: run.branch ?? null,
        createdAt: run.createdAt,
        url: run.url ?? null,
        queuedSinceMs: now - queuedSince(run),
      });
    } else {
      active[kept++] = run;
    }
  }
  active.length = kept;
  return taken;
}

/**
 * One line for the status verdict, or null when nothing is stuck.
 *
 * @param {object[]|null|undefined} stuckRuns  snapshot.stuckRuns
 * @returns {string|null}
 */
export function stuckRunsLine(stuckRuns) {
  const rows = stuckRuns ?? [];
  if (!rows.length) return null;
  const short = (repo) => String(repo ?? '').split('/').pop();
  const oldestDays = Math.floor(Math.max(...rows.map((r) => r.queuedSinceMs ?? 0)) / DAY_MS);
  const names = rows.slice(0, 4).map((r) => `${short(r.repo)} · ${r.workflowName ?? 'run'}`);
  const more = rows.length > names.length ? `, and ${rows.length - names.length} more` : '';
  const what = rows.length === 1 ? '1 run is' : `${rows.length} runs are`;
  return `${what} stuck on GitHub with no jobs (oldest ${oldestDays} d), left out of the queue: ${names.join(', ')}${more}. Only GitHub can remove them.`;
}
