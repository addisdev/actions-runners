// How many cores this host is using, and which jobs hold its admission slots,
// once a minute. Off unless FLEET_CORE_SAMPLES=1. lib/core-budget.js turns the
// samples into cores per job class; nothing here changes what the hook admits.
//
// WHY THE WHOLE HOST AND NOT EACH JOB'S PROCESSES. A Simulator, a Gradle or a
// Kotlin daemon is not a child of the runner that uses it, so a walk down the
// runner's process tree misses most of what an iOS or Android job burns. The
// host's own counters miss nothing, and the slots say who was running.
//
// WHY os.cpus() AND NOT top. It reads the kernel's counters in the process, in
// microseconds, and they only ever add up: the difference between two reads is
// the average over the whole minute, where `top -l 2` starts a process to see
// one second of it.
//
// WHY A TABLE OF ITS OWN. host_samples is keyed by time alone and holds the
// coordinator's vitals; two hosts sampled in the same second would drop one.
import os from 'node:os';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const CORE_SAMPLE_MS = 60_000;
// What an agent keeps while its coordinator is away: two hours.
export const CORE_SAMPLE_BACKLOG = 120;

/** Busy and total CPU time so far, in ms, over every core. */
export function cpuTotals(cpus = os.cpus()) {
  let busy = 0;
  let total = 0;
  for (const { times: t } of cpus) {
    const b = t.user + t.nice + t.sys + t.irq;
    busy += b;
    total += b + t.idle;
  }
  return { busy, total, cores: cpus.length };
}

/** Cores in use between two cpuTotals(), or null when the counters went back. */
export function coresBetween(before, after) {
  const total = after.total - before.total;
  const busy = after.busy - before.busy;
  if (!(total > 0) || busy < 0 || after.cores !== before.cores) return null;
  return Math.round((busy / total) * after.cores * 100) / 100;
}

const pidAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
};

/**
 * The jobs holding a slot now, from the files hooks/common.sh writes
 * (admit_claim_slot): [["owner/repo:job", "heavy" | "light" | "simulator"]].
 * A slot whose Runner.Worker is gone is left out: the hook removes it only when
 * the next job asks. A slot with no lane counts as heavy, as in the hook.
 */
export async function readSlots(root, { alive = pidAlive } = {}) {
  const dir = join(root, '.admission', 'slots');
  let names;
  try { names = await readdir(dir); } catch { return []; }
  const slots = await Promise.all(names.map(async (name) => {
    let text;
    // Released between the listing and the read.
    try { text = await readFile(join(dir, name), 'utf8'); } catch { return null; }
    const f = Object.fromEntries(text.split('\n').filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    if (!Number(f.pid) || !alive(Number(f.pid))) return null;
    return [`${f.repo || '?'}:${f.job || '?'}`, f.lane || 'heavy'];
  }));
  return slots.filter(Boolean).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** Calls onSample once a minute, on a timer of its own that holds nothing up. */
export function startCoreSampler({ root, onSample, warn = () => {}, everyMs = CORE_SAMPLE_MS, cpu = cpuTotals }) {
  let last = { at: Date.now(), cpu: cpu() };
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const now = { at: Date.now(), cpu: cpu() };
      const coresUsed = coresBetween(last.cpu, now.cpu);
      const intervalS = (now.at - last.at) / 1000;
      last = now;
      const slots = await readSlots(root);
      if (coresUsed != null) onSample({ ts: now.at, intervalS, coresUsed, coresTotal: now.cpu.cores, slots });
    } catch (err) {
      warn('core sample:', err.message);
    } finally {
      busy = false;
    }
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

const finite = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

function valid(s) {
  return s && typeof s === 'object'
    && finite(s.ts, 1, Number.MAX_SAFE_INTEGER) && finite(s.intervalS, 0, 86_400)
    && finite(s.coresTotal, 1, 4096) && finite(s.coresUsed, 0, s.coresTotal)
    && Array.isArray(s.slots) && s.slots.length <= 256
    && s.slots.every((x) => Array.isArray(x) && x.length === 2
      && x.every((v) => typeof v === 'string' && v.length <= 300));
}

/**
 * Store samples for a host. A sample that is offered twice is kept once, and
 * one that is not a sample is dropped, so an agent can always move on.
 * @returns {number} how many were taken from the list
 */
export function storeCoreSamples(db, hostId, samples) {
  const insert = db.prepare(`
    INSERT INTO core_samples (host_id, ts, interval_s, cores_used, cores_total, slots)
    VALUES (?,?,?,?,?,?) ON CONFLICT(host_id, ts) DO NOTHING`);
  const taken = samples.slice(0, CORE_SAMPLE_BACKLOG);
  for (const s of taken) {
    if (valid(s)) insert.run(hostId, Math.round(s.ts), s.intervalS, s.coresUsed, Math.round(s.coresTotal), JSON.stringify(s.slots));
  }
  return taken.length;
}
