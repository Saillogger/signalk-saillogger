'use strict';

/*
 * The anchor alarm on the boat's NMEA 2000 displays: what Signal K is told
 * to send each second, and what a display answers, as canboatjs gives it
 * to plugins.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { Nmea2000Alarm, OVER_TIMES } = require('../lib/anchor/nmea2000');

const DRAG = Object.freeze({ key: 'drag 1', text: 'Anchor dragging' });
const LOST = Object.freeze({ key: 'lost 1', text: 'GPS lost' });

/**
 * The alarm on `app`, a Signal K with an NMEA 2000 connection it can send
 * on, its alerts counted from 1: { app, alarm, sent, second(...sounding),
 * ids(...sounding), answers, lines }: what it was told to send; a second in
 * which `sounding` sounds, and what it sent then, whole or as [id, whether
 * it sounds]; and the keys told to onAnswer.
 */
function newAlarm({ app = new EventEmitter() } = {}) {
  const sent = [];
  app.on('nmea2000JsonOut', (msg) => sent.push(msg));
  const answers = [];
  const lines = [];
  const alarm = new Nmea2000Alarm({ app, onAnswer: (key) => answers.push(key), log: (line) => lines.push(line) });
  alarm._lastId = 0;
  app.emit('nmea2000OutAvailable');
  const second = (...sounding) => {
    alarm.send(sounding);
    return sent.splice(0);
  };
  const ids = (...sounding) => second(...sounding).filter((msg) => msg.pgn === 126983).map(({ fields }) => [fields['Alert ID'], fields['Alert State'] === 2]);
  return { app, alarm, sent, second, ids, answers, lines };
}

/** A display's answer to alert `id`, with `changes` to its fields. */
function response(id, changes = {}) {
  const fields = {
    'Alert Type': 'Alarm', 'Alert Category': 'Technical', 'Alert System': 201, 'Alert Sub-System': 201, 'Alert ID': id,
    'Data Source Instance': 0, 'Data Source Index-Source': 0, 'Alert Occurrence Number': 1, 'Response Command': 'Acknowledge', ...changes,
  };
  return { pgn: 126984, src: 9, dst: 255, prio: 2, fields };
}

test('an alarm that sounds: the alert, then its text, to every device, with exactly these fields', () => {
  const { second, lines } = newAlarm();
  const alert = {
    'Alert Type': 2, 'Alert Category': 1, 'Alert System': 201, 'Alert Sub-System': 201, 'Alert ID': 1,
    'Data Source Instance': 0, 'Data Source Index-Source': 0, 'Alert Occurrence Number': 1,
  };
  const status = {
    'Temporary Silence Status': 0, 'Acknowledge Status': 0, 'Escalation Status': 0,
    'Temporary Silence Support': 1, 'Acknowledge Support': 1, 'Escalation Support': 0,
    'Trigger Condition': 1, 'Threshold Status': 1, 'Alert Priority': 0, 'Alert State': 2,
  };
  const text = { 'Language ID': 0, 'Alert Text Description': 'Anchor dragging', 'Alert Location Text Description': '' };
  const sounds = [
    { pgn: 126983, prio: 2, dst: 255, fields: { ...alert, ...status } },
    { pgn: 126985, prio: 2, dst: 255, fields: { ...alert, ...text } },
  ];
  assert.deepEqual(second(DRAG), sounds);
  assert.deepEqual(second(DRAG), sounds, 'the same every second');
  assert.deepEqual(second(), [
    { pgn: 126983, prio: 2, dst: 255, fields: { ...alert, ...status, 'Acknowledge Status': 1, 'Threshold Status': 0, 'Alert State': 1 } },
  ], 'over: acknowledged and back to normal, without its text');
  assert.deepEqual(lines, ['NMEA 2000 alarm: "Anchor dragging", alert 1, goes out']);
});

test('one that no longer sounds goes out 5 seconds more, as over; when it sounds again, it is a new alert, whether that is out still or not', () => {
  const { ids, second } = newAlarm();
  assert.deepEqual([ids(DRAG), ids(DRAG)], [[[1, true]], [[1, true]]]);
  for (let i = 0; i < OVER_TIMES; i++) assert.deepEqual(ids(), [[1, false]]);
  assert.equal(OVER_TIMES, 5);
  assert.deepEqual(second(), [], 'then nothing');
  assert.deepEqual(ids(DRAG), [[2, true]]);
  assert.deepEqual(ids(), [[2, false]]);
  assert.deepEqual(ids(DRAG), [[3, true], [2, false]], 'the one before still over');
  assert.deepEqual(ids(DRAG, LOST), [[3, true], [4, true], [2, false]], 'another alarm: an alert of its own');
  assert.deepEqual(ids(LOST), [[4, true], [2, false], [3, false]]);
  assert.deepEqual(ids({ ...LOST, key: 'lost 2' }), [[5, true], [2, false], [3, false], [4, false]], 'the same alarm, sounding again before it was silenced');
});

test('the order: as given, each alert with its text, then those that are over', () => {
  const { second } = newAlarm();
  const sent = (...sounding) => second(...sounding).map(({ pgn, fields }) => [pgn, fields['Alert ID']]);
  assert.deepEqual(sent(LOST), [[126983, 1], [126985, 1]]);
  assert.deepEqual(sent(DRAG, LOST), [[126983, 2], [126985, 2], [126983, 1], [126985, 1]]);
  assert.deepEqual(sent(DRAG), [[126983, 2], [126985, 2], [126983, 1]]);
});

test('the ids: from a random one, up to 60000, then 1 again', (t) => {
  const first = (random) => {
    t.mock.method(Math, 'random', () => random);
    const app = new EventEmitter();
    const ids = [];
    app.on('nmea2000JsonOut', ({ pgn, fields }) => pgn === 126983 && ids.push(fields['Alert ID']));
    new Nmea2000Alarm({ app }).send([DRAG, LOST]);
    return ids;
  };
  assert.deepEqual([first(0), first(0.5), first(1 - 2 ** -53)], [[1, 2], [30001, 30002], [60000, 1]]);
});

test('a display\'s answer to an alert that sounds, an Acknowledge or a Temporary Silence: told by its key; none to one that is over', () => {
  const { app, ids, answers, lines } = newAlarm();
  ids(DRAG, LOST);
  app.emit('N2KAnalyzerOut', response(2));
  assert.deepEqual(answers, ['lost 1']);
  assert.equal(lines.at(-1), 'NMEA 2000 alarm: alert 2 acknowledged on the display at address 9');
  assert.deepEqual(ids(DRAG), [[1, true], [2, false]]);
  app.emit('N2KAnalyzerOut', response(2));
  assert.deepEqual(answers, ['lost 1'], 'over: its answers not taken');
  app.emit('N2KAnalyzerOut', response(1, { 'Response Command': 'Temporary Silence' }));
  assert.deepEqual(answers, ['lost 1', 'drag 1']);
  assert.deepEqual(ids(DRAG), [[1, true], [2, false]], 'while it sounds on, the same alert');
});

test('a display\'s answer with the names newer versions of canboatjs give its fields, alone or beside the others', () => {
  const newer = { alertSystem: 201, alertSubSystem: 201, alertId: 1, responseCommand: 'Acknowledge' };
  for (const fields of [newer, { ...response(1).fields, ...newer }]) {
    const { app, ids, answers } = newAlarm();
    ids(DRAG);
    app.emit('N2KAnalyzerOut', { ...response(1), fields });
    assert.deepEqual(answers, ['drag 1']);
  }
});

test('no answer to these alerts, and nothing taken: another device\'s alert, another id, another command, or anything else heard', () => {
  const { app, ids, answers, lines } = newAlarm();
  ids(DRAG);
  const others = [
    response(2), response('1'), response(1, { 'Alert System': 200 }), response(1, { 'Alert Sub-System': 0 }),
    response(1, { 'Response Command': 'Test Command off' }), response(1, { 'Response Command': 'Test Command on' }), response(1, { 'Response Command': 0 }),
    { ...response(1), pgn: 126983 }, { pgn: 126984 }, { pgn: 126984, fields: {} }, { pgn: 126984, fields: 'x' }, null, undefined, 'x', 7,
  ];
  for (const other of others) assert.doesNotThrow(() => app.emit('N2KAnalyzerOut', other));
  assert.deepEqual([answers, lines.length, ids(DRAG)], [[], 1, [[1, true]]]);
});

test('an answer that cannot be taken is logged, never thrown into Signal K', () => {
  const app = new EventEmitter();
  const lines = [];
  const onAnswer = () => {
    throw new Error('stuck');
  };
  const alarm = new Nmea2000Alarm({ app, onAnswer, log: (line) => lines.push(line) });
  alarm._lastId = 0;
  alarm.send([DRAG]);
  assert.doesNotThrow(() => app.emit('N2KAnalyzerOut', response(1)));
  assert.equal(lines.at(-1), 'NMEA 2000 alarm: an answer could not be taken (stuck)');
});

test('whether Signal K can send: once it says so, and not for a connection that only listens; sent all the same, for one that comes meanwhile', () => {
  const app = new EventEmitter();
  const lines = [];
  const sent = [];
  app.on('nmea2000JsonOut', (msg) => sent.push(msg.pgn)); // Signal K counts what goes to every connection, those that only listen too
  const alarm = new Nmea2000Alarm({ app, log: (line) => lines.push(line) });
  alarm._lastId = 0;
  assert.equal(alarm.connected, false);
  alarm.send([DRAG]);
  assert.deepEqual(lines, ['NMEA 2000 alarm: "Anchor dragging", alert 1, has no NMEA 2000 connection to go out on']);
  assert.deepEqual(sent, [126983, 126985]);
  app.emit('nmea2000OutAvailable');
  assert.equal(alarm.connected, true);
  assert.equal(new Nmea2000Alarm({ app }).connected, true, 'said once: known when the plugin starts again');
  const said = Object.assign(new EventEmitter(), { isNmea2000OutAvailable: true });
  assert.equal(new Nmea2000Alarm({ app: said }).connected, true, 'said before the plugin was loaded');
  const none = new Nmea2000Alarm({ app: {} });
  assert.equal(none.connected, false, 'a server without events');
  assert.doesNotThrow(() => {
    none.send([DRAG]);
    none.stop();
  });
});

test('its listeners: one of each an app, however often the plugin starts; the answers go to the alarm that sent an alert last, until that stops', () => {
  const app = new EventEmitter();
  const listeners = () => ['N2KAnalyzerOut', 'nmea2000OutAvailable'].map((event) => app.listenerCount(event));
  const first = newAlarm({ app });
  first.second(DRAG);
  assert.deepEqual(listeners(), [1, 1]);
  first.alarm.stop();
  app.emit('N2KAnalyzerOut', response(1));
  assert.deepEqual(first.answers, [], 'stopped');
  const second = newAlarm({ app });
  second.second(DRAG);
  assert.deepEqual(listeners(), [1, 1]);
  first.alarm.stop();
  app.emit('N2KAnalyzerOut', response(1));
  assert.deepEqual([first.answers, second.answers], [[], ['drag 1']], 'the first, stopped again, takes nothing from the second');
});

test('a stop: each alert that sounds goes out once more, as over', () => {
  const { alarm, sent, ids } = newAlarm();
  ids(DRAG, LOST);
  alarm.stop();
  assert.deepEqual(sent.splice(0).map(({ pgn, fields }) => [pgn, fields['Alert ID'], fields['Alert State'], fields['Acknowledge Status']]), [[126983, 1, 1, 1], [126983, 2, 1, 1]]);
  alarm.stop();
  assert.deepEqual(sent, []);
});
