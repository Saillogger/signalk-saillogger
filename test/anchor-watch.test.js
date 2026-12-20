'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Watch, TEST_CONFIRM_MS, TEST_PLAY_MS } = require('../lib/anchor/watch');
const { SILENCE_MS } = require('../lib/anchor/judge');
const { GNSS_CURRENT_MS } = require('../lib/clock');
const { controlledClock, BASE } = require('./helpers/fakes');
const { tmpdir } = require('./helpers/tmp');
const { SELF, EQUATOR, at, n2kFix, recordingStereo } = require('./helpers/anchor');

const A = 'can0.receiver-a';
const B = 'can0.receiver-b';
const DROP = { type: 'drop', radius: 30, position: { ...EQUATOR } };
const WHO = { member: 'M', name: 'P' };
const STEREO = { on: true, volume: 14 };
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

test('a drop, a drag raised and silenced, then a weigh: the answers, the state and what is saved', (t) => {
  const { w, dir, until, seconds, alarms } = newWatch(t);
  assert.equal(w.state().anchor, null);
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, WHO), APPLIED);
  assert.deepEqual(readState(dir).watch, { watchId: 'id1', revision: 1, anchor: EQUATOR, radius: 30, furthest: null });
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
  assert.deepEqual(readState(dir), { v: 1, watch: null, settings: { stereo: STEREO } });
  assert.deepEqual(w.execute({ id: 'c4', type: 'weigh', watchId: 'id1' }), APPLIED, 'a weigh with nothing to weigh');
});

test('the state: exactly its members; with no watch, the anchor null and the boat empty', (t) => {
  const { w } = newWatch(t);
  assert.deepEqual(w.state(), {
    type: 'state', anchor: null, channels: { stereo: 'stereo_missing', phones: 0 }, boat: {}, settings: { stereo: STEREO },
  });
  assert.deepEqual(w.state({ phones: 2 }).channels, { stereo: 'stereo_missing', phones: 2 });
});

test('the anchor block: range only with a median, maxRange the furthest since the anchor last moved, metres to 1 decimal', (t) => {
  const { w, until, seconds, second } = newWatch(t);
  const block = () => w.state().anchor;
  w.execute({ id: 'c1', ...DROP }, WHO);
  until('holding', at(EQUATOR, 20.04));
  assert.deepEqual(block(), { position: EQUATOR, radius: 30, state: 'holding', range: 20, maxRange: 20, silenced: false, watchId: 'id1', revision: 1 });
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
  assert.deepEqual(readState(dir).watch, { watchId: 'id1', revision: 3, anchor: EQUATOR, radius: 50, furthest: null });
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
  assert.deepEqual(readState(dir).settings, { stereo: { on: true, volume: 20 } });
  assert.deepEqual(w.state().settings, { stereo: { on: true, volume: 20 } });
  assert.deepEqual(w.execute({ id: 's2', type: 'settings', stereo: { volume: 25 } }, WHO), refused('out_of_range'));
  assert.deepEqual(w.execute({ id: 's3', type: 'settings', stereo: { on: false, volume: 'loud' } }, WHO), refused('invalid'));
  assert.deepEqual(w.settings, { stereo: { on: true, volume: 20 } });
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
