// GitHub API access.
//
// Two things here are not obvious and are the reason this is a module rather
// than a couple of fetch calls.
//
// 1. AUTH. `gh` on the runner host keeps its token in the login keychain, which
//    a non-login session cannot read — `gh auth status` reports an invalid
//    token over SSH while working fine in the GUI session. LaunchAgents *do*
//    get keychain access, which is why health.sh works from launchd. So the
//    token is resolved once at startup by shelling out to `gh auth token`, and
//    everything after that is plain fetch. One subprocess per process lifetime
//    instead of one per API call.
//
// 2. ETAGS. The fast loop polls every repo every 15s. A conditional request
//    that comes back 304 does not count against the 5000/hr limit, so the ETag
//    cache is what makes a 15-second cadence affordable at all. Without it the
//    idle fleet alone would burn most of the hourly budget doing nothing.
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const API = 'https://api.github.com';

// Statuses that mean "try again", not "something is wrong with your request".
const TRANSIENT_STATUS = new Set([500, 502, 503, 504]);
const RETRY_BACKOFF_MS = [300, 900];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A run's job list, 100 a page: 10 pages is a 1,000-job matrix, far past any
// run this fleet has had, and a bound on what one bad answer can cost.
export const JOB_PAGES_MAX = 10;

// Workflow-run statuses that mean work is still live on GitHub's side. Kept as
// a set so fleetd can filter consistently and tests can assert without HTTP.
export const ACTIVE_RUN_STATUSES = new Set([
  'queued',
  'in_progress',
  'waiting',
  'pending',
  'requested',
]);

/** @param {string|null|undefined} status */
export function isActiveRunStatus(status) {
  return ACTIVE_RUN_STATUSES.has(String(status ?? '').toLowerCase());
}

/**
 * @param {object[]} runs
 * @returns {object[]}
 */
export function filterActiveRuns(runs) {
  return (runs ?? []).filter((r) => isActiveRunStatus(r.status));
}

/**
 * Of two copies of one workflow run, the one describing its latest attempt.
 * A re-run keeps the run id, so two pages fetched in one tick can disagree:
 * on jot-ios PR #181 (2026-10-11) a failed attempt and its in-progress re-run
 * were the same id. Higher `run_attempt` wins, then the later `updated_at`;
 * on a tie, `a` (the copy already held).
 *
 * @param {object} a
 * @param {object} b
 * @returns {object}
 */
export function newerRun(a, b) {
  if (!a) return b;
  if (!b) return a;
  const aa = a.run_attempt ?? 0, ba = b.run_attempt ?? 0;
  if (aa !== ba) return ba > aa ? b : a;
  return (Date.parse(b.updated_at) || 0) > (Date.parse(a.updated_at) || 0) ? b : a;
}

/**
 * Merge paginated workflow-run pages, deduping by run id (latest attempt wins).
 *
 * @param {object[][]} pages
 * @returns {object[]}
 */
export function mergeRunPages(pages) {
  const byId = new Map();
  for (const page of pages ?? []) {
    for (const run of page ?? []) {
      if (run?.id != null) byId.set(run.id, newerRun(byId.get(run.id), run));
    }
  }
  return [...byId.values()];
}

/**
 * Build the REST paths used to collect every queued and in-progress run for one
 * repo. Split by status because GitHub paginates per query and a single
 * `per_page=12` slice is how older collector ticks missed deep queues.
 *
 * @param {string} repo
 * @param {{ perPage?: number, maxPages?: number, statuses?: string[] }} [opts]
 * @returns {{ path: string, status: string }[]}
 */
export function activeRunQueryPaths(repo, { perPage = 100, maxPages = 5, statuses = null } = {}) {
  const wanted = statuses ?? ['queued', 'in_progress', 'waiting'];
  const paths = [];
  for (const status of wanted) {
    for (let page = 1; page <= maxPages; page++) {
      paths.push({
        status,
        path: `repos/${repo}/actions/runs?status=${status}&per_page=${perPage}&page=${page}`,
      });
    }
  }
  return paths;
}

const SECONDARY_BACKOFF_MS = 60_000;
const SECONDARY_BACKOFF_MAX_MS = 15 * 60_000;

/**
 * When to try GitHub again after a rate-limit response. GitHub's guidance:
 * honour Retry-After; wait for the reset only when the primary allowance is
 * spent; otherwise it is the secondary (burst) limit, so wait at least a minute,
 * longer if it keeps happening. Waiting for the reset on every 429 took the
 * dashboard off GitHub for up to an hour with 4,995 of 5,000 calls left
 * (2026-10-14).
 */
export function rateLimitBackoffUntil({ now, retryAfterS, remaining, resetAt, strikes = 0 }) {
  if (Number.isFinite(retryAfterS) && retryAfterS > 0) return now + retryAfterS * 1000;
  if (remaining === 0 && resetAt > now) return resetAt;
  return now + Math.min(SECONDARY_BACKOFF_MS * 2 ** strikes, SECONDARY_BACKOFF_MAX_MS);
}

/**
 * How long the fast loop should wait, given what is left of the hourly allowance.
 *
 * The allowance belongs to the login, not to this daemon: every agent, session
 * and script on it shares the 5,000. When the account ran out 15 minutes before
 * each reset (2026-11-02), this loop spent most of those 15 minutes failing and
 * everything else on the login stalled with it. So it gives way once the
 * remaining share of the allowance falls well behind the remaining share of the
 * window. 0 means no opinion: use the normal cadence.
 */
//
// That alone was not enough. With CI busy, every active-run list changes between
// 15-second polls, so ETags save little and this daemon alone spent 4,600 to
// 5,400 counted calls an hour (2026-11-12: 3,790 in the 19:00 hour despite 11
// minutes of backoff, 2,345 of them active-run lists), running the login out
// twice in a day. Giving way at half the allowance left came too late: by then the
// sessions and agents on the login had nothing. So it also keeps to its own
// share (`share` of `limit`, FLEET_GITHUB_SHARE): `ownSpent` is what this daemon
// spent in the window (GitHub.windows), paced the same way, window by window.
export function budgetCadenceMs({ remaining, limit, resetAt, now = Date.now(), ownSpent, share } = {}) {
  if (remaining == null || !limit || !resetAt || resetAt <= now) return 0;
  const windowLeft = Math.min(1, (resetAt - now) / 3_600_000);
  const pace = (remaining / limit) / windowLeft;
  let ms = 0;
  if (pace < 0.25) ms = 120_000;
  else if (pace < 0.5) ms = 60_000;
  if (Number.isFinite(ownSpent) && share > 0 && share < 1) {
    const ownLeft = Math.max(0, 1 - ownSpent / (limit * share));
    const ownPace = ownLeft / windowLeft;
    if (ownLeft === 0) ms = Math.max(ms, 120_000);
    else if (ownPace < 0.5) ms = Math.max(ms, 60_000);
    else if (ownPace < 1) ms = Math.max(ms, 30_000);
  }
  return ms;
}

/** The endpoint family a request belongs to, for counting what a window spent. */
export function endpointClass(path) {
  const p = String(path).replace(/^https:\/\/api\.github\.com/, '').replace(/^\//, '');
  if (/\/actions\/runners/.test(p)) return 'runners';
  if (/\/actions\/runs\/\d+\/jobs/.test(p)) return 'run-jobs';
  if (/\/actions\/runs\/\d+/.test(p)) return 'run';
  if (/\/actions\/runs\?.*status=/.test(p)) return 'runs-active';
  if (/\/actions\/runs/.test(p)) return 'runs';
  if (/\/actions\/jobs\//.test(p)) return 'job';
  if (/\/check-runs\/\d+\/annotations/.test(p)) return 'annotations';
  if (/\/(check-runs|status)(\?|$)|\/pulls\/|\/git\/ref\/|\/commits\//.test(p)) return 'checks';
  if (/\/actions\/workflows|\/contents\//.test(p)) return 'workflows';
  if (/^(user|installation)\/repos/.test(p)) return 'roster';
  if (/billing/.test(p)) return 'billing';
  return 'other';
}

// How many ETag'd responses are kept, newest-used first out last. One fast
// tick touches about two per repo plus one per active run's job list, and the
// slow loop the workflow files (730 on forge): a couple of thousand at most.
// There was no bound at all, and every finished run's job list stayed for good:
// on forge on 2026-12-13 the cache held 32,363 responses, 537 MB on disk, which
// took 26 s to read at start, could no longer be written ("Invalid string
// length" since 12-10), and held fleetd at a 2.8 GB footprint under memory
// pressure, its garbage collector alone 7.6 s of every busy five minutes.
export const ETAG_CACHE_MAX = 3000;

// Two identities, two allowances (lib/app-token.js): `app` when a GitHub App is
// set up, `login` for the person whose `gh` this is. Billing belongs to a person
// and an App cannot read it, so those few calls a day stay on the login.
const LOGIN_ONLY = /(^|\/)settings\/billing\//;
// How long the login stands in after the App itself failed (no token, a refused
// one, a suspended installation), and after it was refused one repository or one
// kind of call there.
const APP_RETRY_MS = 5 * 60_000;
const APP_REFUSED_MS = 60 * 60_000;
const APP_SUSPENDED = /installation has been suspended/i;

/** One kind of call: method and path without the repository, ids or query. */
const callKind = (method, path) => `${method} ${String(path).replace(/^https:\/\/api\.github\.com\//, '').replace(/^\//, '')
  .split('?')[0].replace(/^repos\/[^/]+\/[^/]+/, 'repos/:repo').replace(/\/\d+/g, '/:n')}`;
/** The repository a path is about, as one spelling; null for a path about none. */
const repoIn = (path) => /(?:^|\/)repos\/([^/?]+\/[^/?]+)/.exec(path)?.[1].toLowerCase() ?? null;

const ACCEPT = 'application/vnd.github+json';

/**
 * The ETag GitHub gives a body when this login header asks for it.
 *
 * GitHub mixes the Authorization header into the ETag, so a new token makes every
 * remembered ETag wrong at once. An App's token is new every hour: about 3,000
 * remembered answers would be paid for again each hour, close to half of what the
 * App has. The formula is not documented (found by bored-engineer in
 * github-conditional-http-transport), so it is never trusted: an answer's own ETag
 * has to match it when the answer arrives, or that answer keeps the ETag it came
 * with. Checked on 2026-12-25: it holds for runs, jobs, runners, check runs, pulls,
 * refs and labels; `contents` has its own ETag, which no token changes.
 */
export function etagFor(authorization, body) {
  return `"${createHash('sha256').update(`${ACCEPT}:${authorization}:`).update(body).digest('hex')}"`;
}
const sealOf = (authorization) => createHash('sha256').update(`seal:${authorization}`).digest('hex').slice(0, 16);

const RATE_WINDOW_MS = 3_600_000;
// One window's reset time can differ by a second between answers (2026-12-25:
// 1798180521 and 1798180522 for the same one).
const SAME_RESET_MS = 5_000;
// Answers to calls sent just before a reset still carry the old window for a
// second or so. It stays open this long for them, so they are counted in it
// instead of opening it again (2026-12-25: one reset logged 90 closing lines).
const LATE_ANSWER_MS = 15_000;

// What everything else on the login spent in a window: GitHub's own count less
// this daemon's. Never below 0: a call can be counted here before it is there.
const othersSpent = (w) => Math.max(0, w.limit - w.remaining - w.spent);

/** One line for the log when a window ends, so who spent it can be read back later. */
export function windowSummary(w) {
  return `github: ${w.who ? `${w.who} ` : ''}window to ${new Date(w.resetAt).toISOString()} closed, ${w.limit - w.remaining} of ${w.limit} used: `
    + `${w.spent} by this daemon, ${othersSpent(w)} by the rest of the ${w.who ?? 'login'}`;
}

/**
 * The rate windows GitHub's answers belong to, each with what is left of it and
 * what this process spent in it.
 *
 * There is more than one at a time. On 2026-12-25 the same login had two 5,000
 * allowances under the one resource name `core`, each with its own reset: the
 * Actions calls, check runs and commit statuses in one, and pulls, labels, the
 * roster and `rate_limit` itself in the other. That is how `gh api rate_limit`
 * could say 3,656 left while an Actions call got a 403 with 0 left. Keeping one
 * window and starting it over whenever the reset changed lost the count every
 * few seconds (it read 1 after 220 calls), so this daemon never paced itself to
 * its share, and `remaining` was whichever allowance had answered last. Which
 * call counts against which is GitHub's business and is not fixed by path, so it
 * is read from each answer and nothing here assumes it.
 */
export class RateWindows {
  /** @param {{ onClose?: (w: object) => void }} [opts] told each window once it has reset */
  constructor({ onClose = null } = {}) {
    this.list = [];
    this.onClose = onClose;
  }

  /** One answer's headers. Returns its window, or null for an answer without any. */
  seen(headers, { free = false, who, now = Date.now() } = {}) {
    if (headers.get('x-ratelimit-remaining') == null) return null;
    const remaining = Number(headers.get('x-ratelimit-remaining'));
    const limit = Number(headers.get('x-ratelimit-limit'));
    const resetAt = Number(headers.get('x-ratelimit-reset')) * 1000;
    if (!Number.isFinite(remaining) || !(resetAt > 0)) return null;
    const over = (x) => x.resetAt + LATE_ANSWER_MS <= now;
    const closed = this.list.filter(over);
    this.list = this.list.filter((x) => !over(x));
    for (const c of closed) this.onClose?.(c);
    let w = this.list.find((x) => x.who === who && Math.abs(x.resetAt - resetAt) <= SAME_RESET_MS);
    if (!w) {
      w = { resetAt, limit, remaining, spent: 0, ...(who && { who }) };
      // Later than that, the answer still gets its window, but the list does not.
      if (!over(w)) this.list.push(w);
    }
    // Answers to parallel calls arrive out of order, and what is left of one
    // window only ever goes down.
    w.remaining = Math.min(w.remaining, remaining);
    w.limit = limit;
    if (!free) w.spent++;
    return w;
  }

  /** The windows that have not reset yet. */
  live(now = Date.now()) {
    return this.list.filter((w) => w.resetAt > now);
  }

  /** The live windows as /api/state shows them: `others` is what the rest of the login spent. */
  report(now = Date.now()) {
    return this.live(now).map((w) => ({ ...w, others: othersSpent(w) }));
  }

  /** The window with least left, the one a careful caller goes by; null when none is known. */
  tightest(who, now = Date.now()) {
    return this.live(now).filter((w) => w.who === who).reduce((a, b) => (a && a.remaining <= b.remaining ? a : b), null);
  }

  /** Windows kept from before a restart, so a restart does not forget the spend. */
  restore(kept, now = Date.now()) {
    if (!Array.isArray(kept)) return;
    for (const k of kept) {
      const ok = ['resetAt', 'limit', 'remaining', 'spent'].every((f) => Number.isFinite(k?.[f]));
      if (!ok || k.resetAt <= now || k.resetAt > now + RATE_WINDOW_MS + SAME_RESET_MS) continue;
      const who = k.who === 'app' ? 'app' : undefined;
      if (this.list.some((w) => w.who === who && Math.abs(w.resetAt - k.resetAt) <= SAME_RESET_MS)) continue;
      this.list.push({ resetAt: k.resetAt, limit: k.limit, remaining: k.remaining, spent: k.spent, ...(who && { who }) });
    }
  }
}

// How long a repository's new address is used before its old name is tried again:
// somebody may have given the old name to another repository since.
const MOVED_MS = 6 * 60 * 60_000;
const REPO_PATH = /^https:\/\/api\.github\.com\/repos\/([^/?]+\/[^/?]+)/;

export class GitHub {
  constructor({ log, cacheMax = ETAG_CACHE_MAX, app = null, watchOwners = [] }) {
    // Organizations whose public repositories are read beside the owner's, and never served runners.
    this.watchOwners = watchOwners;
    this.watched = new Map(); // organization -> its repositories, as last listed
    this.token = null; // the login's
    this.log = log;
    this.app = app; // lib/app-token.js, or null
    this.appFailedUntil = 0;
    this.notForApp = new Map(); // a repository, or a kind of call in one -> when to try the App again
    this.appSaw = new Set(); // repositories that have answered the App, so a 404 there is a real one
    this.installedOn = null; // the repositories the App is installed on, lower case, once listed
    this.cacheMax = cacheMax;
    // Both in least-recently-used order: a hit or a store moves its URL to the
    // end, and the front is evicted past cacheMax.
    this.etags = new Map();
    this.cache = new Map();
    // Which login header a remembered ETag was made for, when etagFor holds for it.
    this.seals = new Map();
    // Apart, or a login that others have emptied would stop the App as well.
    this.backoff = { login: 0, app: 0 };
    this.strikes = { login: 0, app: 0 };
    // Counter only. There is deliberately no shared `lastError` field: the fast
    // loop fans out across every repo at once, so a single mutable "last error"
    // is written by whichever request happened to finish last. Errors are thrown
    // and the caller aggregates them per tick.
    this.transientRetries = 0;
    this.moved = new Map(); // a renamed repository's old name -> { to: its lasting address, until }
    // By hour of the clock, so "what did this daemon spend" needs no log. A 304
    // costs nothing, which is why it is counted apart from what does.
    this.usage = { hour: null, previous: null };
    // Counted calls in each of GitHub's rate windows (x-ratelimit-reset), which
    // are not the clock hour: what cadenceMs paces this daemon's own share by.
    this.windows = new RateWindows({ onClose: (w) => this.log?.(windowSummary(w)) });
  }

  // The identity nearly every call goes out under.
  get who() { return this.app && Date.now() >= this.appFailedUntil ? 'app' : 'login'; }
  get backoffUntil() { return this.backoff[this.who]; }
  set backoffUntil(t) { this.backoff[this.who] = t; }
  get rateStrikes() { return this.strikes[this.who]; }

  // The allowance to go by before spending more: the tightest of the live windows.
  get rate() {
    const { remaining = null, limit = null, resetAt = null } = this.windows.tightest(this.windowTag()) ?? {};
    return { remaining, limit, resetAt };
  }

  // The same window with this daemon's own spend, for /api/state.
  get window() {
    const { resetAt = null, spent = 0 } = this.windows.tightest(this.windowTag()) ?? {};
    return { resetAt, spent };
  }

  windowTag(who = this.who) { return who === 'app' ? 'app' : undefined; }

  /** How long the fast loop should wait: the slowest answer any live window gives. */
  cadenceMs({ share, appShare = share, now = Date.now() } = {}) {
    const tag = this.windowTag();
    return Math.max(0, ...this.windows.live(now).filter((w) => w.who === tag).map((w) =>
      budgetCadenceMs({ ...w, now, ownSpent: w.spent, share: tag ? appShare : share })));
  }

  count(path, status) {
    const hour = new Date().toISOString().slice(0, 13);
    if (this.usage.hour?.at !== hour) {
      this.usage = { hour: { at: hour, spent: 0, free: 0, byClass: {} }, previous: this.usage.hour };
    }
    const u = this.usage.hour;
    const row = (u.byClass[endpointClass(path)] ??= { spent: 0, free: 0 });
    if (status === 304) { u.free++; row.free++; } else { u.spent++; row.spent++; }
  }

  // The ETag cache, for keeping across a restart. A conditional request is free
  // only while this process remembers the ETag and the body it stands for, so a
  // restart used to re-download everything once: 531 workflow files plus every
  // repo's runs, runners and jobs, about 800 counted calls. Four restarts in an
  // afternoon (2026-11-24, the coordinator move) ran the login out on their own.
  // A kept entry can never be wrong: GitHub still checks the ETag, and a changed
  // resource comes back 200 with the new body.
  remember(url, etag, data, seal = null) {
    this.etags.delete(url);
    this.cache.delete(url);
    this.etags.set(url, etag);
    this.cache.set(url, data);
    if (seal) this.seals.set(url, seal); else this.seals.delete(url);
    while (this.etags.size > this.cacheMax) {
      const oldest = this.etags.keys().next().value;
      this.etags.delete(oldest);
      this.cache.delete(oldest);
      this.seals.delete(oldest);
    }
  }

  // The ETag to ask with. Made again from the body when the token has changed
  // since (etagFor); as it came when it can't be.
  priorEtag(url, authorization) {
    const seal = this.seals.get(url);
    const now = seal && sealOf(authorization);
    if (seal && seal !== now) {
      this.etags.set(url, etagFor(authorization, JSON.stringify(this.cache.get(url))));
      this.seals.set(url, now);
    }
    return this.etags.get(url);
  }

  // A 304 is a use: the entry moves to the back of the eviction order.
  touch(url) {
    const etag = this.etags.get(url);
    if (etag === undefined) return;
    this.remember(url, etag, this.cache.get(url), this.seals.get(url));
  }

  exportCache() {
    const entries = [];
    for (const [url, etag] of this.etags) {
      if (this.cache.has(url)) entries.push([url, etag, this.cache.get(url), ...(this.seals.has(url) ? [this.seals.get(url)] : [])]);
    }
    return { version: 1, savedAt: Date.now(), windows: this.windows.live().map((w) => ({ ...w })), entries };
  }

  importCache(saved) {
    if (saved?.version !== 1 || !Array.isArray(saved.entries)) return 0;
    this.windows.restore(saved.windows);
    // The file is in use order, oldest first, so only its newest cacheMax are
    // read: a file from before the bound (forge's held 32,363) shrinks to
    // that on the next save.
    const entries = saved.entries.slice(-this.cacheMax);
    // What this process fetched itself is newer than anything on disk, so the
    // file's entries go in front of it.
    const fetched = [...this.etags].map(([url, etag]) => [url, etag, this.cache.get(url), this.seals.get(url)]);
    const fetchedUrls = new Set(this.etags.keys());
    this.etags.clear();
    this.cache.clear();
    this.seals.clear();
    let n = 0;
    for (const e of entries) {
      if (!Array.isArray(e) || typeof e[0] !== 'string' || typeof e[1] !== 'string') continue;
      if (fetchedUrls.has(e[0])) continue;
      this.remember(e[0], e[1], e[2], typeof e[3] === 'string' ? e[3] : null);
      n++;
    }
    for (const e of fetched) this.remember(...e);
    return n;
  }

  // Who a call goes out as, and with what. The login stands in whenever the App
  // can't: a wrong key or a missing permission must not blind the dashboard.
  async authFor(path, method = 'GET', as = null) {
    const now = Date.now(); const repo = repoIn(path);
    const shut = (k) => this.notForApp.get(k) > now;
    if (as !== 'login' && this.who === 'app' && !LOGIN_ONLY.test(path) && !shut(repo) && !shut(`${callKind(method, path)} ${repo}`)) {
      try {
        const token = await this.app.token();
        this.tokenSource = 'app';
        return { who: 'app', token };
      } catch (err) {
        this.appFailed(`no token from the GitHub App (${err.message})`);
      }
    }
    if (!this.token) await this.resolveToken();
    if (this.who === 'login') this.tokenSource = this.loginSource;
    return { who: 'login', token: this.token };
  }

  appFailed(why) {
    if (Date.now() >= this.appFailedUntil) this.log?.(`WARN github: ${why}; using the login for ${APP_RETRY_MS / 60_000} min`);
    this.appFailedUntil = Date.now() + APP_RETRY_MS;
  }

  // The App was refused, for something other than its allowance. Who should ask
  // again: 'app' with a new token, 'login', or null when the refusal stands. Every
  // one of these answers means nothing was done, so a POST may be sent again too.
  afterRefusal({ who, token, method, path, status, body = '', retried }) {
    if (who !== 'app') return null;
    const repo = repoIn(path); const kind = callKind(method, path);
    if (status === 401) {
      // One token GitHub no longer takes, or a key it no longer takes at all: a
      // new token tells which.
      this.app.drop(token);
      if (!retried) return 'app';
      this.appFailed('GitHub refuses a new token of the App (401)');
      return 'login';
    }
    if (status === 403) {
      if (APP_SUSPENDED.test(body)) { this.appFailed('the App is suspended'); return 'login'; }
      if (![...this.notForApp.keys()].some((k) => k?.startsWith(`${kind} `))) this.log?.(`WARN github: the App may not ${kind}; using the login for it`);
      this.notForApp.set(`${kind} ${repo}`, Date.now() + APP_REFUSED_MS);
      return 'login';
    }
    // A private repository the App is not installed on answers 404 to everything.
    return status === 404 && repo && !this.appSaw.has(repo) ? 'login' : null;
  }

  // The login got an answer where the App got 404: the App is not installed there.
  outsideApp(path) {
    const repo = repoIn(path);
    if (!(this.notForApp.get(repo) > Date.now())) this.log?.(`WARN github: the App cannot see ${repo}; using the login for it`);
    this.notForApp.set(repo, Date.now() + APP_REFUSED_MS);
  }

  async resolveToken() {
    const fromEnv = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    if (fromEnv) {
      this.token = fromEnv.trim();
      this.tokenSource = this.loginSource = 'env';
      return this.token;
    }
    try {
      // PATH is set explicitly in the LaunchAgent; if gh is missing this throws
      // and the message below is the one that actually helps.
      const { stdout } = await execFileAsync('gh', ['auth', 'token'], { timeout: 15000 });
      this.token = stdout.trim();
      this.tokenSource = this.loginSource = 'gh-keychain';
      return this.token;
    } catch (err) {
      throw new Error(
        'could not obtain a GitHub token. `gh auth token` failed: ' +
          (err.stderr || err.message).trim() +
          '\nThis is expected over SSH — gh keeps its token in the login keychain. ' +
          'Run under launchd (which has keychain access), or set GH_TOKEN.'
      );
    }
  }

  // A repository that was renamed answers its old name with a redirect, and a
  // redirect is never a free 304: with the runner folders still named the old way,
  // each unchanged answer cost a call, some 400 an hour for one repository, and
  // fetch() followed it so quietly that nothing here counted it (2026-12-26). So the
  // redirect is taken once, counted, and the new address asked from then on.
  async follow(url, headers, path, who) {
    const old = REPO_PATH.exec(url)?.[1].toLowerCase(); const known = this.moved.get(old);
    const at = known?.until > Date.now() ? url.replace(REPO_PATH, known.to) : url;
    const res = await fetch(at, { headers, redirect: 'manual', signal: AbortSignal.timeout(20000) });
    const to = res.status >= 301 && res.status <= 308 && res.status !== 304 ? res.headers.get('location') : null;
    if (!to) return res;
    this.count(path, res.status);
    this.windows.seen(res.headers, { who: this.windowTag(who) });
    const next = new URL(to, at); const lasting = /^https:\/\/api\.github\.com\/repositories\/\d+/.exec(next.href)?.[0];
    if (old && lasting && (res.status === 301 || res.status === 308)) {
      if (!known) this.log?.(`github: ${old} has another name now; asking for it at ${lasting.replace(`${API}/`, '')}`);
      this.moved.set(old, { to: lasting, until: Date.now() + MOVED_MS });
    }
    // The login goes to GitHub's API and nowhere else.
    const { Authorization, ...rest } = headers;
    return fetch(next, { headers: next.origin === API ? headers : rest, signal: AbortSignal.timeout(20000) });
  }

  // Returns { data, notModified, status }. `data` is the cached body on a 304,
  // so callers never have to care which one they got.
  //
  // Transient failures are retried here rather than surfaced. GitHub returns
  // 503 "No server is currently available to service your request" now and
  // then, and the correct response to it is to resubmit — its own error text
  // says so. Reporting a one-off blip as a dashboard error just trains people
  // to ignore the error line.
  //
  // 429 and rate-limit 403s are deliberately NOT retried: they need backoff on a
  // timescale of minutes (rateLimitBackoffUntil), and retrying immediately makes
  // it worse.
  async get(path, { etag = true, attempts = 3, as = null, retried = false } = {}) {
    const { who, token } = await this.authFor(path, 'GET', as);
    const refused = (status, body) => this.afterRefusal({ who, token, method: 'GET', path, status, body, retried });
    const askAgain = (next) => this.get(path, { etag, attempts, as: next === 'login' ? 'login' : null, retried: true });
    if (Date.now() < this.backoff[who]) {
      throw Object.assign(
        new Error(`${path}: GitHub rate-limit backoff until ${new Date(this.backoff[who]).toISOString()}`),
        { status: 429, rateLimited: true }
      );
    }

    const url = path.startsWith('http') ? path : `${API}/${path.replace(/^\//, '')}`;
    const headers = {
      Accept: ACCEPT,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'fleet-dashboard',
      Authorization: `Bearer ${token}`,
    };
    const prior = etag ? this.priorEtag(url, headers.Authorization) : null;
    if (prior) headers['If-None-Match'] = prior;

    let lastProblem = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (attempt > 1) {
        this.transientRetries++;
        await sleep(RETRY_BACKOFF_MS[attempt - 2] ?? 900);
      }

      let res;
      try {
        res = await this.follow(url, headers, path, who);
      } catch (err) {
        // A timeout or a dropped connection is exactly as transient as a 503.
        lastProblem = new Error(`${path}: ${err.message}`);
        continue;
      }

      this.count(path, res.status);
      // This answer's own window. Not `this.rate`: by the time a refused call's
      // body is read, another answer may have changed that.
      const window = this.windows.seen(res.headers, { free: res.status === 304, who: this.windowTag(who) });

      if (who === 'app' && (res.ok || res.status === 304)) this.appSaw.add(repoIn(path));

      if (res.status === 304) {
        this.strikes[who] = 0;
        this.touch(url);
        return { data: this.cache.get(url), notModified: true, status: 304 };
      }

      if (res.status === 401) {
        // A rotated or expired token: drop it so the next call re-resolves rather
        // than every subsequent request failing identically until a restart.
        const next = refused(401);
        if (next) return askAgain(next);
        if (this.token === token) this.token = null;
        throw new Error(`${path}: 401 unauthorized (token dropped, will re-resolve)`);
      }

      if (res.status === 429 || res.status === 403) {
        const body = await res.text().catch(() => '');
        const retryAfterS = Number(res.headers.get('retry-after'));
        const limited = res.status === 429 || window?.remaining === 0
          || Number.isFinite(retryAfterS) && retryAfterS > 0
          || /secondary rate limit/i.test(body);
        if (!limited) {
          const next = refused(res.status, body);
          if (next) return askAgain(next);
          throw Object.assign(new Error(`${path}: ${res.status} ${body.slice(0, 200)}`), { status: res.status });
        }
        // Never sooner than what an earlier answer asked for: a minute's wait for a
        // burst used to cut short the wait for an empty window.
        const until = this.backoff[who] = Math.max(this.backoff[who], rateLimitBackoffUntil({
          now: Date.now(),
          retryAfterS,
          remaining: window?.remaining,
          resetAt: window?.resetAt ?? 0,
          strikes: this.strikes[who],
        }));
        if (window?.remaining !== 0) this.strikes[who]++;
        const message = `${path}: ${res.status} rate limited (${window?.remaining ?? '?'} of ${window?.limit ?? '?'} left); backing off until ${new Date(until).toISOString()} ${body.slice(0, 120)}`;
        this.log?.(`WARN github: ${message}`);
        throw Object.assign(new Error(message), { status: res.status, rateLimited: true, resetAt: until });
      }

      if (TRANSIENT_STATUS.has(res.status)) {
        const body = await res.text().catch(() => '');
        lastProblem = Object.assign(new Error(`${path}: ${res.status} ${body.slice(0, 160)}`),
          { status: res.status, transient: true });
        continue;
      }

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const next = refused(res.status, body);
        if (next) { const got = await askAgain(next); this.outsideApp(path); return got; }
        throw Object.assign(new Error(`${path}: ${res.status} ${body.slice(0, 200)}`), { status: res.status });
      }

      this.strikes[who] = 0;
      const data = await res.json();
      const newEtag = res.headers.get('etag');
      if (etag && newEtag) {
        const own = etagFor(headers.Authorization, JSON.stringify(data));
        this.remember(url, newEtag, data, newEtag.replace('W/', '') === own ? sealOf(headers.Authorization) : null);
      }
      return { data, notModified: false, status: res.status };
    }

    // Every attempt was transient. Now it is worth telling someone about.
    throw lastProblem ?? new Error(`${path}: failed after ${attempts} attempts`);
  }

  // Mutations. Separate from get() because these must never be retried blindly
  // and must never consult the ETag cache — a cached 304 on a POST is nonsense.
  async post(path, body, { as = null, retried = false } = {}) {
    const { who, token } = await this.authFor(path, 'POST', as);
    const url = `${API}/${path.replace(/^\//, '')}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'fleet-dashboard',
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    this.count(path, res.status);
    this.windows.seen(res.headers, { who: this.windowTag(who) });
    const text = await res.text().catch(() => '');
    // Refused before anything was done: the one case where sending it again is
    // safe. A 403 for going too fast is not one of them.
    const tooFast = res.status === 403 && (/rate limit/i.test(text) || res.headers.get('retry-after') || res.headers.get('x-ratelimit-remaining') === '0');
    const next = res.ok || tooFast ? null : this.afterRefusal({ who, token, method: 'POST', path, status: res.status, body: text, retried });
    if (next) {
      const got = await this.post(path, body, { as: next === 'login' ? 'login' : null, retried: true });
      if (res.status === 404) this.outsideApp(path);
      return got;
    }
    if (!res.ok) {
      const err = new Error(`${res.status} ${text.slice(0, 300)}`);
      err.status = res.status;
      throw err;
    }
    // Note: no retry on POST. A mutation that timed out may or may not have
    // applied, and re-running "cancel this run" or "dispatch this workflow"
    // blindly is worse than reporting the failure.
    return text ? JSON.parse(text) : null;
  }

  async runs(repo, perPage = 12) {
    const { data } = await this.get(`repos/${repo}/actions/runs?per_page=${perPage}`);
    return data?.workflow_runs ?? [];
  }

  /**
   * Paginate one status query until a short page or maxPages.
   *
   * @returns {Promise<object[]>}
   */
  async runsPaginated(repo, { status = null, perPage = 100, maxPages = 5 } = {}) {
    const out = [];
    for (let page = 1; page <= maxPages; page++) {
      const q = status ? `&status=${encodeURIComponent(status)}` : '';
      const { data } = await this.get(
        `repos/${repo}/actions/runs?per_page=${perPage}&page=${page}${q}`
      );
      const runs = data?.workflow_runs ?? [];
      out.push(...runs);
      if (runs.length < perPage) break;
    }
    return out;
  }

  /**
   * Every queued and in-progress run for a repo, paginated and deduped.
   * Suitable for fleetd's fast tick once it replaces the single-page `runs()`.
   *
   * @returns {Promise<object[]>}
   */
  async activeRuns(repo, { perPage = 100, maxPages = 5 } = {}) {
    const pages = await Promise.all(['queued', 'in_progress', 'waiting'].map((status) =>
      this.runsPaginated(repo, { status, perPage, maxPages })
    ));
    return mergeRunPages(pages);
  }

  async jobsForRun(repo, runId) {
    // Job lists change while a run is active, but GitHub changes their ETag with
    // the representation. A 304 therefore means the cached body is still the
    // current answer and saves the fleet's largest source of fast-loop calls.
    //
    // 100 a page and every page. GitHub's default page is 30, and this used to
    // ask for one: a wide run (an agents kit change is about 47 jobs) was stored
    // cut off at 30, so its repo's job-hours undercounted (CI speed plan S3).
    // A run of up to 100 jobs is still one call, and each page keeps its own ETag.
    const base = `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`;
    const { data } = await this.get(base);
    const jobs = [...(data?.jobs ?? [])];
    const total = Number(data?.total_count) || 0;
    for (let page = 2; jobs.length < total && page <= JOB_PAGES_MAX; page++) {
      const { data: more } = await this.get(`${base}&page=${page}`);
      const list = more?.jobs ?? [];
      if (!list.length) break;
      jobs.push(...list);
    }
    return jobs;
  }

  // One run by id, for a run the fast loop lost sight of (lib/settle.js) and for
  // held jobs asking whether their run ended (lib/run-status.js). The hooks ask
  // for as long as a job is held, so an unchanged answer has to be a free 304.
  async run(repo, runId) {
    const { data } = await this.get(`repos/${repo}/actions/runs/${runId}`);
    return data;
  }

  // A PR's label names, for held jobs asking whether they are a priority PR's
  // (lib/priority.js). Asked at most twice a minute per PR, and an unchanged
  // answer is a free 304.
  async issueLabels(repo, number) {
    const { data } = await this.get(`repos/${repo}/issues/${number}/labels?per_page=100`);
    return Array.isArray(data) ? data.map((l) => l?.name).filter((n) => typeof n === 'string') : [];
  }

  // One job by id. Uncached: it is asked once, about a job whose row stopped
  // moving (lib/settle.js), and the answer is final.
  async job(repo, jobId) {
    const { data } = await this.get(`repos/${repo}/actions/jobs/${jobId}`, { etag: false });
    return data;
  }

  async runners(repo) {
    const { data } = await this.get(`repos/${repo}/actions/runners?per_page=100`);
    return data?.runners ?? [];
  }

  // Short-lived registration token for one repo. Tokens expire in about an
  // hour, so this is always fetched fresh when needed rather than cached. The
  // coordinator calls this immediately before queuing a runner.register command
  // so the token is as new as possible when the agent consumes it.
  async registrationToken(repo) {
    const data = await this.post(`repos/${repo}/actions/runners/registration-token`);
    if (!data?.token) throw new Error(`registrationToken: no token in response for ${repo}`);
    return data.token;
  }

  async removalToken(repo) {
    const data = await this.post(`repos/${repo}/actions/runners/remove-token`);
    if (!data?.token) throw new Error(`removalToken: no token in response for ${repo}`);
    return data.token;
  }

  /** Is this repository only read: in an organization from FLEET_WATCH_OWNERS? */
  watchOnly(repo) {
    const owner = String(repo ?? '').split('/')[0].toLowerCase();
    return this.watchOwners.some((o) => o.toLowerCase() === owner);
  }

  // The owner's repositories, then the watched organizations'. An organization that does not
  // answer keeps the list it gave last, and never costs the owner's own.
  async ownedRepos() {
    const own = await this.accountRepos();
    for (const org of this.watchOwners) {
      try {
        const list = [];
        for (let page = 1; page <= 4; page++) {
          const { data } = await this.get(`orgs/${org}/repos?type=public&sort=pushed&per_page=100&page=${page}`);
          if (!Array.isArray(data)) break;
          list.push(...data);
          if (data.length < 100) break;
        }
        this.watched.set(org, list);
      } catch (err) {
        this.log?.(`could not list ${org}'s repositories: ${err.message}`);
      }
    }
    const seen = new Set(own.map((r) => r.full_name));
    return [...own, ...[...this.watched.values()].flat().filter((r) => !seen.has(r.full_name))];
  }

  async accountRepos() {
    const out = [];
    if ((await this.authFor('installation/repositories')).who === 'app') {
      // An App has no `user/repos`: it lists what it is installed on. Newest push first, as below.
      for (let page = 1; page <= 4; page++) {
        const { data } = await this.get(`installation/repositories?per_page=100&page=${page}`);
        const list = data?.repositories ?? [];
        out.push(...list);
        if (list.length < 100) break;
      }
      // Where GitHub's events can be relied on (lib/hook-feed.js).
      this.installedOn = new Set(out.map((r) => String(r.full_name).toLowerCase()));
      if (out.length) return out.sort((a, b) => (Date.parse(b.pushed_at) || 0) - (Date.parse(a.pushed_at) || 0));
    }
    for (let page = 1; page <= 4; page++) {
      const { data } = await this.get(
        `user/repos?affiliation=owner&sort=pushed&per_page=100&page=${page}`
      );
      if (!Array.isArray(data) || data.length === 0) break;
      out.push(...data);
      if (data.length < 100) break;
    }
    return out;
  }

  async workflowList(repo) {
    const { data } = await this.get(`repos/${repo}/actions/workflows?per_page=100`);
    return (data?.workflows ?? []).filter((w) => w.state === 'active');
  }

  // The contents API returns base64 with embedded newlines, which Buffer handles.
  //
  // `ref` matters more than it looks: with no ref this returns the default
  // branch, and GitHub runs the copy on whatever branch was pushed. On this
  // fleet the default branch is develop everywhere while main is where PRs
  // merge, so reading no ref meant linting a file that was not the one running.
  async fileContent(repo, path, ref = null) {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const { data } = await this.get(`repos/${repo}/contents/${path}${q}`);
    if (!data?.content) return null;
    return { sha: data.sha, content: Buffer.from(data.content, 'base64').toString('utf8') };
  }

  // The files (not subfolders) in one folder on one ref, with their blob shas. One call however
  // many files there are, and a free 304 while none of them changed.
  async directory(repo, path, ref = null) {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const { data } = await this.get(`repos/${repo}/contents/${path}${q}`);
    if (!Array.isArray(data)) return [];
    return data.filter((e) => e?.type !== 'dir').map((e) => ({ path: e.path, sha: e.sha }));
  }

  // Failure-level annotation messages for one job — the only place GitHub
  // records *why* a job failed. See lib/failures.js for what this is for.
  //
  // Not ETag'd: each job is fetched once, ever, and caching payloads to serve
  // 304s nobody will ask for is the same waste as in jobsFor. Returns [] rather
  // than throwing on a 404, because annotations expire with the run logs and a
  // failure old enough to have lost them is a normal state, not an error.
  async failureAnnotations(repo, jobId) {
    try {
      const { data } = await this.get(`repos/${repo}/check-runs/${jobId}/annotations`, {
        etag: false,
      });
      if (!Array.isArray(data)) return [];
      return data
        .filter((a) => a?.annotation_level === 'failure')
        .map((a) => String(a.message ?? '').trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  async workflowCount(repo) {
    const { data } = await this.get(`repos/${repo}/actions/workflows?per_page=100`);
    return (data?.workflows ?? []).filter((w) => w.state === 'active').length;
  }

  // Optional consolidated billing usage. Requires the enhanced-billing scope
  // (`admin:billing:read` in newer apps, or an enterprise PAT with billing
  // visibility). A 403 or 404 is not an error: it means the token does not have
  // the scope or the billing plan does not expose the endpoint. The caller
  // treats null as "unavailable" rather than "zero".
  //
  // Uses the newer /orgs/{org}/settings/billing/usage endpoint rather than the
  // retired product-specific /settings/billing/actions one. Falls back to user-
  // level billing if an org slug is not available.
  async billingUsage(orgOrUser) {
    try {
      // Try org first; fall back to user endpoint if 404.
      let res;
      try {
        res = await this.get(`orgs/${encodeURIComponent(orgOrUser)}/settings/billing/usage`, { etag: true });
      } catch (err) {
        if (err.status === 404) {
          res = await this.get(`users/${encodeURIComponent(orgOrUser)}/settings/billing/actions`, { etag: true });
        } else {
          throw err;
        }
      }
      if (res.notModified && res.data) return { data: res.data, cached: true };
      return { data: res.data, cached: false };
    } catch (err) {
      // 403 = no billing scope, 404 = endpoint not available on this plan.
      // Both are expected and are treated as "not available" rather than errors.
      if (err.status === 403 || err.status === 404 || err.status === 422) {
        return { data: null, unavailable: true, reason: `${err.status}` };
      }
      throw err;
    }
  }
}
