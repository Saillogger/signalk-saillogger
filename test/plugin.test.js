'use strict';

/*
 * The whole plugin against a fake HTTP server, on a fake Signal K server.
 */

const test = require('node:test');
const assert = require('node:assert');
const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Runtime } = require('../lib/runtime');
const { journalBudget } = require('../lib/session');
const { keyIdOf } = require('../lib/pairing/device-key');
const pluginFactory = require('../index');
const { Nmea2000Alarm } = require('../lib/anchor/nmea2000');
const { fakeServer } = require('./helpers/fake-server');
const { FakeApp, sleep, testRuntime } = require('./helpers/fakes');
const { refuseSegmentWrites, denySegmentAccess } = require('./helpers/faults');
const { Journal } = require('../lib/store/journal');
const { tmpdir } = require('./helpers/tmp');
const { nmea } = require('./helpers/nmea');

const ID = 'TESTCOLLECTOR1234X';

/** The service's configuration answer, with `fields` in it. */
const configured = (fields = {}) => ({ status: 200, body: { configVersion: 1, get serverTime() { return Date.now(); }, monitoring: {}, ...fields } });

/** The service's answer to a telemetry request: 204 to the keepalive, else the batch's answer. */
const telemetryAnswer = (body) => (body.samples.length === 0
  ? { status: 204 }
  : { status: 200, body: { accepted: body.samples.length, rejected: [], configVersion: 1, refreshMetadata: false, serverTime: Date.now() } });

/** The service's answer to a device key's registration: registered, under its id. */
const keyRegistered = (body) => ({ status: 200, body: { state: 'registered', keyId: keyIdOf(crypto.createPublicKey({ key: Buffer.from(body.deviceKey, 'base64url'), format: 'der', type: 'spki' })), serverTime: Date.now() } });

const ROUTES = {
  'GET /configuration': configured(),
  'POST /metadata': { status: 200 },
  'POST /telemetry': telemetryAnswer,
  'POST /device-key': keyRegistered,
};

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
    self: {
      name: 'Test Boat',
      mmsi: '111222333',
      design: { length: { value: { overall: 13.4 } }, aisShipType: { value: { id: 36 } } },
      environment: { depth: { belowTransducer: { value: 12.5, $source: 'test.4', timestamp: now, meta: { units: 'm' } } } },
      navigation: { speedOverGround: { value: 3.2, $source: 'test.3', timestamp: now, meta: { units: 'm/s' } } },
    },
    vessels: {
      self: {
        mmsi: '111222333',
        navigation: { position: { value: { latitude: 30.2, longitude: -40.4 }, timestamp: now } },
      },
      target: {
        mmsi: '987654321', name: 'TEST TARGET',
        navigation: { position: { value: { latitude: 30.25, longitude: -40.5 }, timestamp: now }, speedOverGround: { value: 2.1 } },
      },
    },
  });
}

async function startRuntime(t, { dataDir, routes, options = {} } = {}) {
  const mock = fakeServer({ ...ROUTES, ...routes });
  const url = await mock.listen();
  const dir = dataDir || tmpdir(t);
  const app = boat(dir);
  const runtime = new Runtime(app, { uuid: ` ${ID} `, ...options }, testRuntime({ env: { SAILLOGGER_API_URL: url } }));
  assert.equal(runtime.start(), true);
  t.after(async () => {
    await runtime.stop();
    await mock.close();
    assertAuthorized(mock);
  });
  return { mock, app, runtime, dir };
}

const sent = (mock, p) => mock.requests.filter((r) => r.path === p);

/** What the session sent: every request but the device key's registration, which goes on its own. */
const reported = (mock) => mock.requests.filter((r) => r.path !== '/device-key');

/** Fails unless every request the fake server recorded carried the test's Collector ID. */
function assertAuthorized(mock) {
  const without = mock.requests.filter((r) => r.authorization !== `Bearer ${ID}`).map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(without, [], 'every request carries the Collector ID');
}

test('start: configuration, then metadata naming the boat and the plugin, then the keepalive', async (t) => {
  const { mock } = await startRuntime(t);
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.deepEqual(reported(mock).slice(0, 3).map((r) => `${r.method} ${r.path}`),
    ['GET /configuration', 'POST /metadata', 'POST /telemetry']);
  const metadata = sent(mock, '/metadata')[0].body;
  assert.equal(metadata.integration, 'Signal K');
  assert.equal(metadata.name, 'Test Boat');
  assert.equal(metadata.mmsi, 111222333);
  assert.equal(metadata.length, 13);
  assert.equal(metadata.shipType, 36);
  assert.match(metadata.agentVersion, /^6\./);
  assert.ok(metadata.agentVersion.length <= 12);
  assert.match(metadata.serialNumber, /^[0-9a-f]{64}$/);
  assert.ok(metadata.platform.includes('Signal K 2.37.0'));
  assert.deepEqual(metadata.availableKeys, [
    { key: 'environment.depth.belowTransducer', unit: 'm' },
    { key: 'navigation.speedOverGround', unit: 'm/s' },
  ]);
  assert.deepEqual(Object.keys(metadata).sort(),
    ['agentVersion', 'availableKeys', 'integration', 'length', 'mmsi', 'name', 'platform', 'serialNumber', 'shipType']);
  assert.deepEqual(sent(mock, '/telemetry')[0].body, { samples: [], watch: null });
});

test('a sample goes with what the boat reported, in SI, and leaves the journal', async (t) => {
  const configuration = {
    monitoring: {
      depthKey: 'environment.depth.belowTransducer',
      windSpeedKey: 'environment.wind.speedApparent',
      pressureKey: 'environment.outside.pressure',
    },
  };
  const { mock, app, runtime } = await startRuntime(t, { routes: { 'GET /configuration': configured(configuration) } });
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  app.push('navigation.position', { latitude: 48.253, longitude: -123.104 });
  app.push('navigation.speedOverGround', 3.2);
  app.push('navigation.courseOverGroundTrue', 2.113);
  app.push('navigation.headingTrue', 2.07);
  app.push('environment.wind.speedApparent', 7.7);
  app.push('environment.wind.angleApparent', 0.52);
  app.push('environment.depth.belowTransducer', 12.5);
  app.push('propulsion.port.runTime', 4444200);
  const sample = runtime.parts.sampler.tick();
  assert.ok(sample, 'a sample was taken');
  await until(() => sent(mock, '/telemetry').some((r) => r.body.samples.length > 0), 'the batch');
  const batch = sent(mock, '/telemetry').find((r) => r.body.samples.length > 0).body.samples;
  assert.equal(batch.length, 1);
  const s = batch[0];
  assert.ok(Math.abs(s.t - Date.now()) < 5000);
  assert.deepEqual(s.position, { lat: 48.253, lon: -123.104 });
  assert.equal(s.sog, 3.2);
  assert.equal(s.cog, 2.113);
  assert.equal(s.heading, 2.07);
  assert.deepEqual(s.wind, { aws: 7.7, awa: 0.52 });
  assert.deepEqual(s.engineHours, { port: 1234.5 });
  assert.deepEqual(s.values, { 'environment.depth.belowTransducer': 12.5, 'environment.wind.speedApparent': 7.7 });
  await until(() => runtime.parts.journal.count === 0, 'the journal to empty');
});

test('chosen readings go under their own names, spaces and signs in them', async (t) => {
  const cabin = 'environment.inside.Main Cabin.temperature';
  const battery = 'electrical.batteries.LiFePO4 (stb) #1.voltage';
  const { mock, app, runtime } = await startRuntime(t, {
    routes: { 'GET /configuration': configured({ monitoring: { insideTemperatureKey: cabin, additionalDataKeys: [battery] } }) },
  });
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  const paths = app.subscriptions[app.subscriptions.length - 1].command.subscribe.map((row) => row.path);
  assert.deepEqual(paths.slice(-2), [cabin, 'electrical.batteries.LiFePO4 * #1.voltage'], 'no sign older versions of Signal K would read as a pattern');
  app.push('navigation.position', { latitude: 48.253, longitude: -123.104 });
  app.push(cabin, 294.2);
  app.push(battery, 13.3);
  assert.deepEqual(runtime.parts.sampler.tick().values, { [cabin]: 294.2, [battery]: 13.3 });
});

test('a GPS chosen by its address, whose fixes come under its CAN name or as Signal K\'s corrected copy, is logged', async (t) => {
  for (const source of ['can0.receiver-a', 'bow.ccrp']) {
    const { mock, app, runtime } = await startRuntime(t, { options: { source: 'can0.3' } });
    await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
    app.deltaCache.canonicaliseSourceRef = (ref) => (ref === 'can0.3' ? 'can0.receiver-a' : ref);
    app.config = { settings: { gnssSensors: [{ sensorId: 'bow', $source: 'can0.3' }] } };
    app.push('navigation.position', { latitude: 1, longitude: 1 }, { source: 'can0.receiver-b' });
    assert.equal(runtime.parts.sampler.tick(), null, 'another GPS');
    app.push('navigation.position', { latitude: 48.253, longitude: -123.104 }, { source });
    assert.deepEqual(runtime.parts.sampler.tick().position, { lat: 48.253, lon: -123.104 }, source);
  }
});

test('a GPS that gives the local time as UTC moves no sample', async (t) => {
  const { mock, app, runtime } = await startRuntime(t);
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  app.push('navigation.position', { latitude: 48.253, longitude: -123.104 });
  app.push('navigation.datetime', new Date(Date.now() + 2 * 3600 * 1000).toISOString());
  assert.ok(Math.abs(runtime.parts.sampler.tick().t - Date.now()) < 5000);
});

test('the status line says which samples Saillogger refused, and why', async (t) => {
  const refused = { status: 200, body: { accepted: 0, rejected: [{ index: 0, reason: 'timestamp in the future' }], serverTime: Date.now() } };
  const { app, runtime } = await startRuntime(t, {
    routes: { 'POST /telemetry': (body) => (body.samples.length > 0 ? refused : { status: 204 }) },
  });
  app.push('navigation.position', { latitude: 48.253, longitude: -123.104 });
  assert.ok(runtime.parts.sampler.tick());
  await until(() => / 1 sample refused by Saillogger \(timestamp in the future\)\./.test(app.statuses[app.statuses.length - 1]), 'the status');
});

test('AIS targets go when the configuration asks, the boat herself left out', async (t) => {
  const { mock, runtime } = await startRuntime(t, {
    routes: { 'GET /configuration': configured({ sendAisTargets: true }), 'POST /ais': { status: 200 } },
  });
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  runtime.parts.uplink._nextAis = 0;
  runtime.parts.uplink.wake();
  await until(() => sent(mock, '/ais').length > 0, 'the AIS snapshot');
  const targets = sent(mock, '/ais')[0].body.targets;
  assert.deepEqual(targets.map((x) => x.mmsi), [987654321]);
  assert.equal(targets[0].sog, 2.1);
  assert.equal(targets[0].name, 'TEST TARGET');
});

test('what 5.x left waiting is imported and goes first', async (t) => {
  const dir = tmpdir(t);
  const ts = Date.now() - 3600 * 1000;
  fs.writeFileSync(path.join(dir, 'saillogger_buffer.ndjson'), `${JSON.stringify({
    ts, latitude: 48.25, longitude: -123.1, speedOverGround: 5, courseOverGroundTrue: 90,
    windSpeedApparent: 0, angleSpeedApparent: null, portEngineHours: null, starboardEngineHours: null, additionalData: null,
  })}\n`);
  fs.writeFileSync(path.join(dir, 'saillogger_v3.sqlite3'), 'old');
  const { mock } = await startRuntime(t, { dataDir: dir });
  await until(() => sent(mock, '/telemetry').length > 0, 'the batch');
  const [s] = sent(mock, '/telemetry')[0].body.samples;
  assert.equal(s.t, ts);
  assert.ok(Math.abs(s.sog - 5 / 1.94384) < 1e-6);
  assert.equal(fs.existsSync(path.join(dir, 'saillogger_buffer.ndjson')), false);
  assert.equal(fs.existsSync(path.join(dir, 'saillogger_v3.sqlite3')), false);
});

test('an unknown Collector ID shows an error, and nothing more is sent', async (t) => {
  const { mock, app } = await startRuntime(t, { routes: { 'GET /configuration': { status: 404 } } });
  await until(() => app.errors.length > 0, 'the error');
  assert.match(app.errors[app.errors.length - 1], /does not know the Collector ID \(HTTP 404\)/);
  await sleep(100);
  assert.equal(reported(mock).length, 1);
});

test('stopping lets go of everything', async (t) => {
  const mock = fakeServer(ROUTES);
  const url = await mock.listen();
  t.after(() => mock.close());
  const app = boat(tmpdir(t));
  const runtime = new Runtime(app, { uuid: ID }, testRuntime({ env: { SAILLOGGER_API_URL: url } }));
  t.after(() => runtime.stop());
  runtime.start();
  await until(() => mock.requests.length >= 3, 'the first requests');
  assert.deepEqual(app.eventNames().sort(), ['N2KAnalyzerOut', 'nmea0183', 'nmea2000OutAvailable'], 'beyond its subscriptions, only the DSC messages and the displays\'');
  await runtime.stop();
  assert.equal(app.activeSubscriptions.length, 0);
  const count = mock.requests.length;
  app.push('navigation.position', { latitude: 48.4, longitude: 3.1 });
  app.emit('nmea0183', nmea('CDDSC,12,2223334440,12,05,00,1301504030,1423,,,S,E'));
  await sleep(100);
  assert.equal(mock.requests.length, count, 'neither the position nor the DSC call');
  assert.deepEqual([app.listenerCount('nmea0183'), app.listenerCount('N2KAnalyzerOut')], [1, 2], 'the listeners stay, passing nothing on');
  assertAuthorized(mock);
});

test('the plugin knows from when it is loaded, before it starts, that Signal K can send on NMEA 2000', (t) => {
  const app = boat(tmpdir(t));
  pluginFactory(app, testRuntime({ env: { SAILLOGGER_API_URL: 'http://127.0.0.1:9/api' } }));
  app.emit('nmea2000OutAvailable');
  assert.equal(new Nmea2000Alarm({ app }).connected, true);
});

test('the plugin: its schema keeps the option names and ends with Unpair, the Collector ID optional; a malformed one is shown', async (t) => {
  const app = boat(tmpdir(t));
  const plugin = pluginFactory(app, testRuntime({ env: { SAILLOGGER_API_URL: 'http://127.0.0.1:9/api' } }));
  assert.equal(plugin.id, 'signalk-saillogger');
  assert.deepEqual(Object.keys(plugin.schema.properties), ['uuid', 'source', 'unpair']);
  assert.deepEqual(plugin.schema.properties.unpair, {
    type: 'boolean',
    title: 'Unpair from Saillogger',
    description: 'Forgets the pairing with Saillogger, the Collector ID and the data not sent yet, so the plugin can be paired again. '
      + 'The plugin clears this box once done; if it still shows ticked, reload the page before you save again.',
  });
  assert.equal(plugin.schema.required, undefined);
  const routes = {};
  plugin.registerWithRouter({ get: (p, handler) => { routes[p] = handler; } });
  const status = () => {
    let body;
    routes['/status']({}, { json: (b) => { body = b; } });
    return body;
  };
  plugin.start({});
  assert.match(app.statuses.pop(), /^Not paired with Saillogger\. Enter your boat's Collector ID in the plugin's settings, or pair it from the Anchor Alarm App on the boat's network\./);
  assert.equal(status().running, true);
  assert.equal(status().pairing.state, 'unpaired');
  plugin.start({ uuid: 'not an id' });
  assert.match(app.errors.pop(), /does not look like one/);
  assert.deepEqual(app.savedOptions, [], 'a malformed ID stays in the settings');
  await plugin.stop();
  assert.deepEqual(status(), { running: false });
});

test('the status route tells all but the Collector ID', async (t) => {
  const { runtime, mock } = await startRuntime(t);
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  const snapshot = runtime.snapshot();
  assert.equal(snapshot.running, true);
  assert.equal(snapshot.link, 'ok');
  assert.equal(snapshot.collectorId, `…${ID.slice(-4)}`);
  assert.equal(snapshot.dsc.waiting, 0);
  assert.ok(!JSON.stringify(snapshot).includes(ID));
});

test('a data directory that cannot be written: samples kept in memory, and still sent', async (t) => {
  const base = tmpdir(t);
  fs.writeFileSync(path.join(base, 'not-a-directory'), 'x');
  const mock = fakeServer(ROUTES);
  const url = await mock.listen();
  const app = boat(path.join(base, 'not-a-directory', 'saillogger'));
  const runtime = new Runtime(app, { uuid: ID }, testRuntime({ env: { SAILLOGGER_API_URL: url } }));
  t.after(async () => {
    await runtime.stop();
    await mock.close();
    assertAuthorized(mock);
  });
  assert.equal(runtime.start(), true, 'it starts all the same');
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.equal(runtime.parts.journal.persistent, false);
  app.push('navigation.position', { latitude: 48.4, longitude: 3.1 });
  assert.ok(runtime.parts.sampler.tick());
  await until(() => sent(mock, '/telemetry').some((r) => r.body.samples.length > 0), 'the sample');
  assert.match(app.errors[app.errors.length - 1], /cannot be written to disk \(ENOTDIR\).* The anchor watch saved on this device could not be read/);
});


test('a journal that stops taking writes: no track point is lost, and the status says so', async (t) => {
  const { mock, app, runtime } = await startRuntime(t);
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  const unblock = refuseSegmentWrites(t); // a card gone read-only (EROFS), root included

  app.push('navigation.position', { latitude: 48.25, longitude: -123.1 });
  const first = runtime.parts.sampler.tick();
  app.push('navigation.position', { latitude: 48.26, longitude: -123.1 });
  const second = runtime.parts.sampler.tick();
  assert.ok(first && second, 'both samples were taken');
  assert.equal(runtime.parts.journal.count, 2, 'and both wait, in memory');
  assert.equal(runtime.parts.sampler.stats.failed, 0);

  await until(() => sent(mock, '/telemetry').some((r) => r.body.samples.length === 2), 'both samples sent');
  const batch = sent(mock, '/telemetry').find((r) => r.body.samples.length === 2).body.samples;
  assert.deepEqual(batch.map((x) => x.t), [first.t, second.t]);
  await until(() => app.statuses.length && /cannot be written to disk \(EROFS\)/.test(app.statuses[app.statuses.length - 1]), 'the warning');
  await until(() => runtime.parts.journal.count === 0, 'their answer taken');

  unblock();
  app.push('navigation.position', { latitude: 48.27, longitude: -123.1 });
  assert.ok(runtime.parts.sampler.tick());
  const storage = runtime.parts.journal.stats();
  assert.deepEqual([storage.onDisk, storage.inMemory, storage.degraded], [1, 0, false], 'back on disk');
  runtime._refreshStatus();
  assert.doesNotMatch(app.statuses[app.statuses.length - 1], /cannot be written/);
});

test('a journal directory made read-only: samples wait in memory and are sent, then go to disk again', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('root writes through read-only permissions');
    return;
  }
  const { mock, app, runtime, dir } = await startRuntime(t);
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  const journalDir = path.join(dir, 'journal');
  fs.chmodSync(journalDir, 0o555);
  try {
    for (const lat of [48.25, 48.26]) {
      app.push('navigation.position', { latitude: lat, longitude: -123.1 });
      assert.ok(runtime.parts.sampler.tick());
    }
    assert.equal(runtime.parts.journal.stats().inMemory, 2);
    await until(() => sent(mock, '/telemetry').some((r) => r.body.samples.length === 2), 'both samples sent');
    await until(() => runtime.parts.journal.count === 0, 'their answer taken');
  } finally {
    fs.chmodSync(journalDir, 0o755); // before the test's directory is removed
  }
  app.push('navigation.position', { latitude: 48.27, longitude: -123.1 });
  assert.ok(runtime.parts.sampler.tick());
  assert.equal(runtime.parts.journal.stats().degraded, false);
  assert.equal(runtime.parts.journal.stats().onDisk, 1);
});

test('the journal out of reach and back while the plugin runs: the unsent backlog is never written over', async (t) => {
  // Telemetry answers 503: what is taken stays unsent, on disk.
  const { mock, app, runtime, dir } = await startRuntime(t, { routes: { 'POST /telemetry': { status: 503 } } });
  await until(() => sent(mock, '/telemetry').length > 0, 'the first telemetry request');
  const take = (lat) => {
    app.push('navigation.position', { latitude: lat, longitude: -123.1 });
    assert.ok(runtime.parts.sampler.tick());
  };
  const lats = (batch) => batch.samples.map((x) => x.position.lat);
  [48.1, 48.2, 48.3].forEach(take);
  assert.equal(runtime.parts.journal.stats().onDisk, 3, 'an unsent backlog');

  const giveBack = denySegmentAccess(t); // the journal directory loses even lookup permission
  [48.4, 48.5].forEach(take);
  assert.equal(runtime.parts.journal.stats().inMemory, 2, 'new points wait in memory');
  assert.throws(() => runtime.parts.journal.peek(60), /EACCES/, 'an upload waits for access');
  giveBack(); // access returns while the plugin runs
  take(48.6);

  const storage = runtime.parts.journal.stats();
  assert.deepEqual([storage.onDisk, storage.inMemory, storage.degraded], [6, 0, false]);
  assert.deepEqual(lats(runtime.parts.journal.peek(60)), [48.1, 48.2, 48.3, 48.4, 48.5, 48.6]);
  const reopened = new Journal(path.join(dir, 'journal'), { fsync: false }).open();
  assert.deepEqual(lats(reopened.peek(60)), [48.1, 48.2, 48.3, 48.4, 48.5, 48.6], 'the backlog intact on disk, in order');
});

const MB = 1024 * 1024;

/** The disk has `free()` bytes free. */
const freeDisk = (t, free) => t.mock.method(fs, 'statfsSync', () => ({ bsize: 4096, bavail: Math.floor(free() / 4096) }));

test('the journal may take a quarter of the free disk, its own bytes counted as free, and 256 MB at most', (t) => {
  let free = 0;
  freeDisk(t, () => free);
  const budget = (freeMb, ownMb) => {
    free = freeMb * MB;
    return journalBudget('/data', ownMb * MB) / MB;
  };
  assert.equal(budget(560, 0), 140);
  assert.equal(budget(420, 140), 140, 'the same once it is full');
  assert.equal(budget(8000, 0), 256);
  assert.equal(budget(0, 0), 1);
});

test('where Node.js cannot tell the free disk, before 18.15, df does; with neither, the journal may take 32 MB, or what it has', (t) => {
  const dir = tmpdir(t);
  const { statfsSync } = fs;
  const told = journalBudget(dir, 0);
  t.after(() => { fs.statfsSync = statfsSync; });
  fs.statfsSync = undefined;
  assert.ok(Math.abs(journalBudget(dir, 0) - told) < MB, 'this computer\'s df');
  const df = t.mock.method(childProcess, 'execFileSync', () => Buffer.from( // as a Victron GX prints it
    'Filesystem           1024-blocks    Used Available Capacity Mounted on\n/dev/mmcblk1p4            516040    106440    409600  21% /data\n'));
  assert.equal(journalBudget('/data', 0), 100 * MB);
  df.mock.mockImplementation(() => { throw Object.assign(new Error('spawnSync df ENOENT'), { code: 'ENOENT' }); });
  assert.equal(journalBudget('/data', 0), 32 * MB);
  assert.equal(journalBudget('/data', 40 * MB), 40 * MB);
});

test('a restart at sea with the journal nearly full drops none of the samples waiting', async (t) => {
  const dir = tmpdir(t);
  const journalDir = path.join(dir, 'journal');
  const waiting = Array.from({ length: 1900 }, (_, i) => (
    { t: Date.now() - (1900 - i) * 60 * 1000, position: { lat: 48.1, lon: -123.1 }, values: { pad: 'x'.repeat(950) } }));
  new Journal(journalDir, { fsync: false }).open().appendMany(waiting);
  const used = () => fs.readdirSync(journalDir).reduce((sum, name) => sum + fs.statSync(path.join(journalDir, name)).size, 0);
  assert.ok(used() > 1.8 * MB && used() < 2 * MB, `${used()} bytes wait`);
  // 8 MB free without the journal: it may take 2.
  freeDisk(t, () => 8 * MB - used());
  const { app, runtime } = await startRuntime(t, { dataDir: dir, routes: { 'POST /telemetry': { status: 503 } } });
  app.push('navigation.position', { latitude: 48.2, longitude: -123.1 });
  assert.ok(runtime.parts.sampler.tick());
  const { count, evicted, onDisk } = runtime.parts.journal.stats();
  assert.deepEqual({ count, evicted, onDisk }, { count: 1901, evicted: 0, onDisk: 1901 });
  assert.equal(Math.round(runtime.parts.journal.disk.maxBytes / MB), 2);
});

const DISTRESS = nmea('CDDSC,12,2223334440,12,05,00,1301504030,1423,,,S,E');
const DSE = nmea('CDDSE,1,1,A,2223334440,00,12345678');
const EVENTS_OK = { 'POST /events': (body) => ({ status: 200, body: { accepted: body.events.length, rejected: [], serverTime: Date.now() } }) };
const events = (mock) => sent(mock, '/events').flatMap((r) => r.body.events);

test('a DSC call heard on an NMEA 0183 connection goes at once, and its $--DSE as an event of its own', async (t) => {
  const { mock, app } = await startRuntime(t, { routes: EVENTS_OK });
  app.push('navigation.position', { latitude: 30.2, longitude: -40.4 });
  app.emit('nmea0183', DISTRESS);
  await until(() => events(mock).length === 1, 'the call');
  app.emit('nmea0183', DSE);
  await until(() => events(mock).length === 2, 'the refinement');
  const [call, refined] = events(mock);
  assert.match(call.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(refined.id, call.id);
  assert.ok(Math.abs(call.t - Date.now()) < 5000);
  assert.deepEqual(
    { type: call.type, source: call.source, format: call.format, category: call.category, mmsi: call.mmsi, raw: call.raw },
    { type: 'dsc', source: 'nmea0183', format: 'distressAlert', category: 'distress', mmsi: '222333444', raw: DISTRESS },
  );
  assert.deepEqual(call.position, { lat: 30.25, lon: -40.5 });
  assert.deepEqual(call.ownPosition, { lat: 30.2, lon: -40.4 });
  assert.equal(call.self, undefined);
  assert.deepEqual([refined.positionResolution, refined.positionRefined, refined.raw], ['enhanced', true, DSE]);
  assert.ok(sent(mock, '/events').every((r) => r.body.events.length <= 100));
});

test('a PGN 129808 goes too, and the boat\'s own call says so', async (t) => {
  const { mock, app } = await startRuntime(t, { routes: EVENTS_OK });
  const fields = { dscFormat: 'Distress', dscCategory: 'Distress', dscMessageAddress: '1112223330', natureOfDistress: 'Man overboard', latitudeOfVesselReported: 30.25, longitudeOfVesselReported: -40.5 };
  app.emit('N2KAnalyzerOut', { pgn: 129808, src: 7, dst: 255, prio: 3, fields });
  await until(() => events(mock).length === 1, 'the call');
  // canboatjs 3 gives the same address as a number that is not the MMSI.
  app.emit('N2KAnalyzerOut', { pgn: 129808, src: 7, dst: 255, prio: 3, fields: { ...fields, dscMessageAddress: 555093023 } });
  await until(() => events(mock).length === 2, 'the call, from canboatjs 3');
  const [call, v3] = events(mock);
  assert.deepEqual([call.source, call.mmsi, call.natureOfDistress, call.self], ['n2k', '111222333', 'mob', true]);
  assert.deepEqual(call.raw, fields);
  assert.deepEqual([v3.mmsi, v3.self, v3.natureOfDistress], [undefined, undefined, 'mob']);
});

test('restarted on the same app, as Signal K does, the plugin sends each call once', async (t) => {
  const mock = fakeServer({ ...ROUTES, ...EVENTS_OK });
  const url = await mock.listen();
  t.after(() => mock.close());
  const app = boat(tmpdir(t));
  for (let run = 1; run <= 3; run++) {
    const runtime = new Runtime(app, { uuid: ID }, testRuntime({ env: { SAILLOGGER_API_URL: url } }));
    t.after(() => runtime.stop());
    runtime.start();
    app.emit('nmea0183', DISTRESS);
    await until(() => events(mock).length === run, `the call of run ${run}`);
    await until(() => runtime.parts.events.queue.count === 0, 'its answer taken');
    await runtime.stop();
  }
  await sleep(100);
  assert.equal(events(mock).length, 3);
});

test('a call that could not be sent before a restart goes after it, with the same id', async (t) => {
  const dir = tmpdir(t);
  const first = await startRuntime(t, { dataDir: dir, routes: { 'POST /events': { status: 503 } } });
  first.app.emit('nmea0183', DISTRESS);
  await until(() => sent(first.mock, '/events').length === 1, 'the first attempt');
  await first.runtime.stop();
  assert.equal(first.runtime.parts.events.queue.count, 1, 'it waits on disk');

  const second = await startRuntime(t, { dataDir: dir, routes: EVENTS_OK });
  await until(() => sent(second.mock, '/events').length === 1, 'the call, after the restart');
  assert.equal(events(second.mock)[0].id, events(first.mock)[0].id);
  await until(() => second.runtime.parts.events.queue.count === 0, 'the queue to empty');
});

test('DSC calls do not wait for the telemetry, nor the telemetry for them', async (t) => {
  const stuck = await startRuntime(t, { routes: { ...EVENTS_OK, 'POST /telemetry': { hang: true } } });
  await until(() => sent(stuck.mock, '/telemetry').length > 0, 'the keepalive, never answered');
  stuck.app.emit('nmea0183', DISTRESS);
  await until(() => events(stuck.mock).length === 1, 'the call, while the keepalive waits');

  const { mock, app, runtime } = await startRuntime(t, { routes: { 'POST /events': { status: 503 } } });
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  app.emit('nmea0183', DISTRESS);
  await until(() => sent(mock, '/events').length === 1, 'the call');
  app.push('navigation.position', { latitude: 30.2, longitude: -40.4 });
  assert.ok(runtime.parts.sampler.tick());
  await until(() => sent(mock, '/telemetry').some((r) => r.body.samples.length === 1), 'the sample, while the call waits');
  assert.equal(runtime.parts.events.queue.count, 1);
});
