'use strict';

/*
 * The paired plugin for the relay's tests: Saillogger a fake server whose
 * configuration the test changes as it goes; the relay the stand-in
 * (relay.js), which takes the first hello on each socket with viewers [],
 * as the relay does, unless the test sets stand.viewersFirst false; the
 * anchor watch ticked by the test on a controlled clock, with a recording
 * stereo; and her phones OWNER and CREW. The plugin connects to the
 * stand-in over ws:// through the relay's connect option, whatever URL her
 * configuration names.
 */

const assert = require('node:assert');
const crypto = require('crypto');
const path = require('path');
const { Runtime } = require('../../lib/runtime');
const { LinkFile, newLink, LINK_FILE } = require('../../lib/pairing/link-file');
const { WebSocket } = require('../../lib/relay/websocket');
const { fakeServer } = require('./fake-server');
const { FakeApp, controlledClock, testRuntime } = require('./fakes');
const { tmpdir } = require('./tmp');
const { n2kFix, recordingStereo } = require('./anchor');
const { phone, connect, handshake } = require('./phone');
const { TestRelay, until } = require('./relay');

const SERVER_TIME = 1765000000000;
const RELAY_URL = 'wss://relay.example.test/v1/boat';
const A = 'can0.receiver-a';
const OWNER = phone({ role: 'owner', member: '7' });
const CREW = phone({ member: '4821' });

/** What GET /configuration answers: her phones, and her relay with pass `pass`, unless `relay` is given (null for none). */
function configuration({ phones = [OWNER.entry, CREW.entry], pass = 'pass-1', expiresIn = 10800, relay, anchorOnly = true, version = 1 } = {}) {
  const anchorAlarm = { phones };
  const block = relay === undefined ? { url: RELAY_URL, pass, expiresIn } : relay;
  if (block !== null) anchorAlarm.relay = block;
  return { configVersion: version, serverTime: SERVER_TIME, monitoring: {}, anchorOnly, anchorAlarm };
}

/**
 * The plugin on `dir`: { app, runtime, mock, stand, served, time, urls,
 * watch(), second(position), open(who), fetch(), sync(conn) }. `served`
 * is what configuration() is given, changed by the test as it goes; the
 * telemetry answer is `telemetry(body)`, a 204 by default. `stand`, `mock`
 * and `time` may be another run's, for a restart; `viewersFirst` false, a
 * stand-in that takes no hello; `checkTimers`, the boat check's timers.
 */
async function startPlugin(t, {
  dir = tmpdir(t), stand = null, mock = null, served = {}, telemetry = () => ({ status: 204 }), time = controlledClock(),
  random = () => 0.5, viewersFirst = true, checkTimers = null,
} = {}) {
  if (!stand) {
    stand = new TestRelay({ viewersFirst });
    await stand.listen();
    t.after(() => stand.close());
  }
  if (!mock) {
    mock = fakeServer({
      'GET /configuration': () => (mock.down ? { status: 503 } : { status: 200, body: { ...configuration(mock.served), serverTime: time.time.system } }),
      'POST /metadata': { status: 200 },
      'POST /telemetry': (body) => mock.telemetry(body),
    });
    mock.served = served;
    mock.telemetry = telemetry;
    mock.url = await mock.listen();
    t.after(() => mock.close());
    new LinkFile(path.join(dir, LINK_FILE)).write(newLink({ source: 'app', collectorId: 'TESTCOLLECTOR1234X', anchorOnly: true, label: 'Test Boat' }));
  }
  const app = new FakeApp({ dataDir: dir, perPath: true });
  const stereo = recordingStereo();
  const urls = [];
  const runtime = new Runtime(app, {}, testRuntime({
    env: { SAILLOGGER_API_URL: mock.url },
    clock: time.clock,
    anchor: { autoTick: false, stereo },
    boatCheck: { timers: checkTimers },
    relay: {
      random,
      connect: (url, options) => {
        urls.push({ url, options });
        return new WebSocket(stand.url, { ...options, plain: true });
      },
    },
  }));
  assert.equal(runtime.start(), true);
  t.after(() => runtime.stop());
  const configurations = () => mock.requests.filter((r) => r.path === '/configuration').length;
  const fetched = configurations();
  // Her configuration taken, not only asked for: its answer, still on its way, would undo a fetch() wanted since.
  const taken = () => configurations() > fetched && (mock.down || runtime.parts.settings.current.configVersion >= 0);
  await until(() => runtime.parts && runtime.parts.watchPort && runtime.parts.watchPort.port !== null && taken(),
    'the watch port, and her configuration');
  const watch = () => runtime.parts.watch;
  const second = (position = null) => {
    time.time.advance(1000);
    if (position) app.pushDelta(n2kFix(A, position));
    watch().tick();
  };
  /** A session of `who`'s on the watch port, once welcomed. */
  const open = async (who, { extension = false } = {}) => {
    const c = await connect(runtime.parts.watchPort.port);
    const { answer } = await handshake(c, who, { deviceKeyId: runtime.deviceKey.id, extension });
    assert.equal(answer.type, 'welcome', JSON.stringify(answer));
    return c;
  };
  /**
   * Her configuration fetched again, a minute on, as when it is wanted:
   * once it has come, and the watch has judged since. The relay pings
   * first on each socket open, as it would in that minute.
   */
  const fetch = async () => {
    const before = configurations();
    time.time.advance(61 * 1000);
    for (const c of stand.open) await keepAlive(c);
    runtime.session.configurationWanted();
    await until(() => configurations() > before, 'her configuration fetched again');
    await new Promise((resolve) => setTimeout(resolve, 50));
    second();
  };
  return { app, runtime, mock, stand, served: mock.served, time, urls, stereo, dir, watch, second, open, fetch, configurations };
}

/** A ping from the relay on `conn`, once its pong has come: everything the plugin sent before has come too. */
async function keepAlive(conn) {
  const before = conn.messages.length;
  conn.send({ type: 'ping' });
  await until(() => conn.messages.slice(before).some((m) => m && m.type === 'pong') || conn.closed, 'the pong');
}

/** As keepAlive, and what came is taken: next() reads what comes after. */
async function sync(conn) {
  await keepAlive(conn);
  conn.read = conn.messages.length;
}

/** The messages on `conn` since `from`, but the pongs. */
function since(conn, from = 0) {
  return conn.messages.slice(from).filter((m) => !m || m.type !== 'pong');
}

const LABEL = 'saillogger-relay-command/1';

/** `command` as `who` sends it from ashore: { phone, command, sig }, its text signed over the label, a zero byte and the text. */
function signed(who, command, { text = JSON.stringify(command), key = who.privateKey } = {}) {
  const bytes = Buffer.concat([Buffer.from(LABEL, 'ascii'), Buffer.from([0]), Buffer.from(text, 'utf8')]);
  const sig = crypto.sign('sha256', bytes, { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return { phone: who.entry.keyId, command: text, sig };
}

module.exports = { startPlugin, configuration, keepAlive, sync, since, signed, SERVER_TIME, RELAY_URL, OWNER, CREW, A };
