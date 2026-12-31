import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  decideTiers,
  queueEntries,
  tiersConfigFromEnv,
  tiersLaneCaps,
  tiersLastConfig,
  isLastBranch,
  primaryRungs,
  isSimulatorRunner,
  joinedTheLine,
  repoIn,
  DRAIN_OWNER,
  TIERS_DEFAULTS,
} from '../lib/tiers.js';

const NOW = Date.UTC(2026, 0, 5, 12, 0, 0);
const SEC = 1000;
const MIN = 60 * SEC;

const CONFIG = {
  ...TIERS_DEFAULTS,
  mode: 'enforce',
  primaryHost: 'laptop',
  standbyHosts: ['studio'],
  floorRepos: ['app-ios'],
  primaryOnlyRepos: ['app-db'],
  caps: { build: 2, simulator: 1 },
  simulatorRunners: ['*-ios', '*-ios-*'],
  // The suites below describe self-drain onto standby twins, which predates
  // parking; describe('parking') turns it on.
  park: false,
};

const BASE = ['self-hosted', 'macOS', 'ARM64'];

function runner(host, repo, n = 1, extra = {}) {
  const short = repo.split('/').pop();
  const name = `${host}-${short}${n > 1 ? `-${n}` : ''}`;
  return {
    name,
    dirName: `${short}${n > 1 ? `-${n}` : ''}`,
    repo,
    hostId: host,
    local: host === 'laptop',
    labels: [...BASE, ...(extra.labels ?? [])],
    ghStatus: 'online',
    ghUnknown: false,
    workingLocally: false,
    // A runner with a Worker is one GitHub reports busy, unless a test says
    // otherwise (a phantom Worker).
    ghBusy: Boolean(extra.workingLocally),
    drainState: null,
    drainBy: null,
    ...extra,
    ...(extra.labels ? { labels: [...BASE, ...extra.labels] } : {}),
  };
}

// The fleet in miniature: a primary runner per repo, the standby host's twins,
// a floor repo, a primary-only repo with a label the standby lacks.
function fleet(overrides = {}) {
  const list = [
    runner('laptop', 'o/app-web', 1, { labels: ['ci'] }),
    runner('laptop', 'o/app-web', 2, { labels: ['ci'] }),
    runner('laptop', 'o/app-api'),
    runner('laptop', 'o/app-ios'),
    runner('laptop', 'o/app-ios', 2),
    runner('laptop', 'o/app-db', 1, { labels: ['postgres'] }),
    runner('studio', 'o/app-web', 1, { labels: ['ci'] }),
    runner('studio', 'o/app-web', 2, { labels: ['ci'] }),
    runner('studio', 'o/app-api'),
    runner('studio', 'o/app-ios'),
  ];
  // A Worker given by an override is a job GitHub reports busy too, unless the
  // override says otherwise.
  return list.map((r) => {
    const o = overrides[r.name] ?? {};
    return { ...r, ...('workingLocally' in o && !('ghBusy' in o) ? { ghBusy: Boolean(o.workingLocally) } : {}), ...o };
  });
}

// Heartbeats are fresh relative to the step's own clock unless a test says
// otherwise.
function input(over = {}) {
  const now = over.now ?? NOW;
  return {
    config: CONFIG,
    now,
    state: null,
    primary: { id: 'laptop', lastHeartbeat: now, memPressure: 'normal', rungs: [] },
    standby: [{ id: 'studio', name: 'studio', lastHeartbeat: now - 10 * SEC, memPressure: 'normal' }],
    runners: fleet(),
    queue: [],
    ...over,
  };
}

const owned = (state = 'drained') => ({ drainState: state, drainBy: DRAIN_OWNER, ghStatus: 'offline' });
const operator = () => ({ drainState: 'drained', drainBy: null, ghStatus: 'offline' });
const names = (actions, action) => actions.filter((a) => !action || a.action === action).map((a) => a.name).sort();

// Every overflow runner drained by the controller: the resting state.
const resting = () => ({
  'studio-app-web': owned(),
  'studio-app-web-2': owned(),
  'studio-app-api': owned(),
});
const STANDBY_STATE = { overflow: 'standby', since: NOW - 30 * MIN, reason: 'quiet', pending: {} };

describe('tiersConfigFromEnv', () => {
  // The daemon reads these from the plist `fleetctl.sh install` writes, not from
  // fleet.env: one the installer leaves out does nothing on an installed daemon.
  test('the installer passes on every setting it reads, and an unset one stays the default', () => {
    const read = new Set();
    tiersConfigFromEnv(new Proxy({}, { get: (_, key) => { read.add(key); return undefined; } }));
    // fleetd rereads the hook's lanes from fleet.env on every step.
    read.delete('FLEET_ADMIT_LANES');
    assert.ok(read.has('FLEET_TIERS_MODE') && read.size > 20, [...read].join());

    const fleetctl = readFileSync(new URL('../fleetctl.sh', import.meta.url), 'utf8');
    const written = new Map([...fleetctl.matchAll(/<key>(\w+)<\/key><string>\$\{\1:-([^}]*)\}<\/string>/g)].map((m) => [m[1], m[2]]));
    assert.deepEqual([...read].filter((key) => !written.has(key)), []);
    const unset = Object.fromEntries([...read].map((key) => [key, written.get(key)]));
    assert.deepEqual(tiersConfigFromEnv(unset), tiersConfigFromEnv({}));
  });

  test('defaults to off, and an unknown mode is off', () => {
    assert.equal(tiersConfigFromEnv({}).mode, 'off');
    assert.equal(tiersConfigFromEnv({ FLEET_TIERS_MODE: 'enforec' }).mode, 'off');
    assert.equal(tiersConfigFromEnv({ FLEET_TIERS_MODE: 'Enforce' }).mode, 'enforce');
  });

  test('reads timers in seconds, lists, and the admission caps', () => {
    const c = tiersConfigFromEnv({
      FLEET_TIERS_MODE: 'observe',
      FLEET_TIERS_STANDBY_HOSTS: 'studio, other',
      FLEET_TIERS_FLOOR_REPOS: 'app-ios,o/app-tv',
      FLEET_TIERS_RESUME_AFTER_S: '45',
      FLEET_TIERS_DRAIN_AFTER_S: '300',
      FLEET_ADMIT_MAX_CONCURRENT: '2',
      FLEET_ADMIT_SIMULATOR_MAX_CONCURRENT: '1',
      FLEET_SIMULATOR_RUNNERS: '*-ios *-tvos',
    }, { localHostId: 'laptop' });
    assert.equal(c.primaryHost, 'laptop');
    assert.deepEqual(c.standbyHosts, ['studio', 'other']);
    assert.deepEqual(c.floorRepos, ['app-ios', 'o/app-tv']);
    assert.equal(c.resumeAfterBusyMs, 45_000);
    assert.equal(c.drainAfterQuietMs, 300_000);
    assert.equal(c.queueAgeMs, 120_000);
    assert.deepEqual(c.caps, { build: 2, simulator: 1 });
    assert.deepEqual(c.simulatorRunners, ['*-ios', '*-tvos']);
  });

  test('reads the self-drain hysteresis timers, defaulting to 60 s / 5 min / 10 min / 5 min', () => {
    const d = tiersConfigFromEnv({});
    assert.deepEqual([d.selfDrainAfterMs, d.selfResumeAfterMs, d.selfMinHoldMs, d.selfMinOpenMs],
      [60_000, 300_000, 600_000, 300_000]);
    const c = tiersConfigFromEnv({
      FLEET_TIERS_SELF_DRAIN_AFTER_S: '90',
      FLEET_TIERS_SELF_RESUME_AFTER_S: '120',
      FLEET_TIERS_SELF_MIN_HOLD_S: '900',
      FLEET_TIERS_SELF_MIN_OPEN_S: '0',
    });
    assert.deepEqual([c.selfDrainAfterMs, c.selfResumeAfterMs, c.selfMinHoldMs, c.selfMinOpenMs],
      [90_000, 120_000, 900_000, 0]);
  });

  test('FLEET_TIERS_*_CAP overrides the admission caps', () => {
    const c = tiersConfigFromEnv({ FLEET_ADMIT_MAX_CONCURRENT: '2', FLEET_TIERS_BUILD_CAP: '3' });
    assert.equal(c.caps.build, 3);
  });
});

describe('helpers', () => {
  test('repoIn matches a short name or the full name', () => {
    assert.ok(repoIn('o/app-ios', ['app-ios']));
    assert.ok(repoIn('o/app-ios', ['o/app-ios']));
    assert.ok(!repoIn('o/app-ios-kit', ['app-ios']));
  });

  test('isSimulatorRunner uses the hook\'s shell patterns', () => {
    const p = ['*-ios', '*-ios-*'];
    assert.ok(isSimulatorRunner('laptop-app-ios', p));
    assert.ok(isSimulatorRunner('laptop-app-ios-2', p));
    assert.ok(!isSimulatorRunner('laptop-app-iosx', p));
    assert.ok(!isSimulatorRunner('laptop-app-web', p));
  });

  test('primaryRungs keeps only the rungs about the primary', () => {
    const verdict = { open: [{ id: 'disk-floor' }, { id: 'dead-service' }, { id: 'host-down' }, { id: 'saturated' }] };
    const states = [{ hostId: 'studio', state: 'dead' }];
    assert.deepEqual(primaryRungs(verdict, states, { primaryId: 'laptop', primaryIsLocal: true, staleHostIds: ['studio'] }),
      ['disk-floor', 'saturated']);
    assert.deepEqual(primaryRungs(verdict, [{ hostId: 'laptop', state: 'offline' }], { primaryId: 'laptop', primaryIsLocal: true }),
      ['disk-floor', 'dead-service', 'saturated']);
    assert.deepEqual(primaryRungs(verdict, [], { primaryId: 'laptop', primaryIsLocal: false, staleHostIds: ['laptop'] }),
      ['host-down']);
  });

  test('a GitHub-only registration is never the primary\'s dead service, even stamped with its id', () => {
    const verdict = { open: [{ id: 'dead-service' }] };
    assert.deepEqual(primaryRungs(verdict, [{ hostId: 'laptop', state: 'offline', unattributed: true }], { primaryId: 'laptop', primaryIsLocal: true }), []);
    assert.deepEqual(primaryRungs(verdict, [{ hostId: 'laptop', state: 'dead', unattributed: false }], { primaryId: 'laptop', primaryIsLocal: true }), ['dead-service']);
  });
});

describe('overflow tier', () => {
  test('starts active when overflow runners are online, and does nothing yet', () => {
    const { decision } = decideTiers(input());
    assert.equal(decision.overflow, 'active');
    assert.deepEqual(decision.actions, []);
    assert.equal(decision.drainInMs, 10 * MIN);
  });

  test('drains overflow after ten quiet minutes, never the floor or an operator drain', () => {
    const runners = fleet({ 'studio-app-api': operator() });
    let { state } = decideTiers(input({ runners }));
    let r = decideTiers(input({ runners, state, now: NOW + 9 * MIN }));
    assert.equal(r.decision.overflow, 'active');
    assert.deepEqual(r.decision.actions, []);
    r = decideTiers(input({ runners, state: r.state, now: NOW + 10 * MIN }));
    assert.equal(r.decision.overflow, 'standby');
    assert.deepEqual(names(r.decision.actions, 'drain'), ['studio-app-web', 'studio-app-web-2']);
    assert.ok(r.decision.actions.every((a) => a.tier === 'overflow' && a.hostId === 'studio'));
  });

  test('a queued run resets the quiet timer', () => {
    let { state } = decideTiers(input());
    const queue = [{ id: 1, repo: 'o/app-web', labels: ['self-hosted', 'ci'], queuedSinceMs: 5 * SEC }];
    ({ state } = decideTiers(input({ state, queue, now: NOW + 9 * MIN })));
    const r = decideTiers(input({ state, now: NOW + 12 * MIN }));
    assert.equal(r.decision.overflow, 'active');
    assert.equal(r.decision.quietForMs, 0);
    assert.equal(r.decision.drainInMs, 10 * MIN);
  });

  test('resumes after a lane has been at cap for 60 s, only its own drains', () => {
    const runners = fleet({
      ...resting(),
      'studio-app-api': operator(),
      'laptop-app-web': { workingLocally: true },
      'laptop-app-api': { workingLocally: true },
    });
    let r = decideTiers(input({ runners, state: STANDBY_STATE }));
    assert.equal(r.decision.overflow, 'standby');
    assert.equal(r.decision.lanes.build.atCap, true);
    r = decideTiers(input({ runners, state: r.state, now: NOW + 59 * SEC }));
    assert.equal(r.decision.overflow, 'standby');
    r = decideTiers(input({ runners, state: r.state, now: NOW + 60 * SEC }));
    assert.equal(r.decision.overflow, 'active');
    assert.match(r.decision.reason, /build lane 2\/2 for 60s/);
    assert.deepEqual(names(r.decision.actions, 'resume'), ['studio-app-web', 'studio-app-web-2']);
  });

  test('held jobs count as busy: a Worker exists for them', () => {
    const runners = fleet({ ...resting(), 'laptop-app-web': { workingLocally: true }, 'laptop-app-web-2': { workingLocally: true }, 'laptop-app-api': { workingLocally: true } });
    const r = decideTiers(input({ runners, state: STANDBY_STATE }));
    assert.equal(r.decision.lanes.build.busy, 3);
  });

  test('resumes for a run queued over 2 min with no idle primary runner', () => {
    const runners = fleet({ ...resting(), 'laptop-app-web': { ghBusy: true }, 'laptop-app-web-2': { workingLocally: true } });
    const queue = [{ id: 7, repo: 'o/app-web', labels: ['self-hosted', 'ci'], queuedSinceMs: 2 * MIN + SEC }];
    const r = decideTiers(input({ runners, queue, state: STANDBY_STATE }));
    assert.equal(r.decision.overflow, 'active');
    assert.equal(r.decision.triggers[0].id, 'queue-age');
  });

  test('a queued run with an idle primary runner, or a label nobody has, does not resume', () => {
    const runners = fleet(resting());
    const queue = [
      { id: 8, repo: 'o/app-web', labels: ['ci'], queuedSinceMs: 5 * MIN },
      { id: 9, repo: 'o/app-web', labels: ['gpu'], queuedSinceMs: 5 * MIN },
    ];
    const r = decideTiers(input({ runners, queue, state: STANDBY_STATE }));
    assert.equal(r.decision.overflow, 'standby');
    assert.deepEqual(r.decision.triggers, []);
  });

  test('a run GitHub is holding (concurrency group) neither resumes nor keeps overflow online', () => {
    const runners = fleet({ ...resting(), 'laptop-app-web': { ghBusy: true }, 'laptop-app-web-2': { ghBusy: true } });
    const queue = [{ id: 11, repo: 'o/app-web', labels: ['ci'], queuedSinceMs: 10 * MIN, cause: 'concurrency-block' }];
    let r = decideTiers(input({ runners, queue, state: STANDBY_STATE }));
    assert.equal(r.decision.overflow, 'standby');
    assert.deepEqual(r.decision.triggers, []);
    r = decideTiers(input({ queue, state: { overflow: 'active', since: NOW - 20 * MIN, quietSince: NOW - 11 * MIN, pending: {} } }));
    assert.equal(r.decision.overflow, 'standby');
  });

  test('a run only the primary can serve does not resume the standby host', () => {
    const runners = fleet({ ...resting(), 'laptop-app-db': { workingLocally: true } });
    const queue = [{ id: 10, repo: 'o/app-db', labels: ['postgres'], queuedSinceMs: 5 * MIN }];
    const r = decideTiers(input({ runners, queue, state: STANDBY_STATE }));
    assert.equal(r.decision.overflow, 'standby');
  });

  for (const rung of ['disk-floor', 'dead-service', 'saturated', 'host-down']) {
    test(`resumes at once when the primary shows ${rung}`, () => {
      const r = decideTiers(input({ runners: fleet(resting()), state: STANDBY_STATE, primary: { id: 'laptop', lastHeartbeat: NOW, rungs: [rung] } }));
      assert.equal(r.decision.overflow, 'active');
      assert.equal(r.decision.triggers[0].id, `primary-${rung}`);
    });
  }

  // A host switched off has every runner drained --by=host, which the
  // controller reads as somebody else's drain.
  const hostOff = () => ({ drainState: 'drained', drainBy: 'host', ghStatus: 'offline' });

  test('an off primary wakes the overflow tier and is sent nothing itself', () => {
    const runners = fleet({
      ...resting(),
      'laptop-app-web': hostOff(), 'laptop-app-web-2': hostOff(), 'laptop-app-api': hostOff(),
      'laptop-app-ios': hostOff(), 'laptop-app-ios-2': owned(), 'laptop-app-db': hostOff(),
    });
    // Lanes free for five minutes after a long hold: the self-drained primary
    // runner is due back.
    const state = {
      ...STANDBY_STATE,
      freeSince: { build: NOW - 5 * MIN, simulator: NOW - 5 * MIN },
      shed: { build: { on: true, since: NOW - 15 * MIN }, simulator: { on: true, since: NOW - 15 * MIN } },
    };
    const r = decideTiers(input({ runners, state, primary: { id: 'laptop', lastHeartbeat: NOW, rungs: [], off: true } }));
    assert.equal(r.decision.overflow, 'active');
    assert.equal(r.decision.triggers[0].id, 'primary-off');
    assert.deepEqual(names(r.decision.actions, 'resume'), ['studio-app-api', 'studio-app-web', 'studio-app-web-2']);
    assert.ok(r.decision.actions.every((a) => a.hostId === 'studio'));
    assert.ok(r.decision.deferred.some((d) => d.name === 'laptop-app-ios-2' && /switched off/.test(d.reason)));
  });

  test('a standby host that is off is not woken and gets no resume, even of its own drains', () => {
    const r = decideTiers(input({
      runners: fleet(resting()),
      state: STANDBY_STATE,
      primary: { id: 'laptop', lastHeartbeat: NOW, rungs: ['saturated'] },
      standby: [{ id: 'studio', name: 'studio', lastHeartbeat: NOW - 10 * SEC, memPressure: 'normal', off: true }],
    }));
    assert.equal(r.decision.overflow, 'standby');
    assert.deepEqual(r.decision.actions, []);

    const active = decideTiers(input({
      runners: fleet(resting()),
      state: { overflow: 'active', since: NOW - MIN, reason: 'busy', pending: {} },
      standby: [{ id: 'studio', name: 'studio', lastHeartbeat: NOW - 10 * SEC, memPressure: 'normal', off: true }],
    }));
    assert.deepEqual(active.decision.actions, []);
    assert.deepEqual(active.decision.deferred.map((d) => d.name).sort(), ['studio-app-api', 'studio-app-web', 'studio-app-web-2']);
    assert.ok(active.decision.deferred.every((d) => /studio is switched off/.test(d.reason)));
  });

  test('resumes when the primary stops reporting or its memory pressure is critical', () => {
    let r = decideTiers(input({ runners: fleet(resting()), state: STANDBY_STATE, primary: { id: 'laptop', lastHeartbeat: NOW - 4 * MIN } }));
    assert.equal(r.decision.triggers[0].id, 'primary-down');
    r = decideTiers(input({ runners: fleet(resting()), state: STANDBY_STATE, primary: { id: 'laptop', lastHeartbeat: NOW, memPressure: 'critical' } }));
    assert.equal(r.decision.triggers[0].id, 'primary-memory-critical');
    assert.equal(r.decision.overflow, 'active');
  });

  test('never resumes onto a standby host whose memory pressure is critical, and drains it early', () => {
    const standby = [{ id: 'studio', lastHeartbeat: NOW, memPressure: 'critical' }];
    let r = decideTiers(input({ runners: fleet(resting()), standby, state: STANDBY_STATE, primary: { id: 'laptop', lastHeartbeat: NOW, rungs: ['disk-floor'] } }));
    assert.equal(r.decision.overflow, 'standby');
    assert.deepEqual(r.decision.actions, []);
    r = decideTiers(input({ standby, state: { overflow: 'active', since: NOW - MIN, pending: {} } }));
    assert.deepEqual(names(r.decision.actions, 'drain'), ['studio-app-api', 'studio-app-web', 'studio-app-web-2']);
  });

  test('a floor runner is never drained; one the controller drained comes back', () => {
    const runners = fleet({ 'studio-app-ios': owned() });
    const r = decideTiers(input({ runners, state: STANDBY_STATE }));
    assert.deepEqual(r.decision.actions.map((a) => [a.name, a.action, a.tier]).sort(),
      [['studio-app-api', 'drain', 'overflow'], ['studio-app-ios', 'resume', 'floor'], ['studio-app-web', 'drain', 'overflow'], ['studio-app-web-2', 'drain', 'overflow']]);
  });

  test('a busy overflow runner is drained gracefully (drain-runner.sh lets its job finish)', () => {
    const runners = fleet({ 'studio-app-api': { workingLocally: true } });
    const r = decideTiers(input({ runners, state: STANDBY_STATE }));
    assert.ok(names(r.decision.actions, 'drain').includes('studio-app-api'));
  });

  test('commands wait for a standby host that is not reporting', () => {
    const standby = [{ id: 'studio', lastHeartbeat: NOW - 5 * MIN, memPressure: 'normal' }];
    const r = decideTiers(input({ standby, state: STANDBY_STATE }));
    assert.deepEqual(r.decision.actions, []);
    assert.equal(r.decision.deferred.length, 3);
  });

  test('an action is not re-sent while it is in flight, and is again after retryMs', () => {
    let r = decideTiers(input({ state: STANDBY_STATE }));
    assert.equal(r.decision.actions.length, 3);
    r = decideTiers(input({ state: r.state, now: NOW + 15 * SEC }));
    assert.equal(r.decision.actions.length, 0);
    r = decideTiers(input({ state: r.state, now: NOW + 3 * MIN }));
    assert.equal(r.decision.actions.length, 3);
  });

  test('observe mode reports the same actions every tick and applies none', () => {
    const config = { ...CONFIG, mode: 'observe' };
    let r = decideTiers(input({ config, state: STANDBY_STATE }));
    assert.equal(r.decision.applied, false);
    assert.equal(r.decision.actions.length, 3);
    r = decideTiers(input({ config, state: r.state, now: NOW + 15 * SEC }));
    assert.equal(r.decision.actions.length, 3);
  });

  test('off mode releases only the controller\'s own drains', () => {
    const config = { ...CONFIG, mode: 'off' };
    const runners = fleet({ 'studio-app-web': owned(), 'studio-app-api': operator(), 'laptop-app-web': owned() });
    const r = decideTiers(input({ config, runners }));
    assert.deepEqual(names(r.decision.actions, 'resume'), ['laptop-app-web', 'studio-app-web']);
    assert.deepEqual(names(r.decision.actions, 'drain'), []);
  });
});

describe('primary self-drain', () => {
  // Overflow online, and any lane at cap now has been for two minutes: past
  // selfDrainAfterMs, so an at-cap lane is shedding.
  const ACTIVE = {
    overflow: 'active', since: NOW - MIN, reason: 'busy', pending: {},
    atCapSince: { build: NOW - 2 * MIN, simulator: NOW - 2 * MIN },
  };

  test('at cap, drains idle primary runners that have an online standby twin', () => {
    const runners = fleet({ 'laptop-app-web': { workingLocally: true }, 'laptop-app-ios': { workingLocally: true } });
    const r = decideTiers(input({ runners, state: ACTIVE }));
    // app-web-2 and app-api have twins; app-ios-2's twin is the floor runner;
    // app-db is primary-only; the busy ones are left alone.
    assert.deepEqual(names(r.decision.actions, 'drain'), ['laptop-app-api', 'laptop-app-ios-2', 'laptop-app-web-2']);
    assert.ok(r.decision.actions.every((a) => a.tier === 'primary' && a.hostId === 'laptop'));
  });

  test('never strands a repo: no online twin, no drain', () => {
    const runners = fleet({
      'laptop-app-web': { workingLocally: true },
      'laptop-app-api': { workingLocally: true },
      'studio-app-web': owned(),
      'studio-app-web-2': owned(),
    });
    const r = decideTiers(input({ runners, state: { ...STANDBY_STATE, atCapSince: ACTIVE.atCapSince } }));
    assert.ok(r.decision.lanes.build.shedding);
    assert.ok(!names(r.decision.actions, 'drain').includes('laptop-app-web-2'));
    assert.ok(r.decision.deferred.some((d) => d.name === 'laptop-app-web-2' && /twin/.test(d.reason)));
  });

  test('a twin with too few labels does not count', () => {
    const runners = fleet({
      'laptop-app-web': { workingLocally: true },
      'laptop-app-api': { workingLocally: true },
      'studio-app-web': { labels: BASE },
      'studio-app-web-2': { labels: BASE },
    });
    const r = decideTiers(input({ runners, state: ACTIVE }));
    assert.ok(!names(r.decision.actions, 'drain').includes('laptop-app-web-2'));
  });

  test('a twin being drained this tick does not count', () => {
    // At cap for under 60 s, so the overflow tier is still going to standby,
    // with a self-drain threshold short enough to shed already.
    const config = { ...CONFIG, selfDrainAfterMs: 30 * SEC };
    const runners = fleet({ 'laptop-app-web': { workingLocally: true }, 'laptop-app-api': { workingLocally: true } });
    const r = decideTiers(input({ config, runners, state: { ...STANDBY_STATE, atCapSince: { build: NOW - 45 * SEC } } }));
    // Only the runners whose twin is the always-online floor runner go.
    assert.deepEqual(names(r.decision.actions, 'drain'),
      ['laptop-app-ios', 'laptop-app-ios-2', 'studio-app-api', 'studio-app-web', 'studio-app-web-2']);
  });

  test('a standby host under critical memory pressure is no twin', () => {
    const runners = fleet({ 'laptop-app-web': { workingLocally: true }, 'laptop-app-api': { workingLocally: true } });
    const standby = [{ id: 'studio', lastHeartbeat: NOW, memPressure: 'critical' }];
    const r = decideTiers(input({ runners, standby, state: ACTIVE }));
    assert.deepEqual(names(r.decision.actions.filter((a) => a.tier === 'primary')), []);
  });

  test('the Simulator lane at cap drains idle Simulator runners only', () => {
    const runners = fleet({ 'laptop-app-ios': { workingLocally: true } });
    const r = decideTiers(input({ runners, state: ACTIVE }));
    assert.equal(r.decision.lanes.simulator.atCap, true);
    assert.equal(r.decision.lanes.build.atCap, false);
    assert.deepEqual(names(r.decision.actions, 'drain'), ['laptop-app-ios-2']);
  });

  test('resumes its drains after the lane has had room for 5 min and a 10 min hold, never an operator\'s', () => {
    const runners = fleet({ 'laptop-app-web-2': owned(), 'laptop-app-api': operator() });
    // At start, a lane with the controller's drains in it is shedding, held from now.
    let r = decideTiers(input({ runners, state: ACTIVE }));
    assert.deepEqual(r.decision.actions, []);
    assert.equal(r.decision.lanes.build.shedding, true);
    r = decideTiers(input({ runners, state: r.state, now: NOW + 30 * SEC }));
    assert.deepEqual(r.decision.actions, [], 'room for 30 s is not enough any more');
    r = decideTiers(input({ runners, state: r.state, now: NOW + 6 * MIN }));
    assert.deepEqual(r.decision.actions, [], 'room for 6 min, but held for under 10');
    r = decideTiers(input({ runners, state: r.state, now: NOW + 10 * MIN }));
    const primary = r.decision.actions.filter((a) => a.tier === 'primary');
    assert.deepEqual(primary.map((a) => [a.name, a.action]), [['laptop-app-web-2', 'resume']]);
    assert.equal(r.decision.lanes.build.shedding, false);
  });

  test('resumes at once when its twin goes away', () => {
    const runners = fleet({
      'laptop-app-web': { workingLocally: true },
      'laptop-app-api': { workingLocally: true },
      'laptop-app-web-2': owned(),
      'studio-app-web': { ghStatus: 'offline' },
      'studio-app-web-2': operator(),
    });
    const r = decideTiers(input({ runners, state: ACTIVE }));
    assert.deepEqual(names(r.decision.actions, 'resume'), ['laptop-app-web-2']);
  });

  test('a primary-only repo is never drained, and is resumed if it was', () => {
    const runners = fleet({
      'laptop-app-web': { workingLocally: true },
      'laptop-app-api': { workingLocally: true },
      'laptop-app-db': owned(),
      'studio-app-db': {},
    });
    runners.push(runner('studio', 'o/app-db', 1, { labels: ['postgres'] }));
    const r = decideTiers(input({ runners, state: ACTIVE }));
    assert.deepEqual(names(r.decision.actions, 'resume'), ['laptop-app-db']);
  });

  test('overflow drain waits while a self-drained primary runner leans on it', () => {
    const runners = fleet({ 'laptop-app-web-2': owned() });
    // Quiet long enough to drain, but the primary runner has not come back yet.
    const state = { overflow: 'active', since: NOW - 20 * MIN, quietSince: NOW - 11 * MIN, freeSince: { build: NOW - 5 * SEC, simulator: NOW - 11 * MIN }, pending: {} };
    const r = decideTiers(input({ runners, state }));
    assert.equal(r.decision.overflow, 'standby');
    assert.ok(!names(r.decision.actions, 'drain').includes('studio-app-web'));
    assert.ok(!names(r.decision.actions, 'drain').includes('studio-app-web-2'));
    assert.ok(r.decision.deferred.some((d) => d.name === 'studio-app-web'));
    assert.deepEqual(names(r.decision.actions, 'drain'), ['studio-app-api']);
  });

  test('release runners on hosts with no agent are not the primary\'s', () => {
    const runners = [...fleet({ 'laptop-app-web': { workingLocally: true }, 'laptop-app-api': { workingLocally: true } }),
      { ...runner('laptop', 'o/app-web', 9), dirName: undefined, local: false }];
    const r = decideTiers(input({ runners, state: ACTIVE }));
    assert.ok(!names(r.decision.actions).includes('laptop-app-web-9'));
  });

  test('self-drain off: its earlier drains come back', () => {
    const config = { ...CONFIG, selfDrain: false };
    const runners = fleet({ 'laptop-app-web': { workingLocally: true }, 'laptop-app-api': { workingLocally: true }, 'laptop-app-web-2': owned() });
    const r = decideTiers(input({ config, runners, state: ACTIVE }));
    assert.deepEqual(r.decision.actions.map((a) => [a.name, a.action]), [['laptop-app-web-2', 'resume']]);
  });
});

// The cap is the lane's normal operating point, so without hysteresis every job
// that starts or ends near it drained or resumed the whole primary host
// (runner-host 10-10..10-13: 489 drain batches of up to 55 runners, a median
// hold of 2.9 min, 88 drains landing on a runner that had just taken a job).
describe('self-drain hysteresis', () => {
  const ACTIVE = { overflow: 'active', since: NOW - MIN, reason: 'busy', pending: {} };
  const atCap = { 'laptop-app-web': { workingLocally: true }, 'laptop-app-api': { workingLocally: true } };
  const primaryActions = (r) => r.decision.actions.filter((a) => a.tier === 'primary');

  // Carries out a step's actions on the runner list, the way the next tick
  // would see them: a drain leaves the runner drained by tiers, a resume clears it.
  const apply = (runners, actions) => runners.map((r) => {
    const a = actions.find((x) => x.name === r.name);
    if (!a) return r;
    return a.action === 'drain' ? { ...r, ...owned(r.workingLocally ? 'draining' : 'drained') } : { ...r, drainState: null, drainBy: null, ghStatus: 'online' };
  });

  test('a lane must stay at cap for selfDrainAfterMs before anything is drained', () => {
    let r = decideTiers(input({ runners: fleet(atCap), state: ACTIVE }));
    assert.deepEqual(primaryActions(r), [], 'one tick at cap drains nothing');
    assert.equal(r.decision.lanes.build.shedding, false);
    r = decideTiers(input({ runners: fleet(atCap), state: r.state, now: NOW + 59 * SEC }));
    assert.deepEqual(primaryActions(r), []);
    r = decideTiers(input({ runners: fleet(atCap), state: r.state, now: NOW + 60 * SEC }));
    assert.equal(r.decision.lanes.build.shedding, true);
    assert.deepEqual(names(primaryActions(r), 'drain'), ['laptop-app-ios', 'laptop-app-ios-2', 'laptop-app-web-2']);
  });

  test('a dip below cap during the at-cap wait starts it again', () => {
    let r = decideTiers(input({ runners: fleet(atCap), state: ACTIVE }));
    r = decideTiers(input({ runners: fleet({ 'laptop-app-web': { workingLocally: true } }), state: r.state, now: NOW + 45 * SEC }));
    r = decideTiers(input({ runners: fleet(atCap), state: r.state, now: NOW + 50 * SEC }));
    r = decideTiers(input({ runners: fleet(atCap), state: r.state, now: NOW + 100 * SEC }));
    assert.deepEqual(primaryActions(r), [], 'at cap again for 50 s only');
    r = decideTiers(input({ runners: fleet(atCap), state: r.state, now: NOW + 110 * SEC }));
    assert.ok(primaryActions(r).length > 0);
  });

  test('the lane refilling before selfResumeAfterMs keeps its runners drained', () => {
    const drained = { ...atCap, 'laptop-app-web-2': owned() };
    const shedding = { ...ACTIVE, shed: { build: { on: true, since: NOW - 20 * MIN }, simulator: { on: false, since: null } } };
    // Free for 4 min, one tick back at cap, then free again.
    let r = decideTiers(input({ runners: fleet({ 'laptop-app-web-2': owned() }), state: { ...shedding, freeSince: { build: NOW - 4 * MIN } } }));
    assert.deepEqual(primaryActions(r), []);
    r = decideTiers(input({ runners: fleet(drained), state: r.state, now: NOW + 15 * SEC }));
    r = decideTiers(input({ runners: fleet({ 'laptop-app-web-2': owned() }), state: r.state, now: NOW + 30 * SEC }));
    r = decideTiers(input({ runners: fleet({ 'laptop-app-web-2': owned() }), state: r.state, now: NOW + 5 * MIN }));
    assert.deepEqual(primaryActions(r), [], 'free for 4.5 min since the refill');
    r = decideTiers(input({ runners: fleet({ 'laptop-app-web-2': owned() }), state: r.state, now: NOW + 5.5 * MIN }));
    assert.deepEqual(primaryActions(r).map((a) => [a.name, a.action]), [['laptop-app-web-2', 'resume']]);
  });

  test('after a resume the lane stays open for selfMinOpenMs, however busy', () => {
    const opened = { ...ACTIVE, shed: { build: { on: false, since: NOW - 2 * MIN }, simulator: { on: false, since: null } }, atCapSince: { build: NOW - 2 * MIN } };
    let r = decideTiers(input({ runners: fleet(atCap), state: opened }));
    assert.deepEqual(primaryActions(r), [], 'opened 2 min ago');
    r = decideTiers(input({ runners: fleet(atCap), state: r.state, now: NOW + 3 * MIN }));
    assert.equal(r.decision.lanes.build.shedding, true, 'open for 5 min, at cap throughout');
    assert.ok(primaryActions(r).length > 0);
  });

  test('a hold never outlasts safety: no twin, a primary-only repo or self-drain off resume at once', () => {
    const shedding = { ...ACTIVE, shed: { build: { on: true, since: NOW - MIN }, simulator: { on: false, since: null } } };
    const runners = fleet({ ...atCap, 'laptop-app-web-2': owned(), 'studio-app-web': { ghStatus: 'offline' }, 'studio-app-web-2': operator() });
    const r = decideTiers(input({ runners, state: shedding }));
    assert.deepEqual(names(primaryActions(r), 'resume'), ['laptop-app-web-2']);
    const off = decideTiers(input({ config: { ...CONFIG, selfDrain: false }, runners: fleet({ 'laptop-app-web-2': owned() }), state: shedding }));
    assert.deepEqual(names(primaryActions(off), 'resume'), ['laptop-app-web-2']);
  });

  test('a restart with the controller\'s drains in place holds them from the restart, and drains no more while the lane has room', () => {
    const runners = fleet({ 'laptop-app-web-2': owned(), 'laptop-app-ios-2': owned() });
    const r = decideTiers(input({ runners, state: null }));
    assert.equal(r.decision.lanes.build.shedding, true);
    assert.equal(r.decision.lanes.build.shedSince, NOW);
    assert.deepEqual(primaryActions(r), []);
  });

  // The flap seen on runner-host, replayed: two jobs, one of which finishes and
  // is replaced every couple of minutes, so the build lane (cap 2) swings
  // 2 → 1 → 2 all hour. The old rule (drain on the first tick at cap, resume
  // after 30 s with room) drained and resumed every idle runner each swing.
  function swing(config, minutes) {
    let runners = fleet();
    let state = { ...ACTIVE };
    const batches = { drain: 0, resume: 0 };
    for (let t = 0; t <= minutes * MIN; t += 15 * SEC) {
      // 90 s at cap, then 45 s at 1/2, repeating.
      const busy = (t % (135 * SEC)) < 90 * SEC ? 2 : 1;
      runners = runners.map((r) => (r.name === 'laptop-app-web' ? { ...r, workingLocally: true, ghBusy: true }
        : r.name === 'laptop-app-api' ? { ...r, workingLocally: busy === 2, ghBusy: busy === 2 } : r));
      const r = decideTiers(input({ config, runners, state, now: NOW + t }));
      state = r.state;
      const p = primaryActions(r);
      if (p.some((a) => a.action === 'drain')) batches.drain += 1;
      if (p.some((a) => a.action === 'resume')) batches.resume += 1;
      runners = apply(runners, p);
    }
    return batches;
  }

  test('replay: a lane swinging around its cap for an hour sheds once, not every swing', () => {
    const old = { ...CONFIG, selfDrainAfterMs: 0, selfResumeAfterMs: 30_000, selfMinHoldMs: 0, selfMinOpenMs: 0 };
    const before = swing(old, 60);
    assert.ok(before.drain >= 20, `the old rule flaps (${before.drain} drain batches)`);
    const after = swing(CONFIG, 60);
    assert.deepEqual(after, { drain: 1, resume: 0 });
  });

  test('replay: once the swinging stops, the lane opens again after the hold and the room window', () => {
    let runners = fleet(atCap);
    let state = { ...ACTIVE };
    let resumedAt = null;
    for (let t = 0; t <= 30 * MIN && resumedAt == null; t += 15 * SEC) {
      // At cap for the first 2 minutes, then one job: room from then on.
      runners = runners.map((r) => (r.name === 'laptop-app-api' ? { ...r, workingLocally: t < 2 * MIN, ghBusy: t < 2 * MIN } : r));
      const r = decideTiers(input({ runners, state, now: NOW + t }));
      state = r.state;
      const p = primaryActions(r);
      if (p.some((a) => a.action === 'resume')) resumedAt = t;
      runners = apply(runners, p);
    }
    // Shed at 60 s; room from 2 min; the 10 min hold ends at 11 min, after 9 min of room.
    assert.equal(resumedAt, 11 * MIN);
  });
});

// 2026-10-15: ultra (the standby host) sat at 97 GB under its own 100 GB
// admission floor. The controller kept its runners online and self-drained the
// primary's runners onto them as "twins", so every job GitHub gave ultra sat
// at Set up runner for 30–60 min and was cancelled, while the primary had room.
describe('a host that cannot admit', () => {
  const FLOOR = { kind: 'disk', freeGb: 96, floorGb: 100, reason: '96 GB disk free, below the 100 GB floor' };
  const ACTIVE_STATE = { overflow: 'active', since: NOW - 5 * MIN, reason: 'busy', pending: {} };
  const blockedStandby = (over = {}) => [{ id: 'studio', name: 'studio', lastHeartbeat: NOW - 10 * SEC, memPressure: 'normal', cannotAdmit: FLOOR, ...over }];

  test('every runner on a standby host that cannot admit is drained, floor and busy ones included', () => {
    const runners = fleet({ 'studio-app-api': { workingLocally: true } });
    const r = decideTiers(input({ runners, standby: blockedStandby(), state: ACTIVE_STATE }));
    assert.deepEqual(names(r.decision.actions, 'drain'), ['studio-app-api', 'studio-app-ios', 'studio-app-web', 'studio-app-web-2']);
    assert.ok(r.decision.actions.every((a) => /studio cannot start jobs: 96 GB disk free/.test(a.reason)), r.decision.actions.map((a) => a.reason).join(' | '));
    assert.equal(r.decision.hosts[0].cannotAdmit, FLOOR.reason);
  });

  test('a busy primary lane does not resume a standby host that cannot admit', () => {
    const runners = fleet({ ...resting(), 'laptop-app-web': { workingLocally: true }, 'laptop-app-api': { workingLocally: true } });
    const state = { ...STANDBY_STATE, atCapSince: { build: NOW - 2 * MIN } };
    const r = decideTiers(input({ runners, standby: blockedStandby(), state }));
    assert.deepEqual(names(r.decision.actions, 'resume'), []);
  });

  test('is no twin: the primary keeps its runners, and resumes the ones it shed', () => {
    const runners = fleet({
      'laptop-app-web': { workingLocally: true },
      'laptop-app-api': { workingLocally: true },
      'laptop-app-web-2': owned(),
    });
    const state = { ...ACTIVE_STATE, atCapSince: { build: NOW - 5 * MIN }, shed: { build: { on: true, since: NOW - 2 * MIN } } };
    const r = decideTiers(input({ runners, standby: blockedStandby(), state }));
    assert.deepEqual(names(r.decision.actions.filter((a) => a.tier === 'primary'), 'resume'), ['laptop-app-web-2']);
    assert.deepEqual(names(r.decision.actions.filter((a) => a.tier === 'primary'), 'drain'), []);
  });

  test('stays drained until it has been able to admit for admitResumeAfterMs', () => {
    let runners = fleet();
    let r = decideTiers(input({ runners, standby: blockedStandby(), state: ACTIVE_STATE }));
    let state = r.state;
    // Drains land; then the disk crosses back over the floor.
    runners = fleet({ 'studio-app-web': owned(), 'studio-app-web-2': owned(), 'studio-app-api': owned(), 'studio-app-ios': owned() });
    const queue = [{ id: 1, repo: 'o/app-web', labels: ['ci'], queuedSinceMs: 5 * MIN }];
    for (const t of [1, 2, 4]) {
      r = decideTiers(input({ now: NOW + t * MIN, runners, queue, standby: blockedStandby({ cannotAdmit: null, lastHeartbeat: NOW + t * MIN }), state }));
      state = r.state;
      assert.deepEqual(names(r.decision.actions, 'resume'), [], `still held at ${t} min`);
      assert.match(r.decision.hosts[0].cannotAdmit, /until \d+s ago|until \d+m ago/);
    }
    r = decideTiers(input({ now: NOW + 7 * MIN, runners, queue, standby: blockedStandby({ cannotAdmit: null, lastHeartbeat: NOW + 7 * MIN }), state }));
    assert.equal(r.decision.hosts[0].cannotAdmit, null);
    assert.deepEqual(names(r.decision.actions, 'resume'), ['studio-app-api', 'studio-app-ios', 'studio-app-web', 'studio-app-web-2']);
  });

  test('a fresh block restarts the wait', () => {
    let r = decideTiers(input({ standby: blockedStandby(), state: ACTIVE_STATE }));
    r = decideTiers(input({ now: NOW + 4 * MIN, standby: blockedStandby({ cannotAdmit: null, lastHeartbeat: NOW + 4 * MIN }), state: r.state }));
    r = decideTiers(input({ now: NOW + 5 * MIN, standby: blockedStandby({ lastHeartbeat: NOW + 5 * MIN }), state: r.state }));
    r = decideTiers(input({ now: NOW + 9 * MIN, standby: blockedStandby({ cannotAdmit: null, lastHeartbeat: NOW + 9 * MIN }), state: r.state }));
    assert.ok(r.decision.hosts[0].cannotAdmit, 'blocked again at 5 min, so 9 min is only 4 min clear');
  });

  test('an agent that does not report admission (null) is not blocked', () => {
    const r = decideTiers(input({ standby: blockedStandby({ cannotAdmit: null }), state: ACTIVE_STATE }));
    assert.deepEqual(names(r.decision.actions, 'drain'), []);
    assert.equal(r.decision.hosts[0].cannotAdmit, null);
  });

  test('a primary that cannot admit wakes the overflow tier and drains its own runners, busy ones too, onto online twins', () => {
    const runners = fleet({ ...resting(), 'laptop-app-web': { workingLocally: true } });
    const primary = { id: 'laptop', lastHeartbeat: NOW, memPressure: 'normal', rungs: [], cannotAdmit: FLOOR };
    let r = decideTiers(input({ runners, primary, state: STANDBY_STATE }));
    assert.equal(r.decision.triggers[0].id, 'primary-cannot-admit');
    assert.equal(r.decision.overflow, 'active');
    assert.deepEqual(names(r.decision.actions, 'resume'), ['studio-app-api', 'studio-app-web', 'studio-app-web-2']);
    // Next step, with the standby twins online: the primary's runners go,
    // except the primary-only repo and one with no twin (app-ios-2 shares the
    // floor twin with app-ios, which is enough).
    r = decideTiers(input({ runners: fleet({ 'laptop-app-web': { workingLocally: true } }), primary, state: r.state }));
    const drained = names(r.decision.actions.filter((a) => a.tier === 'primary'), 'drain');
    assert.ok(drained.includes('laptop-app-web'), 'busy runner drained too');
    assert.ok(!drained.includes('laptop-app-db'), 'primary-only repo stays');
    assert.ok(r.decision.actions.filter((a) => a.tier === 'primary').every((a) => /the primary cannot start jobs/.test(a.reason)));
  });

  test('off mode drains nothing for admission and releases what it drained', () => {
    const config = { ...CONFIG, mode: 'off' };
    const runners = fleet({ 'studio-app-ios': owned() });
    const r = decideTiers(input({ config, runners, standby: blockedStandby(), state: ACTIVE_STATE }));
    assert.deepEqual(names(r.decision.actions, 'drain'), []);
    assert.deepEqual(names(r.decision.actions, 'resume'), ['studio-app-ios']);
  });

  test('primaryRungs: a disk-floor rung about a standby host is not the primary\'s', () => {
    const v = (hosts) => ({ open: [{ id: 'disk-floor', hosts }] });
    assert.deepEqual(primaryRungs(v(['studio']), [], { primaryId: 'laptop', primaryIsLocal: true }), []);
    assert.deepEqual(primaryRungs(v([null]), [], { primaryId: 'laptop', primaryIsLocal: true }), ['disk-floor']);
    assert.deepEqual(primaryRungs(v(['laptop']), [], { primaryId: 'laptop', primaryIsLocal: false }), ['disk-floor']);
  });

  test('reads FLEET_TIERS_ADMIT_RESUME_AFTER_S', () => {
    assert.equal(tiersConfigFromEnv({}).admitResumeAfterMs, 300_000);
    assert.equal(tiersConfigFromEnv({ FLEET_TIERS_ADMIT_RESUME_AFTER_S: '120' }).admitResumeAfterMs, 120_000);
  });
});

// 2026-10-16: ultra sat under its 100 GB disk floor, so it could not admit and
// every northwind runner there was drained. runner-host's northwind runners then
// had no standby twin, self-drain left them online at the lane's cap, and every
// job they took sat in the admission hook, charged to its own timeout-minutes:
// northwind release-check timed out at 30 min after a 26 min hold for a 4 min
// job, and `words` hit its 10 min limit six times. Parking keeps such a runner
// offline instead, so the job waits in GitHub's queue, and brings parked
// runners back one per free slot.
describe('parking (no standby twin)', () => {
  const PARK = { ...CONFIG, park: true };
  const FLOOR = { kind: 'disk', freeGb: 94, floorGb: 100, reason: '94 GB disk free, below the 100 GB floor' };
  const blocked = [{ id: 'studio', name: 'studio', lastHeartbeat: NOW - 10 * SEC, memPressure: 'normal', cannotAdmit: FLOOR }];
  // The standby host's runners, all drained because it cannot admit.
  const standbyDown = () => ({
    'studio-app-web': owned(), 'studio-app-web-2': owned(), 'studio-app-api': owned(), 'studio-app-ios': owned(),
  });
  // Build lane shedding for two minutes: inside the ten-minute minimum hold.
  const SHEDDING = {
    overflow: 'standby', since: NOW - 30 * MIN, reason: 'quiet', pending: {},
    atCapSince: { build: NOW - 3 * MIN }, freeSince: { simulator: NOW - 30 * MIN },
    shed: { build: { on: true, since: NOW - 2 * MIN }, simulator: { on: false, since: null } },
    admit: { studio: { on: true, since: NOW - 60 * MIN, clearSince: null, reason: FLOOR.reason } },
  };
  const step = (over) => decideTiers(input({ config: PARK, standby: blocked, state: SHEDDING, ...over }));
  const queued = (id, repo, ageMin, labels = [], cause = 'runner-down') => ({ id, repo, labels: [...BASE, ...labels], queuedSinceMs: ageMin * MIN, cause });
  const primaryActions = (r) => r.decision.actions.filter((a) => a.tier === 'primary');

  test('FLEET_TIERS_PARK defaults on; 0 turns it off', () => {
    assert.equal(tiersConfigFromEnv({}).park, true);
    assert.equal(tiersConfigFromEnv({ FLEET_TIERS_PARK: '0' }).park, false);
  });

  test('at cap with no standby twin, idle primary runners are parked, a primary-only repo too', () => {
    const runners = fleet({ ...standbyDown(), 'laptop-app-web': { workingLocally: true }, 'laptop-app-api': { workingLocally: true } });
    const r = step({ runners });
    assert.deepEqual(names(primaryActions(r), 'drain'), ['laptop-app-db', 'laptop-app-ios', 'laptop-app-ios-2', 'laptop-app-web-2']);
    assert.ok(primaryActions(r).every((a) => /parked, no standby twin/.test(a.reason)));
    assert.deepEqual(r.decision.deferred.filter((d) => /twin/.test(d.reason)), []);
  });

  test('parking off keeps the old rule: twinless runners stay online and are deferred', () => {
    const runners = fleet({ ...standbyDown(), 'laptop-app-web': { workingLocally: true }, 'laptop-app-api': { workingLocally: true } });
    const r = step({ runners, config: { ...PARK, park: false } });
    assert.deepEqual(names(primaryActions(r), 'drain'), []);
    assert.ok(r.decision.deferred.some((d) => d.name === 'laptop-app-web-2' && /no online standby twin/.test(d.reason)));
  });

  test('a parked runner stays parked while the lane is full; its run waits at GitHub', () => {
    const runners = fleet({ ...standbyDown(), 'laptop-app-web': { workingLocally: true }, 'laptop-app-api': { workingLocally: true }, 'laptop-app-web-2': owned() });
    const r = step({ runners, queue: [queued(1, 'o/app-web', 12, ['ci'])] });
    assert.deepEqual(names(primaryActions(r), 'resume'), []);
    assert.deepEqual(r.decision.release.slots, { build: 0, simulator: 1 });
  });

  test('a job held in the hook still fills its slot', () => {
    // laptop-app-api has a Worker sitting in the hook: workingLocally, so busy.
    const runners = fleet({ ...standbyDown(), 'laptop-app-web': { workingLocally: true }, 'laptop-app-api': { workingLocally: true }, 'laptop-app-db': owned() });
    const r = step({ runners, queue: [queued(1, 'o/app-db', 20, ['postgres'])] });
    assert.deepEqual(names(primaryActions(r), 'resume'), []);
  });

  test('one slot frees: exactly one parked runner comes back, for the oldest queued run', () => {
    const runners = fleet({
      ...standbyDown(),
      'laptop-app-api': { workingLocally: true },
      'laptop-app-web': owned(), 'laptop-app-web-2': owned(), 'laptop-app-db': owned(),
    });
    const queue = [queued(7, 'o/app-db', 3, ['postgres']), queued(8, 'o/app-web', 9, ['ci'])];
    const r = step({ runners, queue });
    const resumed = primaryActions(r).filter((a) => a.action === 'resume');
    assert.deepEqual(resumed.map((a) => a.name), ['laptop-app-web']);
    assert.match(resumed[0].reason, /slot is free for queued run 8/);
    assert.equal(r.decision.lanes.build.shedding, true, 'still inside the hold: the rest stay parked');
  });

  test('a runner already online and idle for the run takes the slot; nothing is resumed for it', () => {
    const runners = fleet({ ...standbyDown(), 'laptop-app-api': { workingLocally: true }, 'laptop-app-web-2': owned(), 'laptop-app-db': owned() });
    const queue = [queued(8, 'o/app-web', 9, ['ci']), queued(7, 'o/app-db', 3, ['postgres'])];
    const r = step({ runners, queue });
    assert.deepEqual(names(primaryActions(r), 'resume'), [], 'laptop-app-web is online for run 8; no slot is left for run 7');
    assert.deepEqual(r.decision.release.runners, { 'laptop-app-web': 8 });
  });

  test('a runner GitHub has handed a job, whose Worker has not started, spends a slot', () => {
    const runners = fleet({ ...standbyDown(), 'laptop-app-api': { workingLocally: true }, 'laptop-app-web': { ghBusy: true }, 'laptop-app-db': owned() });
    const r = step({ runners, queue: [queued(7, 'o/app-db', 3, ['postgres'])] });
    assert.deepEqual(names(primaryActions(r), 'resume'), []);
  });

  test('the Simulator lane meters on its own cap as well as the build lane', () => {
    const runners = fleet({ ...standbyDown(), 'laptop-app-ios': { workingLocally: true }, 'laptop-app-ios-2': owned() });
    const r = step({ runners, queue: [queued(3, 'o/app-ios', 6)] });
    // Build has a slot (1/2), but the Simulator lane is 1/1.
    assert.deepEqual(names(primaryActions(r), 'resume'), []);
  });

  test('a run GitHub itself is holding gets no slot', () => {
    const runners = fleet({ ...standbyDown(), 'laptop-app-api': { workingLocally: true }, 'laptop-app-web': owned(), 'laptop-app-web-2': owned() });
    const r = step({ runners, queue: [queued(8, 'o/app-web', 30, ['ci'], 'concurrency-block')] });
    assert.deepEqual(names(primaryActions(r), 'resume'), []);
  });

  test('a primary that cannot admit has no slots: its twinless runners all wait parked', () => {
    const primary = { id: 'laptop', lastHeartbeat: NOW, memPressure: 'normal', rungs: [], cannotAdmit: FLOOR };
    const runners = fleet({ ...standbyDown(), 'laptop-app-web': { workingLocally: true } });
    const r = step({ runners, primary, queue: [queued(8, 'o/app-api', 9)] });
    const drained = names(primaryActions(r), 'drain');
    assert.ok(drained.includes('laptop-app-web'), 'the busy one stops after its job');
    assert.ok(drained.includes('laptop-app-db'));
    assert.ok(drained.includes('laptop-app-api'));
    assert.deepEqual(names(primaryActions(r), 'resume'), []);
    assert.ok(primaryActions(r).every((a) => /parked, no standby twin: the primary cannot start jobs/.test(a.reason)));
  });

  test('with an online twin, parking changes nothing: the runner drains onto the twin', () => {
    const runners = fleet({ 'laptop-app-web': { workingLocally: true }, 'laptop-app-api': { workingLocally: true } });
    const standby = [{ id: 'studio', name: 'studio', lastHeartbeat: NOW - 10 * SEC, memPressure: 'normal' }];
    const r = step({ runners, standby, state: { ...SHEDDING, overflow: 'active', admit: {} } });
    const reasons = Object.fromEntries(primaryActions(r).map((a) => [a.name, a.reason]));
    assert.equal(reasons['laptop-app-web-2'], 'build lane at cap');
    assert.match(reasons['laptop-app-db'], /parked/, 'primary-only: never sent to the twin, parked instead');
  });

  test('parked runners all come back once the lane has had room past the hold', () => {
    const runners = fleet({ ...standbyDown(), 'laptop-app-web-2': owned(), 'laptop-app-db': owned() });
    const state = { ...SHEDDING, shed: { build: { on: true, since: NOW - 11 * MIN }, simulator: { on: false, since: null } }, atCapSince: {}, freeSince: { build: NOW - 6 * MIN, simulator: NOW - 30 * MIN } };
    const r = step({ runners, state });
    assert.deepEqual(names(primaryActions(r), 'resume'), ['laptop-app-db', 'laptop-app-web-2']);
    assert.equal(r.decision.lanes.build.shedding, false);
  });

  test('replay: a backlog drains one job per slot, oldest first, with nothing held in the hook', () => {
    const queue = [queued(7, 'o/app-db', 3, ['postgres']), queued(8, 'o/app-web', 9, ['ci'])];
    // 1. At cap: the idle runners park.
    let runners = fleet({ ...standbyDown(), 'laptop-app-web': { workingLocally: true }, 'laptop-app-api': { workingLocally: true } });
    let r = step({ runners, queue });
    assert.ok(names(primaryActions(r), 'drain').includes('laptop-app-db'));
    assert.ok(names(primaryActions(r), 'drain').includes('laptop-app-web-2'));
    // 2. laptop-app-web's job ends; it is idle and online, and the oldest run
    //    is its repo's, so it keeps its place and nothing else comes back.
    runners = fleet({ ...standbyDown(), 'laptop-app-api': { workingLocally: true }, 'laptop-app-web-2': owned(), 'laptop-app-db': owned(), 'laptop-app-ios': owned(), 'laptop-app-ios-2': owned() });
    r = step({ runners, queue, state: r.state, now: NOW + 15 * SEC });
    assert.deepEqual(names(primaryActions(r), 'resume'), []);
    assert.deepEqual(r.decision.release.runners, { 'laptop-app-web': 8 });
    // 3. It took run 8 (2/2 again); then app-api's job ends: run 7's runner
    //    is resumed for the one free slot.
    runners = fleet({ ...standbyDown(), 'laptop-app-web': { workingLocally: true }, 'laptop-app-web-2': owned(), 'laptop-app-db': owned(), 'laptop-app-ios': owned(), 'laptop-app-ios-2': owned() });
    r = step({ runners, queue: [queue[0]], state: r.state, now: NOW + 4 * MIN });
    assert.deepEqual(names(primaryActions(r), 'resume'), ['laptop-app-db']);
    assert.deepEqual(names(primaryActions(r), 'drain'), [], 'laptop-app-api is busy-free but the lane has room: it is not newly parked');
  });
});

describe('sole runners (no runner outside the overflow tier carries their labels)', () => {
  // addisdev/lamp-agent on 10-19/20: the Mini's release runner (no agent, so no
  // hostId) and ultra's ci runner. CI runs on [self-hosted, macOS, ci], which
  // only the ultra runner can take, and the controller drained it with the
  // rest of the overflow tier every quiet ten minutes.
  const mini = {
    ...runner('mini', 'o/lamp-agent', 1, { labels: ['release'] }),
    name: 'server-lamp-agent', hostId: null, local: false, dirName: undefined,
  };
  const ultra = (extra = {}) => ({ ...runner('studio', 'o/lamp-agent', 1, { labels: ['ci'] }), name: 'ultra-lamp-agent', ...extra });
  const QUIET = { overflow: 'active', since: NOW - 20 * MIN, reason: 'busy', quietSince: NOW - 11 * MIN, pending: {} };

  test('lamp-agent: a Mini release runner is no stand-in for ultra\'s ci runner, which stays online', () => {
    const runners = [...fleet(), mini, ultra()];
    const r = decideTiers(input({ runners, state: QUIET }));
    assert.equal(r.decision.overflow, 'standby');
    assert.deepEqual(names(r.decision.actions, 'drain'), ['studio-app-api', 'studio-app-web', 'studio-app-web-2']);
    assert.deepEqual(r.decision.sole, ['ultra-lamp-agent']);
    assert.equal(r.decision.counts.sole.online, 1);
    // ...and still online on every later quiet tick.
    const later = decideTiers(input({ runners, state: r.state, now: NOW + 30 * MIN }));
    assert.ok(!names(later.decision.actions).includes('ultra-lamp-agent'));
  });

  test('lamp-agent: the controller\'s old drain of ultra-lamp-agent is released at once', () => {
    const runners = [...fleet(resting()), mini, ultra(owned())];
    const r = decideTiers(input({ runners, state: STANDBY_STATE }));
    assert.equal(r.decision.overflow, 'standby');
    assert.deepEqual(r.decision.actions.map((a) => [a.name, a.action, a.tier]), [['ultra-lamp-agent', 'resume', 'sole']]);
    assert.match(r.decision.actions[0].reason, /only runner for lamp-agent with labels ci/);
  });

  test('a runner outside the tier that carries the same labels makes it overflow again', () => {
    const twin = { ...mini, name: 'server-lamp-agent-ci', labels: [...BASE, 'ci'] };
    const r = decideTiers(input({ runners: [...fleet(), mini, twin, ultra()], state: QUIET }));
    assert.ok(names(r.decision.actions, 'drain').includes('ultra-lamp-agent'));
    assert.deepEqual(r.decision.sole, []);
  });

  test('an operator-drained runner is no stand-in', () => {
    const runners = fleet({ 'laptop-app-api': operator() });
    const r = decideTiers(input({ runners, state: QUIET }));
    assert.deepEqual(r.decision.sole, ['studio-app-api']);
    assert.ok(!names(r.decision.actions).includes('studio-app-api'));
  });

  test('labels GitHub did not report keep the last reading', () => {
    let r = decideTiers(input({ runners: [...fleet(), mini, ultra()], state: QUIET }));
    const blip = [...fleet(), { ...mini, labels: [] }, ultra({ labels: [], ghStatus: 'unknown', ghUnknown: true })];
    r = decideTiers(input({ runners: blip, state: r.state, now: NOW + MIN }));
    assert.deepEqual(r.decision.sole, ['ultra-lamp-agent']);
    assert.ok(!names(r.decision.actions).includes('ultra-lamp-agent'));
  });

  test('a run only a sole runner fits neither wakes nor holds the overflow tier', () => {
    const runners = [...fleet(resting()), mini, ultra({ ghBusy: true, workingLocally: true })];
    const queue = [{ id: 21, repo: 'o/lamp-agent', labels: ['self-hosted', 'macOS', 'ci'], queuedSinceMs: 10 * MIN }];
    let r = decideTiers(input({ runners, queue, state: STANDBY_STATE }));
    assert.equal(r.decision.overflow, 'standby');
    assert.deepEqual(r.decision.triggers, []);
    assert.deepEqual(r.decision.actions, []);
    r = decideTiers(input({ runners: [...fleet(), mini, ultra()], queue, state: QUIET }));
    assert.equal(r.decision.overflow, 'standby');
  });

  test('the tier still drains on a host that cannot admit, sole runners included', () => {
    const standby = [{ id: 'studio', name: 'studio', lastHeartbeat: NOW - 10 * SEC, memPressure: 'normal', cannotAdmit: { reason: 'disk floor' } }];
    const r = decideTiers(input({ runners: [...fleet(), mini, ultra()], standby, state: QUIET }));
    assert.ok(r.decision.actions.some((a) => a.name === 'ultra-lamp-agent' && a.action === 'drain' && a.tier === 'sole'));
  });
});

describe('a queued run only overflow runners fit', () => {
  // laptop-app-web and -2 are dead (offline, not drained): they still stand in
  // for the studio runners' labels, so those stay overflow, but they take
  // nothing now.
  const dead = { ghStatus: 'offline', drainState: null };

  test('wakes one fitting overflow runner at once, not the tier and not after the queue age', () => {
    const runners = fleet({ ...resting(), 'laptop-app-web': dead, 'laptop-app-web-2': dead });
    const queue = [{ id: 31, repo: 'o/app-web', labels: ['self-hosted', 'ci'], queuedSinceMs: 5 * SEC, cause: 'runner-down' }];
    const r = decideTiers(input({ runners, queue, state: STANDBY_STATE }));
    assert.equal(r.decision.overflow, 'standby');
    assert.deepEqual(r.decision.sole, []);
    assert.deepEqual(r.decision.actions.map((a) => [a.name, a.action, a.tier]), [['studio-app-web', 'resume', 'overflow']]);
    assert.match(r.decision.actions[0].reason, /queued run 31 fits no runner outside the overflow tier/);
    assert.deepEqual(r.decision.wake, { 'studio-app-web': 31 });
  });

  test('keeps the woken runner online while its run is queued, and lets it go after', () => {
    const queue = [{ id: 31, repo: 'o/app-web', labels: ['ci'], queuedSinceMs: 5 * SEC }];
    const runners = fleet({ 'studio-app-web-2': owned(), 'studio-app-api': owned(), 'laptop-app-web': dead, 'laptop-app-web-2': dead });
    let r = decideTiers(input({ runners, queue, state: STANDBY_STATE }));
    assert.deepEqual(r.decision.actions, []);
    r = decideTiers(input({ runners, state: r.state }));
    assert.deepEqual(names(r.decision.actions, 'drain'), ['studio-app-web']);
  });

  test('a run a primary runner can take soon, or that the controller parked, wakes nothing', () => {
    const queue = [{ id: 32, repo: 'o/app-web', labels: ['ci'], queuedSinceMs: 5 * SEC }];
    let r = decideTiers(input({ runners: fleet(resting()), queue, state: STANDBY_STATE }));
    assert.deepEqual(r.decision.actions, []);
    r = decideTiers(input({ runners: fleet({ ...resting(), 'laptop-app-web': owned(), 'laptop-app-web-2': dead }), queue, state: STANDBY_STATE }));
    assert.ok(!r.decision.actions.some((a) => a.hostId === 'studio'));
  });

  test('never onto a standby host under critical memory pressure', () => {
    const standby = [{ id: 'studio', name: 'studio', lastHeartbeat: NOW - 10 * SEC, memPressure: 'critical' }];
    const queue = [{ id: 33, repo: 'o/app-web', labels: ['ci'], queuedSinceMs: 5 * SEC }];
    const r = decideTiers(input({ runners: fleet({ ...resting(), 'laptop-app-web': dead, 'laptop-app-web-2': dead }), standby, queue, state: STANDBY_STATE }));
    assert.deepEqual(r.decision.actions, []);
  });
});

describe('two lanes (FLEET_ADMIT_LANES=enforce): metered as the hook meters them', () => {
  // forge's caps on 12-02: heavy 4, light 12, total 14, Simulator 2.
  const LANES = { ...CONFIG, park: true, caps: { build: 8, simulator: 2, heavy: 4, light: 12, total: 14 } };
  const FLOOR = { kind: 'disk', freeGb: 94, floorGb: 100, reason: '94 GB disk free, below the 100 GB floor' };
  const blocked = [{ id: 'studio', name: 'studio', lastHeartbeat: NOW - 10 * SEC, memPressure: 'normal', cannotAdmit: FLOOR }];
  // Twelve twinless primary runners for one repo: no standby runner fits.
  const web = (n, extra = {}) => runner('laptop', 'o/app-web', n, { labels: ['ci'], ...extra });
  const many = (spec) => Array.from({ length: 12 }, (_, i) => web(i + 1, spec(i + 1) ?? {}));
  const heavyShedding = {
    overflow: 'active', since: NOW - 30 * MIN, reason: 'busy', pending: {},
    atCapSince: { heavy: NOW - 3 * MIN }, freeSince: { light: NOW - 30 * MIN, total: NOW - 30 * MIN, simulator: NOW - 30 * MIN },
    shed: {
      heavy: { on: true, since: NOW - 2 * MIN }, light: { on: false, since: null },
      total: { on: false, since: null }, simulator: { on: false, since: null },
    },
    admit: { studio: { on: true, since: NOW - 60 * MIN, clearSince: null, reason: FLOOR.reason } },
  };
  const step = (over) => decideTiers(input({ config: LANES, standby: blocked, state: heavyShedding, ...over }));
  const queued = (id, lanes, ageMin = 30) => ({ id, repo: 'o/app-web', labels: [...BASE, 'ci'], queuedSinceMs: ageMin * MIN, cause: 'runner-down', lanes });
  const resumed = (r) => names(r.decision.actions.filter((a) => a.tier === 'primary'), 'resume');
  const drained = (r) => names(r.decision.actions.filter((a) => a.tier === 'primary'), 'drain');

  test('tiersLaneCaps: the hook\'s lane caps when it enforces lanes, else none', () => {
    const env = {
      FLEET_ADMIT_LANES: 'enforce', FLEET_ADMIT_MAX_CONCURRENT: '8', FLEET_ADMIT_TOTAL_MAX_CONCURRENT: '14',
      FLEET_ADMIT_HEAVY_MAX_CONCURRENT: '4', FLEET_ADMIT_LIGHT_MAX_CONCURRENT: '12', FLEET_ADMIT_SIMULATOR_MAX_CONCURRENT: '2',
    };
    assert.deepEqual(tiersLaneCaps(env), { heavy: 4, light: 12, total: 14 });
    assert.deepEqual(tiersConfigFromEnv(env).caps, { build: 8, simulator: 2, heavy: 4, light: 12, total: 14 });
    // The hook's defaults: total = FLEET_ADMIT_MAX_CONCURRENT, heavy 4, light 12.
    assert.deepEqual(tiersLaneCaps({ FLEET_ADMIT_LANES: 'enforce', FLEET_ADMIT_MAX_CONCURRENT: '8' }), { heavy: 4, light: 12, total: 8 });
    assert.equal(tiersLaneCaps({ ...env, FLEET_ADMIT_LANES: 'observe' }), null, 'observe: the single lane still decides');
    assert.equal(tiersLaneCaps({ ...env, FLEET_TIERS_BUILD_CAP: '6' }), null, 'FLEET_TIERS_BUILD_CAP overrides: one build lane');
    assert.deepEqual(tiersConfigFromEnv({ ...env, FLEET_TIERS_BUILD_CAP: '6' }).caps, { build: 6, simulator: 2 });
  });

  test('12-02: heavy 4/4 running and more held, light empty: light runs get parked runners back', () => {
    // Six heavy Workers (four running, two held in the hook), six runners parked.
    const runners = many((n) => (n <= 6 ? { workingLocally: true, lane: 'heavy' } : owned()));
    const queue = [queued(1, ['heavy'], 240), queued(2, ['light'], 200), queued(3, ['light'], 100), queued(4, ['light'], 50)];
    const r = step({ runners, queue });
    assert.deepEqual(r.decision.lanes.heavy.busy, 6);
    assert.equal(r.decision.lanes.light.busy, 0);
    assert.equal(r.decision.lanes.total.busy, 4, 'a held job has no slot in the hook');
    assert.deepEqual(resumed(r), ['laptop-app-web-7', 'laptop-app-web-8', 'laptop-app-web-9']);
    assert.deepEqual(Object.values(r.decision.release.runners).sort(), [2, 3, 4], 'the heavy run 1 waits at GitHub');
    assert.deepEqual(r.decision.release.slots, { heavy: 0, light: 9, total: 7, simulator: 2 });
  });

  test('a heavy queue alone releases nothing past the heavy cap', () => {
    const runners = many((n) => (n <= 4 ? { workingLocally: true, lane: 'heavy' } : owned()));
    const r = step({ runners, queue: [1, 2, 3, 4, 5].map((id) => queued(id, ['heavy'], 60 - id)) });
    assert.deepEqual(resumed(r), []);
    // Two heavy Workers: two heavy slots, so exactly two of five heavy runs.
    const two = many((n) => (n <= 2 ? { workingLocally: true, lane: 'heavy' } : owned()));
    const r2 = step({ runners: two, queue: [1, 2, 3, 4, 5].map((id) => queued(id, ['heavy'], 60 - id)) });
    assert.equal(resumed(r2).length, 2);
    assert.deepEqual(Object.values(r2.decision.release.runners).sort(), [1, 2], 'oldest first');
  });

  test('a run with no lane known is heavy, as the hook treats an unknown job', () => {
    const runners = many((n) => (n <= 4 ? { workingLocally: true, lane: 'heavy' } : owned()));
    const r = step({ runners, queue: [queued(1, null)] });
    assert.deepEqual(resumed(r), []);
  });

  test('the total cap binds too: heavy 4 and light 10 fill 14', () => {
    const runners = many((n) => (n <= 4 ? { workingLocally: true, lane: 'heavy' } : n <= 12 ? { workingLocally: true, lane: 'light' } : {}))
      .concat([web(13, owned()), web(14, owned()), web(15, owned()), web(16, owned())])
      .concat([web(17, { workingLocally: true, lane: 'light' }), web(18, { workingLocally: true, lane: 'light' })]);
    const r = step({ runners, queue: [queued(1, ['light'])] });
    assert.equal(r.decision.lanes.light.busy, 10);
    assert.equal(r.decision.lanes.total.busy, 14);
    assert.deepEqual(resumed(r), [], 'light has 2 of 12 free, but the hook would hold at 14 total');
  });

  test('a released runner GitHub handed a heavy job spends a heavy slot, not a light one', () => {
    // Three heavy running, one runner handed a heavy job (no Worker yet): heavy full.
    const runners = many((n) => (n <= 3 ? { workingLocally: true, lane: 'heavy' } : n === 4 ? { ghBusy: true, lane: 'heavy' } : owned()));
    const r = step({ runners, queue: [queued(1, ['heavy'], 90), queued(2, ['light'], 10)] });
    assert.deepEqual(Object.values(r.decision.release.runners), [2]);
    assert.equal(r.decision.release.slots.heavy, 0);
    // Once its Worker starts the hook's lane (or GitHub's job) says heavy: 4/4.
    const started = many((n) => (n <= 4 ? { workingLocally: true, lane: 'heavy' } : owned()));
    assert.equal(step({ runners: started }).decision.lanes.heavy.busy, 4);
  });

  test('an idle runner kept for a light run is not parked while the heavy lane sheds', () => {
    const runners = many((n) => (n <= 5 ? { workingLocally: true, lane: 'heavy' } : n <= 7 ? {} : owned()));
    const r = step({ runners, queue: [queued(2, ['light'])] });
    const kept = Object.keys(r.decision.release.runners);
    assert.equal(kept.length, 1);
    assert.ok(['laptop-app-web-6', 'laptop-app-web-7'].includes(kept[0]));
    assert.ok(!drained(r).includes(kept[0]), 'the slotted runner stays online');
    assert.equal(drained(r).length, 1, 'the other idle runner parks: it could take a heavy job');
    assert.match(r.decision.actions.find((a) => a.action === 'drain').reason, /heavy lane at cap/);
  });

  test('a Simulator runner\'s job is heavy and Simulator, never light', () => {
    const ios = (n, extra) => runner('laptop', 'o/app-ios', n, extra);
    const runners = [
      ...many((n) => (n <= 4 ? { workingLocally: true, lane: 'heavy' } : owned())),
      ios(1, owned()),
    ];
    const r = step({ runners, queue: [{ id: 9, repo: 'o/app-ios', labels: BASE, queuedSinceMs: 30 * MIN, cause: 'runner-down', lanes: ['light'] }] });
    assert.deepEqual(resumed(r), [], 'the heavy lane is full, whatever the job\'s own pattern says');
  });
});

// 2026-12-23: a primary-only repo's `postgres` job stayed queued for over seven
// hours behind parked runners while newer jobs of other repos started. The
// awake runners were all busy, and each took its repo's next queued job seconds
// after the last one ended (117 of 155 heavy starts), between two controller
// steps, so none was ever seen idle and drained, the lane never fell below its
// cap, and no slot was ever free for a parked runner.
describe('a run only parked runners fit reserves its lane once it has waited long enough', () => {
  const LANES = { ...CONFIG, park: true, caps: { build: 8, simulator: 2, heavy: 4, light: 12, total: 14 } };
  const shedding = () => ({
    overflow: 'active', since: NOW - 3 * 60 * MIN, reason: 'busy', pending: {},
    atCapSince: { heavy: NOW - 60 * MIN }, freeSince: { light: NOW - 60 * MIN, total: NOW - 60 * MIN, simulator: NOW - 60 * MIN },
    shed: {
      heavy: { on: true, since: NOW - 59 * MIN }, light: { on: false, since: null },
      total: { on: false, since: null }, simulator: { on: false, since: null },
    },
    evidenceAt: { heavy: NOW - MIN },
  });
  const web = (n, extra = {}) => runner('laptop', 'o/app-web', n, { labels: ['ci'], ...extra });
  const db = (n, extra = {}) => runner('laptop', 'o/app-db', n, { labels: ['postgres'], ...extra });
  const heavy = { workingLocally: true, lane: 'heavy' };
  const dbRun = (ageMin, over = {}) => ({ id: 77, repo: 'o/app-db', labels: [...BASE, 'postgres'], queuedSinceMs: ageMin * MIN, cause: 'host-saturation', lanes: ['heavy'], ...over });
  const webRun = (id, ageMin) => ({ id, repo: 'o/app-web', labels: [...BASE, 'ci'], queuedSinceMs: ageMin * MIN, cause: 'repo-capacity', lanes: ['heavy'] });
  const step = (over) => decideTiers(input({ config: LANES, state: shedding(), ...over }));
  const act = (r, action) => names(r.decision.actions.filter((a) => a.tier === 'primary'), action);
  const awake = () => Array.from({ length: 6 }, (_, i) => web(i + 1, heavy));

  test('replay 12-23: busy runners that chain jobs no longer keep an old run parked for hours', () => {
    // Six awake runners of a repo with an endless queue, two parked ones of the
    // primary-only repo. The hook runs four heavy jobs of ten minutes, first
    // come first served; a runner that is not drained takes its next job in the
    // gap between two steps, exactly as GitHub hands them out.
    const STEP = 50 * SEC;
    const JOB = 10 * MIN;
    const fleetNow = [1, 2, 3, 4, 5, 6].map((n) => ({ make: (x) => web(n, x), repo: 'web', drain: null, job: { came: n, start: null } }))
      .concat([1, 2].map((n) => ({ make: (x) => db(n, x), repo: 'db', drain: 'drained', job: null })));
    let state = shedding();
    let dbStartedAt = null;
    let dbWaiting = true;
    let maxRunning = 0;
    let dbHeldMs = 0;
    for (let now = NOW; now < NOW + 4 * 60 * MIN && dbStartedAt == null; now += STEP) {
      // The host: jobs end, then the hook admits up to four, then runners that
      // are online and free take a job.
      for (const r of fleetNow) {
        if (r.job?.start != null && now - r.job.start >= JOB) {
          r.job = null;
          if (r.drain) r.drain = 'drained';
        }
        if (!r.job && !r.drain && (r.repo === 'web' || dbWaiting)) {
          r.job = { came: now, start: null };
          if (r.repo === 'db') dbWaiting = false;
        }
      }
      const running = () => fleetNow.filter((r) => r.job?.start != null).length;
      for (const r of fleetNow.filter((x) => x.job && x.job.start == null).sort((a, b) => a.job.came - b.job.came)) {
        if (running() < 4) r.job.start = now;
      }
      maxRunning = Math.max(maxRunning, running());
      const dbJob = fleetNow.find((r) => r.repo === 'db' && r.job);
      if (dbJob) {
        if (dbJob.job.start != null) dbStartedAt = now;
        else dbHeldMs += STEP;
      }
      const runners = fleetNow.map((r) => ({
        ...r.make(r.job ? heavy : {}),
        ...(r.drain ? { drainState: r.job ? 'draining' : 'drained', drainBy: DRAIN_OWNER, ...(r.job ? {} : { ghStatus: 'offline' }) } : {}),
      }));
      const age = (now - NOW) / MIN;
      const queue = [
        ...(dbWaiting ? [dbRun(20 + age)] : []),
        // Leftovers GitHub lists as queued for days with no job (12-24).
        ...[91, 92, 93, 94, 95].map((id) => ({ id, repo: 'o/app-db', labels: [], queuedSinceMs: 16 * 24 * 60 * MIN, cause: 'host-saturation', lanes: null })),
        ...[1, 2, 3, 4, 5, 6, 7, 8].map((id) => webRun(id, 10)),
      ];
      const r = decideTiers(input({ config: LANES, runners, queue, state, now }));
      state = r.state;
      for (const a of r.decision.actions) {
        const it = fleetNow[runners.findIndex((x) => x.name === a.name)];
        if (it) it.drain = a.action === 'drain' ? 'drained' : null;
      }
    }
    assert.ok(dbStartedAt != null, 'the primary-only run never started in four hours');
    assert.ok(dbStartedAt - NOW <= 45 * MIN, `started after ${(dbStartedAt - NOW) / MIN} min`);
    assert.equal(maxRunning, 4, 'never more than the heavy cap');
    assert.equal(dbHeldMs, 0, 'it waited in GitHub\'s queue, not in the hook against its own timeout');
  });

  test('past the wait the lane\'s busy runners stop after their job; nothing is released over the cap', () => {
    const runners = fleet().filter((r) => r.hostId === 'studio').concat(awake(), [db(1, owned()), db(2, owned())]);
    const early = step({ runners, queue: [dbRun(29), webRun(1, 200)] });
    assert.deepEqual(act(early, 'drain'), [], 'under the wait nothing changes');
    assert.deepEqual(early.decision.release.starving, []);
    const r = step({ runners, queue: [dbRun(31), webRun(1, 200)] });
    assert.deepEqual(act(r, 'drain'), awake().map((x) => x.name).sort());
    assert.ok(r.decision.actions.filter((a) => a.action === 'drain').every((a) => /heavy lane reserved for run 77 \(app-db\), queued 31m/.test(a.reason)));
    assert.deepEqual(act(r, 'resume'), [], 'the lane is full: its runner stays parked');
    assert.deepEqual(r.decision.release.starving, [{ run: 77, repo: 'o/app-db', queuedForMs: 31 * MIN, lanes: ['heavy'] }]);
  });

  test('the slot that frees goes to that run, not to a newer one', () => {
    const runners = [1, 2, 3].map((n) => web(n, { ...heavy, drainState: 'draining', drainBy: DRAIN_OWNER }))
      .concat([web(4, owned()), web(5, owned()), db(1, owned()), db(2, owned())]);
    const r = step({ runners, queue: [webRun(1, 25), dbRun(40), webRun(2, 5)] });
    assert.deepEqual(act(r, 'resume'), ['laptop-app-db']);
    assert.deepEqual(r.decision.release.runners, { 'laptop-app-db': 77 });
  });

  test('no reservation for a run an awake runner fits, one GitHub holds, or a lane with room', () => {
    const parked = [db(1, owned())];
    const starving = (runners, q) => step({ runners, queue: [q] }).decision.release.starving.length;
    assert.equal(starving([...awake(), ...parked], dbRun(90)), 1);
    assert.equal(starving([...awake(), ...parked, db(2, { workingLocally: true, lane: 'light' })], dbRun(90)), 0, 'a busy runner that fits takes it next');
    assert.equal(starving([...awake(), ...parked, runner('studio', 'o/app-db', 1, { labels: ['postgres'] })], dbRun(90)), 0, 'an online standby runner fits');
    assert.equal(starving([...awake(), ...parked], dbRun(90, { cause: 'concurrency-block' })), 0);
    assert.equal(starving([...awake(), ...parked], dbRun(90, { lanes: ['light'] })), 0, 'the light lane has a slot: released, not reserved');
  });

  test('only the full lane\'s own members stop: a light repo and an operator\'s drain are left alone', () => {
    const docs = runner('laptop', 'o/app-docs', 1, { workingLocally: true, lane: 'light' });
    const pinned = web(7, { ...heavy, drainState: 'draining', drainBy: null });
    const r = step({
      runners: [...awake(), pinned, docs, db(1, owned())], queue: [dbRun(90)], repoLanes: { 'o/app-docs': { light: 95, heavy: 5, simulator: 0 } },
    });
    assert.deepEqual(act(r, 'drain'), awake().map((x) => x.name).sort());
  });

  test('12-24: a leftover run with no job never reserves, and stands behind every run that has one', () => {
    // GitHub still listed five runs from 12-07 as queued with no jobs, so no labels.
    const leftover = { id: 9, repo: 'o/app-api', labels: [], queuedSinceMs: 16 * 24 * 60 * MIN, cause: 'host-saturation', lanes: null };
    const parked = [runner('laptop', 'o/app-api', 1, owned()), db(1, owned())];
    const alone = step({ runners: [...awake(), ...parked], queue: [leftover, webRun(1, 5)] });
    assert.deepEqual(alone.decision.release.starving, []);
    assert.deepEqual(act(alone, 'drain'), []);
    const both = step({ runners: [...awake(), ...parked], queue: [leftover, dbRun(40)] });
    assert.deepEqual(both.decision.release.starving.map((x) => x.run), [77]);
    // One heavy slot frees: the real job gets it, not the older leftover.
    const three = [1, 2, 3].map((n) => web(n, heavy));
    const freed = step({ runners: [...three, ...parked], queue: [leftover, dbRun(40)] });
    assert.deepEqual(freed.decision.release.runners, { 'laptop-app-db': 77 });
  });

  test('a run that had a slot and did not start reserves again only after another full wait', () => {
    const three = [1, 2, 3].map((n) => web(n, heavy));
    const given = step({ runners: [...three, db(1, owned())], queue: [dbRun(40)] });
    assert.deepEqual(given.decision.release.runners, { 'laptop-app-db': 77 });
    assert.deepEqual(given.state.slotAt, { 77: NOW });
    const later = (min) => {
      const now = NOW + min * MIN;
      return step({ now, state: { ...shedding(), evidenceAt: { heavy: now }, slotAt: given.state.slotAt }, runners: [...awake(), db(1, owned())], queue: [dbRun(40 + min)] });
    };
    assert.deepEqual(later(29).decision.release.starving, []);
    assert.deepEqual(act(later(29), 'drain'), []);
    assert.deepEqual(later(31).decision.release.starving.map((x) => x.run), [77]);
    assert.deepEqual(step({ state: given.state, runners: awake(), queue: [] }).state.slotAt, {}, 'forgotten once it leaves the queue');
  });

  test('FLEET_TIERS_STARVE_AFTER_S sets the wait; 0 turns it off', () => {
    assert.equal(tiersConfigFromEnv({}).starveAfterMs, 30 * MIN);
    assert.equal(tiersConfigFromEnv({ FLEET_TIERS_STARVE_AFTER_S: '600' }).starveAfterMs, 10 * MIN);
    const config = { ...LANES, starveAfterMs: tiersConfigFromEnv({ FLEET_TIERS_STARVE_AFTER_S: '0' }).starveAfterMs };
    const r = step({ config, runners: [...awake(), db(1, owned())], queue: [dbRun(600)] });
    assert.deepEqual(act(r, 'drain'), []);
    assert.deepEqual(r.decision.release.starving, []);
  });
});

describe('12-05: lanes checked against the hook and GitHub, and light repos kept online', () => {
  // forge on 12-05: heavy 4/4 running with one more held, light 0/12, the
  // standby host's twins online (overflow active), agents' jobs light.
  const LANES = { ...CONFIG, park: true, floorRepos: [], primaryOnlyRepos: [], caps: { build: 8, simulator: 2, heavy: 4, light: 12, total: 14 } };
  const heavyJob = (n, extra = {}) => runner('laptop', 'o/app-heavy', n, { labels: ['ci'], workingLocally: true, lane: 'heavy', ...extra });
  const agents = (host, n, extra = {}) => runner(host, 'o/agents', n, { labels: ['ci'], ...extra });
  const web = (host, n, extra = {}) => runner(host, 'o/app-web', n, { labels: ['ci'], ...extra });
  const REPO_LANES = {
    'o/agents': { light: 2217, heavy: 63 },
    'o/app-web': { light: 551, heavy: 208 },
    'o/app-heavy': { heavy: 100 },
  };
  const fleet5 = (over = {}) => [
    heavyJob(1), heavyJob(2), heavyJob(3), heavyJob(4), heavyJob(5),
    agents('laptop', 1), agents('laptop', 2),
    web('laptop', 1), web('laptop', 2),
    agents('studio', 1), web('studio', 1), runner('studio', 'o/app-heavy', 1, { labels: ['ci'] }),
  ].map((r) => ({ ...r, ...(over[r.name] ?? {}) }));
  // The hook: four heavy jobs admitted, the fifth held.
  const HOOK = { runners: {
    'laptop-app-heavy': { lane: 'heavy', waiting: false },
    'laptop-app-heavy-2': { lane: 'heavy', waiting: false },
    'laptop-app-heavy-3': { lane: 'heavy', waiting: false },
    'laptop-app-heavy-4': { lane: 'heavy', waiting: false },
    'laptop-app-heavy-5': { lane: 'heavy', waiting: true },
  } };
  const SHEDDING = {
    overflow: 'active', since: NOW - 14 * 60 * MIN, reason: 'heavy lane 5/4 for 101s', pending: {},
    atCapSince: { heavy: NOW - 34 * MIN }, freeSince: { light: NOW - 60 * MIN, total: NOW - 60 * MIN, simulator: NOW - 60 * MIN },
    evidenceAt: { heavy: NOW - 15 * SEC },
    shed: {
      heavy: { on: true, since: NOW - 14 * 60 * MIN }, light: { on: false, since: null },
      total: { on: false, since: null }, simulator: { on: false, since: null },
    },
  };
  const step = (over = {}) => decideTiers(input({ config: LANES, runners: fleet5(), hook: HOOK, repoLanes: REPO_LANES, state: SHEDDING, ...over }));
  const primaryActs = (r, action) => names(r.decision.actions.filter((a) => a.tier === 'primary'), action);
  const queuedFor = (id, repo, lanes) => ({ id, repo, labels: [...BASE, 'ci'], queuedSinceMs: 20 * MIN, cause: 'repo-capacity', lanes });

  test('heavy 5/4 is four running and one held; the total counts slots; nothing is violated', () => {
    const r = step();
    const { heavy, light, total } = r.decision.lanes;
    assert.deepEqual([heavy.busy, heavy.running, heavy.held, heavy.hook], [5, 4, 1, 5]);
    assert.deepEqual([light.busy, total.busy], [0, 4]);
    assert.equal(heavy.evidenced, true, 'the hook agrees the lane is full');
    assert.deepEqual(r.decision.violations, []);
    assert.deepEqual(r.decision.healed, []);
  });

  test('the overflow reason is the current one, not the sentence from when it switched', () => {
    const r = step();
    assert.equal(r.decision.entryReason, 'heavy lane 5/4 for 101s');
    assert.match(r.decision.reason, /^heavy lane 4\/4 \+1 held for 34m/);
    const later = step({ state: r.state, now: NOW + 10 * MIN, runners: fleet5({ 'laptop-app-heavy-5': { workingLocally: false, ghBusy: false, lane: null } }) });
    assert.match(later.decision.reason, /^heavy lane 4\/4 for 44m/);
    assert.equal(later.decision.since, SHEDDING.since, 'since is still when it switched');
  });

  test('a light repo keeps its idle primary runners while only the heavy lane sheds; a mixed one does not', () => {
    const r = step();
    assert.deepEqual(r.decision.lightRepos, ['o/agents']);
    assert.deepEqual(primaryActs(r, 'drain'), ['laptop-app-web', 'laptop-app-web-2']);
    for (const a of r.decision.actions.filter((x) => x.action === 'drain')) assert.match(a.reason, /heavy lane at cap/);
    // forge 12-05: the controller had already drained them. They come back.
    const back = step({ runners: fleet5({ 'laptop-agents': owned(), 'laptop-agents-2': owned() }) });
    assert.deepEqual(primaryActs(back, 'resume'), ['laptop-agents', 'laptop-agents-2']);
    // Too few jobs to judge, or a share under 90 %: a member of the heavy lane.
    for (const counts of [{ light: 10 }, { light: 85, heavy: 15 }]) {
      const mixed = step({ repoLanes: { ...REPO_LANES, 'o/agents': counts } });
      assert.ok(primaryActs(mixed, 'drain').includes('laptop-agents'), JSON.stringify(counts));
    }
  });

  test('a runner registered for short jobs only stays online while the heavy lane sheds', () => {
    const short = (host, extra = {}) => ({ ...runner(host, 'o/app-web', 1, extra), name: `${host}-app-web-light`, dirName: 'app-web-light', labels: [...BASE, 'light', 'light-only'] });
    const r = step({ runners: [...fleet5(), short('laptop')] });
    assert.deepEqual(r.decision.lightOnly, ['laptop-app-web-light']);
    assert.deepEqual(primaryActs(r, 'drain'), ['laptop-app-web', 'laptop-app-web-2'], 'its siblings are parked, it is not');
    // Drained by the controller before it knew: it comes back with nothing queued for it.
    const back = step({ runners: [...fleet5(), short('laptop', owned())] });
    assert.deepEqual(primaryActs(back, 'resume'), ['laptop-app-web-light']);
    // GitHub did not answer, so its labels are unknown: the last reading stands.
    const blind = step({ state: r.state, runners: [...fleet5(), { ...short('laptop'), labels: [] }] });
    assert.ok(!primaryActs(blind, 'drain').includes('laptop-app-web-light'));
    // An operator's drain is left alone.
    const operators = step({ runners: [...fleet5(), short('laptop', operator())] });
    assert.ok(!primaryActs(operators, 'resume').includes('laptop-app-web-light'));
    // Off: a runner like any other.
    const off = step({ config: { ...LANES, lightOnlyLabel: '' }, runners: [...fleet5(), short('laptop')] });
    assert.deepEqual(off.decision.lightOnly, []);
    assert.ok(primaryActs(off, 'drain').includes('laptop-app-web-light'));
  });

  test('a busy short-job runner is not stopped for a run the heavy lane is reserved for', () => {
    const starvedRun = { id: 9, repo: 'o/solo', labels: [...BASE, 'ci'], queuedSinceMs: 60 * MIN, cause: 'repo-capacity', lanes: ['heavy'] };
    const solo = runner('laptop', 'o/solo', 1, { labels: ['ci'], ...owned() });
    const busyShort = { ...runner('laptop', 'o/app-web', 1, { workingLocally: true, ghBusy: true, lane: 'light' }), name: 'laptop-app-web-light', dirName: 'app-web-light', labels: [...BASE, 'light', 'light-only'] };
    const r = step({ runners: [...fleet5(), solo, busyShort], queue: [starvedRun] });
    assert.deepEqual(r.decision.release.starving.map((x) => x.run), [9]);
    assert.ok(primaryActs(r, 'drain').includes('laptop-app-heavy'), 'the heavy runners stop after their job');
    assert.ok(!primaryActs(r, 'drain').includes('laptop-app-web-light'));
  });

  test('the light lane takes a queued run on the primary even when the repo has a standby twin', () => {
    const r = step({ queue: [queuedFor(7, 'o/app-web', ['heavy', 'light'])] });
    assert.deepEqual(Object.entries(r.decision.release.runners), [['laptop-app-web', 7]]);
    assert.deepEqual(primaryActs(r, 'drain'), ['laptop-app-web-2'], 'the slotted runner stays online');
    // Drained onto its twin earlier: brought back for the light run.
    const parked = step({ runners: fleet5({ 'laptop-app-web': owned(), 'laptop-app-web-2': owned() }), queue: [queuedFor(7, 'o/app-web', ['light'])] });
    assert.deepEqual(primaryActs(parked, 'resume'), ['laptop-app-web']);
    assert.match(parked.decision.actions.find((a) => a.action === 'resume').reason, /slot is free for queued run 7/);
    // A heavy run still goes to the twin: nothing is released for it.
    const heavy = step({ queue: [queuedFor(8, 'o/app-web', ['heavy'])] });
    assert.deepEqual(heavy.decision.release.runners, {});
    assert.deepEqual(primaryActs(heavy, 'drain'), ['laptop-app-web', 'laptop-app-web-2']);
  });

  test('a Worker GitHub reports idle past the grace is a phantom: left out, reported, and the lane opens', () => {
    // Five Workers, none held by the hook's log, one of them on a runner GitHub says is idle.
    const runners = fleet5({ 'laptop-app-heavy-5': { ghBusy: false } });
    const hook = { runners: { ...HOOK.runners, 'laptop-app-heavy-5': undefined } };
    delete hook.runners['laptop-app-heavy-4'];
    let r = step({ runners, hook });
    assert.equal(r.decision.lanes.heavy.busy, 5, 'trusted within the grace');
    assert.deepEqual(r.decision.phantoms, []);
    r = step({ runners, hook, state: r.state, now: NOW + 3 * MIN });
    assert.deepEqual(r.decision.phantoms, ['laptop-app-heavy-5']);
    assert.ok(r.decision.violations.some((v) => v.id === 'phantom-worker'));
    assert.equal(r.decision.lanes.heavy.busy, 4);
  });

  test('a count the hook does not back is trusted for the grace, then counted as the hook counts it', () => {
    // Four heavy Workers, but the hook's log has only two of them holding a slot.
    const runners = fleet5({ 'laptop-app-heavy-5': { workingLocally: false, ghBusy: false, lane: null } });
    const hook = { runners: { 'laptop-app-heavy': { lane: 'heavy', waiting: false }, 'laptop-app-heavy-2': { lane: 'heavy', waiting: false } } };
    let r = step({ runners, hook, state: { ...SHEDDING, evidenceAt: {} } });
    assert.equal(r.decision.lanes.heavy.atCap, true);
    assert.equal(r.decision.lanes.heavy.evidenced, false);
    assert.ok(!r.decision.triggers.some((t) => t.id === 'primary-at-cap'), 'no evidence, no trigger');
    r = step({ runners, hook, state: r.state, now: NOW + 3 * MIN + SEC });
    assert.equal(r.decision.lanes.heavy.atCap, false);
    assert.equal(r.decision.lanes.heavy.busy, 2);
    assert.ok(r.decision.violations.some((v) => v.id === 'hook-disagrees' && v.lane === 'heavy'));
  });

  test('a lane does not start shedding on a count nothing else backs', () => {
    const open = { ...SHEDDING, shed: { ...SHEDDING.shed, heavy: { on: false, since: NOW - 60 * MIN } }, evidenceAt: {} };
    const runners = fleet5({ 'laptop-app-heavy-5': { workingLocally: false, ghBusy: false, lane: null } });
    const r = step({ runners, hook: { runners: {} }, state: open });
    assert.equal(r.decision.lanes.heavy.shedding, false);
    assert.deepEqual(primaryActs(r, 'drain'), []);
  });

  test('shedding past shedNoEvidenceMs with nothing to back it stops at once and resumes its runners', () => {
    // The hold would keep it shedding another hour; nothing has shown the lane full for 31 min.
    const config = { ...LANES, selfMinHoldMs: 120 * MIN };
    const runners = fleet5({
      'laptop-app-heavy-4': { workingLocally: false, ghBusy: false, lane: null },
      'laptop-app-heavy-5': { workingLocally: false, ghBusy: false, lane: null },
      'laptop-app-web': owned(), 'laptop-app-web-2': owned(),
    });
    const state = { ...SHEDDING, shed: { ...SHEDDING.shed, heavy: { on: true, since: NOW - 40 * MIN } }, evidenceAt: { heavy: NOW - 31 * MIN }, freeSince: { ...SHEDDING.freeSince, heavy: NOW - 31 * MIN }, atCapSince: {} };
    const r = step({ config, runners, state });
    assert.equal(r.decision.healed.length, 1);
    assert.equal(r.decision.healed[0].lane, 'heavy');
    assert.equal(r.decision.lanes.heavy.shedding, false);
    assert.deepEqual(primaryActs(r, 'resume'), ['laptop-app-web', 'laptop-app-web-2']);
    // With evidence 29 min ago the hold stands.
    const held = step({ config, runners, state: { ...state, evidenceAt: { heavy: NOW - 29 * MIN } } });
    assert.deepEqual(held.decision.healed, []);
    assert.deepEqual(primaryActs(held, 'resume'), []);
  });

  test('a restart while the heavy lane sheds holds the heavy lane only: light repos and light runs come back at once', () => {
    const runners = fleet5({ 'laptop-agents': owned(), 'laptop-agents-2': owned(), 'laptop-app-web': owned(), 'laptop-app-web-2': owned() });
    const r = step({ runners, state: null });
    assert.equal(r.decision.lanes.heavy.shedding, true);
    assert.equal(r.decision.lanes.light.shedding, false, 'the drains were the heavy lane\'s');
    assert.deepEqual(primaryActs(r, 'resume'), ['laptop-agents', 'laptop-agents-2']);
    // Nothing at cap at the restart: every lane holds, as before.
    const idle = fleet5({ 'laptop-app-heavy-4': { workingLocally: false, ghBusy: false, lane: null }, 'laptop-app-heavy-5': { workingLocally: false, ghBusy: false, lane: null }, 'laptop-app-web': owned() });
    const quiet = step({ runners: idle, state: null, hook: { runners: {} } });
    assert.equal(quiet.decision.lanes.heavy.shedding, true);
    assert.equal(quiet.decision.lanes.light.shedding, true);
  });

  test('a timer in the future is reset to now and reported', () => {
    const r = step({ state: { ...SHEDDING, atCapSince: { heavy: NOW + 5 * MIN } } });
    assert.ok(r.decision.violations.some((v) => v.id === 'clock'));
    assert.equal(r.decision.lanes.heavy.atCapForMs, 0);
  });

  test('tiersConfigFromEnv reads the evidence settings', () => {
    const c = tiersConfigFromEnv({
      FLEET_TIERS_LIGHT_REPO_PCT: '95', FLEET_TIERS_LIGHT_REPO_MIN_JOBS: '50', FLEET_TIERS_PHANTOM_GRACE_S: '240',
      FLEET_TIERS_HOOK_GRACE_S: '120', FLEET_TIERS_SHED_NO_EVIDENCE_S: '900',
    });
    assert.deepEqual([c.lightRepoShare, c.lightRepoMinJobs, c.phantomGraceMs, c.hookGraceMs, c.shedNoEvidenceMs], [0.95, 50, 240_000, 120_000, 900_000]);
    const d = tiersConfigFromEnv({});
    assert.deepEqual([d.lightRepoShare, d.lightRepoMinJobs, d.shedNoEvidenceMs], [0.9, 20, 1_800_000]);
    assert.equal(d.lightOnlyLabel, 'light-only');
    assert.equal(tiersConfigFromEnv({ FLEET_TIERS_LIGHT_ONLY_LABEL: 'Quick ' }).lightOnlyLabel, 'quick');
    assert.equal(tiersConfigFromEnv({ FLEET_TIERS_LIGHT_ONLY_LABEL: '' }).lightOnlyLabel, 'light-only', 'the plist writes an unset setting as empty');
    assert.equal(tiersConfigFromEnv({ FLEET_TIERS_LIGHT_ONLY_LABEL: '0' }).lightOnlyLabel, '');
  });
});

describe('the night rule on standby hosts (FLEET_TIERS_NIGHT_MODE)', () => {
  // 12-01..12-04: the coordinator moved to forge, the night cap (which caps
  // only the coordinator's own runners) went off, and overflow woke all of
  // ultra's runners at night: 715, 487 and 1,436 CI jobs between 22:00 and
  // 06:00 while ultra's night queue waited behind "16 CI jobs are running".
  const NIGHT = { mode: 'enforce', active: true, maxBusy: 2, until: '06:00', window: '22:00-06:00', timeZone: 'America/New_York' };
  const DAY = { ...NIGHT, active: false, until: null };
  const ACTIVE = { overflow: 'active', since: NOW - 20 * MIN, reason: 'busy', pending: {} };
  const queued = (id, repo, ageMin, labels = []) => ({ id, repo, labels: [...BASE, ...labels], queuedSinceMs: ageMin * MIN, cause: 'runner-down' });
  // A repo only the standby host serves: its ci runner has no twin anywhere.
  const tv = (extra = {}) => runner('studio', 'o/app-tv', 1, { labels: ['tv'], ...extra });
  // Overflow woken by a dead runner on the primary, the trigger of 12-06.
  const step = (over = {}) => decideTiers(input({
    state: ACTIVE,
    primary: { id: 'laptop', lastHeartbeat: NOW, memPressure: 'normal', rungs: ['dead-service'] },
    ...over,
  }));

  test('outside the window it changes nothing', () => {
    const runners = fleet();
    const queue = [queued(11, 'o/app-web', 5, ['ci'])];
    const without = step({ runners, queue });
    const day = step({ runners, queue, night: DAY });
    assert.deepEqual(day.decision.actions, without.decision.actions);
    assert.equal(day.decision.night.active, false);
    assert.match(day.decision.night.reason, /outside the window \(22:00-06:00\)/);
    // Overflow active: every standby runner stays online by day.
    assert.deepEqual(names(without.decision.actions, 'drain'), []);
  });

  test('inside it, at most maxBusy busy on the standby host: one slot for the oldest run, the rest drained', () => {
    const runners = fleet({ 'studio-app-api': { workingLocally: true } });
    const queue = [queued(12, 'o/app-web', 3, ['ci']), queued(11, 'o/app-web', 5, ['ci'])];
    const r = step({ runners, queue, night: NIGHT });
    assert.equal(r.decision.overflow, 'active', 'the tier stays active; the rule only meters it');
    assert.deepEqual(r.decision.night.slotted, { 'studio-app-web': 11 });
    // The floor runner too: the night queue counts every Worker on the host.
    assert.deepEqual(names(r.decision.actions, 'drain'), ['studio-app-ios', 'studio-app-web-2']);
    assert.ok(r.decision.actions.every((a) => /^night rule: at most 2 busy CI runners on studio until 06:00/.test(a.reason)));
    assert.deepEqual(r.decision.night.hosts, [{ id: 'studio', name: 'studio', busy: 1, maxBusy: 2, slots: 1, waiting: 1, onlyWaiting: 0 }]);
    assert.match(r.decision.night.reason, /studio: at most 2 busy CI runners until 06:00: 1 busy, 1 slot\(s\), 1 run\(s\) waiting/);
    assert.deepEqual(names(r.decision.night.actions), ['studio-app-ios', 'studio-app-web-2']);
  });

  test('a busy runner is never stopped; over the cap it is drained to stop after its job', () => {
    const runners = fleet({ 'studio-app-api': { workingLocally: true }, 'studio-app-web': { workingLocally: true }, 'studio-app-web-2': { workingLocally: true } });
    const r = step({ runners, night: NIGHT });
    assert.deepEqual(names(r.decision.actions, 'drain'), ['studio-app-api', 'studio-app-ios', 'studio-app-web', 'studio-app-web-2']);
    const busyOnes = r.decision.actions.filter((a) => a.name !== 'studio-app-ios');
    assert.ok(busyOnes.every((a) => /3 busy on studio, over 2: stops after its current job/.test(a.reason)));
  });

  test('maxBusy 0: nothing runs on the standby host at night, and runs queue for the primary', () => {
    const runners = fleet();
    const r = step({ runners, queue: [queued(11, 'o/app-web', 5, ['ci'])], night: { ...NIGHT, maxBusy: 0 } });
    assert.deepEqual(r.decision.night.slotted, {});
    assert.deepEqual(names(r.decision.actions, 'drain'), ['studio-app-api', 'studio-app-ios', 'studio-app-web', 'studio-app-web-2']);
    // Already drained: nothing more is sent, and nothing comes back.
    const parked = fleet({ ...resting(), 'studio-app-ios': owned() });
    const again = step({ runners: parked, queue: [queued(11, 'o/app-web', 5, ['ci'])], night: { ...NIGHT, maxBusy: 0 } });
    assert.deepEqual(again.decision.actions, []);
  });

  test('a run only the standby host can take gets a slot before an older run the primary could take', () => {
    const runners = [...fleet(), tv()];
    const queue = [queued(11, 'o/app-web', 30, ['ci']), queued(12, 'o/app-tv', 2, ['tv'])];
    const r = step({ runners, queue, night: { ...NIGHT, maxBusy: 1 } });
    assert.deepEqual(r.decision.sole, ['studio-app-tv']);
    assert.deepEqual(r.decision.night.slotted, { 'studio-app-tv': 12 });
    assert.ok(!names(r.decision.actions).includes('studio-app-tv'));
  });

  test('with no slot, a standby-only run waits for the window to end, then its runner comes back', () => {
    const runners = [...fleet(), tv()];
    const queue = [queued(12, 'o/app-tv', 2, ['tv'])];
    const night = step({ runners, queue, night: { ...NIGHT, maxBusy: 0 } });
    assert.ok(names(night.decision.actions, 'drain').includes('studio-app-tv'));
    assert.match(night.decision.night.reason, /1 run\(s\) waiting \(1 only studio can run\)/);
    const parked = [...fleet({ ...resting(), 'studio-app-ios': owned() }), tv(owned())];
    const morning = step({ runners: parked, queue, night: DAY, state: night.state });
    assert.ok(names(morning.decision.actions, 'resume').includes('studio-app-tv'));
    // ...or, at night, as soon as a slot frees.
    const slot = step({ runners: parked, queue, night: { ...NIGHT, maxBusy: 1 }, state: night.state });
    assert.deepEqual(slot.decision.actions.map((a) => [a.name, a.action]), [['studio-app-tv', 'resume']]);
    assert.match(slot.decision.actions[0].reason, /night rule: a slot on studio for queued run 12/);
  });

  test('a twin covering a self-drained primary runner is drained anyway; the primary runner is then twinless', () => {
    const runners = fleet({ 'laptop-app-web': owned() });
    const quiet = { ...STANDBY_STATE, overflow: 'standby' };
    const without = decideTiers(input({ runners, state: quiet }));
    assert.ok(without.decision.deferred.some((d) => d.name === 'studio-app-web' && /covering/.test(d.reason)));
    const r = decideTiers(input({ runners, state: quiet, night: { ...NIGHT, maxBusy: 0 } }));
    assert.ok(names(r.decision.actions, 'drain').includes('studio-app-web'));
  });

  test('observe: the tiers act as without the rule, and the log line says what it would do', () => {
    const runners = fleet({ 'studio-app-api': { workingLocally: true } });
    const queue = [queued(11, 'o/app-web', 5, ['ci'])];
    const without = step({ runners, queue });
    const r = step({ runners, queue, night: { ...NIGHT, mode: 'observe' } });
    assert.deepEqual(r.decision.actions, without.decision.actions);
    assert.equal(r.decision.night.mode, 'observe');
    assert.deepEqual(r.decision.night.actions.map((a) => [a.name, a.action]), [['studio-app-ios', 'drain'], ['studio-app-web-2', 'drain']]);
  });

  test('off, an unknown mode, or the tiers off: no rule', () => {
    const runners = fleet();
    const without = step({ runners });
    for (const mode of ['off', 'enforec']) {
      const r = step({ runners, night: { ...NIGHT, mode } });
      assert.deepEqual(r.decision.actions, without.decision.actions);
      assert.equal(r.decision.night.mode, 'off');
      assert.equal(r.decision.night.reason, 'off');
    }
    const tiersOff = step({ runners: fleet(resting()), night: NIGHT, config: { ...CONFIG, mode: 'off' } });
    assert.deepEqual(names(tiersOff.decision.actions, 'drain'), []);
    assert.equal(tiersOff.decision.night.active, false);
  });
});

// 2026-12-10..24: 53 of contoso's light jobs waited over ten minutes on forge with
// its runners parked and the light lane nearly empty. The run stood in the queue
// with its first queued job's labels, and that job asked for `ultra`.
describe('a run whose queued jobs ask for different labels', () => {
  const LANES = { ...CONFIG, park: true, floorRepos: [], caps: { build: 8, simulator: 2, heavy: 4, light: 12, total: 14 } };
  const shedding = (now = NOW) => ({
    overflow: 'active', since: now - 60 * MIN, reason: 'busy', pending: {},
    atCapSince: { heavy: now - 20 * MIN }, freeSince: { light: now - 60 * MIN, total: now - 60 * MIN, simulator: now - 60 * MIN },
    shed: {
      heavy: { on: true, since: now - 19 * MIN }, light: { on: false, since: null },
      total: { on: false, since: null }, simulator: { on: false, since: null },
    },
    evidenceAt: { heavy: now },
  });
  const job = (name, labels, status = 'queued') => ({ name, status, labels: ['self-hosted', 'macOS', ...labels] });
  const laneOf = (repo, name) => (/^(build|admin)/.test(name) ? 'heavy' : 'light');
  const RUN = { id: 5, repo: 'o/app-web', labels: ['self-hosted', 'macOS', 'ultra'], queuedSinceMs: 12 * MIN, cause: 'repo-capacity' };
  const JOBS = [job('admin', ['ultra']), job('checks', ['ci']), job('build', ['ci']), job('contracts', ['ci'], 'completed')];
  const entries = (over = {}, jobs = JOBS) => queueEntries({ ...RUN, ...over }, jobs, { laneOf, causeOf: () => 'host-saturation' });
  const heavy = { workingLocally: true, lane: 'heavy' };
  // The primary's heavy lane is full of another repo's jobs; app-web's two
  // runners there are parked; its `ultra` runner is on the standby host, busy.
  const host = (over = {}) => [
    ...[1, 2, 3, 4].map((n) => runner('laptop', 'o/app-api', n, { labels: ['ci'], ...heavy })),
    runner('laptop', 'o/app-web', 1, { labels: ['ci'], ...owned(), ...over }),
    runner('laptop', 'o/app-web', 2, { labels: ['ci'], ...owned(), ...over }),
    runner('studio', 'o/app-web', 1, { labels: ['ultra'], workingLocally: true }),
  ];
  const step = (over) => decideTiers(input({ config: LANES, state: shedding(over.now), ...over }));
  const resumed = (r) => names(r.decision.actions.filter((a) => a.tier === 'primary'), 'resume');

  test('queueEntries: one entry per label set, each with its own lanes and cause', () => {
    const e = entries();
    assert.deepEqual(e.map((x) => [x.id, x.labels.at(-1), x.lanes, x.cause]), [
      [5, 'ultra', ['heavy'], 'repo-capacity'],
      [5, 'ci', ['light', 'heavy'], 'host-saturation'],
    ]);
    assert.equal(new Set(e.map((x) => x.key)).size, 2);
    const reordered = entries({}, [...JOBS].reverse());
    assert.deepEqual(new Set(reordered.map((x) => x.key)), new Set(e.map((x) => x.key)), 'a key does not depend on the job order');
  });

  test('queueEntries: no job known, only GitHub-hosted jobs, no lanes', () => {
    assert.deepEqual(entries({ labels: [] }, null).map((x) => [x.labels, x.lanes, x.cause]), [[[], null, 'repo-capacity']]);
    const hosted = entries({ labels: ['macos-latest'], cause: 'github-hosted' }, [{ name: 'x', status: 'queued', labels: ['macos-latest'] }]);
    assert.deepEqual(hosted.map((x) => [x.labels, x.cause]), [[['macos-latest'], 'github-hosted']]);
    assert.deepEqual(queueEntries(RUN, JOBS).map((x) => x.lanes), [null, null]);
  });

  test('its light job gets a parked runner while the heavy lane is full, whichever job comes first', () => {
    const asOneEntry = step({ runners: host(), queue: [{ ...RUN, lanes: ['heavy', 'light'] }] });
    assert.deepEqual(resumed(asOneEntry), [], 'the flaw: the first job\'s labels fit no primary runner');
    for (const jobs of [JOBS, [...JOBS].reverse()]) {
      const r = step({ runners: host(), queue: entries({}, jobs) });
      assert.deepEqual(resumed(r), ['laptop-app-web'], 'one runner for the one entry that fits');
      assert.equal(r.decision.release.slots.light, 11);
      assert.equal(r.decision.release.slots.heavy, 0);
    }
  });

  test('a job the primary cannot take no longer lends its lane to one it can', () => {
    const jobs = [job('build', ['ci']), job('checks', ['ultra'])];
    const r = step({ runners: host(), queue: entries({}, jobs) });
    assert.deepEqual(resumed(r), [], 'only the heavy job fits here, and the heavy lane is full');
  });

  test('GitHub hands the released runner the heavy job: it counts heavy, and no heavy run is released', () => {
    const now = NOW + MIN;
    const runners = host().map((r) => (r.name === 'laptop-app-web' ? { ...r, ...heavy, ghBusy: true, drainState: null, drainBy: null, ghStatus: 'online' } : r));
    const r = step({ now, runners, queue: [...entries({}, JOBS.filter((j) => j.name !== 'build')), { id: 6, key: 'other', repo: 'o/app-web', labels: ['ci'], queuedSinceMs: 40 * MIN, cause: 'host-saturation', lanes: ['heavy'] }] });
    assert.equal(r.decision.lanes.heavy.running, 4);
    assert.equal(r.decision.lanes.heavy.held, 1);
    assert.deepEqual(Object.values(r.decision.release.runners), [5], 'the light entry only');
  });

  test('the disk floor and a full total still give it nothing', () => {
    const primary = { id: 'laptop', lastHeartbeat: NOW, memPressure: 'normal', rungs: [], cannotAdmit: { reason: '140 GB disk free, below the 150 GB floor' } };
    assert.deepEqual(resumed(step({ runners: host(), queue: entries(), primary })), []);
    const full = { ...LANES, caps: { ...LANES.caps, total: 4 } };
    assert.deepEqual(resumed(step({ runners: host(), queue: entries(), config: full })), []);
  });

  test('the night rule still gives a standby host its slots only, and counts a run once', () => {
    const runners = [
      ...host().filter((r) => r.hostId === 'laptop'),
      runner('studio', 'o/app-web', 1, { labels: ['ultra'] }),
      runner('studio', 'o/app-web', 2, { labels: ['ci', 'ultra'] }),
      runner('studio', 'o/app-api', 1, { labels: ['ci'], workingLocally: true }),
    ];
    const night = { mode: 'enforce', active: true, maxBusy: 1, until: '06:00' };
    const r = step({ runners, queue: entries({}, [job('admin', ['ultra']), job('shots', ['ultra', 'ci'])]), night });
    assert.deepEqual(r.decision.night.slotted, {});
    assert.equal(r.decision.night.hosts[0].waiting, 1, 'two entries, one run');
    const free = step({ runners, queue: entries(), night: { ...night, maxBusy: 2 } });
    assert.equal(Object.keys(free.decision.night.slotted).length, 1);
  });

  test('a slot given to one entry does not reset the other one\'s wait', () => {
    const queue = entries({ queuedSinceMs: 40 * MIN }, [job('checks', ['ci']), job('build', ['ci', 'big'])]);
    const runners = [...host(), runner('laptop', 'o/app-web', 3, { labels: ['big', 'ci'], ...owned() })];
    const first = step({ runners, queue });
    assert.deepEqual(first.decision.release.starving.map((x) => [x.run, x.lanes]), [[5, ['heavy']]]);
    const again = step({ now: NOW + MIN, runners, queue, state: { ...shedding(NOW + MIN), slotAt: first.state.slotAt } });
    assert.deepEqual(again.decision.release.starving.map((x) => x.run), [5], 'the light entry had a slot, the heavy one still waits');
  });
});

// 2026-12-26: a PR's run labeled `priority` waited behind a parked runner while
// slots went to the oldest runs first: only the admission hook read the label,
// and a job reaches the hook on a runner.
describe('a queued run of a PR with the priority label', () => {
  const LANES = { ...CONFIG, park: true, caps: { build: 8, simulator: 0, heavy: 4, light: 12, total: 14 } };
  const shedding = (over = {}) => ({
    overflow: 'active', since: NOW - 3 * 60 * MIN, reason: 'busy', pending: {},
    atCapSince: { heavy: NOW - 60 * MIN }, freeSince: { light: NOW - 60 * MIN, total: NOW - 60 * MIN },
    shed: { heavy: { on: true, since: NOW - 59 * MIN }, light: { on: false, since: null }, total: { on: false, since: null } },
    evidenceAt: { heavy: NOW - MIN },
    ...over,
  });
  const heavy = { workingLocally: true, lane: 'heavy' };
  const web = (n, extra = {}) => runner('laptop', 'o/app-web', n, extra);
  const db = (n, extra = {}) => runner('laptop', 'o/app-db', n, extra);
  const api = (n, extra = {}) => runner('laptop', 'o/app-api', n, extra);
  const run = (id, repo, ageMin, over = {}) => ({ id, repo: `o/${repo}`, labels: BASE, queuedSinceMs: ageMin * MIN, cause: 'host-saturation', lanes: ['heavy'], ...over });
  const label = { priority: true, pr: 12 };
  const busyWeb = (n) => Array.from({ length: n }, (_, i) => web(i + 1, heavy));
  const step = (over) => decideTiers(input({ config: LANES, state: shedding(), ...over }));
  const act = (r, action) => names(r.decision.actions.filter((a) => a.tier === 'primary'), action);

  test('gets the free slot ahead of older runs, a starved one included', () => {
    const runners = [...busyWeb(3), db(1, owned()), api(1, owned())];
    const queue = (over) => [run(1, 'app-db', 14 * 60), run(2, 'app-api', 5, over)];
    assert.deepEqual(step({ runners, queue: queue() }).decision.release.runners, { 'laptop-app-db': 1 });
    const r = step({ runners, queue: queue(label) });
    assert.deepEqual(r.decision.release.runners, { 'laptop-app-api': 2 });
    assert.deepEqual(act(r, 'resume'), ['laptop-app-api']);
    assert.match(r.decision.actions.find((a) => a.name === 'laptop-app-api').reason, /queued priority run 2/);
  });

  test('its slot used, the next one is owed to the starved run, then it is a labeled run\'s turn again', () => {
    const queue = [run(1, 'app-db', 90), run(2, 'app-api', 5, label), run(3, 'app-api', 4, label)];
    const parked = [db(1, owned()), api(1, owned()), api(2, owned())];
    const a = step({ runners: [...busyWeb(3), ...parked], queue });
    assert.deepEqual(a.decision.release.runners, { 'laptop-app-api': 2 });
    // Not used yet: nothing changes hands while its runner starts.
    const waiting = step({ state: { ...shedding(), given: a.state.given, owed: a.state.owed }, runners: [...busyWeb(3), db(1, owned()), api(1), api(2, owned())], queue });
    assert.deepEqual(waiting.decision.release.runners, { 'laptop-app-api': 2 });
    // Used: run 2 left the queue. One slot is free again.
    const b = step({ state: { ...shedding(), given: a.state.given }, runners: [...busyWeb(2), db(1, owned()), api(1, heavy), api(2, owned())], queue: [queue[0], queue[2]] });
    assert.equal(b.state.owed.heavy, true);
    assert.deepEqual(b.decision.release.runners, { 'laptop-app-db': 1 });
    const c = step({ state: { ...shedding(), given: b.state.given, owed: b.state.owed }, runners: [...busyWeb(1), db(1, heavy), api(1, heavy), api(2, owned())], queue: [run(4, 'app-db', 80), queue[2]] });
    assert.equal(c.state.owed.heavy, undefined);
    assert.deepEqual(c.decision.release.runners, { 'laptop-app-api-2': 3 });
    // Two free slots: one each.
    const two = step({ state: shedding(), runners: [...busyWeb(2), ...parked], queue });
    assert.deepEqual(two.decision.release.runners, { 'laptop-app-api': 2, 'laptop-app-db': 1 });
  });

  test('a label in one lane owes nothing in another', () => {
    const state = shedding({ given: { 'laptop-app-api': { key: 9, label: true, lanes: ['light', 'total'] } } });
    const r = step({ state, runners: [...busyWeb(3), db(1, owned()), api(1, owned())], queue: [run(1, 'app-db', 90), run(2, 'app-api', 5, label)] });
    assert.equal(r.state.owed.light, undefined, 'nobody starved waits for the light lane');
    assert.deepEqual(r.decision.release.runners, { 'laptop-app-api': 2 });
  });

  test('in a full lane it reserves the next slot at once, not after the starvation wait', () => {
    const runners = [...busyWeb(4), api(1, owned())];
    const plain = step({ runners, queue: [run(2, 'app-api', 1)] });
    assert.deepEqual(act(plain, 'drain'), []);
    const r = step({ runners, queue: [run(2, 'app-api', 1, label)] });
    assert.deepEqual(act(r, 'drain'), busyWeb(4).map((x) => x.name).sort());
    assert.deepEqual(act(r, 'resume'), [], 'nothing is held in the hook: the next slot frees here');
    assert.deepEqual(r.decision.release.starving, [{ run: 2, repo: 'o/app-api', queuedForMs: MIN, lanes: ['heavy'], priority: true, pr: 12 }]);
    assert.match(r.decision.actions[0].reason, /reserved for priority run 2 \(app-api\)/);
    const off = step({ config: { ...LANES, starveAfterMs: 0 }, runners, queue: [run(2, 'app-api', 1, label)] });
    assert.deepEqual(act(off, 'drain'), [], 'FLEET_TIERS_STARVE_AFTER_S=0 turns reservations off');
  });

  test('with jobs held in the hook its runner comes back over the cap, where the hook starts its job next', () => {
    const runners = [...busyWeb(6), api(1, owned()), db(1, owned())];
    const over = (queue, state = shedding()) => step({ state, runners, queue }).decision.release.runners;
    assert.deepEqual(over([run(2, 'app-api', 1, label)]), { 'laptop-app-api': 2 });
    assert.deepEqual(over([run(2, 'app-api', 1)]), {});
    assert.deepEqual(over([run(1, 'app-api', 9), run(2, 'app-api', 1, label)]), {},
      'GitHub would hand the runner the older job, which has no label in the hook');
    assert.deepEqual(over([run(2, 'app-api', 2, label), run(3, 'app-db', 1, label)]), { 'laptop-app-api': 2 }, 'one at a time');
    assert.deepEqual(over([run(1, 'app-db', 90), run(2, 'app-api', 1, label)], shedding({ owed: { heavy: true } })), {}, 'not while a starved run is owed the slot');
  });

  test('a busy runner it needs is kept awake through a reservation, and called back if already stopping', () => {
    const queue = [run(1, 'app-db', 90), run(5, 'app-api', 30), run(2, 'app-api', 5, label)];
    const r = step({ runners: [...busyWeb(3), api(1, heavy), db(1, owned())], queue });
    assert.deepEqual(act(r, 'drain'), busyWeb(3).map((x) => x.name).sort());
    assert.deepEqual(r.decision.release.kept, { 'laptop-app-api': 2 });
    const plain = step({ runners: [...busyWeb(3), api(1, heavy), db(1, owned())], queue: queue.slice(0, 2) });
    assert.ok(act(plain, 'drain').includes('laptop-app-api'));
    const back = step({ runners: [...busyWeb(3), api(1, { ...heavy, drainState: 'draining', drainBy: DRAIN_OWNER }), db(1, owned())], queue });
    assert.deepEqual(act(back, 'resume'), ['laptop-app-api']);
    const theirs = step({ runners: [...busyWeb(3), api(1, { ...heavy, drainState: 'draining', drainBy: null }), db(1, owned())], queue });
    assert.deepEqual(act(theirs, 'resume'), [], 'an operator\'s drain is left alone');
  });

  test('kept runners leave a starved run\'s lane one slot', () => {
    const repos = ['app-a', 'app-b', 'app-c', 'app-d'];
    const runners = [...repos.map((x) => runner('laptop', `o/${x}`, 1, heavy)), db(1, owned())];
    const labeled = repos.map((x, i) => run(10 + i, x, 5, label));
    const r = step({ runners, queue: [run(1, 'app-db', 90), ...labeled] });
    assert.equal(Object.keys(r.decision.release.kept).length, 3);
    assert.equal(act(r, 'drain').length, 1);
    assert.equal(Object.keys(step({ runners, queue: labeled }).decision.release.kept).length, 4, 'nobody starved: all of them');
  });

  test('one GitHub holds itself does not keep the lane reserved', () => {
    // Its runner was brought back, idle and online, and the run did not start.
    const a = step({ runners: [...busyWeb(3), api(1)], queue: [run(2, 'app-api', 5, label)] });
    assert.deepEqual(a.state.slotAt, { 2: NOW });
    const later = (over) => step({ state: shedding({ slotAt: a.state.slotAt, ...over }), runners: [...busyWeb(4), api(1, owned())], queue: [run(2, 'app-api', 6, label)] });
    assert.deepEqual(later().decision.release.starving, []);
    // But a runner that took an older job of the repo was no offer to it.
    const took = step({ state: shedding({ slotAt: a.state.slotAt, given: a.state.given }), runners: [...busyWeb(3), api(1, heavy)], queue: [run(2, 'app-api', 6, label)] });
    assert.deepEqual(took.state.slotAt, {});
    // A resume still on its way is no offer either.
    assert.deepEqual(step({ runners: [...busyWeb(3), api(1, owned())], queue: [run(2, 'app-api', 5, label)] }).state.slotAt, {});
  });

  test('a heavy one uses the primary too when its standby twin is busy, not when it is idle', () => {
    const twin = (extra) => runner('studio', 'o/app-api', 1, extra);
    const release = (t, over) => step({ runners: [...busyWeb(3), api(1, owned()), t], queue: [run(2, 'app-api', 5, over)] }).decision.release.runners;
    assert.deepEqual(release(twin(heavy), label), { 'laptop-app-api': 2 });
    assert.deepEqual(release(twin(heavy)), {});
    assert.deepEqual(release(twin(), label), {});
  });

  test('nothing for it on a primary that cannot admit, or with no job known', () => {
    const runners = [...busyWeb(3), api(1, owned())];
    const blocked = step({ primary: { id: 'laptop', lastHeartbeat: NOW, rungs: [], cannotAdmit: { reason: 'disk' } }, runners, queue: [run(2, 'app-api', 5, label)] });
    assert.deepEqual(blocked.decision.release.runners, {});
    assert.deepEqual(blocked.decision.release.kept, {});
    const leftover = step({ runners: [...runners, db(1, owned())], queue: [run(2, 'app-api', 5, { ...label, labels: [], lanes: null }), run(1, 'app-db', 1)] });
    assert.deepEqual(leftover.decision.release.runners, { 'laptop-app-db': 1 });
  });

  test('the night rule\'s slots on a standby host go to it first, and then to the starved run', () => {
    const night = { mode: 'enforce', active: true, maxBusy: 1, until: '06:00' };
    const s = (repo, extra = {}) => runner('studio', repo, 1, extra);
    const queue = [run(1, 'app-x', 90), run(2, 'app-y', 5, label)];
    const a = step({ night, runners: [s('o/app-x', owned()), s('o/app-y', owned())], queue });
    assert.deepEqual(a.decision.night.slotted, { 'studio-app-y': 2 });
    const b = step({ night, state: shedding({ given: a.state.given }), runners: [s('o/app-x', owned()), s('o/app-y', owned())], queue: [queue[0], run(3, 'app-y', 1, label)] });
    assert.deepEqual(b.decision.night.slotted, { 'studio-app-x': 1 });
  });

  test('queueEntries carries the label to every entry of the run', () => {
    const q = { id: 7, repo: 'o/app', labels: BASE, queuedSinceMs: 1, cause: null, priority: true, pr: 12 };
    const jobs = [{ name: 'a', status: 'queued', labels: BASE }, { name: 'b', status: 'queued', labels: [...BASE, 'ci'] }];
    assert.deepEqual(queueEntries(q, jobs).map((e) => [e.priority, e.pr]), [[true, 12], [true, 12]]);
    assert.ok(!('priority' in queueEntries({ ...q, priority: false }, jobs)[0]));
  });

  // A host with `cap` heavy slots. GitHub hands each online, free runner its
  // repo's oldest queued job; the hook starts held jobs labeled first, then by
  // arrival; a drained runner stops after its job; the controller steps every
  // 50 s. `arrive(t)` adds jobs { repo, pr, min }.
  function simulate({ cap, repos, seed, arrive = () => [], hours = 12, until = () => false, config: more = {} }) {
    const STEP = 50 * SEC;
    const config = { ...LANES, ...more, caps: { ...LANES.caps, heavy: cap } };
    const rs = Object.entries(repos).flatMap(([repo, { n, awake }]) => Array.from({ length: n }, (_, i) => ({ repo, n: i + 1, drain: !awake, job: null })));
    let id = 0;
    const jobs = [];
    const add = (j, t) => jobs.push({ id: ++id, at: t - (j.ageMin ?? 0) * MIN, start: null, end: null, runner: null, ...j });
    for (const j of seed) add(j, NOW);
    let state = shedding();
    let most = 0;
    for (let now = NOW; now < NOW + hours * 60 * MIN && !until(jobs); now += STEP) {
      for (const j of arrive(now - NOW, STEP)) add(j, now);
      for (const r of rs) {
        if (r.job?.start != null && now - r.job.start >= r.job.min * MIN) { r.job.end = now; r.job = null; }
        if (!r.job && !r.drain) {
          const next = jobs.filter((j) => j.repo === r.repo && !j.runner).sort((a, b) => a.at - b.at)[0];
          if (next) { next.runner = r; next.came = now; r.job = next; }
        }
      }
      const running = () => rs.filter((r) => r.job?.start != null).length;
      for (const j of rs.map((r) => r.job).filter((x) => x && x.start == null).sort((a, b) => Number(Boolean(b.pr)) - Number(Boolean(a.pr)) || a.came - b.came)) {
        if (running() < cap) j.start = now;
      }
      most = Math.max(most, running());
      const runners = rs.map((r) => runner('laptop', `o/${r.repo}`, r.n, {
        ...(r.job ? heavy : {}),
        ...(r.drain ? { drainState: r.job ? 'draining' : 'drained', drainBy: DRAIN_OWNER, ...(r.job ? {} : { ghStatus: 'offline' }) } : {}),
      }));
      const queue = jobs.filter((j) => !j.runner).map((j) => run(j.id, j.repo, (now - j.at) / MIN, { ...(j.pr ? { priority: true, pr: j.pr } : {}), ...(j.last ? { last: true } : {}) }));
      const d = decideTiers(input({ config, runners, queue, state, now }));
      state = d.state;
      for (const a of d.decision.actions) rs[runners.findIndex((x) => x.name === a.name)].drain = a.action === 'drain';
    }
    assert.ok(most <= cap, 'never more than the cap');
    return jobs;
  }
  const waited = (j) => (j.start - NOW) / MIN;

  test('replay 12-26: one parked runner, three older runs of the same repo, a full lane', () => {
    // Four awake runners with endless work, four other repos with starved runs,
    // and the labeled run behind three older jobs of its own repo.
    const endless = (t, STEP) => (Math.floor(t / STEP) % 6 === 0 ? [{ repo: 'web', min: 20 }] : []);
    const others = ['a', 'b', 'c', 'd'].flatMap((repo) => [1, 2, 3].map(() => ({ repo, min: 20, ageMin: 14 * 60 })));
    const go = (pr) => {
      const seed = [
        ...Array.from({ length: 8 }, () => ({ repo: 'web', min: 20, ageMin: 5 })), ...others,
        ...[3, 2, 1].map((h) => ({ repo: 'mine', min: 10, ageMin: h * 60 })), { repo: 'mine', min: 10, ageMin: 2, me: true, pr },
      ];
      const repos = { web: { n: 4, awake: true }, mine: { n: 1 }, a: { n: 1 }, b: { n: 1 }, c: { n: 1 }, d: { n: 1 } };
      const jobs = simulate({ cap: 4, repos, seed, arrive: endless, hours: 24, until: (js) => js.find((j) => j.me).start != null });
      return { jobs, me: jobs.find((j) => j.me) };
    };
    const without = go(null);
    const withLabel = go(12);
    assert.ok(waited(withLabel.me) <= 75, `labeled: started after ${waited(withLabel.me)} min`);
    assert.ok(waited(without.me) >= 2 * waited(withLabel.me), `unlabeled: ${waited(without.me)} min`);
    const mine = withLabel.jobs.filter((j) => j.repo === 'mine').sort((a, b) => a.start - b.start);
    assert.equal(mine.at(-1).me, true, 'GitHub hands the runner the repo\'s older jobs first');
    assert.ok(withLabel.jobs.some((j) => ['a', 'b', 'c', 'd'].includes(j.repo) && j.start != null), 'starved runs moved meanwhile');
  });

  test('endless labeled runs cannot hold a starved run back, in a lane of four or of one', () => {
    for (const cap of [4, 1]) {
      const labeledRepos = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
      const seed = labeledRepos.flatMap((repo) => [1, 2, 3].map(() => ({ repo, min: 10, ageMin: 1, pr: 12 })))
        .concat({ repo: 'old', min: 10, ageMin: 60, old: true });
      // More labeled work than the lane can ever do.
      const arrive = (t, STEP) => (Math.floor(t / STEP) % 2 === 0 ? [{ repo: labeledRepos[Math.floor(t / STEP / 2) % 6], min: 10, pr: 12 }] : []);
      const repos = Object.fromEntries([...labeledRepos.map((r, i) => [r, { n: 1, awake: i < cap }]), ['old', { n: 1 }]]);
      const old = simulate({ cap, repos, seed, arrive, until: (js) => js.find((j) => j.old).start != null }).find((j) => j.old);
      assert.ok(old.start != null, `cap ${cap}: never started in 12 hours`);
      assert.ok(waited(old) <= 60, `cap ${cap}: started after ${waited(old)} min`);
    }
  });

  // Dependency bots and one rollout opened nearly half of a day's PRs (2026-12-30),
  // and their runs, being older, went ahead of the owner's.
  describe('the last-in-line rule (FLEET_TIERS_LAST)', () => {
    const HOUR = 60;
    const LAST = { ...LANES, lastMode: 'enforce' };
    const last = { last: true };
    const parked = [db(1, owned()), api(1, owned())];
    const queue = (botMin, mineMin, over = {}) => [run(1, 'app-db', botMin, { ...last, ...over }), run(2, 'app-api', mineMin)];
    const one = (config, q, over = {}) => step({ config, runners: [...busyWeb(3), ...parked], queue: q, ...over }).decision;

    test('settings: off unless spelled right, bot branches by default, twelve hours', () => {
      assert.deepEqual(tiersLastConfig({}), { lastMode: 'off', lastBranches: ['dependabot/*', 'renovate/*'], lastDelayMs: 12 * HOUR * MIN });
      assert.deepEqual(tiersLastConfig({ FLEET_TIERS_LAST: ' Enforce ', FLEET_TIERS_LAST_BRANCHES: 'dependabot/*, rollout/*', FLEET_TIERS_LAST_DELAY_S: '3600' }),
        { lastMode: 'enforce', lastBranches: ['dependabot/*', 'rollout/*'], lastDelayMs: HOUR * MIN });
      assert.equal(tiersLastConfig({ FLEET_TIERS_LAST: 'on' }).lastMode, 'off');
      assert.equal(TIERS_DEFAULTS.lastMode, 'off');
      assert.ok(isLastBranch('dependabot/pip/ruff-1.0', TIERS_DEFAULTS.lastBranches));
      for (const b of ['main', 'fix/dependabot/x', '', null]) assert.ok(!isLastBranch(b, TIERS_DEFAULTS.lastBranches));
    });

    test('off: the oldest run has the slot, whoever it is from', () => {
      const d = one(LANES, queue(300, 5));
      assert.deepEqual(d.release.runners, { 'laptop-app-db': 1 });
      assert.deepEqual(d.last, { mode: 'off', waiting: 0, would: [] });
    });

    test('enforce: a newer run of anybody else goes first', () => {
      const d = one(LAST, queue(300, 5));
      assert.deepEqual(d.release.runners, { 'laptop-app-api': 2 });
      assert.equal(d.last.waiting, 1);
    });

    test('a slot nobody else can use is still its own', () => {
      assert.deepEqual(one(LAST, [run(1, 'app-db', 5, last)]).release.runners, { 'laptop-app-db': 1 });
      const two = step({ config: LAST, runners: [...busyWeb(2), ...parked], queue: queue(300, 5) }).decision;
      assert.deepEqual(two.release.runners, { 'laptop-app-api': 2, 'laptop-app-db': 1 });
    });

    test('it moves up as it waits: after the delay it passes what was queued later than that', () => {
      assert.deepEqual(one(LAST, queue(12 * HOUR + 10, 20)).release.runners, { 'laptop-app-api': 2 });
      assert.deepEqual(one(LAST, queue(12 * HOUR + 30, 20)).release.runners, { 'laptop-app-db': 1 });
    });

    test('it reserves a full lane only after the delay and the usual wait', () => {
      const full = (min) => step({ config: LAST, runners: [...busyWeb(4), ...parked], queue: [run(1, 'app-db', min, last)] }).decision;
      assert.deepEqual(full(11 * HOUR).release.starving, []);
      assert.deepEqual(names(full(11 * HOUR).actions, 'drain'), []);
      assert.deepEqual(full(12 * HOUR + 31).release.starving.map((x) => x.run), [1]);
    });

    test('the priority label outranks it', () => {
      assert.deepEqual(one(LAST, queue(3, 90, label)).release.runners, { 'laptop-app-db': 1 });
    });

    test('observe: changes nothing and names the slot that would have gone to another run', () => {
      const d = one({ ...LANES, lastMode: 'observe' }, queue(300, 5));
      assert.deepEqual(d.release.runners, { 'laptop-app-db': 1 });
      assert.deepEqual(d.last.would, [{ runner: 'laptop-app-db', run: 1, repo: 'o/app-db', behind: { run: 2, repo: 'o/app-api' } }]);
      assert.deepEqual(one({ ...LANES, lastMode: 'observe' }, queue(13 * HOUR, 5)).last.would, []);
      const other = [run(1, 'app-db', 300, last), run(2, 'app-api', 5, { lanes: ['light'] })];
      assert.deepEqual(one({ ...LANES, lastMode: 'observe' }, other).last.would, [], 'the other run has a slot of its own lane');
    });

    test('queueEntries carries it to every entry of the run', () => {
      const q = { id: 7, repo: 'o/app', labels: BASE, queuedSinceMs: 1, cause: null, last: true };
      const jobs = [{ name: 'a', status: 'queued', labels: BASE }, { name: 'b', status: 'queued', labels: [...BASE, 'ci'] }];
      assert.deepEqual(queueEntries(q, jobs).map((e) => e.last), [true, true]);
      assert.ok(!('last' in queueEntries({ ...q, last: false }, jobs)[0]));
    });

    test('a morning of bot updates: other work starts sooner, and every bot run still starts within the day', () => {
      const bots = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'];
      const people = ['p1', 'p2', 'p3', 'p4'];
      const seed = bots.flatMap((repo) => [1, 2, 3, 4].map(() => ({ repo, min: 25, ageMin: 20, last: true })));
      // Other work keeps the lane four fifths full by itself.
      const arrive = (t, STEP) => (Math.floor(t / STEP) % 9 === 0 ? [{ repo: people[Math.floor(t / STEP / 9) % 4], min: 24, mine: true }] : []);
      const repos = Object.fromEntries([...bots, ...people].map((r) => [r, { n: 1 }]));
      const go = (lastMode) => simulate({ cap: 4, repos, seed, arrive, hours: 24, config: { lastMode } });
      const wait = (jobs) => {
        const xs = jobs.filter((j) => j.mine && j.at < NOW + 3 * HOUR * MIN && j.start != null).map((j) => (j.start - j.at) / MIN).sort((a, b) => a - b);
        return xs[Math.floor(xs.length / 2)];
      };
      const off = go('off');
      const on = go('enforce');
      assert.ok(wait(on) <= wait(off) / 2, `median wait ${wait(on)} min, ${wait(off)} without the rule`);
      assert.ok(on.filter((j) => j.last).every((j) => j.start != null), 'every bot run started');
    });
  });
});

describe('a starved run joins the hook\'s line when the line never empties', () => {
  const LANES = { ...CONFIG, park: true, caps: { build: 8, simulator: 0, heavy: 4, light: 12, total: 14 } };
  const shedding = (over = {}) => ({
    overflow: 'active', since: NOW - 3 * 60 * MIN, reason: 'busy', pending: {},
    atCapSince: { heavy: NOW - 60 * MIN }, freeSince: { light: NOW - 60 * MIN, total: NOW - 60 * MIN },
    shed: { heavy: { on: true, since: NOW - 59 * MIN }, light: { on: false, since: null }, total: { on: false, since: null } },
    evidenceAt: { heavy: NOW - MIN },
    ...over,
  });
  const heavy = { workingLocally: true, lane: 'heavy' };
  const run = (id, repo, ageMin, over = {}) => ({ id, repo: `o/${repo}`, labels: BASE, queuedSinceMs: ageMin * MIN, cause: 'host-saturation', lanes: ['heavy'], ...over });

  // The host, its hook and GitHub. A `mixed` repo has short and long jobs: its
  // parked runner is brought back for a short one while the light lane has
  // room, and GitHub hands it the repo's oldest queued job, which may be long.
  // The hook starts a held job of a runner the controller named first, then by
  // arrival; `hookKnown: false` is a daemon that has no view of the hook.
  function simulate({ repos, seed, arrive = () => [], hours = 6, until = () => false, hookKnown = true }) {
    const STEP = 20 * SEC;
    const CAP = 4;
    const rs = Object.entries(repos).flatMap(([repo, { n = 1, awake }]) => Array.from({ length: n }, (_, i) => ({ repo, n: i + 1, drain: !awake, job: null })));
    const jobs = [];
    const add = (j, t) => jobs.push({ id: jobs.length + 1, at: t - (j.ageMin ?? 0) * MIN, start: null, runner: null, ...j });
    for (const j of seed) add(j, NOW);
    let state = shedding();
    let most = 0;
    let roomy = 0;
    for (let now = NOW; now < NOW + hours * 60 * MIN && !until(jobs); now += STEP) {
      for (const j of arrive((now - NOW) / STEP)) add(j, now);
      for (const r of rs) {
        if (r.job?.start != null && now - r.job.start >= r.job.min * MIN) r.job = null;
        if (!r.job && !r.drain) {
          const next = jobs.filter((j) => j.repo === r.repo && !j.runner).sort((a, b) => a.at - b.at)[0];
          if (next) { next.runner = r; next.came = now; r.job = next; if (next.light) next.start = now; }
        }
      }
      const name = (r) => `laptop-${r.repo}${r.n > 1 ? `-${r.n}` : ''}`;
      const long = rs.filter((r) => r.job && !r.job.light);
      const running = () => long.filter((r) => r.job.start != null).length;
      const first = new Set(Object.values(state.joined ?? {}).map((j) => j.runner));
      for (const r of long) if (r.job.start == null && first.has(name(r))) r.job.first = true;
      for (const r of long.filter((x) => x.job.start == null)
        .sort((a, b) => Number(Boolean(b.job.first)) - Number(Boolean(a.job.first)) || a.job.came - b.job.came)) {
        if (running() < CAP) r.job.start = now;
      }
      most = Math.max(most, running());
      const runners = rs.map((r) => runner('laptop', `o/${r.repo}`, r.n, {
        ...(r.job ? { workingLocally: true, lane: r.job.light ? 'light' : 'heavy' } : {}),
        ...(r.drain ? { drainState: r.job ? 'draining' : 'drained', drainBy: DRAIN_OWNER, ...(r.job ? {} : { ghStatus: 'offline' }) } : {}),
      }));
      const hook = hookKnown ? {
        starvedFirst: true,
        runners: Object.fromEntries(rs.filter((r) => r.job).map((r) => [name(r), { lane: r.job.light ? 'light' : 'heavy', waiting: r.job.start == null, run: String(r.job.id) }])),
      } : null;
      const queue = jobs.filter((j) => !j.runner).map((j) => run(j.id, j.repo, (now - j.at) / MIN, { lanes: [j.light ? 'light' : 'heavy'] }));
      const d = decideTiers(input({ config: LANES, runners, queue, state, now, hook }));
      if (jobs.some((j) => j.old) && d.decision.release.slots.heavy > 0) roomy += 1;
      state = d.state;
      for (const a of d.decision.actions) rs[runners.findIndex((x) => x.name === a.name)].drain = a.action === 'drain';
    }
    assert.equal(most, CAP, 'the heavy cap holds');
    return { jobs, roomy };
  }
  // Eight parked runners of two mixed repos, with a long and two short jobs
  // coming for each of them faster than four slots do them.
  const mixed = { web: { n: 4, awake: true }, api: { n: 4 } };
  const feed = (i) => (i % 12 === 0
    ? ['web', 'api'].flatMap((repo) => [{ repo, min: 10 }, { repo, min: 0.5, light: true }, { repo, min: 0.5, light: true }]) : []);
  const backlog = ['web', 'api'].flatMap((repo) => [1, 2, 3, 4, 5].flatMap(() => [{ repo, min: 10, ageMin: 5 }, { repo, min: 0.5, light: true, ageMin: 5 }]));
  const startedAfter = (j) => (j.start == null ? Infinity : (j.start - NOW) / MIN);

  // Half an hour in, with the lane full and a line held, a run of each of these
  // repos has been queued for as long as a run waits before it may join.
  const WARM = 30;
  const JOIN = TIERS_DEFAULTS.joinAfterMs / MIN;
  const late = (repos, ageMin = JOIN + 1) => (i) => [...feed(i), ...(i === WARM * 3 ? repos.map((repo) => ({ repo, min: 5, ageMin, old: true })) : [])];
  const olds = (js) => js.filter((j) => j.old);
  const after = (j) => startedAfter(j) - WARM;

  test('replay 12-26: runners brought back for short jobs refill the line, and a one-runner repo still starts', () => {
    const { jobs, roomy } = simulate({
      repos: { ...mixed, db: {} }, seed: backlog, arrive: late(['db']), until: (js) => olds(js)[0]?.start != null,
    });
    const [old] = olds(jobs);
    assert.ok(roomy <= 3, `a slot was free in ${roomy} steps: this replay no longer shows the fault`);
    assert.ok(after(old) <= 20, `started after ${after(old)} min`);
    assert.ok(old.start - old.came <= 10 * MIN, `held ${(old.start - old.came) / MIN} min against its own timeout`);
  });

  test('a backlog of such runs takes turns with the held line, and all of it starts', () => {
    const repos = ['a', 'b', 'c', 'd', 'e', 'f'];
    const { jobs } = simulate({
      repos: { ...mixed, ...Object.fromEntries(repos.map((r) => [r, {}])) }, seed: backlog, arrive: late(repos), until: (js) => olds(js).length > 0 && olds(js).every((j) => j.start != null),
    });
    assert.ok(olds(jobs).every((j) => after(j) <= 90), olds(jobs).map((j) => after(j)).join(', '));
    // Between two of them, a job that was held when the first one started.
    const starts = jobs.filter((j) => j.start != null && !j.light).sort((a, b) => a.start - b.start || Number(Boolean(a.old)) - Number(Boolean(b.old)));
    const joined = olds(jobs).sort((a, b) => a.start - b.start);
    for (let i = 1; i < joined.length; i += 1) {
      const [x, y] = [joined[i - 1], joined[i]];
      assert.ok(starts.some((j) => !j.old && j.came < x.start && j.start >= x.start && j.start <= y.start), `runs ${x.id} and ${y.id} went one after the other`);
    }
  });

  test('without the hook\'s own word nothing joins: the run waits for a free slot, as before', () => {
    const { jobs } = simulate({ repos: { ...mixed, db: {} }, seed: backlog, arrive: late(['db']), hours: 1, hookKnown: false });
    assert.equal(olds(jobs)[0].came, undefined);
  });

  const web = (n, extra = {}) => runner('laptop', 'o/app-web', n, extra);
  const db = (extra) => runner('laptop', 'o/app-db', 1, extra);
  const line = (extra = {}) => ({
    starvedFirst: true,
    runners: Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [web(n).name, { lane: 'heavy', waiting: n > 4, run: `${n}` }]).concat(Object.entries(extra))),
  });
  const full = () => [1, 2, 3, 4, 5, 6].map((n) => web(n, heavy));
  const step = (over) => decideTiers(input({ config: LANES, state: shedding(), hook: line(), ...over }));
  const old = (over) => run(1, 'app-db', JOIN + 5, over);
  const release = (r) => r.decision.release.runners;

  test('it joins only after its own wait, and only a line the hook marks and holds jobs in', () => {
    const runners = [...full(), db(owned())];
    const r = step({ runners, queue: [old()] });
    assert.deepEqual(release(r), { 'laptop-app-db': 1 });
    assert.equal(r.decision.release.joined.heavy.runner, 'laptop-app-db');
    assert.match(r.decision.actions.find((a) => a.name === 'laptop-app-db').reason, /next in its lane: run 1 has waited too long/);
    const early = step({ runners, queue: [run(1, 'app-db', JOIN - 5)] });
    assert.deepEqual(release(early), {});
    assert.equal(early.decision.release.starving.length, 1, 'its lane is reserved until then');
    assert.deepEqual(release(step({ runners, queue: [old()], config: { ...LANES, joinAfterMs: 0 } })), {}, '0 turns it off');
    assert.deepEqual(release(step({ runners, queue: [old()], hook: { ...line(), starvedFirst: false } })), {}, 'a hook that would not start it next');
    const four = Object.fromEntries(Object.entries(line().runners).filter(([, h]) => !h.waiting));
    assert.deepEqual(release(step({ runners: [...full().slice(0, 4), db(owned())], queue: [old()], hook: { starvedFirst: true, runners: four } })), {}, 'nothing held: the next slot frees here');
  });

  test('it keeps its place until the hook has started its job; then the line goes first', () => {
    const queue = [old(), run(2, 'app-api', JOIN + 4)];
    const api = runner('laptop', 'o/app-api', 1, owned());
    const a = step({ runners: [...full(), db(owned()), api], queue });
    assert.deepEqual(release(a), { 'laptop-app-db': 1 }, 'one at a time');
    const next = (state, over) => step({ state: { ...shedding(), joined: state.joined, lineTurn: state.lineTurn, slotAt: state.slotAt }, ...over });
    // Online, no job yet: still its place, and it is not parked again.
    const b = next(a.state, { runners: [...full(), db(), api], queue });
    assert.deepEqual(release(b), { 'laptop-app-db': 1 });
    assert.ok(!b.decision.actions.some((x) => x.name === 'laptop-app-db'));
    // Held in the hook.
    const c = next(b.state, { runners: [...full(), db(heavy), api], queue: [queue[1]], hook: line({ 'laptop-app-db': { lane: 'heavy', waiting: true, run: '1' } }) });
    assert.equal(joinedTheLine(c.state, 'laptop-app-db', 'o/app-db'), true);
    assert.equal(joinedTheLine(c.state, 'laptop-app-web', 'o/app-web'), false);
    assert.equal(joinedTheLine(null, 'laptop-app-db', 'o/app-db'), false);
    assert.deepEqual(release(c), {});
    // Started: a job held now goes before the next one joins.
    const started = { 'laptop-app-db': { lane: 'heavy', waiting: false, run: '1' } };
    const d = next(c.state, { runners: [...full(), db(heavy), api], queue: [queue[1]], hook: line(started) });
    assert.deepEqual(d.state.joined, {});
    assert.deepEqual(d.state.lineTurn, { heavy: ['laptop-app-web-5', 'laptop-app-web-6'] });
    assert.deepEqual(release(d), {});
    const e = next(d.state, { runners: [...full(), db(heavy), api], queue: [queue[1]], hook: line({ ...started, 'laptop-app-web-5': { lane: 'heavy', waiting: false, run: '5' } }) });
    assert.deepEqual(release(e), { 'laptop-app-api': 2 });
  });

  test('a run that does not start gives its place up after the grace, and one that left at once', () => {
    const a = step({ runners: [...full(), db(owned())], queue: [old()] });
    const later = (min, queue) => {
      const now = NOW + min * MIN;
      return step({ now, state: { ...shedding(), evidenceAt: { heavy: now }, joined: a.state.joined, slotAt: a.state.slotAt }, runners: [...full(), db()], queue });
    };
    assert.deepEqual(release(later(4, [old()])), { 'laptop-app-db': 1 });
    assert.deepEqual(later(6, [old()]).state.joined, {});
    assert.deepEqual(release(later(6, [old()])), {});
    assert.deepEqual(later(1, []).state.joined, {});
  });

  test('FLEET_TIERS_JOIN_AFTER_S sets its wait', () => {
    assert.equal(tiersConfigFromEnv({}).joinAfterMs, 16 * 60 * MIN);
    assert.equal(tiersConfigFromEnv({ FLEET_TIERS_JOIN_AFTER_S: '3600' }).joinAfterMs, 60 * MIN);
    assert.equal(tiersConfigFromEnv({ FLEET_TIERS_JOIN_AFTER_S: '0' }).joinAfterMs, 0);
  });
});

describe('the standby lane rule (FLEET_TIERS_STANDBY_LANES)', () => {
  const CAPS = { heavy: 2, light: 4, total: 5 };
  const LANE_CONFIG = {
    ...CONFIG, park: true, floorRepos: [], primaryOnlyRepos: [], standbyLanes: 'enforce', caps: { build: 2, heavy: 2, light: 4, total: 5, simulator: 1 },
  };
  const ACTIVE = { overflow: 'active', since: NOW - 20 * MIN, reason: 'busy', pending: {} };
  const working = (lane = 'heavy') => ({ workingLocally: true, lane });
  const queued = (id, repo, ageMin, labels = [], lanes = ['heavy']) => ({ id, repo, labels: [...BASE, ...labels], queuedSinceMs: ageMin * MIN, cause: 'host-saturation', lanes });
  const FULL_PRIMARY = { 'laptop-app-web': working(), 'laptop-app-api': working() };
  const FULL_STANDBY = { 'studio-app-web': working(), 'studio-app-api': working() };
  const step = ({ caps = CAPS, config = {}, now = NOW, ...over } = {}) => decideTiers(input({
    now,
    state: ACTIVE,
    config: { ...LANE_CONFIG, ...config },
    standby: [{ id: 'studio', name: 'studio', lastHeartbeat: now - 10 * SEC, memPressure: 'normal', caps }],
    ...over,
  }));
  const onStudio = (r, action) => names(r.decision.actions.filter((a) => a.hostId === 'studio'), action);

  test('off, or caps not known: a full standby host is left as it was', () => {
    const runners = fleet({ ...FULL_PRIMARY, ...FULL_STANDBY });
    for (const over of [{ config: { standbyLanes: 'off' } }, { config: { standbyLanes: 'enforec' } }, { caps: null }]) {
      const r = step({ runners, ...over });
      assert.deepEqual(onStudio(r), []);
      assert.deepEqual(r.decision.standbyLane.hosts, []);
    }
  });

  test('its slots go by the last-in-line rule too', () => {
    const runners = fleet({ ...FULL_PRIMARY, 'studio-app-web': working(), 'studio-app-api': owned(), 'studio-app-ios': owned(), 'studio-app-web-2': owned() });
    const state = { ...ACTIVE, standbyShed: { studio: { on: true, since: NOW - MIN, freeSince: null } } };
    const queue = [{ ...queued(1, 'o/app-api', 60), last: true }, queued(2, 'o/app-ios', 5)];
    const slots = (lastMode) => step({ runners, state, queue, config: { lastMode } }).decision.standbyLane.slotted;
    assert.deepEqual(slots('off'), { 'studio-app-api': 1 });
    assert.deepEqual(slots('enforce'), { 'studio-app-ios': 2 });
  });

  test('a full heavy lane drains the idle runners and never a working one', () => {
    const r = step({ runners: fleet({ ...FULL_PRIMARY, ...FULL_STANDBY }) });
    assert.deepEqual(onStudio(r), ['studio-app-ios', 'studio-app-web-2']);
    assert.ok(r.decision.actions.filter((a) => a.hostId === 'studio').every((a) => a.action === 'drain' && /^standby lane: studio heavy lane 2\/2/.test(a.reason)));
  });

  test('observe records the same drains and does none', () => {
    const r = step({ runners: fleet({ ...FULL_PRIMARY, ...FULL_STANDBY }), config: { standbyLanes: 'observe' } });
    assert.deepEqual(onStudio(r), []);
    assert.deepEqual(names(r.decision.standbyLane.actions, 'drain'), ['studio-app-ios', 'studio-app-web-2']);
  });

  test('light jobs do not fill it; held heavy jobs count past the cap', () => {
    const light = step({ runners: fleet({ 'studio-app-web': working('light'), 'studio-app-api': working('light') }) });
    assert.deepEqual(light.decision.standbyLane.hosts, []);
    const held = step({ runners: fleet({ ...FULL_STANDBY, 'studio-app-web-2': working() }) });
    assert.equal(held.decision.standbyLane.hosts[0].held, 1);
    assert.equal(held.decision.standbyLane.hosts[0].slots.heavy, 0);
  });

  // Live 12-30: with only the idle runners drained, 18 busy ones took 24 more jobs to hold in an hour.
  test('while a job is held, the busy runners stop after their job; at the cap, or for light work only, they do not', () => {
    const runners = fleet({ ...FULL_PRIMARY, ...FULL_STANDBY, 'studio-app-web-2': working() });
    const r = step({ runners });
    assert.deepEqual(onStudio(r, 'drain'), ['studio-app-api', 'studio-app-ios', 'studio-app-web', 'studio-app-web-2']);
    assert.match(r.decision.actions.find((a) => a.name === 'studio-app-api').reason, /holds 1 job\(s\) over its heavy cap of 2: stops after its current job/);
    const observed = step({ runners, config: { standbyLanes: 'observe' } });
    assert.deepEqual(onStudio(observed), []);
    assert.equal(names(observed.decision.standbyLane.actions, 'drain').length, 4);
    // A light job's runner takes a long one next, so it stops too; one for light repos stays.
    const mixed = { 'studio-app-web': working(), 'studio-app-web-2': working(), 'studio-app-ios': working(), 'studio-app-api': working('light') };
    assert.ok(onStudio(step({ runners: fleet({ ...FULL_PRIMARY, ...mixed }) }), 'drain').includes('studio-app-api'));
    assert.ok(!onStudio(step({ runners: fleet({ ...FULL_PRIMARY, ...mixed }), repoLanes: { 'o/app-api': { light: 99, heavy: 1 } } }), 'drain').includes('studio-app-api'));
    // Nothing held any more: a stop still pending is taken back.
    const stopping = { ...working(), ...owned(), drainState: 'draining' };
    const cleared = step({ runners: fleet({ ...FULL_PRIMARY, 'studio-app-web': stopping, 'studio-app-api': stopping }) });
    assert.deepEqual(onStudio(cleared, 'resume'), ['studio-app-api', 'studio-app-web']);
  });

  // A renamed repo answers to both names, so its runners are listed twice.
  test('a runner listed under its repo\'s old and new name counts once and is drained once', () => {
    const twice = (extra) => [runner('studio', 'o/app-old', 1, extra), { ...runner('studio', 'o/app-new', 1, extra), name: 'studio-app-old', dirName: 'app-old' }];
    const room = step({ runners: [...fleet(FULL_PRIMARY), ...twice(working())] });
    assert.deepEqual(room.decision.standbyLane.hosts, [], 'one job of two, not two');
    const full = step({ runners: [...fleet({ ...FULL_PRIMARY, ...FULL_STANDBY }), ...twice({})] });
    assert.equal(onStudio(full, 'drain').filter((n) => n === 'studio-app-old').length, 1);
    const observed = step({ runners: [...fleet({ ...FULL_PRIMARY, ...FULL_STANDBY }), ...twice({})], config: { standbyLanes: 'observe' } });
    assert.equal(names(observed.decision.standbyLane.actions).filter((n) => n === 'studio-app-old').length, 1);
  });

  test('a runner of a light repo, or for short jobs only, stays online', () => {
    const runners = [...fleet({ ...FULL_PRIMARY, ...FULL_STANDBY }), runner('studio', 'o/app-api', 2, { labels: ['light', 'light-only'] })];
    const r = step({ runners, repoLanes: { 'o/app-web': { light: 99, heavy: 1 } } });
    assert.deepEqual(onStudio(r), ['studio-app-ios']);
  });

  // The state after a step that found the lane full, a minute ago.
  const held = { ...ACTIVE, standbyShed: { studio: { on: true, since: NOW - 5 * MIN, freeSince: null } } };
  const drained = { 'studio-app-web-2': owned(), 'studio-app-ios': owned() };

  test('one free slot brings back one runner, for the oldest run the primary has no slot for', () => {
    const runners = fleet({ ...FULL_PRIMARY, 'studio-app-api': working(), 'studio-app-web': owned(), ...drained });
    const queue = [queued(11, 'o/app-ios', 3), queued(12, 'o/app-web', 9, ['ci']), queued(13, 'o/app-web', 5, ['ci'])];
    const r = step({ runners, queue, state: held });
    assert.equal(Object.keys(r.decision.standbyLane.slotted).length, 1);
    assert.deepEqual(Object.values(r.decision.standbyLane.slotted), [12]);
    assert.equal(onStudio(r, 'resume').length, 1);
    assert.match(r.decision.actions.find((a) => a.action === 'resume' && a.hostId === 'studio').reason, /free for queued run 12/);
  });

  // Live 12-30: a free light slot woke 27 runners that were handed a long job, and held it.
  test('a free light slot wakes a runner only when GitHub has no long job to hand it', () => {
    const runners = fleet({ ...FULL_PRIMARY, ...FULL_STANDBY, ...drained });
    const light = (id, age) => queued(id, 'o/app-web', age, ['ci'], ['light']);
    // The primary has no slot left in total, so the run is the standby host's to take.
    const config = { caps: { build: 2, heavy: 2, light: 4, total: 2, simulator: 1 } };
    const slotted = (queue, over = {}) => Object.values(step({ runners, queue, state: held, config, ...over }).decision.standbyLane.slotted);
    assert.deepEqual(slotted([light(31, 5)]), [31]);
    assert.deepEqual(slotted([queued(32, 'o/app-web', 5, ['ci'], ['light', 'heavy'])]), [], 'its own long job');
    assert.deepEqual(slotted([light(31, 5), queued(33, 'o/app-web', 2, ['ci'])]), [], "another run's long job, though newer");
    assert.deepEqual(slotted([light(31, 5), queued(34, 'o/app-ios', 9)]), [31], "another repo's long job is no matter");
    // With a heavy slot free the wake takes that one, once.
    const room = fleet({ ...FULL_PRIMARY, 'studio-app-api': working(), 'studio-app-web': owned(), ...drained });
    assert.deepEqual(slotted([queued(32, 'o/app-web', 5, ['ci'], ['light', 'heavy']), light(31, 4)], { runners: room }), [32]);
  });

  test('a run the primary has a slot for is left to the primary', () => {
    const runners = fleet({ 'laptop-app-api': working(), 'studio-app-api': working(), 'studio-app-web': owned(), ...drained });
    const r = step({ runners, queue: [queued(12, 'o/app-web', 9, ['ci'])], state: held });
    assert.deepEqual(r.decision.standbyLane.slotted, {});
    assert.deepEqual(onStudio(r, 'resume'), []);
  });

  test('it lets go only after the lane has had room for selfResumeAfterMs', () => {
    const runners = fleet({ 'studio-app-web': owned(), 'studio-app-api': owned(), ...drained });
    const old = { ...held, standbyShed: { studio: { on: true, since: NOW - 60 * MIN, freeSince: null } } };
    const first = step({ runners, state: old });
    assert.deepEqual(onStudio(first, 'resume'), []);
    assert.equal(first.state.standbyShed.studio.on, true);
    const now = NOW + TIERS_DEFAULTS.selfResumeAfterMs;
    const later = step({ runners, now, state: { ...first.state, overflow: 'active' } });
    assert.equal(later.state.standbyShed.studio.on, false);
    assert.deepEqual(onStudio(later, 'resume'), ['studio-app-api', 'studio-app-ios', 'studio-app-web', 'studio-app-web-2']);
  });

  test('a run only the standby host can take reserves it after the starvation wait', () => {
    const runners = [...fleet({ ...FULL_PRIMARY, ...FULL_STANDBY, ...drained }), runner('studio', 'o/app-tv', 1, { labels: ['tv'], ...owned() })];
    const young = step({ runners, queue: [queued(21, 'o/app-tv', 5, ['tv'])], state: held });
    assert.deepEqual(young.decision.standbyLane.reserved, {});
    assert.deepEqual(onStudio(young), []);
    const old = step({ runners, queue: [queued(21, 'o/app-tv', 40, ['tv'])], state: held });
    assert.equal(old.decision.standbyLane.reserved.studio.run, 21);
    assert.deepEqual(onStudio(old, 'drain'), ['studio-app-api', 'studio-app-web']);
    // The slot that frees is its own.
    const free = step({
      runners: [...fleet({ ...FULL_PRIMARY, 'studio-app-web': owned(), 'studio-app-api': working(), ...drained }), runner('studio', 'o/app-tv', 1, { labels: ['tv'], ...owned() })],
      queue: [queued(21, 'o/app-tv', 41, ['tv']), queued(22, 'o/app-web', 5, ['ci'])],
      state: held,
    });
    assert.deepEqual(free.decision.standbyLane.slotted, { 'studio-app-tv': 21 });
  });

  test("an operator's drain is never touched", () => {
    const runners = fleet({ ...FULL_PRIMARY, 'studio-app-api': working(), 'studio-app-web': operator(), 'studio-app-web-2': operator() });
    const r = step({ runners, queue: [queued(12, 'o/app-web', 9, ['ci'])], state: held });
    assert.ok(!onStudio(r).some((n) => n.startsWith('studio-app-web')));
  });

  test('its runners are no twins: the primary releases its own for a slot of its own', () => {
    const runners = fleet({ 'laptop-app-api': working(), 'laptop-app-web': owned(), 'laptop-app-web-2': owned(), ...FULL_STANDBY });
    const state = { ...ACTIVE, shed: { heavy: { on: true, since: NOW - MIN } } };
    const queue = [queued(12, 'o/app-web', 9, ['ci'])];
    const r = step({ runners, queue, state });
    assert.deepEqual(names(r.decision.actions.filter((a) => a.hostId === 'laptop'), 'resume'), ['laptop-app-web']);
    const without = step({ runners, queue, state, config: { standbyLanes: 'off' } });
    assert.deepEqual(names(without.decision.actions.filter((a) => a.hostId === 'laptop'), 'resume'), []);
  });
});
