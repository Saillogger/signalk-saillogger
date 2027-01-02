'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const geo = require('../lib/anchor/geo');
const { Fixes, Readings } = require('../lib/anchor/fixes');
const { Judge } = require('../lib/anchor/judge');
const { plan, Results, isId, whoOf, COMMANDS, RESULTS_KEPT } = require('../lib/anchor/executor');
const { defaults } = require('../lib/anchor/settings');
const { SELF, EQUATOR, NORTH, at, n2kFix, manualClock } = require('./helpers/anchor');

const A = 'can0.receiver-a';
const DEGREE_M = (geo.EARTH_RADIUS_M * Math.PI) / 180;
const DEG = Math.PI / 180;
const MID_2027 = Date.UTC(2027, 6, 2, 12); // 2027.5

/**
 * A context for plan(): real fixes and readings, the readings' World
 * Magnetic Model at the latest usable fix on 2027.5, as the watch has them,
 * a judge, a watch or none, the stereo's word and its zones to choose
 * from, and the NMEA 2000 displays' word.
 */
function context({ app = {}, settings = defaults(), watch = null, stereo = 'ready', zones = null, nmea2000 = 'ready', testing = false } = {}) {
  const clock = manualClock(100000);
  const fixes = new Fixes({ now: clock.now, app: { selfContext: SELF, ...app } });
  const readings = new Readings({
    now: clock.now,
    position: () => (fixes.latestUsable() ? fixes.latestUsable().position : null),
    wallNow: () => MID_2027,
  });
  const judge = new Judge({ newId: () => 'I1' });
  if (watch) judge.drop(clock.now(), { anchor: watch.anchor, radius: watch.radius });
  const ctx = {
    clock, readings, fixes, judge, settings, watch, testing,
    get now() { return clock.now(); },
    stereo: () => stereo,
    zones: () => zones,
    nmea2000: () => nmea2000,
  };
  ctx.put = (path, value) => readings.put(path, value);
  return ctx;
}

/** A context whose Signal K has `gps` as its sensors.gps values. */
function withGps(gps) {
  return context({ app: { getSelfPath: (p) => gps[p] } });
}

const drop = (extra = {}) => ({ type: 'drop', id: 'c1', radius: 40, position: at(EQUATOR, 30), ...extra });
const HERE = { type: 'drop', id: 'c1', radius: 40 };
const WATCH = { watchId: 'W1', revision: 3, anchor: { ...EQUATOR }, radius: 40 };

/** The judge of `ctx` with a position lost raised, as incident I1. */
function soundingIn(ctx) {
  for (let s = 1; s <= 70; s++) ctx.judge.tick(ctx.now + s * 1000, null);
  assert.equal(ctx.judge.sounding(), true);
  return ctx;
}

function near(a, b, tolerance = 0.01) {
  const d = geo.distance(a, b);
  assert.ok(d <= tolerance, `${d} m apart`);
}

test('the commands, as the protocol names them', () => {
  assert.deepEqual(COMMANDS, ['drop', 'adjust', 'weigh', 'silence', 'settings', 'test']);
  assert.ok(Object.isFrozen(COMMANDS));
});

test('a drop is refused in order: radius, position, already armed, no fix', () => {
  const ctx = context({ watch: WATCH });
  for (const radius of [undefined, null, '40', NaN, Infinity, [40], { value: 40 }]) {
    assert.deepEqual(plan(drop({ radius, position: 'x' }), ctx), { reason: 'invalid' }, `radius ${String(radius)}`);
  }
  assert.deepEqual(plan(drop({ radius: 5, position: 'x' }), ctx), { reason: 'out_of_range' });
  assert.deepEqual(plan(drop({ position: 'x' }), ctx), { reason: 'invalid' });
  assert.deepEqual(plan(drop({ position: at(NORTH, 5) }), ctx), { reason: 'already_armed' });
  assert.deepEqual(plan(HERE, ctx), { reason: 'already_armed' });
  ctx.watch = null;
  assert.deepEqual(plan(HERE, ctx), { reason: 'no_fix' });
  assert.deepEqual(plan({ ...HERE, deadline: 1 }, ctx), { reason: 'no_fix' }, 'no deadline: what one says is ignored');
});

test('radii 10 and 1000 are taken, 9.99 and 1000.01 are not', () => {
  const ctx = context();
  assert.equal(plan(drop({ radius: 10 }), ctx).type, 'drop');
  assert.equal(plan(drop({ radius: 1000 }), ctx).type, 'drop');
  assert.deepEqual(plan(drop({ radius: 9.99 }), ctx), { reason: 'out_of_range' });
  assert.deepEqual(plan(drop({ radius: 1000.01 }), ctx), { reason: 'out_of_range' });
});

test('a chart point: as given, no fix needed; a malformed one is invalid', () => {
  const ctx = context();
  assert.deepEqual(plan(drop({ position: at(NORTH, 5) }), ctx), { type: 'drop', anchor: at(NORTH, 5), radius: 40 });
  for (const position of [{ lat: 0, lon: 0 }, { lat: 91, lon: 0 }, { lat: 10, lon: 181 }, { lat: 10 }, { lat: '10', lon: 20 },
    'here', [10, 20], 7, true, { type: 'position', position: at(NORTH, 5), kind: 'chart' }]) {
    assert.deepEqual(plan(drop({ position }), ctx), { reason: 'invalid' }, JSON.stringify(position));
  }
});

test('a drop here: no fix once the latest is over 5 s old', () => {
  const ctx = context();
  ctx.fixes.onDelta(n2kFix(A, EQUATOR));
  ctx.clock.advance(5001);
  assert.deepEqual(plan(HERE, ctx), { reason: 'no_fix' }, '5.001 s old');
  ctx.fixes.onDelta(n2kFix(A, EQUATOR));
  ctx.clock.advance(5000);
  assert.equal(plan(HERE, ctx).type, 'drop', '5 s old');
});

test('a drop here with sensors.gps.fromBow and no fromCenter, and a fresh heading: at the bow', () => {
  const ctx = withGps({ 'sensors.gps.fromBow.value': 8 });
  ctx.fixes.onDelta(n2kFix(A, EQUATOR));
  ctx.put('navigation.headingMagnetic', 1);
  ctx.put('navigation.magneticVariation', 0.1);
  near(plan(HERE, ctx).anchor, geo.offset(EQUATOR, 1.1, 8, 0));
});

test('a drop here with sensors.gps.fromBow and only a magnetic heading, Signal K having no variation: at the bow, by the World Magnetic Model', () => {
  const ctx = withGps({ 'sensors.gps.fromBow.value': 8 });
  const here = { lat: -13, lon: -59 }; // NOAA's WMM2025 test values: 17.49° west there, at sea level, at 2027.5
  ctx.fixes.onDelta(n2kFix(A, here));
  ctx.put('navigation.headingMagnetic', 100 * DEG);
  near(plan(HERE, ctx).anchor, geo.offset(here, (100 - 17.49) * DEG, 8, 0));
  ctx.put('navigation.magneticVariation', 2 * DEG); // Signal K's variation first
  near(plan(HERE, ctx).anchor, geo.offset(here, 102 * DEG, 8, 0));
});

test('a drop here without a heading: at the antenna, never refused', () => {
  const ctx = withGps({ 'sensors.gps.fromBow.value': 8, 'sensors.gps.fromCenter.value': 1 });
  ctx.fixes.onDelta(n2kFix(A, EQUATOR));
  assert.deepEqual(plan(HERE, ctx), { type: 'drop', anchor: EQUATOR, radius: 40 });
  ctx.readings.put('navigation.headingMagnetic', 1, { replay: true });
  assert.deepEqual(plan(HERE, ctx).anchor, EQUATOR, 'a replayed heading is no heading');
  ctx.put('navigation.headingTrue', 1);
  ctx.clock.advance(3001);
  ctx.fixes.onDelta(n2kFix(A, EQUATOR));
  assert.deepEqual(plan(HERE, ctx).anchor, EQUATOR, 'a heading over 3 s old is no heading');
  const unknown = withGps({ 'sensors.gps.fromCenter.value': 1 });
  unknown.fixes.onDelta(n2kFix(A, EQUATOR));
  unknown.put('navigation.headingTrue', 1);
  assert.deepEqual(plan(HERE, unknown).anchor, EQUATOR, 'a heading but no fromBow');
});

test('a drop here at the bow, worked by hand: both offset signs, the position as received, Signal K\'s .ccrp copy left out', () => {
  // Heading due east: the bow is fromBow east of the antenna, and fromCenter north of it for a starboard antenna.
  const antenna = at(EQUATOR, 100);
  const expected = (fromBow, fromCenter) => ({
    lat: antenna.lat + fromCenter / DEGREE_M,
    lon: antenna.lon + fromBow / DEGREE_M,
  });
  for (const [fromBow, fromCenter] of [[10, 2], [10, -2], [0.5, 0]]) {
    const gps = { 'sensors.gps.fromBow.value': fromBow, 'sensors.gps.fromCenter.value': fromCenter };
    const ctx = context({ app: { getSelfPath: (p) => gps[p], config: { settings: { gnssCorrection: 'replace' } } } });
    ctx.put('navigation.headingTrue', Math.PI / 2);
    ctx.fixes.onDelta(n2kFix(A, antenna));
    ctx.fixes.onDelta(n2kFix('gps1.ccrp', at(antenna, 50)));
    near(plan(HERE, ctx).anchor, expected(fromBow, fromCenter), 0.01);
  }
});

test('an adjust: the watch named, a chart point, a radius or both, checked first; then no watch, then a changed watch', () => {
  const none = context();
  assert.deepEqual(plan({ type: 'adjust', watchId: 'W1', revision: 3, radius: 50 }, none), { reason: 'no_watch' });
  assert.deepEqual(plan({ type: 'adjust', watchId: 'W1', revision: 3 }, none), { reason: 'invalid' }, 'neither');
  assert.deepEqual(plan({ type: 'adjust', radius: 50 }, none), { reason: 'invalid' }, 'no watchId nor revision');
  assert.deepEqual(plan({ type: 'adjust', watchId: 'W1', revision: 3, radius: 5000 }, none), { reason: 'out_of_range' });
  const ctx = context({ watch: WATCH });
  const adjust = (fields) => plan({ type: 'adjust', id: 'c2', watchId: 'W1', revision: 3, ...fields }, ctx);
  assert.deepEqual(adjust({ watchId: 'W0', radius: 50 }), { reason: 'watch_changed' });
  assert.deepEqual(adjust({ revision: 2, radius: 50 }), { reason: 'watch_changed' });
  for (const watchId of [undefined, null, '', 7, ['W1'], 'W'.repeat(65), 'W\u00e9']) {
    assert.deepEqual(adjust({ watchId, radius: 50 }), { reason: 'invalid' }, `watchId ${JSON.stringify(watchId)}`);
  }
  for (const revision of [undefined, null, 0, -1, 2.5, '3', NaN, Infinity, [3]]) {
    assert.deepEqual(adjust({ revision, radius: 50 }), { reason: 'invalid' }, `revision ${String(revision)}`);
  }
  assert.deepEqual(adjust({ watchId: '', radius: 5000 }), { reason: 'invalid' }, 'the watch named before the radius');
  assert.deepEqual(adjust({}), { reason: 'invalid' });
  assert.deepEqual(adjust({ placement: { type: 'here' } }), { reason: 'invalid' }, 'no placement, nor here');
  assert.deepEqual(adjust({ radius: 5000, position: 'here' }), { reason: 'invalid' });
  assert.deepEqual(adjust({ radius: '50' }), { reason: 'invalid' });
  assert.deepEqual(adjust({ radius: 5000, position: at(EQUATOR, 15, 0) }), { reason: 'out_of_range' }, 'a refused combination changes nothing');
  const point = at(EQUATOR, 15, 0);
  assert.deepEqual(adjust({ radius: 50, position: point }), { type: 'adjust', anchor: point, radius: 50, changed: true });
  assert.deepEqual(adjust({ position: point }), { type: 'adjust', anchor: point, radius: null, changed: true });
  assert.deepEqual(adjust({ radius: 40 }), { type: 'adjust', anchor: null, radius: null, changed: false }, 'the same radius');
  assert.deepEqual(adjust({ position: { ...EQUATOR } }).changed, false, 'the same point');
  assert.equal(adjust({ position: { lat: 0.00000004, lon: -140.00000004 } }).changed, false, 'the same point to 7 decimals, as it is told');
  assert.equal(adjust({ position: { lat: 0.0000001, lon: -140 } }).changed, true, 'a last decimal changed');
  const fine = context({ watch: { ...WATCH, anchor: { lat: 36.932533346, lon: 24.689683387 } } });
  const told = { lat: 36.9325333, lon: 24.6896834 };
  assert.equal(plan({ type: 'adjust', watchId: 'W1', revision: 3, position: told }, fine).changed, false, 'an anchor kept to more decimals');
});

test('a weigh: the watch named, or nothing to do; a watchId missing or malformed, invalid', () => {
  assert.deepEqual(plan({ type: 'weigh', watchId: 'W0' }, context()), { type: 'weigh', changed: false });
  const ctx = context({ watch: WATCH });
  assert.deepEqual(plan({ type: 'weigh', watchId: 'W0' }, ctx), { reason: 'watch_changed' }, 'a late weigh leaves a newer watch');
  assert.deepEqual(plan({ type: 'weigh', watchId: 'W1' }, ctx), { type: 'weigh', changed: true });
  for (const watchId of [undefined, null, '', 7, ['W1'], 'W'.repeat(65), 'W\u00e9']) {
    assert.deepEqual(plan({ type: 'weigh', watchId }, context()), { reason: 'invalid' }, `no watch, watchId ${JSON.stringify(watchId)}`);
    assert.deepEqual(plan({ type: 'weigh', watchId }, ctx), { reason: 'invalid' }, `watchId ${JSON.stringify(watchId)}`);
  }
});

test('a silence: a list of the incidents named, each at the count seen', () => {
  const ctx = context({ watch: WATCH });
  const silence = (incidents) => plan({ type: 'silence', id: 'c3', incidents }, ctx);
  for (const incidents of [undefined, null, [], 'I1', { id: 'I1', sounding: 1 }, [{ id: 'I1' }], [{ id: 'I1', sounding: 0 }],
    [{ id: 'I1', sounding: 1.5 }], [{ id: 'I1', sounding: '1' }], [{ id: '', sounding: 1 }], [{ id: 'x'.repeat(65), sounding: 1 }],
    [{ id: 7, sounding: 1 }], [null], ['I1']]) {
    assert.deepEqual(silence(incidents), { reason: 'invalid' }, JSON.stringify(incidents));
  }
  assert.deepEqual(plan({ type: 'silence', all: true }, ctx), { reason: 'invalid' }, 'never all at once');
  assert.deepEqual(silence([{ id: 'I1', sounding: 1 }]), { reason: 'alarm_changed' }, 'no incident yet');
  soundingIn(ctx);
  assert.deepEqual(silence([{ id: 'I1', sounding: 1, extra: true }]), { type: 'silence', targets: [{ id: 'I1', sounding: 1 }] });
  assert.deepEqual(silence([{ id: 'I1', sounding: 2 }]), { reason: 'alarm_changed' });
  assert.deepEqual(silence([{ id: 'I1', sounding: 1 }, { id: 'I2', sounding: 1 }]), { reason: 'alarm_changed' }, 'each at its count');
  assert.deepEqual(silence([{ id: 'I2', sounding: 1 }, { id: 7, sounding: 1 }]), { reason: 'invalid' }, 'each element checked first');
});

test('settings: the stereo\'s on, volume or both, other members ignored', () => {
  const ctx = context();
  assert.deepEqual(plan({ type: 'settings', stereo: { on: false, volume: 20 } }, ctx),
    { type: 'settings', settings: { ...defaults(), stereo: { on: false, volume: 20 } }, changed: true, stereoChanged: true });
  assert.deepEqual(plan({ type: 'settings', stereo: { volume: 9 }, nearEdge: { on: true } }, ctx),
    { type: 'settings', settings: defaults(), changed: false, stereoChanged: false });
  assert.deepEqual(plan({ type: 'settings', stereo: { volume: 25 } }, ctx), { reason: 'out_of_range' });
  assert.deepEqual(plan({ type: 'settings', stereo: { volume: '18' } }, ctx), { reason: 'invalid' });
  assert.deepEqual(plan({ type: 'settings' }, ctx), { reason: 'invalid' });
  assert.deepEqual(plan({ type: 'settings', settings: { stereo: { on: false } } }, ctx), { reason: 'invalid' });
});

test('settings: the stereo\'s zones, of those to choose from; whatever the stereo does', () => {
  const zones = { serial: '1234567890', zones: [{ zone: 1, name: 'Saloon', on: true }, { zone: 2, name: 'Cockpit', on: true }] };
  const chosen = { ...defaults(), stereo: { on: true, volume: 9, zones: { serial: '1234567890', on: [2] } } };
  for (const stereo of ['ready', 'off', 'sounding', 'stereo_unreachable']) {
    assert.deepEqual(plan({ type: 'settings', stereo: { zones: [{ zone: 1, on: false }] } }, context({ stereo, zones })),
      { type: 'settings', settings: chosen, changed: true, stereoChanged: true }, stereo);
  }
  zones.zones[0].on = false;
  assert.deepEqual(plan({ type: 'settings', stereo: { zones: [{ zone: 1, on: false }] } }, context({ settings: chosen, zones })),
    { type: 'settings', settings: chosen, changed: false, stereoChanged: false }, 'as they are');
  assert.deepEqual(plan({ type: 'settings', stereo: { zones: [{ zone: 2, on: false }] } }, context({ settings: chosen, zones })), { reason: 'invalid' }, 'none left');
  assert.deepEqual(plan({ type: 'settings', stereo: { zones: [{ zone: 1, on: false }] } }, context()), { reason: 'invalid' }, 'none to choose from');
});

test('settings: the NMEA 2000 displays\' on, alone or with the stereo\'s: refused whole when either is', () => {
  const ctx = context();
  const settings = (command) => plan({ type: 'settings', ...command }, ctx);
  const off = { on: false };
  assert.deepEqual(settings({ nmea2000: off }), { type: 'settings', settings: { ...defaults(), nmea2000: off }, changed: true, stereoChanged: false });
  assert.deepEqual(settings({ nmea2000: { on: true } }), { type: 'settings', settings: defaults(), changed: false, stereoChanged: false });
  const both = { stereo: { on: true, volume: 20 }, nmea2000: off };
  assert.deepEqual(settings(both), { type: 'settings', settings: both, changed: true, stereoChanged: true });
  assert.deepEqual(settings({ stereo: null, nmea2000: off }).settings, { ...defaults(), nmea2000: off }, 'a null: not given');
  assert.deepEqual(settings({ stereo: null, nmea2000: null }), { reason: 'invalid' });
  assert.deepEqual(settings({ nmea2000: {} }), { reason: 'invalid' });
  assert.deepEqual(settings({ stereo: { volume: 20 }, nmea2000: { on: 'no' } }), { reason: 'invalid' });
  assert.deepEqual(settings({ stereo: { volume: 25 }, nmea2000: off }), { reason: 'out_of_range' });
});

test('a test: its channel; busy while an alarm sounds, of the stereo also while another runs or one is silenced; the stereo\'s word when it cannot play', () => {
  const ctx = context({ watch: WATCH });
  for (const channel of [undefined, 'plotter', 'Phone', 7]) {
    assert.deepEqual(plan({ type: 'test', channel }, ctx), { reason: 'invalid' }, String(channel));
  }
  assert.deepEqual(plan({ type: 'test', channel: 'phone' }, ctx), { type: 'test', channel: 'phone' });
  assert.deepEqual(plan({ type: 'test', channel: 'stereo' }, ctx), { type: 'test', channel: 'stereo' });
  for (const word of ['off', 'stereo_unreachable', 'stereo_missing']) {
    assert.deepEqual(plan({ type: 'test', channel: 'stereo' }, { ...ctx, stereo: () => word }), { reason: word });
    assert.deepEqual(plan({ type: 'test', channel: 'phone' }, { ...ctx, stereo: () => word }), { type: 'test', channel: 'phone' });
  }
  assert.deepEqual(plan({ type: 'test', channel: 'stereo' }, { ...ctx, testing: true }), { reason: 'busy' }, 'another test of the stereo runs');
  assert.deepEqual(plan({ type: 'test', channel: 'phone' }, { ...ctx, testing: true }), { type: 'test', channel: 'phone' });
  soundingIn(ctx);
  assert.deepEqual(plan({ type: 'test', channel: 'phone' }, ctx), { reason: 'busy' });
  assert.deepEqual(plan({ type: 'test', channel: 'stereo' }, ctx), { reason: 'busy' });
  ctx.judge.silence(ctx.now + 71000, [{ id: 'I1' }]);
  assert.deepEqual(plan({ type: 'test', channel: 'phone' }, ctx), { type: 'test', channel: 'phone' }, 'silenced, nothing sounds');
  assert.deepEqual(plan({ type: 'test', channel: 'stereo' }, ctx), { reason: 'busy' }, 'silenced: the stereo shows it');
});

test('a test of the NMEA 2000 displays: busy while an alarm sounds or is silenced, or while something goes out; their word when nothing can; whatever the stereo does', () => {
  const ctx = context({ watch: WATCH });
  const ask = (changes = {}) => plan({ type: 'test', channel: 'nmea2000' }, { ...ctx, ...changes });
  const runs = { type: 'test', channel: 'nmea2000' };
  assert.deepEqual(ask(), runs);
  assert.deepEqual(ask({ testing: true, stereo: () => 'stereo_missing' }), runs, 'while the stereo is tested, or without one');
  for (const word of ['off', 'nmea2000_missing']) {
    assert.deepEqual(ask({ nmea2000: () => word }), { reason: word });
    assert.deepEqual(plan({ type: 'test', channel: 'stereo' }, { ...ctx, nmea2000: () => word }), { type: 'test', channel: 'stereo' });
  }
  assert.deepEqual(ask({ nmea2000: () => 'sending' }), { reason: 'busy' }, 'another test of them runs');
  soundingIn(ctx);
  assert.deepEqual(ask(), { reason: 'busy' });
  ctx.judge.silence(ctx.now + 71000, [{ id: 'I1' }]);
  assert.deepEqual(ask(), { reason: 'busy' }, 'silenced');
});

test('anything else is unsupported', () => {
  for (const type of ['anchor.set', 'anchor.raise', 'alarm.test', 'raise', 'hello', 'ping', 'state', 'result', 'Drop', '', undefined]) {
    assert.deepEqual(plan({ type, id: 'c1' }, context({ watch: WATCH })), { reason: 'unsupported' }, String(type));
  }
});

test('kept results: the latest 1024, the oldest forgotten', () => {
  const results = new Results();
  for (let i = 0; i <= RESULTS_KEPT; i++) results.add(`c${i}`, { status: 'applied' });
  assert.equal(results.size, RESULTS_KEPT);
  assert.equal(results.get('c0'), undefined, 'the oldest forgotten');
  assert.deepEqual(results.get('c1'), { status: 'applied' });
  results.get('c1').status = 'changed';
  assert.equal(results.get('c1').status, 'applied', 'a copy');
});

test('an Id: 1 to 64 ASCII characters', () => {
  for (const id of ['a', 'x'.repeat(64), 'W_kcbGM0grEmIViAlJw5dw', ' ', '{}', '\u007f']) assert.equal(isId(id), true, JSON.stringify(id));
  for (const id of ['', 'x'.repeat(65), 'é', 'ı', '\u{1F642}', 7, null, undefined, {}, ['a']]) assert.equal(isId(id), false, JSON.stringify(id));
});

test('who: the member when it is an Id, and the phone\'s name, at most 64 characters', () => {
  assert.deepEqual(whoOf({ member: '5307', name: 'x'.repeat(100), extra: 1 }), { member: '5307', name: 'x'.repeat(64) });
  assert.deepEqual(whoOf({ member: 5307, name: '' }), {});
  assert.deepEqual(whoOf({ name: '\u{1F642}'.repeat(70) }), { name: '\u{1F642}'.repeat(64) }, 'characters, not code units');
  assert.deepEqual(whoOf(null), {});
});
