// The nightly dispatcher's report (scripts/nightly-dispatch.sh, CI speed plan S2).
//
// The dispatcher starts each nightly suite with `gh workflow run` in its slot
// between 00:30 and 04:00 Eastern and logs every decision. Nothing would say
// so if it stopped: a dispatch GitHub refused, a host asleep through the night,
// or a run that never got a runner all look like a quiet night. This reads the
// manifest and tonight's log lines, matches each dispatch to its run in the
// runs table (no GitHub call), and hands fleetd one alert row per entry that:
//   - left no record 45 minutes after its slot (the dispatcher did not run);
//   - failed all its attempts, or was recorded missed (its slot passed after
//     the cutoff);
//   - was dispatched, but two hours later has no run, or its run is still
//     queued.
// A night's alerts close at midnight Eastern, when the next night begins.

import { existsSync, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs';

export const DEFAULTS = {
  // How long after its slot an entry may go without any record.
  recordGraceMs: 45 * 60 * 1000,
  // How long after the dispatch its run must have started.
  startWithinMs: 2 * 60 * 60 * 1000,
  attempts: 3,
  // Only the log's tail is read: one night is ~20 lines.
  tailBytes: 256 * 1024,
};

const EAST = 'America/New_York';
const QUEUED = new Set(['queued', 'waiting', 'pending', 'requested']);

// The Eastern calendar date and the epoch of an Eastern wall-clock time on it.
const dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: EAST, year: 'numeric', month: '2-digit', day: '2-digit' });
export function easternDate(ms) {
  return dateFmt.format(new Date(ms));
}
const offsetFmt = new Intl.DateTimeFormat('en-US', { timeZone: EAST, timeZoneName: 'longOffset' });
export function easternEpoch(date, hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  const guess = Date.parse(`${date}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`);
  const off = offsetFmt.formatToParts(new Date(guess)).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT-05:00';
  const mm = /GMT([+-])(\d{2}):?(\d{2})?/.exec(off);
  const offMin = mm ? (mm[1] === '-' ? -1 : 1) * (Number(mm[2]) * 60 + Number(mm[3] ?? 0)) : -300;
  return guess - offMin * 60_000;
}

/** Manifest lines → entries. Same format as the script reads. */
export function parseManifest(text) {
  const out = [];
  for (const raw of String(text ?? '').split('\n')) {
    const f = raw.replace(/#.*/, '').trim().split(/\s+/);
    if (f.length < 5 || !/^\d{1,2}:\d{2}$/.test(f[0])) continue;
    out.push({ slot: f[0], lane: f[1], repo: f[2], workflow: f[3], ref: f[4], idleHours: f[5] != null ? Number(f[5]) : 26 });
  }
  return out;
}

function readTail(path, bytes) {
  const size = statSync(path).size;
  const start = Math.max(0, size - bytes);
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(size - start);
    const n = readSync(fd, buf, 0, buf.length, start);
    const text = buf.subarray(0, n).toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    closeSync(fd);
  }
}

/**
 * Tonight's state per manifest entry, and the alert rows it raises.
 * @param {object} opts
 * @param {string} opts.manifestPath
 * @param {string} opts.logPath
 * @param {import('node:sqlite').DatabaseSync} opts.db
 */
export function nightlyReport({ manifestPath, logPath, db, now = Date.now(), ...cfg } = {}) {
  const c = { ...DEFAULTS, ...cfg };
  if (!manifestPath || !existsSync(manifestPath)) return { night: null, entries: [], alerts: [] };
  const entries = parseManifest(readFileSync(manifestPath, 'utf8'));
  // An entry is only owed a record for a slot that came after it was listed:
  // the night the manifest is installed must not alert for slots already past.
  const listedAt = statSync(manifestPath).mtimeMs;
  const night = easternDate(now);
  const lines = [];
  if (logPath && existsSync(logPath)) {
    for (const l of readTail(logPath, c.tailBytes).split('\n')) {
      if (!l.includes(`"night":"${night}"`)) continue;
      try { lines.push(JSON.parse(l)); } catch { /* a torn line */ }
    }
  }
  const findRun = db.prepare(`
    SELECT id, status, conclusion, created_at, html_url FROM runs
    WHERE repo = ? AND event = 'workflow_dispatch' AND created_at >= ?
      AND (workflow_path = ? OR workflow_path LIKE ?)
    ORDER BY created_at ASC LIMIT 1`);

  const alerts = [];
  const out = [];
  for (const e of entries) {
    const slotAt = easternEpoch(night, e.slot);
    const mine = lines.filter((l) => l.repo === e.repo && l.workflow === e.workflow);
    const last = mine[mine.length - 1] ?? null;
    const row = { ...e, slotAt, result: last?.result ?? null, at: last ? last.ts * 1000 : null, run: null, problem: null };
    const name = `${e.repo.split('/').pop()} ${e.workflow}`;
    const key = `nightly:${e.repo}:${e.workflow}`;
    const slotText = `${e.slot} Eastern`;
    if (!last) {
      if (now - slotAt > c.recordGraceMs && slotAt > listedAt) {
        row.problem = 'no-record';
        alerts.push({ key, rule: 'nightly-dispatch', severity: 'warning',
          title: `Nightly not dispatched: ${name}`,
          body: `Its slot was ${slotText} and the dispatcher has left no record for it tonight. Is the LaunchAgent `
            + 'com.addisdev.nightly-dispatch loaded on the host? `scripts/nightly-dispatch.sh --plan` shows tonight; '
            + '`--check` tests the gh login. The suite still runs from its cron, late.' });
      }
    } else if (last.result === 'missed' || (last.result === 'failed' && mine.filter((l) => l.result === 'failed').length >= c.attempts)) {
      row.problem = last.result;
      alerts.push({ key, rule: 'nightly-dispatch', severity: 'warning',
        title: `Nightly not dispatched: ${name}`,
        body: `${last.result === 'missed' ? 'Its slot passed while the dispatcher was not running' : `GitHub refused the dispatch ${c.attempts} times`}`
          + ` (slot ${slotText}): ${last.detail || 'no detail'}. The suite still runs from its cron, late. `
          + `By hand: gh workflow run ${e.workflow} -R ${e.repo} --ref ${e.ref}` });
    } else if (last.result === 'dispatched') {
      const since = new Date(last.ts * 1000 - 2 * 60 * 1000).toISOString();
      let run = null;
      try {
        run = findRun.get(e.repo, since, `.github/workflows/${e.workflow}`, `%/${e.workflow}`) ?? null;
      } catch { run = null; }
      row.run = run;
      const late = now - last.ts * 1000 > c.startWithinMs;
      if (late && (!run || QUEUED.has(run.status))) {
        row.problem = run ? 'queued' : 'no-run';
        alerts.push({ key, rule: 'nightly-dispatch', severity: 'warning',
          title: run ? `Nightly still queued 2 h after dispatch: ${name}` : `Nightly dispatched but no run: ${name}`,
          body: run
            ? `Dispatched at ${new Date(last.ts * 1000).toISOString().slice(11, 16)}Z; run ${run.id} is ${run.status}. `
              + `cockpit why ${e.repo.split('/').pop()} says why it is waiting. ${run.html_url ?? ''}`
            : `Dispatched at ${new Date(last.ts * 1000).toISOString().slice(11, 16)}Z (${last.detail || 'gh accepted it'}), `
              + 'and no workflow_dispatch run of it has appeared in two hours. Check the Actions tab of the repo.' });
      }
    }
    out.push(row);
  }
  return { night, entries: out, alerts };
}
