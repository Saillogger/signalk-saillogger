'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { VesselModel, freshnessFor } = require('../lib/vessel/model');
const { buildSample } = require('../lib/vessel/sample');
const { AnchorWatch } = require('../lib/vessel/anchor');
const { controlledClock, BASE } = require('./helpers/fakes');

function setup(options = {}) {
  const { clock, time } = controlledClock();
  const model = new VesselModel({ clock, ...options });
  const put = (path, value, { source = 'test.3', timestamp, replay = false } = {}) => {
    model.handleDelta({
      updates: [{ $source: source, timestamp: timestamp || new Date(time.system).toISOString(), values: [{ path, value }] }],
    }, { replay });
  };
  return { clock, time, model, put };
}

const HERE = { latitude: 48.253, longitude: -123.104 };

/** Sends positions as `sources` says, { source: [ms, ...] }; returns the source followed after each, as [ms, source]. */
function play({ model, put, time }, sources) {
  const sent = Object.entries(sources).flatMap(([source, times]) => times.map((at) => [at, source])).sort((a, b) => a[0] - b[0]);
  let now = 0;
  return sent.map(([at, source]) => {
    time.advance(at - now);
    now = at;
    put('navigation.position', HERE, { source });
    return [at, model.reading('navigation.position').source];
  });
}

/** When a source sends that reports every `ms`, from `from` to 20 minutes, each report in `sentences` 170 ms apart. */
function every(ms, { from = 0, sentences = 1 } = {}) {
  const times = [];
  for (let at = from; at < 20 * 60 * 1000; at += ms) {
    for (let n = 0; n < sentences; n++) times.push(at + n * 170);
  }
  return times;
}

test('a reading is fresh for 90 s (60 s for depth and electrical), then gone', () => {
  const { model, put, time } = setup();
  put('environment.water.temperature', 291.15);
  put('environment.depth.belowTransducer', 12.5);
  time.advance(61 * 1000);
  assert.equal(model.number('environment.depth.belowTransducer'), null);
  assert.equal(model.number('environment.water.temperature'), 291.15);
  time.advance(30 * 1000);
  assert.equal(model.number('environment.water.temperature'), null);
});

test('a slow sender stays fresh for three of its intervals, up to ten minutes', () => {
  for (const copies of [1, 2]) { // twice where two of the paths subscribed to match its own
    const { model, put, time } = setup();
    for (let i = 0; i < 4; i++) {
      for (let n = 0; n < copies; n++) {
        put('tanks.freshWater.0.currentLevel', 0.6);
        time.advance(1);
      }
      time.advance(120 * 1000);
    }
    assert.equal(model.number('tanks.freshWater.0.currentLevel'), 0.6, '2 min after the last of a 2 min pace');
    time.advance(4 * 60 * 1000 + 1000);
    assert.equal(model.number('tanks.freshWater.0.currentLevel'), null, 'past three intervals');
  }
  assert.equal(freshnessFor('x', 30 * 60 * 1000), 10 * 60 * 1000);
});

test('two sources of one reading do not take turns', () => {
  const { model, put, time } = setup();
  put('environment.depth.belowTransducer', 10, { source: 'a' });
  put('environment.depth.belowTransducer', 20, { source: 'b' });
  assert.equal(model.number('environment.depth.belowTransducer'), 10);
  time.advance(1000);
  put('environment.depth.belowTransducer', 11, { source: 'a' });
  put('environment.depth.belowTransducer', 21, { source: 'b' });
  assert.equal(model.number('environment.depth.belowTransducer'), 11);
  // a goes quiet: b takes over once a has been silent a while
  for (let i = 0; i < 6; i++) {
    time.advance(1000);
    put('environment.depth.belowTransducer', 22, { source: 'b' });
  }
  assert.equal(model.number('environment.depth.belowTransducer'), 22);
});

test('a source that sends seldom gives way to one that sends often, and does not take it back', () => {
  const on = 13 * 60 * 1000;
  // The GPS on NMEA 2000, on NMEA 0183, and a plotter that passes on a fix every 10 s.
  for (const [ms, sentences] of [[100, 1], [1000, 1], [1000, 3], [10000, 3]]) {
    const followed = play(setup(), {
      ais: every(180 * 1000), // a transponder's own position
      gps: every(ms, { from: on, sentences }),
    });
    const wrong = followed.filter(([at, source]) => (at < on ? source !== 'ais' : at > on + 10 * 1000 && source !== 'gps'));
    assert.deepEqual(wrong, [], `every ${ms} ms, in ${sentences}`);
  }
});

test('two sources that send seldom take no turns, however many sentences each sends at a time', () => {
  const from = 27 * 1000;
  const cases = {
    'one in two sentences': [every(10 * 1000), every(30 * 1000, { from, sentences: 2 })],
    'both in two sentences': [every(10 * 1000, { sentences: 2 }), every(13 * 1000, { from, sentences: 2 })],
    'one twice now and then': [every(10 * 1000), [...every(11 * 1000, { from }), ...every(110 * 1000, { from: from + 300 })]],
  };
  for (const [what, [first, other]] of Object.entries(cases)) {
    assert.deepEqual(play(setup(), { first, other }).filter(([, source]) => source !== 'first'), [], what);
  }
});

test('a source that reports a reading as unavailable gives way to one that has it', () => {
  const { model, put, time } = setup();
  const level = 'tanks.fuel.0.currentLevel';
  put(level, NaN, { source: 'a' });
  put(level, 0.7, { source: 'b' });
  assert.equal(model.number(level), 0.7);
  // b reports every 30 s; a says every second that it has none
  for (let i = 0; i < 20; i++) {
    time.advance(1000);
    put(level, null, { source: 'a' });
  }
  assert.equal(model.number(level), 0.7, 'a does not take it back while b has it');
  // b loses it while a has it again
  put(level, NaN, { source: 'b' });
  put(level, 0.68, { source: 'a' });
  assert.equal(model.number(level), 0.68);
  // the window's highest values come from the source that has the reading
  put('navigation.speedOverGround', null, { source: 'c' });
  put('navigation.speedOverGround', 2.5, { source: 'd' });
  assert.equal(model.takeWindow().maxSog, 2.5);
});

test('when the source followed loses a reading, another that has it is used at once', () => {
  const { model, put, time } = setup();
  const level = 'tanks.fuel.0.currentLevel';
  put(level, 0.8, { source: 'a' });
  put(level, 0.7, { source: 'b' });
  time.advance(1000);
  put(level, NaN, { source: 'a' });
  assert.equal(model.number(level), 0.7);
  // the same when Signal K replays them from its cache, in either order
  for (const order of [['b', 'a'], ['a', 'b']]) {
    const s = setup();
    const replayed = {
      a: () => s.put(level, NaN, { source: 'a', replay: true, timestamp: new Date(s.time.system - 1000).toISOString() }),
      b: () => s.put(level, 0.7, { source: 'b', replay: true, timestamp: new Date(s.time.system - 10 * 1000).toISOString() }),
    };
    order.forEach((source) => replayed[source]());
    s.put(level, NaN, { source: 'a' });
    assert.equal(s.model.number(level), 0.7, `replayed ${order.join(' then ')}`);
  }
});

test('an anchor raised by the source followed stays raised while another still has its position', () => {
  const { model, put, time } = setup();
  put('navigation.anchor.position', HERE, { source: 'a' });
  put('navigation.anchor.position', HERE, { source: 'b' });
  time.advance(1000);
  put('navigation.anchor.position', null, { source: 'a' });
  put('navigation.anchor.position', HERE, { source: 'b' });
  assert.equal(model.reading('navigation.anchor.position').value, null);
  // and when Signal K replays the older position after the raise
  const s = setup();
  const ago = (ms) => new Date(s.time.system - ms).toISOString();
  s.put('navigation.anchor.position', null, { source: 'a', replay: true, timestamp: ago(10 * 1000) });
  s.put('navigation.anchor.position', HERE, { source: 'b', replay: true, timestamp: ago(40 * 1000) });
  assert.equal(s.model.reading('navigation.anchor.position').value, null);
});

test('a source back for a moment after hours away does not hold a reading another has', () => {
  const { model, put, time } = setup();
  const sog = 'navigation.speedOverGround';
  put(sog, 2, { source: 'a', replay: true, timestamp: new Date(time.system - 2 * 3600 * 1000).toISOString() });
  put(sog, NaN, { source: 'b' });
  put(sog, 2, { source: 'a' });
  model.takeWindow();
  for (let i = 0; i < 10; i++) {
    time.advance(1000);
    put(sog, 6, { source: 'b' });
  }
  assert.equal(model.takeWindow().maxSog, 6);
});

test('the GPS source option keeps every other position out', () => {
  const { model, put } = setup({ gpsSource: 'test.3' });
  put('navigation.position', { latitude: 1, longitude: 1 }, { source: 'test.9' });
  assert.equal(model.position(), null);
  put('navigation.position', HERE, { source: 'test.3' });
  assert.deepEqual(model.position(), { lat: 48.253, lon: -123.104 });
});

test('the GPS source option takes a GPS by any of its names in Signal K', () => {
  const names = ['can0.3', 'can0.receiver-a', 'bow.ccrp'];
  const receiver = (source) => (names.includes(source) ? 'can0.receiver-a' : source);
  for (const gpsSource of names) {
    for (const source of names) {
      const { model, put } = setup({ gpsSource, receiver });
      put('navigation.position', { latitude: 1, longitude: 1 }, { source: 'can0.receiver-b' });
      assert.equal(model.position(), null);
      put('navigation.position', HERE, { source });
      assert.deepEqual(model.position(), { lat: 48.253, lon: -123.104 }, `${gpsSource}, sent as ${source}`);
    }
  }
});

test('a GNSS time counts from the GPS the position comes from, whichever of its names it comes under', () => {
  const receiver = (source) => (source === 'bow.ccrp' ? 'can0.receiver-a' : source);
  const { clock, put } = setup({ receiver });
  const hour = 3600 * 1000;
  put('navigation.position', HERE, { source: 'bow.ccrp' });
  put('navigation.datetime', new Date(BASE + 2 * hour).toISOString(), { source: 'can0.receiver-b' });
  assert.equal(clock.correction(), 0, 'another GPS');
  put('navigation.datetime', new Date(BASE + hour).toISOString(), { source: 'can0.receiver-a' });
  assert.equal(clock.correction(), hour);
});

test('a position of 0,0 or out of range is no position', () => {
  const { model, put } = setup();
  put('navigation.position', { latitude: 0, longitude: 0 });
  put('navigation.position', { latitude: 91, longitude: 0 });
  put('navigation.position', { latitude: null, longitude: 1 });
  assert.equal(model.position(), null);
  assert.equal(model.takeWindow().position, null);
});

test('a window keeps the highest speed and wind, the angle at the gust, and nothing invented', () => {
  const { model, put, time } = setup();
  const empty = model.takeWindow();
  assert.equal(empty.position, null);
  assert.equal(empty.maxSog, null);
  assert.equal(empty.maxAws, null);
  assert.deepEqual(empty.engineHours, {});

  put('navigation.position', HERE);
  for (const [sog, aws, awa] of [[2, 5, 0.5], [3.5, 9, 0.8], [3, 7, 1.1]]) {
    time.advance(1000);
    const ts = new Date(time.system).toISOString();
    put('navigation.speedOverGround', sog, { timestamp: ts });
    put('environment.wind.speedApparent', aws, { timestamp: ts });
    put('environment.wind.angleApparent', awa, { timestamp: ts });
  }
  const w = model.takeWindow();
  assert.deepEqual(w.position, { lat: 48.253, lon: -123.104 });
  assert.equal(w.maxSog, 3.5);
  assert.equal(w.maxAws, 9);
  assert.equal(w.awaAtMaxAws, 0.8);
  assert.equal(model.takeWindow().maxSog, null, 'a new window starts empty');
});

test('engine hours count only when the meter reported and, if it reports revolutions, the engine turned', () => {
  const { model, put } = setup();
  put('propulsion.port.runTime', 3600 * 1234.5);
  assert.deepEqual(model.takeWindow().engineHours, { port: 1234.5 }, 'no revolutions known: the meter counts');

  put('propulsion.port.revolutions', 0);
  put('propulsion.port.runTime', 3600 * 1234.5);
  assert.deepEqual(model.takeWindow().engineHours, {}, 'a panel left on, the engine stopped');

  put('propulsion.port.revolutions', 13);
  put('propulsion.port.runTime', 3600 * 1234.6);
  put('propulsion.starboard.runTime', 3600 * 99);
  assert.deepEqual(model.takeWindow().engineHours, { port: 1234.6, starboard: 99 });

  assert.deepEqual(model.takeWindow().engineHours, {}, 'no meter reading this window: no hours');
});

test('values Signal K replays from its cache keep their age', () => {
  const { model, put, time } = setup();
  const old = new Date(time.system - 10 * 60 * 1000).toISOString();
  put('environment.water.temperature', 290, { timestamp: old, replay: true });
  assert.equal(model.number('environment.water.temperature'), null);
  put('navigation.speedOverGround', 7, { timestamp: old, replay: true });
  assert.equal(model.takeWindow().maxSog, null, 'an old value is not this window\'s');
  put('environment.water.temperature', 291, { timestamp: old });
  assert.equal(model.number('environment.water.temperature'), 291, 'a live delta is fresh whatever its timestamp');
});

test('a GNSS time corrects a system clock that is far off, while it is current', () => {
  const { clock, time, put } = setup();
  assert.equal(clock.wallNow(), BASE);
  put('navigation.position', HERE); // the receiver the time comes from
  put('navigation.datetime', new Date(BASE + 3 * 24 * 3600 * 1000).toISOString());
  assert.equal(clock.wallNow(), BASE + 3 * 24 * 3600 * 1000);
  time.advance(3 * 60 * 1000);
  assert.equal(clock.correction(), 0, 'no GNSS time for two minutes: the system clock again');
  put('navigation.datetime', new Date(time.system + 30 * 1000).toISOString());
  assert.equal(clock.correction(), 0, 'within a minute: the system clock stands');
  put('navigation.datetime', '2007-01-01T00:00:00Z');
  assert.equal(clock.correction(), 0, 'a week-rollover GPS is no clock');
});

test('Saillogger\'s time goes before a GNSS time: a receiver that gives the local time moves no sample', () => {
  const { clock, time, put } = setup();
  const watch = clock.withOwnGnss(); // the anchor watch's clock
  const hours = (n) => n * 3600 * 1000;
  const local = () => {
    const value = new Date(time.system + hours(2)).toISOString();
    put('navigation.datetime', value);
    watch.noteGnss(value);
  };
  put('navigation.position', HERE);
  local();
  assert.equal(clock.correction(), hours(2), 'Saillogger not heard yet: the GNSS time');
  clock.noteServer(time.system - 1500);
  assert.deepEqual([clock.correction(), watch.correction()], [0, 0], 'the system clock is right');
  time.advance(hours(5));
  local();
  assert.deepEqual([clock.correction(), watch.correction()], [0, 0], 'offline since');
  time.system += hours(-3);
  local();
  assert.deepEqual([clock.correction(), watch.correction()], [hours(2), hours(2)], 'the system clock set since: the GNSS time');
  clock.noteServer(time.system + hours(3));
  assert.deepEqual([clock.correction(), watch.correction()], [hours(3), hours(3)], 'Saillogger heard again');
  clock.noteServer(0);
  assert.equal(clock.correction(), hours(3), 'not a time');
});

test('a GNSS time counts only until the system clock is set', () => {
  const { clock, time, put } = setup();
  const watch = clock.withOwnGnss(); // the anchor watch's clock
  const day = 24 * 3600 * 1000;
  const now = new Date(BASE + day).toISOString();
  put('navigation.position', HERE);
  put('navigation.datetime', now);
  watch.noteGnss(now);
  time.system += 30 * 1000;
  assert.deepEqual([clock.correction(), watch.correction()], [day, day], 'moved within a minute: not set');
  time.system += day; // as by NTP, before the receiver gives its next time
  assert.deepEqual([clock.correction(), watch.correction()], [0, 0]);
  put('navigation.datetime', new Date(time.system + day).toISOString());
  assert.deepEqual([clock.correction(), watch.correction()], [day, day], 'its next one counts');
});

test('a system clock off with no GNSS time is corrected by Saillogger\'s', () => {
  const { clock, time } = setup();
  time.system = 1000; // not set, as on a Raspberry Pi without a battery
  assert.equal(clock.wallNow(), null);
  clock.noteServer(BASE);
  time.advance(5000);
  assert.equal(clock.wallNow(), BASE + 5000);
});

test('a replayed GNSS time is not taken for the time now', () => {
  const { clock, time, put } = setup();
  put('navigation.datetime', new Date(time.system - 3600 * 1000).toISOString(), {
    timestamp: new Date(time.system - 3600 * 1000).toISOString(), replay: true,
  });
  assert.equal(clock.correction(), 0);
});

test('a configured on/off reading is sent as 1 or 0, a text not at all', () => {
  const { model, put } = setup();
  const [pump, lamp, mode] = ['electrical.switches.bilgePump.state', 'electrical.switches.anchorLight.state', 'electrical.chargers.shore.chargingMode'];
  put('navigation.position', HERE);
  put(pump, true);
  put(lamp, false);
  put(mode, 'bulk');
  const { values } = buildSample({ t: BASE, window: model.takeWindow(), model, keys: [pump, lamp, mode] });
  assert.deepEqual(values, { [pump]: 1, [lamp]: 0 });
});

test('the sample: SI units, the window\'s aggregates, the configured values, nothing absent invented', () => {
  const { model, put, time, clock } = setup();
  put('navigation.position', HERE);
  put('navigation.speedOverGround', 3.2);
  put('navigation.courseOverGroundTrue', 2.113);
  put('navigation.headingMagnetic', 2.07);
  put('environment.depth.belowTransducer', 12.5);
  put('tanks.freshWater.0.currentLevel', 0);
  time.advance(1000);
  const window = model.takeWindow();
  const sample = buildSample({
    t: clock.wallNow(),
    window,
    model,
    keys: ['environment.depth.belowTransducer', 'tanks.freshWater.0.currentLevel', 'environment.outside.pressure'],
  });
  assert.deepEqual(sample, {
    t: BASE + 1000,
    position: { lat: 48.253, lon: -123.104 },
    sog: 3.2,
    cog: 2.113,
    headingMagnetic: 2.07,
    values: { 'environment.depth.belowTransducer': 12.5, 'tanks.freshWater.0.currentLevel': 0 },
  });
  assert.equal(buildSample({ t: BASE, window: model.takeWindow(), model, keys: [] }), null, 'no position: no sample');
});

test('the anchor block: position, radius, range and the furthest during this watch', () => {
  const { model, put, time } = setup();
  const watch = new AnchorWatch();
  assert.equal(watch.block(model, model.takeWindow()), null);
  put('navigation.anchor.position', { latitude: 48.2529, longitude: -123.1041 });
  put('navigation.anchor.maxRadius', 35);
  put('navigation.anchor.currentRadius', 30.2);
  time.advance(500);
  put('navigation.anchor.currentRadius', 21.4);
  assert.deepEqual(watch.block(model, model.takeWindow()), {
    position: { lat: 48.2529, lon: -123.1041 }, radius: 35, range: 21.4, maxRange: 30.2,
  });
  put('navigation.anchor.position', { latitude: 48.3, longitude: -123.2 });
  put('navigation.anchor.currentRadius', 5);
  assert.equal(watch.block(model, model.takeWindow()).maxRange, 5, 'a new watch starts over');
  put('navigation.anchor.position', null);
  assert.equal(watch.block(model, model.takeWindow()), null, 'raised');
});

test('the anchor block keeps its fields during an anchor alarm', () => {
  const { model, put, clock } = setup();
  put('navigation.position', HERE);
  put('navigation.anchor.position', { latitude: 48.2529, longitude: -123.1041 });
  put('navigation.anchor.maxRadius', 35);
  put('navigation.anchor.currentRadius', 40);
  put('notifications.navigation.anchor', { state: 'emergency', method: ['visual', 'sound'], message: 'Anchor alarm' });
  const window = model.takeWindow();
  const sample = buildSample({ t: clock.wallNow(), window, model, keys: [], anchor: new AnchorWatch().block(model, window) });
  assert.deepEqual(Object.keys(sample.anchor).sort(), ['maxRange', 'position', 'radius', 'range']);
});

test('the gust\'s angle is paired even when it arrives a moment after the speed, in another message', () => {
  const { model, put, time } = setup();
  put('navigation.position', HERE);
  put('environment.wind.angleApparent', 0.2, { timestamp: new Date(time.system - 5000).toISOString() });
  time.advance(10 * 1000); // that angle is too old for this gust
  put('environment.wind.speedApparent', 9, { timestamp: new Date(time.system).toISOString() });
  time.advance(30);
  put('environment.wind.angleApparent', 0.8, { timestamp: new Date(time.system).toISOString() });
  time.advance(30);
  put('environment.wind.angleApparent', 0.9, { timestamp: new Date(time.system).toISOString() });
  const w = model.takeWindow();
  assert.equal(w.maxAws, 9);
  assert.equal(w.awaAtMaxAws, 0.8, 'the first angle after it');
});

test('only the position\'s receiver sets the time: a plotter\'s clock elsewhere on the bus does not', () => {
  const { clock, time, put } = setup();
  put('navigation.position', HERE, { source: 'test.3' });
  put('navigation.datetime', new Date(time.system + 7 * 60 * 1000).toISOString(), { source: 'test.12' });
  assert.equal(clock.correction(), 0, 'not the GNSS receiver');
  put('navigation.datetime', new Date(time.system + 2 * 3600 * 1000).toISOString(), { source: 'test.3' });
  assert.equal(clock.correction(), 2 * 3600 * 1000);
  put('navigation.datetime', new Date(time.system + 7 * 60 * 1000).toISOString(), { source: 'test.12' });
  assert.equal(clock.correction(), 2 * 3600 * 1000, 'the plotter does not take over');
});
