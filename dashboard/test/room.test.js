import { test } from 'node:test';
import assert from 'node:assert/strict';
import { remember, room, FEW } from '../lib/room.js';

const NOW = Date.parse('2026-12-26T18:00:00Z'); const HOUR = 3_600_000;
const win = (over = {}) => ({ who: 'app', resetAt: NOW + 20 * 60_000, limit: 11_000, remaining: 10_000, spent: 900, ...over });
const hour = (over = {}) => ({ who: 'app', resetAt: NOW - HOUR, limit: 11_000, used: 1_000, ...over });

test('an hour keeps the most it used, whatever order the readings come in', () => {
  let h = remember([], [win()], NOW);
  h = remember(h, [win({ remaining: 9_000, resetAt: win().resetAt + 1_000 })], NOW);
  h = remember(h, [win({ remaining: 9_500 })], NOW);
  assert.equal(h.length, 1); assert.equal(h[0].used, 2_000);
});

test('the App and the login are never one hour, and a login window has no name', () => {
  const h = remember([], [win(), win({ who: undefined, limit: 5_000, remaining: 100 })], NOW);
  assert.deepEqual(h.map((x) => [x.who, x.used]), [['app', 1_000], ['login', 4_900]]);
});

test('hours older than a day and entries that are not hours are dropped', () => {
  assert.deepEqual(remember([hour({ resetAt: NOW - 25 * HOUR }), null, { who: 'app' }, 'x'], [], NOW), []);
  assert.deepEqual(remember('damaged', [], NOW), []);
});

test('the number that fits is the last one under 60%, with the allowance growing by 50 a repository', () => {
  const r = room([hour({ used: 2_400 })], { who: 'app', repos: 60, now: NOW });
  // 40 calls each: 60% of 12,500 is 7,500, which is 187 repositories, so 127 more.
  assert.equal(r.fit, 127); assert.equal(r.state, 'ok'); assert.match(r.detail, /^About 127 more repositories fit\./);
  // The top is reached at 30 more; before it, each repository brings 30 calls of room and costs 40.
  assert.ok((60 + r.fit) * 40 <= 0.6 * 12_500 && (61 + r.fit) * 40 > 0.6 * 12_500);
});

test('a login does not grow with its repositories, nor does an App at the base allowance', () => {
  assert.equal(room([hour({ who: 'login', limit: 5_000, used: 1_500 })], { who: 'login', repos: 50, now: NOW }).fit, 50);
  assert.equal(room([hour({ limit: 5_000, used: 1_500 })], { who: 'app', repos: 50, now: NOW }).fit, 50);
});

test('a limit above the usual top is taken as it is', () => {
  assert.equal(room([hour({ limit: 15_000, used: 4_500 })], { who: 'app', repos: 50, now: NOW }).fit, 50);
});

test('few left is a warning, none left stays a warning, an hour that ran out is a failure', () => {
  const at = (used) => room([hour({ limit: 12_500, used })], { who: 'app', repos: 100, now: NOW });
  assert.equal(at(6_200).state, 'ok'); assert.equal(at(6_200).fit, FEW);
  assert.equal(at(6_300).state, 'warn');
  assert.equal(at(9_000).fit, 0); assert.equal(at(9_000).state, 'warn');
  const out = room([hour({ limit: 12_500, used: 12_500 }), hour({ resetAt: NOW - 5 * HOUR, used: 100 })], { who: 'app', repos: 100, now: NOW });
  assert.equal(out.state, 'failed'); assert.match(out.detail, /1 hour ran out/);
});

test('the busiest hour is by share, not by calls, and only of the allowance in use now', () => {
  const r = room([hour({ limit: 12_500, used: 2_000 }), hour({ resetAt: NOW - 3 * HOUR, limit: 5_500, used: 1_900 }), hour({ who: 'login', limit: 5_000, used: 5_000 })],
    { who: 'app', repos: 60, now: NOW });
  assert.equal(r.limit, 5_500); assert.equal(r.state, 'ok'); assert.equal(r.hours, 4);
});

test('nothing measured, or no repositories known, says nothing rather than a number', () => {
  assert.equal(room([], { who: 'app', repos: 60, now: NOW }), null);
  assert.equal(room([hour()], { who: 'app', repos: 0, now: NOW }), null);
  assert.equal(room([hour({ who: 'login' })], { who: 'app', repos: 60, now: NOW }), null);
});

test('hardly any use is "more than 999", not a made-up number', () => {
  const r = room([hour({ used: 1 })], { who: 'app', repos: 60, now: NOW });
  assert.equal(r.fit, 999); assert.match(r.detail, /^More than 999 more/);
});
