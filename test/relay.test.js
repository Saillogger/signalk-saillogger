'use strict';

/*
 * The relay inside the whole plugin (lib/relay/relay.js): its socket's
 * lifetime, hello and passes, opening again after a close, the heartbeat,
 * and what goes to the phones looking. Saillogger is a fake server, the
 * relay the stand-in of the test helpers, and the watch ticked by the test.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { Relay, thinTrack, MAX_VIEWERS } = require('../lib/relay/relay');
const { CONFIGURATION_FILE } = require('../lib/session');
const { sleep, controlledClock } = require('./helpers/fakes');
const { EQUATOR, at } = require('./helpers/anchor');
const { until, frame, TEXT } = require('./helpers/relay');
const { startPlugin, keepAlive, sync, since, signed, RELAY_URL, OWNER, CREW } = require('./helpers/relay-plugin');

const DROP = { type: 'drop', radius: 30, position: { ...EQUATOR } };
const isState = (m) => m && m.type === 'state';

/** The plugin's socket on the stand-in, number `n`, once its hello has come: { conn, hello }. */
async function socket(plugin, n = 1) {
  const conn = await plugin.stand.connection(n);
  return { conn, hello: await conn.nextOf('hello') };
}

/** Ticks `n` seconds. */
function seconds(plugin, n, position = null) {
  for (let i = 0; i < n; i++) plugin.second(position);
}

/** An AIS boat of `mmsi`, `metres` from EQUATOR, reporting now. */
function neighbour(plugin, mmsi, metres) {
  const { lat, lon } = at(EQUATOR, metres);
  const timestamp = new Date(plugin.watch().clock.systemNow()).toISOString();
  plugin.app.vessels[`urn:mrn:imo:mmsi:${mmsi}`] = { mmsi, navigation: { position: { value: { latitude: lat, longitude: lon }, timestamp } } };
}

/** Drops at EQUATOR, and drags 45 m out until a drag sounds: its incident. */
function dragging(plugin) {
  plugin.watch().execute({ id: 'd1', ...DROP }, {});
  for (let i = 0; i < 13; i++) plugin.second(at(EQUATOR, 45));
  assert.equal(plugin.watch().judge.state(), 'dragging');
  return plugin.watch().state().anchor.incidents[0];
}

test('the socket opens once her configuration names a relay, watch or not: hello first, with the pass, to the URL named; a fresh hello with a new pass; closed with 1000 as the relay leaves her configuration', async (t) => {
  const plugin = await startPlugin(t);
  const { conn, hello } = await socket(plugin);
  assert.deepEqual(hello, { type: 'hello', v: 1, pass: 'pass-1' });
  assert.equal(conn.messages.indexOf(hello), 0, 'the first frame');
  assert.deepEqual(plugin.urls.map((u) => u.url), [RELAY_URL]);
  assert.match(conn.request.headers['user-agent'], /^signalk-saillogger\//);
  assert.equal(plugin.watch().armed, false, 'no watch on');

  plugin.served.pass = 'pass-2';
  await plugin.fetch();
  assert.deepEqual(await conn.nextOf('hello'), { type: 'hello', v: 1, pass: 'pass-2' }, 'on the same socket');
  await plugin.fetch();
  await sync(conn);
  assert.deepEqual(conn.messages.filter((m) => m.type === 'hello').map((m) => m.pass), ['pass-1', 'pass-2'], 'the same pass: no hello');

  plugin.watch().execute({ id: 'd1', ...DROP }, {});
  seconds(plugin, 3);
  plugin.watch().execute({ id: 'w1', type: 'weigh', watchId: plugin.watch().record.watchId }, {});
  seconds(plugin, 3);
  await sync(conn);
  assert.equal(conn.closed, false, 'a watch dropped and weighed: still open');

  plugin.served.relay = null;
  await plugin.fetch();
  await conn.waitClosed();
  assert.equal(conn.closeCode, 1000);
  assert.equal(plugin.runtime.parts.relay.status.configured, false);
  seconds(plugin, 65);
  await sleep(100);
  assert.equal(plugin.stand.connections.length, 1, 'not opened again');
  assert.ok(plugin.app.debugLines.includes('relay: opened'), plugin.app.debugLines.join('\n'));
  assert.ok(!plugin.app.debugLines.some((line) => line.includes('pass-')), 'the pass never logged');
});

test('no socket without a relay in her configuration, nor with one that is not wss://, has no pass, or has no time left', async (t) => {
  for (const relay of [
    null,
    { url: 'ws://relay.example.test/v1/boat', pass: 'pass-1', expiresIn: 10800 },
    { url: 'https://relay.example.test/v1/boat', pass: 'pass-1', expiresIn: 10800 },
    { url: RELAY_URL, pass: '', expiresIn: 10800 },
    { url: RELAY_URL, pass: 'p'.repeat(4097), expiresIn: 10800 },
    { url: RELAY_URL, pass: 'pass-1', expiresIn: 0 },
  ]) {
    const plugin = await startPlugin(t, { served: { relay } });
    seconds(plugin, 5);
    await sleep(100);
    assert.equal(plugin.stand.connections.length, 0, JSON.stringify(relay).slice(0, 100));
    assert.equal(plugin.runtime.parts.relay.status.configured, false);
  }
});

test('after a close but its own 1000, it opens again a random 0 to 60 s later: 1001, 4409, 4408, 4429 and a dropped connection alike', async (t) => {
  const plugin = await startPlugin(t, { random: () => 0.25 });
  let { conn } = await socket(plugin);
  const closes = [(c) => c.close(1001), (c) => c.close(4409), (c) => c.close(4408), (c) => c.close(4429), (c) => c.destroy()];
  for (const [i, close] of closes.entries()) {
    close(conn);
    await until(() => !plugin.runtime.parts.relay.status.open, 'the plugin\'s close');
    seconds(plugin, 14);
    await sleep(100);
    assert.equal(plugin.stand.connections.length, i + 1, `close ${i + 1}: not within 15 s`);
    plugin.second();
    ({ conn } = await socket(plugin, i + 2));
  }
  assert.equal(plugin.runtime.parts.relay.status.closed, 5);
});

test('the wait before opening again is random, up to 60 s', async (t) => {
  for (const [random, wait] of [[0, 0], [1, 60]]) {
    const plugin = await startPlugin(t, { random: () => random });
    const { conn } = await socket(plugin);
    conn.close(1001);
    await until(() => !plugin.runtime.parts.relay.status.open, 'the plugin\'s close');
    if (wait > 0) {
      seconds(plugin, wait - 1);
      await sleep(100);
      assert.equal(plugin.stand.connections.length, 1, `${wait} s: not sooner`);
    }
    plugin.second();
    await socket(plugin, 2);
  }
});

test('after 4401, her configuration is asked for at once, and the socket opens again only with a new pass, a random 0 to 60 s after the close', async (t) => {
  const plugin = await startPlugin(t, { random: () => 0.25 });
  const { conn } = await socket(plugin);
  const before = plugin.configurations();
  conn.close(4401);
  await until(() => !plugin.runtime.parts.relay.status.open, 'the plugin\'s close');
  seconds(plugin, 30);
  await sleep(100);
  assert.equal(plugin.stand.connections.length, 1, 'not with the pass refused');
  plugin.served.pass = 'pass-2';
  seconds(plugin, 31);
  plugin.runtime.parts.uplink.wake();
  await until(() => plugin.configurations() > before, 'her configuration, asked for a minute after the last, not an hour');
  const again = await socket(plugin, 2);
  assert.deepEqual(again.hello, { type: 'hello', v: 1, pass: 'pass-2' });
  assert.ok(plugin.app.debugLines.includes('relay: closed (4401): her configuration asked for, for a new pass'), plugin.app.debugLines.join('\n'));
});

/** Counts the times the plugin wants her configuration at once: { wanted }. */
function countWanted(plugin) {
  const { session } = plugin.runtime;
  const want = session.configurationWanted.bind(session);
  const count = { wanted: 0 };
  session.configurationWanted = () => {
    count.wanted += 1;
    want();
  };
  return count;
}

test('a socket that closes between its hello and the relay\'s first viewers, dropped or with a code of the relay\'s, has her configuration asked for, a minute after the last at the soonest; the pass is not taken as refused: it opens again a random 0 to 60 s later, with the pass then current', async (t) => {
  const plugin = await startPlugin(t, { random: () => 0.25, viewersFirst: false }); // the relay takes no hello
  const count = countWanted(plugin);
  let { conn, hello } = await socket(plugin);
  assert.equal(hello.pass, 'pass-1');
  plugin.time.time.advance(61 * 1000); // a minute since her configuration came
  await keepAlive(conn); // a frame, but no viewers
  const before = plugin.configurations();
  plugin.served.pass = 'pass-2';
  conn.destroy();
  await until(() => plugin.configurations() > before, 'her configuration, asked for at once');
  assert.equal(count.wanted, 1);
  seconds(plugin, 14);
  await sleep(100);
  assert.equal(plugin.stand.connections.length, 1, 'not within 15 s');
  plugin.second();
  ({ conn, hello } = await socket(plugin, 2));
  assert.equal(hello.pass, 'pass-2', 'with the pass then current');

  const asked = plugin.configurations();
  conn.close(4409);
  await until(() => !plugin.runtime.parts.relay.status.open, 'the plugin\'s close');
  assert.equal(count.wanted, 2);
  seconds(plugin, 15);
  ({ conn, hello } = await socket(plugin, 3));
  assert.equal(hello.pass, 'pass-2', 'the same pass: not taken as refused');
  plugin.runtime.parts.uplink.wake();
  await sleep(100);
  assert.equal(plugin.configurations(), asked, 'not within a minute of the last');
  plugin.time.time.advance(46 * 1000);
  plugin.runtime.parts.uplink.wake();
  await until(() => plugin.configurations() > asked, 'her configuration, a minute after the last');
  const lines = plugin.app.debugLines.filter((line) => line.startsWith('relay: closed'));
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.match(lines[0], /^relay: closed \(1006(, [A-Z]+)?\) before the relay took the hello: her configuration asked for, again in 15 s$/);
  assert.equal(lines[1], 'relay: closed (4409) before the relay took the hello: her configuration asked for, again in 15 s');
});

test('after the relay\'s first viewers, a close asks for nothing, dropped or with a code of the relay\'s: it opens again a random 0 to 60 s later, as before', async (t) => {
  const plugin = await startPlugin(t, { random: () => 0.25 });
  const count = countWanted(plugin);
  let { conn } = await socket(plugin);
  plugin.time.time.advance(61 * 1000); // her configuration could be asked for at once
  await keepAlive(conn); // the relay's first viewers came before
  const before = plugin.configurations();
  for (const [n, close] of [[1, (c) => c.destroy()], [2, (c) => c.close(4409)]]) {
    close(conn);
    await until(() => !plugin.runtime.parts.relay.status.open, 'the plugin\'s close');
    seconds(plugin, 15);
    ({ conn } = await socket(plugin, n + 1));
    await keepAlive(conn);
  }
  plugin.runtime.parts.uplink.wake();
  await sleep(100);
  assert.equal(count.wanted, 0);
  assert.equal(plugin.configurations(), before, 'not asked for');
  const lines = plugin.app.debugLines.filter((line) => line.startsWith('relay: closed'));
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.match(lines[0], /^relay: closed \(1006(, [A-Z]+)?\): again in 15 s$/);
  assert.equal(lines[1], 'relay: closed (4409): again in 15 s');
});

test('a ping is answered with a pong; with no frame for 75 s the socket is closed, and opened again a random 0 to 60 s later', async (t) => {
  const plugin = await startPlugin(t, { random: () => 0 });
  const { conn } = await socket(plugin);
  conn.send({ type: 'ping' });
  assert.deepEqual(await conn.nextOf('pong'), { type: 'pong' });
  seconds(plugin, 60);
  conn.ping('frame');
  await until(() => conn.pongs.length === 1, 'the protocol\'s pong');
  seconds(plugin, 74);
  await sleep(100);
  assert.equal(conn.closed, false, 'any frame counts: 74 s since the last');
  plugin.second();
  await conn.waitClosed();
  assert.equal(conn.closeCode, 4408);
  plugin.second();
  const again = await socket(plugin, 2);
  assert.deepEqual(again.hello, { type: 'hello', v: 1, pass: 'pass-1' });
});

test('while a phone looks, the state goes every 5 s, watch or not, as the watch port\'s app sessions get it; at once, to it alone, to a phone that starts looking; nothing while none looks', async (t) => {
  const plugin = await startPlugin(t);
  const { conn } = await socket(plugin);
  seconds(plugin, 12);
  await sync(conn);
  assert.deepEqual(since(conn, 1), [], 'none looks: nothing');
  await plugin.open(OWNER, { extension: true }); // a phone that can sound, as the state counts them
  const timestamp = new Date(plugin.watch().clock.systemNow()).toISOString();
  const wind = [{ path: 'environment.wind.speedApparent', value: 6 }, { path: 'environment.wind.angleApparent', value: 0.3 }];
  plugin.app.pushDelta({ context: 'vessels.self', updates: [{ $source: 'test.wind', timestamp, values: wind }] });
  const depth = [{ path: 'environment.depth.belowTransducer', value: 2.64 }];
  plugin.app.pushDelta({ context: 'vessels.self', updates: [{ $source: 'test.sounder', timestamp, values: depth }] });
  conn.send({ type: 'viewers', phones: [OWNER.entry.keyId] });
  const first = await conn.nextOf('state');
  assert.deepEqual(first, { ...plugin.watch().state({ phones: 1 }), to: OWNER.entry.keyId });
  assert.equal(first.anchor, null, 'no watch on');
  assert.deepEqual(first.wind, { speed: 6, max: 6, age: 0 }, 'the wind too');
  assert.deepEqual(first.depth, { belowTransducer: 2.64 }, 'and the depth');
  seconds(plugin, 4);
  await sync(conn);
  let from = conn.messages.length;
  assert.equal(since(conn, conn.messages.indexOf(first) + 1).filter(isState).length, 0, 'not within 5 s');
  plugin.second();
  assert.deepEqual(await conn.nextOf('state'), plugin.watch().state({ phones: 1 }), 'to every phone looking: no "to"');

  conn.send({ type: 'viewers', phones: [OWNER.entry.keyId, CREW.entry.keyId] });
  assert.deepEqual(await conn.nextOf('state'), { ...plugin.watch().state({ phones: 1 }), to: CREW.entry.keyId }, 'only the phone new');
  plugin.watch().execute({ id: 'd1', ...DROP }, {});
  from = conn.messages.length;
  seconds(plugin, 10, EQUATOR);
  await sync(conn);
  const states = since(conn, from).filter(isState);
  assert.equal(states.length, 2, 'every 5 s');
  assert.ok(states.every((s) => s.to === undefined && s.anchor && s.anchor.radius === 30), 'the watch on');

  conn.send({ type: 'viewers', phones: [] });
  await sync(conn);
  from = conn.messages.length;
  seconds(plugin, 12);
  await sync(conn);
  assert.deepEqual(since(conn, from), [], 'none looks: nothing');
});

test('no state while the watch has not judged for 45 s, neither every 5 s nor to a phone that starts looking; again once it judges', async (t) => {
  const plugin = await startPlugin(t);
  const { conn } = await socket(plugin);
  conn.send({ type: 'viewers', phones: [OWNER.entry.keyId] });
  await conn.nextOf('state');
  const judge = plugin.watch().judge.tick;
  plugin.watch().judge.tick = () => {
    throw new Error('stuck');
  };
  seconds(plugin, 40);
  await keepAlive(conn);
  seconds(plugin, 5);
  await sync(conn);
  let from = conn.messages.length;
  seconds(plugin, 20);
  conn.send({ type: 'viewers', phones: [OWNER.entry.keyId, CREW.entry.keyId] });
  await sync(conn);
  assert.deepEqual(since(conn, from).map((m) => [m.type, m.to]), [['track', CREW.entry.keyId], ['nearby', CREW.entry.keyId]],
    'judged 45 s ago or more: no state, the track and the boats nearby alone');
  plugin.watch().judge.tick = judge;
  from = conn.messages.length;
  seconds(plugin, 5);
  await sync(conn);
  assert.deepEqual(since(conn, from).map((m) => [m.type, m.to]), [['state', undefined]], 'judging again');
});

test('each alarm goes to the phones looking as it happens, as the watch port\'s sessions get it; none while none looks', async (t) => {
  const plugin = await startPlugin(t);
  const { conn } = await socket(plugin);
  const aboard = await plugin.open(CREW, { extension: true });
  const drag = dragging(plugin);
  await sync(conn);
  assert.deepEqual(since(conn, 1), [], 'none looks: the drag not sent');
  conn.send({ type: 'viewers', phones: [OWNER.entry.keyId] });
  const state = await conn.nextOf('state');
  assert.deepEqual(state.anchor.incidents, [{ id: drag.id, kind: 'drag', sounding: 1 }], 'the state tells it');
  plugin.watch().execute({ id: 's1', type: 'silence', incidents: [{ id: drag.id, sounding: 1 }] }, { member: '4821', name: 'Tom\'s phone' });
  const silenced = await conn.nextOf('alarm');
  await until(() => aboard.lines.some((line) => line.type === 'alarm' && line.action === 'silenced'), 'the alarm aboard');
  assert.deepEqual(silenced, aboard.lines.find((line) => line.type === 'alarm' && line.action === 'silenced'));
  assert.equal(silenced.to, undefined, 'to every phone looking');
  assert.deepEqual(silenced.incident.silence, { left: 300, member: '4821', name: 'Tom\'s phone' });
});

test('a phone that starts looking gets her track after its state, a point a minute, the latest of each, then the boats nearby as aboard, on a boat that logs too', async (t) => {
  const plugin = await startPlugin(t, { served: { relay: null, anchorOnly: false } });
  neighbour(plugin, '239000001', 120);
  for (let i = 0; i < 30; i++) {
    plugin.time.time.advance(9000);
    plugin.second(at(EQUATOR, i));
  }
  const full = plugin.watch().trackMessage().points;
  assert.equal(full.length, 30);
  plugin.served.relay = undefined;
  await plugin.fetch();
  const { conn } = await socket(plugin);
  conn.send({ type: 'viewers', phones: [OWNER.entry.keyId] });
  const state = await conn.nextOf('state');
  const track = await conn.next();
  assert.equal(conn.messages.indexOf(track), conn.messages.indexOf(state) + 1, 'straight after the state');
  assert.deepEqual(Object.keys(track), ['type', 'points', 'to']);
  assert.equal(track.to, OWNER.entry.keyId);
  const now = plugin.watch().trackMessage().points;
  assert.deepEqual(track.points, thinTrack(now));
  const minutes = track.points.map(([age]) => Math.floor(age / 60));
  assert.deepEqual(minutes, [...new Set(minutes)], 'one point a minute');
  assert.ok(minutes.length >= 5 && minutes.length <= 7, String(minutes));
  assert.deepEqual(track.points.at(-1), now.at(-1), 'the latest point kept');
  for (const [age] of track.points) {
    assert.equal(age, Math.min(...now.filter(([a]) => Math.floor(a / 60) === Math.floor(age / 60)).map(([a]) => a)), 'the latest of its minute');
  }
  const nearby = await conn.next();
  assert.deepEqual(nearby, { ...plugin.watch().nearbyMessage(), to: OWNER.entry.keyId }, 'straight after the track');
  assert.deepEqual(nearby.boats.map((b) => b.mmsi), [239000001]);
  conn.send({ type: 'viewers', phones: [OWNER.entry.keyId, CREW.entry.keyId] });
  await conn.nextOf('state');
  assert.deepEqual([await conn.next(), await conn.next()].map((m) => [m.type, m.to]), [['track', CREW.entry.keyId], ['nearby', CREW.entry.keyId]],
    'to each as it starts looking');
});

test('while a phone looks, the boats nearby go to every phone looking every 3 minutes, whole, none close or not; nothing while none looks', async (t) => {
  const plugin = await startPlugin(t);
  const { conn } = await socket(plugin);
  neighbour(plugin, '239000001', 120);
  /** What comes in the next `n` seconds, but the states: [type, to, how many boats]. */
  const after = async (n) => {
    const from = conn.messages.length;
    for (let left = n; left > 0; left -= 60) {
      seconds(plugin, Math.min(left, 60), EQUATOR);
      await sync(conn);
    }
    return since(conn, from).filter((m) => !isState(m)).map((m) => [m.type, m.to, m.boats && m.boats.length]);
  };
  const look = async (...phones) => {
    const from = conn.messages.length;
    conn.send({ type: 'viewers', phones: phones.map((who) => who.entry.keyId) });
    await sync(conn);
    return since(conn, from).filter((m) => m.type === 'nearby').map((m) => [m.to, m.boats.length]);
  };
  assert.deepEqual(await after(200), [], 'none looks: nothing');
  assert.deepEqual(await look(OWNER), [[OWNER.entry.keyId, 1]]);
  assert.deepEqual(await after(120), []);
  assert.deepEqual(await look(OWNER, CREW), [[CREW.entry.keyId, 1]], 'at once, to the phone new alone');
  assert.deepEqual(await after(59), [], 'not within 3 minutes');
  assert.deepEqual(await after(1), [['nearby', undefined, 1]], 'to every phone looking: no "to"');
  delete plugin.app.vessels['urn:mrn:imo:mmsi:239000001'];
  assert.deepEqual(await after(179), []);
  assert.deepEqual(await after(1), [['nearby', undefined, 0]], 'none close: an empty list');
  assert.deepEqual(await look(), []);
  assert.deepEqual(await after(200), [], 'none looks: nothing');
  assert.deepEqual(await look(CREW), [[CREW.entry.keyId, 0]], 'looking again: again at once');
  assert.deepEqual(await after(179), [], 'and 3 minutes from then');
  assert.deepEqual(await after(1), [['nearby', undefined, 0]]);
});

test('a track is thinned to the latest point in each minute counted back from now', () => {
  const points = [[299, 1, 1], [289, 2, 2], [241, 3, 3], [239, 4, 4], [180, 5, 5], [179, 6, 6], [59, 7, 7], [0, 8, 8]];
  assert.deepEqual(thinTrack(points), [[241, 3, 3], [180, 5, 5], [179, 6, 6], [0, 8, 8]]);
  assert.deepEqual(thinTrack([]), []);
});

test('stopping, the watch\'s last alarms go to the phones looking, then the socket closes with 1000; unpaired, the pass goes with her configuration', async (t) => {
  for (const reason of ['restart', 'unpaired']) {
    const plugin = await startPlugin(t);
    const { conn } = await socket(plugin);
    const drag = dragging(plugin);
    conn.send({ type: 'viewers', phones: [OWNER.entry.keyId] });
    await conn.nextOf('state');
    const stopped = reason === 'restart' ? plugin.runtime.stop() : plugin.runtime.session.onUnlinked(plugin.runtime.session);
    await conn.waitClosed();
    await stopped;
    const ended = await conn.nextOf('alarm');
    assert.deepEqual(ended, { type: 'alarm', action: 'ended', incident: { id: drag.id, kind: 'drag', sounding: 1 }, reason, range: 45, radius: 30 });
    assert.equal(conn.closeCode, 1000, reason);
    assert.equal(fs.existsSync(path.join(plugin.dir, CONFIGURATION_FILE)), reason === 'restart', 'the cached pass gone with the pairing');
  }
});

test('after a restart the cached pass is tried at once, its end unknown; a fetched one follows in a fresh hello', async (t) => {
  const first = await startPlugin(t);
  await socket(first);
  await first.runtime.stop();
  first.mock.down = true;
  const second = await startPlugin(t, { dir: first.dir, stand: first.stand, mock: first.mock, time: first.time });
  const { conn, hello } = await socket(second, 2);
  assert.deepEqual(hello, { type: 'hello', v: 1, pass: 'pass-1' }, 'her configuration unreachable: the cached pass');
  first.mock.down = false;
  second.served.pass = 'pass-2';
  await second.fetch();
  assert.deepEqual(await conn.nextOf('hello'), { type: 'hello', v: 1, pass: 'pass-2' });
});

test('with less than 30 minutes of the pass left, her configuration is asked for at once', async (t) => {
  const plugin = await startPlugin(t, { served: { expiresIn: 1830 } });
  await socket(plugin);
  const asked = 'relay: the pass ends within 30 minutes: her configuration asked for';
  seconds(plugin, 29);
  assert.ok(!plugin.app.debugLines.includes(asked));
  plugin.second();
  assert.ok(plugin.app.debugLines.includes(asked));
  const before = plugin.configurations();
  plugin.served.expiresIn = 10800;
  seconds(plugin, 31);
  plugin.runtime.parts.uplink.wake();
  await until(() => plugin.configurations() > before, 'her configuration, a minute after the last, not an hour');
  seconds(plugin, 40);
  assert.equal(plugin.app.debugLines.filter((line) => line === asked).length, 1, 'a fresh pass: not again');
});

test('of the phones the relay names as looking, 32 at most are taken; each gets the state, before any gets more, then the track and the boats nearby, however large, each built once', async (t) => {
  const plugin = await startPlugin(t);
  const { conn } = await socket(plugin);
  const watch = plugin.watch();
  const built = { state: 0, track: 0, nearby: 0 };
  const { state } = watch;
  // The most there can be: 24 hours of the boat's track, and 30 boats nearby, each with a whole line.
  const point = (age) => [age, -33.8688123, -151.2093456];
  const points = Array.from({ length: 8640 }, (_, i) => point(86399 - i * 10));
  const boats = Array.from({ length: 30 }, (_, i) => ({
    mmsi: 239000000 + i, name: 'A NAME OF 20 LETTERS', length: 123.4, beam: 21.3, position: { lat: -33.8688123, lon: -151.2093456 }, age: 3599, heading: 359.9,
    line: Array.from({ length: 150 }, (_, k) => point(86399 - k * 500)), closest: new Array(36).fill(300),
  }));
  watch.state = (options) => {
    built.state += 1;
    return state.call(watch, options);
  };
  watch.trackMessage = () => {
    built.track += 1;
    return { type: 'track', points };
  };
  watch.nearbyMessage = () => {
    built.nearby += 1;
    return { type: 'nearby', boats };
  };
  const phones = Array.from({ length: 1000 }, (_, i) => `phone-${i}`);
  const from = conn.messages.length;
  conn.send({ type: 'viewers', phones });
  await sync(conn);
  const sent = since(conn, from);
  assert.equal(MAX_VIEWERS, 32);
  const each = (type) => phones.slice(0, 32).map((phone) => [type, phone]);
  assert.deepEqual(sent.map((m) => [m.type, m.to]), [...each('state'), ...each('track'), ...each('nearby')]);
  assert.deepEqual(built, { state: 1, track: 1, nearby: 1 });
  assert.equal(plugin.runtime.parts.relay.status.viewers, 32);
});

test('a state, a track or boats nearby that cannot be built are logged at most once a minute, and nothing throws: the socket stays up, and a command from ashore is still answered', async (t) => {
  const plugin = await startPlugin(t);
  const { conn } = await socket(plugin);
  const watch = plugin.watch();
  watch.state = () => {
    throw new Error('no state');
  };
  watch.trackMessage = () => {
    throw new Error('no track');
  };
  watch.nearbyMessage = () => {
    throw new Error('no boats');
  };
  conn.send({ type: 'viewers', phones: [OWNER.entry.keyId, CREW.entry.keyId] });
  await sync(conn);
  seconds(plugin, 12);
  const command = {
    id: 'f1', ...DROP, installation: plugin.runtime.session.instanceId, expires: plugin.runtime.parts.clock.wallNow() + 60 * 1000,
  };
  conn.send({ type: 'command', ...signed(OWNER, command) });
  assert.deepEqual(await conn.nextOf('result'), { type: 'result', id: 'f1', status: 'applied', to: OWNER.entry.keyId });
  await sync(conn);
  assert.equal(conn.closed, false);
  assert.ok(!conn.messages.some((m) => ['state', 'track', 'nearby'].includes(m.type)));
  const lines = plugin.app.debugLines;
  assert.equal(lines.filter((line) => line === 'relay: the state could not be built (no state)').length, 1, lines.join('\n'));
  assert.equal(lines.filter((line) => line === 'relay: the track could not be built (no track)').length, 1);
  assert.equal(lines.filter((line) => line === 'relay: the boats nearby could not be built (no boats)').length, 1);
});

test('a relay that sends more than 200 frames in 10 s is closed with 1008, logged at most once a minute, and opened again a random 0 to 60 s later', async (t) => {
  const plugin = await startPlugin(t, { random: () => 0 });
  const flood = Buffer.concat(Array.from({ length: 1000 }, () => frame(TEXT, '{"type":"ping"}')));
  for (const n of [1, 2]) {
    const { conn } = await socket(plugin, n);
    conn.sendRaw(flood);
    await conn.waitClosed();
    assert.equal(conn.closeCode, 1008);
    assert.equal(conn.messages.filter((m) => m && m.type === 'pong').length, 199, 'of the 200 frames taken, the first viewers, then a pong for each ping; none after');
    await until(() => !plugin.runtime.parts.relay.status.open, 'the plugin\'s close');
    plugin.second();
  }
  await socket(plugin, 3);
  const lines = plugin.app.debugLines.filter((line) => line.startsWith('relay: closed'));
  assert.deepEqual(lines, ['relay: closed (1008, too many frames): again in 0 s']);
});

test('a message from the relay whose handling throws is logged at most once a minute, and nothing escapes: the socket stays up, and the next ping is answered', async (t) => {
  const plugin = await startPlugin(t);
  const { conn } = await socket(plugin);
  plugin.runtime.parts.commands.receive = () => {
    throw new Error('it broke');
  };
  for (let i = 0; i < 3; i++) conn.send({ type: 'command', ...signed(OWNER, { id: `x${i}`, ...DROP }) });
  conn.send({ type: 'ping' });
  assert.deepEqual(await conn.nextOf('pong'), { type: 'pong' });
  assert.equal(conn.closed, false);
  assert.equal(plugin.runtime.parts.relay.status.open, true);
  const lines = plugin.app.debugLines.filter((line) => line.startsWith('relay: a message'));
  assert.deepEqual(lines, ['relay: a message could not be handled (it broke)']);
});

test('the phones looking are forgotten with the socket: one the relay names again on the next gets the state at once, to it alone', async (t) => {
  const plugin = await startPlugin(t, { random: () => 0, viewersFirst: false }); // no viewers [] to clear the list for it
  let { conn } = await socket(plugin);
  conn.send({ type: 'viewers', phones: [OWNER.entry.keyId] });
  assert.equal((await conn.nextOf('state')).to, OWNER.entry.keyId);
  conn.close(1001);
  await until(() => !plugin.runtime.parts.relay.status.open, 'the plugin\'s close');
  assert.equal(plugin.runtime.parts.relay.status.viewers, 0);
  plugin.second();
  ({ conn } = await socket(plugin, 2));
  const from = conn.messages.length;
  conn.send({ type: 'viewers', phones: [OWNER.entry.keyId] });
  await sync(conn);
  assert.deepEqual(since(conn, from).filter(isState).map((m) => m.to), [OWNER.entry.keyId], 'at once, before any 5 s tick');
});

/** A socket as the relay's connect option gives it, driven by the test: what was sent, and its state. */
class StubSocket extends EventEmitter {
  constructor() {
    super();
    this.state = 'connecting';
    this.sent = [];
  }

  send(text) {
    if (this.state !== 'open') return false;
    this.sent.push(JSON.parse(text));
    return true;
  }

  close() {
    this.state = 'closing';
  }
}

test('after 4401, the pass refused is the one the relay was last given: a new pass that could not be sent before the close is tried', () => {
  const { clock, time } = controlledClock();
  const watch = new EventEmitter();
  const sockets = [];
  const asked = [];
  const relay = new Relay({
    watch, phones: () => 0, commands: { receive() {} }, clock, random: () => 0,
    onConfigurationWanted: () => asked.push(clock.monoNow()),
    connect: () => {
      sockets.push(new StubSocket());
      return sockets.at(-1);
    },
  });
  const pass = (p) => ({ url: RELAY_URL, pass: p, expiresIn: 10800 });
  relay.setRelay(pass('pass-1'));
  const [first] = sockets;
  first.state = 'open';
  first.emit('open');
  assert.deepEqual(first.sent, [{ type: 'hello', v: 1, pass: 'pass-1' }]);
  first.state = 'closing'; // the relay's close has come, not yet the end
  relay.setRelay(pass('pass-2'));
  assert.equal(first.sent.length, 1, 'the fresh hello could not go');
  first.state = 'closed';
  first.emit('close', 4401, '');
  assert.equal(asked.length, 1, 'her configuration asked for');
  time.advance(1000);
  watch.emit('tick');
  assert.equal(sockets.length, 2, 'pass-2, never refused, is tried');
  sockets[1].state = 'open';
  sockets[1].emit('open');
  assert.deepEqual(sockets[1].sent, [{ type: 'hello', v: 1, pass: 'pass-2' }]);
  sockets[1].state = 'closed';
  sockets[1].emit('close', 4401, '');
  time.advance(61 * 1000);
  watch.emit('tick');
  assert.equal(sockets.length, 2, 'pass-2 refused in its turn: not tried again');
  relay.setRelay(pass('pass-3'));
  assert.equal(sockets.length, 3);
});

test('with nothing heard for 75 s since its hello, the socket closed has her configuration asked for, as after any close before the relay\'s first viewers; not after them, nor when the hello could not go; 4401 before them asks once', () => {
  const { clock, time } = controlledClock();
  const watch = new EventEmitter();
  const sockets = [];
  const asked = [];
  const relay = new Relay({
    watch, phones: () => 0, commands: { receive() {} }, clock, random: () => 0,
    onConfigurationWanted: () => asked.push(sockets.length),
    connect: () => {
      sockets.push(new StubSocket());
      return sockets.at(-1);
    },
  });
  const open = (socket) => {
    socket.state = 'open';
    socket.emit('open');
  };
  const tick = (n = 1) => {
    for (let i = 0; i < n; i++) {
      time.advance(1000);
      watch.emit('tick');
    }
  };
  relay.setRelay({ url: RELAY_URL, pass: 'pass-1', expiresIn: 10800 });
  open(sockets[0]);
  tick(75);
  assert.equal(sockets[0].state, 'closing', 'closed for nothing heard');
  assert.deepEqual(asked, [1], 'nothing since the hello: asked for');

  tick();
  open(sockets[1]);
  sockets[1].emit('message', JSON.stringify({ type: 'viewers', phones: [] }));
  tick(75);
  assert.equal(sockets[1].state, 'closing');
  assert.deepEqual(asked, [1], 'after the viewers: not asked for');

  tick();
  open(sockets[2]);
  sockets[2].state = 'closed';
  sockets[2].emit('close', 1006, '');
  assert.deepEqual(asked, [1, 3], 'the next socket, dropped before its viewers: asked for');

  tick();
  sockets[3].emit('open'); // still connecting: the hello cannot go
  assert.deepEqual(sockets[3].sent, []);
  sockets[3].state = 'closed';
  sockets[3].emit('close', 1006, '');
  assert.deepEqual(asked, [1, 3], 'no hello gone: not asked for');

  tick();
  open(sockets[4]);
  sockets[4].state = 'closed';
  sockets[4].emit('close', 4401, '');
  assert.deepEqual(asked, [1, 3, 5], '4401 before the viewers: asked for once');
  tick(61);
  assert.equal(sockets.length, 5, 'the pass refused: not tried again');
});
