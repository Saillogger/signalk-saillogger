'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const geo = require('../lib/anchor/geo');
const { Fixes, Readings } = require('../lib/anchor/fixes');
const {
  SELF, EQUATOR, NORTH, at, fixDelta, n2kFix, ggaFix, positionOnly, manualClock,
} = require('./helpers/anchor');

function setup({ app = {}, ...options } = {}) {
  const clock = manualClock();
  const switches = [];
  const peers = [];
  const readings = new Readings({ now: clock.now });
  const fixes = new Fixes({
    now: clock.now,
    app: { selfContext: SELF, ...app },
    readings,
    onSwitch: (from, to, when) => switches.push([from, to, when]),
    onPeerValue: (source, path, value) => peers.push([source, path, value]),
    ...options,
  });
  return { clock, fixes, readings, switches, peers };
}

const A = 'can0.receiver-a';
const B = 'can0.receiver-b';
const C = 'nmea0183.GP';
const HERE = at(EQUATOR, 15);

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
  assert.equal(zero.fixes.latest().received, null);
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
  assert.equal(fixes.latest().usable, true, 'still A');
  clock.advance(5000);
  fixes.onDelta(positionOnly(A, HERE));
  assert.equal(fixes.latest().usable, true, 'at 10 s');
  clock.advance(1);
  fixes.onDelta(positionOnly(A, HERE));
  assert.equal(fixes.latest().usable, false, 'at 10.001 s: the positions in between did not extend it');

  const other = setup();
  other.fixes.onDelta(positionOnly(B, HERE));
  assert.equal(other.fixes.current, null, 'no qualified fix before it');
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

test('a drop at the bow: no fix once a report disqualifies the receiver, until a qualified fix comes again', () => {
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

test('corrected sources (.ccrp), other vessels and empty deltas are skipped; anchor paths go to the peers', () => {
  const { fixes, peers } = setup();
  fixes.onDelta(n2kFix('gps1.ccrp', HERE));
  fixes.onDelta(n2kFix(A, HERE, { context: 'vessels.urn:mrn:imo:mmsi:000000001' }));
  fixes.onDelta({ context: SELF });
  fixes.onDelta({ context: SELF, updates: [null, { values: null }, { $source: A, values: [null, { path: 1 }] }] });
  assert.equal(fixes.latest(), null);
  fixes.onDelta({
    context: SELF,
    updates: [{ $source: 'anchoralarm', values: [{ path: 'navigation.anchor.position', value: { latitude: 1, longitude: 2 } }] }],
  });
  assert.deepEqual(peers, [['anchoralarm', 'navigation.anchor.position', { latitude: 1, longitude: 2 }]]);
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

test('readings: replayed values have no age, null takes a value away, and a drop at the bow needs a fresh heading', () => {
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
  put('navigation.headingMagnetic', null);
  assert.equal(readings.get('navigation.headingMagnetic'), null);
  assert.equal(readings.heading(), null);
  assert.equal(readings.latestHeading().type, 'true');
});

/** A boat whose Signal K replaces positions (`gnssCorrection` replace), with a row for A. */
function replaceSetup({ status = { mode: 'replace', active: true }, length = 12 } = {}) {
  const corrector = { status };
  const app = {
    config: { settings: { gnssCorrection: 'replace', gnssSensors: [{ $source: A, sensorId: 'gps1', fromBow: 9.5, fromCenter: -1.2 }] } },
    gnssOffsetCorrector: { getStatus: () => corrector.status },
    getSelfPath: (p) => (p === 'design.length.value' ? { overall: length } : undefined),
  };
  const s = setup({ app });
  const put = (path, value, replay = false) => s.readings.handleDelta({ updates: [{ values: [{ path, value }] }] }, { replay });
  return { ...s, corrector, put, row: { fromBow: 9.5, fromCenter: -1.2 } };
}

test('replace, corrector blocked on two fixes running: the positions are at the antenna', () => {
  for (const blocked of ['no-heading', 'no-length']) {
    const { fixes, corrector, clock } = replaceSetup({ status: { mode: 'replace', active: false, blocked } });
    fixes.onDelta(n2kFix(A, HERE));
    assert.equal(fixes.latest().reference, 'unresolved', 'one fix: not yet');
    clock.advance(1000);
    fixes.onDelta(n2kFix(A, HERE));
    assert.equal(fixes.latest().reference, 'antenna', blocked);
    assert.deepEqual(fixes.latest().position, HERE);
    corrector.status = { mode: 'replace', active: true };
    clock.advance(1000);
    fixes.onDelta(n2kFix(A, HERE));
    assert.equal(fixes.latest().reference, 'unresolved', 'the status changed between fixes');
    assert.equal(fixes.latest().usable, false);
  }
});

test('replace, corrector active, one heading to take: back to the antenna within a centimetre', () => {
  const antenna = at(NORTH, 40, 1);
  const cases = [
    ['a fresh true heading', (put) => { put('navigation.headingTrue', 2); put('navigation.headingMagnetic', 5); put('navigation.magneticVariation', 0.1); }, 2],
    ['a stale true heading and nothing else', (put, clock) => { put('navigation.headingTrue', 2.2); clock.advance(30000); }, 2.2],
    ['a replayed true heading and nothing else', (put) => { put('navigation.headingTrue', 2.4, true); }, 2.4],
    ['no true heading: magnetic plus variation', (put) => { put('navigation.headingMagnetic', 1.5); put('navigation.magneticVariation', -0.2, true); }, 1.3],
  ];
  for (const [name, inputs, heading] of cases) {
    const { fixes, put, clock, row } = replaceSetup();
    inputs(put, clock);
    const centre = geo.toCentre(antenna, heading, row, 12);
    fixes.onDelta(n2kFix(A, centre));
    clock.advance(1000);
    fixes.onDelta(n2kFix(A, centre));
    const fix = fixes.latest();
    assert.equal(fix.reference, 'antenna', name);
    assert.ok(geo.distance(fix.position, antenna) < 0.01, `${name}: ${geo.distance(fix.position, antenna)} m`);
  }
});

test('replace: a true heading 5 s old beside a magnetic one: unresolved', () => {
  const { fixes, put, clock, row } = replaceSetup();
  put('navigation.headingMagnetic', Math.PI / 2);
  put('navigation.magneticVariation', 0);
  clock.advance(1000);
  put('navigation.headingTrue', 0);
  clock.advance(4000);
  const antenna = at(EQUATOR, 30);
  const centre = geo.toCentre(antenna, Math.PI / 2, row, 12);
  fixes.onDelta(n2kFix(A, centre));
  clock.advance(1000);
  fixes.onDelta(n2kFix(A, centre));
  assert.equal(fixes.latest().reference, 'unresolved');
  assert.equal(fixes.latest().position, null);
  assert.equal(fixes.latest().usable, false);
  assert.ok(geo.distance(geo.fromCentre(centre, 0, row, 12), antenna) > 5, 'the true heading: metres from the antenna');
  assert.equal(fixes.hereFix().reference, 'unresolved', 'the bow too');
  assert.equal(fixes.current, null);
});

test('replace: a replayed true heading beside a magnetic one is unresolved; a stale true one beside a live magnetic one too', () => {
  const replayed = replaceSetup();
  replayed.put('navigation.headingTrue', 1, true);
  replayed.put('navigation.headingMagnetic', 1.1);
  replayed.put('navigation.magneticVariation', 0);
  replayed.fixes.onDelta(n2kFix(A, HERE));
  replayed.clock.advance(1000);
  replayed.fixes.onDelta(n2kFix(A, HERE));
  assert.equal(replayed.fixes.latest().reference, 'unresolved');

  const stale = replaceSetup();
  stale.put('navigation.headingTrue', 1);
  stale.put('navigation.magneticVariation', 0);
  stale.clock.advance(2600);
  stale.put('navigation.headingMagnetic', 1.1);
  stale.fixes.onDelta(n2kFix(A, HERE));
  stale.clock.advance(1000);
  stale.fixes.onDelta(n2kFix(A, HERE));
  assert.equal(stale.fixes.latest().reference, 'unresolved');
  // Another receiver with no row is followed instead.
  stale.fixes.onDelta(n2kFix(B, HERE));
  assert.equal(stale.fixes.current, B);
  assert.equal(stale.fixes.latest().reference, 'antenna');
});

test('replace without a row for the receiver, or another mode: at the antenna', () => {
  const { fixes } = replaceSetup();
  fixes.onDelta(n2kFix(B, HERE));
  assert.equal(fixes.latest().reference, 'antenna');
  for (const mode of ['off', 'both']) {
    const s = setup({ app: { config: { settings: { gnssCorrection: mode, gnssSensors: [{ $source: A, fromBow: 1, fromCenter: 0 }] } } } });
    s.fixes.onDelta(n2kFix(A, HERE));
    assert.equal(s.fixes.latest().reference, 'antenna', mode);
    assert.deepEqual(s.fixes.latest().position, HERE);
  }
  const off = replaceSetup({ status: { mode: 'off', active: false } });
  off.fixes.onDelta(n2kFix(A, HERE));
  assert.equal(off.fixes.latest().reference, 'antenna', 'the corrector is off');
});

test('a server whose corrector says nothing under replace: unresolved', () => {
  const app = {
    config: { settings: { gnssCorrection: 'replace', gnssSensors: [{ $source: A, fromBow: 1, fromCenter: 0 }] } },
  };
  const { fixes, clock } = setup({ app });
  fixes.onDelta(n2kFix(A, HERE));
  clock.advance(1000);
  fixes.onDelta(n2kFix(A, HERE));
  assert.equal(fixes.latest().reference, 'unresolved');
});

test('the antenna offsets: the receiver\'s row, else sensors.gps with no rows, else the boat\'s own for that receiver', () => {
  const gps = { 'sensors.gps.fromBow.value': 8, 'sensors.gps.fromCenter.value': 0.4 };
  const plain = setup({ app: { getSelfPath: (p) => gps[p] } });
  assert.deepEqual(plain.fixes.offsetsFor(A), { applied: 'signalk', offsets: { fromBow: 8, fromCenter: 0.4 }, row: null, signalk: { fromBow: 8, fromCenter: 0.4 } });
  const own = { source: B, fromBow: 3, fromCenter: 0 };
  assert.equal(plain.fixes.offsetsFor(A, own).applied, 'signalk', 'Signal K\'s first');

  const rows = setup({
    app: { getSelfPath: (p) => gps[p], config: { settings: { gnssCorrection: 'off', gnssSensors: [{ $source: A, fromBow: 9, fromCenter: -1 }] } } },
  });
  assert.equal(rows.fixes.offsetsFor(A).applied, 'row');
  assert.deepEqual(rows.fixes.offsetsFor(A).offsets, { fromBow: 9, fromCenter: -1 });
  assert.equal(rows.fixes.offsetsFor(B).applied, null, 'sensors.gps is another receiver\'s when there are rows');
  assert.equal(rows.fixes.offsetsFor(B, own).applied, 'settings');
  assert.equal(rows.fixes.offsetsFor(C, own).applied, null, 'set for another receiver');
  assert.equal(rows.fixes.offsetsFor(C, { ...own, source: null }).applied, null, 'set for no receiver');

  const replace = setup({ app: { getSelfPath: (p) => gps[p], config: { settings: { gnssCorrection: 'replace', gnssSensors: [] } } } });
  assert.equal(replace.fixes.offsetsFor(A).applied, null, 'sensors.gps is not the antenna\'s under replace');
});

test('a single receiver\'s fixes are each a sample', () => {
  const { fixes, clock } = setup();
  for (let s = 0; s < 5; s++) {
    fixes.onDelta(n2kFix(A, HERE));
    assert.equal(fixes.takeSample().source, A);
    clock.advance(1000);
  }
});
