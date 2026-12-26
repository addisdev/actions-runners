#!/usr/bin/env node
// What will the collector cost when there are more repositories and more CI? One pretend hour against a pretend GitHub,
// with the real client and the real event feed, and no request leaves this Mac.
//
//   node dashboard/scripts/rehearse-growth.mjs [--repos 56] [--jobs 600] [--times 4] [--lost 0.01]
//
// --jobs is CI jobs in the hour, --lost the share of events that never arrive. It prints counted calls (what GitHub
// charges) and requests, polling and with events, at today's size and at `--times` it. Exit 1 when the larger size with
// events passes half of what an App of that size may spend, or when the collector ends the hour with a wrong picture.
import { GitHub, filterActiveRuns, mergeRunPages } from '../lib/github.js';
import { HookFeed } from '../lib/hook-feed.js';

const TICK = 45_000; const HOUR = 3_600_000;
function random(seed) { let a = seed; return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
/** An App's calls an hour: 5,000, and 50 more for each repository past 20, to 12,500. */
export const appLimit = (repos) => Math.min(12_500, 5000 + 50 * Math.max(0, repos - 20));

export async function rehearse({ repos, jobs, events, lost = 0.01, seed = 7 }) {
  const rnd = random(seed); const start = Math.ceil(Date.now() / HOUR) * HOUR; let now = start;
  const names = Array.from({ length: repos }, (_, i) => `o/r${i}`); const runs = new Map(names.map((n) => [n, []])); const inbox = []; let ids = 0; let lostEvents = 0;
  // Runs of one to six jobs. Most of the work is in a fifth of the repositories, as it is here.
  const plan = [];
  for (let left = jobs; left > 0;) {
    const n = Math.min(left, 1 + Math.floor(rnd() * 6)); left -= n; const repo = names[Math.floor(rnd() * (rnd() < 0.7 ? Math.max(1, repos / 5) : repos))];
    const run = { id: ++ids, repo, run_attempt: 1, status: 'queued', updated_at: '', jobs: [] }; const at = start + rnd() * (HOUR - 5 * 60_000); plan.push({ at, do: () => { runs.get(repo).unshift(run); touch(run, 'queued'); } });
    let end = at;
    for (let k = 0; k < n; k++) {
      const job = { id: ++ids, run_id: run.id, run_attempt: 1, status: 'queued', steps: 0 }; const s = at + 5_000 + rnd() * 90_000; const e = s + 30_000 + rnd() * 600_000; end = Math.max(end, e);
      plan.push({ at: at + 1, do: () => { run.jobs.push(job); tell(repo, 'workflow_job', job); } }, { at: s, do: () => { job.status = 'in_progress'; tell(repo, 'workflow_job', job); if (run.status === 'queued') touch(run, 'in_progress'); } }, { at: e, do: () => { job.status = 'completed'; tell(repo, 'workflow_job', job); } });
      for (let t = s + 40_000; t < e; t += 40_000) plan.push({ at: t, do: () => { job.steps++; } }); // a step ends: GitHub sends no event for it
    }
    plan.push({ at: end + 1000, do: () => touch(run, 'completed') });
  }
  plan.sort((a, b) => a.at - b.at);
  const tell = (repo, event, obj) => { if (rnd() < lost) { lostEvents++; return; } const { jobs: _, ...o } = obj; inbox.push({ at: now + 1500, event, payload: { repository: { full_name: repo }, [event]: { ...o } } }); };
  function touch(run, status) { run.status = status; run.updated_at = new Date(now).toISOString(); tell(run.repo, 'workflow_run', run); }

  const answer = (url) => {
    const u = new URL(url); const [, , o, r, , kind, id] = u.pathname.split('/'); const repo = `${o}/${r}`; const list = runs.get(repo); const bare = ({ jobs: _, ...x }) => x;
    if (kind === 'runners') return { runners: [{ name: `${r}-1`, busy: list.some((x) => x.jobs.some((j) => j.status === 'in_progress')) }] };
    if (id) return { total_count: list.find((x) => x.id === Number(id)).jobs.length, jobs: list.find((x) => x.id === Number(id)).jobs };
    const st = u.searchParams.get('status'); return { workflow_runs: list.filter((x) => !st || x.status === st).slice(0, Number(u.searchParams.get('per_page'))).map(bare) };
  };
  const real = { fetch: globalThis.fetch, now: Date.now }; let counted = 0; let requests = 0; let slowest = 0;
  globalThis.fetch = async (url, { headers }) => {
    requests++; const body = JSON.stringify(answer(url)); const etag = `"${Buffer.from(body).toString('base64url')}"`; const same = headers['If-None-Match'] === etag; if (!same) counted++;
    return new Response(same ? null : body, { status: same ? 304 : 200, headers: { etag } });
  };
  Date.now = () => now;
  const gh = new GitHub({}); gh.token = 'pretend'; const feed = new HookFeed({ now: () => now, covered: () => true, random: rnd }); let picture = new Map(); let warm = null;
  const advance = (to) => { while (plan.length && plan[0].at <= to) { now = Math.max(now, plan[0].at); plan.shift().do(); } now = to; while (events && inbox.length && inbox[0].at <= now) { const e = inbox.shift(); feed.deliver({ id: `d${++ids}`, ...e }); } };
  try {
    for (let t = start; t <= start + HOUR + 11 * 60_000; t += TICK) {
      advance(t); if (events) feed.beat({ id: 'door' }); picture = new Map();
      for (const repo of names) {
        const due = feed.due(repo); const askedAt = now + 1; const list = due.runs ? feed.sawRuns(repo, mergeRunPages([await gh.runs(repo), await gh.activeRuns(repo)]), askedAt) : feed.runs(repo);
        if (due.runners) feed.sawRunners(repo, await gh.runners(repo), askedAt);
        for (const run of filterActiveRuns(list)) { const js = feed.jobs(run) ?? feed.sawJobs(repo, run, await gh.jobsForRun(repo, run.id), askedAt); picture.set(run.id, js.length); }
      }
      feed.trim(names, new Set(picture.keys())); if (warm === null) warm = counted; if (t <= start + HOUR) slowest = counted;
    }
  } finally { globalThis.fetch = real.fetch; Date.now = real.now; }
  // Everything has ended by now, or is still running on both sides.
  const truth = new Set([...runs.values()].flat().filter((x) => x.status !== 'completed').map((x) => x.id)); const wrong = [...truth].filter((id) => !picture.has(id)).length + [...picture.keys()].filter((id) => !truth.has(id)).length;
  return { repos, jobs, events, counted: slowest - warm, requests, limit: appLimit(repos), lostEvents, doubts: feed.counts.doubts, wrong };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const opt = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : Number(process.argv[i + 1]); };
  const repos = opt('repos', 56); const jobs = opt('jobs', 600); const times = opt('times', 4); const lost = opt('lost', 0.01); const rows = [];
  for (const [k, events] of [[1, false], [1, true], [times, false], [times, true]]) rows.push(await rehearse({ repos: Math.round(repos * k), jobs: Math.round(jobs * k), events, lost }));
  for (const r of rows) console.log(`${String(r.repos).padStart(4)} repos ${String(r.jobs).padStart(5)} jobs  ${r.events ? 'events ' : 'polling'}  counted ${String(r.counted).padStart(6)} of ${r.limit}   requests ${String(r.requests).padStart(7)}   events lost ${r.lostEvents}   doubted ${r.doubts}   wrong at the end ${r.wrong}`);
  const last = rows.at(-1); process.exitCode = last.counted > last.limit / 2 || last.wrong ? 1 : 0;
}
