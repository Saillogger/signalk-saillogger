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

function setup(t, script = defaultScript, { aisEntries = [], anchorOnly, watchReport, onCommands } = {}) {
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
  const logs = [];
  const uplink = new Uplink({
    client, policy, journal, settings, clock, random: () => 0.5, anchorOnly, watchReport, onCommands, log: (line) => logs.push(line),
    metadata: () => ({ integration: 'Signal K', availableKeys: [] }),
    keysVersion: () => 1,
    ais: { pending: () => aisEntries, sent: (entries) => aisSent.push(...entries) },
  });
  const sample = (i) => ({ t: BASE + i * 60000, position: { lat: 48, lon: -123 } });
  return { clock, time, journal, client, policy, settings, uplink, sample, aisSent, logs };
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
  assert.deepEqual(client.requests[2].body, { samples: [], watch: null }, 'no watch on: null, pending from the start');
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
  assert.equal(probes(), 1 + 30, 'the probes keep their own schedule: every 5 minutes');
});

test('samples and boat details refused (403) while the keepalive is taken: they are offered again after a while, not without end', async (t) => {
  const { uplink, client, clock, time, journal, sample } = setup(t, (m, p, b) => {
    if (p === '/metadata' || (p === '/telemetry' && b.samples.length > 0)) return { status: 403 };
    return defaultScript(m, p, b);
  });
  journal.append(sample(1));
  for (let minute = 0; minute < 30; minute++) {
    await settle(uplink, clock);
    time.advance(60 * 1000);
  }
  const posts = (what) => client.requests.filter(what).length;
  assert.equal(posts((r) => r.path === '/metadata'), 6);
  assert.equal(posts((r) => r.path === '/telemetry' && r.body.samples.length > 0), 6);
  assert.equal(journal.count, 1, 'the sample stays');
});

test('while the boat\'s samples are refused (403), as in a seasonal pause, her AIS targets still go every 5 minutes', async (t) => {
  const { uplink, client, clock, time, policy } = setup(t, (m, p, b) => (
    p === '/telemetry' ? { status: 403 } : defaultScript(m, p, b)
  ), { aisEntries: [{ mmsi: 1, target: { mmsi: 1 } }] });
  const at = []; // the minutes at which AIS targets went
  for (let minute = 0; minute < 30; minute++) {
    const before = client.requests.length;
    await settle(uplink, clock);
    if (client.requests.slice(before).some((r) => r.path === '/ais')) at.push(minute);
    time.advance(60 * 1000);
  }
  assert.equal(policy.link, LinkState.INACTIVE);
  assert.deepEqual(at, [1, 6, 11, 16, 21, 26]);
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
  assert.deepEqual(client.requests[3].body, { samples: [], watch: null });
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
  assert.equal(uplink.stats.samplesRejected, 1);
  assert.equal(uplink.stats.rejectedWhy, 'HTTP 400');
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
  assert.deepEqual(client.requests[2].body, { samples: [], watch: null });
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
  assert.deepEqual(client.requests[2].body, { samples: [], watch: null });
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

/**
 * An anchor watch as the session tells it to the uplink: while `on`, a state
 * built afresh each time it is asked for, `built` counting them; else null.
 */
function fakeWatch() {
  const w = { on: false, built: 0 };
  w.report = () => (w.on ? { type: 'state', anchor: { watchId: 'w1', revision: 1 }, built: ++w.built } : null);
  return w;
}

const ON = { key: 'w1', sounding: false };
const bodies = (client) => client.requests.filter((r) => r.path === '/telemetry').map((r) => r.body);

test('while a watch is on, its state goes with every telemetry request, on the keepalive and beside the samples, built as each request goes, a retry too', async (t) => {
  const w = fakeWatch();
  let failing = false;
  const { uplink, client, journal, sample, time, policy, clock } = setup(t, (m, p, body) => {
    if (p === '/telemetry' && failing) return { status: 503 };
    return defaultScript(m, p, body);
  }, { watchReport: w.report });
  await settle(uplink, clock); // the configuration, the metadata, the keepalive
  w.on = true;
  policy.watchSeen(clock.monoNow(), ON);
  await settle(uplink, clock);
  assert.deepEqual(bodies(client).at(-1), { samples: [], watch: { type: 'state', anchor: { watchId: 'w1', revision: 1 }, built: 1 } });
  journal.append(sample(1));
  policy.sampleQueued(clock.monoNow());
  await settle(uplink, clock);
  assert.equal(bodies(client).at(-1).samples.length, 1);
  assert.equal(bodies(client).at(-1).watch.built, 2, 'beside the samples');
  assert.equal(journal.count, 0, 'the batch delivered as ever');
  failing = true;
  time.advance(60 * 1000);
  await settle(uplink, clock);
  assert.equal(bodies(client).at(-1).watch.built, 3);
  failing = false;
  time.advance(30 * 1000);
  await settle(uplink, clock);
  assert.equal(bodies(client).at(-1).watch.built, 4, 'the retry built afresh');
  assert.equal(w.built, 4, 'built only as a request goes');
});

test('null goes from the start, and again once the watch ends, until a request with it is taken; else nothing', async (t) => {
  const w = fakeWatch();
  const answers = []; // the next telemetry answers, in turn
  const { uplink, client, time, policy, clock } = setup(t, (m, p, body) => {
    if (p === '/telemetry' && answers.length) return answers.shift();
    return defaultScript(m, p, body);
  }, { watchReport: w.report });
  answers.push({ status: 0 });
  await settle(uplink, clock);
  assert.deepEqual(bodies(client), [{ samples: [], watch: null }], 'from the start');
  time.advance(30 * 1000);
  await settle(uplink, clock);
  assert.deepEqual(bodies(client)[1], { samples: [], watch: null }, 'no answer: again');
  time.advance(60 * 1000);
  await settle(uplink, clock);
  assert.deepEqual(bodies(client)[2], { samples: [] }, 'taken by the 204: nothing');

  w.on = true;
  policy.watchSeen(clock.monoNow(), ON);
  await settle(uplink, clock);
  assert.equal(bodies(client)[3].watch.built, 1);
  w.on = false; // weighed
  policy.watchSeen(clock.monoNow(), null);
  answers.push({ status: 500 });
  await settle(uplink, clock);
  assert.deepEqual(bodies(client)[4], { samples: [], watch: null }, 'weighed: null, at once');
  time.advance(30 * 1000);
  await settle(uplink, clock);
  assert.deepEqual(bodies(client)[5], { samples: [], watch: null }, 'a 500: again');
  time.advance(60 * 1000);
  await settle(uplink, clock);
  assert.deepEqual(bodies(client)[6], { samples: [] }, 'taken: nothing');
  assert.equal(bodies(client).length, 7);
});

test('null is taken by a 200 with the service\'s answer or a 204; not by a 429, no answer, a 5xx, a 400, 401, 403, 404 or 413, nor another 2xx', async (t) => {
  const cases = [
    { answer: served(0), taken: true },
    { answer: { status: 204 }, taken: true },
    { answer: { status: 429 }, taken: false },
    { answer: { status: 0 }, taken: false },
    { answer: { status: 500 }, taken: false },
    { answer: { status: 503 }, taken: false },
    { answer: { status: 400 }, taken: false },
    { answer: { status: 401 }, taken: false },
    { answer: { status: 403 }, taken: false },
    { answer: { status: 404 }, taken: false },
    { answer: { status: 413 }, taken: false },
    { answer: { status: 201, body: served(0).body }, taken: false },
    { answer: { status: 200, body: {} }, taken: false, what: 'a 200 without the service\'s answer' },
    { answer: { status: 204 }, taken: false, rows: 1, what: 'a 204 to a batch' },
  ];
  for (const { answer, taken, rows = 0, what = `HTTP ${answer.status}` } of cases) {
    let first = true;
    const { uplink, client, journal, sample, time, clock } = setup(t, (m, p, body) => {
      if (p === '/telemetry' && first) {
        first = false;
        return answer;
      }
      return defaultScript(m, p, body);
    });
    for (let i = 0; i < rows; i++) journal.append(sample(i));
    await settle(uplink, clock);
    time.advance(61 * 60 * 1000); // past any wait, a halt's too
    await settle(uplink, clock);
    const sent = bodies(client);
    assert.strictEqual(sent[0].watch, null, what);
    assert.equal(sent[0].samples.length, rows, what);
    assert.strictEqual('watch' in sent[1], !taken, `${what}: ${taken ? 'taken' : 'not taken'}`);
    if (!taken) assert.strictEqual(sent[1].watch, null, what);
  }
});

test('while the session has nothing to tell of the watch, it is left out, and null stays pending as it was', async (t) => {
  let report; // what the session tells: undefined, nothing; null, none on; else the state
  const { uplink, client, time, policy, clock } = setup(t, defaultScript, { watchReport: () => report });
  await settle(uplink, clock);
  assert.deepEqual(bodies(client), [{ samples: [] }], 'nothing to tell from the start: left out, never null');
  report = null;
  time.advance(60 * 1000);
  await settle(uplink, clock);
  assert.deepEqual(bodies(client)[1], { samples: [], watch: null }, 'null pending from the start, as it was');
  report = { type: 'state' };
  policy.watchSeen(clock.monoNow(), ON);
  await settle(uplink, clock);
  assert.deepEqual(bodies(client)[2], { samples: [], watch: { type: 'state' } });
  report = undefined; // the watch stuck, say
  time.advance(60 * 1000);
  await settle(uplink, clock);
  assert.deepEqual(bodies(client)[3], { samples: [] }, 'nothing to tell: left out');
  policy.watchSeen(clock.monoNow(), null); // weighed meanwhile
  await settle(uplink, clock);
  assert.deepEqual(bodies(client)[4], { samples: [] }, 'still nothing to tell: left out, never null');
  report = null;
  time.advance(60 * 1000);
  await settle(uplink, clock);
  assert.deepEqual(bodies(client)[5], { samples: [], watch: null }, 'then null, pending since the state went');
  time.advance(60 * 1000);
  await settle(uplink, clock);
  assert.deepEqual(bodies(client)[6], { samples: [] }, 'taken: nothing');
  assert.equal(bodies(client).length, 7);
});

test('stored samples that cannot be read stay where they are: the keepalive goes with the watch, the failure logged at most once a minute, never a busy loop', async (t) => {
  const w = fakeWatch();
  w.on = true;
  const { uplink, client, journal, sample, time, policy, clock } = setup(t, (m, p, body) => {
    if (p === '/telemetry') return served(body.samples.length); // a 200 to the keepalive too
    return defaultScript(m, p, body);
  }, { watchReport: w.report });
  const lines = [];
  uplink.log = (line) => lines.push(line);
  const unread = () => lines.filter((line) => line.startsWith('telemetry: the stored samples could not be read')).length;
  journal.append(sample(1));
  journal.append(sample(2));
  const peek = journal.peek;
  journal.peek = () => {
    throw new Error('EIO: i/o error, read');
  };
  await settle(uplink, clock); // the configuration, the metadata, the keepalive; then nothing due
  assert.deepEqual(paths(client), ['GET /configuration', 'POST /metadata', 'POST /telemetry']);
  assert.deepEqual(bodies(client)[0], { samples: [], watch: { type: 'state', anchor: { watchId: 'w1', revision: 1 }, built: 1 } });
  assert.equal(journal.count, 2, 'the samples stay');
  assert.deepEqual(lines.filter((line) => line.startsWith('telemetry:')), [
    'telemetry: the stored samples could not be read (EIO: i/o error, read); kept, and the keepalive sent',
  ]);
  time.advance(30 * 1000);
  await settle(uplink, clock);
  assert.equal(bodies(client).length, 1, 'no backlog to drain: the next in a minute');
  policy.watchSeen(clock.monoNow(), ON);
  await settle(uplink, clock);
  assert.equal(bodies(client).length, 2, 'a change of the watch: at once');
  assert.equal(bodies(client)[1].watch.built, 2);
  assert.equal(unread(), 1, 'logged at most once a minute');
  time.advance(60 * 1000);
  await settle(uplink, clock);
  assert.deepEqual(bodies(client)[2].samples, []);
  assert.equal(unread(), 2, 'a minute on: logged again');
  journal.peek = peek;
  time.advance(60 * 1000);
  await settle(uplink, clock);
  assert.equal(bodies(client)[3].samples.length, 2, 'read again: they go');
  assert.equal(bodies(client)[3].watch.built, 4);
  assert.equal(journal.count, 0);
});

test('an anchor-only boat\'s keepalive carries the watch too, and the samples kept stay kept', async (t) => {
  const w = fakeWatch();
  w.on = true;
  const { uplink, client, journal, sample, clock } = setup(t, defaultScript, { anchorOnly: () => true, watchReport: w.report });
  journal.append(sample(1));
  await settle(uplink, clock);
  assert.deepEqual(bodies(client), [{ samples: [], watch: { type: 'state', anchor: { watchId: 'w1', revision: 1 }, built: 1 } }]);
  assert.equal(journal.count, 1);
});

test('a watch whose state cannot be built is left out, and the samples go', async (t) => {
  const { uplink, client, journal, sample, clock } = setup(t, defaultScript, {
    watchReport: () => {
      throw new Error('no state');
    },
  });
  const lines = [];
  uplink.log = (line) => lines.push(line);
  journal.append(sample(1));
  await settle(uplink, clock);
  assert.deepEqual(Object.keys(bodies(client)[0]), ['samples']);
  assert.equal(bodies(client)[0].samples.length, 1);
  assert.equal(journal.count, 0);
  assert.ok(lines.includes('telemetry: the anchor watch left out (no state)'), lines.join('\n'));
});

test('with telemetry every 5 minutes, it goes every minute while a watch is on; without one, every 5 minutes as before', async (t) => {
  const w = fakeWatch();
  const { uplink, client, time, policy, clock } = setup(t, (m, p, body) => {
    if (p === '/configuration') return { status: 200, body: { ...CONFIG, intervals: { ...CONFIG.intervals, telemetrySeconds: 300 } } };
    return defaultScript(m, p, body);
  }, { watchReport: w.report });
  const tenMinutes = async () => {
    const before = bodies(client).length;
    for (let minute = 1; minute <= 10; minute++) {
      time.advance(60 * 1000);
      await settle(uplink, clock);
    }
    return bodies(client).length - before;
  };
  await settle(uplink, clock);
  assert.equal(await tenMinutes(), 2, 'no watch: every 5 minutes');
  w.on = true;
  policy.watchSeen(clock.monoNow(), ON);
  await settle(uplink, clock);
  assert.equal(await tenMinutes(), 10, 'a watch on: every minute');
  assert.ok(bodies(client).slice(-10).every((b) => b.watch && b.watch.type === 'state'));
  w.on = false;
  policy.watchSeen(clock.monoNow(), null);
  await settle(uplink, clock);
  assert.equal(await tenMinutes(), 2, 'weighed: every 5 minutes again');
});

test('a change of the watch sends telemetry at once, within the drain gap after a batch too', async (t) => {
  const w = fakeWatch();
  const { uplink, client, journal, sample, policy, clock } = setup(t, defaultScript, { watchReport: w.report });
  for (let i = 0; i < 75; i++) journal.append(sample(i));
  await settle(uplink, clock); // the configuration, the metadata, 60 samples; the other 15 wait 30 s
  assert.equal(journal.count, 15);
  const before = bodies(client).length;
  w.on = true;
  policy.watchSeen(clock.monoNow(), { key: 'w1 raised', sounding: true });
  await settle(uplink, clock);
  assert.equal(bodies(client).length, before + 1, 'at once');
  assert.equal(bodies(client).at(-1).samples.length, 15);
  assert.equal(bodies(client).at(-1).watch.built, 1);
});

test('a change of the watch seen while a telemetry request is out sends another at once; none, none', async (t) => {
  const w = fakeWatch();
  let during = null; // done while the next telemetry request is out, as a tick of the watch would
  const { uplink, client, policy, clock } = setup(t, (m, p, body) => {
    if (p === '/telemetry' && during) {
      during();
      during = null;
    }
    return defaultScript(m, p, body);
  }, { watchReport: w.report });
  await settle(uplink, clock);
  w.on = true;
  policy.watchSeen(clock.monoNow(), ON);
  during = () => policy.watchSeen(clock.monoNow(), { key: 'w1 raised', sounding: true });
  await settle(uplink, clock);
  assert.deepEqual(bodies(client).map((b) => b.watch && b.watch.built), [null, 1, 2], 'the drop\'s, then at once the alarm\'s');
  during = () => policy.watchSeen(clock.monoNow(), { key: 'w1 raised', sounding: true });
  policy.watchSeen(clock.monoNow(), { key: 'w1 silenced', sounding: false });
  await settle(uplink, clock);
  assert.equal(bodies(client).length, 5, 'a change back during the silence\'s request: once more');
  policy.watchSeen(clock.monoNow(), { key: 'w1 silenced', sounding: false });
  during = () => policy.watchSeen(clock.monoNow(), { key: 'w1 silenced', sounding: false });
  await settle(uplink, clock);
  assert.equal(bodies(client).length, 6, 'nothing new while out: no other');
});

test('a 403 refuses the boat\'s samples, not her anchor watch: commands from ashore and a new configuration are taken from it too', async (t) => {
  const items = [{ phone: 'p1', command: '{"id":"a"}', sig: 's1' }];
  let version = 7;
  const taken = [];
  const { uplink, client, clock, time, policy } = setup(t, (m, p, b) => {
    if (p === '/telemetry') return { status: 403, body: { configVersion: version, anchorAlarm: { commands: items } } };
    return p === '/configuration' ? { status: 200, body: { ...CONFIG, configVersion: version } } : defaultScript(m, p, b);
  }, { onCommands: (commands) => taken.push(commands) });
  const fetched = () => paths(client).filter((p) => p === 'GET /configuration').length;
  await settle(uplink, clock);
  assert.deepEqual(taken, [items]);
  assert.equal(fetched(), 1);

  version = 8; // a lost phone removed from the boat, say
  for (const minutes of [5, 10]) {
    time.advance(5 * 60 * 1000);
    await settle(uplink, clock);
    assert.deepEqual([fetched(), policy.configVersion, policy.link], [2, 8, LinkState.INACTIVE], `after ${minutes} minutes`);
  }
});

test('commands from ashore in a telemetry answer, at anchorAlarm.commands, go to onCommands in order, a keepalive\'s too; the answer\'s own commands, another queue, never', async (t) => {
  const items = [{ phone: 'p1', command: '{"id":"a"}', sig: 's1' }, { phone: 'p2', command: '{"id":"b"}', sig: 's2' }];
  let answer = served(0, { anchorAlarm: { commands: items }, commands: [{ id: 'website' }] });
  const script = (method, p, body) => (p === '/telemetry' ? answer : defaultScript(method, p, body));
  const taken = [];
  let fails = false;
  const onCommands = (commands) => {
    if (fails) throw new Error('broken');
    taken.push(commands);
  };
  const { uplink, client, clock, time, sample, journal, logs } = setup(t, script, { onCommands });
  const posts = () => client.requests.filter((r) => r.path === '/telemetry');
  await settle(uplink, clock);
  assert.deepEqual(posts().map((r) => r.body.samples.length), [0], 'a keepalive');
  assert.deepEqual(taken, [items]);

  for (const extra of [{ commands: items }, { anchorAlarm: { commands: 'all' } }, { anchorAlarm: [items] }, { anchorAlarm: { commands: [] } }, {}]) {
    answer = served(0, extra);
    time.advance(61 * 1000);
    await settle(uplink, clock);
    assert.deepEqual(taken, [items], JSON.stringify(extra));
  }
  assert.equal(posts().length, 6);

  journal.append(sample(1));
  answer = served(1, { anchorAlarm: { commands: items.slice(1) } });
  time.advance(61 * 1000);
  await settle(uplink, clock);
  assert.deepEqual(taken, [items, items.slice(1)], 'with samples too');
  assert.equal(journal.count, 0);

  fails = true;
  journal.append(sample(2));
  time.advance(61 * 1000);
  await settle(uplink, clock);
  assert.equal(journal.count, 0, 'telemetry goes on');
  assert.ok(logs.includes('telemetry: the commands from ashore could not be taken (broken)'), logs.join('\n'));
});
