// "First push green": of the commits pushed to pull requests in a window, the
// share whose first CI run ended green. `cockpit speed` prints it.
//
// Definition:
//   - A commit is one (repo, pull request, head_sha) with a `pull_request` run
//     created in the window.
//   - Each workflow that ran on it counts once, by the first attempt of its
//     first run that reached a result. A label or a reopen starts another run of
//     the same workflow on the same commit, and that one often cancels the first.
//   - RED: a workflow concluded `failure` or `timed_out`, and the code can be the
//     cause. A run whose red jobs are all classed as not the code's fault
//     (NOT_YOUR_CODE in lib/verdict.js), or only reacted to one that is, is no
//     verdict on the code: it makes a commit neither red nor green.
//   - GREEN: no workflow red, and at least one concluded `success`.
//   - REPLACED: every run was cancelled or skipped, so a newer push (usually)
//     came before any result. Outside the share, counted on its own.
//   - Also outside the share, each with its count: `notTheCode` (only runs the
//     host or the account ended), `unfinished` (still running, nothing red yet)
//     and `noFirstResult` (the first attempt's result is not on record, or was
//     neither a pass nor a failure).
//   - The share is green / (green + red).
//
// Read at the level of a run, a run cancelled after one of its jobs had failed
// is `cancelled`, not red. `failedThenCancelled` counts the commits outside the
// red ones where that happened, so the share can be read with that in mind.
//
// THE FIRST ATTEMPT OF A RE-RUN. A re-run keeps its run id, and the runs table
// keeps one row per id with the latest attempt's conclusion: a red first attempt
// re-run to green reads `success`. Its jobs stay, because each attempt's jobs
// have new ids. So for a run past attempt 1 the first result is worked out from
// the jobs that came before any job name was seen a second time.
import { DOWNSTREAM_WINDOW_MS } from './failures.js';
import { NOT_YOUR_CODE } from './verdict.js';

const RED = new Set(['failure', 'timed_out']);
const TOP_REPOS = 5;

const ms = (iso) => Date.parse(iso ?? '') || 0;
const notCode = (job) => NOT_YOUR_CODE.includes(job.cls);
const share = (green, red) => (green + red ? Math.round((1000 * green) / (green + red)) / 10 : null);

/**
 * The jobs of a run's first attempt, or null when they cannot be told apart from
 * a later attempt's. A later attempt starts at the first job whose name an
 * earlier, already finished job had. Two jobs of one attempt that share a name
 * are created together, so neither is finished when the other is created.
 *
 * @param {{ name: string, created: string, completed: string }[]} jobs - in id order
 */
export function firstAttemptJobs(jobs) {
  const ended = new Map();
  for (const [i, j] of jobs.entries()) {
    const before = ended.get(j.name);
    if (before != null && ms(j.created) > before) return jobs.slice(0, i);
    if (before == null && j.completed) ended.set(j.name, ms(j.completed));
  }
  return null;
}

// Whether these red jobs say anything about the code. A job that starts just
// after a lost or held one ended, and fails, is a gate reacting to it: the same
// rule as runFailureClass in lib/failures.js, for every class that is not the code's.
function codeFailed(jobs) {
  const lost = jobs.filter(notCode).map((j) => ms(j.completed));
  return jobs.some((j) => RED.has(j.conclusion) && !notCode(j)
    && !lost.some((end) => ms(j.started) >= end && ms(j.started) - end <= DOWNSTREAM_WINDOW_MS));
}

// One run's first attempt: 'success', 'red', 'fault' (not the code), 'unfinished',
// 'unknown' (not on record), 'cancelled', 'skipped' or 'other'.
function firstResult(run, jobs) {
  let conclusion = run.conclusion;
  if ((run.attempt ?? 1) > 1) {
    jobs = firstAttemptJobs(jobs);
    if (!jobs) return 'unknown';
    if (jobs.some((j) => RED.has(j.conclusion))) conclusion = 'failure';
    else if (jobs.some((j) => j.conclusion === 'cancelled')) conclusion = 'cancelled';
    else if (jobs.some((j) => j.conclusion === 'success')) conclusion = 'success';
    else return 'unknown';
  } else if (run.status !== 'completed') return 'unfinished';

  if (RED.has(conclusion)) return jobs.some(notCode) && !codeFailed(jobs) ? 'fault' : 'red';
  if (conclusion === 'cancelled') {
    if (jobs.some(notCode)) return 'fault';
    // Someone re-ran it on the same commit, so no newer push replaced it.
    return (run.attempt ?? 1) > 1 ? 'other' : 'cancelled';
  }
  return conclusion === 'success' || conclusion === 'skipped' ? conclusion : 'other';
}

function outcome(commit) {
  const all = [];
  for (const results of commit.workflows.values()) {
    const first = results.find((r) => r === 'success' || r === 'red' || r === 'unknown');
    if (first) all.push(first); else all.push(...results);
  }
  if (all.includes('red')) return 'red';
  if (all.includes('unfinished')) return 'unfinished';
  if (all.includes('unknown')) return 'noFirstResult';
  if (all.includes('success')) return 'green';
  if (all.includes('fault')) return 'notTheCode';
  return all.includes('other') ? 'noFirstResult' : 'replaced';
}

const tally = () => ({
  commits: 0, green: 0, red: 0, greenPct: null,
  replaced: 0, notTheCode: 0, unfinished: 0, noFirstResult: 0, failedThenCancelled: 0,
});

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ sinceIso: string, untilIso: string }} window
 */
export function firstPushGreen(db, { sinceIso, untilIso }) {
  // run_started_at is never before created_at, and it is the indexed one
  // (idx_runs_started): bounding both reads the window, not every run on record.
  const WINDOW = `r.event = 'pull_request' AND r.run_started_at >= ? AND r.created_at >= ? AND r.created_at < ?`;
  const args = [sinceIso, sinceIso, untilIso];
  const runs = db.prepare(`
    SELECT r.id, r.repo, r.pr_number AS pr, r.head_sha AS sha, r.run_attempt AS attempt, r.status, r.conclusion,
           COALESCE(r.workflow_path, r.workflow_id, r.workflow_name) AS workflow
    FROM runs r WHERE ${WINDOW} AND r.head_sha IS NOT NULL ORDER BY r.created_at, r.id`).all(...args);
  // Jobs only where the run's own row does not settle it, found by run id
  // (idx_jobs_run). CROSS JOIN keeps SQLite from starting at the jobs.
  const jobsByRun = new Map();
  for (const j of db.prepare(`
    SELECT j.run_id AS runId, j.name, j.conclusion, j.failure_class AS cls,
           j.created_at AS created, j.started_at AS started, j.completed_at AS completed
    FROM runs r CROSS JOIN jobs j ON j.run_id = r.id
    WHERE ${WINDOW} AND (r.run_attempt > 1 OR r.conclusion IN ('failure', 'timed_out', 'cancelled')) AND j.id > 0
    ORDER BY j.run_id, j.id`).iterate(...args)) {
    if (!jobsByRun.has(j.runId)) jobsByRun.set(j.runId, []);
    jobsByRun.get(j.runId).push(j);
  }

  // GitHub leaves the PR out of some runs of a commit. Those join the PR the
  // commit's other runs name, or the commit would count twice.
  const prOf = new Map();
  for (const r of runs) {
    const k = `${r.repo}@${r.sha}`;
    if (r.pr != null && !prOf.has(k)) prOf.set(k, r.pr);
  }
  const commits = new Map();
  for (const r of runs) {
    const at = `${r.repo}@${r.sha}`;
    const key = `${at}#${r.pr ?? prOf.get(at) ?? ''}`;
    if (!commits.has(key)) commits.set(key, { repo: r.repo, workflows: new Map(), failedThenCancelled: false });
    const c = commits.get(key);
    const jobs = jobsByRun.get(r.id) ?? [];
    const result = firstResult(r, jobs);
    if (!c.workflows.has(r.workflow)) c.workflows.set(r.workflow, []);
    c.workflows.get(r.workflow).push(result);
    if (result === 'cancelled' && codeFailed(jobs)) c.failedThenCancelled = true;
  }

  const fleet = tally();
  const repos = new Map();
  for (const c of commits.values()) {
    const o = outcome(c);
    if (!repos.has(c.repo)) repos.set(c.repo, tally());
    for (const t of [fleet, repos.get(c.repo)]) {
      t.commits++;
      t[o]++;
      if (c.failedThenCancelled && o !== 'red') t.failedThenCancelled++;
    }
  }
  for (const t of [fleet, ...repos.values()]) t.greenPct = share(t.green, t.red);
  return {
    ...fleet,
    byRepo: [...repos].map(([repo, t]) => ({ repo, ...t }))
      .sort((a, b) => b.commits - a.commits || a.repo.localeCompare(b.repo))
      .slice(0, TOP_REPOS),
  };
}
