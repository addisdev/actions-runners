// Job steps, as GitHub lists them inside a run's job list.
//
// The `steps` table used to be filled by the backfill alone, which only fetches
// runs that have no job rows at all. The fast loop stores nearly every job
// first, so on forge on 2026-12-01 "Set up runner" existed for 1,337 of 38,820
// jobs in two weeks (CI speed plan S3), and a job's work time could not be told
// from its wait for an admission slot: the hook holds a job inside that step,
// and GitHub counts the hold in the job's duration.
//
// Every job list the collector already fetches carries each job's steps, so
// recording them costs no GitHub call. The live paths (fast loop, settle,
// failure pass) keep only the runner's own two setup steps; the backfill keeps
// every step, as it always has. Two rows a job keeps the table's growth to a
// few thousand rows a day on a database nothing prunes.

export const SETUP_STEPS = new Set(['Set up job', 'Set up runner']);

export const UPSERT_STEP_SQL = `
  INSERT INTO steps (job_id, number, name, status, conclusion, started_at, completed_at, duration_ms)
  VALUES (?,?,?,?,?,?,?,?)
  ON CONFLICT(job_id, number) DO UPDATE SET
    name=excluded.name, status=excluded.status, conclusion=excluded.conclusion,
    started_at=excluded.started_at, completed_at=excluded.completed_at,
    duration_ms=excluded.duration_ms`;

const stepMs = (s) => (s?.started_at && s?.completed_at
  ? Math.max(0, Date.parse(s.completed_at) - Date.parse(s.started_at))
  : null);

/** Write GitHub step objects for one job with a prepared UPSERT_STEP_SQL. */
export function writeSteps(stmt, jobId, steps) {
  let n = 0;
  for (const s of steps ?? []) {
    if (!s || !Number.isFinite(Number(s.number))) continue;
    stmt.run(jobId, Number(s.number), s.name ?? null, s.status ?? null, s.conclusion ?? null,
      s.started_at ?? null, s.completed_at ?? null, stepMs(s));
    n++;
  }
  return n;
}

/**
 * Records the setup steps of jobs the live collector sees. The same job is
 * seen on every fast tick while its run is active, so a step set that has not
 * changed since the last write is skipped.
 */
export class StepRecorder {
  constructor(db, { only = SETUP_STEPS, maxRemembered = 50_000 } = {}) {
    this.stmt = db.prepare(UPSERT_STEP_SQL);
    this.only = only;
    this.maxRemembered = maxRemembered;
    this.seen = new Map();
  }

  /** @returns {number} rows written */
  record(jobId, steps) {
    if (!(Number(jobId) > 0) || !Array.isArray(steps) || !steps.length) return 0;
    const picked = this.only ? steps.filter((s) => this.only.has(s?.name)) : steps;
    if (!picked.length) return 0;
    const sig = picked.map((s) => `${s.number}:${s.status}:${s.conclusion ?? ''}:${s.completed_at ?? ''}`).join('|');
    if (this.seen.get(jobId) === sig) return 0;
    if (this.seen.size >= this.maxRemembered) this.seen.clear();
    this.seen.set(jobId, sig);
    return writeSteps(this.stmt, jobId, picked);
  }
}
