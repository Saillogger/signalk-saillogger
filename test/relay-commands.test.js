'use strict';

/*
 * Commands from ashore inside the whole plugin (lib/relay/commands.js):
 * signed by any key on her list, over the relay or in the answer to a
 * telemetry post, they run as aboard, a test of the stereo and the boat
 * check too; each id once, whichever road brings it first, after a restart
 * too, a copy refused by the checks standing in no other's way; the result
 * to the phone over the relay. Saillogger is a fake server, the relay the
 * stand-in of the test helpers, and the watch ticked by the test.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Commands, COMMANDS_DIR, ANSWERS_FILE, signedBytes } = require('../lib/relay/commands');
const { phoneFrom } = require('../lib/local/phones');
const { readTag, ownerTag } = require('../lib/store/owner');
const { sleep, controlledClock } = require('./helpers/fakes');
const { tmpdir } = require('./helpers/tmp');
const { EQUATOR, at } = require('./helpers/anchor');
const { phone } = require('./helpers/phone');
const { FakeClock } = require('./helpers/mdns');
const { until } = require('./helpers/relay');
const { startPlugin, keepAlive, sync, since, signed, SERVER_TIME, OWNER, CREW } = require('./helpers/relay-plugin');

const MINUTE = 60 * 1000;
const DROP = { type: 'drop', radius: 30, position: { ...EQUATOR } };
const STRANGER = phone({ member: '99' }); // not on her list

/** The plugin's socket on the stand-in, number `n`, once its hello has come. */
async function socket(plugin, n = 1) {
  const conn = await plugin.stand.connection(n);
  await conn.nextOf('hello');
  return conn;
}

/** `command` as a phone ashore sends it: for this installation, expiring `expiresIn` on by the boat's clock. */
function ashore(plugin, command, { expiresIn = 5 * MINUTE } = {}) {
  return { installation: plugin.runtime.session.instanceId, expires: plugin.runtime.parts.clock.wallNow() + expiresIn, ...command };
}

/** The relay names `phones` as looking, once what that brings has come. */
async function look(conn, phones) {
  conn.send({ type: 'viewers', phones });
  await sync(conn);
}

/** Drops at EQUATOR, and drags 45 m out until a drag sounds: its incident. */
function dragging(plugin) {
  plugin.watch().execute({ id: 'd1', ...DROP }, {});
  for (let i = 0; i < 13; i++) plugin.second(at(EQUATOR, 45));
  assert.equal(plugin.watch().judge.state(), 'dragging');
  return plugin.watch().state().anchor.incidents[0];
}

/**
 * A telemetry post a minute on, Saillogger's answer carrying `commands` at
 * anchorAlarm.commands, and `website` as its own commands: once it has
 * been answered, the watch ticked since.
 */
async function throughSaillogger(plugin, commands, { website } = {}) {
  const { policy, clock } = plugin.runtime.parts;
  await until(() => policy.nextTelemetryMs() > clock.monoNow(), 'the answer to the post before');
  let answered = false;
  plugin.mock.telemetry = () => {
    plugin.mock.telemetry = () => ({ status: 204 });
    answered = true;
    const body = { accepted: 0, serverTime: plugin.time.time.system, anchorAlarm: { commands } };
    if (website) body.commands = website;
    return { status: 200, body };
  };
  plugin.time.time.advance(61 * 1000);
  for (const c of plugin.stand.open) await keepAlive(c);
  plugin.second();
  plugin.runtime.parts.uplink.wake();
  await until(() => answered, 'a telemetry post');
}

/** The answers kept on disk, [[id, answer], ...], the oldest first, without when each expires. */
function kept(plugin) {
  const { answers } = JSON.parse(fs.readFileSync(path.join(plugin.dir, COMMANDS_DIR, ANSWERS_FILE), 'utf8'));
  return answers.map(([id, { expires, ...answer }]) => [id, answer]);
}

const result = (id, who, status, reason) => ({ type: 'result', id, status, ...(reason ? { reason } : {}), to: who.entry.keyId });

test('a drop from ashore, with no watch on, runs as aboard: the state to every phone looking at once, then the result to the phone that sent it alone', async (t) => {
  const plugin = await startPlugin(t);
  const conn = await socket(plugin);
  await look(conn, [OWNER.entry.keyId, CREW.entry.keyId]);
  assert.equal(plugin.watch().armed, false, 'no watch on');
  const from = conn.messages.length;
  conn.send({ type: 'command', ...signed(OWNER, ashore(plugin, { id: 'a1', ...DROP })) });
  assert.deepEqual(await conn.nextOf('result'), result('a1', OWNER, 'applied'));
  const sent = since(conn, from);
  assert.deepEqual(sent.map((m) => [m.type, m.to]), [['state', undefined], ['result', OWNER.entry.keyId]], 'the state first, to every phone looking');
  assert.equal(sent[0].anchor.radius, 30);
  assert.equal(plugin.watch().armed, true);
  assert.ok(plugin.app.debugLines.includes('commands from ashore: member 7\'s drop over the relay: applied'), plugin.app.debugLines.join('\n'));
});

test('a command from ashore runs from any key on her list, though it has never opened a session aboard: a browser signed in to the Saillogger app is listed as a phone is, and never comes aboard', async (t) => {
  const browser = phone({ role: 'owner', member: '7' }); // signed in as the owner, beside the owner's phone
  const plugin = await startPlugin(t, { served: { phones: [OWNER.entry, CREW.entry, browser.entry] } });
  const conn = await socket(plugin);
  conn.send({ type: 'command', ...signed(browser, ashore(plugin, { id: 'w1', ...DROP })) });
  assert.deepEqual(await conn.nextOf('result'), result('w1', browser, 'applied'), 'over the relay');
  assert.equal(plugin.watch().armed, true);
  await throughSaillogger(plugin, [signed(browser, ashore(plugin, { id: 'w2', type: 'weigh', watchId: plugin.watch().record.watchId }))]);
  assert.deepEqual(await conn.nextOf('result'), result('w2', browser, 'applied'), 'through Saillogger');
  assert.equal(plugin.watch().armed, false);
  assert.equal(plugin.runtime.parts.watchPort.stats.sessions, 0, 'no session aboard, ever');
  assert.ok(plugin.app.debugLines.includes('commands from ashore: member 7\'s weigh through Saillogger: applied'), plugin.app.debugLines.join('\n'));
});

test('a key Saillogger lists after her last fetch is refused, and has her configuration fetched at once, a minute after the last at the soonest: a copy of its command then runs; many such commands within a minute ask once', async (t) => {
  const plugin = await startPlugin(t);
  const conn = await socket(plugin);
  const browser = phone({ role: 'owner', member: '7' }); // signed in a moment ago
  plugin.served.phones = [OWNER.entry, CREW.entry, browser.entry]; // from her next configuration on
  plugin.time.time.advance(61 * 1000); // a minute since her configuration came
  await keepAlive(conn);
  const before = plugin.configurations();
  const drop = signed(browser, ashore(plugin, { id: 'n1', ...DROP }));
  conn.send({ type: 'command', ...drop });
  assert.deepEqual(await conn.nextOf('result'), result('n1', browser, 'refused', 'unauthorized'), 'not on her list yet');
  await until(() => plugin.configurations() === before + 1, 'her configuration, fetched at once, not at the hour');
  await until(() => plugin.runtime.parts.settings.current.anchorAlarm.phones.length === 3, 'her new list');

  const from = conn.messages.length;
  for (let i = 0; i < 20; i++) conn.send({ type: 'command', ...signed(STRANGER, ashore(plugin, { id: `s${i}`, ...DROP })) });
  await sync(conn);
  assert.deepEqual(new Set(since(conn, from).map((m) => `${m.type} ${m.status} ${m.reason}`)), new Set(['result refused unauthorized']));
  plugin.runtime.parts.uplink.wake();
  await sleep(100);
  assert.equal(plugin.configurations(), before + 1, 'not within a minute of the last');
  await throughSaillogger(plugin, [drop]);
  assert.deepEqual(await conn.nextOf('result'), result('n1', browser, 'applied'), 'its copy through Saillogger, a minute later');
  assert.equal(plugin.watch().armed, true);
  await sleep(100);
  assert.equal(plugin.configurations(), before + 2, 'once for the 20, a minute after the last');
});

test('a silence from ashore tells who silenced: the member her list has for the phone, whatever the command says, and the name it gives, at most 64 characters', async (t) => {
  const plugin = await startPlugin(t);
  const conn = await socket(plugin);
  const drag = dragging(plugin);
  await look(conn, [OWNER.entry.keyId]);
  const name = `Tom ashore ${'x'.repeat(60)}`;
  const silence = ashore(plugin, { id: 's1', type: 'silence', incidents: [{ id: drag.id, sounding: 1 }], name, member: '7' });
  conn.send({ type: 'command', ...signed(CREW, silence) });
  const silenced = await conn.nextOf('alarm');
  assert.equal(silenced.action, 'silenced');
  assert.deepEqual(silenced.incident.silence, { left: 300, member: '4821', name: Array.from(name).slice(0, 64).join('') });
  assert.deepEqual(await conn.nextOf('result'), result('s1', CREW, 'applied'), 'to the phone that sent it, though it does not look');
  assert.equal(plugin.watch().judge.silencedUntil() !== null, true);
});

test('the stereo\'s settings from ashore, by either road, as aboard: turned off while an alarm sounds on it, it is let go of at once, the state telling every phone looking, then the result; then on again, at another volume, and in one of its zones', async (t) => {
  const plugin = await startPlugin(t);
  const conn = await socket(plugin);
  dragging(plugin);
  assert.equal(plugin.stereo.taken, true, 'the alarm on the stereo');
  await look(conn, [OWNER.entry.keyId, CREW.entry.keyId]);
  const from = conn.messages.length;
  conn.send({ type: 'command', ...signed(OWNER, ashore(plugin, { id: 'f1', type: 'settings', stereo: { on: false } })) });
  assert.deepEqual(await conn.nextOf('result'), result('f1', OWNER, 'applied'));
  const sent = since(conn, from);
  assert.deepEqual(sent.map((m) => [m.type, m.to]), [['state', undefined], ['result', OWNER.entry.keyId]]);
  assert.deepEqual([sent[0].settings.stereo, sent[0].channels.stereo], [{ on: false, volume: 9 }, 'off']);
  assert.equal(plugin.stereo.taken, false, 'let go of');
  assert.equal(plugin.watch().judge.sounding(), true, 'the alarm sounds on elsewhere');

  await throughSaillogger(plugin, [signed(CREW, ashore(plugin, { id: 'f2', type: 'settings', stereo: { on: true, volume: 18 } }))]);
  assert.deepEqual(await conn.nextOf('result'), result('f2', CREW, 'applied'), 'through Saillogger');
  assert.deepEqual(plugin.watch().state().settings.stereo, { on: true, volume: 18 });
  assert.equal(plugin.stereo.taken, true, 'the alarm on the stereo again');

  plugin.stereo.told = { serial: '1234567890', zones: [{ zone: 1, name: 'Saloon' }, { zone: 2, name: 'Cockpit' }] };
  const before = conn.messages.length;
  conn.send({ type: 'command', ...signed(OWNER, ashore(plugin, { id: 'f3', type: 'settings', stereo: { zones: [{ zone: 1, on: false }] } })) });
  assert.deepEqual(await conn.nextOf('result'), result('f3', OWNER, 'applied'));
  assert.deepEqual(since(conn, before)[0].settings.stereo.zones, [{ zone: 1, name: 'Saloon', on: false }, { zone: 2, name: 'Cockpit', on: true }]);
  assert.deepEqual(plugin.stereo.calls.at(-1), ['take', { on: true, volume: 18, zones: { serial: '1234567890', on: [2] } }], 'told while it sounds');
});

test('the NMEA 2000 displays from ashore, by either road, as aboard: a test of them, answered at once; turned off, the state telling every phone looking, then the result, and no test; and on again', async (t) => {
  const plugin = await startPlugin(t);
  const texts = [];
  plugin.app.on('nmea2000JsonOut', ({ pgn, fields }) => pgn === 126985 && texts.push(fields['Alert Text Description']));
  plugin.app.emit('nmea2000OutAvailable');
  const conn = await socket(plugin);
  await look(conn, [OWNER.entry.keyId, CREW.entry.keyId]);
  /** The messages a command brings, but the states, and the last state. */
  const send = async (command, who = OWNER) => {
    const from = conn.messages.length;
    conn.send({ type: 'command', ...signed(who, ashore(plugin, command)) });
    const answer = await conn.nextOf('result');
    return { answer, state: since(conn, from).filter((m) => m.type === 'state').at(-1) };
  };
  const tested = await send({ id: 'n1', type: 'test', channel: 'nmea2000' });
  assert.deepEqual([tested.answer, tested.state.channels.nmea2000], [result('n1', OWNER, 'applied'), 'sending']);
  assert.deepEqual((await send({ id: 'n2', type: 'test', channel: 'nmea2000' }, CREW)).answer, result('n2', CREW, 'refused', 'busy'));
  plugin.second();
  assert.deepEqual(texts, ['Anchor Alarm test']);

  const off = await send({ id: 'n3', type: 'settings', nmea2000: { on: false } });
  assert.deepEqual(off.answer, result('n3', OWNER, 'applied'));
  assert.deepEqual([off.state.settings.nmea2000, off.state.channels.nmea2000], [{ on: false }, 'off']);
  assert.deepEqual((await send({ id: 'n4', type: 'test', channel: 'nmea2000' })).answer, result('n4', OWNER, 'refused', 'off'));
  await throughSaillogger(plugin, [signed(CREW, ashore(plugin, { id: 'n5', type: 'settings', nmea2000: { on: true } }))]);
  assert.deepEqual(await conn.nextOf('result'), result('n5', CREW, 'applied'), 'through Saillogger');
  assert.deepEqual(plugin.watch().state().settings, { stereo: { on: true, volume: 9 }, nmea2000: { on: true } });
});

test('a command from ashore is refused, and runs nothing: unauthorized from a phone not on her list, signed wrong, for another installation, or of a type the plugin does not know; expired once its time has come, or expiring more than 10 minutes ahead', async (t) => {
  const plugin = await startPlugin(t);
  const conn = await socket(plugin);
  const drop = (id, extra = {}, options) => ashore(plugin, { id, ...DROP, ...extra }, options);
  const changed = signed(OWNER, drop('r4'));
  const cases = [
    ['a phone not on her list', signed(STRANGER, drop('r1')), STRANGER, 'unauthorized'],
    ['signed with another phone\'s key', signed(OWNER, drop('r3'), { key: CREW.privateKey }), OWNER, 'unauthorized'],
    ['its text changed once signed', { ...changed, command: changed.command.replace('"radius":30', '"radius":60') }, OWNER, 'unauthorized'],
    ['no signature', { ...signed(OWNER, drop('r5')), sig: undefined }, OWNER, 'unauthorized'],
    ['for another installation', signed(OWNER, drop('r6', { installation: 'another-installation' })), OWNER, 'unauthorized'],
    ['a type the plugin does not know', signed(OWNER, ashore(plugin, { id: 'r7', type: 'reboot' })), OWNER, 'unauthorized'],
    ['a check for another installation', signed(OWNER, ashore(plugin, { id: 'r8', type: 'check', installation: 'another-installation' })), OWNER, 'unauthorized'],
    ['a test of the stereo, expired', signed(OWNER, ashore(plugin, { id: 'r9', type: 'test', channel: 'stereo' }, { expiresIn: -1 })), OWNER, 'expired'],
    ['expired a moment ago', signed(OWNER, drop('r10', {}, { expiresIn: -1 })), OWNER, 'expired'],
    ['expiring now', signed(OWNER, drop('r11', {}, { expiresIn: 0 })), OWNER, 'expired'],
    ['no expiry', signed(OWNER, drop('r12', { expires: undefined })), OWNER, 'expired'],
    ['an expiry that is not a time', signed(OWNER, drop('r13', { expires: 'soon' })), OWNER, 'expired'],
    ['expiring 10 minutes and a millisecond ahead', signed(OWNER, drop('r14', {}, { expiresIn: 10 * MINUTE + 1 })), OWNER, 'expired'],
  ];
  assert.ok(changed.command.includes('"radius":30'));
  for (const [what, item, who, reason] of cases) {
    conn.send({ type: 'command', ...item });
    assert.deepEqual(await conn.nextOf('result'), result(JSON.parse(item.command).id, who, 'refused', reason), what);
  }
  assert.equal(plugin.watch().armed, false, 'none ran');
  assert.deepEqual(plugin.stereo.calls, [], 'the stereo left alone');
  conn.send({ type: 'command', ...signed(OWNER, drop('r15', {}, { expiresIn: 10 * MINUTE })) });
  assert.deepEqual(await conn.nextOf('result'), result('r15', OWNER, 'applied'), 'expiring 10 minutes ahead: run');
  const lines = plugin.app.debugLines.filter((line) => line.startsWith('commands from ashore: '));
  for (const line of [
    'over the relay, from a phone not on the boat\'s list: refused (unauthorized)',
    'over the relay, from member 7\'s phone, its signature wrong: refused (unauthorized)',
    'member 7\'s drop over the relay, for another installation: refused (unauthorized)',
    'member 7\'s command over the relay, of a type it does not know: refused (unauthorized)',
    'member 7\'s check over the relay, for another installation: refused (unauthorized)',
    'member 7\'s test over the relay, expired: refused (expired)',
    'member 7\'s drop over the relay, expired: refused (expired)',
    'member 7\'s drop over the relay, expiring too far ahead: refused (expired)',
  ]) {
    assert.ok(lines.includes(`commands from ashore: ${line}`), `${line}\n${lines.join('\n')}`);
  }
  for (const [, item] of cases) {
    if (item.sig) assert.ok(!plugin.app.debugLines.some((line) => line.includes(item.sig)), 'no signature logged');
  }
});

test('a test of the stereo from ashore runs as aboard: answered once the stereo confirms it, the state first; copies that come meanwhile, by either road, run nothing; its answer is kept as any other, after a restart too', async (t) => {
  const plugin = await startPlugin(t);
  const conn = await socket(plugin);
  await look(conn, [CREW.entry.keyId]);
  const item = signed(OWNER, ashore(plugin, { id: 'st1', type: 'test', channel: 'stereo' }));
  conn.send({ type: 'command', ...item });
  await sync(conn);
  assert.deepEqual(plugin.stereo.calls, [['take', { on: true, volume: 9 }]], 'the stereo taken');
  conn.send({ type: 'command', ...item });
  plugin.runtime.parts.commands.receiveAll([item], 'through Saillogger');
  plugin.second();
  await sync(conn);
  assert.ok(!conn.messages.some((m) => m.type === 'result'), 'not confirmed yet');

  const from = conn.messages.length;
  plugin.stereo.playing = 'sounding';
  plugin.second();
  assert.deepEqual(await conn.nextOf('result'), result('st1', OWNER, 'applied'));
  assert.deepEqual(kept(plugin), [['st1', { status: 'applied' }]], 'kept as it is given');
  await sync(conn);
  const sent = since(conn, from).filter((m) => m.type !== 'state' || m.channels.stereo === 'sounding');
  assert.deepEqual(sent.map((m) => [m.type, m.to]), [['state', undefined], ['result', OWNER.entry.keyId]], 'the state first, then one result');
  assert.equal(plugin.stereo.calls.length, 1, 'run once');
  const lines = plugin.app.debugLines.filter((line) => line.startsWith('commands from ashore: '));
  assert.deepEqual(lines, ['commands from ashore: member 7\'s test over the relay: applied']);

  await plugin.runtime.stop();
  await conn.waitClosed();
  const again = await startPlugin(t, { dir: plugin.dir, stand: plugin.stand, mock: plugin.mock, time: plugin.time });
  const after = await socket(again, 2);
  after.send({ type: 'command', ...item });
  assert.deepEqual(await after.nextOf('result'), result('st1', OWNER, 'applied'), 'after a restart too');
  assert.deepEqual(again.stereo.calls, [], 'and not run again');
});

test('a test from ashore is refused as aboard: with the stereo\'s word for why it cannot play; busy while another runs; and not_listening for a test of the phone, which has no session ashore', async (t) => {
  const plugin = await startPlugin(t);
  const conn = await socket(plugin);
  const ask = async (id, channel, who = OWNER) => {
    conn.send({ type: 'command', ...signed(who, ashore(plugin, { id, type: 'test', channel })) });
    return conn.nextOf('result');
  };
  plugin.stereo.why = 'stereo_unreachable';
  assert.deepEqual(await ask('w1', 'stereo'), result('w1', OWNER, 'refused', 'stereo_unreachable'));
  plugin.stereo.why = null;
  await plugin.open(CREW, { extension: true });
  assert.deepEqual(await ask('w2', 'phone', CREW), result('w2', CREW, 'refused', 'not_listening'));
  assert.deepEqual(plugin.stereo.calls, [], 'the stereo left alone');

  conn.send({ type: 'command', ...signed(OWNER, ashore(plugin, { id: 'w3', type: 'test', channel: 'stereo' })) });
  assert.deepEqual(await ask('w4', 'stereo', CREW), result('w4', CREW, 'refused', 'busy'), 'while the owner\'s runs');
  for (let i = 0; i < 60; i++) {
    if (i % 30 === 0) await keepAlive(conn);
    plugin.second();
  }
  assert.deepEqual(await conn.nextOf('result'), result('w3', OWNER, 'refused', 'play_unconfirmed'), 'never confirmed: refused a minute on');
  assert.deepEqual(kept(plugin).at(-1), ['w3', { status: 'refused', reason: 'play_unconfirmed' }], 'kept as it is given');
});

test('a boat check from ashore: applied, with what it found, to the phone that sent it alone; its copies, by either road, start no other check and get what it found, after a restart too; a new id checks again', async (t) => {
  const checkTimers = new FakeClock();
  const plugin = await startPlugin(t, { checkTimers });
  const conn = await socket(plugin);
  await look(conn, [CREW.entry.keyId]);
  const from = conn.messages.length;
  const item = signed(OWNER, ashore(plugin, { id: 'k1', type: 'check' }));
  conn.send({ type: 'command', ...item });
  conn.send({ type: 'command', ...item });
  await sync(conn);
  assert.equal(checkTimers.pending, 1, 'a check');
  assert.deepEqual(since(conn, from), [], 'not answered yet');
  plugin.app.emit('N2KAnalyzerOut', { pgn: 129029 });
  checkTimers.advance(3000);
  const check = { nmea2000: true, ...plugin.runtime.gx, signalkVersion: '2.37.0' };
  const found = { ...result('k1', OWNER, 'applied'), check };
  assert.deepEqual(await conn.nextOf('result'), found);
  await sync(conn);
  assert.equal(since(conn, from).length, 1, 'one answer, and nothing to another phone');

  await throughSaillogger(plugin, [item]);
  assert.deepEqual(await conn.nextOf('result'), found, 'its copy a minute on');
  assert.equal(checkTimers.pending, 0, 'no other check');
  conn.send({ type: 'command', ...signed(OWNER, ashore(plugin, { id: 'k2', type: 'check' })) });
  await until(() => checkTimers.pending === 1, 'a check for the new id');
  checkTimers.advance(3000);
  assert.deepEqual(await conn.nextOf('result'), { ...result('k2', OWNER, 'applied'), check: { ...check, nmea2000: false } });

  await plugin.runtime.stop();
  await conn.waitClosed();
  const again = await startPlugin(t, { dir: plugin.dir, stand: plugin.stand, mock: plugin.mock, time: plugin.time, checkTimers });
  const after = await socket(again, 2);
  after.send({ type: 'command', ...item });
  assert.deepEqual(await after.nextOf('result'), found, 'after a restart too');
  assert.equal(checkTimers.pending, 0, 'no other check');
});

test('a copy that comes while its command still runs is dropped, though it has expired since: the phone is told one thing', (t) => {
  const { clock, time } = controlledClock();
  const results = [];
  const running = [];
  const commands = new Commands({
    dir: path.join(tmpdir(t), COMMANDS_DIR),
    instanceId: 'installation-1',
    phones: () => [OWNER.entry],
    run: (command, who, reply) => Boolean(running.push(reply)),
    clock,
    onResult: (phone, r) => results.push(r),
  });
  const item = signed(OWNER, { id: 'p1', type: 'test', channel: 'stereo', installation: 'installation-1', expires: clock.wallNow() + 20 * 1000 });
  commands.receive(item, 'over the relay');
  time.advance(21 * 1000);
  commands.receive(item, 'through Saillogger');
  assert.equal(running.length, 1, 'run once');
  assert.deepEqual(results, []);
  running[0]({ type: 'result', id: 'p1', status: 'applied' });
  assert.deepEqual(results, [{ type: 'result', id: 'p1', status: 'applied' }]);
});

test('a command from ashore is refused as expired, and runs nothing, while the boat\'s clock has no time to trust', (t) => {
  const { clock } = controlledClock(0); // 1970: no time to trust
  const lines = [];
  const results = [];
  const commands = new Commands({
    dir: path.join(tmpdir(t), COMMANDS_DIR),
    instanceId: 'installation-1',
    phones: () => [OWNER.entry],
    run: () => assert.fail('nothing runs'),
    clock,
    log: (line) => lines.push(line),
    onResult: (phone, r) => results.push(r),
  });
  assert.equal(clock.wallNow(), null);
  commands.receive(signed(OWNER, { id: 'z1', ...DROP, installation: 'installation-1', expires: SERVER_TIME + MINUTE }), 'over the relay');
  assert.deepEqual(results, [{ type: 'result', id: 'z1', status: 'refused', reason: 'expired' }]);
  assert.ok(lines.includes('commands from ashore: member 7\'s drop over the relay, no time to judge it by: refused (expired)'), lines.join('\n'));
});

test('a command from ashore whose text gives no id is dropped unanswered, and logged at most once a minute', async (t) => {
  const plugin = await startPlugin(t);
  const conn = await socket(plugin);
  const from = conn.messages.length;
  for (const text of [
    'not JSON', '[1, 2]', JSON.stringify(ashore(plugin, DROP)), JSON.stringify(ashore(plugin, { id: 'x'.repeat(65), ...DROP })),
    JSON.stringify(ashore(plugin, { id: 7, ...DROP })),
  ]) {
    conn.send({ type: 'command', ...signed(OWNER, null, { text }) });
    conn.send({ type: 'command', ...signed(STRANGER, null, { text }) });
  }
  conn.send({ type: 'command', phone: OWNER.entry.keyId, command: { id: 'm1', ...DROP }, sig: 'x' });
  conn.send({ type: 'command' });
  await sync(conn);
  assert.deepEqual(since(conn, from), [], 'nothing answered');
  assert.equal(plugin.watch().armed, false);
  const dropped = plugin.app.debugLines.filter((line) => line.startsWith('commands from ashore: ') && line.includes('dropped'));
  assert.equal(dropped.length, 1, dropped.join('\n'));
});

test('each id runs once, whichever road brings it first: a copy by the other road gets the first answer, after a restart too', async (t) => {
  const plugin = await startPlugin(t);
  const conn = await socket(plugin);

  const drop = signed(OWNER, ashore(plugin, { id: 'c1', ...DROP }));
  conn.send({ type: 'command', ...drop });
  assert.deepEqual(await conn.nextOf('result'), result('c1', OWNER, 'applied'), 'by the relay first');
  const { watchId } = plugin.watch().record;
  await throughSaillogger(plugin, [drop]);
  assert.deepEqual(await conn.nextOf('result'), result('c1', OWNER, 'applied'), 'then through Saillogger: the first answer, not already_armed');
  assert.equal(plugin.watch().record.watchId, watchId);
  assert.ok(plugin.app.debugLines.includes('commands from ashore: member 7\'s drop through Saillogger, answered before: applied'));

  const adjust = signed(OWNER, ashore(plugin, { id: 'c2', type: 'adjust', watchId, revision: plugin.watch().state().anchor.revision, radius: 40 }));
  await throughSaillogger(plugin, [adjust]);
  assert.deepEqual(await conn.nextOf('result'), result('c2', OWNER, 'applied'), 'through Saillogger first');
  const { revision } = plugin.watch().state().anchor;
  conn.send({ type: 'command', ...adjust });
  assert.deepEqual(await conn.nextOf('result'), result('c2', OWNER, 'applied'), 'then by the relay: the first answer, not watch_changed');
  assert.equal(plugin.watch().state().anchor.revision, revision, 'run once');

  const wider = ashore(plugin, { id: 'c4', type: 'adjust', watchId, revision, radius: 45 });
  conn.send({ type: 'command', ...signed(OWNER, wider, { key: STRANGER.privateKey }) });
  assert.deepEqual(await conn.nextOf('result'), result('c4', OWNER, 'refused', 'unauthorized'), 'signed wrong');
  conn.send({ type: 'command', ...signed(OWNER, wider) });
  assert.deepEqual(await conn.nextOf('result'), result('c4', OWNER, 'applied'), 'a copy signed wrong is not kept: a copy signed right runs');
  const last = plugin.watch().state().anchor.revision;
  assert.equal(last, revision + 1);

  await plugin.runtime.stop();
  await conn.waitClosed();
  const again = await startPlugin(t, { dir: plugin.dir, stand: plugin.stand, mock: plugin.mock, time: plugin.time });
  const after = await socket(again, 2);
  for (const [item, answer, what] of [
    [drop, result('c1', OWNER, 'applied'), 'the drop'],
    [adjust, result('c2', OWNER, 'applied'), 'the adjust'],
    [signed(OWNER, wider), result('c4', OWNER, 'applied'), 'the adjust once signed right'],
  ]) {
    after.send({ type: 'command', ...item });
    assert.deepEqual(await after.nextOf('result'), answer, `after the restart, ${what}`);
  }
  assert.equal(again.watch().record.watchId, watchId);
  assert.equal(again.watch().state().anchor.revision, last, 'nothing run again');
  const closer = signed(OWNER, ashore(again, { id: 'c5', type: 'adjust', watchId, revision: last, radius: 35 }));
  after.send({ type: 'command', ...closer });
  assert.deepEqual(await after.nextOf('result'), result('c5', OWNER, 'applied'), 'a new id: run');
  assert.equal(again.watch().state().anchor.radius, 35);
});

test('a copy refused by the checks is not kept: the next is checked anew, and runs once it passes, the phone told refused, then applied, for the one id', async (t) => {
  const plugin = await startPlugin(t);
  const conn = await socket(plugin);
  const early = signed(OWNER, ashore(plugin, { id: 'e1', ...DROP }, { expiresIn: 10 * MINUTE + 30 * 1000 }));
  conn.send({ type: 'command', ...early });
  assert.deepEqual(await conn.nextOf('result'), result('e1', OWNER, 'refused', 'expired'), 'expiring too far ahead, as from a phone whose clock is fast');
  assert.equal(plugin.watch().armed, false);
  await throughSaillogger(plugin, [early]);
  assert.deepEqual(await conn.nextOf('result'), result('e1', OWNER, 'applied'), 'its copy through Saillogger a minute later, within 10 minutes: run');
  assert.equal(plugin.watch().armed, true);
});

test('commands signed by a phone on her list, from ashore, refused as expiring far ahead, keep and write nothing', async (t) => {
  const plugin = await startPlugin(t);
  const conn = await socket(plugin);
  const far = Date.UTC(2099, 0, 1);
  for (let i = 0; i < 50; i++) {
    conn.send({ type: 'command', ...signed(CREW, ashore(plugin, { id: `j${i}`, ...DROP, expires: far })) });
    conn.send({ type: 'command', ...signed(OWNER, ashore(plugin, { id: `k${i}`, ...DROP, expires: far })) });
  }
  await sync(conn);
  const results = conn.messages.filter((m) => m && m.type === 'result');
  assert.equal(results.length, 100);
  assert.deepEqual(new Set(results.map((m) => `${m.to === CREW.entry.keyId ? 'crew' : 'owner'} ${m.status} ${m.reason}`)), new Set(['crew refused expired', 'owner refused expired']));
  assert.equal(plugin.watch().armed, false);
  assert.equal(fs.existsSync(path.join(plugin.dir, COMMANDS_DIR, ANSWERS_FILE)), false, 'nothing written');
  assert.equal(plugin.runtime.parts.commands._answers.size, 0, 'nothing kept');
});

test('the lines logged at most once a minute are forgotten a minute on, however many they were', (t) => {
  const { clock, time } = controlledClock();
  const lines = [];
  const listed = Array.from({ length: 300 }, (_, i) => ({ ...OWNER.entry, keyId: `phone-${i}`, member: String(i) }));
  const commands = new Commands({
    dir: path.join(tmpdir(t), COMMANDS_DIR), instanceId: 'installation-1', phones: () => listed, run: () => {}, clock, log: (line) => lines.push(line),
  });
  const forged = (who) => ({ phone: who.keyId, command: JSON.stringify({ id: 'f1', ...DROP }), sig: 'x' });
  for (const who of listed) commands.receive(forged(who), 'over the relay');
  assert.equal(lines.length, 300, 'a line each');
  for (const who of listed) commands.receive(forged(who), 'over the relay');
  assert.equal(lines.length, 300, 'each at most once a minute');
  assert.equal(commands._logged.size, 300);
  time.advance(61 * 1000);
  commands.receive(forged(listed[0]), 'over the relay');
  assert.equal(lines.length, 301, 'again a minute on');
  assert.equal(commands._logged.size, 1, 'the others forgotten');

  time.advance(30 * 1000);
  commands.receive(forged(listed[1]), 'over the relay');
  time.advance(31 * 1000);
  commands.receive(forged(listed[0]), 'over the relay'); // logged again: now after listed[1]'s
  assert.equal(lines.length, 303);
  time.advance(30 * 1000);
  commands.receive(forged(listed[2]), 'over the relay');
  assert.equal(lines.length, 304);
  assert.equal(commands._logged.size, 2, 'listed[1]\'s forgotten, though listed[0]\'s, logged before it the first time, is not');
});

test('commands come in telemetry\'s answers too, at anchorAlarm.commands, with the same checks: each result over the relay to its phone while the socket is open, else nowhere; the answer\'s own commands are never read', async (t) => {
  const plugin = await startPlugin(t);
  const conn = await socket(plugin);
  const drop = signed(OWNER, ashore(plugin, { id: 't1', ...DROP }));
  const forged = signed(CREW, ashore(plugin, { id: 't2', ...DROP }), { key: STRANGER.privateKey });
  const website = signed(OWNER, ashore(plugin, { id: 't3', ...DROP, radius: 50 }));
  const posts = () => plugin.mock.requests.filter((r) => r.path === '/telemetry');
  const before = posts().length;
  await throughSaillogger(plugin, [drop, forged], { website: [website] });
  assert.deepEqual(await conn.nextOf('result'), result('t1', OWNER, 'applied'));
  assert.deepEqual(await conn.nextOf('result'), result('t2', CREW, 'refused', 'unauthorized'));
  await sync(conn);
  assert.ok(!conn.messages.some((m) => m.type === 'result' && m.id === 't3'), 'the answer\'s own commands: not read');
  assert.equal(plugin.watch().state().anchor.radius, 30);
  assert.deepEqual(posts()[before].body.samples, [], 'a keepalive');
  assert.ok(!plugin.app.debugLines.some((line) => line.includes('without the service\'s answer')), 'its answer taken');

  plugin.served.relay = null;
  await plugin.fetch();
  await conn.waitClosed();
  const weigh = signed(OWNER, ashore(plugin, { id: 't4', type: 'weigh', watchId: plugin.watch().record.watchId }));
  await throughSaillogger(plugin, [weigh]);
  await until(() => plugin.app.debugLines.includes('commands from ashore: member 7\'s weigh through Saillogger: applied'), 'the weigh');
  assert.equal(plugin.watch().armed, false);
  await sleep(100);
  assert.equal(plugin.stand.connections.length, 1, 'no socket: the result goes nowhere');
});

test('the answers are kept in commands/, owner-only, claimed for the Collector ID; they go with the pairing', async (t) => {
  const plugin = await startPlugin(t);
  const dir = path.join(plugin.dir, COMMANDS_DIR);
  const read = (file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  const conn = await socket(plugin);
  const item = signed(CREW, ashore(plugin, { id: 'k1', ...DROP }));
  conn.send({ type: 'command', ...item });
  assert.deepEqual(await conn.nextOf('result'), result('k1', CREW, 'applied'));
  assert.deepEqual(read(ANSWERS_FILE), { v: 1, answers: [['k1', { expires: JSON.parse(item.command).expires, status: 'applied' }]] });
  assert.equal(fs.statSync(path.join(dir, ANSWERS_FILE)).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(path.join(dir, ANSWERS_FILE), 'utf8').includes(item.sig), 'no signature kept');
  assert.equal(readTag(dir), ownerTag('TESTCOLLECTOR1234X'));
  await plugin.runtime.session.onUnlinked(plugin.runtime.session);
  assert.equal(fs.existsSync(dir), false, 'gone with the pairing');
});

test('a command aboard runs as before: its result on its session alone, never over the relay; once applied, the state goes to the phones looking at once', async (t) => {
  const plugin = await startPlugin(t);
  const aboard = await plugin.open(OWNER);
  const conn = await socket(plugin);
  await look(conn, [CREW.entry.keyId]);
  const from = conn.messages.length;
  aboard.send({ id: 'b1', ...DROP });
  await until(() => aboard.lines.some((line) => line.type === 'result'), 'the result aboard');
  assert.deepEqual(aboard.lines.find((line) => line.type === 'result'), { type: 'result', id: 'b1', status: 'applied' });
  await sync(conn);
  const sent = since(conn, from);
  assert.deepEqual(sent.map((m) => [m.type, m.to]), [['state', undefined]], 'the state, and no result');
  assert.equal(sent[0].anchor.radius, 30);
});

test('copies sent again and again, forged, answered before or refused, are each logged at most once a minute; a command already expired is not kept, and does not stand in the way of its id sent again in time', async (t) => {
  const plugin = await startPlugin(t);
  const conn = await socket(plugin);
  const drop = signed(OWNER, ashore(plugin, { id: 'l1', ...DROP }));
  conn.send({ type: 'command', ...drop });
  await conn.nextOf('result');
  const forged = signed(OWNER, ashore(plugin, { id: 'l2', ...DROP }), { key: STRANGER.privateKey });
  const late = signed(OWNER, ashore(plugin, { id: 'l3', type: 'weigh', watchId: plugin.watch().record.watchId }, { expiresIn: -1 }));
  for (let i = 0; i < 20; i++) {
    conn.send({ type: 'command', ...drop });
    conn.send({ type: 'command', ...forged });
    conn.send({ type: 'command', ...late });
  }
  await sync(conn);
  assert.equal(conn.messages.filter((m) => m && m.type === 'result').length, 61, 'each answered');
  const lines = plugin.app.debugLines.filter((line) => line.startsWith('commands from ashore: '));
  assert.deepEqual(lines, [
    'commands from ashore: member 7\'s drop over the relay: applied',
    'commands from ashore: member 7\'s drop over the relay, answered before: applied',
    'commands from ashore: over the relay, from member 7\'s phone, its signature wrong: refused (unauthorized)',
    'commands from ashore: member 7\'s weigh over the relay, expired: refused (expired)',
  ]);
  const answers = JSON.parse(fs.readFileSync(path.join(plugin.dir, COMMANDS_DIR, ANSWERS_FILE), 'utf8')).answers;
  assert.deepEqual(answers.map(([id]) => id), ['l1'], 'the expired weigh not kept');
  conn.send({ type: 'command', ...signed(OWNER, ashore(plugin, { id: 'l3', type: 'weigh', watchId: plugin.watch().record.watchId })) });
  assert.deepEqual(await conn.nextOf('result'), result('l3', OWNER, 'applied'), 'its id sent again in time: run');
  assert.equal(plugin.watch().armed, false);
});

test('a text with a lone surrogate is refused: UTF-8 carries it as U+FFFD, so the signature over that text does not cover it', async (t) => {
  const plugin = await startPlugin(t);
  const conn = await socket(plugin);
  const honest = signed(OWNER, ashore(plugin, { id: 'u1', ...DROP, name: 'Ay\uFFFDe' }));
  const twisted = { ...honest, command: honest.command.replace('\uFFFD', '\uD800') };
  assert.notEqual(twisted.command, honest.command);
  assert.deepEqual(Buffer.from(twisted.command, 'utf8'), Buffer.from(honest.command, 'utf8'), 'the same bytes signed');
  conn.send({ type: 'command', ...twisted });
  assert.deepEqual(await conn.nextOf('result'), result('u1', OWNER, 'refused', 'unauthorized'));
  assert.equal(plugin.watch().armed, false);
  conn.send({ type: 'command', ...honest });
  assert.deepEqual(await conn.nextOf('result'), result('u1', OWNER, 'applied'), 'the text as signed still runs');
});

test('of the commands in a telemetry answer, one that fails is logged, and the rest are still taken', (t) => {
  const { clock } = controlledClock();
  const lines = [];
  const results = [];
  const commands = new Commands({
    dir: path.join(tmpdir(t), COMMANDS_DIR),
    instanceId: 'installation-1',
    phones: () => [OWNER.entry],
    run: (command, who, reply) => {
      if (command.id === 'boom') throw new Error('it broke');
      reply({ type: 'result', id: command.id, status: 'applied' });
    },
    clock,
    log: (line) => lines.push(line),
    onResult: (phone, r) => results.push(r),
  });
  const item = (id) => signed(OWNER, { id, ...DROP, installation: 'installation-1', expires: clock.wallNow() + MINUTE });
  commands.receiveAll([item('boom'), item('fine')], 'through Saillogger');
  assert.deepEqual(results, [{ type: 'result', id: 'fine', status: 'applied' }]);
  assert.ok(lines.includes('commands from ashore: one through Saillogger could not be taken (it broke)'), lines.join('\n'));
});

test('only a key her list does not have asks for her configuration: not a listed key, signed well or wrong, nor an item that names no key', (t) => {
  const { clock } = controlledClock();
  let asked = 0;
  const commands = new Commands({
    dir: path.join(tmpdir(t), COMMANDS_DIR),
    instanceId: 'installation-1',
    phones: () => [OWNER.entry],
    run: (command, who, reply) => reply({ type: 'result', id: command.id, status: 'applied' }),
    clock,
    onUnknownKey: () => {
      asked += 1;
    },
  });
  const command = (id) => ({ id, ...DROP, installation: 'installation-1', expires: clock.wallNow() + MINUTE });
  commands.receive(signed(OWNER, command('q1')), 'over the relay');
  commands.receive(signed(OWNER, command('q2'), { key: CREW.privateKey }), 'over the relay');
  commands.receive({ ...signed(OWNER, command('q3')), phone: 42 }, 'over the relay');
  commands.receive({ ...signed(OWNER, command('q4')), phone: undefined }, 'over the relay');
  assert.equal(asked, 0);
  commands.receive(signed(STRANGER, command('q5')), 'over the relay');
  assert.equal(asked, 1);
});

test('a frozen vector, a command as the apps sign it: its key and thumbprint are taken, the bytes signed are the label, a zero byte and the text\'s UTF-8, and it runs; with a byte changed it is refused', (t) => {
  const vector = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'relay-command-vector.json'), 'utf8'));
  const listed = phoneFrom({ keyId: vector.keyId, key: vector.key, role: 'owner', member: '7' });
  assert.ok(listed, 'the key, with its RFC 7638 thumbprint');
  assert.equal(signedBytes(vector.command).toString('hex'), vector.signedBytesHex);
  const { installation, expires } = JSON.parse(vector.command);
  const { clock } = controlledClock(expires - 5 * MINUTE);
  const results = [];
  const commands = new Commands({
    dir: path.join(tmpdir(t), COMMANDS_DIR),
    instanceId: installation,
    phones: () => [listed],
    run: (command, who, reply) => reply({ type: 'result', id: command.id, status: 'applied' }),
    clock,
    onResult: (to, r) => results.push(r),
  });
  commands.receive({ phone: vector.keyId, command: vector.command.replace('"radius":30', '"radius":31'), sig: vector.sig }, 'over the relay');
  commands.receive({ phone: vector.keyId, command: vector.command, sig: vector.sig }, 'over the relay');
  assert.deepEqual(results, [
    { type: 'result', id: 'vector-1', status: 'refused', reason: 'unauthorized' },
    { type: 'result', id: 'vector-1', status: 'applied' },
  ]);
});

test('a command aboard is answered on its session even when the relay fails as it is applied', async (t) => {
  const plugin = await startPlugin(t);
  const aboard = await plugin.open(OWNER);
  plugin.runtime.parts.relay.sendState = () => {
    throw new Error('the relay broke');
  };
  aboard.send({ id: 'b2', ...DROP });
  await until(() => aboard.lines.some((line) => line.type === 'result'), 'the result aboard');
  assert.deepEqual(aboard.lines.find((line) => line.type === 'result'), { type: 'result', id: 'b2', status: 'applied' });
  assert.equal(plugin.watch().armed, true);
  assert.ok(plugin.app.debugLines.includes('a command\'s state could not be sent on: the relay broke'), plugin.app.debugLines.join('\n'));
});

test('a command that runs to no answer is logged, and not kept: the next copy runs', (t) => {
  const { clock } = controlledClock();
  const lines = [];
  const results = [];
  let runs = 0;
  const commands = new Commands({
    dir: path.join(tmpdir(t), COMMANDS_DIR),
    instanceId: 'installation-1',
    phones: () => [OWNER.entry],
    run: (command, who, reply) => {
      runs += 1;
      if (runs > 1) reply({ type: 'result', id: command.id, status: 'applied' });
    },
    clock,
    log: (line) => lines.push(line),
    onResult: (phone, r) => results.push(r),
  });
  const item = signed(OWNER, { id: 'n1', ...DROP, installation: 'installation-1', expires: clock.wallNow() + MINUTE });
  commands.receive(item, 'over the relay');
  assert.deepEqual(results, [], 'no answer');
  assert.ok(lines.includes('commands from ashore: member 7\'s drop over the relay could not be run'), lines.join('\n'));
  commands.receive(item, 'through Saillogger');
  assert.deepEqual(results, [{ type: 'result', id: 'n1', status: 'applied' }], 'the next copy runs');
  assert.equal(runs, 2);
});
