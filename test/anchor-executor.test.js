'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const geo = require('../lib/anchor/geo');
const { Fixes, Readings } = require('../lib/anchor/fixes');
const { Judge } = require('../lib/anchor/judge');
const { plan, Results, bowPoint, actorOf, RESULTS_KEPT, RESULT_HOLD_MS } = require('../lib/anchor/executor');
const { defaults } = require('../lib/anchor/settings');
const { SELF, EQUATOR, NORTH, ANTIMERIDIAN, at, n2kFix, manualClock } = require('./helpers/anchor');

const A = 'can0.receiver-a';
const DEGREE_M = (geo.EARTH_RADIUS_M * Math.PI) / 180;

/** A context for plan(): real fixes and readings, a judge, a watch or none. */
function context({ app = {}, settings = defaults(), watch = null, peersArmed = false, recovery = null } = {}) {
  const clock = manualClock(100000);
  const readings = new Readings({ now: clock.now });
  const fixes = new Fixes({ now: clock.now, app: { selfContext: SELF, ...app }, readings });
  const judge = new Judge({ newId: () => 'I1' });
  if (watch) judge.drop(clock.now(), { anchor: watch.anchor, radius: watch.radius });
  const ctx = {
    clock, readings, fixes, judge, settings, watch, peersArmed, recovery,
    get now() { return clock.now(); },
    deadline: undefined,
  };
  ctx.put = (path, value) => readings.put(path, value);
  return ctx;
}

const drop = (extra = {}) => ({ command: 'anchor.set', radius: 40, placement: { type: 'position', position: at(EQUATOR, 30), kind: 'chart' }, ...extra });
const WATCH = { watchId: 'W1', revision: 3, anchor: { ...EQUATOR }, radius: 40 };

function near(a, b, tolerance = 0.01) {
  const d = geo.distance(a, b);
  assert.ok(d <= tolerance, `${d} m apart`);
}

test('a drop is refused in order: expired, already armed, another watch, out of range, invalid position, no fix', () => {
  const all = context({ watch: WATCH, peersArmed: true });
  all.deadline = all.now;
  const bad = { command: 'anchor.set', radius: 5, placement: { type: 'nowhere' } };
  assert.deepEqual(plan(bad, all), { reason: 'expired' }, 'expiry is checked at equality');
  all.deadline = all.now + 1;
  assert.deepEqual(plan(bad, all), { reason: 'already_armed' });
  all.watch = null;
  assert.deepEqual(plan(bad, all), { reason: 'other_watch' });
  all.peersArmed = false;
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

test('a position placement: as given, any kind; malformed ones are invalid; no fix needed', () => {
  const ctx = context();
  for (const kind of ['antenna', 'chart', 'coordinates', 'back']) {
    assert.deepEqual(plan(drop({ placement: { type: 'position', position: at(NORTH, 5), kind } }), ctx),
      { type: 'drop', anchor: at(NORTH, 5), placed: kind, radius: 40 });
  }
  for (const placement of [
    { type: 'position', position: { lat: 0, lon: 0 }, kind: 'chart' },
    { type: 'position', position: { lat: 91, lon: 0 }, kind: 'chart' },
    { type: 'position', position: at(NORTH, 5), kind: 'bow' },
    { type: 'position', kind: 'chart' },
    null,
    'here',
  ]) {
    assert.deepEqual(plan(drop({ placement }), ctx), { reason: 'invalid_position' }, JSON.stringify(placement));
  }
});

test('a drop at the bow needs a fix at most 5 s old, then a fresh heading, then offsets', () => {
  const ctx = context();
  const here = drop({ placement: { type: 'here' } });
  ctx.fixes.onDelta(n2kFix(A, EQUATOR));
  ctx.clock.advance(5001);
  assert.deepEqual(plan(here, ctx), { reason: 'no_fix' }, '5.001 s old');
  ctx.fixes.onDelta(n2kFix(A, EQUATOR));
  ctx.clock.advance(5000);
  assert.deepEqual(plan(here, ctx), { reason: 'no_heading' }, '5 s old: a fix');
  ctx.put('navigation.headingMagnetic', 1);
  assert.deepEqual(plan(here, ctx), { reason: 'no_heading' }, 'magnetic without variation');
  ctx.put('navigation.magneticVariation', 0.1);
  assert.deepEqual(plan(here, ctx), { reason: 'no_offset' }, 'no offsets anywhere');
  ctx.settings = { ...ctx.settings, antenna: { source: A, fromBow: 8, fromCenter: 0 } };
  const placed = plan(here, ctx);
  assert.equal(placed.placed, 'bow');
  near(placed.anchor, geo.destination(EQUATOR, 1.1, 8));
});

test('a drop at the bow, worked by hand: off, both, replace blocked, replace active; both offset signs', () => {
  // Heading due east: the bow is fromBow east of the antenna, and fromCenter north of it for a starboard antenna.
  const antenna = at(EQUATOR, 100);
  const expected = (fromBow, fromCenter) => ({
    lat: antenna.lat + fromCenter / DEGREE_M,
    lon: antenna.lon + fromBow / DEGREE_M,
  });
  const row = (fromBow, fromCenter) => [{ $source: A, sensorId: 'gps1', fromBow, fromCenter }];
  const here = drop({ placement: { type: 'here' } });

  for (const [fromBow, fromCenter] of [[10, 2], [10, -2], [0.5, 0]]) {
    for (const mode of ['off', 'both']) {
      const ctx = context({ app: { config: { settings: { gnssCorrection: mode, gnssSensors: row(fromBow, fromCenter) } } } });
      ctx.put('navigation.headingTrue', Math.PI / 2);
      ctx.fixes.onDelta(n2kFix(A, antenna));
      ctx.fixes.onDelta(n2kFix('gps1.ccrp', at(antenna, 50)));
      near(plan(here, ctx).anchor, expected(fromBow, fromCenter), 0.01);
    }
  }

  const status = { mode: 'replace', active: false, blocked: 'no-length' };
  const replaceApp = {
    config: { settings: { gnssCorrection: 'replace', gnssSensors: row(10, 2) } },
    gnssOffsetCorrector: { getStatus: () => status },
    getSelfPath: (p) => (p === 'design.length.value' ? { overall: 12 } : undefined),
  };
  const blocked = context({ app: replaceApp });
  blocked.put('navigation.headingTrue', Math.PI / 2);
  blocked.fixes.onDelta(n2kFix(A, antenna));
  assert.deepEqual(plan(here, blocked), { reason: 'no_offset' }, 'one blocked fix proves nothing yet');
  blocked.clock.advance(1000);
  blocked.fixes.onDelta(n2kFix(A, antenna));
  near(plan(here, blocked).anchor, expected(10, 2), 0.01);

  status.active = true;
  delete status.blocked;
  const active = context({ app: replaceApp });
  active.put('navigation.headingTrue', Math.PI / 2);
  const centre = geo.toCentre(antenna, Math.PI / 2, { fromBow: 10, fromCenter: 2 }, 12);
  active.fixes.onDelta(n2kFix(A, centre));
  active.clock.advance(1000);
  active.fixes.onDelta(n2kFix(A, centre));
  near(plan(here, active).anchor, expected(10, 2), 0.01);
});

test('relative placements: ahead of the bow along her heading, or along a bearing; from the anchor; at most 2000 m', () => {
  const ctx = context({ settings: { ...defaults(), antenna: { source: A, fromBow: 6, fromCenter: 0 } } });
  ctx.put('navigation.headingTrue', 0.5);
  ctx.fixes.onDelta(n2kFix(A, NORTH));
  const bow = geo.destination(NORTH, 0.5, 6);
  const ahead = plan(drop({ placement: { type: 'relative', from: 'bow', distance: 30 } }), ctx);
  assert.equal(ahead.placed, 'relative');
  near(ahead.anchor, geo.destination(bow, 0.5, 30));
  near(plan(drop({ placement: { type: 'relative', from: 'bow', distance: 30, bearing: -Math.PI / 2 } }), ctx).anchor,
    geo.destination(bow, 1.5 * Math.PI, 30), 0.02);
  assert.deepEqual(plan(drop({ placement: { type: 'relative', from: 'bow', distance: 2000.1 } }), ctx), { reason: 'out_of_range' });
  assert.deepEqual(plan(drop({ placement: { type: 'relative', from: 'bow', distance: -1 } }), ctx), { reason: 'out_of_range' });
  assert.deepEqual(plan(drop({ placement: { type: 'relative', from: 'anchor', distance: 10 } }), ctx), { reason: 'invalid_position' }, 'no anchor on a drop');
  assert.deepEqual(plan(drop({ placement: { type: 'relative', from: 'stern', distance: 10 } }), ctx), { reason: 'invalid_position' });
  assert.deepEqual(plan(drop({ placement: { type: 'relative', from: 'bow', distance: '10' } }), ctx), { reason: 'invalid_position' });

  const armed = context({ watch: { ...WATCH, anchor: { ...ANTIMERIDIAN } } });
  const moved = plan({ command: 'anchor.adjust', watchId: 'W1', revision: 3, placement: { type: 'relative', from: 'anchor', distance: 50, bearing: Math.PI / 2 } }, armed);
  near(moved.anchor, geo.destination(ANTIMERIDIAN, Math.PI / 2, 50));
  assert.ok(moved.anchor.lon < -179.9, 'across the antimeridian');
  assert.deepEqual(plan({ command: 'anchor.adjust', watchId: 'W1', revision: 3, placement: { type: 'relative', from: 'anchor', distance: 15 } }, armed),
    { reason: 'no_heading' }, 'no bearing and no heading');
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
  const both = adjust({ radius: 50, placement: { type: 'relative', from: 'anchor', distance: 15, bearing: 0 } });
  assert.equal(both.changed, true);
  assert.equal(both.radius, 50);
  near(both.anchor, geo.destination(EQUATOR, 0, 15));
  assert.deepEqual(adjust({ radius: 40 }), { type: 'adjust', anchor: null, placed: null, radius: null, changed: false }, 'the same radius');
  assert.deepEqual(adjust({ placement: { type: 'position', position: { ...EQUATOR }, kind: 'chart' } }).changed, false, 'the same point');
});

test('the cloud\'s setRadius is an adjust of the radius with the radius seen checked', () => {
  const ctx = context({ watch: WATCH });
  assert.equal(plan({ command: 'anchor.setRadius', radius: 60, expectedRadius: 40 }, ctx).radius, 60);
  assert.deepEqual(plan({ command: 'anchor.setRadius', radius: 60, expectedRadius: 45 }, ctx), { reason: 'watch_changed' });
  assert.deepEqual(plan({ command: 'anchor.setRadius', radius: 60, watchId: 'W0' }, ctx), { reason: 'watch_changed' });
  assert.deepEqual(plan({ command: 'anchor.setRadius', radius: 60 }, context()), { reason: 'no_watch' });
  const moved = context({ watch: { ...WATCH, revision: 2 } });
  assert.deepEqual(plan({ command: 'anchor.setRadius', radius: 60, watchId: 'W1', revision: 1 }, moved), { reason: 'watch_changed' }, 'the revision given is kept');
  assert.equal(plan({ command: 'anchor.setRadius', radius: 60, watchId: 'W1', revision: 2 }, moved).radius, 60);
});

test('a weigh: the watch named, or nothing to do', () => {
  assert.deepEqual(plan({ command: 'anchor.raise', watchId: 'W0' }, context()), { type: 'raise', changed: false });
  const ctx = context({ watch: WATCH });
  assert.deepEqual(plan({ command: 'anchor.raise', watchId: 'W0' }, ctx), { reason: 'watch_changed' }, 'a late weigh leaves a newer watch');
  assert.deepEqual(plan({ command: 'anchor.raise' }, ctx), { reason: 'watch_changed' });
  assert.deepEqual(plan({ command: 'anchor.raise', watchId: 'W1' }, ctx), { type: 'raise', changed: true });
});

test('a silence: the incidents named at the counts seen, or all that sound', () => {
  const ctx = context({ watch: WATCH });
  assert.deepEqual(plan({ command: 'anchor.silence', all: true }, ctx), { reason: 'not_sounding' });
  assert.deepEqual(plan({ command: 'anchor.silence', incidents: [{ id: 'I1', sounding: 1 }] }, ctx), { reason: 'alarm_changed' });
  assert.deepEqual(plan({ command: 'anchor.silence' }, ctx), { reason: 'unsupported' });
  for (let s = 1; s <= 70; s++) ctx.judge.tick(ctx.now + s * 1000, null);
  assert.deepEqual(plan({ command: 'anchor.silence', incidents: [{ id: 'I1', sounding: 1 }] }, ctx), { type: 'silence', targets: [{ id: 'I1', sounding: 1 }] });
  assert.deepEqual(plan({ command: 'anchor.silence', incidents: [{ id: 'I1', sounding: 2 }] }, ctx), { reason: 'alarm_changed' });
  assert.deepEqual(plan({ command: 'anchor.silence', incidents: [{ id: 'I1' }] }, ctx), { reason: 'alarm_changed' });
  assert.deepEqual(plan({ command: 'anchor.silence', all: true }, ctx), { type: 'silence', targets: 'all' });
  assert.deepEqual(plan({ command: 'anchor.silence', all: true }, { ...ctx, external: true }), { reason: 'unsupported' });
});

test('settings: checked whole, antenna offsets bound to the receiver followed', () => {
  const ctx = context();
  ctx.fixes.onDelta(n2kFix(A, EQUATOR));
  const set = plan({ command: 'boat.settings', settings: { antenna: { fromBow: 9, fromCenter: -0.5 }, usualRadius: 35 } }, ctx);
  assert.deepEqual(set.settings.antenna, { source: A, fromBow: 9, fromCenter: -0.5 });
  assert.deepEqual(set.changed, ['antenna', 'usualRadius']);
  assert.deepEqual(plan({ command: 'boat.settings', settings: { usualRadius: 35, bowHeight: 11 } }, ctx), { reason: 'out_of_range' });
  assert.deepEqual(plan({ command: 'boat.settings', settings: { usualRadius: 35, nope: 1 } }, ctx), { reason: 'invalid_setting' });
});

test('anything else is unsupported', () => {
  for (const command of [{ command: 'alarm.test' }, { command: 'anchor.drop' }, {}, null, 'anchor.set']) {
    assert.deepEqual(plan(command, context()), { reason: 'unsupported' });
  }
});

test('in recovery, a drop is taken only when tapped after this run began', () => {
  const ctx = context({ recovery: { cutoff: true, runStart: 100000 } });
  ctx.deadline = 100000 + 60000;
  assert.deepEqual(plan(drop(), ctx), { reason: 'expired' }, 'tapped as the run began');
  ctx.deadline = 100001 + 60000;
  assert.equal(plan(drop(), ctx).type, 'drop');
  ctx.deadline = undefined;
  assert.deepEqual(plan(drop(), ctx), { reason: 'expired' }, 'no tap time to go by');
});

test('kept results: an hour at least, at most 1024, and busy rather than forgetting one within its hour', () => {
  const clock = manualClock(0);
  const results = new Results({ now: clock.now });
  for (let i = 0; i < RESULTS_KEPT; i++) results.add(`c${i}`, { id: `c${i}`, status: 'applied' });
  assert.equal(results.hasRoom(), false);
  clock.advance(RESULT_HOLD_MS - 1);
  assert.equal(results.hasRoom(), false);
  clock.advance(1);
  assert.equal(results.hasRoom(), true);
  results.add('new', { id: 'new', status: 'failed', reason: 'expired' });
  assert.equal(results.get('c0'), undefined, 'the oldest gave way');
  assert.equal(results.get('c1').status, 'applied');
  assert.equal(results.size, RESULTS_KEPT);
  assert.deepEqual(results.list().map(([id]) => id), ['new'], 'only those within their hour are saved');

  const loaded = new Results({ now: clock.now });
  loaded.load([['old', { id: 'old', status: 'applied' }]]);
  clock.advance(RESULT_HOLD_MS - 1);
  assert.deepEqual(loaded.list().map(([id]) => id), ['old'], 'another hour from loading');
  clock.advance(1);
  assert.deepEqual(loaded.list(), []);
});

test('kept results: whether each was saved when it was made, kept through a list and a load', () => {
  const clock = manualClock(0);
  const results = new Results({ now: clock.now });
  const result = (id) => ({ id, status: 'applied' });
  results.add('lost', result('lost'));
  results.noteSaved('lost', false);
  results.add('saved', result('saved'));
  results.noteSaved('saved', true);
  results.add('saving', result('saving'));
  const list = results.list();
  assert.deepEqual(list, [['lost', result('lost'), false], ['saved', result('saved')], ['saving', result('saving')]]);
  const loaded = new Results({ now: clock.now });
  loaded.load(list);
  assert.deepEqual(['lost', 'saved', 'saving'].map((id) => loaded.get(id).saved), [false, true, true]);
  assert.deepEqual(loaded.list(), list);
});

test('who: only the known fields, bounded', () => {
  assert.deepEqual(actorOf({ via: 'app', member: 'M', phone: 'x'.repeat(100), extra: 1, name: 7 }), { via: 'app', member: 'M', phone: 'x'.repeat(64) });
  assert.deepEqual(actorOf(null), {});
});

test('the bow point is what the state offers', () => {
  const ctx = context({ settings: { ...defaults(), antenna: { source: A, fromBow: 3, fromCenter: 0 } } });
  assert.deepEqual(bowPoint(ctx), { reason: 'no_fix' });
  ctx.fixes.onDelta(n2kFix(A, EQUATOR));
  ctx.put('navigation.headingTrue', 0);
  assert.equal(bowPoint(ctx).offsets.applied, 'settings');
});
