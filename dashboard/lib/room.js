// How many more repositories GitHub's hourly allowance has room for.
//
// Every repository the daemon follows costs calls, so the allowance is a limit
// on how many there can be. This keeps how full each rate window of the last
// day got and turns the busiest one into one number: the repositories that
// still fit at today's calls per repository before that hour would reach
// TARGET. It is an estimate: a repository with a lot of CI costs more than the
// average one.

const DAY_MS = 24 * 60 * 60_000;
// Two answers about one window can differ by a second in its reset time (lib/github.js).
const SAME_RESET_MS = 5_000;
// Past this share an ordinary bad day can run the hour out.
export const TARGET = 0.6;
// Fewer than this is worth a warning while there is still time to act.
export const FEW = 20;
const MANY = 999;

/** What GitHub gives an App installation: 50 calls more for each repository past 20, up to 12,500 an hour. */
const PER_REPO = 50;
const APP_BASE = 5_000;
const APP_TOP = 12_500;

/** The hours kept so far with the live windows folded in: the most used in each, none older than a day. */
export function remember(kept, windows, now = Date.now()) {
  const hours = (Array.isArray(kept) ? kept : [])
    .filter((h) => ['resetAt', 'limit', 'used'].every((k) => Number.isFinite(h?.[k])) && h.resetAt > now - DAY_MS)
    .map((h) => ({ ...h }));
  for (const w of windows) {
    if (!(w.limit > 0) || !Number.isFinite(w.remaining)) continue;
    const used = w.limit - w.remaining; const who = w.who === 'app' ? 'app' : 'login';
    const same = hours.find((h) => h.who === who && Math.abs(h.resetAt - w.resetAt) <= SAME_RESET_MS);
    if (same) { same.used = Math.max(same.used, used); same.limit = w.limit; } else hours.push({ who, resetAt: w.resetAt, limit: w.limit, used });
  }
  return hours.sort((a, b) => a.resetAt - b.resetAt);
}

const limitWith = (who, limit, more) => (who === 'app' && limit > APP_BASE ? Math.max(limit, Math.min(APP_TOP, limit + PER_REPO * more)) : limit);

/**
 * One check for checks.json, or null when nothing can be said yet.
 * @param {Array} hours from remember()
 * @param {{ who: 'app'|'login', repos: number, now?: number }} opts whose allowance the daemon reads with now, and how many repositories it follows
 */
export function room(hours, { who, repos, now = Date.now() }) {
  const mine = hours.filter((h) => h.who === who);
  if (!mine.length || !(repos > 0)) return null;
  const top = mine.reduce((a, b) => (b.used / b.limit > a.used / a.limit ? b : a));
  const each = top.used / repos;
  const fits = (more) => (repos + more) * each <= TARGET * limitWith(who, top.limit, more);
  let fit = 0;
  while (fit <= MANY && fits(fit + 1)) fit++;
  const ranOut = mine.filter((h) => h.used >= h.limit).length;
  const n = (x) => x.toLocaleString('en-US');
  const pct = Math.round((top.used / top.limit) * 100);
  // Windows overlap, so the time covered is counted from the first one's start.
  const from = Math.min(...mine.map((h) => h.resetAt)) - 60 * 60_000;
  const covered = Math.min(24, Math.max(1, Math.round((now - from) / 3_600_000)));
  return {
    state: ranOut ? 'failed' : fit < FEW ? 'warn' : 'ok',
    at: new Date(now).toISOString(),
    detail: `${fit > MANY ? `More than ${MANY}` : `About ${n(fit)}`} more repositories fit. The busiest hour of the last ${covered} used ${pct}% of ${who === 'app' ? "the App's" : "the login's"} `
      + `${n(top.limit)} GitHub calls for ${n(repos)} repositories; this counts up to ${TARGET * 100}%.${ranOut ? ` ${ranOut} hour${ranOut > 1 ? 's' : ''} ran out.` : ''}`,
    fit: Math.min(fit, MANY), share: Math.round((top.used / top.limit) * 1000) / 1000, repos, limit: top.limit, hours: covered,
  };
}
