// Lane pins that have rotted (CI speed plan S1, the guard).
//
// A job's admission lane comes first from FLEET_ADMIT_HEAVY_PATTERNS and
// FLEET_ADMIT_LIGHT_PATTERNS, and a pattern wins over the measured run time.
// That is how twelve jobs that run for under 90 seconds waited 125 hours for a
// heavy slot in two weeks of November: `*:web`, `*:test` and friends pinned
// them heavy. Patterns are fixed by hand, so they rot as jobs change. Once a
// week this reads the slot log and lists:
//   - every job admitted to the HEAVY lane whose 90th-percentile run is under
//     90 s, with at least 20 runs: add `repo:job` to FLEET_ADMIT_LIGHT_PATTERNS;
//   - every job admitted to the LIGHT lane whose median run is over 3 minutes:
//     take its `repo:job` out of FLEET_ADMIT_LIGHT_PATTERNS when a pattern put
//     it there, or pin it heavy when the history did.
// It surfaces as one alert row (rule `lane-pins`), the way every other fleet
// condition does. No GitHub call: the slot log is local.

export const DEFAULTS = {
  everyMs: 7 * 86_400_000,
  windowDays: 14,
  minRuns: 20,
  heavyP90MaxS: 90,
  lightMedianMinS: 180,
};

const META_KEY = 'lane_pins.last';

function pct(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

const short = (repo) => String(repo ?? '').split('/').pop();

/**
 * What the slot log says about each job's lane over the window.
 * @returns {{ checkedAt: number, windowDays: number, heavyShort: object[], lightLong: object[] }}
 */
export function lanePinFindings(db, opts = {}) {
  const c = { ...DEFAULTS, ...opts };
  const now = opts.now ?? Date.now();
  const since = now - c.windowDays * 86_400_000;
  // The lane a job was admitted to and why (pattern, history, ...): released
  // lines carry the lane but not its source.
  const admitted = db.prepare(`
    SELECT repo, job, lane, lane_source AS source, COUNT(*) AS n FROM admission_events_dedup
    WHERE event = 'admitted' AND ts >= ? AND lane IN ('heavy', 'light') AND repo IS NOT NULL AND job IS NOT NULL
    GROUP BY repo, job, lane, lane_source`).all(since);
  const sourceOf = new Map();
  for (const r of admitted) {
    const key = `${r.repo}\u0000${r.job}\u0000${r.lane}`;
    const prev = sourceOf.get(key);
    if (!prev || r.n > prev.n) sourceOf.set(key, { source: r.source ?? null, n: r.n });
  }
  const released = db.prepare(`
    SELECT repo, job, lane, ran_s FROM admission_events_dedup
    WHERE event = 'released' AND ts >= ? AND lane IN ('heavy', 'light')
      AND repo IS NOT NULL AND job IS NOT NULL AND ran_s IS NOT NULL`).all(since);
  const runs = new Map();
  for (const r of released) {
    const key = `${r.repo}\u0000${r.job}\u0000${r.lane}`;
    if (!runs.has(key)) runs.set(key, []);
    runs.get(key).push(Math.max(0, Number(r.ran_s) || 0));
  }
  const heavyShort = [];
  const lightLong = [];
  for (const [key, list] of runs) {
    if (list.length < c.minRuns) continue;
    const [repo, job, lane] = key.split('\u0000');
    list.sort((a, b) => a - b);
    const p50 = pct(list, 50);
    const p90 = pct(list, 90);
    const source = sourceOf.get(key)?.source ?? null;
    const row = { repo, job, pattern: `${short(repo)}:${job}`, n: list.length, p50S: p50, p90S: p90, source };
    if (lane === 'heavy' && p90 < c.heavyP90MaxS) heavyShort.push(row);
    if (lane === 'light' && p50 > c.lightMedianMinS) lightLong.push(row);
  }
  heavyShort.sort((a, b) => b.n - a.n);
  lightLong.sort((a, b) => b.p50S - a.p50S);
  return { checkedAt: now, windowDays: c.windowDays, heavyShort, lightLong };
}

/** The alert the findings raise, or null when the pins are clean. */
export function lanePinAlert(result) {
  if (!result) return null;
  const { heavyShort = [], lightLong = [] } = result;
  if (!heavyShort.length && !lightLong.length) return null;
  const fmt = (s) => (s == null ? '?' : s >= 120 ? `${Math.round(s / 6) / 10} min` : `${Math.round(s)} s`);
  const parts = [];
  if (heavyShort.length) {
    parts.push(`Heavy, but 90% of runs finish under 90 s. Add to FLEET_ADMIT_LIGHT_PATTERNS:\n`
      + `  ${heavyShort.map((r) => r.pattern).join(' ')}\n`
      + heavyShort.map((r) => `  · ${r.pattern}: p90 ${fmt(r.p90S)}, ${r.n} runs, heavy by ${r.source ?? 'unknown'}`
        + (r.source === 'pattern' ? ' (a heavy pattern pins it: an exact light entry beats a heavy wildcard, not an exact heavy entry)' : '')).join('\n'));
  }
  if (lightLong.length) {
    parts.push(`Light, but the median run is over 3 minutes. ${lightLong.some((r) => r.source === 'pattern') ? 'Remove from FLEET_ADMIT_LIGHT_PATTERNS' : 'Pin heavy'}:\n`
      + lightLong.map((r) => `  · ${r.pattern}: median ${fmt(r.p50S)}, ${r.n} runs, light by ${r.source ?? 'unknown'}`
        + (r.source === 'pattern' ? ' (remove its light pattern)' : ' (add to FLEET_ADMIT_HEAVY_PATTERNS)')).join('\n'));
  }
  const n = heavyShort.length + lightLong.length;
  return {
    key: 'lanes:pins',
    rule: 'lane-pins',
    severity: 'info',
    title: `${n} job${n === 1 ? '' : 's'} in the wrong admission lane`,
    body: `${parts.join('\n\n')}\n\nFrom the slot log, last ${result.windowDays} days, checked `
      + `${new Date(result.checkedAt).toISOString().slice(0, 10)}. Edit fleet.env on each host, then `
      + '`./dashboard/fleetctl.sh install`; keep a dated backup.',
  };
}

/**
 * Runs the check once a week and remembers the answer across restarts.
 */
export function createLanePinCheck({ db, warn = () => {}, ...opts } = {}) {
  const c = { ...DEFAULTS, ...opts };
  const get = db.prepare('SELECT value FROM meta WHERE key = ?');
  const set = db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  let last = null;
  try { last = JSON.parse(get.get(META_KEY)?.value ?? 'null'); } catch { last = null; }
  return {
    /** The newest result, running the check first when a week has passed. */
    current(now = Date.now()) {
      if (!last || now - (Number(last.checkedAt) || 0) >= c.everyMs) {
        try {
          last = lanePinFindings(db, { ...c, now });
          set.run(META_KEY, JSON.stringify(last));
        } catch (err) {
          warn('lane pins:', err.message);
        }
      }
      return last;
    },
    /** Run it now, whatever the date (the API's ?refresh=1). */
    refresh(now = Date.now()) {
      last = null;
      return this.current(now);
    },
  };
}
