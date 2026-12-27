'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { EventUplink, eventQueue, GAP_MS, RETRY_FIRST_MS, RETRY_MAX_MS, HALT_MS, REFUSALS } = require('../lib/uplink/events');
const constants = require('../lib/constants');
const { controlledClock, BASE } = require('./helpers/fakes');
const { tmpdir } = require('./helpers/tmp');

/** A client that answers POST /events from `script(events, n)` and records every request. */
function scriptedClient(script) {
  const client = { requests: [] };
  client.post = async (p, body) => {
    client.requests.push({ path: p, body: JSON.parse(JSON.stringify(body)) });
    return { body: null, ...(script(body.events, client.requests.length) || ok(body.events.length)) };
  };
  return client;
}

/** The service's answer to a batch of calls. */
const ok = (accepted = 1, rejected = []) => ({ status: 200, body: { accepted, rejected, serverTime: 1765000000000 } });

function setup(t, script = (events) => ok(events.length), { dir = path.join(tmpdir(t), 'events'), start } = {}) {
  const { clock, time } = controlledClock(start);
  const queue = eventQueue({ dir, now: () => clock.monoNow(), fsync: false });
  const client = scriptedClient(script);
  const uplink = new EventUplink({ client, queue, clock, random: () => 0.5 });
  return { clock, time, queue, client, uplink, dir };
}

let serial = 0;
function call(extra = {}) {
  serial += 1;
  return { type: 'dsc', id: `call-${serial}`, t: BASE + serial, source: 'nmea0183', format: 'distressAlert', category: 'distress', mmsi: '222333444', raw: '$CDDSC,...', ...extra };
}

const ids = (request) => request.body.events.map((e) => e.id);

test('a call goes at once, in an event of its own, and leaves the queue on a 200', async (t) => {
  const { uplink, client, queue } = setup(t);
  assert.ok((await uplink.step()).idleUntil, 'nothing to send, nothing sent');
  const event = call();
  uplink.add(event, 1000);
  await uplink.step();
  assert.deepEqual(client.requests, [{ path: '/events', body: { events: [event] } }]);
  assert.equal(queue.count, 0);
  assert.equal(uplink.stats.sent, 1);
});

test('no answer keeps the call, and the resend carries the same id', async (t) => {
  let answer = { status: 0 };
  const { uplink, client, queue, time } = setup(t, () => answer);
  uplink.add(call(), 1000);
  await uplink.step();
  assert.equal(queue.count, 1);
  assert.ok((await uplink.step()).idleUntil > 0, 'it waits before trying again');
  assert.equal(client.requests.length, 1);
  answer = undefined; // a 200 from now on
  time.advance(RETRY_FIRST_MS);
  await uplink.step();
  assert.deepEqual(client.requests[1].body, client.requests[0].body);
  assert.equal(queue.count, 0);
});

test('server trouble keeps the calls, retried with a growing backoff', async (t) => {
  let failing = 4;
  const { uplink, client, queue, time, clock } = setup(t, () => (failing-- > 0 ? { status: 503 } : ok()));
  uplink.add(call(), 1000);
  uplink.add(call(), 1000);
  const waits = [];
  for (let i = 0; i < 5; i++) {
    const before = clock.monoNow();
    await uplink.step();
    let { idleUntil } = await uplink.step();
    if (idleUntil === Infinity) break;
    waits.push(idleUntil - before);
    time.advance(idleUntil - before);
  }
  assert.deepEqual(waits, [10, 20, 40, 80].map((s) => s * 1000));
  assert.equal(queue.count, 0, 'then delivered');
  assert.equal(new Set(client.requests.map((r) => JSON.stringify(r.body))).size, 1, 'the same calls every time');
});

for (const status of [401, 404]) {
  test(`a ${status} keeps the calls, and they are tried again in an hour`, async (t) => {
    let answer = { status };
    const { uplink, client, queue, time } = setup(t, () => answer);
    uplink.add(call(), 1000);
    await uplink.step();
    assert.equal(queue.count, 1);
    time.advance(HALT_MS - 1);
    await uplink.step();
    assert.equal(client.requests.length, 1);
    answer = undefined;
    time.advance(1);
    await uplink.step();
    assert.equal(client.requests.length, 2);
    assert.equal(queue.count, 0);
  });
}

test('a 403 or a 429 keeps the calls, retried with the backoff', async (t) => {
  const answers = [{ status: 403 }, { status: 429 }];
  const { uplink, client, queue, time } = setup(t, () => answers.shift());
  uplink.add(call(), 1000);
  await uplink.step();
  time.advance(RETRY_FIRST_MS);
  await uplink.step();
  assert.equal(queue.count, 1);
  time.advance(2 * RETRY_FIRST_MS);
  await uplink.step();
  assert.equal(client.requests.length, 3);
  assert.equal(queue.count, 0);
});

test('a 2xx without the service\'s answer keeps the calls, retried with the backoff', async (t) => {
  const answers = [{ status: 200, body: null }, { status: 200, body: { rejected: [] } }, { status: 204 }, { status: 201, body: ok().body }];
  const { uplink, client, queue, time } = setup(t, (events) => answers.shift() || ok(events.length));
  const sent = call();
  uplink.add(sent, 1000);
  await uplink.step();
  // At random 0.5 the waits are exactly 10, 20, 40 and 80 s.
  for (const wait of [10, 20, 40, 80].map((s) => s * 1000)) {
    const before = client.requests.length;
    time.advance(wait - 1);
    await uplink.step();
    assert.equal(client.requests.length, before, `not before ${wait} ms`);
    time.advance(1);
    await uplink.step();
    assert.equal(client.requests.length, before + 1, `at ${wait} ms`);
  }
  assert.equal(client.requests.length, 5);
  assert.equal(queue.count, 0, 'delivered on the fifth, the service\'s 200');
  assert.equal(uplink.stats.sent, 1);
  assert.ok(client.requests.every((r) => r.body.events[0].id === sent.id), 'the same call each time');
});

test('a 413 splits the batch until the calls go, in order', async (t) => {
  const { uplink, client, queue, time } = setup(t, (events) => (events.length > 2 ? { status: 413 } : ok()));
  const calls = Array.from({ length: 5 }, () => call());
  for (const c of calls) uplink.add(c, 1000);
  for (let i = 0; i < 10 && queue.count > 0; i++) {
    time.advance(GAP_MS);
    await uplink.step();
  }
  assert.deepEqual(client.requests.map((r) => r.body.events.length), [5, 2, 3, 1, 2]);
  assert.deepEqual(client.requests.filter((r) => r.body.events.length <= 2).flatMap(ids), calls.map((c) => c.id));
});

test('a 200 clears the batch, and the calls it lists as rejected are counted', async (t) => {
  const { uplink, queue } = setup(t, () => ok(1, [{ index: 1, reason: 'bad call' }]));
  uplink.add(call(), 1000);
  uplink.add(call(), 1000);
  uplink.add(call(), 1000);
  await uplink.step();
  assert.equal(queue.count, 0);
  assert.equal(uplink.stats.sent, 3);
  assert.equal(uplink.stats.rejected, 1);
});

test('a call refused on its own, again and again, is dropped and the rest follow', async (t) => {
  const { uplink, client, queue, time } = setup(t, (events) => (events.some((e) => e.poison) ? { status: 400 } : ok()));
  uplink.add(call({ poison: true }), 1000);
  uplink.add(call(), 1000);
  uplink.add(call(), 1000);
  for (let i = 0; i < 20 && queue.count > 0; i++) {
    time.advance(60 * 1000);
    await uplink.step();
  }
  assert.equal(queue.count, 0);
  assert.equal(uplink.stats.dropped, 1);
  assert.equal(client.requests.filter((r) => r.body.events.length === 1 && r.body.events[0].poison).length, REFUSALS);
  assert.equal(uplink.stats.sent, 2);
});

test('calls waiting survive a restart, and go with the same ids', async (t) => {
  const first = setup(t, () => ({ status: 0 }));
  const calls = [call(), call()];
  for (const c of calls) first.uplink.add(c, 1000);
  await first.uplink.step();
  assert.equal(first.queue.count, 2);

  const second = setup(t, (events) => ok(events.length), { dir: first.dir });
  assert.equal(second.queue.count, 2);
  await second.uplink.step();
  assert.deepEqual(ids(second.client.requests[0]), calls.map((c) => c.id));
  assert.equal(second.queue.count, 0);
});

test('stopped while a request is out: the calls stay queued, for the next run', async (t) => {
  let uplink;
  const s = setup(t, () => {
    uplink.stop();
    return ok();
  });
  uplink = s.uplink;
  uplink.add(call(), 1000);
  await uplink.step();
  assert.equal(s.queue.count, 1);
});

test('the queue is bounded, the oldest calls giving way first', (t) => {
  const { queue } = setup(t);
  const raw = `$CDDSC,${'0'.repeat(400)}`;
  for (let i = 0; i < 3000; i++) queue.append(call({ raw }));
  assert.ok(queue.bytes <= constants.EVENT_QUEUE_BYTES, `${queue.bytes} bytes`);
  assert.ok(queue.count < 3000 && queue.count > 1000, `${queue.count} calls`);
  assert.equal(queue.evicted + queue.count, 3000);
  const oldest = queue.peek(1).samples[0].id;
  assert.equal(Number(oldest.slice(5)), serial - queue.count + 1, 'the newest are kept');
});

test('a call received before the clock was set gets its time once the clock is', async (t) => {
  const { uplink, client, time } = setup(t, (events, n) => (n === 1 ? { status: 0 } : ok()), { start: Date.UTC(1970, 0, 1) });
  const untimed = call();
  delete untimed.t;
  time.mono = 5000;
  uplink.add(untimed, 2000); // received 3 s ago, by the monotonic clock
  await uplink.step();
  assert.equal('t' in client.requests[0].body.events[0], false, 'no time yet: sent without one');
  time.system = BASE; // the GPS time arrives
  time.advance(RETRY_FIRST_MS);
  await uplink.step();
  assert.equal(client.requests[1].body.events[0].t, BASE - 3000, '3 s before the clock was set');
  assert.equal(client.requests[1].body.events[0].id, untimed.id);
});

test('a running loop sends a call the moment it is added, and stops when told', async (t) => {
  const { uplink, client } = setup(t);
  uplink.start();
  uplink.add(call(), 1000);
  for (let i = 0; i < 100 && client.requests.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(client.requests.length, 1);
  await uplink.stop();
  assert.equal(uplink.running, false);
});
