import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUsableTracker, parseUsableBytes } from '../lib/local.js';

// osascript prints the byte count macOS will provide on request (purgeable
// included). Anything else must read as unknown, so the caller falls back to df
// instead of reporting a full or an empty disk.
test('usable disk: bytes become GB', () => {
  assert.equal(parseUsableBytes('174906585088\n'), 174906585088 / 1073741824);
});

test('usable disk: an error, an empty answer or zero is unknown', () => {
  for (const raw of ['', null, undefined, 'NaN', '0', '-5', 'execution error: -2700', '12.5']) {
    assert.equal(parseUsableBytes(raw), null, `for ${JSON.stringify(raw)}`);
  }
});

const MIN = 60_000;

// ultra, 2026-12-27 16:44:36Z to 16:47:06Z: df flat, purgeable 39.4 -> 8.1 -> 39.4.
test('usable disk: a one-minute drop in the purgeable figure is not believed', () => {
  const t = createUsableTracker();
  assert.equal(t.observe({ at: 0, gb: 96.6, dfGb: 57.2 }), 96.6);
  const dip = t.observe({ at: MIN, gb: 65.1, dfGb: 57.0 });
  assert.ok(Math.abs(dip - 96.4) < 1e-9, `the old reading less df's own fall, got ${dip}`);
  assert.equal(t.observe({ at: 2 * MIN, gb: 96.3, dfGb: 56.9 }), 96.3);
});

test('usable disk: a drop that lasts is believed after five minutes', () => {
  const t = createUsableTracker();
  t.observe({ at: 0, gb: 96, dfGb: 57 });
  for (let m = 1; m <= 5; m++) assert.equal(t.observe({ at: m * MIN, gb: 65, dfGb: 57 }), 96, `minute ${m}`);
  assert.equal(t.observe({ at: 6 * MIN, gb: 65, dfGb: 57 }), 65);
});

test('usable disk: space a build really used counts at once, dip or no dip', () => {
  const t = createUsableTracker();
  t.observe({ at: 0, gb: 96, dfGb: 57 });
  assert.equal(t.observe({ at: MIN, gb: 66, dfGb: 27 }), 66);
  // Between two probes too: the answer is cached for a minute, df is not.
  assert.equal(t.observe({ at: MIN, gb: 66, dfGb: 20, now: MIN + 30_000 }), 59);
});

test('usable disk: a purge moves space from purgeable to free and changes nothing', () => {
  const t = createUsableTracker();
  t.observe({ at: 0, gb: 96, dfGb: 57 });
  assert.equal(t.observe({ at: MIN, gb: 96, dfGb: 87 }), 96);
});

test('usable disk: a failed probe keeps the last reading for 15 minutes, then df', () => {
  const t = createUsableTracker();
  t.observe({ at: 0, gb: 91.3, dfGb: 52 });
  assert.ok(Math.abs(t.observe({ at: MIN, gb: null, dfGb: 50 }) - 89.3) < 1e-9);
  assert.equal(t.observe({ at: 15 * MIN, gb: null, dfGb: 52 }), 91.3);
  assert.equal(t.observe({ at: 16 * MIN, gb: null, dfGb: 52 }), 52);
});

test('usable disk: with no good reading yet, df; with neither, unknown', () => {
  const t = createUsableTracker();
  assert.equal(t.observe({ at: 0, gb: null, dfGb: 52 }), 52);
  assert.equal(t.observe({ at: MIN, gb: null }), null);
});
