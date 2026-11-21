'use strict';

/*
 * The whole plugin against a fake HTTP server, on a fake Signal K server.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Runtime } = require('../lib/runtime');
const pluginFactory = require('../index');
const { fakeServer } = require('./helpers/fake-server');
const { FakeApp, sleep } = require('./helpers/fakes');
const { refuseSegmentWrites, denySegmentAccess } = require('./helpers/faults');
const { Journal } = require('../lib/store/journal');
const { tmpdir } = require('./helpers/tmp');

const ID = 'TESTCOLLECTOR1234X';

const ROUTES = {
  'GET /configuration': { status: 200, body: {} },
  'POST /metadata': { status: 200 },
  'POST /telemetry': { status: 200 },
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

async function startRuntime(t, { dataDir, routes } = {}) {
  const mock = fakeServer({ ...ROUTES, ...routes });
  const url = await mock.listen();
  const dir = dataDir || tmpdir(t);
  const app = boat(dir);
  const runtime = new Runtime(app, { uuid: ` ${ID} ` }, { env: { SAILLOGGER_API_URL: url } });
  assert.equal(runtime.start(), true);
  t.after(async () => {
    await runtime.stop();
    await mock.close();
    assertAuthorized(mock);
  });
  return { mock, app, runtime, dir };
}

const sent = (mock, p) => mock.requests.filter((r) => r.path === p);

/** Fails unless every request the fake server recorded carried the test's Collector ID. */
function assertAuthorized(mock) {
  const without = mock.requests.filter((r) => r.authorization !== `Bearer ${ID}`).map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(without, [], 'every request carries the Collector ID');
}

test('start: configuration, then metadata naming the boat and the plugin, then the keepalive', async (t) => {
  const { mock } = await startRuntime(t);
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  assert.deepEqual(mock.requests.slice(0, 3).map((r) => `${r.method} ${r.path}`),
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
  assert.deepEqual(sent(mock, '/telemetry')[0].body, { samples: [] });
});

test('a sample goes with what the boat reported, in SI, and leaves the journal', async (t) => {
  const configuration = {
    monitoring: {
      depthKey: 'environment.depth.belowTransducer',
      windSpeedKey: 'environment.wind.speedApparent',
      pressureKey: 'environment.outside.pressure',
    },
  };
  const { mock, app, runtime } = await startRuntime(t, { routes: { 'GET /configuration': { status: 200, body: configuration } } });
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

test('AIS targets go when the configuration asks, the boat herself left out', async (t) => {
  const { mock, runtime } = await startRuntime(t, {
    routes: { 'GET /configuration': { status: 200, body: { sendAisTargets: true } }, 'POST /ais': { status: 200 } },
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
  assert.match(app.errors[app.errors.length - 1], /does not know this Collector ID/);
  await sleep(100);
  assert.equal(mock.requests.length, 1);
});

test('stopping lets go of everything', async (t) => {
  const mock = fakeServer(ROUTES);
  const url = await mock.listen();
  t.after(() => mock.close());
  const app = boat(tmpdir(t));
  const runtime = new Runtime(app, { uuid: ID }, { env: { SAILLOGGER_API_URL: url } });
  runtime.start();
  await until(() => mock.requests.length >= 3, 'the first requests');
  assert.deepEqual(app.eventNames(), [], 'the plugin listens to no server events, only its subscriptions');
  await runtime.stop();
  assert.equal(app.activeSubscriptions.length, 0);
  const count = mock.requests.length;
  app.push('navigation.position', { latitude: 48.4, longitude: 3.1 });
  await sleep(100);
  assert.equal(mock.requests.length, count);
  assertAuthorized(mock);
});

test('the plugin: its schema keeps the option names, and a missing or malformed ID is shown', (t) => {
  const app = boat(tmpdir(t));
  const plugin = pluginFactory(app);
  assert.equal(plugin.id, 'signalk-saillogger');
  assert.deepEqual(Object.keys(plugin.schema.properties), ['uuid', 'source']);
  plugin.start({});
  assert.match(app.errors.pop(), /Enter the boat's Collector ID/);
  plugin.start({ uuid: 'not an id' });
  assert.match(app.errors.pop(), /does not look like one/);
  plugin.stop();
  const routes = {};
  plugin.registerWithRouter({ get: (p, handler) => { routes[p] = handler; } });
  let body;
  routes['/status']({}, { json: (b) => { body = b; } });
  assert.deepEqual(body, { running: false });
});

test('the status route tells all but the Collector ID', async (t) => {
  const { runtime, mock } = await startRuntime(t);
  await until(() => sent(mock, '/telemetry').length > 0, 'the keepalive');
  const snapshot = runtime.snapshot();
  assert.equal(snapshot.running, true);
  assert.equal(snapshot.link, 'ok');
  assert.equal(snapshot.collectorId, `…${ID.slice(-4)}`);
  assert.ok(!JSON.stringify(snapshot).includes(ID));
});

test('a data directory that cannot be written: samples kept in memory, and still sent', async (t) => {
  const base = tmpdir(t);
  fs.writeFileSync(path.join(base, 'not-a-directory'), 'x');
  const mock = fakeServer(ROUTES);
  const url = await mock.listen();
  const app = boat(path.join(base, 'not-a-directory', 'saillogger'));
  const runtime = new Runtime(app, { uuid: ID }, { env: { SAILLOGGER_API_URL: url } });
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
  assert.match(app.statuses[app.statuses.length - 1], /cannot be written to disk \(ENOTDIR\)/);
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
