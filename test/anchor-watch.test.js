'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Watch, JUDGE_ERRORS, RECOVERY_CUTOFF_MS, FURTHEST_SAVE_MS, SOURCE_EVERY_MS } = require('../lib/anchor/watch');
const { MemoryStateStore } = require('../lib/anchor/store');
const { MemoryLog } = require('../lib/anchor/log');
const { RESULTS_KEPT } = require('../lib/anchor/executor');
const { HOEKEN } = require('../lib/anchor/peers');
const { GNSS_CURRENT_MS } = require('../lib/clock');
const { controlledClock, BASE } = require('./helpers/fakes');
const { tmpdir } = require('./helpers/tmp');
const { SELF, EQUATOR, at, n2kFix } = require('./helpers/anchor');

const A = 'can0.receiver-a';
const B = 'can0.receiver-b';
const DROP = { command: 'anchor.set', radius: 30, placement: { type: 'position', position: { ...EQUATOR }, kind: 'chart' } };
const APP = { via: 'app', member: 'M', phone: 'P' };
/** A drop's deadline as the app's transport gives it: a minute on. */
const soon = (w) => ({ deadline: w.clock.monoNow() + 60000 });

/**
 * A watch on a controlled clock, ticked by the test: `second(position)`
 * moves a second on, gives a fix there (or none), then ticks.
 */
function newWatch(t, options = {}) {
  const { clock, time } = controlledClock(options.wall0 || BASE);
  const debug = [];
  let n = 0;
  const prefix = options.prefix || 'id';
  const store = options.store || (options.memory ? new MemoryStateStore() : null);
  const watchLog = options.store || options.memory ? new MemoryLog({ wall: () => clock.wallNow() }) : null;
  const w = new Watch({
    app: { selfContext: SELF, ...options.app },
    clock,
    dir: options.dir ? path.join(options.dir, 'anchor-watch') : null,
    autoTick: options.autoTick || false,
    newId: () => `${prefix}${++n}`,
    runId: 'run',
    store,
    watchLog,
    stereo: options.stereo || null,
    log: (line) => debug.push(line),
  });
  const events = [];
  const alarms = [];
  w.on('event', (e) => events.push(e));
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
  return { w, time, clock, debug, events, alarms, second, seconds, until, store, watchLog };
}

const stateFile = (dir) => path.join(dir, 'anchor-watch', 'state.json');
const readState = (dir) => JSON.parse(fs.readFileSync(stateFile(dir), 'utf8'));
const logLines = (dir, watchId) => fs.readFileSync(path.join(dir, 'anchor-watch', 'log', watchId, 'events.ndjson'), 'utf8')
  .split('\n').filter(Boolean).map((l) => JSON.parse(l));

function recordingStereo() {
  return {
    demands: [],
    setDemand(d) { this.demands.push(d); },
    status() { return { canSound: true, phase: 'idle' }; },
  };
}

test('a drop, a drag raised and silenced, then a weigh: the results, the state and the log', (t) => {
  const { w, until, seconds, alarms, events, ...m } = newWatch(t, { memory: true });
  assert.deepEqual(w.state().watch, { state: 'disarmed' });
  const dropped = w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  assert.deepEqual(dropped, { id: 'c1', status: 'applied', watchId: 'id1', revision: 1, saved: true });
  assert.equal(w.state().watch.state, 'acquiring');
  assert.equal(until('holding', at(EQUATOR, 20)), 3);
  assert.equal(until('dragging', at(EQUATOR, 45)), 12);
  assert.deepEqual(alarms.map((a) => [a.action, a.incident.id, a.incident.kind, a.incident.sounding]), [['raised', 'id2', 'drag', 1]]);
  assert.equal(alarms[0].radius, 30);
  assert.ok(Math.abs(alarms[0].distance - 45) < 0.01);

  const silence = { id: 'c2', command: 'anchor.silence', incidents: [{ id: 'id2', sounding: 1 }] };
  assert.deepEqual(w.execute(silence, APP), { id: 'c2', status: 'applied', watchId: 'id1', revision: 1, saved: true });
  assert.equal(w.state().incidents[0].silenced.left, 300);
  assert.deepEqual(w.state().incidents[0].silenced.by, APP);
  assert.deepEqual(w.execute(silence, APP), { id: 'c2', status: 'applied', watchId: 'id1', revision: 1, saved: true }, 'sent again: the same answer');
  seconds(5, at(EQUATOR, 45));
  assert.equal(w.state().incidents[0].silenced.left, 295);

  assert.deepEqual(w.execute({ id: 'c3', command: 'anchor.raise', watchId: 'id1' }, APP), { id: 'c3', status: 'applied', saved: true });
  assert.deepEqual(w.state().watch, { state: 'disarmed' });
  assert.deepEqual(w.state().incidents, []);
  assert.deepEqual(events.map((e) => [e.seq, e.k, e.event || null]), [
    [1, 'drop', null], [2, 'source', null], [3, 'alarm', 'raised'], [4, 'alarm', 'silenced'], [5, 'weigh', null], [6, 'alarm', 'ended'],
  ]);
  assert.equal(events[5].reason, 'weighed');
  assert.deepEqual(m.watchLog.readEvents({ watchId: 'id1' }).map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
  const saved = m.store.data;
  assert.equal(saved.watch, null);
  assert.equal(saved.lastWatchId, 'id1');
  assert.equal(saved.settings.lastRadius, 30);
  assert.deepEqual(saved.results.map(([id]) => id), ['c1', 'c2', 'c3']);
  assert.deepEqual(w.execute({ id: 'c4', command: 'anchor.raise', watchId: 'id1' }), { id: 'c4', status: 'applied', saved: true }, 'a weigh with nothing to weigh');
});

test('receivers switching back and forth: at most one source line every few minutes, with the switches it covers', (t) => {
  const { w, time, events, seconds } = newWatch(t, { memory: true });
  w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  seconds(3, at(EQUATOR, 10));
  const fixesFrom = (receiver, count) => {
    for (let i = 0; i < count; i++) {
      time.advance(1000);
      w.onDelta(n2kFix(receiver, at(EQUATOR, 10)));
      w.tick();
    }
  };
  for (let minute = 0; minute < 25; minute++) {
    fixesFrom(B, 30);
    fixesFrom(A, 30);
  }
  assert.equal(w.state().watch.state, 'holding');
  w.execute({ id: 'c2', command: 'anchor.raise', watchId: 'id1' }, APP);
  const sources = events.filter((e) => e.k === 'source');
  assert.deepEqual(sources[0], { seq: sources[0].seq, t: sources[0].t, k: 'source', from: null, to: A });
  assert.equal(sources.length, 4);
  for (let i = 1; i < 3; i++) assert.ok(sources[i].t - sources[i - 1].t >= SOURCE_EVERY_MS, `line ${i}`);
  assert.equal(sources.slice(1).reduce((sum, l) => sum + l.switches, 0), 50);
  assert.equal(sources[3].to, A);
  const weigh = events.find((e) => e.k === 'weigh');
  assert.equal(sources[3].seq, weigh.seq - 1, 'the switches not yet logged go before the weigh');
});

test('two receivers each giving a fix every 6 s, 3 s apart: the first followed throughout, and a drag raised', (t) => {
  const { w, time } = newWatch(t, { memory: true });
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
  const { w } = newWatch(t, { memory: true });
  w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  const refused = w.execute({ id: 'c2', ...DROP }, APP, soon(w));
  assert.deepEqual(refused, { id: 'c2', status: 'failed', reason: 'already_armed', watchId: 'id1', revision: 1, saved: true });
  w.execute({ id: 'c3', command: 'anchor.raise', watchId: 'id1' });
  assert.deepEqual(w.execute({ id: 'c2', ...DROP }, APP, soon(w)), refused);
});

test('the furthest is saved as it grows and comes back with the watch after a restart', (t) => {
  const dir = tmpdir(t);
  const first = newWatch(t, { dir });
  first.w.execute({ id: 'c1', ...DROP }, APP, soon(first.w));
  first.seconds(3, at(EQUATOR, 20));
  assert.equal(readState(dir).watch.furthest.distance, 20);
  first.seconds(3, at(EQUATOR, 25));
  assert.equal(readState(dir).watch.furthest.distance, 20, 'grown a metre, within 10 s of the last save');
  first.seconds(7, at(EQUATOR, 25));
  assert.equal(readState(dir).watch.furthest.distance, 25, 'grown a metre: 10 s after the last save');
  first.seconds(3, at(EQUATOR, 25.5));
  assert.equal(readState(dir).watch.furthest.distance, 25, 'less than a metre: not yet');
  first.seconds(FURTHEST_SAVE_MS / 1000, at(EQUATOR, 25.5));
  assert.equal(readState(dir).watch.furthest.distance, 25.5, 'within the minute');
  assert.ok(Number.isFinite(readState(dir).watch.furthest.at));

  const again = newWatch(t, { dir, wall0: first.time.system + 5000 });
  const state = again.w.state();
  assert.equal(state.watch.watchId, 'id1');
  assert.equal(state.watch.state, 'acquiring');
  assert.equal(state.watch.furthest.distance, 25.5);
  again.seconds(3, at(EQUATOR, 22));
  assert.equal(again.w.state().watch.furthest.distance, 25.5, 'kept, not rebuilt');
});

test('a restart while sounding: the circle and results kept, the incidents ended in the log, a fresh acquisition', (t) => {
  const dir = tmpdir(t);
  const first = newWatch(t, { dir });
  first.w.execute({ id: 'c1', ...DROP }, APP, soon(first.w));
  first.until('dragging', at(EQUATOR, 45));
  // a crash: the first watch never stops
  const second = newWatch(t, { dir, prefix: 'r', wall0: first.time.system + 30000 });
  const state = second.w.state();
  assert.deepEqual([state.watch.watchId, state.watch.revision, state.watch.state, state.incidents], ['id1', 1, 'acquiring', []]);
  const lines = logLines(dir, 'id1');
  const ended = lines.find((l) => l.k === 'alarm' && l.event === 'ended');
  assert.deepEqual([ended.id, ended.incident, ended.reason, ended.sounding], ['id2.2', 'id2', 'restart', 1]);
  const start = lines.at(-1);
  assert.equal(start.k, 'start');
  assert.equal(start.gapFrom, lines.at(-3).t);
  assert.equal(second.alarms[0].action, 'ended');
  assert.deepEqual(second.w.execute({ id: 'c1', ...DROP }, APP, soon(second.w)), { id: 'c1', status: 'applied', watchId: 'id1', revision: 1, saved: true });
  assert.equal(second.until('dragging', at(EQUATOR, 45)), 13, 'three samples, then ten seconds');
  assert.equal(second.alarms.at(-1).incident.id, 'r1');
});

test('a clean stop ends what sounds for its reason and logs it; the restart has nothing to end', (t) => {
  const dir = tmpdir(t);
  const stereo = recordingStereo();
  const first = newWatch(t, { dir, stereo });
  first.w.execute({ id: 'c1', ...DROP }, APP, soon(first.w));
  first.until('dragging', at(EQUATOR, 45));
  const stopping = [];
  first.w.on('stopping', (s) => stopping.push(s));
  first.w.stop({ reason: 'unpaired' });
  assert.deepEqual(stopping, [{ reason: 'unpaired' }]);
  const lines = logLines(dir, 'id1');
  assert.deepEqual(lines.slice(-2).map((l) => [l.k, l.event || null, l.reason || null]), [['alarm', 'ended', 'unpaired'], ['stop', null, null]]);
  assert.deepEqual(stereo.demands, [{ audible: true, resound: true }, { audible: false, resound: false }, { audible: false, resound: false }]);
  assert.deepEqual(first.w.execute({ id: 'c9', command: 'anchor.raise', watchId: 'id1' }), { id: 'c9', status: 'failed', reason: 'busy' });
  const size = fs.statSync(path.join(dir, 'anchor-watch', 'log', 'id1', 'events.ndjson')).size;
  first.second(at(EQUATOR, 45));
  first.w.onDelta(n2kFix(A, EQUATOR));
  assert.equal(fs.statSync(path.join(dir, 'anchor-watch', 'log', 'id1', 'events.ndjson')).size, size, 'nothing written after');

  const again = newWatch(t, { dir, wall0: first.time.system + 1000 });
  assert.equal(again.w.state().watch.state, 'acquiring');
  assert.deepEqual(logLines(dir, 'id1').slice(-1).map((l) => l.k), ['start']);
  assert.deepEqual(again.alarms, []);
});

test('the stereo is told when an alarm sounds, sounds again, and goes quiet', (t) => {
  const stereo = recordingStereo();
  const { w, until, seconds } = newWatch(t, { memory: true, stereo });
  w.execute({ id: 'd1', ...DROP }, APP, soon(w));
  until('dragging', at(EQUATOR, 45));
  assert.deepEqual(stereo.demands, [{ audible: true, resound: true }]);
  w.execute({ command: 'anchor.silence', all: true }, { via: 'stereo', name: 'Saloon' });
  assert.deepEqual(stereo.demands.at(-1), { audible: false, resound: false });
  seconds(300, at(EQUATOR, 45));
  assert.deepEqual(stereo.demands.at(-1), { audible: true, resound: true }, 'the silence ran out');
  assert.deepEqual(w.state().channels.stereo, { canSound: true, phase: 'idle' });
});

test('a silence from the stereo: no id, so nothing kept and nothing written', (t) => {
  const { w, until, ...m } = newWatch(t, { memory: true });
  w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  until('dragging', at(EQUATOR, 45));
  const saves = m.store.saves;
  const result = w.execute({ command: 'anchor.silence', all: true }, { via: 'stereo', name: 'Saloon', member: 7 });
  assert.deepEqual(result, { id: null, status: 'applied', watchId: 'id1', revision: 1 });
  assert.equal(m.store.saves, saves);
  assert.deepEqual(w.state().incidents[0].silenced.by, { via: 'stereo', name: 'Saloon' });
  assert.equal(w.execute({ command: 'anchor.silence', all: true }, { via: 'stereo' }).reason, 'not_sounding');
});

test('a full or read-only card: commands applied in memory, saved false, the fault shown, the watch kept', (t) => {
  const { w, until, ...m } = newWatch(t, { memory: true });
  m.store.failure = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, APP, soon(w)), { id: 'c1', status: 'applied', watchId: 'id1', revision: 1, saved: false });
  assert.deepEqual(w.state().faults, ['unsaved']);
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, APP, soon(w)).saved, false);
  assert.equal(until('dragging', at(EQUATOR, 45)), 13, 'judged all the same');
  m.store.failure = null;
  assert.equal(w.execute({ id: 'c2', command: 'anchor.adjust', watchId: 'id1', revision: 1, radius: 60 }, APP).saved, true);
  assert.deepEqual(w.state().faults, []);
  assert.equal(m.store.data.watch.radius, 60);
});

test('a read-only directory on disk: the same, with the log kept in memory until it can be written', (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('permissions');
  const dir = tmpdir(t);
  const { w, seconds } = newWatch(t, { dir });
  const watchDir = path.join(dir, 'anchor-watch');
  fs.chmodSync(watchDir, 0o500);
  t.after(() => fs.chmodSync(watchDir, 0o700));
  const result = w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  assert.deepEqual([result.status, result.saved], ['applied', false]);
  assert.deepEqual(w.state().faults, ['unsaved', 'storage_unavailable']);
  seconds(3, at(EQUATOR, 10));
  assert.equal(w.state().watch.state, 'holding');
  fs.chmodSync(watchDir, 0o700);
  seconds(11, at(EQUATOR, 10));
  assert.equal(w.execute({ id: 'c2', command: 'anchor.adjust', watchId: 'id1', revision: 1, radius: 50 }).saved, true);
  assert.deepEqual(w.state().faults, []);
  assert.deepEqual(logLines(dir, 'id1').map((l) => l.k), ['drop', 'source', 'adjust']);
});

test('state.json that cannot be read: set aside, recovery shown, drops tapped before this run refused', (t) => {
  const dir = tmpdir(t);
  fs.mkdirSync(path.join(dir, 'anchor-watch'));
  fs.writeFileSync(stateFile(dir), '{"v":1,"watch":');
  const first = newWatch(t, { dir });
  assert.ok(fs.existsSync(`${stateFile(dir)}.corrupt`));
  assert.deepEqual(first.w.state().faults, ['recovery_needed']);
  assert.equal(first.w.state().watch.state, 'disarmed');
  assert.deepEqual(readState(dir).recovery, { since: BASE, notice: true, cutoff: true });

  const runStart = first.time.mono;
  const old = { id: 'old', ...DROP };
  const oldDeadline = runStart + 60000 - 20000; // tapped 20 s before this run began
  first.second();
  assert.equal(first.w.execute(old, APP, { deadline: oldDeadline }).reason, 'expired');
  assert.equal(first.w.execute({ id: 'nodeadline', ...DROP }).reason, 'expired', 'no tap time to go by');
  const fresh = first.w.execute({ id: 'B', ...DROP }, APP, { deadline: first.time.mono + 60000 });
  assert.equal(fresh.status, 'applied');
  assert.deepEqual(first.w.state().faults, [], 'a new watch saved: the notice ends');
  assert.deepEqual(readState(dir).recovery, { since: BASE, notice: false, cutoff: true });
  first.second();
  first.w.execute({ id: 'weigh', command: 'anchor.raise', watchId: fresh.watchId });
  first.second();
  assert.equal(first.w.execute({ id: 'old2', ...DROP }, APP, { deadline: oldDeadline }).reason, 'expired', 'redelivered after the weigh');

  // a quick restart: the cutoff again, for this run
  const second = newWatch(t, { dir, wall0: first.time.system + 2000 });
  const beforeRun = second.time.mono - 1;
  second.second();
  assert.equal(second.w.execute({ id: 'old3', ...DROP }, APP, { deadline: beforeRun + 60000 }).reason, 'expired');
  const taken = second.w.execute({ id: 'C', ...DROP }, APP, { deadline: second.time.mono + 60000 });
  assert.equal(taken.status, 'applied');
  second.seconds(RECOVERY_CUTOFF_MS / 1000, at(EQUATOR, 5));
  assert.equal(readState(dir).recovery, undefined, 'lifted a minute into the run');
  second.w.execute({ id: 'weigh2', command: 'anchor.raise', watchId: taken.watchId });
  assert.equal(second.w.execute({ id: 'any', ...DROP }, APP, soon(second.w)).status, 'applied');
});

test('the cutoff lifts a minute into the run while the notice stays', (t) => {
  const dir = tmpdir(t);
  fs.mkdirSync(path.join(dir, 'anchor-watch'));
  fs.writeFileSync(stateFile(dir), '[]');
  const { w, seconds } = newWatch(t, { dir });
  seconds(RECOVERY_CUTOFF_MS / 1000 - 1);
  assert.equal(readState(dir).recovery.cutoff, true);
  seconds(1);
  assert.deepEqual(readState(dir).recovery, { since: BASE, notice: true, cutoff: false });
  assert.deepEqual(w.state().faults, ['recovery_needed']);
  assert.equal(w.execute({ id: 'd2', ...DROP }, APP, soon(w)).status, 'applied');
});

test('a state.json from a newer version is left alone; the watch runs in memory', (t) => {
  const dir = tmpdir(t);
  fs.mkdirSync(path.join(dir, 'anchor-watch'));
  const text = JSON.stringify({ v: 2, watch: { anything: true } });
  fs.writeFileSync(stateFile(dir), text);
  const { w } = newWatch(t, { dir });
  assert.deepEqual(w.state().faults, ['newer_files']);
  const result = w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  assert.deepEqual([result.status, result.saved], ['applied', false]);
  w.stop();
  assert.equal(fs.readFileSync(stateFile(dir), 'utf8'), text);
  assert.equal(fs.existsSync(path.join(dir, 'anchor-watch', 'log')), false);
});

test('a tick that throws: checkedAt frozen, judge_error after five running, gone after one that works', (t) => {
  const { w, second, time } = newWatch(t, { memory: true });
  second();
  const checkedAt = w.state().checkedAt;
  const takeSample = w.fixes.takeSample;
  w.fixes.takeSample = () => { throw new Error('broken'); };
  for (let i = 1; i < JUDGE_ERRORS; i++) second();
  assert.deepEqual(w.state().faults, []);
  second();
  const state = w.state();
  assert.deepEqual(state.faults, ['judge_error']);
  assert.equal(state.checkedAt, checkedAt);
  assert.equal(state.checkedAgo, JUDGE_ERRORS * 1000);
  time.advance(500);
  assert.equal(w.state().checkedAgo, JUDGE_ERRORS * 1000 + 500, 'older at each look');
  w.fixes.takeSample = takeSample;
  second();
  assert.deepEqual(w.state().faults, []);
  assert.equal(w.state().checkedAgo, 0);
});

test('the watchdog starts the tick again when it stops coming, and shows it stalled for a while', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { w, time, debug } = newWatch(t, { memory: true, autoTick: true });
  const advance = (ms) => {
    for (let i = 0; i < ms / 1000; i++) {
      time.advance(1000);
      t.mock.timers.tick(1000);
    }
  };
  advance(5000);
  assert.equal(w.state().checkedAgo, 0);
  clearInterval(w._interval);
  advance(5000);
  assert.ok(w.state().checkedAgo >= 1000, 'the tick stopped');
  assert.deepEqual(w.state().faults, ['stalled']);
  assert.match(debug.join('\n'), /stalled for \d+ s, started again/);
  advance(1000);
  assert.equal(w.state().checkedAgo, 0, 'ticking again');
  advance(10 * 60 * 1000);
  assert.deepEqual(w.state().faults, []);
  w.stop();
});

test('a 70 s stall: the evidence is gone, so the next tick finds the position lost; the dwell starts again', (t) => {
  const { w, until, seconds, second, time, alarms } = newWatch(t, { memory: true });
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
    const { w, until, seconds, time, events } = newWatch(t, { memory: true });
    w.execute({ id: 'd4', ...DROP }, APP, soon(w));
    until('holding', at(EQUATOR, 10));
    seconds(4, at(EQUATOR, 45));
    if (jump) time.system -= 3600 * 1000;
    const took = until('dragging', at(EQUATOR, 45));
    return { took, raisedT: events.find((e) => e.event === 'raised').t, droppedT: events[0].t };
  };
  const steady = run(false);
  const jumped = run(true);
  assert.equal(jumped.took, steady.took);
  assert.equal(jumped.raisedT, steady.raisedT - 3600 * 1000, 'the log tells the time it was given');
  assert.equal(jumped.droppedT, steady.droppedT);
});

test('another anchor plugin: a drop refused while it keeps a watch; one that arms after ours is shown as a conflict', (t) => {
  const plugins = [{ id: HOEKEN, enabled: true }];
  const { w, until } = newWatch(t, { memory: true, app: { getFeatures: () => ({ plugins }) } });
  const peer = (value) => w.onDelta({ context: SELF, updates: [{ $source: HOEKEN, values: [{ path: 'navigation.anchor.state', value }] }] });
  peer('on');
  assert.deepEqual(w.state().others, { enabled: [HOEKEN], armed: true, conflict: false });
  assert.equal(w.execute({ id: 'd5', ...DROP }, APP, soon(w)).reason, 'other_watch');
  peer('off');
  assert.equal(w.execute({ id: 'd6', ...DROP }, APP, soon(w)).status, 'applied');
  peer('on');
  assert.deepEqual(w.state().others, { enabled: [HOEKEN], armed: true, conflict: true });
  assert.equal(w.statusSnapshot().conflict, true);
  assert.equal(until('dragging', at(EQUATOR, 45)), 13, 'ours keeps judging');
});

test('the anchor block: ours while armed, else none', (t) => {
  const { w, until } = newWatch(t, { memory: true });
  assert.equal(w.block(), null);
  w.execute({ id: 'd7', ...DROP }, APP, soon(w));
  assert.deepEqual(w.block(), { position: { lat: 0, lon: -140 }, radius: 30 });
  until('holding', at(EQUATOR, 12));
  assert.deepEqual(w.block(), { position: { lat: 0, lon: -140 }, radius: 30, range: 12, maxRange: 12 });
  w.execute({ command: 'anchor.raise', watchId: 'id1' });
  assert.equal(w.block(), null);
});

test('settings: saved, and logged with the latest watch\'s log when there is one', (t) => {
  const { w, ...m } = newWatch(t, { memory: true });
  const set = { id: 's1', command: 'boat.settings', settings: { usualRadius: 35 } };
  assert.deepEqual(w.execute(set, APP), { id: 's1', status: 'applied', saved: true });
  assert.equal(m.store.data.settings.usualRadius, 35);
  assert.equal(w.state().settings.usualRadius, 35);
  w.execute({ id: 'd8', ...DROP }, APP, soon(w));
  w.execute({ command: 'anchor.raise', watchId: 'id1' });
  w.execute({ id: 'x9', command: 'boat.settings', settings: { nearEdge: { on: true } } }, APP);
  const last = m.watchLog.readEvents({ watchId: 'id1' }).at(-1);
  assert.deepEqual([last.k, last.changed], ['settings', { nearEdge: { on: true, margin: 10 } }]);
  assert.equal(w.execute({ id: 's2', command: 'boat.settings', settings: { usualRadius: 5 } }).reason, 'out_of_range');
});

test('results kept to the limit within their hour: a new command is busy, one without an id goes ahead', (t) => {
  const { w } = newWatch(t, { memory: true });
  for (let i = 0; i < RESULTS_KEPT; i++) w.execute({ id: `r${i}`, command: 'anchor.raise', watchId: 'x' });
  assert.deepEqual(w.execute({ id: 'one-more', ...DROP }, APP, soon(w)), { id: 'one-more', status: 'failed', reason: 'busy' });
  assert.equal(w.execute({ id: 'r5', command: 'anchor.raise', watchId: 'x' }).status, 'applied', 'known ones are still answered');
  assert.equal(w.execute(DROP).status, 'applied');
});

test('the state: the boat, its readings, the antenna, the settings, and what is not known left out', (t) => {
  const { w, second } = newWatch(t, { memory: true });
  let state = w.state();
  assert.deepEqual(state.boat, { bowDrop: { possible: false, reason: 'no_fix' } });
  assert.equal(state.runId, 'run');
  assert.deepEqual(state.channels.stereo, { canSound: false, why: 'unavailable' });
  w.readings.put('navigation.headingTrue', 1);
  w.readings.put('navigation.speedOverGround', 0.123);
  w.readings.put('environment.depth.belowTransducer', 6.5);
  w.readings.put('environment.wind.speedApparent', 7);
  w.readings.put('environment.wind.angleApparent', -0.5);
  second(at(EQUATOR, 3));
  state = w.state();
  assert.deepEqual(state.boat.fix, { method: 'GNSS Fix', satellites: 10, hdop: 0.8 });
  assert.deepEqual([state.boat.source, state.boat.reference, state.boat.age], [A, 'antenna', 0]);
  assert.deepEqual(state.boat.heading, { value: 1, type: 'true', age: 1000 });
  assert.deepEqual(state.boat.bowDrop, { possible: false, reason: 'no_offset' });
  assert.equal(state.boat.speed, 0.12);
  assert.deepEqual(state.boat.depth, { value: 6.5, below: 'transducer' });
  assert.deepEqual(state.boat.wind, { speed: 7, angle: -0.5, kind: 'apparent' });
  assert.deepEqual(state.antenna, { source: A, row: null, signalk: null, settings: null, applied: null });
  w.execute({ command: 'boat.settings', settings: { antenna: { fromBow: 4, fromCenter: 0 } } });
  state = w.state();
  assert.deepEqual(state.antenna.settings, { source: A, fromBow: 4, fromCenter: 0 });
  assert.equal(state.antenna.applied, 'settings');
  assert.deepEqual(state.boat.bowDrop, { possible: true });
  assert.deepEqual(state.settings.effective, { bowHeight: null });
  assert.deepEqual(state.log, { full: false });
});

test('antenna offsets: refused with no receiver followed, and kept for their receiver after a switch', (t) => {
  const { w, time, second } = newWatch(t, { memory: true });
  const offsets = { command: 'boat.settings', settings: { antenna: { fromBow: 20, fromCenter: 0 } } };
  const refused = w.execute({ id: 'c1', ...offsets }, APP);
  assert.deepEqual([refused.status, refused.reason, w.settings.antenna], ['failed', 'invalid_setting', null]);
  second(EQUATOR);
  assert.equal(w.execute({ id: 'c2', ...offsets }, APP).status, 'applied');
  assert.deepEqual(w.settings.antenna, { source: A, fromBow: 20, fromCenter: 0 });
  for (let i = 0; i < 6; i++) {
    time.advance(1000);
    w.onDelta(n2kFix(B, EQUATOR));
    w.tick();
  }
  assert.equal(w.fixes.current, B);
  assert.equal(w.state().antenna.applied, null);
  assert.equal(w.fixes.offsetsFor(A, w.settings.antenna).applied, 'settings');
});

test('listeners that throw: the stereo still told, the other listeners still called, and nothing thrown out of a tick or a command', (t) => {
  const stereo = recordingStereo();
  const { w, until, debug } = newWatch(t, { memory: true, stereo });
  const fail = () => {
    throw new Error('listener');
  };
  const alarms = [];
  w.on('alarm', fail);
  w.on('alarm', (a) => alarms.push(a.action));
  for (const event of ['state', 'status', 'event']) w.on(event, fail);
  assert.equal(w.execute({ id: 'c1', ...DROP }, APP, soon(w)).status, 'applied');
  until('holding', at(EQUATOR, 20));
  until('dragging', at(EQUATOR, 45));
  assert.deepEqual(stereo.demands, [{ audible: true, resound: true }]);
  assert.deepEqual(alarms, ['raised']);
  assert.ok(debug.some((line) => line.includes("'alarm' listener failed")));
});

test('commands from the app or Saillogger: an id needed, a drop\'s deadline needed, and no silence of all', (t) => {
  const { w, until } = newWatch(t, { memory: true });
  const SAILLOGGER = { via: 'saillogger' };
  const busy = (id) => ({ id, status: 'failed', reason: 'busy', detail: 'clock_untrusted' });
  assert.deepEqual(w.execute(DROP, APP, soon(w)), { id: null, status: 'failed', reason: 'unsupported' });
  assert.deepEqual(w.execute({ id: 'x'.repeat(129), ...DROP }, APP, soon(w)), { id: null, status: 'failed', reason: 'unsupported' });
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, APP), busy('c1'));
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, SAILLOGGER, { deadline: NaN }), busy('c1'));
  const applied = w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  assert.equal(applied.status, 'applied', 'nothing kept of the drops without a deadline');
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, SAILLOGGER), applied, 'sent again: its result, with no deadline');
  assert.deepEqual(w.execute({ id: 'c4', ...DROP }, SAILLOGGER), busy('c4'));
  until('dragging', at(EQUATOR, 45));
  assert.equal(w.execute({ id: 'c2', command: 'anchor.silence', all: true }, APP).reason, 'unsupported');
  assert.equal(w.execute({ id: 'c3', command: 'anchor.silence', all: true }, SAILLOGGER).reason, 'unsupported');
  assert.equal(w.state().incidents[0].silenced, undefined);
  assert.equal(w.execute({ command: 'anchor.silence', all: true }, { via: 'stereo' }).status, 'applied');
  assert.equal(w.state().incidents[0].silenced.left, 300);
});

test('a command sent again: the result it had, saved or not, whatever was saved since', (t) => {
  const { w, store } = newWatch(t, { memory: true });
  const first = w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  assert.equal(first.saved, true);
  store.failure = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  assert.equal(w.execute({ id: 'c2', command: 'boat.settings', settings: { usualRadius: 31 } }, APP).saved, false);
  assert.deepEqual(w.execute({ id: 'c1', ...DROP }, APP, soon(w)), first);
  const adjust = { id: 'c3', command: 'anchor.adjust', watchId: 'id1', revision: 1, radius: 50 };
  const unsaved = w.execute(adjust, APP);
  assert.equal(unsaved.saved, false);
  store.failure = null;
  assert.equal(w.execute({ id: 'c4', command: 'boat.settings', settings: { usualRadius: 32 } }, APP).saved, true);
  assert.deepEqual(w.execute(adjust, APP), unsaved);
});

test('a result not saved when it was made: the same when sent again, after another command is saved and after a restart', (t) => {
  const store = new MemoryStateStore();
  const { w } = newWatch(t, { store });
  const drop = { id: 'c1', ...DROP };
  store.failure = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  const first = w.execute(drop, APP, soon(w));
  assert.deepEqual([first.status, first.saved], ['applied', false]);
  store.failure = null;
  const settings = { id: 'c2', command: 'boat.settings', settings: { usualRadius: 31 } };
  const second = w.execute(settings, APP);
  assert.equal(second.saved, true);
  assert.deepEqual(w.execute(drop, APP, soon(w)), first);
  w.stop();
  const next = newWatch(t, { store });
  assert.deepEqual(next.w.execute(drop, APP, soon(next.w)), first);
  assert.deepEqual(next.w.execute(settings, APP), second);
});

test('state.json.corrupt with no state.json: the recovery still shown, and drops tapped before this run refused', (t) => {
  const dir = tmpdir(t);
  fs.mkdirSync(path.join(dir, 'anchor-watch'));
  fs.writeFileSync(`${stateFile(dir)}.corrupt`, '{"v":1,"watch":');
  const { w, time } = newWatch(t, { dir });
  assert.deepEqual(w.state().faults, ['recovery_needed']);
  assert.deepEqual(readState(dir).recovery, { since: BASE, notice: true, cutoff: true });
  assert.equal(w.execute({ id: 'old', ...DROP }, APP, { deadline: time.mono + 60000 - 1 }).reason, 'expired');
});

test('a stored watch whose radius cannot be: set aside, the recovery shown, not armed', (t) => {
  const dir = tmpdir(t);
  fs.mkdirSync(path.join(dir, 'anchor-watch'));
  fs.writeFileSync(stateFile(dir), JSON.stringify({ v: 1, watch: { watchId: 'W1', revision: 1, radius: 30000, anchor: EQUATOR } }));
  const { w } = newWatch(t, { dir });
  assert.deepEqual([w.state().watch.state, w.state().faults], ['disarmed', ['recovery_needed']]);
  assert.ok(fs.existsSync(`${stateFile(dir)}.corrupt`));
});

test('a drop that cannot be saved removes no log; the next one saved keeps its own and the one before it', (t) => {
  const dir = tmpdir(t);
  const { w } = newWatch(t, { dir });
  const logs = () => fs.readdirSync(path.join(dir, 'anchor-watch', 'log')).sort();
  const drop = (id) => w.execute({ id, ...DROP }, APP, soon(w));
  const weigh = (id, watchId) => w.execute({ id, command: 'anchor.raise', watchId }, APP);
  const first = drop('d1');
  weigh('r1', first.watchId);
  const second = drop('d2');
  weigh('r2', second.watchId);
  assert.deepEqual(logs(), [first.watchId, second.watchId].sort());
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === stateFile(dir)) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    return rename(from, to);
  });
  const third = drop('d3');
  assert.equal(third.saved, false);
  assert.deepEqual(logs(), [first.watchId, second.watchId, third.watchId].sort());
  fault.mock.restore();
  assert.equal(weigh('r3', third.watchId).saved, true);
  const fourth = drop('d4');
  assert.equal(fourth.saved, true);
  assert.deepEqual(logs(), [third.watchId, fourth.watchId].sort());
});

test('a move: the anchor placed by whoever moved it, a resize leaving that as it was', (t) => {
  const { w } = newWatch(t, { memory: true });
  const SECOND = { via: 'app', member: 'N', phone: 'Q' };
  w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  assert.deepEqual(w.state().watch.anchor.by, APP);
  const move = { id: 'c2', command: 'anchor.adjust', watchId: 'id1', revision: 1, placement: { type: 'position', kind: 'chart', position: at(EQUATOR, 4) } };
  assert.equal(w.execute(move, SECOND).status, 'applied');
  assert.deepEqual(w.state().watch.anchor.by, SECOND);
  assert.equal(w.execute({ id: 'c3', command: 'anchor.adjust', watchId: 'id1', revision: 2, radius: 50 }, APP).status, 'applied');
  assert.deepEqual(w.state().watch.anchor.by, SECOND);
});

test('track points on the minutes counted from the first fix, timed at each minute\'s last fix, through a gap in the fixes', (t) => {
  const { w, seconds, watchLog } = newWatch(t, { memory: true });
  w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  seconds(90, at(EQUATOR, 10));
  seconds(45);
  seconds(65, at(EQUATOR, 10));
  const points = watchLog.readTrack({ watchId: 'id1' });
  assert.deepEqual(points.map((p) => p.n), [60, 30, 45]);
  assert.deepEqual(points.map((p) => p.t - BASE), [60000, 90000, 180000]);
});

test('the wind in a track point: a true reading in place of an apparent one, and the strongest of its kind', (t) => {
  const { w, second, seconds, watchLog } = newWatch(t, { memory: true });
  w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  for (const [path, speed] of [['speedApparent', 12], ['speedTrue', 7], ['speedTrue', 8], ['speedTrue', 6]]) {
    w.readings.put(`environment.wind.${path}`, speed);
    second(at(EQUATOR, 10));
  }
  seconds(11, at(EQUATOR, 10));
  w.readings.put('environment.wind.speedApparent', 13);
  seconds(60, at(EQUATOR, 10));
  const [point] = watchLog.readTrack({ watchId: 'id1' });
  assert.deepStrictEqual(point.w, { s: 8, k: 'true' });
});

test('the furthest: saved at most every 10 s, and tried again after a save that fails', (t) => {
  const { w, second, store } = newWatch(t, { memory: true });
  w.execute({ id: 'c1', ...DROP }, APP, soon(w));
  for (let i = 0; i < 3; i++) second(at(EQUATOR, 10));
  const saves = store.saves;
  for (let i = 0; i < 20; i++) second(at(EQUATOR, 11 + 2 * i));
  assert.equal(store.saves - saves, 2, 'growing two metres a second, saved twice in 20 s');
  store.failure = Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
  for (let i = 0; i < 25; i++) second(at(EQUATOR, 60));
  assert.equal(store.saves - saves, 2);
  store.failure = null;
  for (let i = 0; i < 12; i++) second(at(EQUATOR, 60));
  assert.equal(store.data.watch.furthest.distance, 60, 'saved once it can be, the failed saves not taken for one');
});

test('a restart after the furthest grew in the track but not in state.json: the track\'s furthest since the last change', (t) => {
  const dir = tmpdir(t);
  const first = newWatch(t, { dir });
  first.w.execute({ id: 'c1', ...DROP }, APP, soon(first.w));
  first.seconds(20, at(EQUATOR, 10));
  first.w.store.save = () => {
    throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
  };
  first.seconds(61, at(EQUATOR, 21));
  assert.equal(readState(dir).watch.furthest.distance, 10);
  first.w.log.sync();
  const again = newWatch(t, { dir, wall0: first.time.system + 5000 });
  assert.equal(again.w.state().watch.furthest.distance, 21);
  const moved = { id: 'c2', command: 'anchor.adjust', watchId: 'id1', revision: 1, placement: { type: 'position', kind: 'chart', position: at(EQUATOR, 2) } };
  assert.equal(again.w.execute(moved, APP).saved, true);
  again.w.log.sync();
  const after = newWatch(t, { dir, wall0: again.time.system + 5000 });
  assert.equal(after.w.state().watch.furthest, undefined, 'points from before the move left out');
});

test('the wall time: navigation.datetime from the receiver followed, not another\'s, else the session clock\'s', (t) => {
  const { w, time, clock } = newWatch(t, { memory: true });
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
