'use strict';

/*
 * What goes over the watch port's sessions, through real sessions with the
 * paired plugin: the state, the alarms, the track, the boats nearby, the
 * commands and their results. The watch is ticked by the test, its stereo
 * one that records what it is told; Saillogger is a fake server.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { Runtime } = require('../lib/runtime');
const { LinkFile, newLink, LINK_FILE } = require('../lib/pairing/link-file');
const { fakeServer } = require('./helpers/fake-server');
const { FakeApp, controlledClock, sleep, testRuntime } = require('./helpers/fakes');
const { tmpdir } = require('./helpers/tmp');
const { EQUATOR, at, n2kFix, recordingStereo } = require('./helpers/anchor');
const { phone, connect, handshake } = require('./helpers/phone');
const { FakeClock } = require('./helpers/mdns');

const SERVER_TIME = 1765000000000;
const A = 'can0.receiver-a';
const COMMANDS = ['drop', 'adjust', 'weigh', 'silence', 'settings', 'test', 'check'];
const OWNER = phone({ role: 'owner', member: '7' });
const CREW = phone({ member: '4821' });
const DROP = { type: 'drop', radius: 30, position: { ...EQUATOR } };

async function until(predicate, what, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/**
 * The paired plugin, her phones OWNER and CREW, its watch ticked by the
 * test on a controlled clock, with a recording stereo, and the boat
 * check's timers the test's: { app, runtime, stereo, checkTimers, mock,
 * watch(), second(position), open(who, options), advance(ms) }, mock the
 * fake Saillogger. Anything the plugin sends to NMEA 2000 is kept in
 * app.sent: only an alarm or a test of the displays there should be.
 */
async function startPlugin(t, { watchPort = {} } = {}) {
  const mock = fakeServer({
    'GET /configuration': {
      status: 200, body: { configVersion: 1, serverTime: SERVER_TIME, monitoring: {}, anchorAlarm: { phones: [OWNER.entry, CREW.entry] } },
    },
    'POST /metadata': { status: 200 },
    'POST /telemetry': { status: 204 },
  });
  const url = await mock.listen();
  t.after(() => mock.close());
  const dir = tmpdir(t);
  new LinkFile(path.join(dir, LINK_FILE)).write(newLink({ source: 'app', collectorId: 'TESTCOLLECTOR1234X', anchorOnly: true, label: 'Test Boat' }));
  const app = new FakeApp({ dataDir: dir, perPath: true });
  app.sent = [];
  app.on('nmea2000JsonOut', (msg) => app.sent.push(msg));
  const time = controlledClock();
  const stereo = recordingStereo();
  const checkTimers = new FakeClock();
  const runtime = new Runtime(app, {}, testRuntime({
    env: { SAILLOGGER_API_URL: url }, clock: time.clock, anchor: { autoTick: false, stereo }, watchPort, boatCheck: { timers: checkTimers },
  }));
  assert.equal(runtime.start(), true);
  t.after(() => runtime.stop());
  app.emit('nmea2000OutAvailable'); // as Signal K does once it can send
  await until(() => runtime.parts.watchPort && runtime.parts.watchPort.port !== null &&
    runtime.parts.settings.current.anchorAlarm.phones.length === 2, 'the watch port, and her phones');
  const watch = () => runtime.parts.watch;
  const second = (position = null) => {
    time.time.advance(1000);
    if (position) app.pushDelta(n2kFix(A, position));
    watch().tick();
  };
  /** A session of `who`'s, once welcomed: the connection, with its welcome. */
  const open = async (who, { extension = false } = {}) => {
    const c = await connect(runtime.parts.watchPort.port);
    const { answer } = await handshake(c, who, { deviceKeyId: runtime.deviceKey.id, extension });
    assert.equal(answer.type, 'welcome', JSON.stringify(answer));
    c.welcome = answer;
    return c;
  };
  return { app, runtime, stereo, checkTimers, mock, watch, second, open, advance: (ms) => time.time.advance(ms) };
}

let syncs = 0;
/** Sends `c` a command refused as invalid, a weigh naming no watch, and waits for its result: everything sent before it has been taken. */
async function sync(c) {
  const id = `sync${++syncs}`;
  c.send({ type: 'weigh', id });
  await until(() => c.lines.some((line) => line.id === id), 'in step');
  c.read = c.lines.length;
}

/** The result of command `id` on `c`, once it comes. */
async function resultOf(c, id) {
  await until(() => c.lines.some((line) => line.type === 'result' && line.id === id), `the result of ${id}`);
  return c.lines.find((line) => line.type === 'result' && line.id === id);
}

/** Sends `message` on `c`: its result. */
async function ask(c, message) {
  const from = c.lines.length;
  c.send(message);
  await until(() => c.lines.slice(from).some((line) => line.type === 'result'), `an answer to ${JSON.stringify(message)}`);
  return c.lines.slice(from).find((line) => line.type === 'result');
}

const brief = (line) => [line.type, line.action || line.status || null];

/** An app session of `who`'s, its first state, the track, the boats nearby and its first ping taken. */
async function openApp(plugin, who) {
  const c = await plugin.open(who);
  assert.equal((await c.next()).type, 'state');
  assert.equal((await c.next()).type, 'track');
  assert.equal((await c.next()).type, 'nearby');
  assert.equal((await c.next()).type, 'ping');
  return c;
}

/** Drops at EQUATOR, and drags 45 m out until a drag sounds: its incident. */
function dragging({ watch, second }) {
  watch().execute({ id: 'd1', ...DROP });
  for (let i = 0; i < 13; i++) second(at(EQUATOR, 45));
  assert.equal(watch().judge.state(), 'dragging');
  return watch().state().anchor.incidents[0];
}

test('an app session: welcome with the seven commands, the check last, then the state; an extension: no commands, and no state', async (t) => {
  const { open, watch } = await startPlugin(t);
  const app = await open(OWNER);
  assert.deepEqual(app.welcome, { type: 'welcome', member: '7', role: 'owner', commands: COMMANDS });
  const state = await app.next();
  assert.deepEqual(state, {
    type: 'state', anchor: null, channels: { stereo: 'ready', phones: 0, nmea2000: 'ready' }, boat: {},
    settings: { stereo: { on: true, volume: 9 }, nmea2000: { on: true } },
  });
  assert.deepEqual(state, watch().state());
  const crew = await open(CREW);
  assert.deepEqual(crew.welcome.commands, COMMANDS, 'every member may send them all');
  const extension = await open(OWNER, { extension: true });
  assert.deepEqual(extension.welcome, { type: 'welcome', member: '7', role: 'owner', commands: [] });
  await sleep(100);
  assert.deepEqual(extension.lines.slice(2).map((line) => line.type), ['ping'], 'its first ping alone');
});

test('the first ping straight after what a session opens with, in the same step: an app session\'s state, track and boats nearby, an extension\'s alarms that sound; the next a ping\'s time later', async (t) => {
  const pingMs = 300;
  const plugin = await startPlugin(t, { watchPort: { timing: { pingMs } } });
  dragging(plugin);
  for (const [options, opening] of [[{}, ['state', 'track', 'nearby']], [{ extension: true }, ['alarm']]]) {
    const c = await plugin.open(OWNER, options);
    const welcomed = Date.now();
    const pings = () => c.lines.filter((line) => line.type === 'ping');
    await until(() => pings().length === 1, 'the first ping');
    const first = Date.now();
    assert.ok(first - welcomed < pingMs / 2, 'straight after, not a ping\'s time later');
    assert.deepEqual(c.lines.slice(2).map((line) => line.type), [...opening, 'ping'], JSON.stringify(options));
    await until(() => pings().length === 2, 'the next ping');
    assert.ok(Date.now() - first >= pingMs - 100, 'a ping\'s time later');
    assert.deepEqual(c.lines.slice(2).map((line) => line.type), [...opening, 'ping', 'ping'], 'nothing between');
    assert.deepEqual(Object.keys(pings()[0]), Object.keys(pings()[1]), 'the same fields');
  }
});

test('the state again when it changes, looked at each tick, on every app session; the phones counted from extensions with alerts on', async (t) => {
  const { open, second, runtime } = await startPlugin(t);
  const owner = await open(OWNER);
  const crew = await open(CREW);
  const both = async (check) => {
    for (const c of [owner, crew]) check(await c.next());
  };
  await both((state) => assert.equal(state.type, 'state'));
  await both((track) => assert.equal(track.type, 'track'));
  await both((nearby) => assert.equal(nearby.type, 'nearby'));
  await both((ping) => assert.equal(ping.type, 'ping'));
  second();
  await both((nearby) => assert.equal(nearby.type, 'nearby', 'the boats nearby, read at the first tick'));
  await sleep(100);
  assert.deepEqual([owner.lines.length, crew.lines.length], [owner.read, crew.read], 'nothing changed: no state sent');
  second(EQUATOR);
  await both((state) => assert.deepEqual(state.boat, { position: EQUATOR, fixAge: 0 }));
  const ownerExtension = await open(OWNER, { extension: true });
  second();
  await both((state) => assert.deepEqual(state.channels, { stereo: 'ready', phones: 1, nmea2000: 'ready' }));
  const crewExtension = await open(CREW, { extension: true });
  second();
  await both((state) => assert.equal(state.channels.phones, 2));
  crewExtension.send({ type: 'phone', phone: 'Tom\'s iPhone', alerts: false });
  const crewSession = () => runtime.parts.watchPort.sessions.find((s) => s.kind === 'extension' && s.keyId === CREW.entry.keyId);
  await until(() => crewSession().alerts === false, 'alerts off');
  second();
  await both((state) => assert.equal(state.channels.phones, 1, 'alerts off'));
  ownerExtension.socket.destroy();
  await until(() => runtime.parts.watchPort.sessions.length === 3, 'the extension gone');
  second();
  await both((state) => assert.equal(state.channels.phones, 0));
  assert.ok([...ownerExtension.lines, ...crewExtension.lines].every((line) => line.type !== 'state'), 'never on an extension');
});

test('telemetry tells Saillogger the state an app session gets, the phones that can sound counted alike', async (t) => {
  const plugin = await startPlugin(t);
  const owner = await openApp(plugin, OWNER);
  await plugin.open(OWNER, { extension: true });
  await plugin.open(CREW, { extension: true });
  const posts = () => plugin.mock.requests.filter((r) => r.path === '/telemetry');
  await until(() => posts().length > 0, 'the keepalive');
  const before = posts().length;
  assert.equal((await ask(owner, { type: 'drop', id: 'd1', radius: 30, position: { ...EQUATOR } })).status, 'applied');
  plugin.second(EQUATOR);
  await until(() => posts().length > before, 'the watch told');
  const { watch } = posts().at(-1).body;
  await until(() => owner.lines.slice(owner.read).some((line) => line.type === 'state' && line.boat.position), 'the state after the tick');
  const state = owner.lines.slice(owner.read).filter((line) => line.type === 'state').at(-1);
  assert.deepEqual(watch, state);
  assert.equal(watch.channels.phones, 2);
  assert.deepEqual(watch.boat, { position: EQUATOR, fixAge: 0 });
});

test('the state every second while it gives the boat\'s position, changed or not: the same fix each second, of age 0 each time, sent each time', async (t) => {
  const plugin = await startPlugin(t);
  const owner = await openApp(plugin, OWNER);
  plugin.second(EQUATOR);
  const state = await owner.next();
  assert.deepEqual(state.boat, { position: EQUATOR, fixAge: 0 });
  assert.equal((await owner.next()).type, 'nearby', 'the boats nearby, read at the first tick, after its state');
  for (let i = 0; i < 3; i++) {
    plugin.second(EQUATOR);
    assert.deepEqual(await owner.next(), state);
  }
});

test('the wind, its readings arriving many times a second: the state still once a tick at most, its speed the mean of them all, its highest the strongest', async (t) => {
  const plugin = await startPlugin(t);
  const owner = await openApp(plugin, OWNER);
  plugin.second();
  assert.equal((await owner.next()).type, 'nearby', 'the boats nearby, read at the first tick');
  const wind = (speed) => ({
    context: 'vessels.self',
    updates: [{
      $source: 'test.wind',
      timestamp: new Date(plugin.watch().clock.systemNow()).toISOString(),
      values: [{ path: 'environment.wind.speedApparent', value: speed }, { path: 'environment.wind.angleApparent', value: 0.3 }],
    }],
  });
  for (const speed of [4, 4.4, 9.1, 5, 6.4, 5.8, 6.1, 6, 6.2, 6.4]) {
    plugin.advance(90);
    plugin.app.pushDelta(wind(speed));
    await sleep(0);
  }
  await sleep(100);
  assert.equal(owner.lines.length, owner.read, 'no state between ticks');
  plugin.second();
  const state = await owner.next();
  assert.deepEqual(state.wind, { speed: 5.9, max: 9.1, age: 1 }, 'the latest reading a second before the tick');
  assert.deepEqual(Object.keys(state), ['type', 'anchor', 'channels', 'boat', 'wind', 'settings']);
  for (const speed of [5, 7, 6]) {
    plugin.advance(300);
    plugin.app.pushDelta(wind(speed));
    await sleep(0);
  }
  plugin.second();
  assert.deepEqual((await owner.next()).wind, { speed: 6, max: 9.1, age: 1 }, 'the mean of all 13');
  await sleep(100);
  assert.equal(owner.lines.length, owner.read, 'one state a tick');
});

test('an app session: the state after its welcome, then the track, the oldest point first, and never again; an extension: no track', async (t) => {
  const plugin = await startPlugin(t, { watchPort: { timing: { pingMs: 60 } } });
  const { open, second, advance } = plugin;
  second({ lat: 12.345678949, lon: -45.678912351 });
  advance(9000);
  second({ lat: 12.345778951, lon: -45.678812349 });
  advance(2500);
  const owner = await open(OWNER);
  assert.equal((await owner.next()).type, 'state');
  assert.deepEqual(await owner.next(), { type: 'track', points: [[12, 12.3456789, -45.6789124], [2, 12.345779, -45.6788123]] },
    'ages in whole seconds, positions to 7 decimals');
  for (let i = 0; i < 12; i++) second(EQUATOR);
  const crew = await open(CREW);
  assert.equal((await crew.next()).type, 'state');
  assert.equal((await crew.next()).points.length, 3, 'on a session of its own, with the point since');
  await sync(owner);
  assert.equal(owner.lines.filter((line) => line.type === 'track').length, 1, 'once on a session');
  const extension = await open(OWNER, { extension: true });
  await until(() => extension.lines.some((line) => line.type === 'ping'), 'a ping');
  assert.ok(extension.lines.every((line) => line.type !== 'track'), 'none on an extension');
});

test('a day of the track, 8,640 points, goes whole on one line, under the 1 MiB the app takes', async (t) => {
  const plugin = await startPlugin(t);
  for (let i = 0; i < 8640; i++) {
    plugin.advance(9000);
    plugin.second(at(EQUATOR, i % 100, (3 * Math.PI) / 4));
  }
  const owner = await openApp(plugin, OWNER);
  const track = owner.lines.find((line) => line.type === 'track');
  assert.deepEqual([track.points.length, track.points[0][0], track.points.at(-1)[0]], [8640, 86390, 0]);
  assert.ok(Buffer.byteLength(`${JSON.stringify(track)}\n`) < 1024 * 1024);
});

test('an app session: the state, the track, then the boats nearby; again every 30 s on every app session, whole, none close or not; an extension: never', async (t) => {
  const plugin = await startPlugin(t, { watchPort: { timing: { pingMs: 60 } } });
  const { app, open, second, watch } = plugin;
  app.selfTree.mmsi = '244000001';
  const report = (mmsi, position, name) => {
    const timestamp = new Date(watch().clock.systemNow()).toISOString();
    const navigation = { position: { value: { latitude: position.lat, longitude: position.lon }, timestamp } };
    app.vessels[`urn:mrn:imo:mmsi:${mmsi}`] = { mmsi, name, navigation };
  };
  report('239000001', at(EQUATOR, 120), 'NEIGHBOUR ');
  report('244000001', at(EQUATOR, 10), 'HERSELF');
  second(EQUATOR);
  const owner = await open(OWNER);
  assert.deepEqual([(await owner.next()).type, (await owner.next()).type], ['state', 'track']);
  const first = await owner.next();
  const closest = [...new Array(35).fill(null), 120]; // 120 m off, heard a second ago
  assert.deepEqual(first, {
    type: 'nearby', boats: [{ mmsi: 239000001, name: 'NEIGHBOUR', position: watch().nearbyMessage().boats[0].position, age: 1, line: [], closest }],
  }, 'her own MMSI, as Signal K gives it, left out');
  const crew = await openApp(plugin, CREW);
  const extension = await open(OWNER, { extension: true });
  const nearby = (c) => c.lines.filter((line) => line.type === 'nearby');
  for (let i = 0; i < 29; i++) second(EQUATOR);
  await sync(owner);
  await sync(crew);
  assert.deepEqual([nearby(owner).length, nearby(crew).length], [1, 1], 'not again within 30 s');
  second(EQUATOR);
  await until(() => nearby(owner).length === 2 && nearby(crew).length === 2, 'the boats nearby again, 30 s on');
  assert.deepEqual(nearby(owner)[1].boats.map((b) => [b.mmsi, b.age]), [[239000001, 31]]);
  assert.deepEqual(nearby(crew)[1], nearby(owner)[1], 'the same on every app session');
  delete app.vessels['urn:mrn:imo:mmsi:239000001'];
  for (let i = 0; i < 30; i++) second(EQUATOR);
  await until(() => nearby(owner).length === 3 && nearby(crew).length === 3, 'the boats nearby again, none close');
  assert.deepEqual(nearby(owner)[2], { type: 'nearby', boats: [] });
  await until(() => extension.lines.filter((line) => line.type === 'ping').length > 1, 'pings on the extension');
  assert.deepEqual(nearby(extension), [], 'never on an extension');
});

test('stopping: no boats nearby after the sessions are told, and none read', async (t) => {
  const plugin = await startPlugin(t);
  const { app, runtime, second, watch } = plugin;
  const owner = await openApp(plugin, OWNER);
  second(EQUATOR);
  await until(() => owner.lines.some((line, i) => i >= owner.read && line.type === 'nearby'), 'the boats nearby at the first tick');
  await runtime.stop();
  await owner.waitClosed();
  assert.deepEqual(owner.lines.at(-1), { type: 'stopping', reason: 'restart' });
  let reads = 0;
  app.getPath = () => {
    reads += 1;
    return {};
  };
  for (let i = 0; i < 31; i++) second(EQUATOR);
  watch().tick();
  assert.equal(reads, 0, 'the watch stopped: its ticks gone');
});

test('a command applied: its alarms, then the state on every app session, then its result; refused: its result alone', async (t) => {
  const plugin = await startPlugin(t);
  const { open, second } = plugin;
  const owner = await open(OWNER);
  const crew = await open(CREW);
  const extension = await open(OWNER, { extension: true });
  assert.deepEqual(await ask(owner, { id: 'c0', ...DROP, radius: 5 }), { type: 'result', id: 'c0', status: 'refused', reason: 'out_of_range' });
  assert.deepEqual(owner.lines.slice(2).map(brief), [['state', null], ['track', null], ['nearby', null], ['ping', null], ['result', 'refused']], 'refused: no state');

  second(EQUATOR);
  await sync(owner);
  assert.deepEqual(await ask(owner, { type: 'drop', id: 'c1', radius: 30 }), { type: 'result', id: 'c1', status: 'applied' });
  const [state, result] = owner.lines.slice(-2);
  assert.deepEqual([state.type, state.anchor.state, state.anchor.revision, result.id], ['state', 'acquiring', 1, 'c1']);
  await until(() => crew.lines.some((line) => line.type === 'state' && line.anchor), 'the state on the crew\'s session');
  assert.deepEqual(crew.lines.at(-1), state);

  for (let i = 0; i < 13; i++) second(at(EQUATOR, 45));
  const incident = plugin.watch().state().anchor.incidents[0];
  await sync(owner);
  assert.deepEqual(await ask(owner, { type: 'silence', id: 'c2', incidents: [{ id: incident.id, sounding: 1 }] }),
    { type: 'result', id: 'c2', status: 'applied' });
  const lines = owner.lines.slice(-3);
  assert.deepEqual(lines.map(brief), [['alarm', 'silenced'], ['state', null], ['result', 'applied']]);
  assert.deepEqual(lines[0], {
    type: 'alarm', action: 'silenced', incident: { id: incident.id, kind: 'drag', sounding: 1, silence: { left: 300, member: '7', name: 'Ayşe\'s iPhone' } },
    range: 45, radius: 30,
  });
  assert.deepEqual([lines[1].anchor.silenced, lines[1].anchor.silenceLeft], [true, 300]);
  await until(() => crew.lines.at(-1).type === 'state' && crew.lines.at(-2).action === 'silenced', 'the alarm and the state on the crew\'s session');
  assert.deepEqual(crew.lines.slice(-2), lines.slice(0, 2));
  await until(() => extension.lines.at(-1).action === 'silenced', 'the alarm on the extension');
  assert.ok(extension.lines.every((line) => line.type !== 'state' && line.type !== 'result'));

  assert.deepEqual(await ask(owner, { type: 'silence', id: 'c3', incidents: [{ id: incident.id, sounding: 2 }] }),
    { type: 'result', id: 'c3', status: 'refused', reason: 'alarm_changed' });
  assert.deepEqual(owner.lines.slice(-2).map(brief), [['result', 'applied'], ['result', 'refused']]);
});

test('an id sent again: the same answer, refusals too, nothing run twice; an id that is not an Id: invalid, with id null; a type it does not know: no answer', async (t) => {
  const { open, watch, second } = await startPlugin(t);
  const owner = await open(OWNER);
  const refused = (id, reason) => ({ type: 'result', id, status: 'refused', reason });
  assert.deepEqual(await ask(owner, { ...DROP, id: 'c1', radius: 5 }), refused('c1', 'out_of_range'));
  assert.deepEqual(await ask(owner, { ...DROP, id: 'c1' }), refused('c1', 'out_of_range'), 'the same id: the same answer');
  for (const id of [undefined, null, '', 'x'.repeat(65), 'é', 7, { id: 'c2' }]) {
    assert.deepEqual(await ask(owner, { ...DROP, id }), refused(null, 'invalid'), JSON.stringify(id));
  }
  const from = owner.lines.length;
  for (const type of ['anchor.set', 'hello', 'auth', 'state', 'result', 'ping', 'Drop', undefined]) owner.send({ ...DROP, type, id: `u-${type}` });
  owner.send({ type: 'hint' });
  assert.deepEqual(await ask(owner, { ...DROP, id: 'c1' }), refused('c1', 'out_of_range'), 'the next answer is to a command');
  assert.deepEqual(owner.lines.slice(from).filter((line) => line.type === 'result' && line.id !== 'c1'), [], 'none to the others');
  assert.equal(watch().armed, false, 'nothing ran');
  assert.deepEqual(await ask(owner, { ...DROP, id: 'c2' }), { type: 'result', id: 'c2', status: 'applied' });
  const { watchId } = watch().record;
  second();
  assert.deepEqual(await ask(owner, { ...DROP, id: 'c2' }), { type: 'result', id: 'c2', status: 'applied' }, 'sent again');
  assert.equal(watch().record.watchId, watchId, 'not dropped again');
  assert.deepEqual(await ask(owner, { ...DROP, id: 'c3' }), refused('c3', 'already_armed'));
  const again = await open(OWNER);
  assert.deepEqual(await ask(again, { ...DROP, id: 'c3' }), refused('c3', 'already_armed'), 'on a session of its own');
});

test('an extension, after welcome: the latest alarm of each incident that sounds, the oldest first, before any ping; its commands and its check not taken', async (t) => {
  const plugin = await startPlugin(t, { watchPort: { timing: { pingMs: 60 } } });
  const { app, open, second, watch, checkTimers } = plugin;
  const drag = dragging(plugin);
  watch().execute({ id: 'c1', type: 'silence', incidents: [{ id: drag.id, sounding: 1 }] }, {});
  for (let i = 0; i < 60; i++) second();
  const lost = watch().state().anchor.incidents[1];
  assert.equal(lost.kind, 'position_lost');
  /** What an extension gets between its welcome and its first ping. */
  const replay = async () => {
    const c = await open(OWNER, { extension: true });
    await until(() => c.lines.some((line) => line.type === 'ping'), 'a ping');
    return c.lines.slice(2, c.lines.findIndex((line) => line.type === 'ping'));
  };
  const lostRaised = { type: 'alarm', action: 'raised', incident: { id: lost.id, kind: 'position_lost', sounding: 1 }, radius: 30 };
  assert.deepEqual(await replay(), [lostRaised], 'the drag silenced: left out');

  for (let i = 0; i < 240; i++) second();
  const dragResounded = { type: 'alarm', action: 'resounded', incident: { id: drag.id, kind: 'drag', sounding: 2 }, radius: 30 };
  assert.deepEqual(await replay(), [dragResounded, lostRaised], 'its silence over: the drag first, raised first');

  const extension = await open(OWNER, { extension: true });
  extension.send({ type: 'weigh', id: 'e1', watchId: watch().record.watchId });
  extension.send({ type: 'check', id: 'e2' });
  extension.send({ type: 'nothing' });
  await sleep(150);
  assert.equal(watch().armed, true, 'not weighed');
  assert.equal(checkTimers.pending, 0, 'not checked');
  assert.ok(app.sent.every(({ pgn }) => pgn === 126983 || pgn === 126985), 'nothing sent to NMEA 2000 but the alarms');
  assert.ok(extension.lines.every((line) => line.type !== 'result'), 'not answered');

  watch().execute({ id: 'c2', type: 'weigh', watchId: watch().record.watchId });
  assert.deepEqual(await replay(), [], 'ended: forgotten');
});

test('a test of the phone: a test alarm on this phone\'s sessions only, then the state and its result; not_listening, and nothing sent, without its extension', async (t) => {
  const { open } = await startPlugin(t);
  const owner = await open(OWNER);
  const ownerExtension = await open(OWNER, { extension: true });
  const crew = await open(CREW);
  assert.deepEqual(await ask(crew, { type: 'test', id: 'p1', channel: 'phone' }), { type: 'result', id: 'p1', status: 'refused', reason: 'not_listening' });
  assert.deepEqual(await ask(owner, { type: 'test', id: 'p2', channel: 'phone' }), { type: 'result', id: 'p2', status: 'applied' });
  assert.deepEqual(owner.lines.slice(-3).map(brief), [['alarm', 'test'], ['state', null], ['result', 'applied']]);
  assert.deepEqual(owner.lines.at(-3), { type: 'alarm', action: 'test' });
  await until(() => ownerExtension.lines.length === 4, 'the test on the extension');
  assert.deepEqual(ownerExtension.lines[3], { type: 'alarm', action: 'test' });
  await sync(crew);
  await sleep(100);
  assert.ok(crew.lines.every((line) => line.type !== 'alarm'), 'not on another phone');
  assert.equal(ownerExtension.lines.length, 4);
  assert.deepEqual(await ask(owner, { type: 'test', id: 'p3', channel: 'plotter' }), { type: 'result', id: 'p3', status: 'refused', reason: 'invalid' });
});

test('a test of the stereo: answered once it confirms, on every open session that sent its id, run once', async (t) => {
  const { open, second, stereo } = await startPlugin(t);
  const first = await open(OWNER);
  const crew = await open(CREW);
  first.send({ type: 'test', id: 't1', channel: 'stereo' });
  await sync(first);
  assert.deepEqual(stereo.calls, [['take', { on: true, volume: 9 }]]);
  crew.send({ type: 'test', id: 't1', channel: 'stereo' });
  await sync(crew);
  const again = await open(OWNER); // the first session replaced, as when the phone comes back
  again.send({ type: 'test', id: 't1', channel: 'stereo' });
  await sync(again);
  assert.deepEqual(await ask(crew, { type: 'test', id: 't2', channel: 'stereo' }), { type: 'result', id: 't2', status: 'refused', reason: 'busy' });
  second();
  await sleep(100);
  assert.ok([first, crew, again].every((c) => !c.lines.some((line) => line.id === 't1')), 'not confirmed yet');

  stereo.playing = 'sounding';
  second();
  for (const c of [crew, again]) {
    assert.deepEqual(await resultOf(c, 't1'), { type: 'result', id: 't1', status: 'applied' });
    const [state, result] = c.lines.slice(-2);
    assert.deepEqual([state.type, state.channels.stereo, result.id], ['state', 'sounding', 't1']);
  }
  assert.equal(stereo.calls.length, 1, 'run once');
  assert.deepEqual(first.lines.at(-1), { type: 'refused', reason: 'replaced' });
  assert.ok(!first.lines.some((line) => line.id === 't1'), 'the session replaced: nothing');
  assert.deepEqual(await ask(again, { type: 'test', id: 't1', channel: 'stereo' }), { type: 'result', id: 't1', status: 'applied' }, 'the answer kept');
});

test('the stereo\'s zones from a phone: those chosen in the state on every app session, ahead of the result; one the state does not tell refused', async (t) => {
  const plugin = await startPlugin(t);
  const owner = await openApp(plugin, OWNER);
  const crew = await openApp(plugin, CREW);
  plugin.stereo.told = { serial: '1234567890', zones: [{ zone: 1, name: 'Saloon' }, { zone: 2, name: 'Cockpit' }] };
  assert.deepEqual(await ask(owner, { type: 'settings', id: 'z1', stereo: { zones: [{ zone: 1, on: false }] } }), { type: 'result', id: 'z1', status: 'applied' });
  const zones = [{ zone: 1, name: 'Saloon', on: false }, { zone: 2, name: 'Cockpit', on: true }];
  const [state, result] = owner.lines.slice(-2);
  assert.deepEqual([state.type, state.settings.stereo, result.id], ['state', { on: true, volume: 9, zones }, 'z1']);
  await until(() => crew.lines.at(-1).type === 'state' && crew.lines.at(-1).settings.stereo.zones, 'the state on the other session');
  assert.deepEqual(crew.lines.at(-1).settings.stereo.zones, zones);
  assert.deepEqual(await ask(crew, { type: 'settings', id: 'z2', stereo: { zones: [{ zone: 1, on: true }, { zone: 3, on: true }] } }), { type: 'result', id: 'z2', status: 'refused', reason: 'invalid' });
});

test('the NMEA 2000 displays from a phone: a test of them out at once; turned off, as every app session sees, no test; an alarm acknowledged on one silenced on every session, by it', async (t) => {
  const plugin = await startPlugin(t);
  const { app, open, second } = plugin;
  const owner = await openApp(plugin, OWNER);
  const crew = await openApp(plugin, CREW);
  const extension = await open(OWNER, { extension: true });
  assert.deepEqual(await ask(owner, { type: 'test', id: 'n1', channel: 'nmea2000' }), { type: 'result', id: 'n1', status: 'applied' });
  const [sending, result] = owner.lines.slice(-2);
  assert.deepEqual([sending.type, sending.channels.nmea2000, result.id], ['state', 'sending', 'n1']);
  assert.deepEqual(await ask(crew, { type: 'test', id: 'n2', channel: 'nmea2000' }), { type: 'result', id: 'n2', status: 'refused', reason: 'busy' });
  second();
  assert.deepEqual(app.sent.splice(0).map(({ pgn, fields }) => [pgn, fields['Alert Text Description']]), [[126983, undefined], [126985, 'Anchor Alarm test']]);

  assert.deepEqual(await ask(crew, { type: 'settings', id: 'n3', nmea2000: { on: false } }), { type: 'result', id: 'n3', status: 'applied' });
  await until(() => owner.lines.at(-1).type === 'state' && !owner.lines.at(-1).settings.nmea2000.on, 'the state on the other session');
  assert.deepEqual([owner.lines.at(-1).channels.nmea2000, owner.lines.at(-1).settings], ['off', { stereo: { on: true, volume: 9 }, nmea2000: { on: false } }]);
  assert.deepEqual(await ask(owner, { type: 'test', id: 'n4', channel: 'nmea2000' }), { type: 'result', id: 'n4', status: 'refused', reason: 'off' });
  assert.equal((await ask(owner, { type: 'settings', id: 'n5', nmea2000: { on: true } })).status, 'applied');

  const drag = dragging(plugin);
  const { fields } = app.sent.filter((m) => m.pgn === 126983 && m.fields['Alert State'] === 2).at(-1);
  const answer = { ...fields, 'Response Command': 'Acknowledge' };
  app.emit('N2KAnalyzerOut', { pgn: 126984, src: 9, dst: 255, prio: 2, fields: answer });
  const silenced = {
    type: 'alarm', action: 'silenced', incident: { id: drag.id, kind: 'drag', sounding: 1, silence: { left: 300, name: 'NMEA 2000' } }, range: 45, radius: 30,
  };
  for (const c of [owner, crew, extension]) {
    await until(() => c.lines.some((line) => line.action === 'silenced'), 'the silence on every session');
    assert.deepEqual(c.lines.find((line) => line.action === 'silenced'), silenced);
  }
  second(at(EQUATOR, 45));
  await until(() => owner.lines.at(-1).type === 'state' && owner.lines.at(-1).anchor.silenced, 'the state');
  assert.equal(owner.lines.at(-1).channels.nmea2000, 'ready');
});

test('a stop while a test of the stereo waits: no answer, only stopping', async (t) => {
  const { open, runtime } = await startPlugin(t);
  const owner = await open(OWNER);
  owner.send({ type: 'test', id: 't1', channel: 'stereo' });
  await sync(owner);
  await runtime.stop();
  await owner.waitClosed();
  assert.deepEqual(owner.lines.at(-1), { type: 'stopping', reason: 'restart' });
  assert.ok(!owner.lines.some((line) => line.id === 't1'));
});

test('a check: one boat check answers every app session that asked, each with its id, in a result applied with the findings alone', async (t) => {
  const plugin = await startPlugin(t);
  const { app, runtime, checkTimers, advance } = plugin;
  const owner = await openApp(plugin, OWNER);
  const crew = await openApp(plugin, CREW);
  owner.send({ type: 'check', id: 'k1' });
  await sync(owner);
  crew.send({ type: 'check', id: 'k2' });
  crew.send({ type: 'check', id: 7 });
  await sync(crew);
  assert.equal(checkTimers.pending, 1, 'one check');
  checkTimers.advance(3000);
  const check = { nmea2000: false, ...runtime.gx, signalkVersion: '2.37.0' };
  const result = (id) => ({ type: 'result', id, status: 'applied', check });
  assert.deepEqual(await resultOf(owner, 'k1'), result('k1'));
  assert.deepEqual(await resultOf(crew, null), result(null), 'an id that is not an Id: null');
  assert.deepEqual(owner.lines.slice(owner.read), [result('k1')], 'no state before it');
  assert.deepEqual(crew.lines.slice(crew.read), [result('k2'), result(null)]);

  assert.deepEqual(await ask(crew, { type: 'check', id: 'k3' }), result('k3'), 'within 10 s of its start: at once');
  assert.equal(checkTimers.pending, 0, 'no new check');
  advance(10000);
  owner.send({ type: 'check', id: 'k1' });
  await until(() => checkTimers.pending === 1, 'a new check, for the same id: not kept by it');
  checkTimers.advance(3000);
  await until(() => owner.lines.filter((line) => line.id === 'k1').length === 2, 'its answer');
  assert.deepEqual(app.sent, [], 'nothing sent to NMEA 2000');
});

test('a stop while a check runs: no answer, only stopping; its timer cleared, and its one listener kept', async (t) => {
  const { app, open, runtime, checkTimers } = await startPlugin(t);
  const owner = await open(OWNER);
  const listeners = app.listenerCount('N2KAnalyzerOut');
  owner.send({ type: 'check', id: 'k1' });
  await until(() => checkTimers.pending === 1, 'the check');
  assert.deepEqual([app.listenerCount('N2KAnalyzerOut'), checkTimers.pending], [listeners + 1, 1]);
  await runtime.stop();
  await owner.waitClosed();
  assert.deepEqual(owner.lines.at(-1), { type: 'stopping', reason: 'restart' });
  assert.ok(!owner.lines.some((line) => line.id === 'k1'));
  assert.deepEqual([app.listenerCount('N2KAnalyzerOut'), checkTimers.pending], [listeners + 1, 0]);
});

test('stopping: what sounds ends, on every session, before stopping: restart, or unpaired when Saillogger ended the pairing', async (t) => {
  for (const reason of ['restart', 'unpaired']) {
    const plugin = await startPlugin(t);
    const drag = dragging(plugin);
    const app = await openApp(plugin, OWNER);
    const extension = await plugin.open(OWNER, { extension: true });
    const stopped = reason === 'restart' ? plugin.runtime.stop() : plugin.runtime.session.onUnlinked(plugin.runtime.session);
    await app.waitClosed();
    await extension.waitClosed();
    await stopped;
    const ended = { type: 'alarm', action: 'ended', incident: { id: drag.id, kind: 'drag', sounding: 1 }, reason, range: 45, radius: 30 };
    for (const c of [app, extension]) assert.deepEqual(c.lines.slice(-2), [ended, { type: 'stopping', reason }], reason);
  }
});

test('the watch never puts anything into Signal K: not as it drops, drags, is silenced, set, tested or weighed', async (t) => {
  const plugin = await startPlugin(t);
  const { app, open, second, watch } = plugin;
  const owner = await open(OWNER);
  await open(OWNER, { extension: true });
  second(EQUATOR);
  assert.equal((await ask(owner, { type: 'drop', id: 'c1', radius: 30 })).status, 'applied');
  for (let i = 0; i < 13; i++) second(at(EQUATOR, 45));
  const [incident] = watch().state().anchor.incidents;
  assert.equal((await ask(owner, { type: 'silence', id: 'c2', incidents: [{ id: incident.id, sounding: 1 }] })).status, 'applied');
  assert.equal((await ask(owner, { type: 'settings', id: 'c3', stereo: { volume: 18 } })).status, 'applied');
  assert.equal((await ask(owner, { type: 'adjust', id: 'c4', watchId: watch().record.watchId, revision: 1, radius: 60 })).status, 'applied');
  assert.equal((await ask(owner, { type: 'test', id: 'c5', channel: 'phone' })).status, 'applied');
  for (let i = 0; i < 60; i++) second();
  assert.equal((await ask(owner, { type: 'weigh', id: 'c6', watchId: watch().record.watchId })).status, 'applied');
  assert.deepEqual(app.handled, []);
});
