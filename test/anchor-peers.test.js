'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Peers, ANCHORALARM, HOEKEN, FEATURES_EVERY_MS } = require('../lib/anchor/peers');
const { SELF, manualClock } = require('./helpers/anchor');

const POSITION = 'navigation.anchor.position';
const STATE = 'navigation.anchor.state';
const ANCHOR = { latitude: 0.001, longitude: -140, altitude: 0 };

function peers({ plugins = [{ id: ANCHORALARM, enabled: true }], ...app } = {}) {
  const clock = manualClock(0);
  const asked = [];
  const p = new Peers({
    app: { selfContext: SELF, getFeatures: (enabledOnly) => { asked.push(enabledOnly); return { plugins }; }, ...app },
    now: clock.now,
  });
  return { p, clock, asked };
}

test('enabled and idle: a drop may go ahead', () => {
  const { p } = peers();
  p.start();
  assert.deepEqual(p.enabled, [ANCHORALARM]);
  assert.equal(p.armed, false);
});

test('armed: an anchor position from an enabled peer, until null', () => {
  const { p } = peers();
  p.start();
  p.onValue(ANCHORALARM, POSITION, ANCHOR);
  assert.equal(p.armed, true);
  p.onValue('can0.receiver-a', POSITION, null);
  assert.equal(p.armed, true, 'another source changes nothing');
  p.onValue(ANCHORALARM, POSITION, null);
  assert.equal(p.armed, false, 'raised');
});

test('armed: the anchor state "on" from HOEKEN, not "off", nor from ANCHORALARM', () => {
  const { p } = peers({ plugins: [{ id: HOEKEN, enabled: true }] });
  p.start();
  p.onValue(HOEKEN, STATE, 'on');
  assert.equal(p.armed, true);
  p.onValue(HOEKEN, STATE, 'off');
  assert.equal(p.armed, false);
  p.onValue(ANCHORALARM, STATE, 'on');
  assert.equal(p.armed, false, 'ANCHORALARM\'s state, ANCHORALARM not enabled');
});

test('a peer listed as disabled: what it held before the list does not count, what it publishes after it does, until the next list', () => {
  const { p, clock } = peers({
    plugins: [{ id: ANCHORALARM, enabled: false }, { id: 'other-plugin', enabled: true }],
    getSelfPath: (path) => (path === POSITION ? { value: ANCHOR, $source: ANCHORALARM } : undefined),
  });
  p.start();
  assert.deepEqual(p.enabled, []);
  assert.equal(p.armed, false);
  p.onValue(ANCHORALARM, POSITION, ANCHOR);
  assert.equal(p.armed, true, 'heard since the list');
  clock.advance(FEATURES_EVERY_MS);
  p.maintain();
  assert.equal(p.armed, false, 'listed as disabled again');
});

test('seen at start from the cache of every source', () => {
  const calls = [];
  const cached = {
    [POSITION]: [
      { context: SELF, updates: [{ $source: ANCHORALARM, values: [{ path: POSITION, value: ANCHOR }] }] },
      { context: SELF, updates: [{ $source: 'can0.receiver-a', values: [{ path: POSITION, value: ANCHOR }] }] },
    ],
    [STATE]: [],
  };
  const { p } = peers({
    deltaCache: {
      getCachedDeltas: (filter, user, path, policy, trusted) => {
        calls.push({ path, policy, trusted, self: filter({ context: SELF }), other: filter({ context: 'vessels.other' }) });
        return cached[path];
      },
    },
    getSelfPath: () => undefined,
  });
  p.start();
  assert.equal(p.armed, true);
  assert.deepEqual(calls.map((c) => [c.path, c.policy, c.trusted, c.self, c.other]), [
    [POSITION, 'all', true, true, false],
    [STATE, 'all', true, true, false],
  ]);
});

test('seen at start from the model for each source the cache has nothing from, a disarm in the cache kept', () => {
  const tree = {
    [POSITION]: { value: ANCHOR, $source: ANCHORALARM },
    [STATE]: { value: 'on', $source: HOEKEN },
  };
  const both = [{ id: ANCHORALARM, enabled: true }, { id: HOEKEN, enabled: true }];
  const empty = peers({ plugins: both, deltaCache: { getCachedDeltas: () => [] }, getSelfPath: (path) => tree[path] }).p;
  empty.start();
  assert.equal(empty.armed, true, 'nothing in the cache: the model\'s');
  const disarmed = {
    [POSITION]: [{ context: SELF, updates: [{ $source: ANCHORALARM, values: [{ path: POSITION, value: null }] }] }],
    [STATE]: [{ context: SELF, updates: [{ $source: HOEKEN, values: [{ path: STATE, value: 'off' }] }] }],
  };
  const kept = peers({ plugins: both, deltaCache: { getCachedDeltas: (f, u, path) => disarmed[path] }, getSelfPath: (path) => tree[path] }).p;
  kept.start();
  assert.equal(kept.armed, false, 'the cache\'s disarm, not the model\'s');
});

test('seen at start from the model when there is no such cache: each source\'s value, or the selected one', () => {
  const tree = {
    [POSITION]: { value: null, $source: 'can0.receiver-a', values: { [ANCHORALARM]: { value: ANCHOR }, 'can0.receiver-a': { value: null } } },
    [STATE]: { value: 'on', $source: HOEKEN },
  };
  const { p } = peers({ plugins: [{ id: ANCHORALARM }], getSelfPath: (path) => tree[path] });
  p.start();
  assert.equal(p.armed, true, 'anchoralarm\'s, from values');
  const hoeken = peers({ plugins: [{ id: HOEKEN, enabled: true }], getSelfPath: (path) => tree[path] }).p;
  hoeken.start();
  assert.equal(hoeken.armed, true, 'Hoeken\'s, the selected value');
});

test('a peer that arms after the list was read: armed at once, before the next list', () => {
  const { p } = peers({ plugins: [{ id: ANCHORALARM, enabled: false }] });
  p.start();
  p.onValue(ANCHORALARM, POSITION, ANCHOR);
  assert.equal(p.armed, true);
});

test('which are enabled is asked at start and then once a minute, also when the answer comes later', async () => {
  const { p, clock, asked } = peers();
  p.start();
  assert.deepEqual(asked, [true]);
  clock.advance(FEATURES_EVERY_MS - 1);
  p.maintain();
  assert.equal(asked.length, 1);
  clock.advance(1);
  p.maintain();
  assert.equal(asked.length, 2);

  let answer;
  const later = new Peers({
    app: { getFeatures: () => new Promise((resolve) => { answer = resolve; }) },
    now: clock.now,
  });
  later.start();
  assert.deepEqual(later.enabled, []);
  later.onValue(HOEKEN, STATE, 'on');
  assert.equal(later.armed, true, 'while unknown, a peer\'s own data counts');
  answer({ plugins: [{ id: ANCHORALARM, enabled: true }] });
  await new Promise(setImmediate);
  assert.deepEqual(later.enabled, [ANCHORALARM]);
  assert.equal(later.armed, true, 'heard while the list was being read');
  clock.advance(FEATURES_EVERY_MS);
  later.maintain();
  answer({ plugins: [{ id: ANCHORALARM, enabled: true }] });
  await new Promise(setImmediate);
  assert.equal(later.armed, false, 'a list asked for after it');
});

test('a peer heard while the plugin list is being read: armed, whatever that list says, until a list asked for after it', async () => {
  let answer;
  const p = new Peers({ app: { getFeatures: () => new Promise((resolve) => { answer = resolve; }) }, now: () => 0 });
  p.start();
  p.onValue(ANCHORALARM, POSITION, ANCHOR);
  answer({ plugins: [] });
  await new Promise(setImmediate);
  assert.deepEqual(p.enabled, []);
  assert.equal(p.armed, true);
  p.maintain(0, { force: true });
  answer({ plugins: [] });
  await new Promise(setImmediate);
  assert.equal(p.armed, false);
});

test('a plugin list that fails is logged, and changes nothing', async () => {
  const lines = [];
  const p = new Peers({ app: { getFeatures: () => { throw new Error('no list'); } }, now: () => 0, log: (l) => lines.push(l) });
  p.start();
  assert.deepEqual(lines, ['plugin list: no list']);
  const rejected = new Peers({ app: { getFeatures: () => Promise.reject(new Error('later')) }, now: () => 0, log: (l) => lines.push(l) });
  rejected.start();
  await new Promise(setImmediate);
  assert.equal(lines[1], 'plugin list: later');
  assert.deepEqual(rejected.enabled, []);
});
