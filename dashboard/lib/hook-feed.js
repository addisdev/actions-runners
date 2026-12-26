// What GitHub tells us, instead of us asking.
//
// The fast loop used to ask every repository five questions a tick: about 34,000
// requests an hour for 280 jobs an hour, growing with every repository. A GitHub
// App's webhook says the same as it happens, and its `workflow_run` and
// `workflow_job` events carry the very objects the API would have returned.
//
// An event can be lost: GitHub does not send a failed delivery again. So this is
// a copy that is kept right, not a record that is trusted. Every repository is
// still asked in full every `fullMs` or sooner, and at once after any time the
// door could not be reached. Each of those answers is also a check: a change that
// no event told of counts against the events, and when that is more than the odd
// lost one, or when none has arrived yet, everything is due and the collector
// polls exactly as it did before.
import { createHmac, timingSafeEqual } from 'node:crypto';

/** GitHub's signature over the raw body. Always compares, so its time says nothing. */
export function signatureOk(secret, raw, header) {
  if (!secret) return false;
  const want = Buffer.from(`sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`);
  const got = Buffer.from(String(header ?? ''));
  return got.length === want.length && timingSafeEqual(got, want);
}
export const sign = (secret, raw) => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;

// GitHub's API can be some seconds behind its own events: an answer asked for just after a run ended may still call it
// running. So an event this recent is weighed against the answer instead of being replaced by it.
const LAG_MS = 15_000;
// A change this old that no event told of is a missed event, not a late one.
const MISSED_MS = 60_000;
const CHECK_MS = 10 * 60_000;
const DOUBT_MS = 15 * 60_000;
const RANK = { completed: 3, in_progress: 2 };
const rank = (x) => RANK[x?.status] ?? 1;
// The collector's own runs (lib/state.js shapeRun) say `runAttempt`, GitHub's say `run_attempt`.
const attemptOf = (run) => run.run_attempt ?? run.runAttempt ?? null;

/** Of two copies of one run or job, the later. Events arrive out of order: attempt first, then how far it got, then time. */
export function later(a, b) {
  if (!a) return b;
  if (!b) return a;
  const by = (b.run_attempt ?? 0) - (a.run_attempt ?? 0) || rank(b) - rank(a)
    || (Date.parse(b.updated_at ?? b.completed_at ?? b.started_at) || 0) - (Date.parse(a.updated_at ?? a.completed_at ?? a.started_at) || 0);
  return by > 0 ? b : a;
}

const stamp = (job) => Date.parse(job.completed_at ?? job.started_at ?? job.created_at);
const key = (repo) => String(repo).toLowerCase(); // GitHub's names are the same in any case, a folder's may differ

export class HookFeed {
  /**
   * `covered(repo)`: does GitHub send events for it? A repository it says no to is always asked, until an event names it.
   * `random` spreads the full asks, so that some of them happen every minute.
   */
  constructor({ now = Date.now, covered = () => false, random = Math.random, fullMs = 10 * 60_000, runnersMs = 2 * 60_000, jobsMs = 5 * 60_000, staleMs = 3 * 60_000 } = {}) {
    Object.assign(this, { now, covered, random, fullMs, runnersMs, jobsMs, staleMs });
    this.repos = new Map(); // name -> { runs: Map id -> { run, at }, runsAt, fullAt, runners, runnersAt, again, eventAt }
    this.jobsByRun = new Map(); // run id -> { repo, attempt, at, jobs: Map id -> { job, at } }
    // In both, `at` is when an event last spoke of it, 0 for never: what a poll said is not news.
    this.heard = new WeakMap(); // job -> when an event or an answer said so
    this.seen = new Map(); // delivery -> when
    this.door = null; // { id, at, since }: the last word from the door, and since when it has worked without a break
    this.provedAt = null; // the first event since then: the door can work while GitHub sends nothing to it
    this.checks = []; // { at, missed }: changes a full answer showed, and whether an event had told of them
    this.doubtUntil = 0;
    this.counts = { applied: 0, repeats: 0, ignored: 0, missed: 0, doubts: 0, lastEventAt: null };
  }

  /**
   * The door says its public address reached it. A new door, or one not heard
   * from for a while, may have missed events: everything before now is suspect.
   */
  beat({ id }) {
    const t = this.now();
    const same = this.door?.id === id && t - this.door.at <= this.staleMs;
    this.door = { id, at: t, since: same ? this.door.since : t };
    if (!same) { this.provedAt = null; this.checks = []; }
  }

  get healthy() { return Boolean(this.door) && this.now() - this.door.at <= this.staleMs && this.provedAt !== null; }
  /** Nothing asked before this can be relied on. */
  get since() { return Math.max(this.door?.since ?? Infinity, this.provedAt ?? Infinity); }

  repo(name) {
    let r = this.repos.get(key(name));
    if (!r) this.repos.set(key(name), r = { runs: new Map(), runsAt: 0, fullAt: 0, runners: null, runnersAt: 0, again: false, eventAt: 0 });
    return r;
  }

  /** One verified event. `id` must be something the signature covers, or a copy of an old event passes as a new one. */
  deliver({ id, event, payload }) {
    const t = this.now();
    if (this.seen.has(id)) { this.counts.repeats++; return 'repeat'; }
    this.seen.set(id, t);
    for (const [k, at] of this.seen) { if (this.seen.size <= 5000 && t - at < 3_600_000) break; this.seen.delete(k); }
    const name = payload?.repository?.full_name;
    const run = event === 'workflow_run' ? payload?.workflow_run : null;
    const job = event === 'workflow_job' ? payload?.workflow_job : null;
    if (!name || !(run?.id || (job?.id && job.run_id))) { this.counts.ignored++; return 'ignored'; }
    const r = this.repo(name);
    // About a run GitHub's own later answer did not have: over long ago, or a copy of an old event.
    if (!r.runs.has(run?.id ?? job.run_id) && (run ? Date.parse(run.updated_at) : stamp(job)) < r.runsAt - LAG_MS) { this.counts.ignored++; return 'old'; }
    if (run) r.runs.set(run.id, { run: later(r.runs.get(run.id)?.run, run), at: t });
    else this.applyJob(r, key(name), job, t);
    r.eventAt = t; this.counts.applied++; this.counts.lastEventAt = t;
    if (this.provedAt === null && t >= this.doubtUntil) this.provedAt = t;
    return 'applied';
  }

  applyJob(r, repo, job, t) {
    const attempt = job.run_attempt ?? 1;
    let j = this.jobsByRun.get(job.run_id);
    if (!j || attempt > j.attempt) this.jobsByRun.set(job.run_id, j = { repo, attempt, at: 0, jobs: new Map() });
    if (attempt === j.attempt) {
      const now = later(j.jobs.get(job.id)?.job, job);
      j.jobs.set(job.id, { job: now, at: t }); this.heard.set(now, t);
    }
    // The run's own event can come after its first job's: ask rather than guess.
    if (!r.runs.has(job.run_id)) r.again = true;
  }

  /** Does GitHub send events for it? Not when the App is not installed there, nor under the old name of a renamed one. */
  hears(repo) { return this.covered(repo) || this.repo(repo).eventAt >= this.since; }

  /** What has to be asked about this repository now. All of it unless events are known to work, and to cover it. */
  due(repo) {
    const r = this.repo(repo); const t = this.now(); const { since } = this;
    if (!this.healthy || !this.hears(repo)) return { runs: true, runners: true };
    return {
      runs: r.again || r.runsAt <= since || t >= r.fullAt,
      runners: !r.runners || r.runnersAt <= since || t - r.runnersAt >= this.runnersMs,
    };
  }

  /** What GitHub answered to a question asked at `askedAt`. Events that came in since, or just before, may be newer than the answer. */
  sawRuns(repo, list, askedAt) {
    const r = this.repo(repo); const next = new Map(); const fresh = askedAt - LAG_MS;
    if (this.hears(repo)) this.check(r, list, askedAt);
    for (const run of list) {
      const old = r.runs.get(run.id);
      // An event that said "completed" is final for its attempt, however far behind the answer is.
      const weigh = old?.at && (old.at >= fresh || old.run.status === 'completed');
      next.set(run.id, { run: weigh ? later(run, old.run) : run, at: old?.at ?? 0 });
    }
    for (const [id, x] of r.runs) if (x.at >= fresh && !next.has(id)) next.set(id, x);
    Object.assign(r, { runs: next, runsAt: askedAt, fullAt: askedAt + this.fullMs * (0.5 + this.random() / 2), again: false });
    return this.runs(repo);
  }

  /**
   * Did events tell of what this answer shows? The door's own knock proves only that it can be reached. A webhook that is
   * switched off, has another secret or is blocked on the way looks the same from here, until GitHub says something new.
   */
  check(r, list, askedAt) {
    if (!this.healthy || r.runsAt <= this.since) return;
    for (const run of list) {
      const at = Date.parse(run.updated_at); if (!(at > r.runsAt && at < askedAt - MISSED_MS)) continue;
      const old = r.runs.get(run.id)?.run; const ahead = (run.run_attempt ?? 0) - (old?.run_attempt ?? 0) || rank(run) - rank(old);
      this.checks.push({ at: askedAt, missed: !old || ahead > 0 }); if (!old || ahead > 0) this.counts.missed++;
    }
    this.checks = this.checks.filter((c) => c.at > askedAt - CHECK_MS);
    const missed = this.checks.filter((c) => c.missed).length; const told = this.checks.length - missed;
    if (told ? missed >= 3 && missed / this.checks.length > 0.2 : missed) {
      this.provedAt = null; this.checks = []; this.doubtUntil = askedAt + DOUBT_MS; this.counts.doubts++;
    }
  }

  sawRunners(repo, list, askedAt) { Object.assign(this.repo(repo), { runners: list, runnersAt: askedAt }); return this.runners(repo); }

  runs(repo) { return [...this.repo(repo).runs.values()].map((x) => x.run); }

  /** GitHub sends no event for a runner, so who is busy is its last answer and what jobs have said since. */
  runners(repo) {
    const { runners, runnersAt } = this.repo(repo); if (!runners) return [];
    const fresh = runnersAt - LAG_MS; const said = new Map();
    for (const j of this.jobsByRun.values()) {
      if (j.repo !== key(repo)) continue;
      for (const { job, at } of j.jobs.values()) {
        if (!job.runner_name) continue;
        const s = said.get(job.runner_name) ?? {}; said.set(job.runner_name, s);
        if (job.status === 'in_progress') { s.has = true; s.took ||= at >= fresh; }
        // By when the job ended, not when we heard: the last job's end can arrive after the next one's start.
        else if (job.status === 'completed') s.left ||= at >= fresh && Date.parse(job.completed_at) >= fresh;
      }
    }
    return runners.map((x) => { const s = said.get(x.name) ?? {}; return { ...x, busy: s.took ? true : s.left && !s.has ? false : x.busy }; });
  }

  /** A run's jobs, or null when GitHub has to be asked: never asked in full, or too long ago for its steps. */
  jobs(run) {
    const j = this.jobsByRun.get(run.id);
    if (!this.healthy || !j || j.at <= this.since || j.attempt !== (attemptOf(run) ?? j.attempt)) return null;
    if (this.now() - j.at >= this.jobsMs) return null;
    return [...j.jobs.values()].map((x) => x.job);
  }
  sawJobs(repo, run, list, askedAt) {
    const old = this.jobsByRun.get(run.id); const attempt = Math.max(0, ...list.map((x) => x.run_attempt ?? 1)) || (attemptOf(run) ?? 1);
    for (const job of list) this.heard.set(job, askedAt);
    if (old && old.attempt > attempt) return list; // a re-run began while we asked
    const jobs = new Map(list.map((job) => [job.id, { job, at: 0 }]));
    if (old?.attempt === attempt) {
      for (const [id, x] of old.jobs) {
        const got = jobs.get(id)?.job;
        if (x.at && (x.at >= askedAt - LAG_MS || (got && x.job.status === 'completed'))) jobs.set(id, { job: later(got, x.job), at: x.at });
      }
    }
    this.jobsByRun.set(run.id, { repo: key(repo), attempt, at: askedAt, jobs });
    return [...jobs.values()].map((x) => x.job);
  }
  /** When this very copy of a job was true: a copy handed out again is no newer for it. */
  heardAt(job) { return this.heard.get(job) ?? this.now(); }

  /** Forget repositories no longer watched and runs that are over: called once a tick. */
  trim(repos, activeIds) {
    const keep = new Set(repos.map(key)); const t = this.now();
    for (const k of this.repos.keys()) if (!keep.has(k)) this.repos.delete(k);
    for (const [id, j] of this.jobsByRun) {
      const last = Math.max(j.at, ...[...j.jobs.values()].map((x) => x.at));
      if (!activeIds.has(id) && t - last > this.fullMs) this.jobsByRun.delete(id);
    }
  }
  /** Start over: an event came by that was not kept. */
  clear() { this.repos.clear(); this.jobsByRun.clear(); }

  report() {
    return { healthy: this.healthy, doorAt: this.door?.at ?? null, since: this.healthy ? this.since : null, doubtUntil: this.doubtUntil > this.now() ? this.doubtUntil : null, ...this.counts, repos: this.repos.size, runs: this.jobsByRun.size };
  }
}
