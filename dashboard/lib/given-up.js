// Re-runs a pull request's jobs that GitHub gave up on before they ever ran.
//
// GitHub offers a queued job to a runner and expects it to be taken. When the
// runner stops in the second it is offered one, the offer is lost and the job is
// offered again later. After the second lost offer GitHub ends the job as
// `cancelled`, with no runner and no steps, and says "The job was not acquired by
// Runner of type self-hosted even after multiple attempts". The run is red and
// nothing in it ran.
//
// The drain scripts keep such losses rare (scripts/stop-idle-runner.sh), but
// cannot rule them out: on 2026-12-28 a runner stopped at the end of its job and
// its log never mentioned the offer it lost, so nothing on the host could count
// it. GitHub's verdict on the job is the one signal that is always there.
//
// A run is re-run (failed jobs only) when all of these hold:
//
//   - its event is exactly `pull_request`. A push or a release may deploy, and
//     repeating one is a person's call.
//   - it is completed, and at least one job was given up: cancelled, no runner,
//     no steps, and GitHub's annotation in the words above. "Of type hosted" is
//     GitHub short of its own machines, and those minutes are not ours to spend.
//   - nothing in it failed by itself. A job that failed right after the given-up
//     one ended is a gate reacting to it; any other failure is an answer already,
//     and a re-run would only repeat it.
//   - its PR is open and still at the run's commit.
//   - no newer run of the same workflow exists for that branch.
//   - it has been re-run fewer than MAX_ATTEMPTS - 1 times, by anybody.
//
// Anything the API cannot answer leaves the run alone and is asked again.
//
// The setting `rerunGivenUp` is off by default. Off, each run it would re-run is
// listed once in the action log and nothing is sent.

import { DOWNSTREAM_WINDOW_MS } from './failures.js';

export const RERUN_ACTION = 'rerun.givenUp';
export const RERUN_DRY_ACTION = 'rerun.givenUp (listed only)';
export const DEFAULT_INTERVAL_MS = 60 * 1000;
// A run that ended longer ago than this has been seen by somebody.
export const DEFAULT_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const MAX_ATTEMPTS = 3;
// Below this many API calls left in the hour the fast loop's reads matter more.
export const MIN_RATE_REMAINING = 500;
// At most this many runs are looked into per pass; the rest wait for the next.
export const MAX_RUNS_PER_PASS = 10;

// How often a cancelled job without any annotation is asked about.
export const SILENT_ASKS = 3;

const NOT_ACQUIRED = /not acquired by runner of type self-hosted/i;

const ms = (iso) => {
  const t = Date.parse(iso ?? '');
  return Number.isFinite(t) ? t : null;
};

const attemptOf = (run) => run.run_attempt ?? 1;

/** Whether an annotation is GitHub giving up on a self-hosted job. */
export const saysGivenUp = (messages) => (messages ?? []).some((m) => NOT_ACQUIRED.test(String(m)));

/** A job that ended without ever reaching a runner. Its annotation says why. */
export function neverRan(job) {
  return job?.conclusion === 'cancelled' && !job.runner_name && !(job.steps ?? []).length;
}

/**
 * The runs worth asking GitHub about. No API calls.
 *
 * @param {{repo: string, run: object}[]} runs raw GitHub runs, with their repo
 */
export function givenUpCandidates(runs, { now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  const list = (runs ?? []).filter(({ run } = {}) => run);
  return list.filter(({ repo, run }) => {
    if (run.status !== 'completed' || run.event !== 'pull_request' || !run.head_branch) return false;
    // A lost job cancels only itself; what needs it then fails or is skipped.
    if (run.conclusion !== 'failure' && run.conclusion !== 'cancelled') return false;
    if (attemptOf(run) >= MAX_ATTEMPTS) return false;
    const at = ms(run.updated_at);
    if (at == null || now - at > maxAgeMs) return false;
    return !list.some((o) => o.repo === repo && o.run.id !== run.id
      && o.run.workflow_id === run.workflow_id && o.run.head_branch === run.head_branch
      && (ms(o.run.created_at) ?? 0) > (ms(run.created_at) ?? 0));
  });
}

/**
 * Whether the run failed only because of its given-up jobs.
 *
 * @param {object[]} jobs raw GitHub jobs of the run's latest attempt
 * @param {object[]} givenUp the ones GitHub gave up on
 */
export function onlyGivenUp(jobs, givenUp) {
  if (!givenUp.length) return false;
  const ends = givenUp.map((j) => ms(j.completed_at)).filter((t) => t != null);
  return (jobs ?? [])
    .filter((j) => j.conclusion === 'failure' || j.conclusion === 'timed_out')
    .every((j) => {
      // `created_at` is when its needs were met; it may then wait for a runner.
      const at = ms(j.created_at) ?? ms(j.started_at);
      return at != null && ends.some((end) => at >= end && at - end <= DOWNSTREAM_WINDOW_MS);
    });
}

/**
 * @param {object} o
 * @param {object} o.gh GitHub client: get(), post(), run(), jobsForRun(), failureAnnotations(), rate
 * @param {() => {act: boolean}} o.config read on every pass
 * @param {(entry: object) => void} o.record writes one action_log row
 */
export function createGivenUpRerun({
  gh, config, record = () => {}, log = () => {}, warn = () => {},
  intervalMs = DEFAULT_INTERVAL_MS, maxAgeMs = DEFAULT_MAX_AGE_MS, maxRuns = MAX_RUNS_PER_PASS,
}) {
  let lastPassAt = 0;
  let inFlight = null;
  let last = null;
  // Attempts whose answer cannot change: `repo:run:attempt` -> what was decided.
  const settled = new Map();
  // Attempts with an unreached job and no annotation -> times asked.
  const silent = new Map();

  async function openPrAt(repo, run) {
    const owner = run.head_repository?.owner?.login ?? String(repo).split('/')[0];
    const head = encodeURIComponent(`${owner}:${run.head_branch}`);
    const { data } = await gh.get(`repos/${repo}/pulls?state=open&head=${head}&per_page=30`);
    const pr = (Array.isArray(data) ? data : []).find((p) => p?.head?.sha === run.head_sha);
    return pr?.number ?? null;
  }

  // null: nothing to do for this attempt, now or later.
  async function judge(repo, run) {
    const jobs = await gh.jobsForRun(repo, run.id);
    const givenUp = [];
    for (const job of jobs.filter(neverRan)) {
      const messages = await gh.failureAnnotations(repo, job.id);
      // The client answers [] for a failed call too, so no words are not yet a no.
      if (!messages.length) {
        const key = `${repo}:${run.id}:${attemptOf(run)}`;
        const asked = (silent.get(key) ?? 0) + 1;
        silent.set(key, asked);
        if (asked < SILENT_ASKS) throw new Error(`no annotation for "${job.name}" yet`);
      }
      if (saysGivenUp(messages)) givenUp.push(job);
    }
    if (!onlyGivenUp(jobs, givenUp)) return null;
    const pr = await openPrAt(repo, run);
    if (pr == null) return null;
    return { pr, jobs: givenUp.map((j) => j.name) };
  }

  async function pass(runs, now) {
    const { act } = config();
    const result = { at: now, act: Boolean(act), considered: 0, items: [], skipped: null };
    const remaining = gh.rate?.remaining;
    if (remaining != null && remaining < MIN_RATE_REMAINING) {
      result.skipped = `API headroom low (${remaining} left)`;
      return result;
    }
    const keyOf = ({ repo, run }) => `${repo}:${run.id}:${attemptOf(run)}`;
    const candidates = givenUpCandidates(runs, { now, maxAgeMs })
      // A run only listed so far is looked at again once the setting is on.
      .filter((c) => { const s = settled.get(keyOf(c)); return !s || (s === 'listed' && act); })
      .sort((a, b) => ms(b.run.updated_at) - ms(a.run.updated_at))
      .slice(0, maxRuns);
    result.considered = candidates.length;
    for (const c of candidates) {
      const { repo, run } = c;
      const key = keyOf(c);
      let found;
      try {
        found = await judge(repo, run);
      } catch (err) {
        warn(`given-up jobs: ${repo} run ${run.id}: ${err.message}`);
        continue;
      }
      if (!found) { settled.set(key, 'left'); continue; }
      const item = {
        repo, runId: run.id, attempt: attemptOf(run), pr: found.pr, jobs: found.jobs,
        workflow: run.name ?? null, branch: run.head_branch, act: result.act, ok: true, outcome: null,
      };
      if (!act) {
        item.outcome = 'would re-run';
        settled.set(key, 'listed');
      } else {
        try {
          // Asked again right before acting: somebody may have re-run it since.
          const fresh = await gh.run(repo, run.id);
          if (fresh?.status !== 'completed' || attemptOf(fresh) !== attemptOf(run)) {
            item.outcome = 'left: already running again';
          } else {
            await gh.post(`repos/${repo}/actions/runs/${run.id}/rerun-failed-jobs`);
            item.outcome = 're-run requested';
          }
        } catch (err) {
          item.ok = false;
          item.outcome = `re-run failed: ${err.message}`;
        }
        // Tried once per attempt, whatever came of it: never a loop.
        settled.set(key, 'done');
      }
      (item.ok ? log : warn)(`given-up jobs: ${item.outcome}: ${repo} run ${run.id} (PR #${found.pr}, ${found.jobs.join(', ')})`);
      record(item);
      result.items.push(item);
    }
    if (settled.size > 5000) settled.clear();
    if (silent.size > 5000) silent.clear();
    return result;
  }

  return {
    /**
     * Run a pass if the last one is older than intervalMs. Never overlaps itself.
     * Resolves to the pass's result, or null when no pass ran.
     */
    async maybeRun(runs, now = Date.now()) {
      if (inFlight || now - lastPassAt < intervalMs) return null;
      lastPassAt = now;
      inFlight = pass(runs, now)
        .then((r) => { last = r; return r; })
        .finally(() => { inFlight = null; });
      return inFlight;
    },
    /** What the last pass found, for /api/reruns/given-up. */
    status() {
      return { act: Boolean(config().act), intervalMs, maxAgeMs, maxAttempts: MAX_ATTEMPTS, last };
    },
  };
}
