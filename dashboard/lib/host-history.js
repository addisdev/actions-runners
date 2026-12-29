// Each host's vitals by day: `cockpit hosts --history N`.
//
// An agent host's rows are its heartbeats (host_heartbeats, about one every 30
// seconds). The coordinator sends itself none: its rows are host_samples, one a
// minute. A host that was the coordinator for part of the window has both.
//
// Swap in use is shown, but it is not a pressure signal: macOS leaves pages in
// swap long after the pressure that put them there. Free memory and swap-ins per
// second are. A heartbeat stored before the swap columns existed, or sent by an
// agent that lacks the value, has NULL there and counts only toward the rest;
// `swapSamples` says how many rows of the day had the swap-in rate.
import { percentile } from './long-running.js';

export const HISTORY_MAX_DAYS = 90;

// The daemon's own calendar day.
function dayOf(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const round = (v, digits = 1) => (v == null ? null : Math.round(v * 10 ** digits) / 10 ** digits);

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ days?: number, now?: number }} [opts] - `days` calendar days, today included
 */
export function hostHistory(db, { days = 7, now = Date.now() } = {}) {
  const n = Math.min(Math.max(Math.trunc(Number(days)) || 7, 1), HISTORY_MAX_DAYS);
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (n - 1));
  const since = start.getTime();

  const groups = new Map(); // host -> day -> values
  const add = (host, r) => {
    if (!groups.has(host)) groups.set(host, new Map());
    const byDay = groups.get(host);
    const day = dayOf(r.ts);
    if (!byDay.has(day)) byDay.set(day, { samples: 0, free: [], swapins: [], swap: [], disk: [], busy: [] });
    const g = byDay.get(day);
    g.samples++;
    if (r.free != null) g.free.push(r.free);
    if (r.swapins != null) g.swapins.push(r.swapins);
    if (r.swap != null) g.swap.push(r.swap);
    if (r.disk != null) g.disk.push(r.disk);
    if (r.busy != null) g.busy.push(r.busy);
  };

  // One host at a time: the table's key is (host_id, ts), so each is a range read.
  const beats = db.prepare(`
    SELECT ts, mem_free_pct AS free, swapins_per_sec AS swapins, swap_used_mb AS swap,
           disk_free_gb AS disk, busy_count AS busy
    FROM host_heartbeats WHERE host_id = ? AND ts >= ? AND ts <= ?`);
  for (const { host_id: host } of db.prepare('SELECT host_id FROM hosts').all()) {
    for (const r of beats.iterate(host, since, now)) add(host, r);
  }
  for (const r of db.prepare(`
    SELECT ts, host_id, mem_free_pct AS free, swapins_per_sec AS swapins, swap_used_mb AS swap,
           disk_free_gb AS disk, busy_runners AS busy
    FROM host_samples WHERE ts >= ? AND ts <= ? AND host_id IS NOT NULL`).iterate(since, now)) add(r.host_id, r);

  const at = (values, p, digits) => round(percentile(values.sort((a, b) => a - b), p), digits);
  return {
    days: n,
    since,
    until: now,
    hosts: [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([id, byDay]) => ({
      id,
      days: [...byDay].sort(([a], [b]) => a.localeCompare(b)).map(([day, g]) => ({
        day,
        samples: g.samples,
        memFreePctP10: at(g.free, 10),
        swapSamples: g.swapins.length,
        swapinsPerSecP50: at(g.swapins, 50),
        swapinsPerSecP90: at(g.swapins, 90),
        swapUsedMbP50: at(g.swap, 50, 0),
        diskFreeGbP10: at(g.disk, 10),
        busyAvg: g.busy.length ? round(g.busy.reduce((a, b) => a + b, 0) / g.busy.length) : null,
      })),
    })),
  };
}
