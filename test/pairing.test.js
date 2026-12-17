'use strict';

/*
 * Pairing with Saillogger: the answers the plugin reads, the pairing window,
 * the ack and the device key's registration by Collector ID, with a fake
 * client on the test's timers.
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const contract = require('../lib/pairing/contract');
const { PairingWindow, PairingAck, KeyRegistration, newSecret, secretHash, jitter } = require('../lib/pairing/window');

const ID = 'TESTCOLLECTOR1234X';
const OTHER_ID = 'OTHERCOLLECTOR5678Y';
const INSTANCE = '0123456789abcdef0123456789abcdef';
const VERSION = '6.0.0-test';
const SERVER_TIME = 1765000000000;
// The protocol's test vector's device key (device-key.test.js), as Saillogger registers it.
const DEVICE_KEY = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEf8IrSBaAt3k7PaFm3p_euE4IPAMIaghweej6qljyYUVlj3TcfzR3e8ip4NtA2FPdvBJ1hTOkVpx4EFZdhDMcsQ';
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const pending = { status: 200, body: { state: 'pending', serverTime: SERVER_TIME } };
const claimed = (fields = {}) => ({
  status: 200,
  body: { state: 'claimed', serverTime: SERVER_TIME, collectorId: ID, anchorOnly: false, boatName: 'Test Boat', ...fields },
});
const acknowledged = { status: 200, body: { state: 'acknowledged', serverTime: SERVER_TIME } };
const keyRegistered = { status: 200, body: { state: 'acknowledged', serverTime: SERVER_TIME, deviceKey: 'registered' } };

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Moves the test's clock on by `ms`, `step` at a time, letting each answer arrive. */
async function advance(t, ms, step = 100) {
  for (let done = 0; done < ms; done += step) {
    t.mock.timers.tick(Math.min(step, ms - done));
    await settle();
  }
}

/** Clients that answer with `answer(method, path, body)`, and record what they were asked and when. */
function fakeClients(answer) {
  const made = [];
  const closedAnswer = () => ({ status: 0, body: null, headers: {} });
  const create = (secret) => {
    const client = {
      secret,
      calls: [],
      closed: false,
      get: (path) => client.request('GET', path),
      post: (path, body) => client.request('POST', path, body),
      async request(method, path, body) {
        if (client.closed) return closedAnswer();
        client.calls.push({ method, path, body, at: Date.now() });
        const result = await answer(method, path, body);
        return client.closed ? closedAnswer() : { body: null, headers: {}, ...result };
      },
      close() {
        client.closed = true;
      },
    };
    made.push(client);
    return client;
  };
  return { made, create };
}

/** A pairing window on the test's timers, its clients answering with `answer`. */
function pairingWindow(t, answer, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const clients = fakeClients(answer);
  const seen = { claims: [], changes: 0, lines: [] };
  const w = new PairingWindow({
    request: { instanceId: INSTANCE, agentVersion: VERSION, platform: 'Test platform' },
    createClient: clients.create,
    onClaimed: (claim, secret) => seen.claims.push({ claim, secret }),
    onChange: () => {
      seen.changes += 1;
    },
    log: (line) => seen.lines.push(line),
    now: () => Date.now(),
    random: () => 0.5,
    ...options,
  });
  t.after(() => w.stop());
  return { w, clients, seen };
}

const timesOf = (client) => client.calls.map((c) => c.at);
const gapsOf = (times) => times.slice(1).map((at, i) => at - times[i]);

test('the secret is 32 random bytes in base64url; the request carries the SHA-256 of its text', () => {
  const secret = newSecret(() => Buffer.alloc(32, 1));
  assert.equal(secret, 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE');
  assert.equal(secretHash('abc'), 'ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0');
  assert.equal(secretHash(secret), crypto.createHash('sha256').update(Buffer.from(secret, 'utf8')).digest('base64url'));
  const fresh = newSecret();
  assert.match(fresh, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(fresh, 'base64url').length, 32);
  assert.notEqual(newSecret(), fresh);
});

test('an answer counts only when it is the service\'s: a state and a numeric serverTime', () => {
  assert.equal(contract.isPairingAnswer(pending.body), true);
  for (const body of [
    null, 'pending', [], {}, { state: 'pending' }, { serverTime: SERVER_TIME }, { state: 1, serverTime: SERVER_TIME },
    { state: 'pending', serverTime: String(SERVER_TIME) }, { state: 'pending', serverTime: Infinity },
  ]) {
    assert.equal(contract.isPairingAnswer(body), false, String(JSON.stringify(body)));
  }
});

test('a claim gives the Collector ID, the anchor-only flag and the boat\'s name as a label that is never the ID', () => {
  assert.deepEqual(contract.claimFrom(claimed().body), { collectorId: ID, anchorOnly: false, label: 'Test Boat' });
  assert.deepEqual(contract.claimFrom(claimed({ collectorId: ` ${ID} `, anchorOnly: true, boatName: null }).body),
    { collectorId: ID, anchorOnly: true, label: null });
  assert.equal(contract.claimFrom(claimed({ boatName: ID }).body).label, null);
  assert.equal(contract.claimFrom(claimed({ boatName: `Boat ${ID.toLowerCase()}` }).body).label, null);
  assert.equal(contract.claimFrom(claimed({ boatName: ' Test\n\tBoat\u0007 ' }).body).label, 'Test Boat');
  assert.equal(contract.claimFrom(claimed({ boatName: '   ' }).body).label, null);
  assert.equal(contract.claimFrom(claimed({ boatName: 'x'.repeat(300) }).body).label.length, 100);
  assert.equal(contract.claimFrom(claimed({ boatName: `${'x'.repeat(95)} ${ID}` }).body).label, null, 'the ID past the cut too');
  assert.equal(contract.boatLabel(`${'x'.repeat(95)} ${ID}`, ID), null);
  assert.equal(contract.boatLabel(`${'x'.repeat(95)} ${ID}`, OTHER_ID), `${'x'.repeat(95)} ${ID.slice(0, 4)}`);
  assert.equal(contract.claimFrom(claimed({ boatName: undefined }).body).label, null);
  assert.equal(contract.claimFrom(claimed({ boatName: 7 }).body).label, null);
  for (const body of [
    pending.body,
    claimed({ collectorId: 'short' }).body,
    claimed({ collectorId: 'not an id' }).body,
    claimed({ collectorId: undefined }).body,
    claimed({ anchorOnly: undefined }).body,
    claimed({ anchorOnly: 'false' }).body,
    claimed({ serverTime: undefined }).body,
  ]) {
    assert.equal(contract.claimFrom(body), null, JSON.stringify(body));
  }
});

test('only a 410 whose body is exactly {"error":"unlinked"} ends the pairing', () => {
  assert.equal(contract.isUnlinked(410, { error: 'unlinked' }), true);
  assert.equal(contract.isUnlinked(410, { error: 'unlinked', detail: 'more' }), false);
  assert.equal(contract.isUnlinked(410, { error: 'gone' }), false);
  assert.equal(contract.isUnlinked(410, null), false);
  assert.equal(contract.isUnlinked(410, ['unlinked']), false);
  assert.equal(contract.isUnlinked(404, { error: 'unlinked' }), false);
  assert.equal(contract.isUnlinked(200, { error: 'unlinked' }), false);
});

test('the configuration\'s anchor-only flag: true, false, or not said', () => {
  assert.equal(contract.anchorOnlyOf({ anchorOnly: true }), true);
  assert.equal(contract.anchorOnlyOf({ anchorOnly: false }), false);
  assert.equal(contract.anchorOnlyOf({}), null);
  assert.equal(contract.anchorOnlyOf({ anchorOnly: 'true' }), null);
  assert.equal(contract.anchorOnlyOf(null), null);
});

test('the time between polls varies by up to 20 % either way', () => {
  assert.equal(jitter(3000, 0), 2400);
  assert.equal(jitter(3000, 0.5), 3000);
  assert.equal(jitter(3000, 1), 3600);
  assert.equal(jitter(3000, NaN), 3000);
});

test('the first read opens a window with a new secret; reads during it give the same request', async (t) => {
  const { w, clients, seen } = pairingWindow(t, () => pending);
  assert.equal(w.isOpen, false);
  assert.equal(w.expiresInMs, null);
  const first = w.read();
  assert.equal(w.isOpen, true);
  assert.equal(seen.changes, 1);
  assert.equal(clients.made.length, 1);
  const { secret } = clients.made[0];
  assert.deepEqual(first, {
    request: { v: 1, instanceId: INSTANCE, secretHash: secretHash(secret), agentVersion: VERSION, platform: 'Test platform' },
    expiresInMs: 10 * MINUTE,
  });
  assert.equal(JSON.stringify(first).includes(secret), false, 'the request does not carry the secret');
  await advance(t, 5 * SECOND);
  const second = w.read();
  assert.deepEqual(second, { request: first.request, expiresInMs: 10 * MINUTE - 5 * SECOND });
  assert.equal(clients.made.length, 1);
  assert.equal(seen.lines.some((line) => line.includes(secret)), false, 'nothing logged holds the secret');
});

test('while the window is open, the plugin asks every 3 s for two minutes, then every 10 s, until it ends', async (t) => {
  const { w, clients, seen } = pairingWindow(t, () => pending);
  w.read();
  await advance(t, 11 * MINUTE);
  const [client] = clients.made;
  assert.ok(client.calls.every((c) => c.method === 'POST' && c.path === '/pairing' && c.body === undefined), 'a POST without a body');
  const times = timesOf(client);
  assert.equal(times[0], 3 * SECOND);
  const gaps = gapsOf(times);
  assert.deepEqual(gaps.slice(0, 39), Array(39).fill(3 * SECOND));
  assert.equal(times[39], 2 * MINUTE);
  assert.deepEqual(gaps.slice(39), Array(47).fill(10 * SECOND));
  assert.ok(times.at(-1) < 10 * MINUTE);
  assert.equal(w.isOpen, false);
  assert.equal(seen.changes, 2, 'opened, then ended');
  assert.deepEqual(seen.lines, ['pairing: window open', 'pairing: window ended without a claim'], 'a pending answer is no failure');
  assert.equal(client.closed, true);
});

test('a window that ends without a claim keeps nothing of its secret; the next read opens another', async (t) => {
  const { w, clients } = pairingWindow(t, () => pending);
  const first = w.read();
  await advance(t, 10 * MINUTE);
  assert.equal(w.isOpen, false);
  const polls = clients.made[0].calls.length;
  await advance(t, MINUTE, SECOND);
  assert.equal(clients.made[0].calls.length, polls, 'the old request is not asked about again');
  assert.equal(JSON.stringify(w).includes(clients.made[0].secret), false);
  const second = w.read();
  assert.notEqual(second.request.secretHash, first.request.secretHash);
  assert.equal(clients.made.length, 2);
  assert.notEqual(clients.made[1].secret, clients.made[0].secret);
  await advance(t, 5 * SECOND);
  assert.equal(clients.made[0].calls.length, polls);
  assert.ok(clients.made[1].calls.length > 0);
});

test('a claim ends the window and goes to onClaimed with the secret', async (t) => {
  let n = 0;
  const { w, clients, seen } = pairingWindow(t, () => {
    n += 1;
    return n < 3 ? pending : claimed({ anchorOnly: true });
  });
  w.read();
  await advance(t, 10 * SECOND);
  assert.equal(seen.claims.length, 1);
  assert.deepEqual(seen.claims[0].claim, { collectorId: ID, anchorOnly: true, label: 'Test Boat' });
  assert.equal(seen.claims[0].secret, clients.made[0].secret);
  assert.equal(w.isOpen, false);
  assert.equal(clients.made[0].closed, true);
  await advance(t, MINUTE, SECOND);
  assert.equal(clients.made[0].calls.length, 3);
  assert.equal(seen.claims.length, 1);
  assert.equal(seen.lines.some((line) => line.includes(ID) || line.includes(clients.made[0].secret)), false);
});

test('lost answers are asked again, the claim among them', async (t) => {
  const answers = [
    pending,
    { status: 0 },
    { status: 502 },
    { status: 200, body: '<html>' },
    { status: 200, body: { ok: true } },
    { status: 0 }, // the claim, lost on the way
    claimed(),
  ];
  const { w, clients, seen } = pairingWindow(t, () => answers.shift() || pending);
  w.read();
  await advance(t, 2 * MINUTE);
  assert.equal(seen.claims.length, 1);
  assert.equal(clients.made[0].calls.length, 7);
  assert.equal(w.isOpen, false);
});

test('failures back off, up to a minute, inside the window', async (t) => {
  const { w, clients } = pairingWindow(t, () => ({ status: 503 }));
  w.read();
  await advance(t, 10 * MINUTE, SECOND);
  const gaps = gapsOf(timesOf(clients.made[0]));
  assert.deepEqual(gaps.slice(0, 7), [3, 6, 12, 24, 48, 60, 60].map((s) => s * SECOND));
  assert.ok(gaps.every((gap) => gap <= MINUTE));
  assert.equal(w.isOpen, false);
});

test('an answer ends the backoff', async (t) => {
  const answers = [{ status: 503 }, { status: 503 }, { status: 503 }];
  const { w, clients } = pairingWindow(t, () => answers.shift() || pending);
  w.read();
  await advance(t, MINUTE);
  const gaps = gapsOf(timesOf(clients.made[0]));
  assert.deepEqual(gaps.slice(0, 5), [3, 6, 12, 3, 3].map((s) => s * SECOND));
});

test('a 429 waits as long as Retry-After asks, and backs off without it', async (t) => {
  const answers = [
    { status: 429, headers: { 'retry-after': '45' } },
    { status: 429, headers: {} },
    { status: 429, headers: { 'retry-after': '1' } },
  ];
  const { w, clients } = pairingWindow(t, () => answers.shift() || pending);
  w.read();
  await advance(t, MINUTE + 5 * SECOND);
  assert.deepEqual(timesOf(clients.made[0]).slice(0, 5), [3, 48, 54, 57, 60].map((s) => s * SECOND));
});

test('a Retry-After that outlasts its window holds the next window\'s first poll', async (t) => {
  const answers = [{ status: 429, headers: { 'retry-after': '900' } }];
  const { w, clients } = pairingWindow(t, () => answers.shift() || pending);
  w.read();
  await advance(t, 10 * MINUTE, SECOND);
  assert.equal(w.isOpen, false);
  assert.deepEqual(timesOf(clients.made[0]), [3 * SECOND], 'nothing more is asked in that window');
  w.read();
  await advance(t, 10 * MINUTE, SECOND);
  assert.deepEqual(timesOf(clients.made[1]).slice(0, 2), [15 * MINUTE + 3 * SECOND, 15 * MINUTE + 13 * SECOND], 'from 900 s after the 429');
  assert.equal(w.isOpen, false);
  w.read();
  await advance(t, 5 * SECOND);
  assert.deepEqual(timesOf(clients.made[2]), [20 * MINUTE + 3 * SECOND], 'once it has passed, a window asks at once');
});

test('a claim the plugin cannot use is not taken; it keeps asking', async (t) => {
  const answers = [
    claimed({ collectorId: 'no' }),
    claimed({ anchorOnly: null }),
    { status: 200, body: { state: 'something-else', serverTime: SERVER_TIME } },
  ];
  const { w, clients, seen } = pairingWindow(t, () => answers.shift() || pending);
  w.read();
  await advance(t, MINUTE);
  assert.equal(seen.claims.length, 0);
  assert.equal(w.isOpen, true);
  assert.ok(clients.made[0].calls.length > 3);
});

test('at most three windows open in any hour; a read then says when the next may', async (t) => {
  const { w, clients } = pairingWindow(t, () => pending);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(w.read().request);
    await advance(t, 10 * MINUTE, SECOND);
  }
  assert.deepEqual(w.read(), { retryAfterMs: 30 * MINUTE });
  assert.equal(w.isOpen, false);
  assert.equal(clients.made.length, 3);
  const polls = clients.made.map((c) => c.calls.length);
  await advance(t, 30 * MINUTE - SECOND, MINUTE);
  assert.deepEqual(w.read(), { retryAfterMs: SECOND });
  assert.deepEqual(clients.made.map((c) => c.calls.length), polls, 'nothing is asked while no window is open');
  await advance(t, SECOND);
  assert.ok(w.read().request, 'an hour after the first window opened, another may');
  assert.equal(clients.made.length, 4);
});

test('stopping ends the window: nothing more is asked', async (t) => {
  const { w, clients, seen } = pairingWindow(t, () => pending);
  w.read();
  await advance(t, 10 * SECOND);
  const polls = clients.made[0].calls.length;
  w.stop();
  assert.equal(w.isOpen, false);
  assert.equal(clients.made[0].closed, true);
  await advance(t, MINUTE, SECOND);
  assert.equal(clients.made[0].calls.length, polls);
  assert.equal(seen.claims.length, 0);
});

test('a claim that arrives after the window ended is not used', async (t) => {
  let release = null;
  const { w, clients, seen } = pairingWindow(t, () => new Promise((resolve) => {
    release = () => resolve(claimed());
  }), { timing: { windowMs: 10 * SECOND } });
  w.read();
  await advance(t, 3 * SECOND); // the first poll is out, and never answered in time
  assert.equal(clients.made[0].calls.length, 1);
  await advance(t, 10 * SECOND);
  assert.equal(w.isOpen, false);
  release();
  await settle();
  assert.equal(seen.claims.length, 0);
});

/** An ack on the test's timers, its client answering with `answer`. */
function pairingAck(t, answer, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const client = fakeClients(answer).create('the secret');
  const lines = [];
  const ack = new PairingAck({
    client,
    body: contract.deviceKeyBody({ deviceKey: DEVICE_KEY }),
    log: (line) => lines.push(line),
    now: () => Date.now(),
    random: () => 0.5,
    ...options,
  });
  t.after(() => ack.stop());
  return { ack, client, lines };
}

test('the ack goes once, with the device key', async (t) => {
  const done = [];
  const { ack, client, lines } = pairingAck(t, () => acknowledged, { onDone: (registered) => done.push(registered) });
  ack.start();
  await settle();
  assert.deepEqual(client.calls.map(({ method, path, body }) => ({ method, path, body })),
    [{ method: 'POST', path: '/pairing/ack', body: { kind: 'plugin', deviceKey: DEVICE_KEY } }]);
  assert.equal(ack.done, true);
  assert.equal(ack.running, false);
  assert.equal(client.closed, true);
  assert.equal(ack.registered, false, 'an answer without deviceKey leaves the key to be registered by Collector ID');
  assert.deepEqual(done, [false]);
  assert.deepEqual(lines, ['pairing: acknowledged']);
});

test('an ack answered with "deviceKey": "registered" registered the key; any other value did not', async (t) => {
  const done = [];
  const { ack, lines } = pairingAck(t, () => keyRegistered, { onDone: (registered) => done.push(registered) });
  ack.start();
  await settle();
  assert.equal(ack.registered, true);
  assert.deepEqual(done, [true]);
  assert.deepEqual(lines, ['pairing: acknowledged, and the device key registered']);
  for (const deviceKey of ['Registered', true, null, { state: 'registered' }]) {
    assert.equal(contract.ackRegistered({ state: 'acknowledged', serverTime: SERVER_TIME, deviceKey }), false, String(deviceKey));
  }
});

test('an ack resumed after a restart is tried until its deadline, then given up', async (t) => {
  const done = [];
  const { ack, client, lines } = pairingAck(t, () => ({ status: 503 }), { until: 5 * MINUTE, onDone: (registered) => done.push(registered) });
  ack.start();
  await settle();
  await advance(t, HOUR, SECOND);
  assert.deepEqual(timesOf(client), [0, 10, 30, 70, 150].map((s) => s * SECOND), 'the next, at 310 s, would be past the deadline');
  assert.equal(ack.running, false);
  assert.deepEqual(done, [false]);
  assert.match(lines.at(-1), /no more tries/);
});

test('an ack that fails is tried again with backoff for an hour, then given up', async (t) => {
  const { ack, client, lines } = pairingAck(t, () => ({ status: 503 }));
  ack.start();
  await settle();
  await advance(t, 2 * HOUR, SECOND);
  const times = timesOf(client);
  assert.deepEqual(times.slice(0, 7), [0, 10, 30, 70, 150, 310, 610].map((s) => s * SECOND));
  assert.deepEqual(gapsOf(times.slice(6)), Array(times.length - 7).fill(5 * MINUTE));
  assert.ok(times.at(-1) <= HOUR);
  assert.ok(times.at(-1) + 5 * MINUTE > HOUR);
  assert.equal(ack.running, false);
  assert.equal(ack.done, false);
  assert.match(lines.at(-1), /no more tries/);
});

test('a change of the system clock does not move the end of the ack\'s tries', async (t) => {
  let mono = 0;
  const { ack, client } = pairingAck(t, () => ({ status: 503 }), { until: SERVER_TIME + 5 * MINUTE, now: () => mono });
  t.mock.timers.setTime(SERVER_TIME);
  ack.start();
  await settle();
  t.mock.timers.setTime(SERVER_TIME + 24 * HOUR); // the system clock is set a day on
  for (let done = 0; done < HOUR; done += SECOND) {
    mono += SECOND;
    t.mock.timers.tick(SECOND);
    await settle();
  }
  assert.equal(client.calls.length, 5, 'at 0, 10, 30, 70 and 150 s, as without the change');
  assert.equal(ack.running, false);
});

test('the ack honours Retry-After, and a 200 without the service\'s answer is tried again', async (t) => {
  const answers = [{ status: 429, headers: { 'retry-after': '120' } }, { status: 200, body: { ok: true } }, acknowledged];
  const { ack, client } = pairingAck(t, () => answers.shift());
  ack.start();
  await settle();
  await advance(t, 3 * MINUTE, SECOND);
  assert.deepEqual(timesOf(client), [0, 120, 140].map((s) => s * SECOND));
  assert.equal(ack.done, true);
});

test('a Retry-After of nothing at all still waits the backoff', async (t) => {
  const answers = [{ status: 429, headers: { 'retry-after': '0' } }, { status: 429, headers: { 'retry-after': '0' } }, acknowledged];
  const { ack, client } = pairingAck(t, () => answers.shift());
  ack.start();
  await settle();
  await advance(t, MINUTE, SECOND);
  assert.deepEqual(timesOf(client), [0, 10, 30].map((s) => s * SECOND));
  assert.equal(ack.done, true);
});

test('stopping the ack ends its tries, and it is never done', async (t) => {
  const { ack, client } = pairingAck(t, () => ({ status: 0 }));
  ack.start();
  await settle();
  await advance(t, 15 * SECOND, SECOND);
  assert.equal(client.calls.length, 2);
  ack.stop();
  await advance(t, 10 * MINUTE, SECOND);
  assert.equal(client.calls.length, 2);
  assert.equal(ack.running, false);
  assert.equal(ack.done, false);
});

/** A registration by Collector ID on the test's timers, its client answering with `answer`. */
function keyRegistration(t, answer) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const client = fakeClients(answer).create(ID);
  const lines = [];
  const outcomes = [];
  const registration = new KeyRegistration({
    client,
    body: contract.deviceKeyBody({ deviceKey: DEVICE_KEY }),
    onDone: (outcome) => outcomes.push(outcome),
    log: (line) => lines.push(line),
    random: () => 0.5,
  });
  t.after(() => registration.stop());
  return { registration, client, lines, outcomes };
}

const registered = { status: 200, body: { state: 'registered', keyId: 'ilw8v6wwvf67VvRcLS_eZkdmxHLv6_xiqExBJ9mlETs', serverTime: SERVER_TIME } };

test('the device key is registered by Collector ID once, with its body', async (t) => {
  const { registration, client, lines, outcomes } = keyRegistration(t, () => registered);
  registration.start();
  await settle();
  assert.deepEqual(client.calls.map(({ method, path, body }) => ({ method, path, body })),
    [{ method: 'POST', path: '/device-key', body: { kind: 'plugin', deviceKey: DEVICE_KEY } }]);
  assert.deepEqual(outcomes, ['registered']);
  assert.equal(registration.running, false);
  assert.equal(client.closed, true);
  assert.deepEqual(lines, ['device key: registered with Saillogger']);
});

test('any 409 refuses the key for good, pairing_required as much as key_registered', async (t) => {
  const { registration, client, lines, outcomes } = keyRegistration(t, () => ({ status: 409, body: { error: 'pairing_required' } }));
  registration.start();
  await settle();
  await advance(t, 10 * MINUTE, SECOND);
  assert.deepEqual(timesOf(client), [0]);
  assert.deepEqual(outcomes, ['refused']);
  assert.equal(registration.running, false);
  assert.deepEqual(lines, ['device key: Saillogger refused it (HTTP 409), so it is not offered again; pair the plugin again from the Anchor Alarm App']);
});

test('a 409 without Saillogger\'s error, such as a proxy\'s, is tried again', async (t) => {
  const bodies = [null, '<html>Conflict</html>', { message: 'conflict' }];
  const { registration, client, outcomes } = keyRegistration(t, () => (bodies.length > 0 ? { status: 409, body: bodies.shift() } : registered));
  registration.start();
  await settle();
  await advance(t, 10 * MINUTE, SECOND);
  assert.equal(timesOf(client).length, 4);
  assert.deepEqual(outcomes, ['registered']);
});

test('a registration that fails is tried again with backoff, up to an hour apart, until it is answered', async (t) => {
  let failing = true;
  const { registration, client, outcomes } = keyRegistration(t, () => (failing ? { status: 503 } : registered));
  registration.start();
  await settle();
  await advance(t, 5 * HOUR, 10 * SECOND);
  assert.deepEqual(gapsOf(timesOf(client)).slice(0, 9), [30, 60, 120, 240, 480, 960, 1920, 3600, 3600].map((s) => s * SECOND));
  assert.deepEqual(outcomes, []);
  failing = false;
  await advance(t, HOUR, 10 * SECOND);
  assert.deepEqual(outcomes, ['registered']);
});

test('a registration honours Retry-After, and stopping it ends its tries', async (t) => {
  const { registration, client, outcomes } = keyRegistration(t, () => ({ status: 429, headers: { 'retry-after': '300' } }));
  registration.start();
  await settle();
  await advance(t, 6 * MINUTE, SECOND);
  assert.deepEqual(timesOf(client), [0, 300].map((s) => s * SECOND));
  registration.stop();
  await advance(t, HOUR, 10 * SECOND);
  assert.equal(client.calls.length, 2);
  assert.deepEqual(outcomes, []);
});
