'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const geo = require('../lib/anchor/geo');
const { Fixes, Readings } = require('../lib/anchor/fixes');
const { Judge } = require('../lib/anchor/judge');
const { plan, Results, herePoint, actorOf, RESULTS_KEPT } = require('../lib/anchor/executor');
const { defaults } = require('../lib/anchor/settings');
const { SELF, EQUATOR, NORTH, at, n2kFix, manualClock } = require('./helpers/anchor');

const A = 'can0.receiver-a';
const DEGREE_M = (geo.EARTH_RADIUS_M * Math.PI) / 180;

/** A context for plan(): real fixes and readings, a judge, a watch or none. */
function context({ app = {}, settings = defaults(), watch = null } = {}) {
  const clock = manualClock(100000);
  const readings = new Readings({ now: clock.now });
  const fixes = new Fixes({ now: clock.now, app: { selfContext: SELF, ...app } });
  const judge = new Judge({ newId: () => 'I1' });
  if (watch) judge.drop(clock.now(), { anchor: watch.anchor, radius: watch.radius });
  const ctx = {
    clock, readings, fixes, judge, settings, watch,
    get now() { return clock.now(); },
    deadline: undefined,
  };
  ctx.put = (path, value) => readings.put(path, value);
  return ctx;
}

/** A context whose Signal K has `gps` as its sensors.gps values. */
function withGps(gps) {
  return context({ app: { getSelfPath: (p) => gps[p] } });
}

const drop = (extra = {}) => ({ command: 'anchor.set', radius: 40, placement: { type: 'position', position: at(EQUATOR, 30), kind: 'chart' }, ...extra });
const HERE = drop({ placement: { type: 'here' } });
const WATCH = { watchId: 'W1', revision: 3, anchor: { ...EQUATOR }, radius: 40 };

function near(a, b, tolerance = 0.01) {
  const d = geo.distance(a, b);
  assert.ok(d <= tolerance, `${d} m apart`);
}

test('a drop is refused in order: expired, already armed, out of range, invalid position, no fix', () => {
  const all = context({ watch: WATCH });
  all.deadline = all.now;
  const bad = { command: 'anchor.set', radius: 5, placement: { type: 'nowhere' } };
  assert.deepEqual(plan(bad, all), { reason: 'expired' }, 'expiry is checked at equality');
  all.deadline = all.now + 1;
  assert.deepEqual(plan(bad, all), { reason: 'already_armed' });
  all.watch = null;
  assert.deepEqual(plan(bad, all), { reason: 'out_of_range' });
  assert.deepEqual(plan({ ...bad, radius: undefined }, all), { reason: 'out_of_range' }, 'a missing radius');
  assert.deepEqual(plan({ ...bad, radius: '40' }, all), { reason: 'out_of_range' });
  assert.deepEqual(plan({ ...bad, radius: 40 }, all), { reason: 'invalid_position' });
  assert.deepEqual(plan({ ...bad, radius: 40, placement: { type: 'here' } }, all), { reason: 'no_fix' });
});

test('radii 10 and 1000 are taken, 9.99 and 1000.01 are not', () => {
  const ctx = context();
  assert.equal(plan(drop({ radius: 10 }), ctx).type, 'drop');
  assert.equal(plan(drop({ radius: 1000 }), ctx).type, 'drop');
  assert.deepEqual(plan(drop({ radius: 9.99 }), ctx), { reason: 'out_of_range' });
  assert.deepEqual(plan(drop({ radius: 1000.01 }), ctx), { reason: 'out_of_range' });
});

test('a chart placement: as given, no fix needed; other kinds and malformed ones are invalid', () => {
  const ctx = context();
  assert.deepEqual(plan(drop({ placement: { type: 'position', position: at(NORTH, 5), kind: 'chart' } }), ctx),
    { type: 'drop', anchor: at(NORTH, 5), placed: 'chart', radius: 40 });
  for (const placement of [
    { type: 'position', position: { lat: 0, lon: 0 }, kind: 'chart' },
    { type: 'position', position: { lat: 91, lon: 0 }, kind: 'chart' },
    ...['antenna', 'coordinates', 'back', 'bow', undefined].map((kind) => ({ type: 'position', position: at(NORTH, 5), kind })),
    { type: 'position', kind: 'chart' },
    { type: 'relative', from: 'bow', distance: 30 },
    null,
    'here',
  ]) {
    assert.deepEqual(plan(drop({ placement }), ctx), { reason: 'invalid_position' }, JSON.stringify(placement));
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
  const placed = plan(HERE, ctx);
  assert.equal(placed.placed, 'bow');
  near(placed.anchor, geo.offset(EQUATOR, 1.1, 8, 0));
  assert.deepEqual(herePoint(ctx), { point: placed.anchor, placed: 'bow' }, 'what the state offers');
});

test('a drop here without a heading: at the antenna, never refused', () => {
  const ctx = withGps({ 'sensors.gps.fromBow.value': 8, 'sensors.gps.fromCenter.value': 1 });
  ctx.fixes.onDelta(n2kFix(A, EQUATOR));
  assert.deepEqual(plan(HERE, ctx), { type: 'drop', anchor: EQUATOR, placed: 'antenna', radius: 40 });
  ctx.put('navigation.headingMagnetic', 1);
  assert.equal(plan(HERE, ctx).placed, 'antenna', 'magnetic without variation is no heading');
  ctx.put('navigation.headingTrue', 1);
  ctx.clock.advance(3001);
  ctx.fixes.onDelta(n2kFix(A, EQUATOR));
  assert.equal(plan(HERE, ctx).placed, 'antenna', 'a heading over 3 s old is no heading');
  const unknown = withGps({ 'sensors.gps.fromCenter.value': 1 });
  unknown.fixes.onDelta(n2kFix(A, EQUATOR));
  unknown.put('navigation.headingTrue', 1);
  assert.equal(plan(HERE, unknown).placed, 'antenna', 'a heading but no fromBow');
  assert.deepEqual(herePoint(unknown), { point: EQUATOR, placed: 'antenna' }, 'what the state offers');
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

test('an adjust: no watch, a changed watch, then the radius and placement checked before either changes', () => {
  const none = context();
  assert.deepEqual(plan({ command: 'anchor.adjust', watchId: 'W1', revision: 3, radius: 50 }, none), { reason: 'no_watch' });
  const ctx = context({ watch: WATCH });
  const adjust = (fields) => plan({ command: 'anchor.adjust', watchId: 'W1', revision: 3, ...fields }, ctx);
  assert.deepEqual(plan({ command: 'anchor.adjust', watchId: 'W0', revision: 3, radius: 50 }, ctx), { reason: 'watch_changed' });
  assert.deepEqual(plan({ command: 'anchor.adjust', watchId: 'W1', revision: 2, radius: 50 }, ctx), { reason: 'watch_changed' });
  assert.deepEqual(adjust({ radius: 5000, placement: { type: 'here' } }), { reason: 'out_of_range' }, 'a refused combination changes nothing');
  assert.deepEqual(adjust({ radius: 50, placement: { type: 'here' } }), { reason: 'no_fix' });
  assert.deepEqual(adjust({}), { reason: 'invalid_position' });
  const point = at(EQUATOR, 15, 0);
  const both = adjust({ radius: 50, placement: { type: 'position', position: point, kind: 'chart' } });
  assert.deepEqual(both, { type: 'adjust', anchor: point, placed: 'chart', radius: 50, changed: true });
  assert.deepEqual(adjust({ radius: 40 }), { type: 'adjust', anchor: null, placed: null, radius: null, changed: false }, 'the same radius');
  assert.deepEqual(adjust({ placement: { type: 'position', position: { ...EQUATOR }, kind: 'chart' } }).changed, false, 'the same point');
});

test('a weigh: the watch named, or nothing to do', () => {
  assert.deepEqual(plan({ command: 'anchor.raise', watchId: 'W0' }, context()), { type: 'raise', changed: false });
  const ctx = context({ watch: WATCH });
  assert.deepEqual(plan({ command: 'anchor.raise', watchId: 'W0' }, ctx), { reason: 'watch_changed' }, 'a late weigh leaves a newer watch');
  assert.deepEqual(plan({ command: 'anchor.raise' }, ctx), { reason: 'watch_changed' });
  assert.deepEqual(plan({ command: 'anchor.raise', watchId: 'W1' }, ctx), { type: 'raise', changed: true });
});

test('a silence: the incidents named at the counts seen, never all at once', () => {
  const ctx = context({ watch: WATCH });
  assert.deepEqual(plan({ command: 'anchor.silence', incidents: [{ id: 'I1', sounding: 1 }] }, ctx), { reason: 'alarm_changed' });
  assert.deepEqual(plan({ command: 'anchor.silence' }, ctx), { reason: 'unsupported' });
  for (let s = 1; s <= 70; s++) ctx.judge.tick(ctx.now + s * 1000, null);
  assert.deepEqual(plan({ command: 'anchor.silence', incidents: [{ id: 'I1', sounding: 1 }] }, ctx), { type: 'silence', targets: [{ id: 'I1', sounding: 1 }] });
  assert.deepEqual(plan({ command: 'anchor.silence', incidents: [{ id: 'I1', sounding: 2 }] }, ctx), { reason: 'alarm_changed' });
  assert.deepEqual(plan({ command: 'anchor.silence', incidents: [{ id: 'I1' }] }, ctx), { reason: 'alarm_changed' });
  assert.deepEqual(plan({ command: 'anchor.silence', all: true }, ctx), { reason: 'unsupported' });
});

test('settings: the stereo\'s, checked whole', () => {
  const ctx = context();
  assert.deepEqual(plan({ command: 'boat.settings', settings: { stereo: { on: false, high: 20 } } }, ctx),
    { type: 'settings', settings: { stereo: { on: false, high: 20 } }, changed: ['stereo'] });
  assert.deepEqual(plan({ command: 'boat.settings', settings: { stereo: { high: 25 } } }, ctx), { reason: 'out_of_range' });
  assert.deepEqual(plan({ command: 'boat.settings', settings: { stereo: { on: false }, usualRadius: 35 } }, ctx), { reason: 'invalid_setting' });
});

test('anything else is unsupported', () => {
  for (const command of [{ command: 'alarm.test' }, { command: 'anchor.drop' }, { command: 'anchor.setRadius', radius: 60 }, {}, null, 'anchor.set']) {
    assert.deepEqual(plan(command, context({ watch: WATCH })), { reason: 'unsupported' });
  }
});

test('kept results: the latest 1024, the oldest forgotten', () => {
  const results = new Results();
  for (let i = 0; i <= RESULTS_KEPT; i++) results.add(`c${i}`, { id: `c${i}`, status: 'applied' });
  assert.equal(results.size, RESULTS_KEPT);
  assert.equal(results.get('c0'), undefined, 'the oldest forgotten');
  assert.deepEqual(results.get('c1'), { id: 'c1', status: 'applied' });
  results.get('c1').status = 'changed';
  assert.equal(results.get('c1').status, 'applied', 'a copy');
});

test('who: only the known fields, bounded', () => {
  assert.deepEqual(actorOf({ via: 'app', member: 'M', phone: 'x'.repeat(100), extra: 1, name: 7 }), { via: 'app', member: 'M', phone: 'x'.repeat(64) });
  assert.deepEqual(actorOf(null), {});
});
