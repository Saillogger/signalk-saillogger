'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Watch } = require('../lib/anchor/watch');
const { GNSS_CURRENT_MS } = require('../lib/clock');
const { controlledClock, BASE } = require('./helpers/fakes');
const { tmpdir } = require('./helpers/tmp');
const { SELF, EQUATOR, at, n2kFix } = require('./helpers/anchor');

const A = 'can0.receiver-a';
const B = 'can0.receiver-b';
const DROP = { command: 'anchor.set', radius: 30, placement: { type: 'position', position: { ...EQUATOR }, kind: 'chart' } };
const APP = { via: 'app', member: 'M', phone: 'P' };
const STEREO = { on: true, high: 14 };
/** A drop's deadline as the app's transport gives it: a minute on. */
const soon = (w) => ({ deadline: w.clock.monoNow() + 60000 });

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
    dir: path.join(dir, 'anchor-watch'),
    autoTick: false,
    newId: () => `${prefix}${++n}`,
    runId: 'run',
    stereo: options.stereo || null,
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

/** A stereo that records what it is told. */
function recordingStereo() {
  return {
    calls: [],
    take(settings) { this.calls.push(['take', settings]); },
    putBack() { this.calls.push(['putBack']); },
    status() { return { canSound: true, phase: 'idle' }; },
  };
}

test('a drop, a drag raised and silenced, then a weigh: the results, the state and what is saved', (t) => {
  const { w, dir, until, seconds, alarms } = newWatch(t);
  assert.deepEqual(w.state().watch, { state: 'disarmed' });
  const dropped = w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  assert.deepEqual(dropped, { id: 'c1', status: 'applied', watchId: 'id1', revision: 1 });
  assert.equal(readState(dir).watch.watchId, 'id1');
  assert.equal(w.state().watch.state, 'acquiring');
  assert.equal(until('holding', at(EQUATOR, 20)), 3);
  assert.equal(until('dragging', at(EQUATOR, 45)), 12);
  assert.deepEqual(alarms.map((a) => [a.action, a.incident.id, a.incident.kind, a.incident.sounding]), [['raised', 'id2', 'drag', 1]]);
  assert.equal(alarms[0].radius, 30);
  assert.ok(Math.abs(alarms[0].distance - 45) < 0.01);

  const silence = { id: 'c2', command: 'anchor.silence', incidents: [{ id: 'id2', sounding: 1 }] };
  assert.deepEqual(w.execute(silence, APP), { id: 'c2', status: 'applied', watchId: 'id1', revision: 1 });
  assert.equal(w.state().incidents[0].silenced.left, 300);
  assert.deepEqual(w.state().incidents[0].silenced.by, APP);
  assert.deepEqual(w.execute(silence, APP), { id: 'c2', status: 'applied', watchId: 'id1', revision: 1 }, 'sent again: the same answer');
  seconds(5, at(EQUATOR, 45));
  assert.equal(w.state().incidents[0].silenced.left, 295);

  assert.deepEqual(w.execute({ id: 'c3', command: 'anchor.raise', watchId: 'id1' }, APP), { id: 'c3', status: 'applied' });
  assert.deepEqual(w.state().watch, { state: 'disarmed' });
  assert.deepEqual(w.state().incidents, []);
  assert.deepEqual(alarms.map((a) => [a.action, a.reason || null, a.radius]), [['raised', null, 30], ['silenced', null, 30], ['ended', 'weighed', 30]]);
  assert.deepEqual(readState(dir), { v: 1, watch: null, settings: { stereo: STEREO } });
  assert.deepEqual(w.execute({ id: 'c4', command: 'anchor.raise', watchId: 'id1' }), { id: 'c4', status: 'applied' }, 'a weigh with nothing to weigh');
});

test('two receivers each giving a fix every 6 s, 3 s apart: the first followed throughout, and a drag raised', (t) => {
  const { w, time } = newWatch(t);
  w.execute({ id: 'c1', ...DROP }, APP, soon(w));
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

test('refusals are kept and answered again, with the watch they were refused against', (t) => {
  const { w } = newWatch(t);
  w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  const refused = w.execute({ id: 'c2', ...DROP }, APP, soon(w));
  assert.deepEqual(refused, { id: 'c2', status: 'failed', reason: 'already_armed', watchId: 'id1', revision: 1 });
  w.execute({ id: 'c3', command: 'anchor.raise', watchId: 'id1' });
  assert.deepEqual(w.execute({ id: 'c2', ...DROP }, APP, soon(w)), refused);
});

test('a command sent again: the result it had, whatever changed since', (t) => {
  const { w } = newWatch(t);
  const first = w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  const adjust = { id: 'c2', command: 'anchor.adjust', watchId: 'id1', revision: 1, radius: 50 };
  const adjusted = w.execute(adjust, APP);
  assert.deepEqual(adjusted, { id: 'c2', status: 'applied', watchId: 'id1', revision: 2 });
  w.execute({ id: 'c3', command: 'anchor.raise', watchId: 'id1' }, APP);
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, APP, soon(w)), first);
  assert.deepEqual(w.execute(adjust, APP), adjusted);
});

test('the furthest: saved with the watch\'s other saves and when it stops, and back with the watch after a restart', (t) => {
  const dir = tmpdir(t);
  const first = newWatch(t, { dir });
  first.w.execute({ id: 'c1', ...DROP }, APP, soon(first.w));
  first.seconds(3, at(EQUATOR, 20));
  assert.equal(readState(dir).watch.furthest, null, 'not saved as it grows');
  first.w.execute({ id: 'c2', command: 'boat.settings', settings: { stereo: { high: 20 } } }, APP);
  assert.equal(readState(dir).watch.furthest.distance, 20, 'saved with the settings');
  first.seconds(3, at(EQUATOR, 25));
  first.w.stop();
  const saved = readState(dir).watch.furthest;
  assert.equal(saved.distance, 25, 'saved as the watch stops');
  assert.ok(Number.isFinite(saved.at));

  const again = newWatch(t, { dir, wall0: first.time.system + 5000 });
  const state = again.w.state();
  assert.equal(state.watch.watchId, 'id1');
  assert.equal(state.watch.state, 'acquiring');
  assert.deepEqual(state.watch.furthest, { distance: 25, at: saved.at });
  again.seconds(3, at(EQUATOR, 22));
  assert.equal(again.w.state().watch.furthest.distance, 25, 'kept, not rebuilt');
});

test('a restart while sounding: the circle kept, the incidents and results not, a fresh acquisition', (t) => {
  const dir = tmpdir(t);
  const first = newWatch(t, { dir });
  first.w.execute({ id: 'c1', ...DROP }, APP, soon(first.w));
  first.until('dragging', at(EQUATOR, 45));
  // a crash: the first watch never stops
  const second = newWatch(t, { dir, prefix: 'r', wall0: first.time.system + 30000 });
  const state = second.w.state();
  assert.deepEqual([state.watch.watchId, state.watch.revision, state.watch.state, state.incidents], ['id1', 1, 'acquiring', []]);
  assert.deepEqual(second.alarms, []);
  assert.deepEqual(second.w.execute({ id: 'c1', ...DROP }, APP, soon(second.w)), { id: 'c1', status: 'failed', reason: 'already_armed', watchId: 'id1', revision: 1 });
  assert.equal(second.until('dragging', at(EQUATOR, 45)), 13, 'three samples, then ten seconds');
  assert.equal(second.alarms.at(-1).incident.id, 'r1');
});

test('a clean stop ends what sounds for its reason and puts the stereo back; the restart has nothing to end', (t) => {
  const dir = tmpdir(t);
  const stereo = recordingStereo();
  const first = newWatch(t, { dir, stereo });
  first.w.execute({ id: 'c1', ...DROP }, APP, soon(first.w));
  first.until('dragging', at(EQUATOR, 45));
  const stopping = [];
  first.w.on('stopping', (s) => stopping.push(s));
  first.w.stop({ reason: 'unpaired' });
  assert.deepEqual(stopping, [{ reason: 'unpaired' }]);
  assert.deepEqual(first.alarms.map((a) => [a.action, a.reason || null]), [['raised', null], ['ended', 'unpaired']]);
  assert.deepEqual(stereo.calls, [['take', STEREO], ['putBack']]);
  assert.deepEqual(first.w.execute({ id: 'c9', command: 'anchor.raise', watchId: 'id1' }), { id: 'c9', status: 'failed', reason: 'busy' });
  const saved = fs.readFileSync(stateFile(dir), 'utf8');
  first.second(at(EQUATOR, 45));
  first.w.onDelta(n2kFix(A, EQUATOR));
  assert.equal(fs.readFileSync(stateFile(dir), 'utf8'), saved, 'nothing written after');
  assert.equal(first.alarms.length, 2);

  const again = newWatch(t, { dir, wall0: first.time.system + 1000 });
  assert.equal(again.w.state().watch.state, 'acquiring');
  assert.deepEqual(again.alarms, []);
});

test('the stereo: taken when an alarm sounds and again with new settings, put back when silenced, taken again when the silence runs out', (t) => {
  const stereo = recordingStereo();
  const { w, until, seconds, alarms } = newWatch(t, { stereo });
  w.execute({ id: 'd1', ...DROP }, APP, soon(w));
  w.execute({ id: 's0', command: 'boat.settings', settings: { stereo: { high: 16 } } }, APP);
  assert.deepEqual(stereo.calls, [], 'nothing sounds');
  until('dragging', at(EQUATOR, 45));
  assert.deepEqual(stereo.calls, [['take', { on: true, high: 16 }]]);
  seconds(5, at(EQUATOR, 45));
  assert.equal(stereo.calls.length, 1, 'told once while it sounds');
  w.execute({ id: 's1', command: 'boat.settings', settings: { stereo: { high: 20 } } }, APP);
  assert.deepEqual(stereo.calls.at(-1), ['take', { on: true, high: 20 }]);
  w.execute({ id: 's2', command: 'anchor.silence', incidents: [{ id: alarms[0].incident.id, sounding: 1 }] }, APP);
  assert.deepEqual(stereo.calls.at(-1), ['putBack']);
  seconds(299, at(EQUATOR, 45));
  assert.equal(stereo.calls.length, 3);
  seconds(1, at(EQUATOR, 45));
  assert.deepEqual(stereo.calls.at(-1), ['take', { on: true, high: 20 }], 'the silence ran out');
  assert.equal(stereo.calls.length, 4);
  assert.deepEqual(w.state().channels.stereo, { canSound: true, phase: 'idle' });
});

test('a save that fails: commands applied all the same, the fault shown, the watch judged on, saved again once it can be', (t) => {
  const { w, dir, until } = newWatch(t);
  w.store.save = () => {
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  };
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, APP, soon(w)), { id: 'c1', status: 'applied', watchId: 'id1', revision: 1 });
  assert.deepEqual(w.state().faults, ['unsaved']);
  assert.deepEqual(w.statusSnapshot(), { armed: true, state: 'acquiring', faults: ['unsaved'] });
  assert.equal(fs.existsSync(stateFile(dir)), false);
  assert.equal(until('dragging', at(EQUATOR, 45)), 13, 'judged all the same');
  delete w.store.save;
  assert.equal(w.execute({ id: 'c2', command: 'anchor.adjust', watchId: 'id1', revision: 1, radius: 60 }, APP).status, 'applied');
  assert.deepEqual(w.state().faults, []);
  assert.equal(readState(dir).watch.radius, 60);
});

test('a state.json that cannot be read: set aside, the recovery shown, not armed, until a drop', (t) => {
  const dir = tmpdir(t);
  fs.mkdirSync(path.join(dir, 'anchor-watch'));
  fs.writeFileSync(stateFile(dir), '{"v":1,"watch":');
  const { w } = newWatch(t, { dir });
  assert.equal(fs.readFileSync(`${stateFile(dir)}.corrupt`, 'utf8'), '{"v":1,"watch":');
  assert.equal(fs.existsSync(stateFile(dir)), false);
  assert.deepEqual(w.statusSnapshot(), { armed: false, state: 'disarmed', faults: ['recovery_needed'] });
  assert.deepEqual(w.state().faults, ['recovery_needed']);
  assert.equal(w.execute({ id: 'c1', ...DROP }, APP, soon(w)).status, 'applied');
  assert.deepEqual(w.state().faults, [], 'a new watch: the notice ends');
  assert.equal(readState(dir).watch.watchId, 'id1');
});

test('a state.json from a newer version, or whose watch cannot be: set aside the same way', (t) => {
  for (const data of [{ v: 2, watch: { anything: true } }, { v: 1, watch: { watchId: 'W1', revision: 1, radius: 30000, anchor: EQUATOR } }]) {
    const dir = tmpdir(t);
    fs.mkdirSync(path.join(dir, 'anchor-watch'));
    fs.writeFileSync(stateFile(dir), JSON.stringify(data));
    const { w } = newWatch(t, { dir });
    assert.deepEqual([w.state().watch.state, w.state().faults], ['disarmed', ['recovery_needed']]);
    assert.deepEqual(JSON.parse(fs.readFileSync(`${stateFile(dir)}.corrupt`, 'utf8')), data);
  }
});

test('a 70 s stall: the evidence is gone, so the next tick finds the position lost; the dwell starts again', (t) => {
  const { w, until, seconds, second, time, alarms } = newWatch(t);
  w.execute({ id: 'd3', ...DROP }, APP, soon(w));
  until('holding', at(EQUATOR, 10));
  seconds(5, at(EQUATOR, 45));
  time.advance(69000);
  assert.equal(w.state().checkedAgo, 69000);
  second(at(EQUATOR, 45));
  assert.equal(w.judge.state(), 'position_lost');
  assert.deepEqual(alarms.map((a) => [a.action, a.incident.kind]), [['raised', 'position_lost']]);
  second(at(EQUATOR, 45));
  second(at(EQUATOR, 45));
  assert.equal(w.judge.state(), 'holding', 'a median again: the loss has ended, the drag not yet');
  assert.deepEqual(alarms.map((a) => [a.action, a.incident.kind]), [['raised', 'position_lost'], ['cleared', 'position_lost']]);
  assert.equal(until('dragging', at(EQUATOR, 45)), 10);
});

test('the wall clock jumping an hour back changes no verdict', (t) => {
  const run = (jump) => {
    const { w, until, seconds, time, alarms } = newWatch(t);
    w.execute({ id: 'd4', ...DROP }, APP, soon(w));
    const droppedAt = w.record.droppedAt;
    until('holding', at(EQUATOR, 10));
    seconds(4, at(EQUATOR, 45));
    if (jump) time.system -= 3600 * 1000;
    const took = until('dragging', at(EQUATOR, 45));
    return { took, raisedAt: alarms[0].at, droppedAt };
  };
  const steady = run(false);
  const jumped = run(true);
  assert.equal(jumped.took, steady.took);
  assert.equal(jumped.raisedAt, steady.raisedAt - 3600 * 1000, 'told at the time it was given');
  assert.equal(jumped.droppedAt, steady.droppedAt);
});

test('settings: saved, shown, and refused out of range', (t) => {
  const { w, dir } = newWatch(t);
  const set = { id: 's1', command: 'boat.settings', settings: { stereo: { high: 20 } } };
  assert.deepEqual(w.execute(set, APP), { id: 's1', status: 'applied' });
  assert.deepEqual(readState(dir).settings, { stereo: { on: true, high: 20 } });
  assert.deepEqual(w.state().settings, { stereo: { on: true, high: 20 } });
  assert.equal(w.execute({ id: 's2', command: 'boat.settings', settings: { stereo: { high: 25 } } }, APP).reason, 'out_of_range');
  assert.deepEqual(w.settings, { stereo: { on: true, high: 20 } });
});

test('the state: the boat, its readings, a drop here, the settings, and what is not known left out', (t) => {
  const self = {};
  const { w, second } = newWatch(t, { app: { getSelfPath: (p) => self[p] } });
  let state = w.state();
  assert.deepEqual(state.boat, { here: { possible: false, reason: 'no_fix' } });
  assert.equal(state.runId, 'run');
  assert.deepEqual(state.channels.stereo, { canSound: false, why: 'unavailable' });
  assert.deepEqual(state.settings, { stereo: STEREO });
  w.readings.put('navigation.headingTrue', 1);
  w.readings.put('navigation.speedOverGround', 0.123);
  w.readings.put('environment.depth.belowTransducer', 6.5);
  w.readings.put('environment.wind.speedApparent', 7);
  w.readings.put('environment.wind.angleApparent', -0.5);
  second(at(EQUATOR, 3));
  state = w.state();
  assert.deepEqual(state.boat.fix, { method: 'GNSS Fix', satellites: 10, hdop: 0.8 });
  assert.deepEqual([state.boat.source, state.boat.age], [A, 0]);
  assert.deepEqual(state.boat.heading, { value: 1, type: 'true', age: 1000 });
  assert.deepEqual(state.boat.here, { possible: true, placed: 'antenna' });
  assert.equal(state.boat.speed, 0.12);
  assert.deepEqual(state.boat.depth, { value: 6.5, below: 'transducer' });
  assert.deepEqual(state.boat.wind, { speed: 7, angle: -0.5, kind: 'apparent' });
  assert.deepEqual(Object.keys(state), ['t', 'checkedAt', 'checkedAgo', 'runId', 'watch', 'incidents', 'boat', 'channels', 'settings', 'faults']);
  self['sensors.gps.fromBow.value'] = 4;
  assert.deepEqual(w.state().boat.here, { possible: true, placed: 'bow' });
});

test('the track: while armed, the samples since the last, every 10 s', (t) => {
  const { w, seconds } = newWatch(t);
  const sent = [];
  w.on('track', (samples) => sent.push(samples));
  seconds(3, at(EQUATOR, 10));
  assert.deepEqual(sent, [], 'not armed');
  w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  seconds(25, at(EQUATOR, 10));
  assert.deepEqual(sent.map((s) => s.length), [1, 10, 10]);
  const p = at(EQUATOR, 10);
  assert.deepEqual(sent[0][0].position, { lat: Math.round(p.lat * 1e7) / 1e7, lon: Math.round(p.lon * 1e7) / 1e7 });
  assert.equal(sent[2].at(-1).at - sent[1][0].at, 19000);
  w.execute({ id: 'c2', command: 'anchor.raise', watchId: 'id1' }, APP);
  seconds(15, at(EQUATOR, 10));
  assert.equal(sent.length, 3, 'weighed');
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
  for (const event of ['state', 'status', 'track']) w.on(event, fail);
  assert.equal(w.execute({ id: 'c1', ...DROP }, APP, soon(w)).status, 'applied');
  until('holding', at(EQUATOR, 20));
  until('dragging', at(EQUATOR, 45));
  assert.deepEqual(stereo.calls, [['take', STEREO]]);
  assert.deepEqual(alarms, ['raised']);
  assert.ok(debug.some((line) => line.includes("'alarm' listener failed")));
});

test('every command: an id needed, a drop\'s deadline needed, and no silence of all', (t) => {
  const { w, until } = newWatch(t);
  const busy = (id) => ({ id, status: 'failed', reason: 'busy', detail: 'clock_untrusted' });
  assert.deepEqual(w.execute(DROP, APP, soon(w)), { id: null, status: 'failed', reason: 'unsupported' });
  assert.deepEqual(w.execute({ id: 'x'.repeat(129), ...DROP }, APP, soon(w)), { id: null, status: 'failed', reason: 'unsupported' });
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, APP), busy('c1'));
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, APP, { deadline: NaN }), busy('c1'));
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }), busy('c1'), 'from anyone');
  const applied = w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  assert.equal(applied.status, 'applied', 'nothing kept of the drops without a deadline');
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, APP), applied, 'sent again: its result, with no deadline');
  assert.deepEqual(w.execute({ id: 'c4', ...DROP }, APP), busy('c4'));
  until('dragging', at(EQUATOR, 45));
  assert.equal(w.execute({ id: 'c2', command: 'anchor.silence', all: true }, APP).reason, 'unsupported');
  assert.equal(w.state().incidents[0].silenced, undefined);
});

test('a move: the anchor placed by whoever moved it, a resize leaving that as it was', (t) => {
  const { w } = newWatch(t);
  const SECOND = { via: 'app', member: 'N', phone: 'Q' };
  w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  assert.deepEqual(w.state().watch.anchor.by, APP);
  const move = { id: 'c2', command: 'anchor.adjust', watchId: 'id1', revision: 1, placement: { type: 'position', kind: 'chart', position: at(EQUATOR, 4) } };
  assert.equal(w.execute(move, SECOND).status, 'applied');
  assert.deepEqual(w.state().watch.anchor.by, SECOND);
  assert.equal(w.execute({ id: 'c3', command: 'anchor.adjust', watchId: 'id1', revision: 2, radius: 50 }, APP).status, 'applied');
  assert.deepEqual(w.state().watch.anchor.by, SECOND);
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
  w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  assert.equal(w.record.droppedAt, time.system + YEAR);
  time.advance(GNSS_CURRENT_MS + 1000);
  clock.noteGnss(iso(time.system - YEAR));
  assert.equal(w.clock.wallNow(), time.system - YEAR, 'the session clock\'s once the receiver\'s is not current');
});
