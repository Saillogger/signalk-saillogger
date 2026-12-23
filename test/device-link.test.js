'use strict';

/*
 * The plugin paired from the app, whole: unpaired, pairing
 * through the local API, paired, anchor-only, and unpaired by Saillogger or
 * from the plugin's settings; its device key, registered with Saillogger,
 * and the watch port her phones open sessions on.
 * The local API and the watch port listen on loopback, and Saillogger is a
 * fake server.
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const constants = require('../lib/constants');
const { Runtime, saveErrorCode } = require('../lib/runtime');
const { LinkFile, newLink, LINK_FILE } = require('../lib/pairing/link-file');
const { makeDeviceKey, loadDeviceKey, keyIdOf } = require('../lib/pairing/device-key');
const { ownerTag, readTag, OWNER_FILE } = require('../lib/store/owner');
const { ConfigurationStore, parseConfiguration } = require('../lib/uplink/config');
const { Journal } = require('../lib/store/journal');
const { fakeServer } = require('./helpers/fake-server');
const { FakeApp, controlledClock, sleep, testRuntime, localGet } = require('./helpers/fakes');
const { phone, connect, handshake } = require('./helpers/phone');
const { tmpdir } = require('./helpers/tmp');
const { nmea } = require('./helpers/nmea');
const { FakeSocket } = require('./helpers/mdns');
const { TYPE } = require('../lib/local/dns-packet');

const ID = 'TESTCOLLECTOR1234X';
const OTHER_ID = 'OTHERCOLLECTOR5678Y';
const SERVER_TIME = 1765000000000;
const INFO = '/saillogger/v1/info';
const PAIRING = '/saillogger/v1/pairing';

// The pairing, quicker than it is.
const TIMING = {
  fastMs: 20, slowMs: 40, fastForMs: 200, windowMs: 3000, backoffMaxMs: 100, ackFirstMs: 20, ackMaxMs: 100, ackForMs: 2000,
};

const pending = { status: 200, body: { state: 'pending', serverTime: SERVER_TIME } };
const claimed = (fields = {}) => ({
  status: 200,
  body: { state: 'claimed', serverTime: SERVER_TIME, collectorId: ID, anchorOnly: false, boatName: 'Test Boat', ...fields },
});
const acknowledged = { status: 200, body: { state: 'acknowledged', serverTime: SERVER_TIME } };
const keyAcknowledged = { status: 200, body: { state: 'acknowledged', serverTime: SERVER_TIME, deviceKey: 'registered' } };
/** The answer to a device key's registration by Collector ID: registered, under its id. */
const keyRegistered = (body) => ({
  status: 200,
  body: { state: 'registered', keyId: keyIdOf(crypto.createPublicKey({ key: Buffer.from(body.deviceKey, 'base64url'), format: 'der', type: 'spki' })), serverTime: SERVER_TIME },
});
const configured = (fields = {}) => ({ status: 200, body: { configVersion: 1, serverTime: SERVER_TIME, monitoring: {}, ...fields } });
const UNLINKED = { status: 410, body: { error: 'unlinked' } };
const telemetryAnswer = (body) => (body.samples.length === 0
  ? { status: 204 }
  : { status: 200, body: { accepted: body.samples.length, rejected: [], configVersion: 1, refreshMetadata: false, serverTime: SERVER_TIME } });

const ROUTES = {
  'POST /pairing': pending,
  'POST /pairing/ack': acknowledged,
  'GET /configuration': configured(),
  'POST /metadata': { status: 200 },
  'POST /telemetry': telemetryAnswer,
  'POST /events': (body) => ({ status: 200, body: { accepted: body.events.length, rejected: [], serverTime: SERVER_TIME } }),
  'POST /device-key': keyRegistered,
};

const sent = (mock, p) => mock.requests.filter((r) => r.path === p);
const readLink = (dir) => JSON.parse(fs.readFileSync(path.join(dir, LINK_FILE), 'utf8'));

/** The pairing in link.json, without the device key and the ack owed that are kept with it. */
function pairingIn(dir) {
  const { device, ack, ...pairing } = readLink(dir);
  return pairing;
}
const status = (app) => app.line.status || '';

function writeLink(dir, { source = 'app', collectorId = ID, anchorOnly = false, label = 'Test Boat', device, ack } = {}) {
  new LinkFile(path.join(dir, LINK_FILE)).write(newLink({ source, collectorId, anchorOnly, label, device, ack }));
}

/** A journal in `dir` holding `samples`, tagged for `collectorId`, or untagged. */
function writeJournal(dir, collectorId, samples) {
  const journalDir = path.join(dir, 'journal');
  new Journal(journalDir, { fsync: false }).open().appendMany(samples);
  if (collectorId) fs.writeFileSync(path.join(journalDir, OWNER_FILE), JSON.stringify({ v: 1, owner: ownerTag(collectorId) }));
}

async function until(predicate, what, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}

function boat(dataDir) {
  const now = new Date().toISOString();
  return new FakeApp({
    dataDir,
    self: { name: 'Test Boat', mmsi: '111222333', design: { length: { value: { overall: 13.4 } } } },
    vessels: {
      self: { mmsi: '111222333', navigation: { position: { value: { latitude: 30.2, longitude: -40.4 }, timestamp: now } } },
      target: {
        mmsi: '987654321', name: 'TEST TARGET',
        navigation: { position: { value: { latitude: 30.25, longitude: -40.5 }, timestamp: now }, speedOverGround: { value: 2.1 } },
      },
    },
  });
}

/** A fake Saillogger, stopped when the test ends. */
async function saillogger(t, routes = {}) {
  const mock = fakeServer({ ...ROUTES, ...routes });
  mock.url = await mock.listen();
  t.after(() => mock.close());
  return mock;
}

/**
 * The plugin, started on `dir` against `mock`, its local API on loopback:
 * { app, runtime, port }.
 */
async function startPlugin(t, {
  mock, dir, app = boat(dir), options = {}, pairing = {}, localApi = {}, mdns = {}, linkRetryMs, waitForApi = true, clock, makeKey,
}) {
  const runtime = new Runtime(app, options, testRuntime({
    env: { SAILLOGGER_API_URL: mock.url },
    pairing: { timing: { ...TIMING, ...pairing } },
    localApi,
    mdns,
    ...(linkRetryMs ? { linkRetryMs } : {}),
    ...(clock ? { clock } : {}),
    ...(makeKey ? { makeKey } : {}),
  }));
  assert.equal(runtime.start(), true);
  t.after(() => runtime.stop());
  if (waitForApi) await until(() => runtime.localApi.status.listening.length === 1, 'the local API');
  const port = waitForApi ? runtime.localApi.status.listening[0].port : null;
  return { app, runtime, port };
}

test('unpaired, the plugin collects nothing, sends nothing, and says how to pair it', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  const { app, runtime, port } = await startPlugin(t, { mock, dir });
  assert.match(status(app), /^Not paired with Saillogger\. Pair it from the Anchor Alarm App on the boat's network\./);
  assert.equal(app.errors.length, 0);
  const info = await localGet(port, INFO);
  assert.equal(info.status, 200);
  assert.equal(info.headers['cache-control'], 'no-store');
  assert.deepEqual(info.body, {
    v: 1, instanceId: runtime.instanceId, dev: 'plugin', paired: false, name: 'Test Boat', agentVersion: constants.VERSION, platform: runtime.platform,
  });
  assert.match(runtime.instanceId, /^[0-9a-f]{32}$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'instance.json'), 'utf8')), { v: 1, instanceId: runtime.instanceId });
  await sleep(200);
  assert.deepEqual(mock.requests, []);
  assert.deepEqual(app.subscriptions, [], 'no Signal K data is asked for');
  assert.deepEqual(app.eventNames(), [], 'no DSC calls are listened for');
  assert.deepEqual(fs.readdirSync(dir), ['instance.json']);
  assert.equal(runtime.parts, null);
});

test('pairing from the app: reading the request opens a window, and the claim pairs the plugin', async (t) => {
  let polls = 0;
  let answered = false;
  const mock = await saillogger(t, {
    'POST /pairing': () => {
      polls += 1;
      return polls < 3 ? pending : claimed();
    },
    'POST /pairing/ack': () => (answered ? keyAcknowledged : { status: 503 }),
  });
  const dir = tmpdir(t);
  const { app, runtime, port } = await startPlugin(t, { mock, dir });
  const read = await localGet(port, PAIRING, { headers: { 'Saillogger-App': 'ios/1.4.0' } });
  assert.equal(read.status, 200);
  assert.equal(read.headers['cache-control'], 'no-store');
  assert.ok(app.debugLines.includes('pairing: window open (request read by ios/1.4.0)'));
  const { request, expiresIn } = read.body;
  assert.deepEqual(Object.keys(read.body).sort(), ['expiresIn', 'request']);
  assert.deepEqual({ ...request, secretHash: null },
    { v: 1, instanceId: runtime.instanceId, secretHash: null, agentVersion: constants.VERSION, platform: runtime.platform });
  assert.equal(expiresIn, 3);
  assert.match(status(app), /^Pairing with Saillogger…/);

  await until(() => fs.existsSync(path.join(dir, LINK_FILE)), 'link.json');
  const saved = readLink(dir);
  assert.deepEqual({ ...saved, pairedAt: null, device: null, ack: null },
    { v: 1, source: 'app', collectorId: ID, anchorOnly: false, boat: { label: 'Test Boat' }, pairedAt: null, device: null, ack: null });
  assert.equal(fs.statSync(path.join(dir, LINK_FILE)).mode & 0o777, 0o600);
  // The device key and its certificate are saved with the pairing, and so is the ack owed.
  assert.deepEqual(Object.keys(saved.device).sort(), ['cert', 'key']);
  const deviceKey = loadDeviceKey(saved.device);
  assert.ok(deviceKey);
  assert.equal(runtime.deviceKey.id, deviceKey.id);
  assert.deepEqual(Object.keys(saved.ack).sort(), ['secret', 'until']);
  assert.ok(saved.ack.until > Date.now() && saved.ack.until <= Date.now() + TIMING.ackForMs);

  // The polls presented the secret the request's hash is of.
  const asked = sent(mock, '/pairing');
  assert.equal(asked.length, 3);
  const secret = asked[0].authorization.replace(/^Bearer /, '');
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(crypto.createHash('sha256').update(secret, 'utf8').digest('base64url'), request.secretHash);
  assert.ok(asked.every((r) => r.method === 'POST' && r.authorization === `Bearer ${secret}` && r.body === null), 'POSTs without a body');
  assert.equal(saved.ack.secret, secret);

  // Then the ack, with the device key, tried until it is answered: then its secret goes, and the key stays.
  await until(() => sent(mock, '/pairing/ack').length >= 2, 'the ack, tried again');
  answered = true;
  await until(() => !('ack' in readLink(dir)) && sent(mock, '/telemetry').length > 0, 'the ack answered, and the keepalive');
  for (const ack of sent(mock, '/pairing/ack')) {
    assert.equal(ack.authorization, `Bearer ${secret}`);
    assert.deepEqual(ack.body, { kind: 'plugin', deviceKey: deviceKey.deviceKey });
  }
  assert.deepEqual(readLink(dir).device, saved.device);
  assert.deepEqual(sent(mock, '/device-key'), [], 'the ack registered the key');
  assert.ok(app.debugLines.includes('pairing: acknowledged, and the device key registered'));
  const reporting = mock.requests.filter((r) => !r.path.startsWith('/pairing'));
  assert.deepEqual(reporting.slice(0, 3).map((r) => `${r.method} ${r.path}`), ['GET /configuration', 'POST /metadata', 'POST /telemetry']);
  assert.ok(reporting.every((r) => r.authorization === `Bearer ${ID}`));
  assert.ok(mock.requests.every((r) => r.installation === runtime.instanceId), 'every request names the installation');

  await until(() => runtime.parts.watchPort.port !== null, 'the watch port');
  const info = await localGet(port, INFO);
  assert.deepEqual(info.body, {
    v: 1, instanceId: runtime.instanceId, dev: 'plugin', paired: true, anchorOnly: false, boat: { label: 'Test Boat' },
    name: 'Test Boat', agentVersion: constants.VERSION, platform: runtime.platform,
    watch: { port: runtime.parts.watchPort.port, protocols: [1], fp: deviceKey.id },
  });
  await until(() => /^Paired with Saillogger: Test Boat · logging\./.test(status(app)), 'the paired status');
  await sleep(100);
  assert.equal(sent(mock, '/pairing').length, 3, 'nothing more is asked once claimed');

  // Nothing shown, logged or served holds the secret or the Collector ID.
  const told = [
    ...app.statuses, ...app.errors, ...app.debugLines, JSON.stringify(runtime.snapshot()), JSON.stringify(info.body), JSON.stringify(read.body),
  ].join('\n');
  assert.equal(told.includes(secret), false);
  assert.equal(told.includes(ID), false);
});

test('restarted while a window is open, the plugin forgets the request; a new read opens a new one', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  const first = await startPlugin(t, { mock, dir });
  const before = (await localGet(first.port, PAIRING)).body.request;
  await until(() => sent(mock, '/pairing').length > 0, 'a poll');
  await first.runtime.stop();
  const oldSecret = sent(mock, '/pairing')[0].authorization;
  await sleep(50);
  const count = mock.requests.length;

  const second = await startPlugin(t, { mock, dir });
  assert.equal(second.runtime.instanceId, first.runtime.instanceId);
  await sleep(200);
  assert.equal(mock.requests.length, count, 'nothing is asked after the restart');
  assert.match(status(second.app), /^Not paired with Saillogger\./);
  const after = (await localGet(second.port, PAIRING)).body.request;
  assert.notEqual(after.secretHash, before.secretHash);
  await until(() => mock.requests.length > count, 'a poll with the new secret');
  assert.ok(mock.requests.slice(count).every((r) => r.authorization !== oldSecret));
});

test('a claimed answer lost on the way is asked for again', async (t) => {
  let polls = 0;
  const mock = await saillogger(t, {
    'POST /pairing': () => {
      polls += 1;
      return polls === 1 ? { drop: true } : claimed();
    },
  });
  const dir = tmpdir(t);
  const { app, port } = await startPlugin(t, { mock, dir });
  await localGet(port, PAIRING);
  await until(() => fs.existsSync(path.join(dir, LINK_FILE)), 'link.json');
  assert.equal(sent(mock, '/pairing').length, 2);
  await until(() => /^Paired with Saillogger: Test Boat/.test(status(app)), 'the paired status');
});

test('a claim names the boat by her boatName, cleaned, or not at all; never by the Collector ID', async (t) => {
  for (const [boatName, label] of [[' Test\tBoat ', 'Test Boat'], [null, null], [ID, null]]) {
    const mock = await saillogger(t, { 'POST /pairing': claimed({ boatName }) });
    const dir = tmpdir(t);
    const { app, runtime, port } = await startPlugin(t, { mock, dir });
    await localGet(port, PAIRING);
    await until(() => fs.existsSync(path.join(dir, LINK_FILE)), 'link.json');
    const what = String(boatName);
    assert.deepEqual(readLink(dir).boat, { label }, what);
    assert.deepEqual((await localGet(port, INFO)).body.boat, { label }, what);
    const head = label ? `Paired with Saillogger: ${label} · ` : 'Paired with Saillogger · ';
    await until(() => status(app).startsWith(head), `the paired status, ${what}`);
    assert.equal([...app.statuses, ...app.debugLines].join('\n').includes(ID), false, what);
    await runtime.stop();
  }
});

test('pairing from the app clears whatever the Collector ID field holds, whitespace included', async (t) => {
  for (const uuid of ['  ', 'not a collector id']) {
    const mock = await saillogger(t, { 'POST /pairing': claimed() });
    const dir = tmpdir(t);
    const { app, runtime, port } = await startPlugin(t, { mock, dir, options: { uuid, source: 'gps.1' } });
    assert.deepEqual(app.savedOptions, [], uuid);
    await localGet(port, PAIRING);
    await until(() => fs.existsSync(path.join(dir, LINK_FILE)), 'link.json');
    assert.deepEqual(app.savedOptions, [{ source: 'gps.1' }], uuid);
    assert.ok(app.debugLines.includes('the Collector ID in the settings is cleared: the plugin is paired from the app'), uuid);
    await until(() => /^Paired with Saillogger: Test Boat · logging\./.test(status(app)), 'the paired status');
    assert.doesNotMatch(status(app), /Collector ID entered/, uuid);
    await runtime.stop();
  }

  // An empty field is left alone.
  const mock = await saillogger(t, { 'POST /pairing': claimed() });
  const dir = tmpdir(t);
  const { app, port } = await startPlugin(t, { mock, dir, options: { uuid: '', source: 'gps.1' } });
  await localGet(port, PAIRING);
  await until(() => fs.existsSync(path.join(dir, LINK_FILE)), 'link.json');
  assert.deepEqual(app.savedOptions, []);
});

test('a 410 {"error":"unlinked"} unpairs: the pairing, the boat\'s data and 5.x\'s files go, the installation stays', async (t) => {
  const dir = tmpdir(t);
  const mock = await saillogger(t, {
    'POST /telemetry': () => {
      // What 5.x left, there while the pairing runs.
      for (const name of ['saillogger_buffer.ndjson', 'saillogger_config.json', 'saillogger_v3.sqlite3']) fs.writeFileSync(path.join(dir, name), 'x');
      return UNLINKED;
    },
  });
  writeLink(dir);
  const { app, runtime, port } = await startPlugin(t, { mock, dir });
  const { instanceId } = runtime;
  await until(() => sent(mock, '/telemetry').length === 1, 'the keepalive');
  await until(() => !fs.existsSync(path.join(dir, LINK_FILE)), 'link.json to go');
  assert.deepEqual(fs.readdirSync(dir), ['instance.json'], 'the configuration, the journal, the DSC calls and 5.x\'s files are gone');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'instance.json'), 'utf8')).instanceId, instanceId);
  await until(() => /^Not paired with Saillogger\./.test(status(app)), 'the unpaired status');
  assert.ok(app.debugLines.some((line) => /ended the pairing \(HTTP 410\)/.test(line)));
  assert.equal(runtime.parts, null);
  assert.equal(app.activeSubscriptions.length, 0);
  const count = mock.requests.length;
  await sleep(200);
  assert.equal(mock.requests.length, count, 'nothing more is sent');
  assert.equal((await localGet(port, INFO)).body.paired, false);
  const read = await localGet(port, PAIRING);
  assert.equal(read.status, 200, 'the app can pair it again');
  assert.equal(read.body.request.instanceId, instanceId);
});

test('nothing else unpairs: another 410, a 401, 403, 404 or 500, or no answer', async (t) => {
  for (const answer of [
    { status: 410, body: { error: 'gone' } },
    { status: 410, body: { error: 'unlinked', detail: 'more' } },
    { status: 410 },
    { status: 401, body: { error: 'unlinked' } },
    { status: 403 },
    { status: 404 },
    { status: 500 },
    { drop: true },
  ]) {
    const mock = await saillogger(t, { 'GET /configuration': answer });
    const dir = tmpdir(t);
    writeLink(dir);
    const { runtime } = await startPlugin(t, { mock, dir });
    await until(() => sent(mock, '/configuration').length > 0, 'the configuration request');
    await sleep(50);
    const what = JSON.stringify(answer);
    assert.equal(readLink(dir).collectorId, ID, what);
    assert.ok(runtime.parts, what);
    await runtime.stop();
  }
});

test('a 410 {"error":"unlinked"} to the ack unpairs too', async (t) => {
  const mock = await saillogger(t, { 'POST /pairing': claimed(), 'POST /pairing/ack': UNLINKED });
  const dir = tmpdir(t);
  const { app, runtime, port } = await startPlugin(t, { mock, dir });
  await localGet(port, PAIRING);
  await until(() => sent(mock, '/pairing/ack').length === 1, 'the ack');
  await until(() => !fs.existsSync(path.join(dir, LINK_FILE)) && /^Not paired/.test(status(app)), 'the unpairing');
  assert.equal(runtime.link, null);
});

const INSTANCE_ID = 'ab'.repeat(16);
const BEFORE = Date.now() - 3600 * 1000;

/** `dir` paired from `source` with `collectorId`, with an installation and the data a session keeps. */
function pairedWithData(dir, { source = 'app', collectorId = ID } = {}) {
  fs.writeFileSync(path.join(dir, 'instance.json'), JSON.stringify({ v: 1, instanceId: INSTANCE_ID }));
  writeLink(dir, { source, collectorId, label: source === 'app' ? 'Test Boat' : null });
  writeJournal(dir, collectorId, [{ t: BEFORE, position: { lat: 30.1, lon: -40.1 } }]);
  new ConfigurationStore(path.join(dir, 'configuration.json'), { owner: ownerTag(collectorId) })
    .save(parseConfiguration({ configVersion: 9, serverTime: 1, monitoring: {} }));
  fs.mkdirSync(path.join(dir, 'events'));
  fs.writeFileSync(path.join(dir, 'events', 'left-over'), 'x');
}

test('"Unpair from Saillogger" in the settings: the pairing, the boat\'s data and 5.x\'s files go, the installation stays, the box is cleared', async (t) => {
  for (const source of ['app', 'legacy']) {
    const mock = await saillogger(t);
    const dir = tmpdir(t);
    pairedWithData(dir, { source });
    fs.writeFileSync(path.join(dir, 'saillogger_buffer.ndjson'), 'x');
    fs.writeFileSync(path.join(dir, `${LINK_FILE}.tmp`), JSON.stringify(readLink(dir))); // a write cut short
    const { app, runtime, port } = await startPlugin(t, { mock, dir, options: { unpair: true, source: 'gps.1' } });
    assert.deepEqual(app.savedOptions, [{ source: 'gps.1' }], source);
    assert.deepEqual(fs.readdirSync(dir), ['instance.json'],
      `${source}: link.json and its temporary file, the configuration, the journal, the DSC calls and 5.x's files are gone`);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'instance.json'), 'utf8')), { v: 1, instanceId: INSTANCE_ID });
    assert.equal(runtime.link, null);
    assert.equal(runtime.parts, null);
    assert.ok(app.debugLines.includes('unpaired from the settings: Collector ID …234X'), source);
    assert.ok(app.debugLines.includes('removed the data of the ended pairing'), source);
    assert.match(status(app), /^Not paired with Saillogger\. Pair it from the Anchor Alarm App on the boat's network\./);
    assert.deepEqual(app.errors, []);
    assert.equal((await localGet(port, INFO)).body.paired, false);
    const read = await localGet(port, PAIRING);
    assert.equal(read.status, 200, 'the app can pair it again');
    assert.equal(read.body.request.instanceId, INSTANCE_ID);
    await sleep(100);
    assert.ok(mock.requests.every((r) => r.path === '/pairing'), 'nothing is reported');
    assert.deepEqual(app.subscriptions, []);
    assert.equal([...app.statuses, ...app.debugLines].join('\n').includes(ID), false);
    await runtime.stop();
  }
});

test('unpaired from the settings, the plugin pairs again from the app, and no later save of the settings ticks the box again', async (t) => {
  const mock = await saillogger(t, { 'POST /pairing': claimed({ collectorId: OTHER_ID, boatName: 'Other Boat' }) });
  const dir = tmpdir(t);
  pairedWithData(dir);
  const { app, runtime, port } = await startPlugin(t, { mock, dir, options: { uuid: '  ', unpair: true, source: 'gps.1' } });
  assert.equal(runtime.link, null);
  assert.equal((await localGet(port, PAIRING)).status, 200);
  await until(() => fs.existsSync(path.join(dir, LINK_FILE)), 'link.json');
  assert.deepEqual([readLink(dir).source, readLink(dir).collectorId], ['app', OTHER_ID]);
  await until(() => /^Paired with Saillogger: Other Boat · logging\./.test(status(app)), 'the paired status');
  assert.deepEqual(app.savedOptions, [{ uuid: '  ', source: 'gps.1' }, { source: 'gps.1' }], 'the claim clears the Collector ID field, and only that');
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.ok(sent(mock, '/telemetry').every((r) => r.authorization === `Bearer ${OTHER_ID}` && r.body.samples.every((s) => s.t !== BEFORE)));
});

test('unpairing waits for Signal K to save the settings: until then nothing runs, nothing is removed, and no window opens', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  pairedWithData(dir, { collectorId: OTHER_ID });
  const app = boat(dir);
  app.heldSaves = [];
  const { runtime, port } = await startPlugin(t, { mock, dir, app, options: { uuid: ID, unpair: true, source: 'gps.1' } });
  assert.deepEqual(app.heldSaves.map((s) => s.options), [{ uuid: ID, source: 'gps.1' }]);
  assert.equal((await localGet(port, INFO)).status, 200, 'the local API answers');
  const read = await localGet(port, PAIRING);
  assert.deepEqual([read.status, read.body], [503, { error: 'unavailable' }]);
  assert.equal(runtime.window.isOpen, false);
  await sleep(200);
  assert.equal(runtime.parts, null, 'no session');
  assert.equal(readLink(dir).collectorId, OTHER_ID, 'the Collector ID waits');
  assert.ok(fs.existsSync(path.join(dir, 'journal')));
  assert.deepEqual(mock.requests, []);
  assert.deepEqual(app.subscriptions, []);
  assert.deepEqual(app.shown, [], 'no status until Signal K answers');

  // Saved: unpaired, then the Collector ID from the settings is the pairing, even in place of one from the app.
  app.heldSaves[0].answer();
  assert.deepEqual({ ...pairingIn(dir), pairedAt: null },
    { v: 1, source: 'legacy', collectorId: ID, anchorOnly: false, boat: { label: null }, pairedAt: null });
  assert.ok(app.debugLines.includes('unpaired from the settings: Collector ID …678Y'));
  assert.equal(runtime.parts.journal.count, 0, 'the old pairing\'s samples are gone');
  assert.deepEqual(app.heldSaves.map((s) => s.options), [{ uuid: ID, source: 'gps.1' }, { source: 'gps.1' }], 'clearing the Collector ID leaves the box unticked');
  app.heldSaves[1].answer();
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.ok(mock.requests.every((r) => r.authorization === `Bearer ${ID}`));
  assert.ok(sent(mock, '/telemetry').every((r) => r.body.samples.every((s) => s.t !== BEFORE)));
  await until(() => /^Paired with Saillogger · logging\./.test(status(app)), 'the paired status');
});

test('stopped before Signal K saves the settings, the plugin does nothing more', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  pairedWithData(dir);
  const app = boat(dir);
  app.heldSaves = [];
  const { runtime } = await startPlugin(t, { mock, dir, app, options: { uuid: OTHER_ID, unpair: true } });
  await runtime.stop();
  app.heldSaves[0].answer();
  await sleep(100);
  assert.equal(readLink(dir).collectorId, ID, 'still paired');
  assert.ok(fs.existsSync(path.join(dir, 'journal')));
  assert.equal(runtime.parts, null);
  assert.equal(app.heldSaves.length, 1, 'the Collector ID is not taken');
  assert.deepEqual(mock.requests, []);
  assert.deepEqual(app.shown, []);
});

test('settings that cannot be saved: nothing is unpaired, a paired plugin runs on with its data, and its status line says so', async (t) => {
  const refused = (code) => Object.assign(new Error('refused'), { code });
  const failures = [
    ['EROFS', (app) => { app.saveError = refused('EROFS'); }],
    ['EACCES', (app) => { app.savePluginOptions = () => { throw refused('EACCES'); }; }],
    ['savePluginOptions failed', (app) => { app.savePluginOptions = () => { throw undefined; }; }],
    ['not supported by this Signal K', (app) => { app.savePluginOptions = undefined; }],
  ];
  const note = (code) => `Could not unpair from Saillogger: the plugin's settings could not be saved (${code}). It tries again when the plugin restarts.`;
  for (const [code, fail] of failures) {
    const mock = await saillogger(t);
    const dir = tmpdir(t);
    pairedWithData(dir);
    const app = boat(dir);
    fail(app);
    const { runtime, port } = await startPlugin(t, { mock, dir, app, options: { unpair: true, source: 'gps.1' } });
    assert.deepEqual(app.savedOptions, [], code);
    assert.equal(readLink(dir).collectorId, ID, code);
    assert.ok(runtime.parts, code);
    assert.equal((await localGet(port, PAIRING)).status, 503, code);
    await until(() => sent(mock, '/telemetry').some((r) => r.body.samples.some((s) => s.t === BEFORE)), `the sample kept, ${code}`);
    await until(() => /^Paired with Saillogger: Test Boat · logging\. Last upload just now\./.test(status(app)) && status(app).endsWith(` ${note(code)}`),
      `the note, ${code}`);
    assert.deepEqual(app.errors, [], code);
    assert.ok(app.debugLines.includes(`could not unpair: the settings could not be saved (${code}); it is tried again when the plugin restarts`), code);
    await runtime.stop();
  }

  // Unpaired, an error.
  const mock = await saillogger(t);
  const app = boat(tmpdir(t));
  app.saveError = refused('EROFS');
  const { port } = await startPlugin(t, { mock, dir: app.dataDir, app, options: { unpair: true } });
  assert.ok(app.line.error.startsWith(note('EROFS')), app.line.error);
  const read = await localGet(port, PAIRING);
  assert.deepEqual([read.status, read.body], [503, { error: 'unavailable' }], 'nor can it be paired in this run');
});

test('settings that cannot be saved, with a Collector ID entered: the pairing there and its data stay, and the ID waits in the settings', async (t) => {
  const refused = () => Object.assign(new Error('refused'), { code: 'EROFS' });
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  pairedWithData(dir, { source: 'legacy', collectorId: OTHER_ID });
  const pairingA = readLink(dir);
  const app = boat(dir);
  app.saveError = refused();
  await startPlugin(t, { mock, dir, app, options: { uuid: ID, unpair: true, source: 'gps.1' } });
  assert.deepEqual(pairingIn(dir), pairingA);
  assert.deepEqual(app.savedOptions, [], 'nothing saved: the ID stays in the settings');
  await until(() => sent(mock, '/telemetry').some((r) => r.body.samples.some((s) => s.t === BEFORE)), 'the sample kept');
  assert.equal(readTag(path.join(dir, 'journal')), ownerTag(OTHER_ID));
  assert.ok(mock.requests.every((r) => r.authorization === `Bearer ${OTHER_ID}`));
  assert.equal(app.debugLines.some((line) => line.includes('…234X')), false, 'the ID is not used');

  // A link.json that can be read only later: the ID waits all the same.
  const second = await saillogger(t);
  const later = tmpdir(t);
  fs.writeFileSync(path.join(later, LINK_FILE), '{"v":1,');
  const laterApp = boat(later);
  laterApp.saveError = refused();
  await startPlugin(t, { mock: second, dir: later, app: laterApp, options: { uuid: ID, unpair: true }, linkRetryMs: 50 });
  assert.match(laterApp.line.error, /could not be read from .*\(EINVAL\), so nothing is sent\. Could not unpair from Saillogger: the plugin's settings could not be saved \(EROFS\)\./);
  writeLink(later, { source: 'legacy', collectorId: OTHER_ID, label: null });
  await until(() => sent(second, '/telemetry').length > 0, 'the pairing there, once it can be read');
  assert.equal(readLink(later).collectorId, OTHER_ID);
  assert.deepEqual(laterApp.savedOptions, []);
  assert.ok(second.requests.every((r) => r.authorization === `Bearer ${OTHER_ID}`));
});

test('data that cannot all be removed: link.json stays, a Collector ID entered waits, and the status line says so', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  pairedWithData(dir, { source: 'legacy', collectorId: OTHER_ID });
  const pairingA = readLink(dir);
  fs.mkdirSync(path.join(dir, 'saillogger_buffer.ndjson')); // cannot be removed as a file
  const { app, port } = await startPlugin(t, { mock, dir, options: { uuid: ID, unpair: true, source: 'gps.1' } });
  assert.deepEqual(app.savedOptions, [{ uuid: ID, source: 'gps.1' }], 'the box is cleared, the ID kept');
  assert.deepEqual(pairingIn(dir), pairingA, 'link.json stays');
  assert.ok(app.debugLines.includes('could not remove all the data of the ended pairing: 5.x files (EISDIR)'));
  assert.ok(app.debugLines.includes('could not unpair: the data could not all be removed (EISDIR)'));
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.ok(mock.requests.every((r) => r.authorization === `Bearer ${OTHER_ID}`), 'the ID is not taken');
  const note = 'Could not unpair from Saillogger: the data the plugin kept for the boat could not all be removed (EISDIR). Tick Unpair from Saillogger again to retry.';
  await until(() => /^Paired with Saillogger · logging\./.test(status(app)) && status(app).endsWith(` ${note}`), 'the note');
  assert.equal((await localGet(port, PAIRING)).status, 503);
});

test('a link.json that cannot be read is unpaired too; one that cannot even be removed stays, and so does the plugin', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, LINK_FILE), '{"v":1,');
  writeJournal(dir, ID, [{ t: BEFORE, position: { lat: 30.1, lon: -40.1 } }]);
  const { app, runtime, port } = await startPlugin(t, { mock, dir, options: { unpair: true } });
  assert.deepEqual(app.savedOptions, [{}]);
  assert.deepEqual(fs.readdirSync(dir), ['instance.json']);
  assert.ok(app.debugLines.includes('unpaired from the settings: the pairing could not be read'));
  assert.match(status(app), /^Not paired with Saillogger\./);
  assert.equal((await localGet(port, PAIRING)).status, 200);
  await runtime.stop();

  const stuck = tmpdir(t);
  fs.mkdirSync(path.join(stuck, LINK_FILE));
  writeJournal(stuck, ID, [{ t: BEFORE, position: { lat: 30.1, lon: -40.1 } }]);
  const again = await startPlugin(t, { mock, dir: stuck, options: { unpair: true }, linkRetryMs: 50 });
  assert.deepEqual(again.app.savedOptions, [{}]);
  assert.ok(fs.statSync(path.join(stuck, LINK_FILE)).isDirectory());
  assert.equal(fs.existsSync(path.join(stuck, 'journal')), false, 'the data goes first');
  assert.ok(again.app.debugLines.some((line) => /^could not unpair: .*link\.json could not be removed \(EISDIR\)$/.test(line)));
  assert.match(again.app.line.error,
    /^The pairing with Saillogger could not be read from .*link\.json \(EISDIR\), so nothing is sent\. Could not unpair from Saillogger: .*link\.json could not be removed \(EISDIR\)\. Tick Unpair from Saillogger again to retry\./);
  assert.equal((await localGet(again.port, PAIRING)).status, 503);
  await sleep(100);
  assert.deepEqual(mock.requests, []);
});

test('a pairing whose link.json cannot be removed stays, its data gone; a Collector ID entered waits, and the status line says so', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  pairedWithData(dir);
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', function unlinkSync(file, ...rest) {
    if (String(file).endsWith(`/${LINK_FILE}`)) throw Object.assign(new Error('EACCES: refused by the test'), { code: 'EACCES' });
    return unlink.call(fs, file, ...rest);
  });
  const { app, runtime, port } = await startPlugin(t, { mock, dir, options: { uuid: OTHER_ID, unpair: true } });
  assert.deepEqual(app.savedOptions, [{ uuid: OTHER_ID }], 'the box is cleared, the ID kept');
  assert.equal(readLink(dir).collectorId, ID);
  assert.equal(runtime.parts.journal.count, 0, 'the data went first');
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.ok(mock.requests.every((r) => r.authorization === `Bearer ${ID}`), 'the ID is not taken');
  await until(() => /^Paired with Saillogger: Test Boat · logging\..* Could not unpair from Saillogger: .*link\.json could not be removed \(EACCES\)\. Tick Unpair from Saillogger again to retry\.$/
    .test(status(app)), 'the note');
  assert.ok(app.debugLines.some((line) => /^could not unpair: .*link\.json could not be removed \(EACCES\)$/.test(line)));
  assert.equal((await localGet(port, PAIRING)).status, 503);
});

test('ticked on a plugin that is not paired, the box is cleared and what was left from before is removed', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, 'saillogger_buffer.ndjson'), 'x');
  writeJournal(dir, null, [{ t: BEFORE, position: { lat: 30.1, lon: -40.1 } }]);
  const { app, runtime, port } = await startPlugin(t, { mock, dir, options: { unpair: true, source: 'gps.1' } });
  assert.deepEqual(app.savedOptions, [{ source: 'gps.1' }]);
  assert.deepEqual(fs.readdirSync(dir), ['instance.json']);
  assert.ok(app.debugLines.includes('removed the data of earlier pairings'));
  assert.ok(app.debugLines.includes('"Unpair from Saillogger" is cleared from the settings: the plugin is not paired'));
  assert.equal(app.debugLines.some((line) => /unpaired/.test(line)), false);
  assert.match(status(app), /^Not paired with Saillogger\. Pair it from the Anchor Alarm App on the boat's network\./);
  assert.equal(runtime.unpairError, null);
  assert.equal((await localGet(port, PAIRING)).status, 200);
});

test('ticked with a Collector ID entered on a plugin that is not paired, the ID takes nothing 5.x left unsent', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, 'saillogger_buffer.ndjson'), `${JSON.stringify({ ts: BEFORE, latitude: 30.1, longitude: -40.1 })}\n`);
  const { app, runtime } = await startPlugin(t, { mock, dir, options: { uuid: ID, unpair: true, source: 'gps.1' } });
  assert.deepEqual(app.savedOptions, [{ uuid: ID, source: 'gps.1' }, { source: 'gps.1' }]);
  assert.equal(readLink(dir).collectorId, ID);
  assert.equal(fs.existsSync(path.join(dir, 'saillogger_buffer.ndjson')), false);
  assert.equal(runtime.parts.journal.count, 0, 'no position from 5.x');
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.ok(sent(mock, '/telemetry').every((r) => r.body.samples.every((s) => s.t !== BEFORE)));
  assert.ok(mock.requests.every((r) => r.authorization === `Bearer ${ID}`));
});

test('a link.json that cannot be read: an error, nothing sent, no window, until it can be read', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, LINK_FILE), '{"v":1,');
  const { app, runtime, port } = await startPlugin(t, { mock, dir, options: { uuid: ID }, linkRetryMs: 50 });
  assert.match(app.line.error, /^The pairing with Saillogger could not be read from .*link\.json \(EINVAL\), so nothing is sent\./);
  const read = await localGet(port, PAIRING);
  assert.deepEqual([read.status, read.body], [503, { error: 'unavailable' }]);
  assert.equal(runtime.window.isOpen, false);
  assert.equal((await localGet(port, INFO)).body.paired, false);
  await sleep(200);
  assert.deepEqual(mock.requests, []);
  assert.equal(fs.readFileSync(path.join(dir, LINK_FILE), 'utf8'), '{"v":1,', 'the file is left as it is');
  assert.deepEqual(app.savedOptions, [], 'the Collector ID option waits');

  writeLink(dir, { label: 'Test Boat' });
  await until(() => sent(mock, '/telemetry').length > 0, 'the paired run');
  assert.match(status(app), /^Paired with Saillogger: Test Boat/);
  assert.equal(readLink(dir).source, 'app');
});

test('an instance.json that cannot be read: a new installation id for the run, logged, and the file left as it is', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  fs.mkdirSync(path.join(dir, 'instance.json'));
  const { app, runtime } = await startPlugin(t, { mock, dir, waitForApi: false });
  assert.match(runtime.instanceId, /^[0-9a-f]{32}$/);
  assert.ok(app.debugLines.includes(
    'instance.json could not be read (EISDIR); a new installation id lasts until a restart, and the file is left as it is'));
  assert.ok(fs.statSync(path.join(dir, 'instance.json')).isDirectory());
  assert.deepEqual(fs.readdirSync(dir), ['instance.json']);
});

test('the local API\'s port held by another program is an error, until it is free', async (t) => {
  const mock = await saillogger(t);
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const { port } = blocker.address();
  const { app, runtime } = await startPlugin(t, {
    mock, dir: tmpdir(t), localApi: { port, timing: { recheckMs: 50 } }, waitForApi: false,
  });
  await until(() => app.line.error, 'the error');
  assert.match(app.line.error, new RegExp(`^Not paired with Saillogger\\..* Port ${port} is in use by another program, so the Anchor Alarm App cannot reach this device\\.`));
  await new Promise((resolve) => blocker.close(resolve));
  await until(() => runtime.localApi.status.listening.length === 1, 'the local API');
  await until(() => /^Not paired with Saillogger\./.test(status(app)), 'the error to clear');
  assert.equal((await localGet(port, INFO)).status, 200);
});

test('a paired plugin whose local API port is held notes it on its status line, and goes on reporting', async (t) => {
  const mock = await saillogger(t);
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => blocker.close(resolve)));
  const dir = tmpdir(t);
  writeLink(dir);
  const { app } = await startPlugin(t, { mock, dir, localApi: { port: blocker.address().port }, waitForApi: false });
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  await until(() => /^Paired with Saillogger: Test Boat · logging\..* Port \d+ is in use by another program\.$/.test(status(app)), 'the note');
  assert.deepEqual(app.errors, []);
});

test('a request from a browser, or without the Saillogger-App header, opens no window', async (t) => {
  const mock = await saillogger(t);
  const { app, runtime, port } = await startPlugin(t, { mock, dir: tmpdir(t) });
  for (const headers of [{ Origin: 'http://example.test' }, { Origin: 'null' }, { 'Sec-Fetch-Mode': 'no-cors' }, { Host: 'saillogger.example.com' }]) {
    const read = await localGet(port, PAIRING, { headers });
    assert.deepEqual([read.status, read.body], [403, { error: 'forbidden' }], JSON.stringify(headers));
    assert.equal(read.headers['access-control-allow-origin'], undefined);
  }
  for (const value of [undefined, '']) {
    const read = await localGet(port, PAIRING, { headers: { 'Saillogger-App': value } });
    assert.deepEqual([read.status, read.body], [403, { error: 'saillogger-app-required' }], String(value));
  }
  assert.equal(runtime.window.isOpen, false);
  assert.equal(runtime.window.stats.windows, 0);
  await sleep(100);
  assert.deepEqual(mock.requests, []);
  assert.match(status(app), /^Not paired with Saillogger\./);
});

test('after three windows in an hour, reading the request answers 429 with Retry-After', async (t) => {
  const mock = await saillogger(t);
  const { runtime, port } = await startPlugin(t, { mock, dir: tmpdir(t), pairing: { windowMs: 100 } });
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await localGet(port, PAIRING)).status, 200);
    await until(() => !runtime.window.isOpen, 'the window to end');
  }
  const refused = await localGet(port, PAIRING);
  assert.deepEqual([refused.status, refused.body], [429, { error: 'rate-limited' }]);
  const retryAfter = Number(refused.headers['retry-after']);
  assert.ok(retryAfter > 3500 && retryAfter <= 3600, String(retryAfter));
  assert.equal(runtime.window.isOpen, false);
  const polls = sent(mock, '/pairing').length;
  await sleep(100);
  assert.equal(sent(mock, '/pairing').length, polls);
});

test('a boat claimed anchor-only takes no samples; keepalives, metadata without her readings, AIS and DSC go on', async (t) => {
  const mock = await saillogger(t, {
    'POST /pairing': claimed({ anchorOnly: true }),
    'GET /configuration': configured({ sendAisTargets: true }),
    'POST /ais': { status: 200 },
  });
  const dir = tmpdir(t);
  const { app, runtime, port } = await startPlugin(t, { mock, dir });
  await localGet(port, PAIRING);
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.equal(readLink(dir).anchorOnly, true);
  const metadata = sent(mock, '/metadata')[0].body;
  assert.equal(metadata.name, 'Test Boat');
  assert.equal(metadata.agentVersion, constants.VERSION);
  assert.equal('availableKeys' in metadata, false);
  assert.equal('capabilities' in metadata, false);
  assert.deepEqual(sent(mock, '/telemetry')[0].body, { samples: [], watch: null });
  assert.equal(runtime.parts.sampler.running, false);
  app.push('navigation.position', { latitude: 30.3, longitude: -40.5 });
  await sleep(100);
  assert.equal(runtime.parts.journal.count, 0);

  runtime.parts.uplink._nextAis = 0;
  runtime.parts.uplink.wake();
  await until(() => sent(mock, '/ais').length > 0, 'the AIS targets');
  app.emit('nmea0183', nmea('CDDSC,12,2223334440,12,05,00,1301504030,1423,,,S,E'));
  await until(() => sent(mock, '/events').length > 0, 'the DSC call');

  assert.equal((await localGet(port, INFO)).body.anchorOnly, true);
  await until(() => /^Paired with Saillogger: Test Boat · anchor-only, not logging\./.test(status(app)), 'the anchor-only status');
  assert.doesNotMatch(status(app), /GPS|sample/);
});

test('the configuration makes a boat anchor-only and back; link.json follows', async (t) => {
  const mock = await saillogger(t, { 'GET /configuration': configured({ anchorOnly: true }) });
  const dir = tmpdir(t);
  writeLink(dir);
  const { app, runtime } = await startPlugin(t, { mock, dir });
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.equal(runtime.parts.sampler.running, false);
  assert.equal(readLink(dir).anchorOnly, true);
  await until(() => /· anchor-only, not logging\./.test(status(app)), 'the anchor-only status');

  /** Saillogger names a newer configuration, which the plugin then fetches. */
  const serve = async (configuration) => {
    mock.routes['GET /configuration'] = configured(configuration);
    const fetched = sent(mock, '/configuration').length;
    runtime.parts.policy.configVersionSeen(configuration.configVersion);
    runtime.parts.uplink.wake();
    await until(() => sent(mock, '/configuration').length > fetched && runtime.parts.settings.current.configVersion === configuration.configVersion,
      `configuration ${configuration.configVersion}`);
  };
  await serve({ configVersion: 2, anchorOnly: false });
  assert.equal(runtime.parts.sampler.running, true);
  assert.equal(readLink(dir).anchorOnly, false);
  await until(() => /· logging\./.test(status(app)), 'the logging status');
  await until(() => sent(mock, '/metadata').some((r) => Array.isArray(r.body.availableKeys)), 'the metadata with her readings');

  await serve({ configVersion: 3 });
  assert.equal(runtime.parts.sampler.running, true, 'a configuration that does not say changes nothing');
  await serve({ configVersion: 4, anchorOnly: true });
  assert.equal(runtime.parts.sampler.running, false);
  await serve({ configVersion: 5 });
  assert.equal(runtime.parts.sampler.running, false, 'an app pairing stays anchor-only');
  assert.equal(readLink(dir).anchorOnly, true);
});

test('back from anchor-only, the first sample holds only what arrived since; the position is followed throughout', async (t) => {
  const mock = await saillogger(t, { 'GET /configuration': configured({ anchorOnly: true }) });
  const dir = tmpdir(t);
  writeLink(dir, { anchorOnly: true });
  const { app, runtime } = await startPlugin(t, { mock, dir });
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.equal(runtime.parts.sampler.running, false);
  const serve = async (configVersion, anchorOnly) => {
    mock.routes['GET /configuration'] = configured({ configVersion, anchorOnly });
    runtime.parts.policy.configVersionSeen(configVersion);
    runtime.parts.uplink.wake();
    await until(() => runtime.parts.sampler.running === !anchorOnly, `configuration ${configVersion}`);
  };

  app.push('navigation.position', { latitude: 30.3, longitude: -40.3 });
  app.push('navigation.speedOverGround', 9.5);
  app.push('environment.wind.speedApparent', 21.0);
  assert.deepEqual(runtime.parts.model.position(), { lat: 30.3, lon: -40.3 }, 'followed while anchor-only, for the DSC calls');
  await serve(2, false);
  assert.deepEqual(runtime.parts.model.position(), { lat: 30.3, lon: -40.3 }, 'still followed');
  app.push('navigation.position', { latitude: 30.31, longitude: -40.31 });
  app.push('navigation.speedOverGround', 2.5);
  const sample = runtime.parts.sampler.tick();
  assert.deepEqual(sample.position, { lat: 30.31, lon: -40.31 });
  assert.equal(sample.sog, 2.5, 'not the speed from before');
  assert.equal(sample.wind, undefined, 'nor the gust');

  await serve(3, true);
  app.push('navigation.position', { latitude: 30.32, longitude: -40.32 });
  await serve(4, false);
  assert.equal(runtime.parts.sampler.tick(), null, 'no position has arrived since');
  assert.deepEqual(runtime.parts.model.position(), { lat: 30.32, lon: -40.32 });
});

test('a pairing from the options is full when the configuration does not say', async (t) => {
  const mock = await saillogger(t, { 'GET /configuration': configured() });
  const dir = tmpdir(t);
  writeLink(dir, { source: 'legacy', anchorOnly: true, label: null });
  const { app, runtime } = await startPlugin(t, { mock, dir });
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.equal(runtime.parts.sampler.running, true);
  assert.equal(readLink(dir).anchorOnly, false);
  await until(() => /^Paired with Saillogger · logging\./.test(status(app)), 'the status, with no label');
});

test('the Collector ID option: stored as a pairing, cleared from the options, and the data already there adopted', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  const before = Date.now() - 3600 * 1000;
  writeJournal(dir, null, [{ t: before, position: { lat: 30.1, lon: -40.1 } }]);
  new ConfigurationStore(path.join(dir, 'configuration.json')).save(parseConfiguration({ configVersion: 5, serverTime: 1, monitoring: {} }));
  const { app, runtime } = await startPlugin(t, { mock, dir, options: { uuid: ` ${ID} `, source: 'gps.1' }, waitForApi: false });
  assert.deepEqual({ ...pairingIn(dir), pairedAt: null },
    { v: 1, source: 'legacy', collectorId: ID, anchorOnly: false, boat: { label: null }, pairedAt: null });
  assert.ok(loadDeviceKey(readLink(dir).device), 'its device key is made with the pairing');
  assert.deepEqual(app.savedOptions, [{ source: 'gps.1' }]);
  assert.equal(runtime.parts.settings.current.configVersion, 5, 'the cached configuration is used');
  await until(() => sent(mock, '/telemetry').some((r) => r.body.samples.some((s) => s.t === before)), 'the sample kept from before');
  assert.equal(readTag(path.join(dir, 'journal')), ownerTag(ID));
  await until(() => JSON.parse(fs.readFileSync(path.join(dir, 'configuration.json'), 'utf8')).owner === ownerTag(ID), 'the configuration tagged');
  assert.ok(mock.requests.every((r) => r.authorization === `Bearer ${ID}` && r.installation === runtime.instanceId));
});

test('another Collector ID in the settings replaces a pairing made from them, and the old pairing\'s data goes', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir, { source: 'legacy', collectorId: OTHER_ID, label: null });
  const before = Date.now() - 3600 * 1000;
  writeJournal(dir, OTHER_ID, [{ t: before, position: { lat: 30.1, lon: -40.1 } }]);
  new ConfigurationStore(path.join(dir, 'configuration.json'), { owner: ownerTag(OTHER_ID) })
    .save(parseConfiguration({ configVersion: 9, serverTime: 1, monitoring: {} }));
  fs.mkdirSync(path.join(dir, 'events'));
  fs.writeFileSync(path.join(dir, 'events', 'left-over'), 'x');
  fs.writeFileSync(path.join(dir, 'saillogger_buffer.ndjson'), `${JSON.stringify({ ts: before - 1000, latitude: 30.1, longitude: -40.1 })}\n`);
  const { app, runtime } = await startPlugin(t, { mock, dir, options: { uuid: ID, source: 'gps.1' }, waitForApi: false });
  assert.deepEqual({ ...pairingIn(dir), pairedAt: null },
    { v: 1, source: 'legacy', collectorId: ID, anchorOnly: false, boat: { label: null }, pairedAt: null });
  assert.deepEqual(app.savedOptions, [{ source: 'gps.1' }]);
  assert.equal(runtime.parts.settings.current.configVersion, -1, 'not the old pairing\'s configuration');
  assert.equal(runtime.parts.journal.count, 0, 'neither its samples nor 5.x\'s');
  assert.equal(fs.existsSync(path.join(dir, 'events', 'left-over')), false);
  assert.equal(fs.existsSync(path.join(dir, 'saillogger_buffer.ndjson')), false);
  assert.ok(app.debugLines.includes('the Collector ID …234X from the settings replaces …678Y'));
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.ok(mock.requests.every((r) => r.authorization === `Bearer ${ID}`));
  assert.ok(sent(mock, '/telemetry').every((r) => r.body.samples.every((x) => x.t !== before && x.t !== before - 1000)));
  assert.equal(readTag(path.join(dir, 'journal')), ownerTag(ID));
});

test('another Collector ID in the settings that cannot be stored: the old pairing\'s data goes, nothing runs, and the ID waits', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir, { source: 'legacy', collectorId: OTHER_ID, label: null });
  const old = readLink(dir);
  const before = Date.now() - 3600 * 1000;
  writeJournal(dir, OTHER_ID, [{ t: before, position: { lat: 30.1, lon: -40.1 } }]);
  fs.writeFileSync(path.join(dir, 'saillogger_buffer.ndjson'), `${JSON.stringify({ ts: before, latitude: 30.1, longitude: -40.1 })}\n`);
  const blocked = path.join(dir, `${LINK_FILE}.tmp`);
  fs.mkdirSync(blocked); // link.json cannot be replaced
  const options = { uuid: ID, source: 'gps.1' };
  const { app, runtime, port } = await startPlugin(t, { mock, dir, options });
  assert.equal(runtime.link, null);
  assert.equal(runtime.parts, null, 'no session');
  assert.deepEqual(readLink(dir), old, 'link.json is left as it was');
  assert.equal(fs.existsSync(path.join(dir, 'journal')), false, 'the old pairing\'s data is gone');
  assert.equal(fs.existsSync(path.join(dir, 'saillogger_buffer.ndjson')), false);
  assert.deepEqual(app.savedOptions, [], 'the Collector ID stays in the settings');
  assert.match(app.line.error, /^The Collector ID entered could not be stored \(EISDIR\), so nothing is sent: it stays in the settings/);
  assert.ok(app.debugLines.includes('the Collector ID …234X from the settings replaces …678Y'));
  assert.equal((await localGet(port, INFO)).body.paired, false);
  await sleep(200);
  assert.deepEqual(mock.requests, [], 'nothing is sent under either ID');
  assert.deepEqual(app.subscriptions, []);
  await runtime.stop();

  // The next start stores it.
  fs.rmdirSync(blocked);
  const again = await startPlugin(t, { mock, dir, options });
  assert.equal(readLink(dir).collectorId, ID);
  assert.deepEqual(again.app.savedOptions, [{ source: 'gps.1' }]);
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.ok(mock.requests.every((r) => r.authorization === `Bearer ${ID}`));
});

test('another Collector ID in the settings whose old pairing\'s data cannot all be removed: nothing runs, and the ID waits', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir, { source: 'legacy', collectorId: OTHER_ID, label: null });
  const old = readLink(dir);
  writeJournal(dir, OTHER_ID, [{ t: Date.now() - 3600 * 1000, position: { lat: 30.1, lon: -40.1 } }]);
  const stuck = path.join(dir, 'saillogger_buffer.ndjson');
  fs.mkdirSync(stuck); // cannot be removed as a file
  const options = { uuid: ID, source: 'gps.1' };
  const { app, runtime, port } = await startPlugin(t, { mock, dir, options });
  assert.equal(runtime.link, null);
  assert.equal(runtime.parts, null, 'no session');
  assert.deepEqual(readLink(dir), old, 'the new pairing is not written');
  assert.equal(fs.existsSync(path.join(dir, 'journal')), false, 'what could be removed is gone');
  assert.deepEqual(app.savedOptions, [], 'the Collector ID stays in the settings');
  assert.match(app.line.error, /^The Collector ID entered could not be stored \(EISDIR\), so nothing is sent: it stays in the settings/);
  assert.ok(app.debugLines.includes('could not remove all the data of the pairing being replaced: 5.x files (EISDIR)'));
  assert.equal((await localGet(port, INFO)).body.paired, false);
  await sleep(200);
  assert.deepEqual(mock.requests, [], 'nothing is sent under either ID');
  await runtime.stop();

  // The next start, the disk fixed, stores it.
  fs.rmdirSync(stuck);
  const again = await startPlugin(t, { mock, dir, options });
  assert.equal(readLink(dir).collectorId, ID);
  assert.deepEqual(again.app.savedOptions, [{ source: 'gps.1' }]);
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.ok(mock.requests.every((r) => r.authorization === `Bearer ${ID}`));
});

test('the same Collector ID in the settings is just cleared; the pairing and its data stay', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir, { source: 'legacy', collectorId: ID, label: null });
  const pairedAt = readLink(dir).pairedAt;
  const before = Date.now() - 3600 * 1000;
  writeJournal(dir, ID, [{ t: before, position: { lat: 30.1, lon: -40.1 } }]);
  const { app } = await startPlugin(t, { mock, dir, options: { uuid: ` ${ID} ` } });
  assert.deepEqual(app.savedOptions, [{}]);
  assert.equal(readLink(dir).pairedAt, pairedAt);
  await until(() => sent(mock, '/telemetry').some((r) => r.body.samples.some((x) => x.t === before)), 'the sample kept');
});

test('on a plugin paired from the app, a Collector ID in the settings is not used, and is cleared', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir, { source: 'app', collectorId: OTHER_ID });
  const { app } = await startPlugin(t, { mock, dir, options: { uuid: ID, source: 'gps.1' } });
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.equal(readLink(dir).collectorId, OTHER_ID);
  assert.equal(readLink(dir).source, 'app');
  assert.deepEqual(app.savedOptions, [{ source: 'gps.1' }]);
  assert.ok(mock.requests.every((r) => r.authorization === `Bearer ${OTHER_ID}`));
});

test('something else in the Collector ID field of a plugin paired from the settings is noted, and the pairing runs on', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir, { source: 'legacy', collectorId: OTHER_ID, label: null });
  const { app } = await startPlugin(t, { mock, dir, options: { uuid: 'not a collector id' } });
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.equal(readLink(dir).collectorId, OTHER_ID);
  assert.deepEqual(app.savedOptions, [], 'left for the owner to correct');
  assert.ok(mock.requests.every((r) => r.authorization === `Bearer ${OTHER_ID}`));
  await until(() => /^Paired with Saillogger · logging\..* The Collector ID entered does not look like one/.test(status(app)), 'the note');
  assert.equal(app.errors.length, 0);
});

test('data left under another Collector ID is removed, not sent', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  const before = Date.now() - 3600 * 1000;
  writeJournal(dir, OTHER_ID, [{ t: before, position: { lat: 30.1, lon: -40.1 } }]);
  new ConfigurationStore(path.join(dir, 'configuration.json'), { owner: ownerTag(OTHER_ID) })
    .save(parseConfiguration({ configVersion: 9, serverTime: 1, monitoring: {} }));
  const { runtime } = await startPlugin(t, { mock, dir, options: { uuid: ID }, waitForApi: false });
  assert.equal(runtime.parts.settings.current.configVersion, -1, 'not the other pairing\'s configuration');
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.equal(runtime.parts.journal.count, 0);
  assert.ok(sent(mock, '/telemetry').every((r) => r.body.samples.every((s) => s.t !== before)));
  assert.equal(readTag(path.join(dir, 'journal')), ownerTag(ID));
});

test('a pairing made in the app takes nothing left from before: untagged data and 5.x\'s files are removed', async (t) => {
  const mock = await saillogger(t, { 'POST /pairing': claimed() });
  const dir = tmpdir(t);
  const before = Date.now() - 3600 * 1000;
  writeJournal(dir, null, [{ t: before, position: { lat: 30.1, lon: -40.1 } }]);
  fs.writeFileSync(path.join(dir, 'saillogger_buffer.ndjson'), `${JSON.stringify({ ts: before, latitude: 30.1, longitude: -40.1 })}\n`);
  fs.writeFileSync(path.join(dir, 'saillogger_v3.sqlite3'), 'old');
  const { runtime, port } = await startPlugin(t, { mock, dir });
  await localGet(port, PAIRING);
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.equal(runtime.parts.journal.count, 0);
  assert.ok(sent(mock, '/telemetry').every((r) => r.body.samples.every((s) => s.t !== before)));
  assert.equal(fs.existsSync(path.join(dir, 'saillogger_buffer.ndjson')), false);
  assert.equal(fs.existsSync(path.join(dir, 'saillogger_v3.sqlite3')), false);
});

test('a claim that cannot be written to disk does not pair: no session, no ack, and an error until a window opens', async (t) => {
  let answer = claimed();
  const mock = await saillogger(t, { 'POST /pairing': () => answer });
  const dir = tmpdir(t);
  const { app, runtime, port } = await startPlugin(t, { mock, dir, options: { uuid: '  ' } });
  fs.mkdirSync(path.join(dir, `${LINK_FILE}.tmp`)); // link.json cannot be written
  await localGet(port, PAIRING);
  await until(() => runtime.window.isOpen === false && app.line.error, 'the claim');
  assert.match(app.line.error, /^The pairing from the Anchor Alarm App could not be written to disk \(EISDIR\), so the plugin is not paired\./);
  assert.ok(app.debugLines.includes('the pairing from the app could not be written to disk (EISDIR): not paired'));
  assert.equal(runtime.link, null);
  assert.equal(runtime.parts, null, 'no session');
  assert.equal(fs.existsSync(path.join(dir, LINK_FILE)), false);
  const info = (await localGet(port, INFO)).body;
  assert.deepEqual([info.paired, info.saveError, info.watchError], [false, 'save_failed', undefined]);
  assert.deepEqual(app.savedOptions, [], 'the settings are left alone');
  await sleep(200);
  assert.ok(mock.requests.every((r) => r.path === '/pairing'), 'nothing but the polls: no ack');
  assert.deepEqual(app.subscriptions, []);
  assert.match(app.line.error, /could not be written to disk \(EISDIR\)/, 'the error stays');

  // A new window clears it.
  answer = pending;
  assert.equal((await localGet(port, PAIRING)).status, 200);
  await until(() => /^Pairing with Saillogger…/.test(status(app)), 'the pairing status');
  assert.equal(runtime.unsavedClaim, null);
  assert.equal((await localGet(port, INFO)).body.saveError, undefined);
});

test('stopping closes the local API and ends the window', async (t) => {
  const mock = await saillogger(t);
  const { runtime, port } = await startPlugin(t, { mock, dir: tmpdir(t) });
  await localGet(port, PAIRING);
  await until(() => sent(mock, '/pairing').length > 0, 'a poll');
  await runtime.stop();
  assert.equal(runtime.window.isOpen, false);
  assert.equal((await localGet(port, INFO)).status, 0);
  await sleep(30);
  const count = mock.requests.length;
  await sleep(150);
  assert.equal(mock.requests.length, count);
  assert.deepEqual(runtime.snapshot(), { running: false });
});

/** The TXT records the plugin announced over mDNS, as text. */
const announcedTxt = (socket) => socket.sent.filter((s) => s.message.response)
  .flatMap((s) => s.message.answers.filter((r) => r.type === TYPE.TXT && r.ttl > 0)).map((r) => r.data.join(' '));

test('the plugin announces itself on the boat\'s network, paired=0 until it is paired from the app, and says goodbye on stop', async (t) => {
  const mock = await saillogger(t, { 'POST /pairing': claimed() });
  const socket = new FakeSocket();
  const { app, runtime, port } = await startPlugin(t, { mock, dir: tmpdir(t), mdns: { createSocket: () => socket } });
  const bound = process.platform === 'win32' || process.platform === 'darwin' ? '0.0.0.0' : '224.0.0.251';
  assert.deepEqual(socket.boundTo, { port: 5353, address: bound });
  await until(() => announcedTxt(socket).length > 0, 'the announcement');
  const [first] = socket.sent.filter((s) => s.message.response);
  assert.deepEqual(first.message.answers.map((r) => r.type), [TYPE.PTR, TYPE.SRV, TYPE.TXT, TYPE.A]);
  assert.deepEqual(first.message.answers[0].data, ['Saillogger on Test Boat', '_saillogger', '_tcp', 'local']);
  assert.deepEqual(first.message.answers[1].data.target, [`saillogger-${runtime.instanceId.slice(0, 8)}`, 'local']);
  assert.deepEqual(announcedTxt(socket)[0], `txtvers=1 id=${runtime.instanceId} paired=0 dev=plugin`);
  assert.deepEqual(runtime.snapshot().mdns.instance, 'Saillogger on Test Boat._saillogger._tcp.local');
  assert.equal(runtime.snapshot().mdns.running, true);

  await localGet(port, PAIRING);
  await until(() => runtime.parts && runtime.parts.watchPort.port !== null, 'the watch port');
  const watch = `watch=${runtime.parts.watchPort.port} v=1 fp=${runtime.deviceKey.id}`;
  await until(() => announcedTxt(socket).includes(`txtvers=1 id=${runtime.instanceId} paired=1 dev=plugin ${watch}`), 'the TXT record of a paired plugin, with its watch port');
  await until(() => /^Paired with Saillogger: Test Boat/.test(status(app)), 'the paired status');
  assert.ok(!status(app).includes('announce'));

  socket.take();
  await runtime.stop();
  const goodbye = socket.take();
  assert.equal(goodbye.length, 1);
  assert.ok(goodbye[0].message.answers.every((r) => r.ttl === 0));
  assert.equal(socket.closed, true);
});

test('an unpaired plugin that cannot announce itself says so on its status line; a paired one goes on without a note', async (t) => {
  const mock = await saillogger(t);
  const note = 'The plugin cannot announce itself on the network, so the Anchor Alarm App cannot find it.';
  const unpaired = await startPlugin(t, { mock, dir: tmpdir(t), mdns: { createSocket: () => new FakeSocket({ bindError: 'EADDRINUSE' }) } });
  await until(() => status(unpaired.app).includes(note), 'the note');
  assert.match(status(unpaired.app), /^Not paired with Saillogger\. Pair it from the Anchor Alarm App on the boat's network\. The plugin cannot/);
  assert.deepEqual(unpaired.app.errors, []);
  assert.equal(unpaired.runtime.snapshot().mdns.error, 'EADDRINUSE');
  assert.equal((await localGet(unpaired.port, INFO)).status, 200, 'the local API answers all the same');
  assert.ok(unpaired.app.debugLines.includes('mDNS: cannot use UDP port 5353 (EADDRINUSE); trying again later'));

  const dir = tmpdir(t);
  writeLink(dir);
  const paired = await startPlugin(t, { mock, dir, mdns: { createSocket: () => new FakeSocket({ bindError: 'EADDRINUSE' }) } });
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  await until(() => /^Paired with Saillogger: Test Boat · logging\./.test(status(paired.app)), 'the paired status');
  assert.ok(!status(paired.app).includes('announce'));
  assert.equal(paired.runtime.snapshot().mdns.error, 'EADDRINUSE');
});

/** The watch port of `runtime`'s session, once it listens: its port. */
async function watchPortOf(runtime) {
  await until(() => runtime.parts && runtime.parts.watchPort && runtime.parts.watchPort.port !== null, 'the watch port');
  return runtime.parts.watchPort.port;
}

test('a plugin paired before the device key makes one at start, registers it by Collector ID, and keeps it across restarts', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir);
  const before = readLink(dir);
  const first = await startPlugin(t, { mock, dir });
  const saved = readLink(dir);
  assert.deepEqual(pairingIn(dir), before, 'the pairing is kept as it was');
  assert.deepEqual(Object.keys(saved.device).sort(), ['cert', 'key']);
  assert.equal(fs.statSync(path.join(dir, LINK_FILE)).mode & 0o777, 0o600);
  const deviceKey = loadDeviceKey(saved.device);
  assert.ok(deviceKey);
  await until(() => first.app.debugLines.includes('device key: registered with Saillogger'), 'the registration');
  const [registration] = sent(mock, '/device-key');
  assert.equal(registration.authorization, `Bearer ${ID}`);
  assert.equal(registration.installation, first.runtime.instanceId);
  assert.deepEqual(registration.body, { kind: 'plugin', deviceKey: deviceKey.deviceKey });
  assert.ok(first.app.debugLines.includes(`device key: made, ${deviceKey.id}`));
  const port = await watchPortOf(first.runtime);
  const info = (await localGet(first.port, INFO)).body;
  assert.deepEqual([info.paired, info.watch, info.watchError], [true, { port, protocols: [1], fp: deviceKey.id }, undefined]);
  await until(() => /^Paired with Saillogger: Test Boat · logging\./.test(status(first.app)), 'the paired status');
  assert.deepEqual(first.app.errors, []);
  await first.runtime.stop();

  const second = await startPlugin(t, { mock, dir });
  await until(() => sent(mock, '/telemetry').length > 1, 'the keepalive');
  assert.deepEqual(readLink(dir).device, saved.device, 'the same key');
  assert.equal(second.runtime.deviceKey.id, deviceKey.id);
  assert.equal(sent(mock, '/device-key').length, 1, 'registered once');
});

test('a configuration naming no device key of the plugin\'s has it registered; once Saillogger refuses it, never again', async (t) => {
  let deviceKeys = { plugin: 'ilw8v6wwvf67VvRcLS_eZkdmxHLv6_xiqExBJ9mlETs' };
  let registration = keyRegistered;
  const mock = await saillogger(t, {
    'GET /configuration': () => configured({ deviceKeys }),
    'POST /device-key': (body) => registration(body),
  });
  const dir = tmpdir(t);
  writeLink(dir, { device: makeDeviceKey() });
  const run = async () => {
    const plugin = await startPlugin(t, { mock, dir });
    await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
    await sleep(100);
    await plugin.runtime.stop();
    mock.requests.length = 0;
    return plugin;
  };

  await run();
  assert.deepEqual(sent(mock, '/device-key'), [], 'it names one: nothing to do');

  deviceKeys = {};
  let plugin = await startPlugin(t, { mock, dir });
  await until(() => plugin.app.debugLines.includes('device key: registered with Saillogger'), 'the registration');
  assert.deepEqual(sent(mock, '/device-key')[0].body, { kind: 'plugin', deviceKey: plugin.runtime.deviceKey.deviceKey });
  assert.equal(readLink(dir).device.refused, undefined);
  await plugin.runtime.stop();
  mock.requests.length = 0;

  registration = () => ({ status: 409, body: { error: 'key_registered' } });
  plugin = await startPlugin(t, { mock, dir });
  await until(() => readLink(dir).device.refused === true, 'the key refused, saved');
  assert.equal(sent(mock, '/device-key').length, 1);
  assert.ok(plugin.app.debugLines.includes('device key: Saillogger refused it (HTTP 409), so it is not offered again; pair the plugin again from the Anchor Alarm App'));
  assert.deepEqual(plugin.runtime.snapshot().pairing.deviceKey, { id: plugin.runtime.deviceKey.id, refused: true, acknowledging: false, registering: false });
  await plugin.runtime.stop();
  mock.requests.length = 0;

  await run();
  assert.deepEqual(sent(mock, '/device-key'), [], 'refused: never offered by Collector ID again');
});

test('the ack owed is kept with the pairing, and resumed after a restart with its secret and the same key; once answered, its secret goes', async (t) => {
  let answered = false;
  const mock = await saillogger(t, {
    'POST /pairing': claimed(),
    'POST /pairing/ack': () => (answered ? keyAcknowledged : { status: 503 }),
  });
  const dir = tmpdir(t);
  const first = await startPlugin(t, { mock, dir });
  await localGet(first.port, PAIRING);
  await until(() => sent(mock, '/pairing/ack').length > 0, 'the ack');
  const owed = readLink(dir);
  assert.ok(owed.ack && owed.device);
  await first.runtime.stop();
  const count = sent(mock, '/pairing/ack').length;

  answered = true;
  const second = await startPlugin(t, { mock, dir });
  await until(() => !('ack' in readLink(dir)), 'the ack answered');
  const resumed = sent(mock, '/pairing/ack').slice(count);
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].authorization, `Bearer ${owed.ack.secret}`);
  assert.deepEqual(resumed[0].body, { kind: 'plugin', deviceKey: loadDeviceKey(owed.device).deviceKey });
  assert.deepEqual(readLink(dir).device, owed.device);
  assert.ok(second.app.debugLines.includes('pairing: acknowledged, and the device key registered'));
  assert.deepEqual(sent(mock, '/device-key'), []);
});

test('an ack owed past its hour is dropped at start, and an ack answered without registering the key leaves it to the Collector ID', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir, { device: makeDeviceKey(), ack: { secret: 'the secret of a pairing an hour ago', until: Date.now() - 1000 } });
  const late = await startPlugin(t, { mock, dir });
  assert.equal('ack' in readLink(dir), false, 'its secret is deleted');
  await until(() => late.app.debugLines.includes('device key: registered with Saillogger'), 'the registration by Collector ID');
  assert.deepEqual(sent(mock, '/pairing/ack'), []);
  assert.equal(sent(mock, '/device-key')[0].authorization, `Bearer ${ID}`);

  const other = await saillogger(t, { 'POST /pairing': claimed() });
  const later = tmpdir(t);
  const { app, port } = await startPlugin(t, { mock: other, dir: later });
  await localGet(port, PAIRING);
  await until(() => app.debugLines.includes('device key: registered with Saillogger'), 'the registration by Collector ID');
  assert.equal(sent(other, '/pairing/ack').length, 1);
  assert.ok(app.debugLines.includes('pairing: acknowledged'));
  assert.deepEqual(sent(other, '/device-key').map((r) => r.authorization), [`Bearer ${ID}`]);
  assert.equal('ack' in readLink(later), false);
});

test('pairing again: a paired plugin opens a window, and a claim for its own Collector ID keeps the pairing and its key, which the ack carries', async (t) => {
  const mock = await saillogger(t, { 'POST /pairing': claimed(), 'POST /pairing/ack': keyAcknowledged });
  const dir = tmpdir(t);
  writeLink(dir, { device: makeDeviceKey() });
  const before = readLink(dir);
  const { app, runtime, port } = await startPlugin(t, { mock, dir });
  await watchPortOf(runtime);
  const session = runtime.session;
  const read = await localGet(port, PAIRING);
  assert.equal(read.status, 200);
  assert.equal(read.body.request.instanceId, runtime.instanceId);
  await until(() => sent(mock, '/pairing/ack').length === 1 && !('ack' in readLink(dir)), 'the ack, answered');
  assert.deepEqual(sent(mock, '/pairing/ack')[0].body, { kind: 'plugin', deviceKey: loadDeviceKey(before.device).deviceKey });
  assert.deepEqual(readLink(dir), before, 'the pairing and its key, as they were');
  assert.equal(runtime.session, session, 'the session runs on');
  assert.ok(app.debugLines.includes('paired again with Saillogger: Collector ID …234X, with the same device key'));
  assert.deepEqual(sent(mock, '/device-key'), []);
  assert.equal((await localGet(port, INFO)).body.watch.fp, loadDeviceKey(before.device).id);
});

test('pairing again: a key Saillogger refused is no longer held refused, and the boat takes the claim\'s name; the rest of the pairing stays', async (t) => {
  const mock = await saillogger(t, { 'POST /pairing': claimed({ boatName: 'New Name' }), 'POST /pairing/ack': keyAcknowledged });
  const dir = tmpdir(t);
  writeLink(dir, { label: 'Old Name', device: { ...makeDeviceKey(), refused: true } });
  const { device, ...before } = readLink(dir);
  const { runtime, port } = await startPlugin(t, { mock, dir });
  assert.equal(runtime.snapshot().pairing.deviceKey.refused, true);
  await localGet(port, PAIRING);
  await until(() => sent(mock, '/pairing/ack').length === 1 && !('ack' in readLink(dir)), 'the ack, answered');
  assert.deepEqual(readLink(dir), { ...before, boat: { label: 'New Name' }, device: { key: device.key, cert: device.cert } });
  assert.equal(runtime.snapshot().pairing.deviceKey.refused, false);
  assert.equal(runtime.snapshot().pairing.boat.label, 'New Name');
});

test('pairing again applies the boat\'s mode at once: her configuration is fetched again, and says it', async (t) => {
  const mock = await saillogger(t, {
    'GET /configuration': configured({ anchorOnly: true }),
    'POST /pairing': claimed({ anchorOnly: false }),
    'POST /pairing/ack': keyAcknowledged,
  });
  const dir = tmpdir(t);
  writeLink(dir, { anchorOnly: true, device: makeDeviceKey() });
  const { time, clock } = controlledClock();
  const { runtime, port } = await startPlugin(t, { mock, dir, clock });
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.equal(runtime.parts.sampler.running, false);
  mock.routes['GET /configuration'] = configured({ configVersion: 2, anchorOnly: false });
  time.advance(61 * 1000); // a minute after the last configuration
  await localGet(port, PAIRING);
  await until(() => runtime.parts.sampler.running, 'logging again');
  assert.equal(sent(mock, '/configuration').length, 2);
  assert.equal(runtime.snapshot().pairing.anchorOnly, false);
  assert.equal(readLink(dir).anchorOnly, false);
});

test('pairing again: a claim for another boat is not kept, nor acknowledged', async (t) => {
  const mock = await saillogger(t, { 'POST /pairing': claimed({ collectorId: OTHER_ID }) });
  const dir = tmpdir(t);
  writeLink(dir, { device: makeDeviceKey() });
  const before = readLink(dir);
  const { app, runtime, port } = await startPlugin(t, { mock, dir });
  await localGet(port, PAIRING);
  await until(() => runtime.window.isOpen === false, 'the claim');
  await sleep(100);
  assert.ok(app.debugLines.includes('a pairing for Collector ID …678Y is not kept: the plugin is paired with …234X, and is unpaired first to pair with another boat'));
  assert.deepEqual(readLink(dir), before);
  assert.deepEqual(sent(mock, '/pairing/ack'), []);
  assert.ok(mock.requests.filter((r) => r.path !== '/pairing').every((r) => r.authorization === `Bearer ${ID}`));
});

test('her phones from the configuration open sessions, also after a restart with Saillogger out of reach; stopping tells them why', async (t) => {
  const owner = phone({ role: 'owner', member: '7' });
  let configuration = configured({ anchorAlarm: { phones: [owner.entry] } });
  const mock = await saillogger(t, { 'GET /configuration': () => configuration });
  const dir = tmpdir(t);
  writeLink(dir, { device: makeDeviceKey() });
  const first = await startPlugin(t, { mock, dir });
  const port = await watchPortOf(first.runtime);
  await until(() => first.runtime.parts.settings.current.anchorAlarm.phones.length === 1, 'her phones');
  const c = await connect(port);
  assert.equal(c.socket.getProtocol(), 'TLSv1.3');
  assert.equal(keyIdOf(c.socket.getPeerX509Certificate().publicKey), first.runtime.deviceKey.id, 'the device key\'s certificate');
  const { hello, answer } = await handshake(c, owner, { deviceKeyId: first.runtime.deviceKey.id });
  assert.equal(hello.kind, 'plugin');
  assert.deepEqual(answer, { type: 'welcome', member: '7', role: 'owner', commands: ['drop', 'adjust', 'weigh', 'silence', 'settings', 'test', 'check'] });
  assert.equal((await c.next()).type, 'state', 'then the state');
  await first.runtime.stop();
  await c.waitClosed();
  assert.deepEqual(c.lines.at(-1), { type: 'stopping', reason: 'restart' });

  configuration = { status: 503 };
  const second = await startPlugin(t, { mock, dir });
  const again = await connect(await watchPortOf(second.runtime));
  assert.equal((await handshake(again, owner, { deviceKeyId: second.runtime.deviceKey.id })).answer.type, 'welcome', 'the list kept');
});

test('a phone her list does not have is refused, and has her configuration fetched again, at most once a minute; a newer list without a phone closes its session', async (t) => {
  const owner = phone({ role: 'owner', member: '7' });
  const crew = phone({ member: '4821' });
  let phones = [owner.entry];
  const mock = await saillogger(t, { 'GET /configuration': () => configured({ anchorAlarm: { phones } }) });
  const dir = tmpdir(t);
  writeLink(dir, { device: makeDeviceKey() });
  const { time, clock } = controlledClock();
  const { runtime } = await startPlugin(t, { mock, dir, clock });
  const port = await watchPortOf(runtime);
  await until(() => sent(mock, '/configuration').length === 1 && sent(mock, '/telemetry').length > 0, 'the first configuration');
  const deviceKeyId = runtime.deviceKey.id;
  const tryAs = async (who) => (await handshake(await connect(port), who, { deviceKeyId })).answer;

  // Signed in a moment ago: Saillogger lists the phone, the plugin does not know it yet.
  phones = [owner.entry, crew.entry];
  assert.deepEqual(await tryAs(crew), { type: 'refused', reason: 'unauthorized' });
  await sleep(100);
  assert.equal(sent(mock, '/configuration').length, 1, 'not within a minute of the last');
  time.advance(61 * 1000);
  assert.deepEqual(await tryAs(crew), { type: 'refused', reason: 'unauthorized' });
  await until(() => runtime.parts.settings.current.anchorAlarm.phones.length === 2, 'her configuration, fetched again');
  assert.equal(sent(mock, '/configuration').length, 2);
  assert.deepEqual(await tryAs(crew), { type: 'welcome', member: '4821', role: 'crew', commands: ['drop', 'adjust', 'weigh', 'silence', 'settings', 'test', 'check'] });

  // The owner's phone is removed: its session closes with the next configuration.
  const c = await connect(port);
  assert.equal((await handshake(c, owner, { deviceKeyId })).answer.type, 'welcome');
  phones = [crew.entry];
  time.advance(61 * 1000);
  assert.deepEqual(await tryAs(phone()), { type: 'refused', reason: 'unauthorized' });
  await c.waitClosed();
  assert.deepEqual(c.lines.at(-1), { type: 'refused', reason: 'unauthorized' });
});

test('a configuration without a list of her phones keeps those in hand, and their sessions; an empty list removes them', async (t) => {
  const owner = phone({ role: 'owner', member: '7' });
  let fields = { configVersion: 1, anchorAlarm: { phones: [owner.entry] } };
  const mock = await saillogger(t, { 'GET /configuration': () => configured(fields) });
  const dir = tmpdir(t);
  writeLink(dir, { device: makeDeviceKey() });
  const { time, clock } = controlledClock();
  const { runtime } = await startPlugin(t, { mock, dir, clock });
  const port = await watchPortOf(runtime);
  await until(() => runtime.parts.settings.current.anchorAlarm.phones.length === 1, 'her phones');
  const deviceKeyId = runtime.deviceKey.id;
  const tryAs = async (who) => (await handshake(await connect(port), who, { deviceKeyId })).answer;
  const c = await connect(port);
  assert.equal((await handshake(c, owner, { deviceKeyId })).answer.type, 'welcome');

  // A phone the list does not have asks for the configuration again: a newer one, saying nothing of her phones.
  fields = { configVersion: 2 };
  time.advance(61 * 1000);
  assert.deepEqual(await tryAs(phone()), { type: 'refused', reason: 'unauthorized' });
  await until(() => runtime.parts.settings.current.configVersion === 2, 'the newer configuration');
  assert.deepEqual(runtime.parts.settings.current.anchorAlarm.phones, [owner.entry]);
  assert.deepEqual(runtime.parts.watchPort.sessions.map((s) => s.member), ['7'], 'her session stays open');
  assert.equal(c.closed, false);

  fields = { configVersion: 3, anchorAlarm: { phones: [] } };
  time.advance(61 * 1000);
  assert.deepEqual(await tryAs(phone()), { type: 'refused', reason: 'unauthorized' });
  await c.waitClosed();
  assert.deepEqual(runtime.parts.settings.current.anchorAlarm.phones, []);
});

test('unpaired by Saillogger: her phones hear why, the watch port closes, the device key goes with the pairing, and the plugin is announced unpaired', async (t) => {
  const owner = phone({ role: 'owner', member: '7' });
  let unlinked = false;
  const mock = await saillogger(t, {
    'GET /configuration': configured({ anchorAlarm: { phones: [owner.entry] } }),
    'POST /telemetry': (body) => (unlinked ? UNLINKED : telemetryAnswer(body)),
  });
  const socket = new FakeSocket();
  const dir = tmpdir(t);
  writeLink(dir, { device: makeDeviceKey() });
  const { app, runtime, port } = await startPlugin(t, { mock, dir, mdns: { createSocket: () => socket } });
  const watchPort = await watchPortOf(runtime);
  await until(() => runtime.parts.settings.current.anchorAlarm.phones.length === 1 && sent(mock, '/telemetry').length > 0, 'her phones');
  const fp = runtime.deviceKey.id;
  await until(() => announcedTxt(socket).includes(`txtvers=1 id=${runtime.instanceId} paired=1 dev=plugin watch=${watchPort} v=1 fp=${fp}`), 'the watch port announced');
  const c = await connect(watchPort);
  assert.equal((await handshake(c, owner, { deviceKeyId: fp })).answer.type, 'welcome');

  unlinked = true;
  app.push('navigation.position', { latitude: 30.2, longitude: -40.4 });
  assert.ok(runtime.parts.sampler.tick(), 'a sample, to be sent');
  await c.waitClosed();
  assert.deepEqual(c.lines.at(-1), { type: 'stopping', reason: 'unpaired' });
  assert.equal(fs.existsSync(path.join(dir, LINK_FILE)), false, 'the pairing, with the key');
  assert.equal(runtime.deviceKey, null);
  await until(() => announcedTxt(socket).at(-1) === `txtvers=1 id=${runtime.instanceId} paired=0 dev=plugin`, 'announced unpaired');
  const info = (await localGet(port, INFO)).body;
  assert.deepEqual([info.paired, info.watch, info.watchError], [false, undefined, undefined]);
  const late = await connect(watchPort);
  assert.equal(late.closed, true, 'the port is closed');
  assert.ok(app.debugLines.some((line) => /ended the pairing \(HTTP 410\)/.test(line)));
});

test('a device key that cannot be saved: the plugin reports on without the watch port, and says why; pairing again from the app saves one', async (t) => {
  const mock = await saillogger(t, { 'POST /pairing': claimed(), 'POST /pairing/ack': keyAcknowledged });
  const socket = new FakeSocket();
  const dir = tmpdir(t);
  writeLink(dir);
  const blocked = path.join(dir, `${LINK_FILE}.tmp`);
  fs.mkdirSync(blocked); // link.json cannot be written
  const { app, runtime, port } = await startPlugin(t, { mock, dir, mdns: { createSocket: () => socket } });
  assert.equal(runtime.deviceKey, null);
  assert.ok(app.debugLines.includes('the device key could not be saved (EISDIR): no watch port until it can be'));
  assert.equal('device' in readLink(dir), false);
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.equal(runtime.parts.watchPort, null);
  const info = (await localGet(port, INFO)).body;
  assert.deepEqual([info.paired, info.watch, info.watchError], [true, undefined, 'save_failed']);
  await until(() => status(app).endsWith(' The device key could not be saved (EISDIR), so the Anchor Alarm App cannot connect to this device.'), 'the note');
  await until(() => announcedTxt(socket).length > 0, 'the announcement');
  assert.ok(announcedTxt(socket).every((txt) => txt.endsWith('paired=1 dev=plugin')), 'no watch port announced');
  assert.deepEqual(sent(mock, '/device-key'), []);

  fs.rmdirSync(blocked);
  await localGet(port, PAIRING);
  const watchPort = await watchPortOf(runtime);
  const saved = loadDeviceKey(readLink(dir).device);
  assert.equal(saved.id, runtime.deviceKey.id);
  await until(() => sent(mock, '/pairing/ack').length === 1, 'the ack, with the new key');
  assert.deepEqual(sent(mock, '/pairing/ack')[0].body, { kind: 'plugin', deviceKey: saved.deviceKey });
  assert.deepEqual((await localGet(port, INFO)).body.watch, { port: watchPort, protocols: [1], fp: saved.id });
  await until(() => !status(app).includes('device key'), 'the note gone');
});

test('a device key that cannot be made does not stop the plugin: the pairing runs on without the watch port, and a claim is not kept', async (t) => {
  const mock = await saillogger(t, { 'POST /pairing': claimed(), 'POST /pairing/ack': keyAcknowledged });
  const dir = tmpdir(t);
  writeLink(dir); // paired before the device key
  const before = readLink(dir);
  const { app, runtime, port } = await startPlugin(t, { mock, dir, makeKey: () => { throw new Error('no key here'); } });
  assert.equal(runtime.deviceKey, null);
  assert.ok(app.debugLines.includes('the device key could not be saved (no key here): no watch port until it can be'));
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.equal(runtime.parts.watchPort, null);
  assert.equal((await localGet(port, INFO)).body.watchError, 'save_failed');

  await localGet(port, PAIRING);
  await until(() => runtime.window.isOpen === false && runtime.unsavedClaim !== null, 'the claim');
  assert.ok(app.debugLines.includes('the pairing from the app could not be written to disk (no key here): paired as before'));
  assert.deepEqual(readLink(dir), before);
  await sleep(100);
  assert.deepEqual(sent(mock, '/pairing/ack'), []);
  assert.notEqual(runtime.session, null, 'the session runs on');
});

test('a device key that cannot be made for a first pairing: the claim is not kept, nor acknowledged', async (t) => {
  const mock = await saillogger(t, { 'POST /pairing': claimed() });
  const dir = tmpdir(t);
  const { app, runtime, port } = await startPlugin(t, { mock, dir, makeKey: () => { throw new Error('no key here'); } });
  await localGet(port, PAIRING);
  await until(() => runtime.window.isOpen === false && app.line.error, 'the claim');
  assert.match(app.line.error, /^The pairing from the Anchor Alarm App could not be written to disk \(no key here\), so the plugin is not paired\./);
  assert.equal(runtime.link, null);
  assert.equal(runtime.parts, null, 'no session');
  assert.equal(fs.existsSync(path.join(dir, LINK_FILE)), false);
  await sleep(100);
  assert.ok(mock.requests.every((r) => r.path === '/pairing'), 'nothing but the polls: no ack');
});

test('her name is never shown with her Collector ID in it, paired or once unpaired', async (t) => {
  let unlinked = false;
  const mock = await saillogger(t, { 'POST /telemetry': (body) => (unlinked ? UNLINKED : telemetryAnswer(body)) });
  const socket = new FakeSocket();
  const dir = tmpdir(t);
  writeLink(dir, { device: makeDeviceKey() });
  const app = boat(dir);
  app.selfTree.name = `Boat ${ID.toLowerCase()}`;
  const { runtime, port } = await startPlugin(t, { mock, dir, app, mdns: { createSocket: () => socket } });
  assert.equal((await localGet(port, INFO)).body.name, undefined);
  await until(() => announcedTxt(socket).length > 0, 'the announcement');
  assert.equal(runtime.snapshot().mdns.instance, 'Saillogger._saillogger._tcp.local');
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  unlinked = true;
  app.push('navigation.position', { latitude: 30.2, longitude: -40.4 });
  assert.ok(runtime.parts.sampler.tick(), 'a sample, to be sent');
  await until(() => runtime.link === null, 'unpaired');
  assert.equal((await localGet(port, INFO)).body.name, undefined);
  assert.equal(runtime.snapshot().mdns.instance, 'Saillogger._saillogger._tcp.local');
  const named = socket.sent.flatMap((s) => [...s.message.answers, ...(s.message.authorities || [])]).map((r) => JSON.stringify(r.name));
  assert.equal(named.some((name) => name.toLowerCase().includes(ID.toLowerCase())), false);
});

test('why a file could not be saved, as /info says it', () => {
  const failed = (code) => saveErrorCode(Object.assign(new Error('failed'), { code }));
  assert.deepEqual(['ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM', 'EISDIR', undefined].map(failed),
    ['storage_full', 'storage_full', 'read_only', 'no_permission', 'no_permission', 'save_failed', 'save_failed']);
});
