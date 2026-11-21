'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { Uplink } = require('../lib/uplink/uplink');
const { Policy, LinkState } = require('../lib/uplink/policy');
const { Journal } = require('../lib/store/journal');
const { defaultConfiguration, DEFAULT_MONITORING } = require('../lib/uplink/config');
const { controlledClock, BASE } = require('./helpers/fakes');
const { tmpdir } = require('./helpers/tmp');

const CONFIG = {
  configVersion: 7,
  intervals: { telemetrySeconds: 60, aisSeconds: 300, metadataSeconds: 3600 },
  sendAisTargets: true,
  monitoring: { ...DEFAULT_MONITORING, additionalDataKeys: [] },
};

/** A client that answers from `script(method, path, body)` and records every request. */
function scriptedClient(script) {
  const client = { requests: [] };
  client.request = async (method, p, body) => {
    client.requests.push({ method, path: p, body });
    const answer = script(method, p, body, client.requests.length) || { status: 200, body: {} };
    return { body: null, ...answer };
  };
  client.get = (p) => client.request('GET', p);
  client.post = (p, body) => client.request('POST', p, body);
  return client;
}

function defaultScript(method, p, body) {
  if (p === '/configuration') return { status: 200, body: CONFIG };
  if (p === '/metadata') return { status: 200 };
  if (p === '/telemetry') {
    if (body.samples.length === 0) return { status: 204 };
    return { status: 200, body: { rejected: [], configVersion: 7 } };
  }
  if (p === '/ais') return { status: 200 };
  return { status: 404 };
}

function setup(t, script = defaultScript, { aisEntries = [] } = {}) {
  const { clock, time } = controlledClock();
  const journal = new Journal(path.join(tmpdir(t), 'journal'), { fsync: false }).open();
  const client = scriptedClient(script);
  const policy = new Policy(clock.monoNow());
  const settings = { current: defaultConfiguration(), applied: [] };
  settings.apply = (c) => {
    settings.current = c;
    settings.applied.push(c.configVersion);
  };
  const aisSent = [];
  const uplink = new Uplink({
    client, policy, journal, settings, clock, random: () => 0.5,
    metadata: () => ({ integration: 'Signal K', availableKeys: [] }),
    keysVersion: () => 1,
    ais: { pending: () => aisEntries, sent: (entries) => aisSent.push(...entries) },
  });
  const sample = (i) => ({ t: BASE + i * 60000, position: { lat: 48, lon: -123 } });
  return { clock, time, journal, client, policy, settings, uplink, sample, aisSent };
}

const paths = (client) => client.requests.map((r) => `${r.method} ${r.path}`);

test('at start: the configuration, then the metadata, then the keepalive', async (t) => {
  const { uplink, client, settings, policy } = setup(t);
  await uplink.step();
  await uplink.step();
  await uplink.step();
  assert.deepEqual(paths(client), ['GET /configuration', 'POST /metadata', 'POST /telemetry']);
  assert.deepEqual(client.requests[2].body, { samples: [] });
  assert.deepEqual(settings.applied, [7]);
  assert.equal(policy.link, LinkState.OK);
  const { idleUntil } = await uplink.step();
  assert.ok(idleUntil > 0, 'then nothing is due for a while');
});

test('samples go oldest first, in batches, and leave the journal once delivered', async (t) => {
  const { uplink, client, journal, sample, time } = setup(t);
  for (let i = 0; i < 75; i++) journal.append(sample(i));
  await uplink.step(); // configuration
  await uplink.step(); // metadata
  await uplink.step(); // telemetry
  const first = client.requests[2].body.samples;
  assert.equal(first.length, 60);
  assert.equal(first[0].t, BASE);
  assert.equal(journal.count, 15);
  assert.equal(uplink.stats.samplesSent, 60);
  assert.ok((await uplink.step()).idleUntil, 'the backlog waits 30 s');
  time.advance(30 * 1000);
  await uplink.step();
  assert.equal(client.requests[3].body.samples.length, 15);
  assert.equal(journal.count, 0);
});

test('no answer keeps the batch for its retry, the same samples again', async (t) => {
  let failing = true;
  const { uplink, client, journal, sample, time } = setup(t, (m, p, body) => {
    if (p === '/telemetry' && failing) return { status: 0 };
    return defaultScript(m, p, body);
  });
  journal.append(sample(1));
  await uplink.step();
  await uplink.step();
  await uplink.step();
  assert.equal(journal.count, 1);
  failing = false;
  time.advance(30 * 1000);
  await uplink.step();
  assert.deepEqual(client.requests[3].body.samples, client.requests[2].body.samples);
  assert.equal(journal.count, 0);
});

test('a newer configuration named in a telemetry answer is fetched', async (t) => {
  let version = 7;
  const { uplink, client, journal, sample, settings } = setup(t, (m, p, body) => {
    if (p === '/configuration') return { status: 200, body: { ...CONFIG, configVersion: version } };
    if (p === '/telemetry' && body.samples.length) return { status: 200, body: { configVersion: 9, rejected: [] } };
    return defaultScript(m, p, body);
  });
  journal.append(sample(1));
  await uplink.step();
  await uplink.step();
  version = 9;
  await uplink.step(); // telemetry names 9
  await uplink.step(); // configuration
  assert.equal(client.requests[3].path, '/configuration');
  assert.deepEqual(settings.applied, [7, 9]);
});

test('a subscription paused, then active again', async (t) => {
  let active = false;
  const { uplink, client, journal, sample, time, policy } = setup(t, (m, p, body) => {
    if (p === '/telemetry' && !active) return { status: 403 };
    return defaultScript(m, p, body);
  });
  for (let i = 0; i < 3; i++) journal.append(sample(i));
  await uplink.step();
  await uplink.step();
  await uplink.step();
  assert.equal(policy.link, LinkState.INACTIVE);
  time.advance(5 * 60 * 1000);
  await uplink.step();
  assert.deepEqual(client.requests[3].body, { samples: [] });
  assert.equal(journal.count, 3);
  active = true;
  time.advance(15 * 60 * 1000);
  await uplink.step();
  await uplink.step();
  await uplink.step();
  assert.deepEqual(paths(client).slice(4), ['POST /telemetry', 'POST /metadata', 'POST /telemetry']);
  assert.equal(client.requests[6].body.samples.length, 3);
  assert.equal(journal.count, 0);
});

test('a rejected sample is singled out and dropped, and the rest follow', async (t) => {
  const { uplink, journal, sample, time } = setup(t, (m, p, body) => {
    if (p === '/telemetry' && body.samples.some((s) => s.poison)) return { status: 400 };
    return defaultScript(m, p, body);
  });
  for (let i = 0; i < 8; i++) journal.append(i === 0 ? { ...sample(i), poison: true } : sample(i));
  await uplink.step();
  await uplink.step();
  for (let i = 0; i < 12 && journal.count > 7; i++) {
    time.advance(60 * 1000);
    await uplink.step();
  }
  assert.equal(journal.count, 7, 'only the poison sample went');
  assert.equal(uplink.stats.samplesRefused, 1);
  time.advance(60 * 1000);
  await uplink.step();
  assert.equal(journal.count, 6, 'one at a time until a 200 restores the full batch');
  time.advance(30 * 1000);
  await uplink.step();
  assert.equal(journal.count, 0, 'the rest followed');
});

test('AIS: nothing during the warm-up, and targets marked sent only once delivered', async (t) => {
  const entries = Array.from({ length: 3 }, (_, i) => ({ mmsi: i + 1, target: { mmsi: i + 1 } }));
  let ok = false;
  const { uplink, client, time, aisSent } = setup(t, (m, p, body) => {
    if (p === '/ais') return ok ? defaultScript(m, p, body) : { status: 503 };
    return defaultScript(m, p, body);
  }, { aisEntries: entries });
  await uplink.step();
  await uplink.step();
  await uplink.step();
  assert.ok((await uplink.step()).idleUntil, 'nothing before the warm-up');
  time.advance(60 * 1000);
  await uplink.step(); // the keepalive is due too
  await uplink.step();
  assert.equal(client.requests.filter((r) => r.path === '/ais').length, 1);
  assert.equal(aisSent.length, 0);
  ok = true;
  time.advance(5 * 60 * 1000);
  for (let i = 0; i < 4; i++) await uplink.step();
  assert.equal(aisSent.length, 3);
  const posted = client.requests.filter((r) => r.path === '/ais');
  assert.deepEqual(posted[posted.length - 1].body.targets, [{ mmsi: 1 }, { mmsi: 2 }, { mmsi: 3 }]);
});

test('an unknown Collector ID stops everything but the configuration check', async (t) => {
  const { uplink, client, time, policy } = setup(t, () => ({ status: 404 }));
  await uplink.step();
  assert.equal(policy.link, LinkState.UNKNOWN_COLLECTOR);
  time.advance(30 * 60 * 1000);
  assert.ok((await uplink.step()).idleUntil);
  assert.equal(client.requests.length, 1);
  time.advance(30 * 60 * 1000);
  await uplink.step();
  assert.deepEqual(paths(client), ['GET /configuration', 'GET /configuration']);
});

test('a sample taken while the keepalive is out goes right after it', async (t) => {
  const { uplink, client, journal, sample } = setup(t, (m, p, body) => {
    if (p === '/telemetry' && body.samples.length === 0) {
      journal.append(sample(1)); // taken while the keepalive is on its way
      return { status: 204 };
    }
    return defaultScript(m, p, body);
  });
  await uplink.step(); // configuration
  await uplink.step(); // metadata
  await uplink.step(); // keepalive
  await uplink.step(); // the sample, at once
  assert.deepEqual(paths(client).slice(2), ['POST /telemetry', 'POST /telemetry']);
  assert.equal(client.requests[3].body.samples.length, 1);
});

test('a wake while the uplink is busy is not lost', async (t) => {
  const { uplink } = setup(t);
  uplink.wake();
  const started = Date.now();
  await uplink._sleep(60 * 1000);
  assert.ok(Date.now() - started < 1000);
});

test('a journal that counts samples it cannot find gets the keepalive, never a busy loop', async (t) => {
  const { uplink, client } = setup(t);
  uplink.journal = { count: 5, peek: () => ({ samples: [], lines: 0, bytes: 0, skipped: 0 }), ack() {} };
  await uplink.step();
  await uplink.step();
  await uplink.step();
  assert.deepEqual(paths(client), ['GET /configuration', 'POST /metadata', 'POST /telemetry']);
  assert.deepEqual(client.requests[2].body, { samples: [] });
});

test('a configuration that cannot be cached still counts as fetched', async (t) => {
  const { uplink, client, settings, policy, clock } = setup(t);
  settings.apply = () => {
    throw new Error('read-only file system');
  };
  await uplink.step();
  assert.equal(policy.configDue(clock.monoNow()), false);
  await uplink.step();
  assert.deepEqual(paths(client), ['GET /configuration', 'POST /metadata']);
});
