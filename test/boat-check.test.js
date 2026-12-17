'use strict';

/*
 * The boat check on a stand-in Signal K server and the test's timers: what
 * it hears, what it finds, and that it sends nothing.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { BoatCheck } = require('../lib/local/boat-check');
const { Clock } = require('../lib/clock');
const { FakeClock } = require('./helpers/mdns');

const HEADING = { pgn: 127250, src: 3, dst: 255, fields: { heading: 1.2 } };

/** A Signal K server: every event a plugin emits on it is kept in `emitted`. */
class N2kApp extends EventEmitter {
  constructor(version = '2.38.0') {
    super();
    this.config = { version };
    this.emitted = [];
  }

  /** A message from NMEA 2000, as canboatjs gives it to plugins. */
  hear(msg) {
    super.emit('N2KAnalyzerOut', msg);
  }

  emit(event, ...args) {
    this.emitted.push(event);
    return super.emit(event, ...args);
  }
}

/** A check on `app` and the test's timers, `time`: { app, time, check, answers, lines, ask() }. */
function rig({ app = new N2kApp(), gx, time = new FakeClock(1000) } = {}) {
  const lines = [];
  const check = new BoatCheck({ app, gx, clock: new Clock({ monotonic: time.now }), timers: time, log: (line) => lines.push(line) });
  const answers = [];
  const ask = () => check.request((findings) => answers.push(findings));
  return { app, time, check, answers, lines, ask };
}

test('no NMEA 2000 data: answered after 3 s with exactly what the check tells, nothing sent, and no check after', () => {
  const { app, time, answers, lines, ask } = rig();
  ask();
  time.advance(2999);
  assert.deepEqual(answers, []);
  time.advance(1);
  assert.deepEqual(answers, [{ nmea2000: false, gx: false, gxName: null, signalkVersion: '2.38.0' }]);
  assert.deepEqual(Object.keys(answers[0]), ['nmea2000', 'gx', 'gxName', 'signalkVersion']);
  time.advance(20000);
  assert.equal(time.pending, 0, 'no check after');
  assert.deepEqual(app.emitted, [], 'nothing sent');
  assert.deepEqual(lines, ['boat check: NMEA 2000 no']);
});

test('NMEA 2000 data while it listens, on a Victron GX: yes, and nothing sent', () => {
  const { app, time, answers, lines, ask } = rig({ gx: { gx: true, gxName: 'Ekrano GX' } });
  ask();
  time.advance(2500);
  app.hear(HEADING);
  time.advance(500);
  assert.deepEqual(answers, [{ nmea2000: true, gx: true, gxName: 'Ekrano GX', signalkVersion: '2.38.0' }]);
  assert.deepEqual(app.emitted, []);
  assert.deepEqual(lines, ['boat check: NMEA 2000 yes']);
});

test('data heard only before the check or after it: not its data', () => {
  const { app, time, answers, ask } = rig();
  app.hear(HEADING);
  ask();
  time.advance(3000);
  app.hear(HEADING);
  assert.deepEqual(answers.map((f) => f.nmea2000), [false]);
});

test('Signal K\'s version as the server gives it, whatever it is; null without one', () => {
  for (const [version, told] of [['2.14.1', '2.14.1'], ['master', 'master'], [2, '2'], [null, null], [undefined, null]]) {
    const { time, answers, ask } = rig({ app: Object.assign(new N2kApp(), { config: { version } }) });
    ask();
    time.advance(3000);
    assert.equal(answers[0].signalkVersion, told, String(version));
  }
  const bare = rig({ app: Object.assign(new N2kApp(), { config: undefined }) });
  bare.ask();
  bare.time.advance(3000);
  assert.equal(bare.answers[0].signalkVersion, null, 'no config');
});

test('a server it cannot listen to: NMEA 2000 not known, and nothing sent', () => {
  const emitted = [];
  const deaf = rig({ app: { config: { version: '2.38.0' }, emit: (event) => emitted.push(event) } });
  deaf.ask();
  deaf.time.advance(3000);
  assert.deepEqual(deaf.answers, [{ nmea2000: null, gx: false, gxName: null, signalkVersion: '2.38.0' }]);
  assert.deepEqual(deaf.lines, ['boat check: NMEA 2000 unknown']);
  assert.deepEqual(emitted, []);
});

test('its listener never throws, whatever it is handed', () => {
  const { app, time, answers, ask } = rig();
  ask();
  const unreadable = { get pgn() { throw new Error('unreadable'); } };
  for (const msg of [null, 7, 'text', {}, unreadable]) assert.doesNotThrow(() => app.hear(msg));
  time.advance(3000);
  assert.equal(answers.length, 1);
});

test('what is not an object with a PGN is not a message: no data', () => {
  const { app, time, answers, ask } = rig();
  ask();
  for (const msg of [null, undefined, 7, 'text', true, {}, { src: 3, fields: {} }, { pgn: null }, { pgn: '' }, { pgn: '127250' }, { pgn: 1.5 }]) {
    app.hear(msg);
  }
  time.advance(3000);
  assert.deepEqual(answers.map((f) => f.nmea2000), [false]);
});

test('an answer that cannot be sent, at once or when a check ends: logged, and the others answered', () => {
  const { time, check, answers, lines, ask } = rig();
  const closed = () => {
    throw new Error('closed');
  };
  check.request(closed);
  ask();
  time.advance(3000);
  assert.doesNotThrow(() => check.request(closed));
  ask();
  assert.equal(answers.length, 2);
  assert.deepEqual(lines, [
    'boat check: NMEA 2000 no',
    'boat check: an answer could not be sent (closed)',
    'boat check: an answer could not be sent (closed)',
  ]);
});

test('a check starts at most once every 10 s: asked while one runs, it joins it; within 10 s of its start, it gets its findings at once', () => {
  const { app, time, check } = rig();
  const answers = [[], [], [], []];
  check.request((f) => answers[0].push(f));
  time.advance(1000);
  app.hear(HEADING);
  check.request((f) => answers[1].push(f));
  assert.equal(time.pending, 1, 'joined');
  time.advance(1999);
  assert.deepEqual(answers[0], []);
  time.advance(1);
  assert.deepEqual(answers[0].map((f) => f.nmea2000), [true]);
  assert.deepEqual(answers[1], answers[0], 'both answered as it ends');
  time.advance(6999);
  check.request((f) => answers[2].push(f));
  assert.deepEqual(answers[2], answers[0], '9.999 s after its start: at once');
  assert.equal(time.pending, 0, 'no new check');
  time.advance(1);
  check.request((f) => answers[3].push(f));
  assert.equal(time.pending, 1, '10 s after its start: a new check');
  assert.deepEqual(answers[3], []);
  time.advance(3000);
  assert.deepEqual(answers[3].map((f) => f.nmea2000), [false], 'what it heard itself');
  assert.deepEqual(answers.map((a) => a.length), [1, 1, 1, 1], 'each answered once');
});

test('one listener for every check, a later BoatCheck\'s on the same server too, as after a session restart: added once, never removed', () => {
  const app = new N2kApp();
  const time = new FakeClock(1000);
  const added = [];
  const on = app.on.bind(app);
  app.on = (event, listener) => {
    added.push(event);
    return on(event, listener);
  };
  app.removeListener = () => assert.fail('a listener removed');
  app.off = app.removeListener;
  const first = rig({ app, time });
  for (let i = 0; i < 3; i++) {
    first.ask();
    app.hear(HEADING);
    time.advance(10000);
  }
  first.ask();
  first.check.stop();
  const second = rig({ app, time });
  second.ask();
  app.hear(HEADING);
  time.advance(3000);
  assert.deepEqual([...first.answers, ...second.answers].map((f) => f.nmea2000), [true, true, true, true], 'every check heard the data');
  assert.deepEqual(added, ['N2KAnalyzerOut']);
  assert.equal(app.listenerCount('N2KAnalyzerOut'), 1);
});

test('stopped while a check runs: its timer cleared, nothing answered or logged, and no check after', () => {
  for (const at of [1000, 2999]) {
    const { app, time, check, answers, lines, ask } = rig();
    ask();
    app.hear(HEADING);
    time.advance(at);
    assert.equal(app.listenerCount('N2KAnalyzerOut'), 1);
    assert.equal(time.pending, 1);
    check.stop();
    assert.equal(time.pending, 0, `at ${at} ms`);
    ask();
    time.advance(20000);
    assert.deepEqual(answers, []);
    assert.equal(time.pending, 0, 'none after');
    assert.equal(app.listenerCount('N2KAnalyzerOut'), 1, 'its listener kept');
    assert.deepEqual(lines, []);
    assert.deepEqual(app.emitted, []);
  }
  const idle = rig();
  idle.check.stop();
  idle.ask();
  idle.time.advance(20000);
  assert.deepEqual([idle.answers, idle.app.listenerCount('N2KAnalyzerOut'), idle.time.pending], [[], 0, 0], 'stopped idle: none after');
});
