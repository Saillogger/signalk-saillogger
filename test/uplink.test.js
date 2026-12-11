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

const SERVER_TIME = 1765000000000;

const CONFIG = {
  configVersion: 7,
  serverTime: SERVER_TIME,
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

/** The service's answer to a telemetry batch. */
function served(accepted, extra = {}) {
  return { status: 200, body: { accepted, rejected: [], configVersion: 7, refreshMetadata: false, serverTime: SERVER_TIME, ...extra } };
}

function defaultScript(method, p, body) {
  if (p === '/configuration') return { status: 200, body: CONFIG };
  if (p === '/metadata') return { status: 200 };
  if (p === '/telemetry') {
    if (body.samples.length === 0) return { status: 204 };
    return served(body.samples.length, { configVersion: 7 });
  }
  if (p === '/ais') return { status: 200 };
  return { status: 404 };
}

function setup(t, script = defaultScript, { aisEntries = [], anchorOnly } = {}) {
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
    client, policy, journal, settings, clock, random: () => 0.5, anchorOnly,
    metadata: () => ({ integration: 'Signal K', availableKeys: [] }),
    keysVersion: () => 1,
    ais: { pending: () => aisEntries, sent: (entries) => aisSent.push(...entries) },
  });
  const sample = (i) => ({ t: BASE + i * 60000, position: { lat: 48, lon: -123 } });
  return { clock, time, journal, client, policy, settings, uplink, sample, aisSent };
}

const paths = (client) => client.requests.map((r) => `${r.method} ${r.path}`);

/** Steps until the uplink has nothing due, at most `max` times: it must then wait for a time ahead. */
async function settle(uplink, clock, max = 20) {
  for (let i = 0; i < max; i++) {
    const { idleUntil } = await uplink.step();
    if (idleUntil) {
      assert.ok(idleUntil > clock.monoNow(), 'the next wake is ahead');
      return;
    }
  }
  assert.fail(`still busy after ${max} steps`);
}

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

test('a 200 without the service\'s answer keeps the batch, as if there were no answer', async (t) => {
  const wrong = [null, {}, [], { rejected: [], configVersion: 7 }, { accepted: 1 }, { serverTime: SERVER_TIME },
    { accepted: '1', serverTime: SERVER_TIME }, { accepted: 1, serverTime: String(SERVER_TIME) }, { accepted: null, serverTime: SERVER_TIME }, { accepted: 1, serverTime: null }];
  for (const body of wrong) {
    let wrong = true;
    const { uplink, client, journal, sample, time, policy } = setup(t, (m, p, b) => {
      if (p === '/telemetry' && wrong) return { status: 200, body };
      return defaultScript(m, p, b);
    });
    journal.append(sample(1));
    await uplink.step(); // configuration
    await uplink.step(); // metadata
    await uplink.step(); // the batch, answered with something else
    assert.equal(journal.count, 1, JSON.stringify(body));
    assert.equal(uplink.stats.samplesSent, 0);
    assert.equal(policy.link, LinkState.RETRYING);
    wrong = false;
    time.advance(30 * 1000);
    await uplink.step();
    assert.deepEqual(client.requests[3].body.samples, client.requests[2].body.samples);
    assert.equal(journal.count, 0);
    assert.equal(policy.link, LinkState.OK);
  }
});

test('a configuration in hand is fetched again every hour, keepalives or not', async (t) => {
  const { uplink, client, clock, time } = setup(t);
  await uplink.step(); // configuration
  await uplink.step(); // metadata
  await uplink.step(); // keepalive
  const configurations = () => client.requests.filter((r) => r.path === '/configuration').length;
  for (let minute = 1; minute < 60; minute++) {
    time.advance(60 * 1000);
    await uplink.step();
  }
  assert.equal(configurations(), 1);
  time.advance(60 * 1000);
  await settle(uplink, clock);
  assert.equal(configurations(), 2);
});

test('another 2xx keeps the batch: a 204 to a batch, a 201, a 202', async (t) => {
  for (const status of [204, 201, 202]) {
    let wrong = true;
    const { uplink, journal, sample, time, policy } = setup(t, (m, p, b) => {
      if (p === '/telemetry' && b.samples.length && wrong) return { status, body: status === 204 ? undefined : served(1).body };
      return defaultScript(m, p, b);
    });
    journal.append(sample(1));
    await uplink.step();
    await uplink.step();
    await uplink.step();
    assert.equal(journal.count, 1, `HTTP ${status}`);
    assert.equal(policy.link, LinkState.RETRYING);
    wrong = false;
    time.advance(30 * 1000);
    await uplink.step();
    assert.equal(journal.count, 0);
  }
});

test('a configuration answer that is not the service\'s leaves the configuration in hand', async (t) => {
  for (const other of [{ status: 200, body: { error: 'offline' } }, { status: 200, body: served(1, { configVersion: 8 }).body }, { status: 204 }, { status: 201, body: { ...CONFIG, configVersion: 8 } }]) {
    await configurationAnswered(t, other);
  }
});

async function configurationAnswered(t, other) {
  let wrong = false;
  const { uplink, client, clock, settings, time, policy } = setup(t, (m, p, b) => {
    if (p === '/configuration' && wrong) return other;
    return defaultScript(m, p, b);
  });
  await uplink.step(); // configuration 7
  await uplink.step(); // metadata
  await uplink.step(); // keepalive
  wrong = true;
  time.advance(60 * 60 * 1000);
  await uplink.step(); // the hourly configuration, answered with something else
  assert.equal(client.requests[client.requests.length - 1].path, '/configuration');
  assert.equal(policy.lastStatus, 0, `HTTP ${other.status} counts as no answer`);
  assert.equal(policy.link, LinkState.RETRYING);
  await settle(uplink, clock);
  assert.deepEqual(settings.applied, [7], `nothing applied from HTTP ${other.status}`);
  assert.equal(policy.configVersion, 7);
}

test('while the link is inactive (403) the configuration is still fetched hourly, and leaves the link and its probes alone', async (t) => {
  let version = 7;
  const { uplink, client, clock, time, policy, settings } = setup(t, (m, p, b) => {
    if (p === '/configuration') return { status: 200, body: { ...CONFIG, configVersion: version, sendAisTargets: version === 7 } };
    if (p === '/telemetry') return { status: 403 };
    return defaultScript(m, p, b);
  });
  await uplink.step(); // configuration 7
  await uplink.step(); // metadata
  await uplink.step(); // keepalive: 403
  assert.equal(policy.link, LinkState.INACTIVE);
  version = 8; // the owner turns AIS off meanwhile
  const probes = () => client.requests.filter((r) => r.path === '/telemetry').length;
  const configurations = () => client.requests.filter((r) => r.path === '/configuration').length;
  for (let minute = 1; minute <= 150; minute++) {
    time.advance(60 * 1000);
    await settle(uplink, clock);
    assert.equal(policy.link, LinkState.INACTIVE, `still inactive at minute ${minute}`);
  }
  assert.equal(configurations(), 3, 'hourly');
  assert.deepEqual(settings.applied, [7, 8, 8], 'the change applied while inactive');
  assert.equal(settings.current.sendAisTargets, false);
  assert.equal(probes(), 1 + 4, 'the probes keep their own schedule: 5, 20, 80 and 140 minutes');
});

test('a keepalive answered with the service\'s answer naming a newer configuration fetches it', async (t) => {
  let version = 7;
  const { uplink, client, settings, time } = setup(t, (m, p, body) => {
    if (p === '/configuration') return { status: 200, body: { ...CONFIG, configVersion: version } };
    if (p === '/telemetry' && body.samples.length === 0 && version === 9) return served(0, { configVersion: 9 });
    return defaultScript(m, p, body);
  });
  await uplink.step(); // configuration
  await uplink.step(); // metadata
  await uplink.step(); // keepalive: 204
  version = 9;
  time.advance(60 * 1000);
  await uplink.step(); // keepalive: names 9
  await uplink.step(); // configuration
  assert.equal(client.requests[4].path, '/configuration');
  assert.deepEqual(settings.applied, [7, 9]);
});

test('a newer configuration named in a telemetry answer is fetched', async (t) => {
  let version = 7;
  const { uplink, client, journal, sample, settings } = setup(t, (m, p, body) => {
    if (p === '/configuration') return { status: 200, body: { ...CONFIG, configVersion: version } };
    if (p === '/telemetry' && body.samples.length) return served(body.samples.length, { configVersion: 9 });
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

test('while the boat is anchor-only, telemetry is the keepalive alone, and samples kept stay kept', async (t) => {
  let anchorOnly = true;
  const { uplink, client, journal, sample, time, clock } = setup(t, defaultScript, { anchorOnly: () => anchorOnly });
  for (let i = 0; i < 5; i++) journal.append(sample(i));
  await uplink.step();
  await uplink.step();
  await uplink.step();
  assert.deepEqual(paths(client), ['GET /configuration', 'POST /metadata', 'POST /telemetry']);
  assert.deepEqual(client.requests[2].body, { samples: [] });
  await settle(uplink, clock);
  assert.equal(client.requests.length, 3, 'the samples kept do not hurry the next request');
  time.advance(60 * 1000);
  await settle(uplink, clock);
  const telemetry = client.requests.filter((r) => r.path === '/telemetry');
  assert.equal(telemetry.length, 2);
  assert.deepEqual(telemetry[1].body, { samples: [] });
  assert.equal(journal.count, 5);
  anchorOnly = false;
  time.advance(60 * 1000);
  await settle(uplink, clock);
  assert.equal(client.requests.filter((r) => r.path === '/telemetry').at(-1).body.samples.length, 5);
  assert.equal(journal.count, 0, 'once the boat logs again, they go');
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
