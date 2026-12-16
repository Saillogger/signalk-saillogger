'use strict';

/*
 * The boat check on a stand-in Signal K server and the test's timers: what
 * it sends to NMEA 2000, what it hears, and what it finds.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { BoatCheck } = require('../lib/local/boat-check');
const { Clock } = require('../lib/clock');
const { FakeClock } = require('./helpers/mdns');
const { statusMessage } = require('./helpers/fusion');

const REQUEST = { pgn: 59904, dst: 255, prio: 6, fields: { pgn: 60928 } };
// A Fusion media player's claim: as Signal K names its fields, by numbers, and in canboat's words.
const FUSION = { manufacturerCode: 'Fusion Electronics', deviceClass: 'Entertainment', deviceFunction: 130 };
const FUSION_NUMBERS = { manufacturerCode: 419, deviceClass: 125, deviceFunction: 130 };
const FUSION_WORDS = { 'Manufacturer Code': 'Fusion Electronics', 'Device Class': 'Entertainment', 'Device Function': 'Multimedia Player' };
const OTHER = { manufacturerCode: 'Other Maker', deviceClass: 'Navigation', deviceFunction: 130 };
const HEADING = { pgn: 127250, src: 3, dst: 255, fields: { heading: 1.2 } };

/** A Signal K server: what is sent to NMEA 2000 is kept in `sent`. */
class N2kApp extends EventEmitter {
  constructor(version = '2.38.0') {
    super();
    this.config = { version };
    this.sent = [];
  }

  emit(event, ...args) {
    if (event === 'nmea2000JsonOut') this.sent.push(args[0]);
    return super.emit(event, ...args);
  }
}

/** A device's address claim, as canboatjs gives it. */
function claim(src, fields) {
  return { pgn: 60928, src, dst: 255, prio: 6, description: 'ISO Address Claim', fields };
}

/** Devices that answer each request for address claims, 50 ms later: [[address, fields]]. */
function onBus(app, time, devices) {
  app.on('nmea2000JsonOut', (msg) => {
    if (msg.pgn !== 59904 || msg.fields.pgn !== 60928) return;
    time.setTimeout(() => {
      for (const [src, fields] of devices) app.emit('N2KAnalyzerOut', claim(src, fields));
    }, 50);
  });
}

/**
 * Signal K's own NMEA 2000 device, at `address`, as canboatjs makes one: it
 * answers a request at once, inside the server, gives the request its
 * address, and its claim comes back once more later, through the stream.
 * `atOnce` or `stamps` false leaves out one of the first two.
 */
function ownDevice(app, time, { address = 101, atOnce = true, stamps = true } = {}) {
  app.on('nmea2000JsonOut', (request) => {
    if (request.pgn !== 59904 || request.fields.pgn !== 60928) return;
    if (atOnce) app.emit('N2KAnalyzerOut', claim(address, OTHER));
    if (stamps) request.src = address;
    time.setTimeout(() => app.emit('N2KAnalyzerOut', claim(address, OTHER)), 20);
  });
}

/** A check on `app` and the test's timers, `time`: { app, time, check, answers, lines, ask() }. */
function rig({ app = new N2kApp(), gx, time = new FakeClock(1000) } = {}) {
  const lines = [];
  const check = new BoatCheck({ app, gx, clock: new Clock({ monotonic: time.now }), timers: time, log: (line) => lines.push(line) });
  const answers = [];
  const ask = () => check.request((findings) => answers.push(findings));
  return { app, time, check, answers, lines, ask };
}

const verdicts = (f) => [f.nmea2000, f.canSend, f.fusion];

test('no NMEA 2000 data: one request, at once, and no other; nothing known of what it can send or of a Fusion', () => {
  const { app, time, answers, lines, ask } = rig();
  ask();
  assert.deepEqual(app.sent, [{ pgn: 59904, dst: 255, prio: 6, fields: { pgn: 60928 } }], 'an ISO request for address claims, to every device');
  time.advance(2999);
  assert.deepEqual(answers, []);
  time.advance(1);
  assert.deepEqual(answers, [{
    nmea2000: false, canSend: null, fusion: null, gx: false, gxName: null, signalkVersion: '2.38.0', signalkForStereo: true,
  }]);
  time.advance(20000);
  assert.equal(app.sent.length, 1, 'no retry');
  assert.deepEqual(lines, ['boat check: NMEA 2000 no, can send unknown, Fusion unknown']);
});

test('devices answer, a Fusion media player among them: Signal K can send, and a Fusion is there, its claim named, numbered or in canboat\'s words', () => {
  for (const fusion of [FUSION, FUSION_NUMBERS, FUSION_WORDS]) {
    const { app, time, answers, lines, ask } = rig({ gx: { gx: true, gxName: 'Ekrano GX' } });
    onBus(app, time, [[3, OTHER], [43, fusion]]);
    ask();
    time.advance(3000);
    assert.deepEqual(answers, [{
      nmea2000: true, canSend: true, fusion: true, gx: true, gxName: 'Ekrano GX', signalkVersion: '2.38.0', signalkForStereo: true,
    }], JSON.stringify(fusion));
    assert.equal(app.sent.length, 1, 'answered: no retry');
    assert.deepEqual(lines, ['boat check: NMEA 2000 yes, can send yes, Fusion yes']);
  }
});

test('devices answer, none a Fusion media player: Signal K can send, and no Fusion is there', () => {
  const { app, time, answers, lines, ask } = rig();
  onBus(app, time, [[3, OTHER], [52, { ...FUSION, deviceFunction: 140 }]]);
  ask();
  time.advance(3000);
  assert.deepEqual(answers.map(verdicts), [[true, true, false]]);
  assert.deepEqual(lines, ['boat check: NMEA 2000 yes, can send yes, Fusion no']);
});

test('data flows and nothing answers: asked once more at 3 s, then Signal K cannot send and a Fusion is not known, at 6 s', () => {
  const { app, time, answers, ask } = rig();
  ask();
  time.advance(1000);
  app.emit('N2KAnalyzerOut', HEADING);
  time.advance(1999);
  assert.equal(app.sent.length, 1);
  time.advance(1);
  assert.deepEqual(app.sent, [REQUEST, REQUEST], 'asked again');
  time.advance(2999);
  assert.deepEqual(answers, []);
  time.advance(1);
  assert.deepEqual(answers.map(verdicts), [[true, false, null]]);
  time.advance(20000);
  assert.equal(app.sent.length, 2, 'asked again once only');
});

test('a device that answers only the request sent again: Signal K can send', () => {
  const { app, time, answers, ask } = rig();
  app.on('nmea2000JsonOut', () => {
    if (app.sent.length === 2) time.setTimeout(() => app.emit('N2KAnalyzerOut', claim(3, OTHER)), 50);
  });
  ask();
  app.emit('N2KAnalyzerOut', HEADING);
  time.advance(6000);
  assert.deepEqual(answers.map(verdicts), [[true, true, false]]);
});

test('a Fusion\'s status, and nothing answers: a Fusion is there, and Signal K cannot send', () => {
  const { app, time, answers, ask } = rig();
  ask();
  app.emit('N2KAnalyzerOut', statusMessage('power', { state: 'On' }));
  time.advance(3000);
  assert.equal(app.sent.length, 2);
  time.advance(3000);
  assert.deepEqual(answers.map(verdicts), [[true, false, true]]);
});

test('Signal K\'s own device, answering inside the server: not heard, so with nothing else on the bus, nothing is known but that there is no data', () => {
  const { app, time, answers, ask } = rig();
  ownDevice(app, time);
  ask();
  time.advance(3000);
  assert.deepEqual(answers.map(verdicts), [[false, null, null]]);
  assert.equal(app.sent.length, 1, 'no data: no retry');
});

test('Signal K\'s own device and another device on the bus: the other\'s claim tells that Signal K can send', () => {
  const { app, time, answers, ask } = rig();
  ownDevice(app, time);
  onBus(app, time, [[3, OTHER]]);
  ask();
  time.advance(3000);
  assert.deepEqual(answers.map(verdicts), [[true, true, false]]);
});

test('Signal K\'s own address, from what is heard while the request is being sent, when canboatjs does not give it the request', () => {
  const { app, time, answers, ask } = rig();
  ownDevice(app, time, { stamps: false });
  ask();
  time.advance(3000);
  assert.deepEqual(answers.map(verdicts), [[false, null, null]]);
});

test('Signal K\'s own address, from the one canboatjs gives the request, when its device does not answer at once', () => {
  const { app, time, answers, ask } = rig();
  ownDevice(app, time, { atOnce: false });
  ask();
  time.advance(3000);
  assert.deepEqual(answers.map(verdicts), [[false, null, null]]);
});

test('a claim counts only from an address, 0 to 253: one from 254, a device that cannot claim one, or from none, is data but neither an answer nor a Fusion', () => {
  const answer = [true, true, true];
  const data = [true, false, null];
  for (const [src, found] of [[0, answer], [253, answer], ['43', answer], [254, data], [-1, data], [undefined, data]]) {
    const { app, time, answers, ask } = rig();
    onBus(app, time, [[src, FUSION]]);
    ask();
    time.advance(6000);
    assert.deepEqual(answers.map(verdicts), [found], String(src));
  }
});

test('Signal K 2.14, whose output does not take field ids: not for the stereo, and nothing sent, so whether it can send is not known', () => {
  const { app, time, answers, ask } = rig({ app: new N2kApp('2.14.1') });
  ask();
  app.emit('N2KAnalyzerOut', HEADING);
  time.advance(3000);
  assert.deepEqual(app.sent, []);
  assert.deepEqual(answers, [{
    nmea2000: true, canSend: null, fusion: null, gx: false, gxName: null, signalkVersion: '2.14.1', signalkForStereo: false,
  }]);
});

test('a version it cannot read counts as current: the request goes, and whether it is for the stereo is not known', () => {
  for (const version of [null, 'master', '2']) {
    const { app, time, answers, ask } = rig({ app: new N2kApp(version) });
    ask();
    time.advance(3000);
    assert.deepEqual(app.sent, [REQUEST], String(version));
    assert.deepEqual([answers[0].signalkVersion, answers[0].signalkForStereo], [version, null]);
  }
});

test('a server it cannot listen to: NMEA 2000 not known; one it cannot send through: nothing asked', () => {
  const deaf = rig({ app: { config: { version: '2.38.0' }, sent: [], emit(event, msg) { this.sent.push(msg); } } });
  deaf.ask();
  deaf.time.advance(3000);
  assert.deepEqual(deaf.app.sent, [REQUEST]);
  assert.deepEqual(deaf.answers.map(verdicts), [[null, null, null]]);

  const app = new N2kApp();
  const hear = (msg) => EventEmitter.prototype.emit.call(app, 'N2KAnalyzerOut', msg);
  app.emit = undefined;
  const mute = rig({ app });
  mute.ask();
  hear(HEADING);
  hear(claim(43, FUSION));
  mute.time.advance(3000);
  assert.deepEqual(app.sent, []);
  assert.deepEqual(mute.answers.map(verdicts), [[true, null, true]], 'a Fusion\'s claim, at another device\'s request');
});

test('its listener never throws, whatever it is handed', () => {
  const { app, time, answers, ask } = rig();
  ask();
  const unreadable = { pgn: 60928, src: 3, get fields() { throw new Error('unreadable'); } };
  for (const msg of [null, 7, 'text', {}, unreadable]) assert.doesNotThrow(() => app.emit('N2KAnalyzerOut', msg));
  time.advance(3000);
  assert.equal(answers.length, 1);
});

test('what is not an object with a PGN is not a message: no data, and no retry', () => {
  const { app, time, answers, ask } = rig();
  ask();
  for (const msg of [null, undefined, 7, 'text', true, {}, { src: 3, fields: {} }]) app.emit('N2KAnalyzerOut', msg);
  time.advance(3000);
  assert.deepEqual(answers.map(verdicts), [[false, null, null]]);
  assert.equal(app.sent.length, 1);
});

test('the 0 a gateway with no device of Signal K\'s own gives the request is not taken as Signal K\'s: a Fusion at address 0 answers', () => {
  const { app, time, answers, ask } = rig();
  app.on('nmea2000JsonOut', (request) => {
    request.src = 0;
  });
  onBus(app, time, [[0, FUSION]]);
  ask();
  time.advance(3000);
  assert.deepEqual(answers.map(verdicts), [[true, true, true]]);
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
    'boat check: NMEA 2000 no, can send unknown, Fusion unknown',
    'boat check: an answer could not be sent (closed)',
    'boat check: an answer could not be sent (closed)',
  ]);
});

test('a check starts at most once every 10 s: asked while one runs, it joins it; within 10 s of its start, it gets its findings at once', () => {
  const { app, time, check } = rig();
  onBus(app, time, [[43, FUSION]]);
  const answers = [[], [], [], []];
  check.request((f) => answers[0].push(f));
  time.advance(1000);
  check.request((f) => answers[1].push(f));
  assert.equal(app.sent.length, 1, 'joined');
  time.advance(1999);
  assert.deepEqual(answers[0], []);
  time.advance(1);
  assert.equal(answers[0].length, 1);
  assert.deepEqual(answers[1], answers[0], 'both answered as it ends');
  time.advance(6999);
  check.request((f) => answers[2].push(f));
  assert.deepEqual(answers[2], answers[0], '9.999 s after its start: at once');
  assert.equal(app.sent.length, 1);
  time.advance(1);
  check.request((f) => answers[3].push(f));
  assert.equal(app.sent.length, 2, '10 s after its start: a new check');
  assert.deepEqual(answers[3], []);
  time.advance(3000);
  assert.equal(answers[3].length, 1);
  assert.deepEqual(answers.map((a) => a.length), [1, 1, 1, 1], 'each answered once');
});

test('one listener for every check, a later BoatCheck\'s on the same server too, as after a session restart: added once, never removed', () => {
  const app = new N2kApp();
  const time = new FakeClock(1000);
  onBus(app, time, [[43, FUSION]]);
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
    time.advance(10000);
  }
  first.ask();
  first.check.stop();
  const second = rig({ app, time });
  second.ask();
  time.advance(3000);
  assert.deepEqual([...first.answers, ...second.answers].map(verdicts), new Array(4).fill([true, true, true]), 'every check heard the devices');
  assert.deepEqual(added, ['N2KAnalyzerOut']);
  assert.equal(app.listenerCount('N2KAnalyzerOut'), 1);
});

test('stopped while a check runs: its timer cleared, nothing answered or logged, and no check after', () => {
  for (const at of [1000, 4000]) {
    const { app, time, check, answers, lines, ask } = rig();
    ask();
    app.emit('N2KAnalyzerOut', HEADING);
    time.advance(at);
    assert.equal(app.listenerCount('N2KAnalyzerOut'), 1);
    assert.equal(time.pending, 1);
    check.stop();
    assert.equal(time.pending, 0, `at ${at} ms`);
    const sent = app.sent.length;
    ask();
    time.advance(20000);
    assert.deepEqual(answers, []);
    assert.equal(app.sent.length, sent, 'nothing sent after');
    assert.equal(app.listenerCount('N2KAnalyzerOut'), 1, 'its listener kept');
    assert.deepEqual(lines, []);
  }
  const idle = rig();
  idle.check.stop();
  idle.ask();
  idle.time.advance(20000);
  assert.deepEqual([idle.app.sent, idle.answers, idle.app.listenerCount('N2KAnalyzerOut'), idle.time.pending], [[], [], 0, 0], 'stopped idle: none after');
});
