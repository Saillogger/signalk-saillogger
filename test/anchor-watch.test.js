'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Watch, TEST_CONFIRM_MS, TEST_PLAY_MS } = require('../lib/anchor/watch');
const { SILENCE_MS } = require('../lib/anchor/judge');
const { GNSS_CURRENT_MS } = require('../lib/clock');
const { FakeApp, controlledClock, BASE } = require('./helpers/fakes');
const { tmpdir } = require('./helpers/tmp');
const { SELF, EQUATOR, at, n2kFix, positionOnly, recordingStereo, n2kNetwork } = require('./helpers/anchor');

const A = 'can0.receiver-a';
const B = 'can0.receiver-b';
const DROP = { type: 'drop', radius: 30, position: { ...EQUATOR } };
const WHO = { member: 'M', name: 'P' };
const STEREO = { on: true, volume: 9 };
const NMEA2000 = { on: true };
const APPLIED = { status: 'applied' };
const refused = (reason) => ({ status: 'refused', reason });

/**
 * A watch on a controlled clock, with its files in `dir` (a new temporary
 * directory unless given), ticked by the test: `second(position)` moves a
 * second on, gives a fix there (or none), then ticks.
 */
function newWatch(t, options = {}) {
  const dir = options.dir || tmpdir(t);
  const { clock, time } = controlledClock(options.wall0 || BASE);
  const debug = [];
  let n = 0;
  const prefix = options.prefix || 'id';
  const w = new Watch({
    app: { selfContext: SELF, ...options.app },
    clock,
    gpsSource: options.gpsSource,
    dir: path.join(dir, 'anchor-watch'),
    autoTick: false,
    newId: () => `${prefix}${++n}`,
    stereo: options.stereo || null,
    ownMmsi: options.ownMmsi,
    log: (line) => debug.push(line),
  });
  const alarms = [];
  w.on('alarm', (a) => alarms.push(a));
  w.start();
  t.after(() => w.stop());
  const second = (position = null) => {
    time.advance(1000);
    if (position) w.onDelta(n2kFix(A, position));
    w.tick();
  };
  const seconds = (count, position) => {
    for (let i = 0; i < count; i++) second(position);
  };
  /** Seconds at `position` until the state is `state`: how many it took. */
  const until = (state, position, most = 120) => {
    for (let i = 1; i <= most; i++) {
      second(position);
      if (w.judge.state() === state) return i;
    }
    assert.fail(`not ${state} after ${most} s`);
  };
  return { w, dir, time, clock, debug, alarms, second, seconds, until };
}

const stateFile = (dir) => path.join(dir, 'anchor-watch', 'state.json');
const readState = (dir) => JSON.parse(fs.readFileSync(stateFile(dir), 'utf8'));

const DEG = Math.PI / 180;
const MINUTE = 60 * 1000;
const HEADING = 'navigation.headingTrue';
const MAGNETIC = 'navigation.headingMagnetic';
const SOG = 'navigation.speedOverGround';
const AWS = 'environment.wind.speedApparent';
const AWA = 'environment.wind.angleApparent';
const TWS = 'environment.wind.speedTrue';
const TWD = 'environment.wind.directionTrue';
const KEEL = 'environment.depth.belowKeel';
const TRANSDUCER = 'environment.depth.belowTransducer';
// NOAA's WMM2025 test values: a declination of 17.49° west here, at sea level, at 2027.5.
const WEST = Object.freeze({ lat: -13, lon: -59 });
const MID_2027 = Date.UTC(2027, 6, 2, 12);

/** Readings of Signal K's, `values`, { path: value }, as one delta. */
function readingsDelta(values) {
  const list = Object.entries(values).map(([p, value]) => ({ path: p, value }));
  return { context: 'vessels.self', updates: [{ $source: 'test.wind', timestamp: new Date(BASE).toISOString(), values: list }] };
}

/** Once what is due in this go is done. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A watch as newWatch's, subscribed to `signalk`, a Signal K that hands it
 * each value of an update as a delta of its own, as Signal K does, and
 * `replay`, deltas, as it subscribes: `await send(values)` sends it
 * readings, { path: value }, as one update, now, and lets it hear them.
 */
function subscribed(t, { replay = [], ...options } = {}) {
  const signalk = new FakeApp({ perPath: true });
  signalk.replay = replay;
  const h = newWatch(t, { ...options, app: { subscriptionmanager: signalk.subscriptionmanager } });
  h.signalk = signalk;
  h.send = async (values) => {
    signalk.pushDelta(readingsDelta(values));
    await settled();
  };
  return h;
}

test('a drag back while its alarm still sounds: told as that alarm sounding again, a new summary, and a silence of it as it was refused', (t) => {
  const { w, until, alarms } = newWatch(t);
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, WHO), APPLIED);
  until('holding', at(EQUATOR, 10));
  until('dragging', at(EQUATOR, 50));
  until('holding', at(EQUATOR, 10));
  const cleared = w.summary().key;
  until('dragging', at(EQUATOR, 50));
  assert.notEqual(w.summary().key, cleared, 'posted at once');
  assert.deepEqual(alarms.map((a) => [a.action, a.incident.id, a.incident.sounding]), [['raised', 'id2', 1], ['cleared', 'id2', 1], ['resounded', 'id2', 2]]);
  assert.deepEqual(w.state().anchor.incidents, [{ id: 'id2', kind: 'drag', sounding: 2 }]);
  assert.deepEqual(w.execute({ id: 's1', type: 'silence', incidents: [{ id: 'id2', sounding: 1 }] }, WHO), refused('alarm_changed'));
  assert.deepEqual(w.execute({ id: 's2', type: 'silence', incidents: [{ id: 'id2', sounding: 2 }] }, WHO), APPLIED);
  assert.equal(w.judge.sounding(), false);
});

test('its summary, for telemetry, changes as the watch does, and only then: a drop, an adjust, and each alarm raised, silenced, sounding again, cleared or ended, and a weigh', (t) => {
  const { w, seconds, until } = newWatch(t);
  assert.equal(w.summary(), null, 'none on');
  let last = null;
  /** The summary after `what`: with a key of its own, or the last one's again when `same`. */
  const look = (what, { same = false } = {}) => {
    const summary = w.summary();
    const key = summary && summary.key;
    if (same) assert.equal(key, last, `${what}: the same`);
    else assert.notEqual(key, last, `${what}: changed`);
    last = key;
    return summary;
  };
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, WHO), APPLIED);
  assert.equal(look('dropped').sounding, false);
  until('holding', at(EQUATOR, 20));
  look('holding, acquired', { same: true });
  assert.deepEqual(w.execute({ id: 'c2', type: 'adjust', watchId: 'id1', revision: 1, radius: 40 }, WHO), APPLIED);
  look('adjusted');
  until('dragging', at(EQUATOR, 45));
  assert.equal(look('a drag raised').sounding, true);
  seconds(3, at(EQUATOR, 45));
  look('dragging on', { same: true });
  assert.deepEqual(w.execute({ id: 'c3', type: 'silence', incidents: [{ id: 'id2', sounding: 1 }] }, WHO), APPLIED);
  assert.equal(look('silenced').sounding, false);
  seconds(10, at(EQUATOR, 45));
  look('its silence counting down', { same: true });
  for (let i = 0; i < 300 && w.state().anchor.incidents[0].sounding === 1; i++) seconds(1, at(EQUATOR, 45));
  assert.equal(look('sounding again').sounding, true);
  until('holding', at(EQUATOR, 20));
  assert.equal(look('cleared').sounding, true, 'a drag cleared sounds on until silenced');
  assert.deepEqual(w.state().anchor.incidents, [{ id: 'id2', kind: 'drag', sounding: 2 }]);
  assert.deepEqual(w.execute({ id: 'c4', type: 'silence', incidents: [{ id: 'id2', sounding: 2 }] }, WHO), APPLIED);
  assert.equal(look('ended, silenced once cleared').sounding, false);
  assert.equal(w.state().anchor.incidents, undefined);
  assert.deepEqual(w.execute({ id: 'c5', type: 'settings', stereo: { volume: 20 } }, WHO), APPLIED);
  look('new settings', { same: true });
  assert.deepEqual(w.execute({ id: 'c6', type: 'weigh', watchId: 'id1' }, WHO), APPLIED);
  assert.equal(look('weighed'), null);
  assert.deepEqual(w.execute({ id: 'c7', ...DROP }, WHO), APPLIED);
  look('dropped again');
  assert.deepEqual(w.execute({ id: 'c8', type: 'weigh', watchId: 'id3' }, WHO), APPLIED);
  assert.deepEqual(w.execute({ id: 'c9', ...DROP }, WHO), APPLIED);
  look('weighed and dropped again between two looks');
});

test('the time since the watch last judged: from its start until its first judgement; judging that fails does not count', (t) => {
  const dir = tmpdir(t);
  const { clock } = controlledClock(BASE);
  const unstarted = new Watch({ app: { selfContext: SELF }, clock, dir: path.join(dir, 'anchor-watch'), autoTick: false });
  assert.equal(unstarted.checkedAgo(), Infinity, 'not started');
  const { w, second } = newWatch(t);
  const judge = w.judge.tick;
  w.judge.tick = () => {
    throw new Error('stuck');
  };
  assert.equal(w.checkedAgo(), 0, 'just started');
  for (let i = 0; i < 50; i++) second(at(EQUATOR, 5));
  assert.equal(w.checkedAgo(), 50 * 1000, 'never judged: since the start');
  w.judge.tick = judge;
  second(at(EQUATOR, 5));
  assert.equal(w.checkedAgo(), 0, 'judged');
  w.judge.tick = () => {
    throw new Error('stuck');
  };
  for (let i = 0; i < 20; i++) second(at(EQUATOR, 5));
  assert.equal(w.checkedAgo(), 20 * 1000, 'since the last judgement');
});

test('a drop, a drag raised and silenced, then a weigh: the answers, the state and what is saved', (t) => {
  const { w, dir, until, seconds, alarms } = newWatch(t);
  assert.equal(w.state().anchor, null);
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, WHO), APPLIED);
  assert.deepEqual(readState(dir).watch, { watchId: 'id1', revision: 1, anchor: EQUATOR, radius: 30, furthest: null, furthestAt: null });
  assert.deepEqual(w.state().anchor, { position: EQUATOR, radius: 30, state: 'acquiring', silenced: false, watchId: 'id1', revision: 1 });
  assert.equal(until('holding', at(EQUATOR, 20)), 3);
  assert.equal(until('dragging', at(EQUATOR, 45)), 12);
  assert.deepEqual(alarms, [{ type: 'alarm', action: 'raised', incident: { id: 'id2', kind: 'drag', sounding: 1 }, range: 45, radius: 30 }]);

  const silence = { id: 'c2', type: 'silence', incidents: [{ id: 'id2', sounding: 1 }] };
  assert.deepEqual(w.execute(silence, WHO), APPLIED);
  assert.deepEqual(w.state().anchor.incidents, [{ id: 'id2', kind: 'drag', sounding: 1, silence: { left: 300, member: 'M', name: 'P' } }]);
  assert.deepEqual(w.execute(silence, WHO), APPLIED, 'sent again: the same answer');
  seconds(5, at(EQUATOR, 45));
  assert.equal(w.state().anchor.silenceLeft, 295);

  assert.deepEqual(w.execute({ id: 'c3', type: 'weigh', watchId: 'id1' }, { member: 'N', name: 'Q' }), APPLIED);
  assert.equal(w.state().anchor, null);
  assert.deepEqual(alarms.slice(1), [
    {
      type: 'alarm', action: 'silenced', incident: { id: 'id2', kind: 'drag', sounding: 1, silence: { left: 300, member: 'M', name: 'P' } },
      range: 45, radius: 30,
    },
    {
      type: 'alarm', action: 'ended', incident: { id: 'id2', kind: 'drag', sounding: 1, silence: { left: 295, member: 'M', name: 'P' } },
      reason: 'weighed', member: 'N', name: 'Q', range: 45, radius: 30,
    },
  ]);
  assert.deepEqual(readState(dir), { v: 1, watch: null, settings: { stereo: STEREO, nmea2000: NMEA2000 } });
  assert.deepEqual(w.execute({ id: 'c4', type: 'weigh', watchId: 'id1' }), APPLIED, 'a weigh with nothing to weigh');
});

test('the state: exactly its members; with no watch, the anchor null and the boat empty', (t) => {
  const { w } = newWatch(t);
  assert.deepEqual(w.state(), {
    type: 'state', anchor: null, channels: { stereo: 'stereo_missing', phones: 0, nmea2000: 'nmea2000_missing' }, boat: {},
    settings: { stereo: STEREO, nmea2000: NMEA2000 },
  });
  assert.deepEqual(w.state({ phones: 2 }).channels, { stereo: 'stereo_missing', phones: 2, nmea2000: 'nmea2000_missing' });
});

test('the anchor block: range only with a median, maxRange the furthest since the anchor last moved, metres to 1 decimal', (t) => {
  const { w, until, seconds, second } = newWatch(t);
  const block = () => w.state().anchor;
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('holding', at(EQUATOR, 20.04));
  assert.deepEqual(block(), {
    position: EQUATOR, radius: 30, state: 'holding', range: 20, maxRange: 20, maxRangeAge: 0, silenced: false, watchId: 'id1', revision: 1,
  });
  seconds(3, at(EQUATOR, 25.06));
  assert.deepEqual([block().range, block().maxRange], [25.1, 25.1]);
  seconds(3, at(EQUATOR, 12));
  assert.deepEqual([block().range, block().maxRange], [12, 25.1]);
  w.execute({ id: 'c2', type: 'adjust', watchId: 'id1', revision: 1, radius: 40 }, WHO);
  assert.deepEqual([block().range, block().maxRange, block().revision], [12, 25.1, 2], 'kept through a new radius');
  w.execute({ id: 'c3', type: 'adjust', watchId: 'id1', revision: 2, position: at(EQUATOR, 2) }, WHO);
  assert.deepEqual([block().range, block().maxRange, block().revision], [10, undefined, 3], 'a move starts the furthest again');
  second(at(EQUATOR, 12));
  assert.equal(block().maxRange, 10);
  seconds(60);
  assert.deepEqual([block().state, block().range, block().maxRange], ['position_lost', undefined, 10], 'no range with the position lost');
  assert.equal(Object.hasOwn(block(), 'range'), false);
});

test('a position as it is told: 7 decimals', (t) => {
  const { w } = newWatch(t);
  w.execute({ id: 'c1', type: 'drop', radius: 30, position: { lat: 12.345678949, lon: -45.678912351 } }, WHO);
  assert.deepEqual(w.state().anchor.position, { lat: 12.3456789, lon: -45.6789124 });
});

test('an adjust that sends back the anchor as it is told moves nothing: dropped here, at the bow, or at a chart point', (t) => {
  const here = { lat: 36.932533346, lon: 24.689683387 };
  const sendBack = (w, id) => {
    const { position, radius, watchId, revision } = w.state().anchor;
    return w.execute({ id, type: 'adjust', watchId, revision, position, radius }, WHO);
  };

  const { w, second, seconds } = newWatch(t);
  second(here);
  w.execute({ id: 'c1', type: 'drop', radius: 30 }, WHO);
  assert.deepEqual(w.state().anchor.position, { lat: 36.9325333, lon: 24.6896834 });
  seconds(12, at(here, 45));
  assert.equal(w.state().anchor.state, 'holding', 'outside, not raised yet');
  assert.deepEqual(sendBack(w, 'c2'), APPLIED);
  second(at(here, 45));
  const after = w.state().anchor;
  assert.deepEqual([after.state, after.revision, after.maxRange], ['dragging', 1, 45], 'raised on time, the revision and the furthest kept');

  const gps = { 'sensors.gps.fromBow.value': 12.3, 'sensors.gps.fromCenter.value': 0.7 };
  const bow = newWatch(t, { app: { getSelfPath: (p) => gps[p] } });
  bow.w.readings.put('navigation.headingTrue', 1.234);
  bow.second(here);
  bow.w.execute({ id: 'c1', type: 'drop', radius: 30 }, WHO);
  assert.notDeepEqual(bow.w.state().anchor.position, { lat: 36.9325333, lon: 24.6896834 }, 'at the bow');
  assert.deepEqual(sendBack(bow.w, 'c2'), APPLIED);
  assert.equal(bow.w.state().anchor.revision, 1);

  const chart = newWatch(t);
  chart.w.execute({ id: 'c1', type: 'drop', radius: 30, position: { lat: 12.345678949, lon: -45.678912351 } }, WHO);
  assert.deepEqual(sendBack(chart.w, 'c2'), APPLIED);
  assert.equal(chart.w.state().anchor.revision, 1);
  chart.w.execute({ id: 'c3', type: 'adjust', watchId: 'id1', revision: 1, position: { lat: 12.3456789, lon: -45.6789123 } }, WHO);
  assert.equal(chart.w.state().anchor.revision, 2, 'a last decimal changed: a move');
});

test('the anchor block\'s silence: silenced only while none sounds, silenceLeft a whole number of seconds, the smallest left', (t) => {
  const { w, until, seconds, time } = newWatch(t);
  const block = () => w.state().anchor;
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('dragging', at(EQUATOR, 45));
  assert.deepEqual([block().silenced, Object.hasOwn(block(), 'silenceLeft')], [false, false]);
  assert.deepEqual(block().incidents, [{ id: 'id2', kind: 'drag', sounding: 1 }]);
  w.execute({ id: 'c2', type: 'silence', incidents: [{ id: 'id2', sounding: 1 }] }, {});
  time.advance(500);
  assert.deepEqual([block().silenced, block().silenceLeft], [true, 300], 'half a second gone: still 300, whole');
  assert.deepEqual(block().incidents, [{ id: 'id2', kind: 'drag', sounding: 1, silence: { left: 300 } }], 'who, when not known, left out');
  seconds(60);
  assert.equal(block().state, 'position_lost');
  assert.deepEqual(block().incidents.map((i) => [i.id, i.kind, Boolean(i.silence)]), [['id2', 'drag', true], ['id3', 'position_lost', false]]);
  assert.deepEqual([block().silenced, Object.hasOwn(block(), 'silenceLeft')], [false, false], 'one sounds');
  seconds(10);
  w.execute({ id: 'c3', type: 'silence', incidents: [{ id: 'id3', sounding: 1 }] }, WHO);
  assert.deepEqual([block().silenced, block().silenceLeft], [true, 230], 'the first silence runs out first');
  assert.ok(Number.isInteger(block().incidents[0].silence.left) && Number.isInteger(block().incidents[1].silence.left));
  assert.deepEqual(block().incidents[1].silence, { left: 300, member: 'M', name: 'P' });
  seconds(230);
  assert.deepEqual(block().incidents.map((i) => [i.id, i.sounding, Boolean(i.silence)]), [['id2', 2, false], ['id3', 1, true]]);
  assert.equal(block().silenced, false);
});

test('the alarms: exactly their members, each action, and who only on an end by a silence or a weigh', (t) => {
  const { w, until, seconds, alarms } = newWatch(t);
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('dragging', at(EQUATOR, 45));
  w.execute({ id: 'c2', type: 'silence', incidents: [{ id: 'id2', sounding: 1 }] }, WHO);
  seconds(300, at(EQUATOR, 45));
  until('holding', at(EQUATOR, 10));
  seconds(25, at(EQUATOR, 10));
  w.execute({ id: 'c3', type: 'silence', incidents: [{ id: 'id2', sounding: 2 }] }, WHO);
  until('position_lost');
  w.execute({ id: 'c4', type: 'silence', incidents: [{ id: 'id3', sounding: 1 }] }, {});
  until('holding', at(EQUATOR, 10));
  const drag = { id: 'id2', kind: 'drag' };
  const lost = { id: 'id3', kind: 'position_lost' };
  assert.deepEqual(alarms, [
    { type: 'alarm', action: 'raised', incident: { ...drag, sounding: 1 }, range: 45, radius: 30 },
    { type: 'alarm', action: 'silenced', incident: { ...drag, sounding: 1, silence: { left: 300, member: 'M', name: 'P' } }, range: 45, radius: 30 },
    { type: 'alarm', action: 'resounded', incident: { ...drag, sounding: 2 }, range: 45, radius: 30 },
    { type: 'alarm', action: 'cleared', incident: { ...drag, sounding: 2 }, range: 10, radius: 30 },
    { type: 'alarm', action: 'ended', incident: { ...drag, sounding: 2 }, reason: 'silenced', member: 'M', name: 'P', range: 10, radius: 30 },
    { type: 'alarm', action: 'raised', incident: { ...lost, sounding: 1 }, radius: 30 },
    { type: 'alarm', action: 'silenced', incident: { ...lost, sounding: 1, silence: { left: 300 } }, radius: 30 },
    { type: 'alarm', action: 'ended', incident: { ...lost, sounding: 1, silence: { left: 297 } }, reason: 'cleared', range: 10, radius: 30 },
  ]);
});

test('two receivers each giving a fix every 6 s, 3 s apart: the first followed throughout, and a drag raised', (t) => {
  const { w, time } = newWatch(t);
  w.execute({ id: 'c1', ...DROP }, WHO);
  const followed = new Set();
  for (let s = 0; s < 160; s++) {
    if (s) time.advance(1000);
    const position = s < 85 ? EQUATOR : at(EQUATOR, 80);
    if (s % 6 === 0) w.onDelta(n2kFix(A, position));
    if (s % 6 === 3) w.onDelta(n2kFix(B, position));
    w.tick();
    followed.add(w.fixes.current);
  }
  assert.deepStrictEqual([...followed], [A]);
  assert.deepStrictEqual(w.judge.incidents(w.clock.monoNow()).map((i) => [i.kind, i.audible]), [['drag', true]]);
});

test('two receivers giving a fix every 20 s and every 30 s, followed in turn: one median a minute, and a drag raised at the second one outside', (t) => {
  const { w, time, alarms } = newWatch(t);
  const raised = [];
  const medians = [];
  /** A second on, at `s`: A's fix every 20 s from 0, B's every 30 s from 22, both `meters` from the anchor. */
  const second = (s, meters) => {
    time.advance(1000);
    if (s % 20 === 0) w.onDelta(n2kFix(A, at(EQUATOR, meters)));
    if (s % 30 === 22) w.onDelta(n2kFix(B, at(EQUATOR, meters)));
    w.tick();
    if (w.judge.tickMedian) medians.push(s);
    while (raised.length < alarms.length) raised.push([s, alarms[raised.length].action, alarms[raised.length].incident.kind]);
  };
  for (let s = 0; s <= 100; s++) second(s, 10);
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, WHO), APPLIED);
  for (let s = 101; s <= 300; s++) second(s, 80);
  assert.deepEqual(medians, [160, 220, 280], 'each 60 s after the last, or the drop: in the very tick that would find the position lost');
  assert.deepEqual(raised, [[220, 'raised', 'drag']]);
});

test('the GPS in use is logged as it changes: the one followed, another that stands in, and back', (t) => {
  const { w, time, debug } = newWatch(t);
  const seconds = (count, a) => {
    for (let s = 0; s < count; s++) {
      time.advance(1000);
      if (a) w.onDelta(n2kFix(A, at(EQUATOR, 10 + Math.sin(s))));
      w.onDelta(positionOnly(B, at(EQUATOR, 12 + Math.sin(s))));
      w.tick();
    }
  };
  seconds(60, true);
  seconds(90, false);
  seconds(10, true);
  const using = 'anchor watch: using the GPS';
  assert.deepEqual(debug.filter((line) => line.startsWith(using)), [`${using} ${A}`, `${using} ${B} instead of ${A}`, `${using} ${A} instead of ${B}`]);
});

test('a GPS that stands still for 10 minutes no longer stands in: the boat is not shown where it has her, nor an anchor dropped there, until it moves', (t) => {
  const { w, time } = newWatch(t, { gpsSource: A });
  const seconds = (count, meters) => {
    for (let s = 0; s < count; s++) {
      time.advance(1000);
      w.onDelta(positionOnly(B, at(EQUATOR, meters)));
      w.tick();
    }
    return [w.fixes.latestUsable(), w.fixes.hereFix()].map((fix) => fix && fix.source);
  };
  seconds(11, 10); // good from 10 s on
  assert.deepEqual(seconds(600, 20), [B, B]);
  assert.deepEqual(seconds(1, 20), [null, null]);
  assert.deepEqual(w.execute({ id: 'c1', type: 'drop', radius: 30 }, WHO), refused('no_fix'));
  assert.deepEqual(seconds(1, 21), [B, B]);
});

test('refusals are kept and answered again, whatever changed since', (t) => {
  const { w } = newWatch(t);
  w.execute({ id: 'c1', ...DROP }, WHO);
  assert.deepEqual(w.execute({ id: 'c2', ...DROP }, WHO), refused('already_armed'));
  w.execute({ id: 'c3', type: 'weigh', watchId: 'id1' });
  assert.deepEqual(w.execute({ id: 'c2', ...DROP }, WHO), refused('already_armed'));
  assert.equal(w.armed, false, 'nothing ran');
});

test('a command sent again: the answer it had, and nothing run twice', (t) => {
  const { w } = newWatch(t);
  w.execute({ id: 'c1', ...DROP }, WHO);
  const adjust = { id: 'c2', type: 'adjust', watchId: 'id1', revision: 1, radius: 50 };
  assert.deepEqual(w.execute(adjust, WHO), APPLIED);
  assert.equal(w.record.revision, 2);
  w.execute({ id: 'c3', type: 'weigh', watchId: 'id1' }, WHO);
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, WHO), APPLIED);
  assert.equal(w.armed, false, 'the drop not run again');
  assert.deepEqual(w.execute(adjust, WHO), APPLIED);
});

test('an adjust: a change raises the revision, none keeps it; the anchor moved, the radius set, or both', (t) => {
  const { w, dir } = newWatch(t);
  w.execute({ id: 'c1', ...DROP }, WHO);
  const point = at(EQUATOR, 4);
  assert.deepEqual(w.execute({ id: 'c2', type: 'adjust', watchId: 'id1', revision: 1, position: point }, WHO), APPLIED);
  assert.deepEqual([w.record.revision, w.record.anchor, w.record.radius], [2, point, 30]);
  assert.deepEqual(w.execute({ id: 'c3', type: 'adjust', watchId: 'id1', revision: 2, radius: 30, position: point }, WHO), APPLIED, 'changes nothing');
  assert.equal(w.record.revision, 2, 'the revision stays');
  assert.deepEqual(w.execute({ id: 'c4', type: 'adjust', watchId: 'id1', revision: 1, radius: 50 }, WHO), refused('watch_changed'));
  assert.deepEqual(w.execute({ id: 'c5', type: 'adjust', watchId: 'id1', revision: 2, radius: 50, position: EQUATOR }, WHO), APPLIED);
  assert.deepEqual(readState(dir).watch, { watchId: 'id1', revision: 3, anchor: EQUATOR, radius: 50, furthest: null, furthestAt: null });
  assert.deepEqual([w.judge.anchor, w.judge.radius], [EQUATOR, 50]);
  w.execute({ id: 'c6', type: 'weigh', watchId: 'id1' }, WHO);
  assert.deepEqual(w.execute({ id: 'c7', type: 'adjust', watchId: 'id1', revision: 3, radius: 60 }, WHO), refused('no_watch'));
});

test('an adjust that puts the boat within the new circle ends a silenced drag at once: its alarm goes, and the watch holds', (t) => {
  const { w, until, alarms } = newWatch(t);
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('dragging', at(EQUATOR, 45));
  w.execute({ id: 'c2', type: 'silence', incidents: [{ id: 'id2', sounding: 1 }] }, WHO);
  assert.deepEqual(w.execute({ id: 'c3', type: 'adjust', watchId: 'id1', revision: 1, radius: 46 }, WHO), APPLIED);
  const last = alarms[alarms.length - 1];
  assert.deepEqual([last.action, last.incident.id, last.reason, last.radius], ['ended', 'id2', 'cleared', 46]);
  assert.equal(w.state().anchor.state, 'holding');
  assert.equal(w.state().anchor.incidents, undefined);
});

test('the furthest: saved with the watch\'s other saves and when it stops, and back with the watch after a restart', (t) => {
  const dir = tmpdir(t);
  const first = newWatch(t, { dir });
  first.w.execute({ id: 'c1', ...DROP }, WHO);
  first.seconds(3, at(EQUATOR, 20));
  assert.equal(readState(dir).watch.furthest, null, 'not saved as it grows');
  first.w.execute({ id: 'c2', type: 'settings', stereo: { volume: 20 } }, WHO);
  assert.equal(readState(dir).watch.furthest, 20, 'saved with the settings');
  first.seconds(3, at(EQUATOR, 25));
  first.w.stop();
  assert.equal(readState(dir).watch.furthest, 25, 'saved as the watch stops');

  const again = newWatch(t, { dir, wall0: first.time.system + 5000 });
  const block = again.w.state().anchor;
  assert.deepEqual([block.watchId, block.state, block.maxRange], ['id1', 'acquiring', 25]);
  again.seconds(3, at(EQUATOR, 22));
  assert.equal(again.w.state().anchor.maxRange, 25, 'kept, not rebuilt');
});

test('maxRangeAge: whole seconds since the furthest last grew, kept while the boat is nearer and through a new radius; none after an anchor move until a median', (t) => {
  const { w, until, seconds, second } = newWatch(t);
  const block = () => w.state().anchor;
  w.execute({ id: 'c1', ...DROP }, WHO);
  assert.equal(Object.hasOwn(block(), 'maxRangeAge'), false, 'no furthest yet');
  until('holding', at(EQUATOR, 20));
  assert.equal(block().maxRangeAge, 0);
  seconds(5, at(EQUATOR, 12));
  assert.deepEqual([block().maxRange, block().maxRangeAge], [20, 5]);
  seconds(2, at(EQUATOR, 25));
  assert.deepEqual([block().maxRange, block().maxRangeAge], [25, 0], 'it grew');
  w.execute({ id: 'c2', type: 'adjust', watchId: 'id1', revision: 1, radius: 40 }, WHO);
  seconds(3, at(EQUATOR, 12));
  assert.deepEqual([block().maxRange, block().maxRangeAge], [25, 3], 'kept through a new radius');
  w.execute({ id: 'c3', type: 'adjust', watchId: 'id1', revision: 2, position: at(EQUATOR, 2) }, WHO);
  assert.deepEqual([Object.hasOwn(block(), 'maxRange'), Object.hasOwn(block(), 'maxRangeAge')], [false, false], 'a move starts the furthest again');
  second(at(EQUATOR, 12));
  assert.deepEqual([block().maxRange, block().maxRangeAge], [10, 0]);
});

test('maxRangeAge through a restart, the system clock an hour behind the GNSS time: saved and read by the system clock, so the hour cancels out, before any GNSS time and with it', (t) => {
  const dir = tmpdir(t);
  const iso = (ms) => new Date(ms).toISOString();
  const first = newWatch(t, { dir });
  first.clock.noteGnss(iso(first.time.system + 60 * MINUTE));
  first.w.execute({ id: 'c1', ...DROP }, WHO);
  first.seconds(3, at(EQUATOR, 25));
  const grew = first.time.system;
  first.seconds(10, at(EQUATOR, 20));
  assert.equal(first.w.clock.wallNow(), first.time.system + 60 * MINUTE, 'the GNSS time an hour ahead');
  first.w.stop();
  assert.equal(readState(dir).watch.furthestAt, grew, 'by the system clock');

  const again = newWatch(t, { dir, wall0: first.time.system + 5000 });
  assert.equal(again.w.state().anchor.maxRangeAge, 15, 'before any GNSS time');
  again.clock.noteGnss(iso(again.time.system + 60 * MINUTE));
  again.seconds(5, at(EQUATOR, 20));
  assert.equal(again.w.state().anchor.maxRangeAge, 20, 'with it');
});

test('maxRangeAge through a restart: when the furthest last grew saved as a time of day, and counted on; a watch saved without it, or with one later than now, has none until the furthest grows', (t) => {
  const dir = tmpdir(t);
  const first = newWatch(t, { dir });
  first.w.execute({ id: 'c1', ...DROP }, WHO);
  first.seconds(3, at(EQUATOR, 25));
  const grew = first.time.system;
  first.seconds(60, at(EQUATOR, 20));
  assert.equal(first.w.state().anchor.maxRangeAge, 60);
  first.w.stop();
  assert.equal(readState(dir).watch.furthestAt, grew);

  const again = newWatch(t, { dir, wall0: first.time.system + 5000 });
  assert.deepEqual([again.w.state().anchor.maxRange, again.w.state().anchor.maxRangeAge], [25, 65]);
  again.seconds(10, at(EQUATOR, 20));
  assert.equal(again.w.state().anchor.maxRangeAge, 75, 'counted on');
  again.w.stop();

  const saved = readState(dir);
  for (const [why, furthestAt] of [['saved before it was kept', undefined], ['later than now', again.time.system + 60000]]) {
    fs.writeFileSync(stateFile(dir), JSON.stringify({ ...saved, watch: { ...saved.watch, furthestAt } }));
    const later = newWatch(t, { dir, wall0: again.time.system + 5000 });
    const block = () => later.w.state().anchor;
    assert.deepEqual([block().maxRange, Object.hasOwn(block(), 'maxRangeAge')], [25, false], why);
    later.seconds(3, at(EQUATOR, 20));
    assert.equal(Object.hasOwn(block(), 'maxRangeAge'), false, `${why}: nearer, still none`);
    later.seconds(2, at(EQUATOR, 28));
    assert.deepEqual([block().maxRange, block().maxRangeAge], [28, 0], `${why}: it grew`);
    later.w.stop();
  }
});

test('a restart while sounding: the circle kept, the incidents and answers not, a fresh acquisition', (t) => {
  const dir = tmpdir(t);
  const first = newWatch(t, { dir });
  first.w.execute({ id: 'c1', ...DROP }, WHO);
  first.until('dragging', at(EQUATOR, 45));
  // a crash: the first watch never stops
  const second = newWatch(t, { dir, prefix: 'r', wall0: first.time.system + 30000 });
  const block = second.w.state().anchor;
  assert.deepEqual([block.watchId, block.revision, block.state, block.incidents], ['id1', 1, 'acquiring', undefined]);
  assert.deepEqual(second.alarms, []);
  assert.deepEqual(second.w.execute({ id: 'c1', ...DROP }, WHO), refused('already_armed'));
  assert.equal(second.until('dragging', at(EQUATOR, 45)), 13, 'three samples, then ten seconds');
  assert.equal(second.alarms.at(-1).incident.id, 'r1');
});

test('a stop ends what sounds for its reason, restart unless unpaired, and puts the stereo back; the restart has nothing to end', (t) => {
  const dir = tmpdir(t);
  const stereo = recordingStereo();
  const first = newWatch(t, { dir, stereo });
  first.w.execute({ id: 'c1', ...DROP }, WHO);
  first.until('dragging', at(EQUATOR, 45));
  const stopping = [];
  first.w.on('stopping', (s) => stopping.push(s));
  first.w.stop({ reason: 'unpaired' });
  assert.deepEqual(stopping, [{ reason: 'unpaired' }]);
  assert.deepEqual(first.alarms.at(-1), {
    type: 'alarm', action: 'ended', incident: { id: 'id2', kind: 'drag', sounding: 1 }, reason: 'unpaired', range: 45, radius: 30,
  });
  assert.deepEqual(stereo.calls, [['take', STEREO], ['putBack']]);
  assert.deepEqual(first.w.execute({ id: 'c9', type: 'weigh', watchId: 'id1' }), refused('busy'));
  const saved = fs.readFileSync(stateFile(dir), 'utf8');
  first.second(at(EQUATOR, 45));
  first.w.onDelta(n2kFix(A, EQUATOR));
  assert.equal(fs.readFileSync(stateFile(dir), 'utf8'), saved, 'nothing written after');
  assert.equal(first.alarms.length, 2);

  const again = newWatch(t, { dir, wall0: first.time.system + 1000 });
  assert.equal(again.w.state().anchor.state, 'acquiring');
  assert.deepEqual(again.alarms, []);
  again.until('dragging', at(EQUATOR, 45));
  again.w.stop();
  assert.deepEqual(again.alarms.map((a) => [a.action, a.reason]), [['raised', undefined], ['ended', 'restart']], 'restart, by default');
});

test('the stereo: taken when an alarm sounds and again with new settings, quiet until the silence ends when silenced, taken again when it runs out', (t) => {
  const stereo = recordingStereo();
  const { w, until, seconds, alarms, time } = newWatch(t, { stereo });
  w.execute({ id: 'd1', ...DROP }, WHO);
  w.execute({ id: 's0', type: 'settings', stereo: { volume: 16 } }, WHO);
  assert.deepEqual(stereo.calls, [], 'nothing sounds');
  until('dragging', at(EQUATOR, 45));
  assert.deepEqual(stereo.calls, [['take', { on: true, volume: 16 }]]);
  seconds(5, at(EQUATOR, 45));
  assert.equal(stereo.calls.length, 1, 'told once while it sounds');
  w.execute({ id: 's1', type: 'settings', stereo: { volume: 20 } }, WHO);
  assert.deepEqual(stereo.calls.at(-1), ['take', { on: true, volume: 20 }]);
  const end = time.system + SILENCE_MS;
  w.execute({ id: 's2', type: 'silence', incidents: [{ id: alarms[0].incident.id, sounding: 1 }] }, WHO);
  assert.deepEqual(stereo.calls.at(-1), ['quiet', { on: true, volume: 20 }, end], 'quiet until the silence ends, as a time of day');
  assert.equal(w.state().channels.stereo, 'ready');
  seconds(150, at(EQUATOR, 45));
  w.execute({ id: 's3', type: 'settings', stereo: { volume: 18 } }, WHO);
  assert.deepEqual(stereo.calls.at(-1), ['quiet', { on: true, volume: 18 }, end], 'told the settings again, the same end');
  seconds(149, at(EQUATOR, 45));
  assert.equal(stereo.calls.length, 4, 'told nothing more while silenced');
  seconds(1, at(EQUATOR, 45));
  assert.deepEqual(stereo.calls.at(-1), ['take', { on: true, volume: 18 }], 'the silence ran out');
  assert.equal(stereo.calls.length, 5);
  assert.equal(w.state().channels.stereo, 'starting');
  stereo.playing = 'sounding';
  assert.equal(w.state().channels.stereo, 'sounding');
});

test('the stereo muted or put in standby once it confirmed the alarm: its silencer silences every incident sounding, by the stereo; nothing, while nothing sounds', (t) => {
  const stereo = recordingStereo();
  const { w, until, seconds, alarms, time } = newWatch(t, { stereo });
  w.execute({ id: 'd1', ...DROP }, WHO);
  until('dragging', at(EQUATOR, 45));
  seconds(61);
  assert.deepEqual(w.state().anchor.incidents.map((i) => i.kind), ['drag', 'position_lost']);
  const [drag, lost] = w.state().anchor.incidents;
  w.execute({ id: 's1', type: 'silence', incidents: [{ id: lost.id, sounding: 1 }] }, WHO);
  seconds(30);
  const told = alarms.length;
  const end = time.system + SILENCE_MS;
  assert.equal(stereo.silencer(), true);
  assert.deepEqual(alarms.slice(told).map((a) => [a.action, a.incident.id, a.incident.silence]), [['silenced', drag.id, { left: 300, name: 'Stereo' }]],
    'the one sounding, by the stereo, with no member');
  assert.deepEqual(w.state().anchor.incidents.map((i) => i.silence), [{ left: 300, name: 'Stereo' }, { left: 270, ...WHO }]);
  assert.deepEqual(stereo.calls.at(-1), ['quiet', STEREO, end - 30000], 'until the first silence ends');
  assert.equal(stereo.silencer(), false, 'nothing sounds now');
  assert.equal(alarms.length, told + 1);
  assert.deepEqual(w.execute({ id: 't1', type: 'test', channel: 'stereo' }, WHO), refused('busy'), 'no test of the stereo while it shows a silence');
  assert.deepEqual(w.execute({ id: 't2', type: 'test', channel: 'phone' }, WHO, { testPhone: () => true }), APPLIED, 'the phone\'s');
  w.stop();
  assert.equal(stereo.silencer(), false, 'stopped');
  assert.deepEqual(stereo.calls.at(-1), ['putBack']);
});

test('the stereo\'s word in the state: off as the settings have it; a watch without one, or one that fails, cannot sound it', (t) => {
  const { w } = newWatch(t, { stereo: recordingStereo() });
  assert.equal(w.state().channels.stereo, 'ready');
  w.execute({ id: 's1', type: 'settings', stereo: { on: false } }, WHO);
  assert.equal(w.state().channels.stereo, 'off');
  assert.equal(newWatch(t).w.state().channels.stereo, 'stereo_missing');
  const failing = { take() {}, putBack() {}, word() { throw new Error('no stereo'); } };
  assert.equal(newWatch(t, { stereo: failing }).w.state().channels.stereo, 'stereo_missing');
});

test('the stereo in the state: stereoAge, whole seconds since it was last heard, and stereoProof, its last confirmed play at her settings; each only when known', (t) => {
  const stereo = recordingStereo();
  const { w } = newWatch(t, { stereo });
  const known = { stereo: 'ready', phones: 0, nmea2000: 'nmea2000_missing' };
  assert.deepEqual(w.state().channels, known);
  stereo.ago = 4999;
  stereo.proven = { kind: 'test', ago: 125400 };
  assert.deepEqual(w.state().channels, { ...known, stereoAge: 4, stereoProof: { kind: 'test', age: 125 } });
  stereo.ago = -20; // a clock a hair behind: never below 0
  stereo.proven = { kind: 'alarm', ago: 0 };
  assert.deepEqual(w.state().channels, { ...known, stereoAge: 0, stereoProof: { kind: 'alarm', age: 0 } });
  stereo.ago = null;
  stereo.proven = null;
  assert.deepEqual(w.state().channels, known);
  const failing = { ...recordingStereo(), heardAgo() { throw new Error('no stereo'); } };
  assert.deepEqual(newWatch(t, { stereo: failing }).w.state().channels, known, 'one that fails: none');
  assert.deepEqual(newWatch(t).w.state().channels, { ...known, stereo: 'stereo_missing' }, 'a watch without one');
});

test('the stereo\'s zones in the state, each with whether the alarm sounds in it: none yet while the stereo has not told them, left out with none to choose from; chosen, saved, back after a restart', (t) => {
  const stereo = recordingStereo();
  const { w, dir, time } = newWatch(t, { stereo });
  const zones = () => w.state().settings.stereo.zones;
  const turn = (id, ...zones) => w.execute({ id, type: 'settings', stereo: { zones } }, WHO);
  const told = (...on) => [{ zone: 1, name: 'Saloon', on: on.includes(1) }, { zone: 2, name: 'Cockpit', on: on.includes(2) }];
  assert.deepEqual(w.state().settings.stereo, STEREO, 'no stereo, or one zone');
  assert.deepEqual(turn('z1', { zone: 1, on: false }), refused('invalid'), 'none to choose from');
  stereo.told = { serial: '1234567890', zones: [] };
  assert.deepEqual(zones(), []);
  assert.deepEqual(turn('z2', { zone: 1, on: false }), refused('invalid'), 'not told yet');
  stereo.told = { serial: '1234567890', zones: [{ zone: 1, name: 'Saloon' }, { zone: 2, name: 'Cockpit' }] };
  assert.deepEqual(w.state().settings.stereo, { ...STEREO, zones: told(1, 2) }, 'every one, unless some are chosen');

  assert.deepEqual(turn('z3', { zone: 1, on: false }), APPLIED);
  assert.deepEqual(w.state().settings.stereo, { ...STEREO, zones: told(2) });
  const saved = { ...STEREO, zones: { serial: '1234567890', on: [2] } };
  assert.deepEqual(readState(dir).settings.stereo, saved);
  assert.deepEqual(turn('z4', { zone: 2, on: false }), refused('invalid'), 'never none');
  w.execute({ id: 's1', type: 'settings', stereo: { on: false } }, WHO);
  assert.deepEqual(w.state().settings.stereo, { on: false, volume: 9, zones: told(2) }, 'kept while the stereo is off');
  w.stop();

  const again = newWatch(t, { dir, stereo, wall0: time.system + 1000 });
  assert.deepEqual(again.w.state().settings.stereo.zones, told(2), 'after a restart');
  assert.deepEqual(again.w.execute({ id: 's2', type: 'settings', stereo: { on: true, zones: [{ zone: 1, on: true }] } }, WHO), APPLIED);
  assert.deepEqual(again.w.state().settings.stereo.zones, told(1, 2));
  assert.deepEqual(readState(dir).settings.stereo, STEREO, 'every one: no choice kept');

  const failing = { ...recordingStereo(), zones() { throw new Error('no stereo'); } };
  assert.deepEqual(newWatch(t, { stereo: failing }).w.state().settings.stereo, STEREO, 'one that fails: none');
  assert.deepEqual(newWatch(t).w.state().settings.stereo, STEREO, 'a watch without one');
});

test('the stereo\'s zones chosen while an alarm sounds: the stereo told at once, the volume and the rest as they were; its proof cleared, and not by the same ones chosen again', (t) => {
  const stereo = recordingStereo();
  stereo.told = { serial: '1234567890', zones: [{ zone: 1, name: 'Saloon' }, { zone: 2, name: 'Cockpit' }] };
  const { w, until } = newWatch(t, { stereo });
  w.execute({ id: 'd1', ...DROP }, WHO);
  until('dragging', at(EQUATOR, 45));
  w.execute({ id: 'z1', type: 'settings', stereo: { zones: [{ zone: 1, on: false }] } }, WHO);
  assert.deepEqual(stereo.calls, [['take', STEREO], ['take', { ...STEREO, zones: { serial: '1234567890', on: [2] } }]]);
  assert.deepEqual(stereo.proofs, [['clear']]);
  w.execute({ id: 'z2', type: 'settings', stereo: { zones: [{ zone: 1, on: false }, { zone: 2, on: true }] } }, WHO);
  assert.equal(stereo.calls.length, 2);
  assert.deepEqual(stereo.proofs, [['clear']]);
  w.execute({ id: 'z3', type: 'settings', stereo: { zones: [{ zone: 1, on: true }] } }, WHO);
  assert.deepEqual([stereo.calls.at(-1), stereo.proofs], [['take', STEREO], [['clear'], ['clear']]]);
});

test('the stereo\'s proof: a test it confirms, at her settings; an alarm, each time the stereo\'s word turns sounding while it sounds', (t) => {
  const stereo = recordingStereo();
  const { w, seconds, second, until } = newWatch(t, { stereo });
  const answers = [];
  w.execute({ id: 't1', type: 'test', channel: 'stereo' }, WHO, { later: (a) => answers.push(a) });
  seconds(4);
  assert.deepEqual(stereo.proofs, [], 'not confirmed yet');
  stereo.playing = 'sounding';
  second();
  assert.deepEqual([answers, stereo.proofs], [[APPLIED], [['prove', 'test', STEREO]]]);
  seconds(TEST_PLAY_MS / 1000);
  assert.equal(stereo.proofs.length, 1, 'once, as it played and was put back');

  stereo.playing = 'starting';
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('dragging', at(EQUATOR, 45));
  seconds(3, at(EQUATOR, 45));
  assert.equal(stereo.proofs.length, 1, 'the alarm not confirmed yet');
  stereo.playing = 'sounding';
  seconds(5, at(EQUATOR, 45));
  assert.deepEqual(stereo.proofs.slice(1), [['prove', 'alarm', STEREO]], 'once as its word turns sounding');
  stereo.playing = 'starting'; // its track over, it plays again
  second(at(EQUATOR, 45));
  stereo.playing = 'sounding';
  second(at(EQUATOR, 45));
  assert.deepEqual(stereo.proofs.slice(1), [['prove', 'alarm', STEREO], ['prove', 'alarm', STEREO]], 'and as it confirms the alarm again');
});

test('the stereo\'s proof cleared: by a change of her stereo settings, not by the same sent again; by a test or an alarm the stereo leaves unconfirmed, not by a test refused for another reason', (t) => {
  const stereo = recordingStereo();
  const { w, seconds, second, until, alarms } = newWatch(t, { stereo });
  w.execute({ id: 's1', type: 'settings', stereo: { on: true, volume: 9 } }, WHO);
  assert.deepEqual(stereo.proofs, [], 'the settings as they were');
  w.execute({ id: 's2', type: 'settings', stereo: { volume: 20 } }, WHO);
  w.execute({ id: 's3', type: 'settings', stereo: { on: false } }, WHO);
  w.execute({ id: 's4', type: 'settings', stereo: { on: true } }, WHO);
  assert.deepEqual(stereo.proofs, [['clear'], ['clear'], ['clear']], 'a new volume, turned off, turned on');
  stereo.proofs.length = 0;

  const answers = [];
  const test = (id) => w.execute({ id, type: 'test', channel: 'stereo' }, WHO, { later: (a) => answers.push(a) });
  test('t1');
  seconds(TEST_CONFIRM_MS / 1000);
  assert.deepEqual([answers, stereo.proofs], [[refused('play_unconfirmed')], [['clear']]]);
  stereo.proofs.length = 0;
  test('t2');
  stereo.playing = 'stereo_missing';
  seconds(TEST_CONFIRM_MS / 1000);
  assert.deepEqual([answers.at(-1), stereo.proofs], [refused('stereo_missing'), []], 'missing: not a play the stereo left unconfirmed');
  stereo.playing = 'starting';
  stereo.why = 'stereo_unreachable';
  assert.deepEqual(test('t3'), refused('stereo_unreachable'));
  stereo.why = null;

  w.execute({ id: 'c1', ...DROP }, WHO);
  test('t4');
  until('dragging', at(EQUATOR, 45));
  w.execute({ id: 'q1', type: 'silence', incidents: [{ id: alarms[0].incident.id, sounding: 1 }] }, WHO);
  second(at(EQUATOR, 45));
  assert.deepEqual([answers.at(-1), stereo.proofs], [refused('busy'), []], 'an alarm silenced while it waited: busy');

  const other = recordingStereo();
  const sounding = newWatch(t, { stereo: other });
  sounding.w.execute({ id: 'c1', ...DROP }, WHO);
  sounding.until('dragging', at(EQUATOR, 45));
  other.playing = 'sounding';
  sounding.second(at(EQUATOR, 45));
  other.playing = 'play_unconfirmed';
  sounding.seconds(3, at(EQUATOR, 45));
  assert.deepEqual(other.proofs, [['prove', 'alarm', STEREO], ['clear']], 'once as the alarm goes unconfirmed');
});

test('her stereo lost: raised as the stereo turns unreachable with a watch on, titled Stereo lost for the stereo; not without a watch, nor with none found before', (t) => {
  const stereo = recordingStereo();
  const { w, seconds, until, alarms, debug } = newWatch(t, { stereo });
  const here = at(EQUATOR, 10);
  stereo.why = 'stereo_unreachable';
  seconds(3, here);
  assert.deepEqual(alarms, [], 'no watch');
  stereo.why = null;
  w.execute({ id: 'd1', ...DROP }, WHO);
  until('holding', here);
  stereo.why = 'stereo_missing';
  seconds(3, here);
  assert.deepEqual(alarms, [], 'none found before');
  stereo.why = 'stereo_unreachable';
  seconds(1, here);
  assert.deepEqual(alarms, [{ type: 'alarm', action: 'raised', incident: { id: 'id2', kind: 'stereo_unreachable', sounding: 1 }, range: 10, radius: 30 }]);
  assert.deepEqual(w.state().anchor.incidents, [{ id: 'id2', kind: 'stereo_unreachable', sounding: 1 }]);
  assert.equal(w.state().anchor.state, 'holding', 'her own state as it was');
  assert.equal(w.state().channels.stereo, 'stereo_unreachable');
  assert.deepEqual(stereo.calls, [['take', STEREO]], 'the stereo asked to sound it, should it answer again');
  assert.equal(stereo.title, 'Stereo lost');
  assert.ok(debug.includes('anchor watch: stereo_unreachable alarm raised, sounding 1'));
  seconds(30, here);
  assert.equal(alarms.length, 1, 'raised once');
});

test('her stereo lost: raised at once as a watch starts while the stereo is unreachable', (t) => {
  const stereo = recordingStereo();
  const { w, alarms } = newWatch(t, { stereo });
  stereo.why = 'stereo_unreachable';
  assert.deepEqual(w.execute({ id: 'd1', ...DROP }, WHO), APPLIED);
  assert.deepEqual(alarms, [{ type: 'alarm', action: 'raised', incident: { id: 'id2', kind: 'stereo_unreachable', sounding: 1 }, radius: 30 }]);
  assert.deepEqual(w.state().anchor.incidents.map((i) => i.kind), ['stereo_unreachable']);
});

test('her stereo lost: silenced, and sounding again after the silence while the stereo is still unreachable; once it answers, sounding on until silenced, or ended if silenced', (t) => {
  const stereo = recordingStereo();
  const { w, seconds, until, alarms } = newWatch(t, { stereo });
  const here = at(EQUATOR, 10);
  w.execute({ id: 'd1', ...DROP }, WHO);
  until('holding', here);
  stereo.why = 'stereo_unreachable';
  seconds(1, here);
  w.execute({ id: 's1', type: 'silence', incidents: [{ id: 'id2', sounding: 1 }] }, WHO);
  seconds(SILENCE_MS / 1000 - 1, here);
  assert.equal(w.state().anchor.silenceLeft, 1);
  seconds(1, here);
  assert.deepEqual(w.state().anchor.incidents, [{ id: 'id2', kind: 'stereo_unreachable', sounding: 2 }], 'sounding again');
  stereo.why = null;
  seconds(1, here);
  assert.deepEqual(w.state().anchor.incidents, [{ id: 'id2', kind: 'stereo_unreachable', sounding: 2 }], 'sounding on, the stereo answering');
  assert.notEqual(w.state().channels.stereo, 'stereo_unreachable');
  seconds(60, here);
  assert.equal(w.judge.sounding(), true);
  w.execute({ id: 's2', type: 'silence', incidents: [{ id: 'id2', sounding: 2 }] }, WHO);
  assert.equal(w.state().anchor.incidents, undefined, 'none left');
  stereo.why = 'stereo_unreachable';
  seconds(1, here);
  w.execute({ id: 's3', type: 'silence', incidents: [{ id: 'id3', sounding: 1 }] }, WHO);
  stereo.why = null;
  seconds(1, here);
  assert.deepEqual(alarms.map((a) => [a.action, a.incident.id, a.incident.sounding, a.reason]), [
    ['raised', 'id2', 1, undefined],
    ['silenced', 'id2', 1, undefined],
    ['resounded', 'id2', 2, undefined],
    ['cleared', 'id2', 2, undefined],
    ['ended', 'id2', 2, 'silenced'],
    ['raised', 'id3', 1, undefined],
    ['silenced', 'id3', 1, undefined],
    ['ended', 'id3', 1, 'cleared'],
  ]);
});

test('her stereo lost: ended at once as the stereo is turned off in her settings, sounding or silenced, with no one named; turned on again while it is still lost, raised again', (t) => {
  const stereo = recordingStereo();
  const { w, seconds, until, alarms } = newWatch(t, { stereo });
  const here = at(EQUATOR, 10);
  w.execute({ id: 'd1', ...DROP }, WHO);
  until('holding', here);
  stereo.why = 'stereo_unreachable';
  seconds(1, here);
  assert.deepEqual(w.execute({ id: 's1', type: 'settings', stereo: { on: false } }, WHO), APPLIED);
  assert.deepEqual(alarms.at(-1), {
    type: 'alarm', action: 'ended', incident: { id: 'id2', kind: 'stereo_unreachable', sounding: 1 }, reason: 'off', range: 10, radius: 30,
  });
  assert.deepEqual(stereo.calls.at(-1), ['putBack']);
  seconds(10, here);
  assert.equal(alarms.length, 2, 'nothing more while it is off');
  w.execute({ id: 's2', type: 'settings', stereo: { on: true } }, WHO);
  assert.deepEqual(alarms.at(-1), { type: 'alarm', action: 'raised', incident: { id: 'id3', kind: 'stereo_unreachable', sounding: 1 }, range: 10, radius: 30 });
  w.execute({ id: 's3', type: 'silence', incidents: [{ id: 'id3', sounding: 1 }] }, WHO);
  seconds(5, here);
  w.execute({ id: 's4', type: 'settings', stereo: { on: false } }, WHO);
  assert.deepEqual(alarms.at(-1), {
    type: 'alarm', action: 'ended', incident: { id: 'id3', kind: 'stereo_unreachable', sounding: 1, silence: { left: 295, ...WHO } }, reason: 'off', range: 10, radius: 30,
  });
  assert.equal(w.state().anchor.incidents, undefined, 'none left');
});

test('her stereo lost: ended by a weigh, and by a restart or an unpairing, as the other kinds; raised again after a restart while it lasts', (t) => {
  const dir = tmpdir(t);
  const stereo = recordingStereo();
  const first = newWatch(t, { dir, stereo });
  stereo.why = 'stereo_unreachable';
  first.w.execute({ id: 'd1', ...DROP }, WHO);
  first.w.execute({ id: 'w1', type: 'weigh', watchId: 'id1' }, { member: 'N', name: 'Q' });
  first.w.execute({ id: 'd2', ...DROP }, WHO);
  first.w.stop({ reason: 'unpaired' });
  assert.deepEqual(first.alarms.map((a) => [a.action, a.incident.kind, a.reason, a.member]), [
    ['raised', 'stereo_unreachable', undefined, undefined],
    ['ended', 'stereo_unreachable', 'weighed', 'N'],
    ['raised', 'stereo_unreachable', undefined, undefined],
    ['ended', 'stereo_unreachable', 'unpaired', undefined],
  ]);
  assert.ok(first.debug.includes('anchor watch: stereo_unreachable alarm ended (weighed), sounding 1, from a phone'));

  const again = newWatch(t, { dir, stereo, wall0: first.time.system + 1000 });
  again.second(at(EQUATOR, 10));
  assert.deepEqual(again.alarms.map((a) => [a.action, a.incident.kind]), [['raised', 'stereo_unreachable']]);
  again.w.stop();
  assert.equal(again.alarms.at(-1).reason, 'restart');
});

test('a drag sounding while the stereo cannot play it: the code its alarm then shows is no stereo lost, so no second incident', (t) => {
  const stereo = recordingStereo();
  const { w, seconds, until } = newWatch(t, { stereo });
  w.execute({ id: 'd1', ...DROP }, WHO);
  until('dragging', at(EQUATOR, 45));
  stereo.playing = 'play_unconfirmed'; // as its alarm, having found no stereo, shows once unconfirmed for a minute
  seconds(240, at(EQUATOR, 45));
  assert.equal(w.state().channels.stereo, 'play_unconfirmed');
  assert.deepEqual(w.state().anchor.incidents.map((i) => i.kind), ['drag']);
});

test('each alarm logged as it is raised, silenced, sounds again, clears or ends: its kind, why it ended, how many times it has sounded, and whether a phone or the stereo did it, no one named', (t) => {
  const stereo = recordingStereo();
  const who = { member: '5307', name: 'Tom\'s iPhone' };
  const { w, seconds, until, debug } = newWatch(t, { stereo });
  w.execute({ id: 'd1', ...DROP }, who);
  until('dragging', at(EQUATOR, 45));
  stereo.playing = 'sounding';
  assert.equal(stereo.silencer(), true);
  seconds(SILENCE_MS / 1000, at(EQUATOR, 45));
  w.execute({ id: 's1', type: 'silence', incidents: [{ id: 'id2', sounding: 2 }] }, who);
  until('holding', at(EQUATOR, 10));
  assert.deepEqual(debug.filter((line) => line.startsWith('anchor watch: drag')), [
    'anchor watch: drag alarm raised, sounding 1',
    'anchor watch: drag alarm silenced, sounding 1, from the stereo',
    'anchor watch: drag alarm resounded, sounding 2',
    'anchor watch: drag alarm silenced, sounding 2, from a phone',
    'anchor watch: drag alarm ended (cleared), sounding 2',
  ]);
  assert.ok(debug.every((line) => !line.includes('5307') && !line.includes('Tom')), 'no one named');
});

test('a test of the stereo: answered once the stereo confirms it, played about 10 s, then put back; sent again, nothing runs', (t) => {
  const stereo = recordingStereo();
  const { w, seconds, second } = newWatch(t, { stereo });
  const answers = [];
  const test1 = { id: 't1', type: 'test', channel: 'stereo' };
  assert.equal(w.execute(test1, WHO, { later: (a) => answers.push(a) }), null, 'answered later');
  assert.deepEqual(stereo.calls, [['take', STEREO]]);
  assert.equal(w.state().channels.stereo, 'starting');
  assert.equal(w.execute(test1, WHO, { later: (a) => answers.push(['again', a]) }), null, 'sent again while it waits');
  assert.deepEqual(w.execute({ id: 't2', type: 'test', channel: 'stereo' }, WHO), refused('busy'), 'another test of the stereo');
  assert.deepEqual(w.execute({ id: 't3', type: 'test', channel: 'phone' }, WHO, { testPhone: () => true }), APPLIED, 'the phone\'s, meanwhile');
  seconds(4);
  assert.deepEqual(answers, []);
  stereo.playing = 'sounding';
  second();
  assert.deepEqual(answers, [APPLIED], 'answered once, through the first');
  assert.equal(w.state().channels.stereo, 'sounding');
  assert.deepEqual(w.execute(test1, WHO), APPLIED, 'answered: the answer again');
  seconds(TEST_PLAY_MS / 1000 - 1);
  assert.deepEqual(stereo.calls, [['take', STEREO]]);
  second();
  assert.deepEqual(stereo.calls, [['take', STEREO], ['putBack']], 'put back 10 s after it confirmed');
  assert.equal(w.state().channels.stereo, 'ready');
  assert.equal(answers.length, 1);
});

test('a test of the stereo that does not confirm within 60 s: refused play_unconfirmed, and put back', (t) => {
  const stereo = recordingStereo();
  const { w, seconds, second } = newWatch(t, { stereo });
  const answers = [];
  w.execute({ id: 't1', type: 'test', channel: 'stereo' }, WHO, { later: (a) => answers.push(a) });
  seconds(TEST_CONFIRM_MS / 1000 - 1);
  assert.deepEqual(answers, []);
  second();
  assert.deepEqual(answers, [refused('play_unconfirmed')]);
  assert.deepEqual(stereo.calls, [['take', STEREO], ['putBack']]);
  assert.deepEqual(w.execute({ id: 't1', type: 'test', channel: 'stereo' }, WHO), refused('play_unconfirmed'), 'kept');
});

test('a test of the stereo unconfirmed at 60 s: refused with the code the stereo shows, else play_unconfirmed', (t) => {
  for (const code of ['stereo_missing', 'play_unconfirmed']) {
    const stereo = recordingStereo();
    const { w, seconds, second } = newWatch(t, { stereo });
    const answers = [];
    w.execute({ id: 't1', type: 'test', channel: 'stereo' }, WHO, { later: (a) => answers.push(a) });
    stereo.playing = code;
    seconds(TEST_CONFIRM_MS / 1000 - 1);
    assert.deepEqual(answers, [], code);
    second();
    assert.deepEqual(answers, [refused(code)], code);
    assert.deepEqual(stereo.calls, [['take', STEREO], ['putBack']], code);
  }
});

test('a test of the stereo refused off at once when the settings turn the stereo off while it waits, and put back', (t) => {
  const stereo = recordingStereo();
  const { w, second } = newWatch(t, { stereo });
  const answers = [];
  w.execute({ id: 't1', type: 'test', channel: 'stereo' }, WHO, { later: (a) => answers.push(a) });
  second();
  assert.deepEqual(w.execute({ id: 's1', type: 'settings', stereo: { volume: 20 } }, WHO), APPLIED);
  assert.deepEqual(answers, [], 'a new volume: still waiting');
  assert.deepEqual(w.execute({ id: 's2', type: 'settings', stereo: { on: false } }, WHO), APPLIED);
  assert.deepEqual(answers, [refused('off')]);
  assert.deepEqual(stereo.calls, [['take', STEREO], ['take', { on: true, volume: 20 }], ['putBack']]);
  assert.equal(w.state().channels.stereo, 'off');
  assert.deepEqual(w.execute({ id: 't1', type: 'test', channel: 'stereo' }, WHO), refused('off'), 'kept');
});

test('a test of the stereo refused with its word when it cannot play, and busy while an alarm sounds', (t) => {
  const { w, until } = newWatch(t, { stereo: recordingStereo() });
  w.execute({ id: 's1', type: 'settings', stereo: { on: false } }, WHO);
  assert.deepEqual(w.execute({ id: 't1', type: 'test', channel: 'stereo' }, WHO), refused('off'));
  assert.deepEqual(newWatch(t).w.execute({ id: 't1', type: 'test', channel: 'stereo' }, WHO), refused('stereo_missing'));
  w.execute({ id: 's2', type: 'settings', stereo: { on: true } }, WHO);
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('dragging', at(EQUATOR, 45));
  assert.deepEqual(w.execute({ id: 't2', type: 'test', channel: 'stereo' }, WHO), refused('busy'));
  assert.deepEqual(w.execute({ id: 't3', type: 'test', channel: 'phone' }, WHO, { testPhone: () => true }), refused('busy'));
});

test('an alarm raised during a test of the stereo keeps the stereo: the test\'s end never puts it back', (t) => {
  const stereo = recordingStereo();
  const { w, until, seconds, second, alarms } = newWatch(t, { stereo });
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('holding', at(EQUATOR, 20));
  seconds(5, at(EQUATOR, 45)); // outside: the drag's dwell under way
  const answers = [];
  assert.equal(w.execute({ id: 't1', type: 'test', channel: 'stereo' }, WHO, { later: (a) => answers.push(a) }), null);
  stereo.playing = 'sounding';
  second(at(EQUATOR, 45));
  assert.deepEqual(answers, [APPLIED]);
  until('dragging', at(EQUATOR, 45));
  assert.deepEqual(alarms.map((a) => a.action), ['raised']);
  seconds(TEST_PLAY_MS / 1000 + 5, at(EQUATOR, 45));
  assert.deepEqual(stereo.calls, [['take', STEREO]], 'taken by the test, kept by the alarm');
  assert.equal(w.state().channels.stereo, 'sounding');
  w.execute({ id: 's1', type: 'weigh', watchId: w.record.watchId }, WHO);
  assert.deepEqual(stereo.calls, [['take', STEREO], ['putBack']], 'put back once nothing sounds');
});

test('an alarm raised during a test of the stereo that has yet to confirm, then silenced: the test refused busy, the stereo quiet', (t) => {
  const stereo = recordingStereo();
  const { w, until, second, alarms, time } = newWatch(t, { stereo });
  w.execute({ id: 'c1', ...DROP }, WHO);
  const answers = [];
  w.execute({ id: 't1', type: 'test', channel: 'stereo' }, WHO, { later: (a) => answers.push(a) });
  until('dragging', at(EQUATOR, 45));
  const end = time.system + SILENCE_MS;
  w.execute({ id: 's1', type: 'silence', incidents: [{ id: alarms[0].incident.id, sounding: 1 }] }, WHO);
  assert.deepEqual(stereo.calls, [['take', STEREO], ['quiet', STEREO, end]], 'quiet, though the test runs');
  second(at(EQUATOR, 45));
  assert.deepEqual(answers, [refused('busy')]);
  assert.deepEqual(stereo.calls, [['take', STEREO], ['quiet', STEREO, end]], 'still quiet');
});

test('an alarm raised during a test of the stereo that never confirms: the test refused, the stereo kept for the alarm', (t) => {
  const stereo = recordingStereo();
  const { w, until, seconds, alarms } = newWatch(t, { stereo });
  w.execute({ id: 'c1', ...DROP }, WHO);
  const answers = [];
  w.execute({ id: 't1', type: 'test', channel: 'stereo' }, WHO, { later: (a) => answers.push(a) });
  until('dragging', at(EQUATOR, 45));
  assert.deepEqual(alarms.map((a) => a.action), ['raised']);
  seconds(TEST_CONFIRM_MS / 1000, at(EQUATOR, 45));
  assert.deepEqual(answers, [refused('play_unconfirmed')]);
  assert.deepEqual(stereo.calls, [['take', STEREO]], 'never put back while the alarm sounds');
});

test('a test of the phone: applied once its sessions were sent it, else not_listening', (t) => {
  const { w } = newWatch(t);
  const sent = [];
  const phone = (listening) => () => {
    sent.push(listening);
    return listening;
  };
  assert.deepEqual(w.execute({ id: 'p1', type: 'test', channel: 'phone' }, WHO, { testPhone: phone(false) }), refused('not_listening'));
  assert.deepEqual(w.execute({ id: 'p2', type: 'test', channel: 'phone' }, WHO, { testPhone: phone(true) }), APPLIED);
  assert.deepEqual(w.execute({ id: 'p2', type: 'test', channel: 'phone' }, WHO, { testPhone: phone(true) }), APPLIED, 'sent again');
  assert.deepEqual(sent, [false, true], 'nothing run twice');
  assert.deepEqual(w.execute({ id: 'p3', type: 'test', channel: 'phone' }, WHO), refused('not_listening'), 'no phone to test');
});

test('a stop while a test of the stereo waits: never answered, and the stereo put back', (t) => {
  const stereo = recordingStereo();
  const { w } = newWatch(t, { stereo });
  const answers = [];
  w.execute({ id: 't1', type: 'test', channel: 'stereo' }, WHO, { later: (a) => answers.push(a) });
  w.stop();
  assert.deepEqual(stereo.calls, [['take', STEREO], ['putBack']]);
  assert.deepEqual(answers, []);
});

test('the NMEA 2000 displays: a drag out every second while it sounds; silenced on a phone, over; its silence over, a new alert; weighed, over', (t) => {
  const bus = n2kNetwork();
  const { w, second, seconds, until, alarms } = newWatch(t, { app: bus.app });
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('holding', at(EQUATOR, 20));
  assert.deepEqual([bus.take(), w.state().channels.nmea2000], [[], 'ready'], 'nothing while nothing sounds');
  until('dragging', at(EQUATOR, 45));
  const sounds = (id, text) => [['alarm', id], ['text', id, text]];
  assert.deepEqual([bus.take(), w.state().channels.nmea2000], [sounds(1, 'Anchor dragging'), 'sending'], 'as it is raised');
  for (let i = 0; i < 3; i++) {
    second(at(EQUATOR, 45));
    assert.deepEqual(bus.take(), sounds(1, 'Anchor dragging'), 'every second');
  }
  w.execute({ id: 's1', type: 'silence', incidents: [{ id: alarms[0].incident.id, sounding: 1 }] }, WHO);
  assert.equal(w.state().channels.nmea2000, 'ready');
  seconds(7, at(EQUATOR, 45));
  assert.deepEqual(bus.take(), new Array(5).fill(['over', 1]), 'over, for 5 seconds, then nothing');
  seconds(292, at(EQUATOR, 45));
  assert.deepEqual(bus.take(), []);
  second(at(EQUATOR, 45));
  assert.deepEqual(alarms.map((a) => a.action), ['raised', 'silenced', 'resounded']);
  assert.deepEqual([bus.take(), w.state().channels.nmea2000], [sounds(2, 'Anchor dragging'), 'sending'], 'a new alert, for the displays to beep again');
  w.execute({ id: 'c2', type: 'weigh', watchId: 'id1' }, WHO);
  second();
  assert.deepEqual([bus.take(), w.state().channels.nmea2000], [[['over', 2]], 'ready']);
});

test('the NMEA 2000 displays: each alarm that sounds is an alert of its own, the gravest first; a judgement that fails does not stop them', (t) => {
  const bus = n2kNetwork();
  const stereo = recordingStereo();
  const { w, second, seconds, until, alarms } = newWatch(t, { app: bus.app, stereo });
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('holding', at(EQUATOR, 10));
  stereo.why = 'stereo_unreachable';
  second(at(EQUATOR, 10));
  seconds(60);
  until('dragging', at(EQUATOR, 45));
  assert.deepEqual(alarms.filter((a) => a.action === 'raised').map((a) => a.incident.kind), ['stereo_unreachable', 'position_lost', 'drag']);
  bus.take();
  second(at(EQUATOR, 45));
  const all = [['alarm', 3], ['text', 3, 'Anchor dragging'], ['alarm', 2], ['text', 2, 'GPS lost'], ['alarm', 1], ['text', 1, 'Stereo lost']];
  assert.deepEqual(bus.take(), all);
  w.judge.tick = () => {
    throw new Error('stuck');
  };
  second();
  assert.deepEqual(bus.take(), all);
});

test('a drag back while its alarm still sounds: a new alert on the NMEA 2000 displays, as on the phones', (t) => {
  const bus = n2kNetwork();
  const { w, second, until, alarms } = newWatch(t, { app: bus.app });
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('dragging', at(EQUATOR, 45));
  until('holding', at(EQUATOR, 10));
  bus.take();
  second(at(EQUATOR, 10));
  assert.deepEqual(bus.take(), [['alarm', 1], ['text', 1, 'Anchor dragging']], 'back inside: it sounds on');
  until('dragging', at(EQUATOR, 45));
  assert.deepEqual(alarms.map((a) => a.action), ['raised', 'cleared', 'resounded']);
  assert.deepEqual(bus.take().slice(-3), [['alarm', 2], ['text', 2, 'Anchor dragging'], ['over', 1]]);
});

test('an alarm acknowledged on an NMEA 2000 display: every incident sounding silenced, by it, as a phone does, and the watch stays on', (t) => {
  const bus = n2kNetwork();
  const stereo = recordingStereo();
  const { w, second, seconds, until, alarms, debug, time } = newWatch(t, { app: bus.app, stereo });
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('dragging', at(EQUATOR, 45));
  seconds(61);
  assert.deepEqual(w.state().anchor.incidents.map((i) => i.kind), ['drag', 'position_lost']);
  const told = alarms.length;
  const end = time.system + SILENCE_MS;
  bus.acknowledge(2);
  const silence = { left: 300, name: 'NMEA 2000' };
  assert.deepEqual(alarms.slice(told).map((a) => [a.action, a.incident.kind, a.incident.silence]), [['silenced', 'drag', silence], ['silenced', 'position_lost', silence]]);
  assert.deepEqual(w.state().anchor.incidents.map((i) => i.silence), [silence, silence]);
  assert.deepEqual(stereo.calls.at(-1), ['quiet', STEREO, end], 'the stereo quiet too');
  assert.equal(w.armed, true);
  assert.ok(debug.includes('anchor watch: drag alarm silenced, sounding 1, from an NMEA 2000 display'), debug.join('\n'));
  bus.take();
  second();
  assert.deepEqual(bus.take(), [['over', 1], ['over', 2]]);
  bus.acknowledge(1);
  assert.equal(alarms.length, told + 2, 'an alert that is over: nothing more');
  seconds(298);
  bus.take();
  second();
  assert.deepEqual(bus.take(), [['alarm', 3], ['text', 3, 'Anchor dragging'], ['alarm', 4], ['text', 4, 'GPS lost']], 'both again after 5 minutes');
  assert.deepEqual(stereo.calls.at(-1), ['take', STEREO]);
});

test('the NMEA 2000 displays turned off: the alarm on them over, the stereo not told and its proof kept; turned on again, out again', (t) => {
  const bus = n2kNetwork();
  const stereo = recordingStereo();
  const { w, second, until } = newWatch(t, { app: bus.app, stereo });
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('dragging', at(EQUATOR, 45));
  const calls = stereo.calls.length;
  bus.take();
  const proofs = stereo.proofs.length;
  assert.deepEqual(w.execute({ id: 's1', type: 'settings', nmea2000: { on: false } }, WHO), APPLIED);
  assert.equal(w.state().channels.nmea2000, 'off');
  second(at(EQUATOR, 45));
  assert.deepEqual(bus.take(), [['over', 1]]);
  assert.deepEqual(w.execute({ id: 's2', type: 'settings', nmea2000: { on: true } }, WHO), APPLIED);
  assert.equal(w.state().channels.nmea2000, 'sending');
  second(at(EQUATOR, 45));
  assert.deepEqual(bus.take(), [['alarm', 2], ['text', 2, 'Anchor dragging'], ['over', 1]]);
  assert.deepEqual([stereo.calls.length, stereo.proofs.length], [calls, proofs], 'nothing to the stereo');
  assert.equal(w.judge.sounding(), true, 'the alarm sounds on all along');
});

test('a test of the NMEA 2000 displays: applied at once, out for 10 s with no watch on, then over; busy while it runs', (t) => {
  const bus = n2kNetwork();
  const { w, second, seconds, alarms } = newWatch(t, { app: bus.app, stereo: recordingStereo() });
  const test1 = { id: 't1', type: 'test', channel: 'nmea2000' };
  assert.deepEqual(w.execute(test1, WHO), APPLIED);
  assert.equal(w.state().channels.nmea2000, 'sending');
  assert.deepEqual(w.execute(test1, WHO), APPLIED, 'sent again: the same answer');
  assert.deepEqual(w.execute({ ...test1, id: 't2' }, WHO), refused('busy'));
  assert.equal(w.execute({ id: 't3', type: 'test', channel: 'stereo' }, WHO), null, 'the stereo\'s, meanwhile: runs');
  seconds(TEST_PLAY_MS / 1000 - 1);
  assert.deepEqual(bus.take(), new Array(9).fill([['alarm', 1], ['text', 1, 'Anchor Alarm test']]).flat());
  second();
  assert.deepEqual([bus.take(), w.state().channels.nmea2000], [[['over', 1]], 'ready']);
  assert.deepEqual(w.execute({ ...test1, id: 't4' }, WHO), APPLIED, 'another, straight after');
  second();
  assert.deepEqual(bus.take(), [['alarm', 2], ['text', 2, 'Anchor Alarm test'], ['over', 1]], 'a new alert');
  assert.deepEqual(alarms, [], 'no alarm on the phones');
});

test('a test of the NMEA 2000 displays acknowledged on one: over there, and nothing silenced', (t) => {
  const bus = n2kNetwork();
  const { w, second, until, alarms } = newWatch(t, { app: bus.app });
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('holding', at(EQUATOR, 20));
  w.execute({ id: 't1', type: 'test', channel: 'nmea2000' }, WHO);
  second(at(EQUATOR, 20));
  bus.take();
  bus.acknowledge(1);
  assert.equal(w.state().channels.nmea2000, 'ready');
  second(at(EQUATOR, 20));
  assert.deepEqual([bus.take(), alarms], [[['over', 1]], []]);
});

test('an alarm raised during a test of the NMEA 2000 displays takes its place; the displays turned off end it', (t) => {
  const bus = n2kNetwork();
  const { w, second, seconds, until } = newWatch(t, { app: bus.app });
  const ask = (id) => w.execute({ id, type: 'test', channel: 'nmea2000' }, WHO);
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('holding', at(EQUATOR, 20));
  seconds(9, at(EQUATOR, 45)); // outside: the drag's dwell under way
  assert.deepEqual(ask('t1'), APPLIED);
  until('dragging', at(EQUATOR, 45));
  assert.deepEqual(bus.take().slice(-3), [['alarm', 2], ['text', 2, 'Anchor dragging'], ['over', 1]]);
  assert.deepEqual(ask('t2'), refused('busy'), 'an alarm sounds');
  w.execute({ id: 'c2', type: 'weigh', watchId: 'id1' }, WHO);
  seconds(5);
  bus.take();
  assert.deepEqual(ask('t3'), APPLIED);
  second();
  assert.deepEqual(w.execute({ id: 's1', type: 'settings', nmea2000: { on: false } }, WHO), APPLIED);
  second();
  assert.deepEqual(bus.take(), [['alarm', 3], ['text', 3, 'Anchor Alarm test'], ['over', 3]]);
  assert.deepEqual(ask('t4'), refused('off'));
  w.execute({ id: 's2', type: 'settings', nmea2000: { on: true } }, WHO);
  assert.equal(w.state().channels.nmea2000, 'ready', 'the test not resumed');
  assert.deepEqual(newWatch(t).w.execute({ id: 't5', type: 'test', channel: 'nmea2000' }, WHO), refused('nmea2000_missing'), 'no NMEA 2000 connection');
});

test('an alarm raised and silenced between two seconds of a test of the NMEA 2000 displays: the test over too, and nothing out during the silence', (t) => {
  const bus = n2kNetwork();
  const stereo = recordingStereo();
  const { w, second } = newWatch(t, { app: bus.app, stereo });
  stereo.why = 'stereo_unreachable';
  assert.deepEqual(w.execute({ id: 't1', type: 'test', channel: 'nmea2000' }, WHO), APPLIED);
  second();
  w.execute({ id: 'c1', ...DROP }, WHO);
  const [{ id, sounding }] = w.state().anchor.incidents;
  assert.deepEqual(w.execute({ id: 's1', type: 'silence', incidents: [{ id, sounding }] }, WHO), APPLIED);
  bus.take();
  second();
  assert.deepEqual([bus.take(), w.state().channels.nmea2000], [[['over', 1]], 'ready']);
});

test('a stop: the alarm on the NMEA 2000 displays over, sent once, and no answer taken', (t) => {
  const bus = n2kNetwork();
  const { w, until, alarms } = newWatch(t, { app: bus.app });
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('dragging', at(EQUATOR, 45));
  bus.take();
  w.stop();
  assert.deepEqual(bus.take(), [['over', 1]]);
  const told = alarms.length;
  bus.acknowledge(1);
  w.tick();
  assert.deepEqual([bus.take(), alarms.length], [[], told]);
});

test('a save that fails: commands applied all the same, the fault shown, the watch judged on, saved again once it can be', (t) => {
  const { w, dir, until } = newWatch(t);
  w.store.save = () => {
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  };
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, WHO), APPLIED);
  assert.deepEqual(w.faults(), ['unsaved']);
  assert.deepEqual(w.statusSnapshot(), { armed: true, state: 'acquiring', faults: ['unsaved'] });
  assert.equal(fs.existsSync(stateFile(dir)), false);
  assert.equal(until('dragging', at(EQUATOR, 45)), 13, 'judged all the same');
  delete w.store.save;
  assert.deepEqual(w.execute({ id: 'c2', type: 'adjust', watchId: 'id1', revision: 1, radius: 60 }, WHO), APPLIED);
  assert.deepEqual(w.faults(), []);
  assert.equal(readState(dir).watch.radius, 60);
});

test('a save that fails is tried again every minute, with no change of the watch', (t) => {
  const { w, dir, debug, seconds } = newWatch(t);
  let tried = 0;
  w.store.save = () => {
    tried += 1;
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  };
  w.execute({ id: 'c1', ...DROP }, WHO);
  seconds(59, at(EQUATOR, 10));
  assert.equal(tried, 1);
  seconds(61, at(EQUATOR, 10));
  assert.equal(tried, 3);
  assert.deepEqual(w.faults(), ['unsaved']);
  delete w.store.save;
  seconds(59, at(EQUATOR, 10));
  assert.equal(fs.existsSync(stateFile(dir)), false);
  seconds(1, at(EQUATOR, 10));
  assert.deepEqual(w.faults(), []);
  assert.equal(readState(dir).watch.radius, 30);
  assert.deepEqual(debug.filter((line) => line.includes('saved')), [
    'the anchor watch could not be saved (ENOSPC: no space left on device): kept in memory, lost if Signal K restarts',
    'the anchor watch is saved again',
  ]);
  fs.rmSync(stateFile(dir));
  seconds(120, at(EQUATOR, 10));
  assert.equal(fs.existsSync(stateFile(dir)), false, 'saved: not written again');
});

test('a weigh whose save fails is saved as the watch stops: it is not back at the next start', (t) => {
  const { w, dir } = newWatch(t);
  w.execute({ id: 'c1', ...DROP }, WHO);
  w.store.save = () => {
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  };
  assert.deepEqual(w.execute({ id: 'c2', type: 'weigh', watchId: 'id1' }, WHO), APPLIED);
  assert.equal(readState(dir).watch.watchId, 'id1');
  delete w.store.save;
  w.stop();
  assert.equal(readState(dir).watch, null);
});

test('a state.json the disk does not give: the recovery shown, not armed, and the watch back at the next start', (t) => {
  const first = newWatch(t);
  first.w.execute({ id: 'c1', ...DROP }, WHO);
  first.w.stop();
  const { dir } = first;
  const read = fs.readFileSync;
  const disk = t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (file === stateFile(dir)) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
    return read.call(fs, file, ...rest);
  });
  const { w, debug } = newWatch(t, { dir });
  assert.deepEqual(w.statusSnapshot(), { armed: false, state: 'disarmed', faults: ['recovery_needed'] });
  assert.ok(debug.includes('the anchor watch on disk cannot be read (EIO: i/o error, read): left as it is, not armed'), debug.join('\n'));
  w.stop();
  disk.mock.restore();
  assert.deepEqual(fs.readdirSync(path.dirname(stateFile(dir))).filter((name) => name.startsWith('state.json')), ['state.json']);
  const again = newWatch(t, { dir });
  assert.equal(again.w.state().anchor.watchId, 'id1');
  assert.deepEqual(again.w.faults(), []);
});

test('a state.json that cannot be read: set aside, the recovery shown, not armed, until a drop', (t) => {
  const dir = tmpdir(t);
  fs.mkdirSync(path.join(dir, 'anchor-watch'));
  fs.writeFileSync(stateFile(dir), '{"v":1,"watch":');
  const { w } = newWatch(t, { dir });
  assert.equal(fs.readFileSync(`${stateFile(dir)}.corrupt`, 'utf8'), '{"v":1,"watch":');
  assert.equal(fs.existsSync(stateFile(dir)), false);
  assert.deepEqual(w.statusSnapshot(), { armed: false, state: 'disarmed', faults: ['recovery_needed'] });
  assert.equal(w.state().anchor, null);
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, WHO), APPLIED);
  assert.deepEqual(w.faults(), [], 'a new watch: the notice ends');
  assert.equal(readState(dir).watch.watchId, 'id1');
});

test('a state.json from a newer version, or whose watch cannot be: set aside the same way', (t) => {
  for (const data of [{ v: 2, watch: { anything: true } }, { v: 1, watch: { watchId: 'W1', revision: 1, radius: 30000, anchor: EQUATOR } }]) {
    const dir = tmpdir(t);
    fs.mkdirSync(path.join(dir, 'anchor-watch'));
    fs.writeFileSync(stateFile(dir), JSON.stringify(data));
    const { w } = newWatch(t, { dir });
    assert.deepEqual([w.state().anchor, w.faults()], [null, ['recovery_needed']]);
    assert.deepEqual(JSON.parse(fs.readFileSync(`${stateFile(dir)}.corrupt`, 'utf8')), data);
  }
});

test('a 70 s stall: the evidence is gone, so the next tick finds the position lost; the dwell starts again', (t) => {
  const { w, until, seconds, second, time, alarms } = newWatch(t);
  w.execute({ id: 'd3', ...DROP }, WHO);
  until('holding', at(EQUATOR, 10));
  seconds(5, at(EQUATOR, 45));
  time.advance(69000);
  assert.equal(w.clock.monoNow() - w.checkedMono, 69000);
  second(at(EQUATOR, 45));
  assert.equal(w.judge.state(), 'position_lost');
  assert.deepEqual(alarms.map((a) => [a.action, a.incident.kind]), [['raised', 'position_lost']]);
  second(at(EQUATOR, 45));
  second(at(EQUATOR, 45));
  assert.equal(w.judge.state(), 'holding', 'a median again: the loss has ended, the drag not yet');
  assert.deepEqual(alarms.map((a) => [a.action, a.incident.kind]), [['raised', 'position_lost'], ['cleared', 'position_lost']]);
  assert.equal(until('dragging', at(EQUATOR, 45)), 10);
});

test('its last check: moved by each tick that judges, not by one that fails; the tick told either way', (t) => {
  const { w, second, debug } = newWatch(t);
  let ticks = 0;
  w.on('tick', () => { ticks += 1; });
  second();
  const checked = w.checkedMono;
  assert.equal(checked, w.clock.monoNow());
  w.judge.tick = () => {
    throw new Error('broken');
  };
  second();
  assert.equal(w.checkedMono, checked);
  assert.ok(debug.some((line) => line.includes('judging failed (broken)')));
  delete w.judge.tick;
  second();
  assert.equal(w.checkedMono, w.clock.monoNow());
  assert.equal(ticks, 3);
});

test('the wall clock jumping an hour back changes no verdict', (t) => {
  const run = (jump) => {
    const { w, until, seconds, time } = newWatch(t);
    w.execute({ id: 'd4', ...DROP }, WHO);
    until('holding', at(EQUATOR, 10));
    seconds(4, at(EQUATOR, 45));
    if (jump) time.system -= 3600 * 1000;
    return until('dragging', at(EQUATOR, 45));
  };
  assert.equal(run(true), run(false));
});

test('settings: saved, shown, and refused out of range', (t) => {
  const { w, dir } = newWatch(t);
  assert.deepEqual(w.execute({ id: 's1', type: 'settings', stereo: { volume: 20 } }, WHO), APPLIED);
  assert.deepEqual(w.execute({ id: 's2', type: 'settings', nmea2000: { on: false } }, WHO), APPLIED);
  const settings = { stereo: { on: true, volume: 20 }, nmea2000: { on: false } };
  assert.deepEqual(readState(dir).settings, settings);
  assert.deepEqual(w.state().settings, settings);
  assert.deepEqual(w.execute({ id: 's3', type: 'settings', stereo: { volume: 25 } }, WHO), refused('out_of_range'));
  assert.deepEqual(w.execute({ id: 's4', type: 'settings', stereo: { on: false, volume: 'loud' } }, WHO), refused('invalid'));
  assert.deepEqual(w.execute({ id: 's5', type: 'settings', stereo: { volume: 18 }, nmea2000: { on: 'yes' } }, WHO), refused('invalid'));
  assert.deepEqual(w.settings, settings);
});

test('the boat: a fix under a minute old with its age, and the heading in degrees true from a reading under a minute old, nothing else', (t) => {
  const { w, second, time } = newWatch(t);
  assert.deepEqual(w.state().boat, {});
  w.readings.put('navigation.headingTrue', Math.PI / 2);
  w.readings.put('navigation.speedOverGround', 2);
  second({ lat: 12.345678949, lon: -45.678912351 });
  const position = { lat: 12.3456789, lon: -45.6789124 };
  assert.deepEqual(w.state().boat, { position, fixAge: 0, heading: 90 });
  time.advance(1999);
  assert.equal(w.state().boat.fixAge, 1, 'whole seconds');
  time.advance(57001);
  assert.deepEqual(w.state().boat, { position, fixAge: 59, heading: 90 }, 'the heading a minute old, the fix 59 s');
  time.advance(1001);
  assert.deepEqual(w.state().boat, {}, 'over a minute old: left out');
  w.readings.put('navigation.headingTrue', (359.96 * Math.PI) / 180);
  assert.deepEqual(w.state().boat, { heading: 0 }, 'at least 0 and under 360');
  w.readings.put('navigation.headingTrue', -Math.PI / 2);
  assert.deepEqual(w.state().boat, { heading: 270 });
  w.readings.put('navigation.headingTrue', null);
  w.readings.put('navigation.headingMagnetic', 1);
  w.readings.put('navigation.magneticVariation', -0.1);
  assert.equal(w.state().boat.heading, 51.6, 'magnetic, with the variation');
});

test('the boat: her latest usable fix, kept through fixes that do not qualify until it is a minute old', (t) => {
  const { w, second, time } = newWatch(t);
  const fix = (position, quality) => {
    time.advance(1000);
    w.onDelta(n2kFix(A, position, quality));
    w.tick();
  };
  second(EQUATOR);
  fix(at(EQUATOR, 500), { satellites: 2 });
  assert.deepEqual(w.state().boat, { position: EQUATOR, fixAge: 1 }, 'a jump on 2 satellites: not shown');
  for (let s = 2; s < 60; s++) fix(at(EQUATOR, 20), { method: 'no GPS' });
  assert.deepEqual(w.state().boat, { position: EQUATOR, fixAge: 59 }, 'fixes with no GPS: the usable one, 59 s old');
  time.advance(1001);
  assert.deepEqual(w.state().boat, {}, 'over a minute old: left out');
});

test('the boat: a magnetic heading, Signal K having no variation, made true with the World Magnetic Model at her latest fix, however old: west, less than the magnetic', async (t) => {
  const { w, second, seconds, send } = subscribed(t, { wall0: MID_2027 });
  await send({ [MAGNETIC]: 100 * DEG });
  assert.deepEqual(w.state().boat, {}, 'no fix yet: no heading');
  second(WEST);
  assert.deepEqual(w.state().boat, { position: WEST, fixAge: 0, heading: 82.5 }, '100° less 17.49° west');
  await send({ [AWS]: 5, [AWA]: 30 * DEG });
  assert.deepEqual(w.state().wind, { speed: 5, direction: 112.5, max: 5, age: 0 }, 'where the wind comes from, by that heading');
  seconds(61);
  assert.deepEqual(w.state().boat, {}, 'the heading over a minute old');
  await send({ [MAGNETIC]: 100 * DEG });
  assert.deepEqual(w.state().boat, { heading: 82.5 }, 'her fix over a minute old');
  await send({ 'navigation.magneticVariation': 2 * DEG });
  assert.equal(w.state().boat.heading, 102, 'Signal K\'s variation first');
});

test('the boat: the World Magnetic Model taken for the date of the GNSS time from the receiver followed, not of a system clock that is off', async (t) => {
  const { w, send, second } = subscribed(t, { wall0: Date.UTC(2020, 0, 1) });
  await send({ [MAGNETIC]: 100 * DEG });
  second(WEST);
  assert.equal(w.state().boat.heading, 82.9, 'a system clock still in 2020: the model for 2025.0, its first date');
  const fix = n2kFix(A, WEST);
  fix.updates[0].values.push({ path: 'navigation.datetime', value: new Date(MID_2027).toISOString() });
  w.onDelta(fix);
  assert.equal(w.state().boat.heading, 82.5, 'the GNSS time: mid-2027, 17.49° west');
});

test('the depth: below the keel and below the transducer, each from a reading at most a minute old; metres to 2 decimals', async (t) => {
  const { w, send, time } = subscribed(t);
  assert.equal(w.state().depth, undefined, 'no reading: no depth');
  await send({ [TRANSDUCER]: 2.646 });
  assert.deepEqual(w.state().depth, { belowTransducer: 2.65 }, 'a sounder that gives no depth below the keel');
  assert.deepEqual(Object.keys(w.state()), ['type', 'anchor', 'channels', 'boat', 'depth', 'settings']);
  await send({ [TRANSDUCER]: 2.64, [KEEL]: 1.1400000000000001 });
  assert.deepEqual(w.state().depth, { belowKeel: 1.14, belowTransducer: 2.64 });
  time.advance(30000);
  await send({ [TRANSDUCER]: 2.7 });
  time.advance(30000);
  assert.deepEqual(w.state().depth, { belowKeel: 1.14, belowTransducer: 2.7 }, 'below the keel, a minute old');
  time.advance(1);
  assert.deepEqual(w.state().depth, { belowTransducer: 2.7 }, 'below the keel, over a minute old: left out');
  await send({ [KEEL]: 1.2 });
  time.advance(30000);
  assert.deepEqual(w.state().depth, { belowKeel: 1.2 }, 'below the transducer, over a minute old: left out');
  time.advance(30001);
  assert.equal(w.state().depth, undefined, 'both over a minute old: no depth');
});

test('the depth: a keel in the mud is at 0, not left out, as the app would show the water below the transducer', async (t) => {
  const { w, send } = subscribed(t);
  await send({ [TRANSDUCER]: 1.4, [KEEL]: -0.1 });
  assert.deepEqual(w.state().depth, { belowKeel: 0, belowTransducer: 1.4 });
  await send({ [TRANSDUCER]: -0.1 });
  assert.deepEqual(w.state().depth, { belowKeel: 0, belowTransducer: 0 }, 'nor any depth told below 0');
});

test('the depth: a sounder that finds no bottom, sending none or 999 m and more, leaves the last one until it is over a minute old', async (t) => {
  const { w, send, time } = subscribed(t);
  for (const none of [null, NaN, 999, 42949672.93]) {
    await send({ [KEEL]: 1.5, [TRANSDUCER]: 3 });
    time.advance(60000);
    await send({ [KEEL]: none, [TRANSDUCER]: none });
    assert.deepEqual(w.state().depth, { belowKeel: 1.5, belowTransducer: 3 }, `${none}, for a moment`);
    time.advance(1);
    assert.equal(w.state().depth, undefined, `${none}, for over a minute`);
  }
  await send({ [TRANSDUCER]: 998.99 });
  assert.deepEqual(w.state().depth, { belowTransducer: 998.99 });
});

test('the depth: one replayed as the watch subscribes has no age, so it is not told', async (t) => {
  const { w, send } = subscribed(t, { replay: [readingsDelta({ [KEEL]: 1.5 })] });
  assert.equal(w.state().depth, undefined);
  await send({ [KEEL]: 1.6 });
  assert.deepEqual(w.state().depth, { belowKeel: 1.6 });
});

test('the wind: none without a reading; at rest, the apparent wind, coming from her heading turned by its angle; m/s to 1 decimal, degrees true under 360', async (t) => {
  const { w, send, time } = subscribed(t);
  assert.equal(w.state().wind, undefined, 'no reading: no wind');
  await send({ [HEADING]: 200 * DEG, [SOG]: 0 });
  assert.equal(w.state().wind, undefined, 'no wind reading: no wind');
  await send({ [AWS]: 6.44, [AWA]: 15 * DEG });
  assert.deepEqual(w.state().wind, { speed: 6.4, direction: 215, max: 6.4, age: 0 });
  assert.deepEqual(Object.keys(w.state()), ['type', 'anchor', 'channels', 'boat', 'wind', 'settings']);
  time.advance(10000);
  await send({ [AWS]: 5, [AWA]: -40 * DEG });
  assert.deepEqual(w.state().wind, { speed: 5, direction: 160, max: 6.4, age: 0 }, 'off her port bow');
  time.advance(10000);
  await send({ [HEADING]: 350 * DEG });
  await send({ [AWS]: 5, [AWA]: 15 * DEG });
  assert.deepEqual(w.state().wind, { speed: 5, direction: 5, max: 6.4, age: 0 }, 'past north');
  time.advance(10000);
  await send({ [AWS]: 5, [AWA]: 9.96 * DEG });
  assert.equal(w.state().wind.direction, 0, 'under 360');
});

test('the wind: its speed and where it comes from, the means of its readings in the last 10 s, each counted as it arrives, between ticks too', async (t) => {
  const { w, send, time, second } = subscribed(t);
  await send({ [HEADING]: 180 * DEG });
  for (const [speed, angle] of [[4, 10], [5, 20], [6, 30], [9, 40]]) {
    time.advance(200);
    await send({ [AWS]: speed, [AWA]: angle * DEG });
  }
  second();
  assert.deepEqual(w.state().wind, { speed: 6, direction: 205, max: 9, age: 1 }, 'four readings between two ticks, the last a second before');
  await send({ [AWS]: 1, [AWA]: 25 * DEG });
  assert.deepEqual(w.state().wind, { speed: 5, direction: 205, max: 9, age: 0 }, 'a fifth, in a second of its own: each reading counts the same');
  await send({ [HEADING]: 300 * DEG });
  assert.deepEqual(w.state().wind, { speed: 5, direction: 205, max: 9, age: 0 }, 'her heading since: each reading turned true with hers at the time');
});

test('the wind: a reading 10 s old drops out of its means; with none left, no speed and no direction, its highest kept', async (t) => {
  const { w, send, time } = subscribed(t);
  await send({ [HEADING]: 90 * DEG });
  await send({ [AWS]: 2, [AWA]: 0 });
  time.advance(5000);
  await send({ [AWS]: 4, [AWA]: 90 * DEG });
  assert.deepEqual(w.state().wind, { speed: 3, direction: 135, max: 4, age: 0 });
  time.advance(4999);
  assert.deepEqual(w.state().wind, { speed: 3, direction: 135, max: 4, age: 4 }, 'the first 9.999 s old');
  time.advance(1);
  assert.deepEqual(w.state().wind, { speed: 4, direction: 180, max: 4, age: 5 }, 'the first 10 s old: out');
  time.advance(5000);
  assert.deepEqual(w.state().wind, { max: 4, age: 10 }, 'none in the last 10 s');
});

test('the wind: where it comes from, the mean of its readings\' directions alone, not weighted by their speeds: 350° and 10° make 0°, not 180°; opposite ones cancel, and make none', async (t) => {
  const { w, send, time } = subscribed(t);
  await send({ [HEADING]: 0 });
  await send({ [AWS]: 3, [AWA]: -10 * DEG });
  await send({ [AWS]: 9, [AWA]: 10 * DEG });
  assert.deepEqual(w.state().wind, { speed: 6, direction: 0, max: 9, age: 0 }, '350° at 3 m/s and 10° at 9 m/s');
  time.advance(10000);
  await send({ [AWS]: 5, [AWA]: 0 });
  await send({ [AWS]: 7, [AWA]: Math.PI });
  assert.deepEqual(w.state().wind, { speed: 6, max: 9, age: 0 }, '0° and 180°: none');
  await send({ [AWS]: 6, [AWA]: 90 * DEG });
  assert.deepEqual(w.state().wind, { speed: 6, direction: 90, max: 9, age: 0 }, 'with a third, at 90°: 90°');
  time.advance(10000);
  for (const angle of [0, 120, 240]) await send({ [AWS]: 6, [AWA]: angle * DEG });
  assert.deepEqual(w.state().wind, { speed: 6, max: 9, age: 0 }, 'three 120° apart: none');
});

test('the wind: motoring into still air, a speed of 0 and no direction; under way, worked out along her bow with her speed over ground at most 10 s old, else 0', async (t) => {
  const { w, send, time } = subscribed(t);
  await send({ [HEADING]: 90 * DEG, [SOG]: 3 });
  await send({ [AWS]: 3, [AWA]: 0 });
  assert.deepEqual(w.state().wind, { speed: 0, max: 0, age: 0 }, 'only the wind of her own way');
  await send({ [AWS]: 3 * Math.SQRT2, [AWA]: 45 * DEG });
  assert.deepEqual(w.state().wind, { speed: 1.5, direction: 180, max: 3, age: 0 }, '3 m/s on her starboard beam, felt 45° off her bow; the still air, from nowhere, no direction');
  time.advance(10000);
  await send({ [AWS]: 3 * Math.SQRT2, [AWA]: 45 * DEG });
  assert.deepEqual(w.state().wind, { speed: 3, direction: 180, max: 3, age: 0 }, 'her speed over ground 10 s old');
  await send({ [SOG]: 3 });
  time.advance(10001);
  await send({ [AWS]: 3 * Math.SQRT2, [AWA]: 45 * DEG });
  assert.deepEqual(w.state().wind, { speed: 4.2, direction: 135, max: 4.2, age: 0 }, 'over 10 s old: 0');
});

test('the wind: Signal K\'s true wind speed and direction first, each on its own, while under 10 s old, the apparent wind then no reading of either; a speed told as 0 has no direction', async (t) => {
  const { w, send, time } = subscribed(t);
  await send({ [HEADING]: 200 * DEG, [SOG]: 0, [AWS]: 6, [AWA]: 10 * DEG });
  assert.deepEqual(w.state().wind, { speed: 6, direction: 210, max: 6, age: 0 });
  time.advance(10000);
  await send({ [TWS]: 7.26 });
  await send({ [AWS]: 9, [AWA]: 10 * DEG });
  assert.deepEqual(w.state().wind, { speed: 7.3, direction: 210, max: 7.3, age: 0 }, 'the speed Signal K\'s, the direction from the apparent wind');
  await send({ [TWD]: 300 * DEG });
  await send({ [AWS]: 9, [AWA]: 60 * DEG });
  assert.deepEqual(w.state().wind, { speed: 7.3, direction: 255, max: 7.3, age: 0 }, 'and then the direction Signal K\'s too');
  time.advance(9000);
  await send({ [AWS]: 9, [AWA]: 60 * DEG });
  assert.deepEqual(w.state().wind, { speed: 7.3, direction: 255, max: 7.3, age: 0 }, 'Signal K\'s 9 s old: still theirs, the apparent wind heard now');
  time.advance(1001);
  await send({ [AWS]: 6, [AWA]: 10 * DEG });
  assert.deepEqual(w.state().wind, { speed: 6, direction: 210, max: 7.3, age: 0 }, 'Signal K\'s over 10 s old: from the apparent wind');
  await send({ [TWS]: -1 });
  await send({ [AWS]: 8, [AWA]: 10 * DEG });
  assert.deepEqual(w.state().wind, { speed: 7, direction: 210, max: 8, age: 0 }, 'a true wind speed under 0: none, the apparent wind\'s counting');
  time.advance(10000);
  await send({ [TWS]: 0.04, [TWD]: 90 * DEG });
  assert.deepEqual(w.state().wind, { speed: 0, max: 8, age: 0 }, 'under 0.05 m/s');
});

test('the wind: no direction without her heading, from a reading under a minute old, or Signal K\'s true wind direction; no reading from a speed with its angle over 10 s old', async (t) => {
  const { w, send, time } = subscribed(t);
  await send({ [AWS]: 8, [AWA]: 30 * DEG });
  assert.deepEqual(w.state().wind, { speed: 8, max: 8, age: 0 }, 'no heading: no direction');
  await send({ [TWD]: 45 * DEG });
  assert.deepEqual(w.state().wind, { speed: 8, direction: 45, max: 8, age: 0 }, 'Signal K\'s direction, without her heading');
  time.advance(10001);
  await send({ [AWS]: 9 });
  assert.deepEqual(w.state().wind, { max: 8, age: 0 }, 'a speed with its angle over 10 s old: no reading, though the wind is heard');
  await send({ [HEADING]: 90 * DEG });
  time.advance(50000);
  await send({ [AWS]: 8, [AWA]: 30 * DEG });
  assert.deepEqual(w.state().wind, { speed: 8, direction: 120, max: 8, age: 0 }, 'her heading 50 s old');
  time.advance(10001);
  await send({ [AWS]: 8, [AWA]: 30 * DEG });
  assert.deepEqual(w.state().wind, { speed: 8, max: 8, age: 0 }, 'over a minute old: no direction');
});

test('the wind: readings replayed as the watch subscribes have no age, so they are never fresh, and never count toward its means or its highest', async (t) => {
  const replay = [readingsDelta({ [TWS]: 20, [AWS]: 20, [AWA]: 0, [SOG]: 0, [HEADING]: 0 })];
  const { w, send } = subscribed(t, { replay });
  assert.deepEqual(w.readings.get(TWS), { value: 20, age: null }, 'taken, with no age');
  assert.equal(w.state().wind, undefined);
  await send({ [AWA]: 10 * DEG });
  assert.equal(w.state().wind, undefined, 'a fresh angle, with a replayed speed: none');
  await send({ [AWS]: 5 });
  assert.deepEqual(w.state().wind, { speed: 5, max: 5, age: 0 }, 'the replayed 20 m/s never counted, nor the replayed heading');
});

test('the wind\'s highest: the strongest single reading as each arrives, shown at once, its mean barely moved; kept 59 minutes at least, never an hour; none in an hour, no wind', async (t) => {
  const { w, send, time, second } = subscribed(t);
  let gust;
  for (let i = 0; i < 50; i++) {
    time.advance(100);
    if (i === 37) gust = time.mono;
    await send({ [AWS]: i === 37 ? 12.34 : 5, [AWA]: 0 });
  }
  second();
  assert.deepEqual(w.state().wind, { speed: 5.1, max: 12.3, age: 1 }, 'one gust among 50 readings, 10 a second');
  time.advance(gust + 30 * MINUTE - time.mono);
  await send({ [AWS]: 4, [AWA]: 0 });
  const later = time.mono;
  time.advance(gust + 59 * MINUTE - time.mono);
  assert.deepEqual(w.state().wind, { max: 12.3, age: 29 * 60 }, 'the gust 59 minutes old, the latest reading 29');
  time.advance(MINUTE);
  assert.deepEqual(w.state().wind, { max: 4, age: 30 * 60 }, 'an hour old: forgotten');
  time.advance(later + 60 * MINUTE - time.mono);
  assert.equal(w.state().wind, undefined, 'no reading in the last hour');
  for (let i = 0; i < 3 * 360; i++) {
    time.advance(10000);
    await send({ [AWS]: i % 7, [AWA]: 0 });
  }
  assert.equal(w.wind._minutes.length, 60, 'three hours of readings: the highest of each of the last 60 minutes');
  assert.equal(w.state().wind.max, 6);
});

test('the wind\'s age: whole seconds since the latest value of the true or apparent wind, whether or not it made a reading; under an hour while there is wind', async (t) => {
  const { w, send, time } = subscribed(t);
  await send({ [HEADING]: 200 * DEG, [SOG]: 0, [AWS]: 6, [AWA]: 10 * DEG });
  assert.equal(w.state().wind.age, 0);
  time.advance(4999);
  assert.equal(w.state().wind.age, 4, 'whole seconds');
  await send({ [HEADING]: 210 * DEG, [SOG]: 0 });
  assert.equal(w.state().wind.age, 4, 'not her heading, nor her speed');
  await send({ [TWS]: 7 });
  assert.equal(w.state().wind.age, 0, 'Signal K\'s true wind speed');
  time.advance(3000);
  assert.equal(w.state().wind.age, 3);
  await send({ [TWD]: 300 * DEG });
  assert.equal(w.state().wind.age, 0, 'its direction');
  const reading = time.mono;
  time.advance(30000);
  await send({ [AWS]: 9 });
  assert.deepEqual(w.state().wind, { max: 7, age: 0 }, 'the apparent wind\'s speed, its angle over 10 s old: no reading, though heard');
  time.advance(reading + 59 * MINUTE - time.mono);
  assert.deepEqual(w.state().wind, { max: 7, age: 59 * 60 - 30 });
  time.advance(MINUTE);
  assert.equal(w.state().wind, undefined, 'no reading in the last hour: no wind, and no age');
});

test('the wind: a source of 1,000 readings a second, for 20 s: its means and highest as ever, kept in the sums of 10 seconds and a highest a minute', async (t) => {
  const { w, send, time } = subscribed(t);
  await send({ [HEADING]: 0 });
  for (let i = 0; i < 20000; i++) {
    time.advance(1);
    await send(i % 2 ? { [AWS]: 6, [AWA]: 10 * DEG } : { [AWS]: 4, [AWA]: -10 * DEG });
  }
  assert.deepEqual(w.state().wind, { speed: 5, direction: 0, max: 6, age: 0 });
  assert.equal(w.wind._seconds.length, 10, 'the sums of the last 10 seconds');
  assert.equal(w.wind._minutes.length, 1);
});

test('the wind, each value of an update handed over as a delta of its own, as Signal K does: a reading an update once its values are all in, its speed with its own angle; turning under way, no false gust', async (t) => {
  const { w, send } = subscribed(t);
  const readings = () => w.wind._seconds.reduce((n, s) => n + s.speeds, 0);
  await send({ [HEADING]: 180 * DEG, [SOG]: 3 });
  await send({ [AWS]: 2, [AWA]: 180 * DEG });
  assert.deepEqual(w.state().wind, { speed: 5, direction: 0, max: 5, age: 0 }, 'running at 3 m/s before 5 m/s from the north: 2 m/s from astern');
  await send({ [HEADING]: 0 });
  await send({ [AWS]: 8, [AWA]: 0 });
  assert.deepEqual(w.state().wind, { speed: 5, direction: 0, max: 5, age: 0 }, 'turned into it: 8 m/s from ahead, never 8 m/s with the angle before, 11 m/s');
  assert.equal(readings(), 2, 'a reading a frame, not one a value');
});

test('the wind: frames handed over in one go, as a gateway\'s chunk of data brings them, a reading each, so a gust in an earlier one counts; a frame on its own, its speed and angle each a delta, one reading', async (t) => {
  const { w, signalk } = subscribed(t);
  const readings = () => w.wind._seconds.reduce((n, s) => n + s.speeds, 0);
  signalk.pushDelta(readingsDelta({ [HEADING]: 0 }));
  for (const speed of [5, 14, 5.2]) signalk.pushDelta(readingsDelta({ [AWS]: speed, [AWA]: 30 * DEG }));
  await settled();
  assert.equal(readings(), 3, 'three frames in one go');
  assert.deepEqual(w.state().wind, { speed: 8.1, direction: 30, max: 14, age: 0 }, 'the gust in the second');
  signalk.pushDelta(readingsDelta({ [AWS]: 7.8, [AWA]: 30 * DEG }));
  await settled();
  assert.equal(readings(), 4, 'a frame on its own');
  assert.deepEqual(w.state().wind, { speed: 8, direction: 30, max: 14, age: 0 });
});

test('the wind: frames under way handed over in one go, each its angle first: each speed with its own angle, so no false gust', async (t) => {
  const { w, signalk } = subscribed(t);
  signalk.pushDelta(readingsDelta({ [HEADING]: 0, [SOG]: 3 }));
  for (const [angle, speed] of [[0, 8], [180, 2], [0, 8]]) signalk.pushDelta(readingsDelta({ [AWA]: angle * DEG, [AWS]: speed }));
  await settled();
  assert.deepEqual(w.state().wind, { speed: 5, direction: 0, max: 5, age: 0 }, '5 m/s from ahead, from astern, from ahead: never 11 m/s, nor 1');
});

test('the wind: a true wind another plugin works out, handed over in the middle of a frame as its speed comes: the frame not torn', async (t) => {
  const { w, send, signalk } = subscribed(t);
  let derived = null; // what the other plugin hands Signal K as the next apparent wind speed comes
  signalk.subscriptionmanager.subscribe({ context: 'vessels.self', subscribe: [{ path: AWS, policy: 'instant' }] }, [], () => {}, () => {
    const values = derived;
    derived = null;
    if (values) signalk.pushDelta(readingsDelta(values));
  });
  await send({ [HEADING]: 180 * DEG, [SOG]: 3 });
  await send({ [AWS]: 2, [AWA]: 180 * DEG });
  await send({ [HEADING]: 0 });
  derived = { [TWS]: 5, [TWD]: 0 };
  await send({ [AWS]: 8, [AWA]: 0 });
  assert.deepEqual(w.state().wind, { speed: 5, direction: 0, max: 5, age: 0 }, 'never 8 m/s with the angle before, 11 m/s');
});

test('the wind: with Signal K\'s true wind speed but not its direction, none from an apparent wind worked out as still', async (t) => {
  const { w, send } = subscribed(t);
  await send({ [HEADING]: 90 * DEG, [SOG]: 3, [TWS]: 4 });
  await send({ [AWS]: 3, [AWA]: 0 });
  assert.deepEqual(w.state().wind, { speed: 4, max: 4, age: 0 }, 'motoring at 3 m/s into 3 m/s from ahead: from nowhere');
  await send({ [AWS]: 3 * Math.SQRT2, [AWA]: 45 * DEG });
  assert.deepEqual(w.state().wind, { speed: 4, direction: 180, max: 4, age: 0 }, 'once it blows from her beam');
});

test('the wind: its speed never told above its highest, though the mean of identical readings can come out a hair above them; and its highest the readings\' alone, so never stepping down as a mean leaves', async (t) => {
  const { w, send, time } = subscribed(t);
  const each = Math.hypot(1.05 * Math.cos(10 * DEG), 1.05 * Math.sin(10 * DEG));
  assert.equal(each, 1.0499999999999998, 'each reading, worked out from the apparent wind');
  assert.equal(Array(10).fill(each).reduce((sum, speed) => sum + speed) / 10, 1.05, 'ten of them, their mean as worked out');
  for (let i = 0; i < 10; i++) await send({ [AWS]: 1.05, [AWA]: 10 * DEG });
  assert.deepEqual(w.state().wind, { speed: 1, max: 1, age: 0 }, 'their mean no higher than they are');
  time.advance(10000);
  assert.deepEqual(w.state().wind, { max: 1, age: 10 }, 'gone from the last 10 s');
  await send({ [AWS]: 1, [AWA]: 10 * DEG });
  time.advance(5000);
  for (let i = 0; i < 10; i++) await send({ [AWS]: 1.05, [AWA]: 10 * DEG });
  assert.deepEqual(w.state().wind, { speed: 1, max: 1, age: 0 }, 'a lower reading, then the same ten');
  time.advance(5000);
  assert.deepEqual(w.state().wind, { speed: 1, max: 1, age: 5 }, 'the lower reading gone, none since: their mean no higher than they are');
  time.advance(5000);
  assert.deepEqual(w.state().wind, { max: 1, age: 10 });
});

test('the wind: Signal K\'s true wind direction no reading while its true wind speed is 0, as many send north in a dead calm', async (t) => {
  const { w, send } = subscribed(t);
  await send({ [TWS]: 4, [TWD]: 90 * DEG });
  await send({ [TWS]: 0, [TWD]: 0 });
  assert.deepEqual(w.state().wind, { speed: 2, direction: 90, max: 4, age: 0 }, 'the calm\'s north left out: 90°, not 45°');
  await send({ [TWD]: 0 });
  assert.deepEqual(w.state().wind, { speed: 2, direction: 90, max: 4, age: 0 }, 'nor one on its own while the speed is 0');
  await send({ [TWS]: 2, [TWD]: 180 * DEG });
  assert.deepEqual(w.state().wind, { speed: 2, direction: 135, max: 4, age: 0 }, 'a puff: counted');
});

test('the wind: nothing taken once the watch stops, not even a reading due from the go it stops in', async (t) => {
  const { w, send, signalk, time } = subscribed(t);
  await send({ [AWS]: 5, [AWA]: 0 });
  signalk.pushDelta(readingsDelta({ [AWS]: 9, [AWA]: 0 }));
  w.stop();
  await settled();
  assert.equal(w.wind.max(time.mono), 5, 'the reading due as it stopped: never heard');
  signalk.subscriptions[0].callback(readingsDelta({ [AWS]: 12 }));
  await settled();
  assert.equal(w.readings.get(AWS).value, 9, 'a delta handed over after it stopped: not taken');
});

test('the track: a point each 10 s from a 1 Hz GPS, with or without a watch on; never the same fix twice; none without a usable fix', (t) => {
  const { w, time, second, seconds } = newWatch(t);
  const ages = () => w.trackMessage().points.map(([age]) => age);
  assert.deepEqual(w.trackMessage(), { type: 'track', points: [] });
  for (let s = 0; s <= 30; s++) second(at(EQUATOR, s));
  assert.deepEqual(ages(), [30, 20, 10, 0], 'the fixes at 0, 10, 20 and 30 s');
  seconds(25);
  assert.deepEqual(ages(), [55, 45, 35, 25], 'the GPS silent: its last fix not taken again');
  for (let s = 0; s < 25; s++) {
    time.advance(1000);
    w.onDelta(n2kFix(A, at(EQUATOR, 5), { method: 'no GPS' }));
    w.tick();
  }
  assert.deepEqual(ages(), [80, 70, 60, 50], 'fixes that do not qualify: none taken');
  second(at(EQUATOR, 5));
  assert.deepEqual(ages(), [81, 71, 61, 51, 0], 'a usable fix again: taken at once');
  w.execute({ id: 'c1', ...DROP }, WHO);
  seconds(10, at(EQUATOR, 5));
  assert.deepEqual(ages(), [91, 81, 71, 61, 10, 0], 'with a watch on');
});

test('the track: the points of the last 24 hours, 8,640 at most, the oldest dropped first', (t) => {
  const { w, time, second } = newWatch(t);
  const ages = () => w.trackMessage().points.map(([age]) => age);
  for (let i = 0; i < 8646; i++) {
    time.advance(9000);
    second(EQUATOR);
  }
  let points = ages();
  assert.deepEqual([points.length, points[0], points.at(-1)], [8640, 86390, 0], 'a fix each 10 s for a day and a minute: the last day\'s');
  time.advance(3600 * 1000);
  points = ages();
  assert.deepEqual([points.length, points[0], points.at(-1)], [8280, 86390, 3600], 'an hour without GPS: the points a day old dropped');
  time.advance(82799999);
  assert.deepEqual(ages(), [86399], 'the newest, a millisecond short of a day');
  time.advance(1);
  w.tick();
  assert.deepEqual(ages(), [], 'a day old: dropped, and its fix not taken again');
  second(EQUATOR);
  assert.deepEqual(ages(), [0]);
});

test('the boats nearby: read at the first tick, then every 30 s, after the tick, around the fix followed however old, a watch on or not; never once stopped', (t) => {
  const vessels = {};
  let reads = 0;
  const getPath = (p) => {
    if (p !== 'vessels') return undefined;
    reads += 1;
    return vessels;
  };
  const { w, time, second, seconds } = newWatch(t, { app: { getPath }, ownMmsi: () => 244000001 });
  const events = [];
  for (const event of ['tick', 'nearby']) w.on(event, () => events.push(event));
  const report = (mmsi, position) => {
    const timestamp = new Date(time.system).toISOString();
    vessels[mmsi] = { mmsi, navigation: { position: { value: { latitude: position.lat, longitude: position.lon }, timestamp } } };
  };
  const boats = () => w.nearbyMessage().boats.map((b) => [b.mmsi, b.age]);
  report('239000001', at(EQUATOR, 120));
  report('244000001', at(EQUATOR, 10)); // her own AIS
  second();
  assert.deepEqual([reads, events, boats()], [1, ['tick', 'nearby'], []], 'no fix of her own yet: none');
  seconds(28);
  second(EQUATOR);
  assert.deepEqual([reads, events.filter((e) => e === 'nearby').length, boats()], [1, 1, []], 'a fix now, but not read again before 30 s');
  second(EQUATOR);
  assert.deepEqual([reads, events.slice(-2), boats()], [2, ['tick', 'nearby'], [[239000001, 31]]], 'her own MMSI left out');
  w.execute({ id: 'c1', ...DROP }, WHO);
  seconds(600);
  assert.deepEqual([reads, boats()], [22, [[239000001, 631]]], 'with a watch on, around her last fix, 10 minutes old');
  w.stop();
  const emitted = events.length;
  time.advance(60 * 1000);
  w.tick();
  assert.deepEqual([reads, events.length], [22, emitted], 'stopped: nothing read, nothing told');
});

test('the boats nearby: a tree that cannot be read is logged, and the boats are told all the same', (t) => {
  const getPath = () => {
    throw new Error('no tree');
  };
  const { w, second, debug } = newWatch(t, { app: { getPath } });
  let told = 0;
  w.on('nearby', () => { told += 1; });
  second(EQUATOR);
  assert.equal(told, 1);
  assert.ok(debug.includes('anchor watch: the boats nearby could not be read (no tree)'));
  assert.deepEqual(w.nearbyMessage(), { type: 'nearby', boats: [] });
  assert.notEqual(w.checkedMono, null, 'judged as ever');
});

test('listeners that throw: the stereo still told, the other listeners still called, and nothing thrown out of a tick or a command', (t) => {
  const stereo = recordingStereo();
  const { w, until, debug } = newWatch(t, { stereo });
  const fail = () => {
    throw new Error('listener');
  };
  const alarms = [];
  w.on('alarm', fail);
  w.on('alarm', (a) => alarms.push(a.action));
  for (const event of ['tick', 'status']) w.on(event, fail);
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, WHO), APPLIED);
  until('holding', at(EQUATOR, 20));
  until('dragging', at(EQUATOR, 45));
  assert.deepEqual(stereo.calls, [['take', STEREO]]);
  assert.deepEqual(alarms, ['raised']);
  assert.ok(debug.some((line) => line.includes("'alarm' listener failed")));
});

test('every command: an Id, else invalid and nothing kept; a type it knows, else unsupported; no deadline; busy unless running', (t) => {
  const { clock } = controlledClock();
  const idle = new Watch({ app: { selfContext: SELF }, clock, dir: path.join(tmpdir(t), 'anchor-watch'), autoTick: false });
  assert.deepEqual(idle.execute({ id: 'c1', ...DROP }, WHO), refused('busy'), 'not started');

  const { w } = newWatch(t);
  for (const id of [undefined, null, '', 'x'.repeat(65), 'é', 7, {}]) {
    assert.deepEqual(w.execute({ ...DROP, id }, WHO), refused('invalid'), JSON.stringify(id));
  }
  for (const command of [null, 'drop', [DROP], 7]) assert.deepEqual(w.execute(command, WHO), refused('invalid'));
  assert.equal(w.armed, false, 'nothing ran');
  assert.equal(w.results.size, 0, 'nothing kept');
  assert.deepEqual(w.execute({ id: 'u1', type: 'anchor.set', radius: 30 }, WHO), refused('unsupported'));
  assert.deepEqual(w.execute({ id: 'u1', ...DROP }, WHO), refused('unsupported'), 'the same id: the same answer');
  assert.deepEqual(w.execute({ id: 'c1', ...DROP, deadline: 0 }, WHO), APPLIED, 'no deadline');
  w.stop();
  assert.deepEqual(w.execute({ id: 'c2', type: 'weigh', watchId: 'id1' }, WHO), refused('busy'));
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, WHO), refused('busy'), 'stopped');
});

test('the wall time: navigation.datetime from the receiver followed, not another\'s, else the session clock\'s', (t) => {
  const { w, time, clock } = newWatch(t);
  const YEAR = 365 * 86400000;
  const iso = (ms) => new Date(ms).toISOString();
  const datetime = (source, ms) => ({ context: SELF, updates: [{ $source: source, values: [{ path: 'navigation.datetime', value: iso(ms) }] }] });
  const fix = n2kFix(A, EQUATOR);
  fix.updates[0].values.push({ path: 'navigation.datetime', value: iso(time.system + YEAR) });
  w.onDelta(fix);
  assert.equal(w.fixes.current, A);
  assert.equal(w.clock.wallNow(), time.system + YEAR, 'with the fix that has its receiver followed');
  clock.noteGnss(iso(time.system - YEAR));
  w.onDelta(datetime(B, time.system - 2 * YEAR));
  assert.equal(w.clock.wallNow(), time.system + YEAR, 'the session clock and another receiver left out');
  assert.equal(clock.wallNow(), time.system - YEAR, 'the session clock as it was');
  time.advance(GNSS_CURRENT_MS + 1000);
  clock.noteGnss(iso(time.system - YEAR));
  assert.equal(w.clock.wallNow(), time.system - YEAR, 'the session clock\'s once the receiver\'s is not current');
});
