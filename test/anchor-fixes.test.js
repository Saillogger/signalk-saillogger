'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const geo = require('../lib/anchor/geo');
const { Fixes, Readings } = require('../lib/anchor/fixes');
const {
  SELF, EQUATOR, at, fixDelta, n2kFix, ggaFix, positionOnly, manualClock,
} = require('./helpers/anchor');

function setup({ app = {}, ...options } = {}) {
  const clock = manualClock();
  const switches = [];
  const fixes = new Fixes({
    now: clock.now,
    app: { selfContext: SELF, ...app },
    onSwitch: (from, to, when) => switches.push([from, to, when]),
    ...options,
  });
  return { clock, fixes, switches };
}

const A = 'can0.receiver-a';
const B = 'can0.receiver-b';
const C = 'nmea0183.GP';
const HERE = at(EQUATOR, 15);
const THERE = at(EQUATOR, 80);

/**
 * The fixes behind Signal K's source priorities, as from 2.28: the input
 * handler hears every receiver, then the subscription those not in `held`.
 * second(...deltas): a second later, the deltas heard, the source sampled.
 */
function behindPriorities(options) {
  const s = setup(options);
  const held = new Set();
  const second = (...deltas) => {
    s.clock.advance(1000);
    for (const delta of deltas) {
      s.fixes.onDelta(delta);
      if (!held.has(delta.updates[0].$source)) s.fixes.onPassed(delta);
    }
    const sample = s.fixes.takeSample();
    return sample && sample.source;
  };
  return { ...s, held, second };
}

test('NMEA 2000 and GGA fixes qualify, with methods matched whatever their case and spacing', () => {
  for (const method of ['GNSS Fix', 'DGNSS fix', ' precise  GNSS ', 'RTK Fixed Integer', 'RTK float']) {
    const { fixes } = setup();
    fixes.onDelta(n2kFix(A, HERE, { method }));
    assert.equal(fixes.latest().usable, true, method);
    assert.equal(fixes.current, A);
  }
  const { fixes } = setup();
  fixes.onDelta(ggaFix(C, HERE));
  assert.equal(fixes.latest().usable, true);
  assert.deepEqual(fixes.latest().position, HERE);
});

test('each disqualifier: method, integrity, satellites, HDOP, null and 0,0', () => {
  const cases = [
    ['estimated', { method: 'Estimated (DR) mode' }],
    ['no GPS', { method: 'no GPS' }],
    ['manual', { method: 'Manual input' }],
    ['caution', { integrity: 'Caution' }],
    ['unsafe', { integrity: 'Unsafe' }],
    ['not valid', { integrity: 'Not valid' }],
    ['3 satellites', { satellites: 3 }],
    ['HDOP 4.01', { hdop: 4.01 }],
  ];
  for (const [name, quality] of cases) {
    const { fixes } = setup();
    fixes.onDelta(n2kFix(A, HERE, quality));
    assert.equal(fixes.latest().usable, false, name);
    assert.equal(fixes.current, null, name);
  }
  const edge = setup();
  edge.fixes.onDelta(n2kFix(A, HERE, { satellites: 4, hdop: 4, integrity: 'Safe' }));
  assert.equal(edge.fixes.latest().usable, true, '4 satellites and HDOP 4 qualify');

  const zero = setup();
  zero.fixes.onDelta(n2kFix(A, { lat: 0, lon: 0 }));
  assert.equal(zero.fixes.latest().position, null);
  assert.equal(zero.fixes.current, null, '0,0 is no fix');

  const none = setup();
  none.fixes.onDelta(n2kFix(A, null));
  assert.equal(none.fixes.latest().usable, false, 'a null position');
});

test('the fields of an update are read whole, in any order', () => {
  const { fixes } = setup();
  fixes.onDelta(fixDelta(A, HERE, { method: 'GNSS Fix', satellites: 3, order: 'reversed' }));
  assert.equal(fixes.latest().usable, false);
  fixes.onDelta(fixDelta(B, HERE, { method: 'GNSS Fix', satellites: 8, hdop: 1, order: 'reversed' }));
  assert.equal(fixes.latest().usable, true);
});

test('satellites, HDOP and integrity from an earlier update count for 10 s', () => {
  const { fixes, clock } = setup();
  fixes.onDelta(fixDelta(A, undefined, { satellites: 3 }));
  clock.advance(10000);
  fixes.onDelta(fixDelta(A, HERE, { method: 'GNSS Fix' }));
  assert.equal(fixes.latest().usable, false, '3 satellites, 10 s before');
  clock.advance(1);
  fixes.onDelta(fixDelta(A, HERE, { method: 'GNSS Fix' }));
  assert.equal(fixes.latest().usable, true, 'forgotten after 10 s');
});

test('a position without a method qualifies within 10 s of a qualified fix from the same source, never longer', () => {
  const { fixes, clock } = setup();
  fixes.onDelta(n2kFix(A, HERE));
  clock.advance(5000);
  fixes.onDelta(positionOnly(A, HERE));
  assert.equal(fixes.latest().usable, true, 'at 5 s');
  fixes.onDelta(positionOnly(B, HERE));
  assert.equal(fixes.latest().source, A, 'still A');
  assert.equal(fixes.latest().usable, true);
  clock.advance(5000);
  fixes.onDelta(positionOnly(A, HERE));
  assert.equal(fixes.latest().usable, true, 'at 10 s');
  clock.advance(1);
  fixes.onDelta(positionOnly(A, HERE));
  assert.equal(fixes.latest().usable, false, 'at 10.001 s: the positions in between did not extend it');
});

test('a receiver that never reports a method, such as an AIS transponder\'s own position, counts once it has sent positions for 10 s', () => {
  const { fixes, clock } = setup();
  fixes.onDelta(positionOnly(B, HERE));
  assert.equal(fixes.current, null, 'not at its first position');
  clock.advance(9999);
  fixes.onDelta(positionOnly(B, HERE));
  assert.equal(fixes.current, null, 'not before 10 s');
  clock.advance(1);
  fixes.onDelta(positionOnly(B, HERE));
  assert.equal(fixes.current, B, 'followed at 10 s');
  assert.equal(fixes.hereFix().source, B, 'a drop here can start from it');
  clock.advance(60000);
  fixes.onDelta(positionOnly(B, HERE));
  assert.equal(fixes.latest().usable, true, 'a minute on');
  fixes.onDelta(positionOnly(B, null));
  assert.equal(fixes.latest().usable, false, 'a null position is no fix');
  fixes.onDelta(positionOnly(B, HERE));
  assert.equal(fixes.latest().usable, true, 'the next position is');
  fixes.onDelta(fixDelta(B, undefined, { satellites: 2 }));
  fixes.onDelta(positionOnly(B, HERE));
  assert.equal(fixes.latest().usable, false, 'not while it reports too few satellites');
  clock.advance(10001);
  fixes.onDelta(positionOnly(B, HERE));
  assert.equal(fixes.latest().usable, true, 'once that report is older than 10 s');

  fixes.onDelta(fixDelta(B, undefined, { method: 'no GPS' }));
  fixes.onDelta(positionOnly(B, HERE));
  assert.equal(fixes.latest().usable, false, 'once it reports a method, held to it');
  clock.advance(60000);
  fixes.onDelta(positionOnly(B, HERE));
  assert.equal(fixes.latest().usable, false, 'still, a minute on');
});

test('a receiver that never reports a method is only a fallback, once one that does has given no usable fix for 60 s', () => {
  const { fixes, clock, switches } = setup();
  const second = (gps, quality = {}) => {
    clock.advance(1000);
    if (gps) fixes.onDelta(n2kFix(A, HERE, quality));
    fixes.onDelta(positionOnly(B, HERE));
    return fixes.takeSample();
  };
  for (let s = 0; s < 120; s += 1) assert.equal(second(true).source, A, `second ${s}, the GPS working`);
  for (let cycle = 0; cycle < 20; cycle += 1) {
    for (let s = 0; s < 12; s += 1) second(true, { hdop: 9 });
    for (let s = 0; s < 16; s += 1) second(true);
  }
  for (let s = 0; s < 240; s += 1) second(s % 12 === 0);
  for (let s = 0; s < 5; s += 1) second(true);
  assert.deepEqual(switches, [[null, A, switches[0][2]]], 'a GPS that comes and goes is never switched from');

  for (let s = 0; s < 59; s += 1) second(false);
  assert.equal(fixes.current, A, 'the GPS gone 59 s: not yet');
  second(false);
  assert.equal(fixes.current, B, 'gone 60 s: the fallback');
  assert.equal(second(false).source, B);
  assert.equal(second(true).source, A, 'the GPS back: followed again at its first usable fix');
  assert.deepEqual(switches.slice(1).map(([from, to]) => [from, to]), [[A, B], [B, A]]);
});

test('with a GPS that has no fix yet, the fallback is followed, and hands back at the GPS\'s first usable fix', () => {
  const { fixes, clock } = setup();
  for (let s = 0; s < 12; s += 1) {
    clock.advance(1000);
    fixes.onDelta(fixDelta(A, HERE, { method: 'no GPS' }));
    fixes.onDelta(positionOnly(B, HERE));
    fixes.takeSample();
  }
  assert.equal(fixes.current, B);
  clock.advance(1000);
  fixes.onDelta(n2kFix(A, HERE));
  fixes.onDelta(positionOnly(B, HERE));
  assert.equal(fixes.takeSample().source, A);
  assert.equal(fixes.hereFix().source, A, 'a drop here starts from the GPS');
});

test('a fallback hands back only to a receiver that reports a method, not to another fallback', () => {
  const { fixes, clock } = setup();
  const other = 'can0.ais'; // before A, were their fixes to tie
  for (let s = 0; s < 12; s += 1) {
    clock.advance(1000);
    fixes.onDelta(positionOnly(B, HERE));
    fixes.onDelta(positionOnly(other, HERE));
    fixes.takeSample();
  }
  assert.equal(fixes.current, B);
  clock.advance(1000);
  fixes.onDelta(positionOnly(other, HERE));
  fixes.onDelta(n2kFix(A, HERE));
  assert.equal(fixes.takeSample().source, A);
});

test('a fallback\'s 10 s start at its first position, not at its other reports or a null one', () => {
  const { fixes, clock } = setup();
  fixes.onDelta(fixDelta(B, undefined, { satellites: 8 }));
  fixes.onDelta(positionOnly(B, null));
  clock.advance(11000);
  fixes.onDelta(positionOnly(B, HERE));
  assert.equal(fixes.latest().usable, false, 'at its first position');
  clock.advance(10000);
  fixes.onDelta(positionOnly(B, HERE));
  assert.equal(fixes.latest().usable, true, '10 s on');
});

test('a receiver that has reported a method is held to it, even once forgotten', () => {
  const { fixes, clock } = setup();
  fixes.onDelta(n2kFix(C, HERE));
  fixes.onDelta(fixDelta(A, undefined, { method: 'no GPS' }));
  clock.advance(10 * 60 * 1000);
  fixes.maintain();
  for (let s = 0; s < 70; s += 1) {
    clock.advance(1000);
    fixes.onDelta(positionOnly(A, HERE));
    fixes.takeSample();
  }
  assert.equal(fixes.current, C, 'its positions alone never count');
});

test('a GPS\'s positions before its first method report never count, even if that report rules it out', () => {
  const { fixes, clock } = setup();
  fixes.onDelta(positionOnly(A, HERE));
  clock.advance(200);
  fixes.onDelta(fixDelta(A, HERE, { method: 'Estimated (DR) mode', satellites: 2 }));
  clock.advance(800);
  assert.equal(fixes.takeSample(), null);
  assert.equal(fixes.latestUsable(), null);
  assert.equal(fixes.hereFix(), null);
});

test('a null position or a disqualifying method ends the qualification at once', () => {
  const { fixes, clock } = setup();
  fixes.onDelta(n2kFix(A, HERE));
  clock.advance(1000);
  fixes.onDelta(positionOnly(A, null));
  clock.advance(1000);
  fixes.onDelta(positionOnly(A, HERE));
  assert.equal(fixes.latest().usable, false, 'after a null');

  const method = setup();
  method.fixes.onDelta(n2kFix(A, HERE));
  method.clock.advance(1000);
  method.fixes.onDelta(fixDelta(A, undefined, { method: 'no GPS' }));
  method.clock.advance(1000);
  method.fixes.onDelta(positionOnly(A, HERE));
  assert.equal(method.fixes.latest().usable, false, 'after a method that does not qualify');
});

test('a drop here: no fix once a report disqualifies the receiver, until a qualified fix comes again', () => {
  for (const report of [{ integrity: 'Unsafe' }, { satellites: 2 }, { hdop: 20 }, { method: 'no GPS' }]) {
    const { fixes, clock } = setup();
    fixes.onDelta(n2kFix(A, HERE));
    assert.equal(fixes.hereFix().source, A);
    clock.advance(200);
    fixes.onDelta(fixDelta(A, undefined, report));
    assert.equal(fixes.hereFix(), null, JSON.stringify(report));
    clock.advance(200);
    fixes.onDelta(n2kFix(A, HERE));
    assert.equal(fixes.hereFix().source, A, `${JSON.stringify(report)}, then a qualified fix`);
  }
});

test('one receiver at a time: the first usable one, kept, until it has given no usable fix for 5 s', () => {
  const { fixes, clock, switches } = setup();
  const there = at(EQUATOR, 25);
  fixes.onDelta(n2kFix(A, HERE));
  fixes.onDelta(n2kFix(B, there));
  assert.equal(fixes.takeSample().source, A);
  for (let s = 1; s <= 3; s++) {
    clock.advance(1000);
    fixes.onDelta(n2kFix(B, there));
    fixes.onDelta(n2kFix(A, HERE));
    assert.equal(fixes.takeSample().source, A, 'the choice sticks');
  }
  // A stops at 3 s.
  for (let s = 4; s <= 7; s++) {
    clock.advance(1000);
    fixes.onDelta(n2kFix(B, there));
    assert.equal(fixes.takeSample(), null, `${s} s: still A, nothing new`);
  }
  clock.advance(1000);
  fixes.onDelta(n2kFix(B, there));
  const sample = fixes.takeSample();
  assert.equal(sample.source, B, 'at 8 s, 5 s after A');
  assert.deepEqual(switches.map(([from, to]) => [from, to]), [[null, A], [A, B]]);
  clock.advance(1000);
  fixes.onDelta(n2kFix(A, HERE));
  fixes.onDelta(n2kFix(B, there));
  assert.equal(fixes.takeSample().source, B, 'A back: B is kept');
});

test('a switch goes to the freshest other receiver, ties to the first id', () => {
  const { fixes, clock } = setup();
  fixes.onDelta(n2kFix(A, HERE));
  fixes.takeSample();
  clock.advance(5000);
  fixes.onDelta(n2kFix(C, HERE));
  fixes.onDelta(n2kFix(B, HERE));
  assert.equal(fixes.takeSample().source, B, 'B and C at once: B');
  clock.advance(5000);
  fixes.onDelta(n2kFix(C, HERE));
  clock.advance(1);
  fixes.onDelta(n2kFix(A, HERE));
  assert.equal(fixes.takeSample().source, A, 'A is fresher than C');
});

test('a sample is the newest usable fix since the last one', () => {
  const { fixes, clock } = setup();
  fixes.onDelta(n2kFix(A, HERE));
  clock.advance(300);
  fixes.onDelta(n2kFix(A, at(EQUATOR, 16)));
  clock.advance(300);
  fixes.onDelta(n2kFix(A, at(EQUATOR, 99), { satellites: 2 }));
  const sample = fixes.takeSample();
  assert.equal(geo.distance(sample.position, at(EQUATOR, 16)) < 0.001, true);
  assert.equal(sample.at, 1300, 'the last one had too few satellites');
  assert.equal(fixes.takeSample(), null, 'nothing new');
});

test('a receiver Signal K\'s source priorities hold back does not count, though heard first', () => {
  const { fixes, held, second } = behindPriorities();
  assert.equal(second(n2kFix(B, HERE)), B, 'nothing it prefers heard yet: let through');
  held.add(B);
  for (let s = 1; s <= 4; s++) assert.equal(second(n2kFix(B, HERE), n2kFix(A, THERE)), null, `${s} s: B no longer counts`);
  for (let s = 5; s <= 10; s++) assert.equal(second(n2kFix(B, HERE), n2kFix(A, THERE)), A, `${s} s`);
  assert.deepEqual(fixes.latestUsable().position, THERE);
  assert.deepEqual(fixes.hereFix().position, THERE);
});

test('a receiver Signal K holds back takes over once it is let through, and hands back when the one preferred returns', () => {
  const { held, second } = behindPriorities();
  held.add(B);
  assert.equal(second(n2kFix(A, HERE), n2kFix(B, THERE)), A);
  for (let s = 1; s <= 15; s++) assert.equal(second(n2kFix(B, THERE)), null, `A silent for ${s} s, B not let through yet`);
  held.delete(B);
  assert.equal(second(n2kFix(B, THERE)), B);
  held.add(B);
  for (let s = 1; s <= 4; s++) assert.equal(second(n2kFix(A, HERE), n2kFix(B, THERE)), null, `A back for ${s} s`);
  assert.equal(second(n2kFix(A, HERE), n2kFix(B, THERE)), A);
});

test('a preferred receiver that reports no method counts while Signal K holds back one that does', () => {
  const { held, second } = behindPriorities();
  held.add(A);
  for (let s = 0; s <= 9; s++) assert.equal(second(positionOnly(C, THERE), n2kFix(A, HERE)), null, `${s} s`);
  for (let s = 10; s <= 15; s++) assert.equal(second(positionOnly(C, THERE), n2kFix(A, HERE)), C, `${s} s: not kept waiting by the fixes held back`);
});

test('until Signal K passes a position on, every receiver counts', () => {
  const { fixes, clock, held, second } = behindPriorities();
  held.add(A).add(B);
  for (let s = 1; s <= 6; s++) assert.equal(second(n2kFix(A, HERE), n2kFix(B, THERE)), A, `${s} s`);
  clock.advance(1000);
  fixes.onPassed({ updates: [{ $source: C, values: [{ path: 'navigation.speedOverGround', value: 0.1 }] }] });
  assert.equal(second(n2kFix(A, HERE), n2kFix(B, THERE)), A, 'a reading is no position');
});

test('a corrected copy (.ccrp) let through counts as its receiver\'s, as Signal K\'s settings have it', () => {
  const app = { config: { settings: { gnssSensors: [null, { sensorId: 'stern', $source: B }, { sensorId: 'bow', $source: A }] } } };
  const { held, second } = behindPriorities({ app });
  held.add(A).add(B);
  assert.equal(second(positionOnly('bow.ccrp', HERE)), null, 'the copy itself is no receiver');
  for (let s = 1; s <= 6; s++) assert.equal(second(n2kFix(B, THERE), n2kFix(A, HERE), positionOnly('bow.ccrp', HERE)), A, `${s} s`);
});

test('a receiver whose corrected copies come only after its GGA and RMC keeps counting: the method holds as heard', () => {
  const app = { config: { settings: { gnssSensors: [{ sensorId: 'bow', $source: A }] } } };
  const { fixes, clock, held } = behindPriorities({ app });
  held.add(A);
  for (let s = 1; s <= 30; s++) {
    clock.advance(1000);
    for (const heard of [ggaFix(A, HERE), positionOnly(A, HERE)]) fixes.onDelta(heard);
    for (let copy = 0; copy < 2; copy++) fixes.onPassed(positionOnly('bow.ccrp', HERE));
    assert.ok(fixes.takeSample(), `${s} s`);
  }
});

test('a method in an update of its own counts for the positions after it', () => {
  const { second } = behindPriorities();
  const method = fixDelta(A, undefined, { method: 'GNSS Fix' });
  for (let s = 1; s <= 30; s++) assert.equal(second(method, positionOnly(A, HERE)), A, `${s} s`);
  for (let s = 1; s <= 10; s++) assert.equal(second(positionOnly(A, HERE)), A, `${s} s after the last method`);
  assert.equal(second(positionOnly(A, HERE)), null);
});

test('a position let through from a source not known here holds no receiver back', () => {
  for (const app of [{}, { config: { settings: { gnssSensors: [{ sensorId: 'bow', $source: A }] } } }]) {
    const { held, second } = behindPriorities({ app });
    held.add(A);
    for (let s = 1; s <= 6; s++) assert.equal(second(n2kFix(A, HERE), positionOnly('mast.ccrp', HERE)), A, `${s} s`);
  }
});

test('with a GPS source, only that receiver counts, whatever Signal K prefers, and no other takes over when it goes silent', () => {
  const { fixes, held, second } = behindPriorities({ gpsSource: A });
  assert.equal(second(n2kFix(B, THERE)), null, 'heard first');
  assert.equal(fixes.latest(), null);
  held.add(A);
  for (let s = 1; s <= 6; s++) assert.equal(second(n2kFix(B, THERE), n2kFix(A, HERE)), A, `${s} s`);
  for (let s = 1; s <= 70; s++) assert.equal(second(n2kFix(B, THERE)), null, `A silent for ${s} s`);
  assert.equal(second(n2kFix(B, THERE), n2kFix(A, HERE)), A);
});

test('the newest good fix of every receiver since the last look is told, whether it counts or not, for one to stand in', () => {
  for (const options of [{}, { gpsSource: A }, { gpsSource: 'can0.none' }]) {
    const { fixes, held, clock, second } = behindPriorities(options);
    held.add(B);
    const told = () => fixes.heard().map(({ source, position, at: when }) => [source, position, clock.now() - when]);
    second(n2kFix(A, HERE), n2kFix(B, HERE), n2kFix(B, THERE), positionOnly(C, HERE));
    assert.deepEqual(told(), [[A, HERE, 0], [B, THERE, 0]], 'C\'s quality is not known yet');
    assert.deepEqual(told(), [], 'nothing new');
    second(n2kFix(A, HERE, { hdop: 9 }), n2kFix(B, null));
    assert.deepEqual(told(), []);
    clock.advance(8000);
    second(n2kFix(B, HERE), positionOnly(C, THERE));
    assert.deepEqual(told(), [[B, HERE, 0], [C, THERE, 0]], 'C has sent positions for 10 s');
  }
});

test('a good fix tells when its receiver last moved, 0.1 m or more: the last decimals of a stuck one changing are no movement', () => {
  const { fixes, clock } = setup();
  const movedAt = (place) => {
    clock.advance(1000);
    fixes.onDelta(n2kFix(A, place));
    return fixes.heard()[0].movedAt;
  };
  const decimals = { lat: HERE.lat + 5e-7, lon: HERE.lon };
  for (const place of [HERE, decimals, HERE, decimals]) assert.equal(movedAt(place), -Infinity, 'none seen yet');
  const near = at(HERE, 0.2);
  assert.equal(movedAt(near), clock.now());
  const moved = clock.now();
  for (const place of [near, near]) assert.equal(movedAt(place), moved);
  fixes.onDelta(n2kFix(A, THERE, { hdop: 9 }));
  assert.equal(movedAt(near), moved, 'a poor fix elsewhere does not count');
});

test('while another stands in, the boat is shown where that one has her; a drop here starts from the receiver followed, or else from there', () => {
  const { fixes, clock, second } = behindPriorities({ gpsSource: A });
  const shown = () => fixes.latestUsable().position;
  const here = () => fixes.hereFix() && fixes.hereFix().position;
  second(n2kFix(A, HERE), n2kFix(B, THERE));
  clock.advance(5000);
  assert.deepEqual([shown(), here()], [HERE, HERE]);
  clock.advance(1);
  assert.deepEqual([shown(), here()], [HERE, null], 'over 5 s old');
  fixes.standIn = B;
  assert.deepEqual([shown(), here()], [THERE, null], 'as old');
  second(n2kFix(B, THERE));
  assert.deepEqual([shown(), here()], [THERE, THERE]);
  second(fixDelta(B, undefined, { method: 'no GPS' }));
  assert.deepEqual([shown(), here()], [THERE, null], 'ruled out since');
  second(n2kFix(A, HERE), n2kFix(B, THERE));
  assert.deepEqual([shown(), here()], [THERE, HERE], 'back');
  second(fixDelta(A, undefined, { method: 'no GPS' }));
  assert.deepEqual([shown(), here()], [THERE, THERE]);
  fixes.standIn = null;
  assert.deepEqual([shown(), here()], [HERE, null]);
});

test('a GPS source is that receiver under its other names too: its address or its canonical name, or its corrected copy', () => {
  const app = {
    deltaCache: { canonicaliseSourceRef: (ref) => (ref === 'can0.3' ? A : ref) },
    config: { settings: { gnssSensors: [{ sensorId: 'bow', $source: 'can0.3' }] } },
  };
  for (const gpsSource of ['can0.3', A, 'bow.ccrp']) {
    for (const sent of ['can0.3', A]) {
      const { second } = behindPriorities({ app, gpsSource });
      assert.equal(second(n2kFix(B, THERE), n2kFix(sent, HERE)), A, `${gpsSource}, sent as ${sent}`);
    }
  }
  const { second } = behindPriorities({ app, gpsSource: 'mast.ccrp' });
  assert.equal(second(n2kFix(B, THERE), n2kFix(A, HERE)), null, 'a sensor Signal K does not have');
});

test('corrected sources (.ccrp), other vessels and empty deltas are skipped', () => {
  const { fixes } = setup();
  fixes.onDelta(n2kFix('gps1.ccrp', HERE));
  fixes.onDelta(n2kFix(A, HERE, { context: 'vessels.urn:mrn:imo:mmsi:000000001' }));
  fixes.onDelta({ context: SELF });
  fixes.onDelta({ context: SELF, updates: [null, { values: null }, { $source: A, values: [null, { path: 1 }] }] });
  assert.equal(fixes.latest(), null);
});

test('an NMEA 2000 receiver keeps its identity when its address changes, through Signal K\'s canonical names', () => {
  const app = { deltaCache: { canonicaliseSourceRef: (ref) => (ref === 'can0.43' || ref === 'can0.12' ? A : ref) } };
  const { fixes } = setup({ app });
  fixes.onDelta(n2kFix('can0.43', HERE));
  fixes.onDelta(n2kFix('can0.12', HERE));
  assert.equal(fixes.current, A);
  assert.equal(fixes.latest().source, A);

  const throwing = setup({ app: { deltaCache: { canonicaliseSourceRef: () => { throw new Error('boom'); } } } });
  throwing.fixes.onDelta(n2kFix('can0.43', HERE));
  assert.equal(throwing.fixes.current, 'can0.43', 'the name as sent');
});

test('at most 16 receivers; the stalest is forgotten after 10 minutes, never the one followed', () => {
  const { fixes, clock } = setup();
  fixes.onDelta(n2kFix('r00', HERE));
  for (let i = 1; i < 16; i++) fixes.onDelta(n2kFix(`r${String(i).padStart(2, '0')}`, HERE));
  fixes.onDelta(n2kFix('r16', HERE));
  assert.equal(fixes._sources.has('r16'), false, 'no room');
  clock.advance(10 * 60 * 1000);
  for (let i = 2; i < 16; i++) fixes.onDelta(n2kFix(`r${String(i).padStart(2, '0')}`, HERE));
  fixes.onDelta(n2kFix('r16', HERE));
  assert.equal(fixes._sources.has('r16'), true);
  assert.equal(fixes._sources.has('r01'), false, 'the stalest went');
  assert.equal(fixes._sources.has('r00'), true, 'the one followed stays');
  clock.advance(10 * 60 * 1000);
  fixes.maintain();
  assert.deepEqual([...fixes._sources.keys()], ['r00']);
});

test('the GPS source in the settings counts however many others were heard first', () => {
  const { second } = behindPriorities({ gpsSource: A });
  assert.equal(second(...Array.from({ length: 20 }, (_, i) => n2kFix(`r${i}`, THERE)), n2kFix(A, HERE)), A);
});

test('readings: replayed values have no age, null takes a value away, and a drop here at the bow needs a fresh heading, the boat one under a minute old', () => {
  const clock = manualClock();
  const readings = new Readings({ now: clock.now });
  const put = (path, value, replay = false) => readings.handleDelta(
    { updates: [{ values: [{ path, value }] }] }, { replay },
  );
  put('navigation.headingTrue', 1, true);
  assert.deepEqual(readings.get('navigation.headingTrue'), { value: 1, age: null });
  assert.equal(readings.heading(), null, 'a replayed heading is not fresh');
  put('navigation.headingTrue', 1.2);
  clock.advance(3000);
  assert.deepEqual(readings.heading(), { value: 1.2, type: 'true', age: 3000 });
  clock.advance(1);
  assert.equal(readings.heading(), null, 'over 3 s');
  put('navigation.headingMagnetic', 0.5);
  assert.equal(readings.heading(), null, 'never magnetic alone');
  put('navigation.magneticVariation', -0.1, true);
  assert.deepEqual(readings.heading(), { value: 0.4, type: 'magnetic', age: 0 }, 'variation of any age');
  assert.deepEqual(readings.heading(60000), { value: 1.2, type: 'true', age: 3001 }, 'true first, while it is young enough');
  put('navigation.headingMagnetic', null);
  assert.equal(readings.get('navigation.headingMagnetic'), null);
  assert.equal(readings.heading(), null);
  assert.deepEqual(readings.heading(60000), { value: 1.2, type: 'true', age: 3001 });
  clock.advance(56999);
  assert.equal(readings.heading(60000).age, 60000);
  clock.advance(1);
  assert.equal(readings.heading(60000), null, 'over a minute');
});

test('readings: magnetic made true with Signal K\'s variation, else the World Magnetic Model\'s at the boat\'s latest fix, however old, for the system clock\'s date', () => {
  const deg = Math.PI / 180;
  const clock = manualClock();
  let fix = null;
  let system = Date.UTC(2027, 6, 2, 12); // 2027.5
  const readings = new Readings({ now: clock.now, position: () => fix, wallNow: () => system });
  const degrees = () => readings.heading(60000).value / deg;
  readings.put('navigation.headingMagnetic', 100 * deg);
  assert.equal(readings.heading(60000), null, 'no fix yet: no heading');
  assert.equal(readings.variation(), null);
  fix = { lat: -13, lon: -59 }; // NOAA's WMM2025 test values: 17.49° west there, at sea level, at 2027.5
  assert.equal(readings.heading(60000).type, 'magnetic');
  assert.ok(Math.abs(degrees() - 82.51) < 0.01, `west: the true heading less than the magnetic, ${degrees()}`);
  assert.ok(Math.abs(readings.variation() / deg + 17.49) < 0.01);
  system = Date.UTC(2040, 0, 1);
  const edge = readings.heading(60000).value;
  system = Date.UTC(2030, 0, 1);
  assert.equal(readings.heading(60000).value, edge, 'after 2030.0: the model at its edge');
  readings.put('navigation.magneticVariation', 2 * deg, { replay: true });
  assert.equal(readings.get('navigation.magneticVariation').age, null);
  assert.ok(Math.abs(degrees() - 102) < 1e-9, 'Signal K\'s variation first, replayed or not');
  readings.put('navigation.magneticVariation', null);
  readings.put('navigation.headingTrue', 50 * deg);
  assert.ok(Math.abs(degrees() - 50) < 1e-9, 'the true heading first');
  readings.put('navigation.headingTrue', null);
  clock.advance(60001);
  assert.equal(readings.heading(60000), null, 'a magnetic heading over a minute old: none');
  readings.put('navigation.headingMagnetic', 100 * deg, { replay: true });
  assert.equal(readings.heading(60000), null, 'a replayed one: none');
});

test('the antenna\'s offsets: sensors.gps.fromBow, with fromCenter or else 0; none without fromBow', () => {
  const offsets = (gps) => setup({ app: { getSelfPath: (p) => gps[p] } }).fixes.view.gpsOffsets();
  assert.deepEqual(offsets({ 'sensors.gps.fromBow.value': 8, 'sensors.gps.fromCenter.value': 0.4 }), { fromBow: 8, fromCenter: 0.4 });
  assert.deepEqual(offsets({ 'sensors.gps.fromBow.value': 8 }), { fromBow: 8, fromCenter: 0 });
  assert.equal(offsets({ 'sensors.gps.fromCenter.value': 0.4 }), null);
  assert.equal(offsets({ 'sensors.gps.fromBow.value': '8' }), null);
  assert.equal(setup().fixes.view.gpsOffsets(), null, 'no getSelfPath');
});

test('a single receiver\'s fixes are each a sample', () => {
  const { fixes, clock } = setup();
  for (let s = 0; s < 5; s++) {
    fixes.onDelta(n2kFix(A, HERE));
    assert.equal(fixes.takeSample().source, A);
    clock.advance(1000);
  }
});
