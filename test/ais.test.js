'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { AisTracker, STATIC_EVERY_MS } = require('../lib/ais/targets');
const { controlledClock, BASE } = require('./helpers/fakes');

function vessel(mmsi, { t = BASE - 20000, sog, cog, heading, name, shipType, aisClass, destination, length, beam, position } = {}) {
  const v = { mmsi, navigation: { position: { value: position || { latitude: 30.25, longitude: -40.5 }, timestamp: new Date(t).toISOString() } } };
  if (sog !== undefined) v.navigation.speedOverGround = { value: sog };
  if (cog !== undefined) v.navigation.courseOverGroundTrue = { value: cog };
  if (heading !== undefined) v.navigation.headingTrue = { value: heading };
  if (destination !== undefined) v.navigation.destination = { commonName: { value: destination } };
  if (name !== undefined) v.name = name;
  if (shipType !== undefined) v.design = { ...(v.design || {}), aisShipType: { value: { id: shipType, name: 'Cargo' } } };
  if (length !== undefined) v.design = { ...(v.design || {}), length: { value: { overall: length } } };
  if (beam !== undefined) v.design = { ...(v.design || {}), beam: { value: beam } };
  if (aisClass !== undefined) v.sensors = { ais: { class: { value: aisClass } } };
  return v;
}

test('a target goes with its report time, position and what it reported, in SI', () => {
  const { clock } = controlledClock();
  const ais = new AisTracker({ clock });
  const pending = ais.pending({ a: vessel('987654321', { sog: 2.1, cog: 1.71, heading: 1.69, name: 'TEST TARGET', shipType: 52, aisClass: 'A', destination: 'TEST PORT', length: 32, beam: 9 }) }, null);
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0].target, {
    mmsi: 987654321, t: BASE - 20000, position: { lat: 30.25, lon: -40.5 }, sog: 2.1, cog: 1.71, heading: 1.69,
    name: 'TEST TARGET', shipType: 52, aisClass: 'A', destination: 'TEST PORT', length: 32, beam: 9,
  });
});

test('a missing speed or course is left out, never sent as zero', () => {
  const { clock } = controlledClock();
  const target = new AisTracker({ clock }).pending({ a: vessel('987654321') }, null)[0].target;
  assert.equal('sog' in target, false);
  assert.equal('cog' in target, false);
  assert.equal('heading' in target, false);
  const zero = new AisTracker({ clock }).pending({ a: vessel('987654321', { sog: 0 }) }, null)[0].target;
  assert.equal(zero.sog, 0, 'a real zero is a reading');
});

test('only new reports go; static data when it changes, and periodically', () => {
  const { clock, time } = controlledClock();
  const ais = new AisTracker({ clock });
  const tree = { a: vessel('987654321', { name: 'X', t: BASE - 1000 }) };
  ais.sent(ais.pending(tree, null));
  assert.equal(ais.pending(tree, null).length, 0, 'nothing new');

  time.advance(60 * 1000);
  tree.a = vessel('987654321', { name: 'X', t: time.system - 1000 });
  const next = ais.pending(tree, null);
  assert.equal(next.length, 1);
  assert.equal(next[0].target.name, undefined, 'unchanged static data waits');
  ais.sent(next);

  time.advance(60 * 1000);
  tree.a = vessel('987654321', { name: 'Y', t: time.system - 1000 });
  const renamed = ais.pending(tree, null);
  assert.equal(renamed[0].target.name, 'Y');
  ais.sent(renamed);

  time.advance(STATIC_EVERY_MS);
  tree.a = vessel('987654321', { name: 'Y', t: time.system - 1000 });
  assert.equal(ais.pending(tree, null)[0].target.name, 'Y', 'every half hour in any case');
});

test('the boat herself, bad MMSIs, stale and future reports are left out', () => {
  const { clock } = controlledClock();
  const ais = new AisTracker({ clock });
  const pending = ais.pending({
    self: vessel('111222333'),
    nomm: vessel(undefined),
    bad: vessel('1234567890'),
    zero: vessel('0'),
    stale: vessel('316000001', { t: BASE - 7 * 3600 * 1000 }),
    future: vessel('316000002', { t: BASE + 20 * 60 * 1000 }),
    nopos: { mmsi: '316000003', navigation: {} },
    ok: vessel('316000004'),
  }, 111222333);
  assert.deepEqual(pending.map((p) => p.mmsi), [316000004]);
});

test('targets that left are forgotten', () => {
  const { clock } = controlledClock();
  const ais = new AisTracker({ clock });
  ais.sent(ais.pending({ a: vessel('987654321') }, null));
  assert.equal(ais.tracked, 1);
  ais.pending({}, null);
  assert.equal(ais.tracked, 0);
});
