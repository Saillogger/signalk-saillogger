'use strict';

/*
 * The mDNS responder (lib/local/mdns.js) on a fake socket and a fake clock:
 * what it sends, and when, for what it receives. Nothing goes on the
 * network.
 */

const test = require('node:test');
const assert = require('node:assert');
const packet = require('../lib/local/dns-packet');
const { MdnsResponder, instanceLabel, hostLabel, DEFAULTS } = require('../lib/local/mdns');
const { FakeSocket, FakeClock, settle, errno, FIXTURES } = require('./helpers/mdns');

const { TYPE } = packet;
const ID = '0a1b2c3d4e5f60718293a4b5c6d7e8f9';
const SERVICE = ['_saillogger', '_tcp', 'local'];
const INSTANCE = ['Saillogger on Test Boat', ...SERVICE];
const HOST = ['saillogger-0a1b2c3d', 'local'];
const ETH0 = Object.freeze({ name: 'eth0', address: '192.168.77.10', family: 'IPv4', prefix: 24 });
const WLAN0 = Object.freeze({ name: 'wlan0', address: '10.11.12.13', family: 'IPv4', prefix: 24 });
const PEER = '192.168.77.20'; // a phone on eth0's network
const OTHER = '192.168.77.30'; // another device there

const TYPE_NAMES = Object.fromEntries(Object.entries(TYPE).map(([name, value]) => [value, name]));

/** A record in one line: name, type, TTL, cache-flush, data. */
function brief(r) {
  let data = r.data;
  if (r.type === TYPE.PTR) data = packet.nameText(r.data);
  else if (r.type === TYPE.SRV) data = `${r.data.port} ${packet.nameText(r.data.target)}`;
  else if (r.type === TYPE.TXT) data = r.data.join(' ');
  else if (r.type === TYPE.NSEC) data = r.data.types.map((type) => TYPE_NAMES[type]).join(',');
  return `${packet.nameText(r.name)} ${TYPE_NAMES[r.type]} ${r.ttl}${r.flush ? ' flush' : ''} ${data}`;
}

const PTR = '_saillogger._tcp.local PTR 4500 Saillogger on Test Boat._saillogger._tcp.local';
const SRV = 'Saillogger on Test Boat._saillogger._tcp.local SRV 120 flush 27853 saillogger-0a1b2c3d.local';
const TXT = (paired = 0, watch = '') => `Saillogger on Test Boat._saillogger._tcp.local TXT 4500 flush txtvers=1 id=${ID} paired=${paired} dev=plugin${watch}`;
const A = (address = ETH0.address) => `saillogger-0a1b2c3d.local A 120 flush ${address}`;
const HOST_NSEC = 'saillogger-0a1b2c3d.local NSEC 120 flush A';

const query = (questions, fields = {}) => ({ id: 0, flags: 0, questions, ...fields });
const ask = (name, type, fields = {}) => query([{ name, type, qu: Boolean(fields.qu) }], fields);

/** A probe from another device for the instance name, its TXT record with `id`. */
const probeFor = (id) => query([{ name: INSTANCE, type: TYPE.ANY }], {
  authorities: [
    { name: INSTANCE, type: TYPE.SRV, ttl: 120, flush: true, data: { priority: 0, weight: 0, port: 27853, target: ['other-device', 'local'] } },
    { name: INSTANCE, type: TYPE.TXT, ttl: 4500, flush: true, data: ['txtvers=1', `id=${id}`, 'paired=0'] },
  ],
});

/**
 * A responder on fakes, stopped when the test ends: { mdns, socket, clock,
 * lines, changes, setInterfaces }. `sockets` are handed out in turn. It
 * announces its records twice and no more, unless `repeats`.
 */
function responder(t, {
  interfaces = [ETH0], vesselName = 'Test Boat', paired = false, watch = null, sockets = [new FakeSocket()], createSocket,
  random = () => 0, platform = 'linux', timing = {}, repeats = false,
} = {}) {
  const clock = new FakeClock();
  const lines = [];
  const changes = [];
  let current = interfaces;
  let made = 0;
  const mdns = new MdnsResponder({
    instanceId: ID,
    vesselName,
    paired,
    watch,
    port: 27853,
    createSocket: createSocket || (() => {
      const socket = sockets[Math.min(made, sockets.length - 1)];
      made += 1;
      return socket;
    }),
    addresses: () => current,
    clock,
    random,
    platform,
    timing: repeats ? timing : { repeatIntervalMs: Infinity, ...timing },
    log: (line) => lines.push(line),
    onChange: () => changes.push(mdns.status.error),
  });
  t.after(() => mdns.stop());
  return { mdns, socket: sockets[0], clock, lines, changes, setInterfaces: (list) => { current = list; } };
}

/** Moves the clock on by `ms`, and returns what went out meanwhile. */
async function step(h, ms) {
  h.clock.advance(ms);
  await settle();
  return h.socket.take();
}

/** Starts `h`, and runs it through its probes and both announcements: 2 s. */
async function announce(h) {
  h.mdns.start();
  await settle();
  return step(h, 2000);
}

test('it binds the mDNS group\'s port and joins the group on each LAN interface, by its first IPv4 address', async (t) => {
  const h = responder(t, {
    interfaces: [ETH0, { ...ETH0, address: '192.168.77.11' }, WLAN0, { name: 'wlan0', address: 'fe80::1', family: 'IPv6', prefix: 64 }],
  });
  h.mdns.start();
  await settle();
  assert.deepEqual(h.socket.boundTo, { port: 5353, address: '224.0.0.251' });
  assert.deepEqual(h.socket.options, { multicastTTL: 255, ttl: 255, loopback: false });
  assert.deepEqual(h.socket.joins, [{ group: '224.0.0.251', address: '192.168.77.10' }, { group: '224.0.0.251', address: '10.11.12.13' }]);
  const { status } = h.mdns;
  assert.equal(status.running, true);
  assert.equal(status.error, null);
  assert.equal(status.instance, 'Saillogger on Test Boat._saillogger._tcp.local');
  assert.equal(status.host, 'saillogger-0a1b2c3d.local');
  assert.deepEqual(status.interfaces.map((i) => [i.name, i.addresses, i.state]), [
    ['eth0', ['192.168.77.10', '192.168.77.11'], 'probing'],
    ['wlan0', ['10.11.12.13'], 'probing'],
  ]);
  assert.deepEqual(h.changes, []);
});

test('on Windows and macOS it binds the port on every address', async (t) => {
  for (const platform of ['win32', 'darwin']) {
    const h = responder(t, { platform });
    h.mdns.start();
    await settle();
    assert.deepEqual(h.socket.boundTo, { port: 5353, address: '0.0.0.0' }, platform);
  }
});

test('it probes its names three times, 250 ms apart, with QM questions and its records as authority', async (t) => {
  const h = responder(t, { random: () => 0.5 }); // the first probe after 125 ms
  h.mdns.start();
  await settle();
  assert.deepEqual(await step(h, 124), []);
  const [first] = await step(h, 1);
  assert.deepEqual([first.address, first.port, first.iface], ['224.0.0.251', 5353, ETH0.address]);
  assert.equal(first.message.response, false);
  assert.deepEqual(first.message.questions, [
    { name: INSTANCE, type: TYPE.ANY, cls: packet.CLASS_IN, qu: false },
    { name: HOST, type: TYPE.ANY, cls: packet.CLASS_IN, qu: false },
  ]);
  assert.deepEqual(first.message.answers, []);
  assert.deepEqual(first.message.authorities.map(brief), [SRV, TXT(0), A()]);
  assert.deepEqual(await step(h, 249), []);
  assert.deepEqual((await step(h, 1)).map((s) => s.message.questions.length), [2]);
  assert.deepEqual((await step(h, 250)).map((s) => s.message.questions.length), [2]);
  assert.equal(h.mdns.status.interfaces[0].state, 'probing');
  assert.deepEqual(await step(h, 249), []);
  const [announcement] = await step(h, 1);
  assert.equal(announcement.message.response, true);
  assert.equal(h.mdns.status.interfaces[0].state, 'announced');
});

test('it announces its records twice, a second apart: PTR, SRV, TXT and the interface\'s A record', async (t) => {
  const h = responder(t);
  h.mdns.start();
  await settle();
  assert.equal((await step(h, 500)).length, 3);
  const [first] = await step(h, 250);
  assert.equal(first.message.flags, 0x8400);
  assert.deepEqual(first.message.questions, []);
  assert.deepEqual(first.message.answers.map(brief), [PTR, SRV, TXT(0), A()]);
  assert.deepEqual(await step(h, 999), []);
  const [second] = await step(h, 1);
  assert.deepEqual(second.message.answers.map(brief), [PTR, SRV, TXT(0), A()]);
  assert.deepEqual(await step(h, 10 * 1000), []);
  assert.ok(h.lines.includes('mDNS: eth0: announced Saillogger on Test Boat._saillogger._tcp.local at saillogger-0a1b2c3d.local'));
});

test('it announces its records again every 30 s, on every interface at once, until it stops', async (t) => {
  assert.equal(DEFAULTS.repeatIntervalMs, 30 * 1000);
  const h = responder(t, { repeats: true });
  const answers = (sent) => sent.filter((s) => s.message.response).map((s) => [s.iface, ...s.message.answers.map(brief)]);
  const all = (local, paired = 0) => [local.address, PTR, SRV, TXT(paired), A(local.address)];
  await announce(h); // 2 s
  assert.deepEqual(await step(h, 28 * 1000 - 1), []);
  const [again] = await step(h, 1);
  assert.deepEqual([again.address, again.port, again.message.flags], ['224.0.0.251', 5353, 0x8400]);
  assert.deepEqual(answers([again]), [all(ETH0)]);

  // wlan0 comes up, is found at the next look and announced there, and then together with eth0.
  h.setInterfaces([ETH0, WLAN0]);
  assert.deepEqual(answers(await step(h, 30 * 1000)), [all(ETH0)]);
  assert.deepEqual(answers(await step(h, 2000)), [all(WLAN0), all(WLAN0)]);
  assert.deepEqual(await step(h, 28 * 1000 - 1), []);
  assert.deepEqual(answers(await step(h, 1)), [all(ETH0), all(WLAN0)]);

  // Not where the names are being probed, as here on eth0, whose address changed.
  h.mdns.setPairing({ paired: true });
  await step(h, 2000);
  const moved = { ...ETH0, address: '192.168.77.12' };
  h.setInterfaces([moved, WLAN0]);
  assert.deepEqual(answers(await step(h, 28 * 1000)), [all(WLAN0, 1)]);
  await step(h, 2000);

  // Nor what was sent there within the last second.
  await step(h, 27.5 * 1000);
  h.socket.deliver(ask(INSTANCE, TYPE.SRV), { address: PEER });
  assert.deepEqual(answers(await step(h, 0)), [[moved.address, SRV]]);
  assert.deepEqual(answers(await step(h, 500)), [all(moved, 1).filter((record) => record !== SRV), all(WLAN0, 1)]);

  await h.mdns.stop();
  assert.equal(h.clock.pending, 0);
});

test('each interface has its own A record, and each message goes out on its interface, one at a time', async (t) => {
  const h = responder(t, { interfaces: [ETH0, WLAN0] });
  const sent = await announce(h);
  for (const local of [ETH0, WLAN0]) {
    const on = sent.filter((s) => s.iface === local.address);
    assert.equal(on.length, 5, `3 probes and 2 announcements on ${local.name}`);
    const a = on.flatMap((s) => [...s.message.answers, ...s.message.authorities]).filter((r) => r.type === TYPE.A);
    assert.ok(a.length === 5 && a.every((r) => r.data === local.address));
  }
  assert.deepEqual(h.socket.calls.slice(0, 4), [`interface ${ETH0.address}`, 'send', `interface ${WLAN0.address}`, 'send']);
});

test('the instance is "Saillogger on <vessel>", or "Saillogger", in at most 63 bytes', async (t) => {
  assert.equal(instanceLabel('Test Boat'), 'Saillogger on Test Boat');
  assert.equal(instanceLabel(null), 'Saillogger');
  assert.equal(instanceLabel(' \t '), 'Saillogger');
  assert.equal(instanceLabel(' Test\tBoat\n\u0007 Two '), 'Saillogger on Test Boat Two');
  assert.equal(instanceLabel('Café'), 'Saillogger on Café');
  assert.equal(instanceLabel('Test Boat', 2), 'Saillogger on Test Boat (2)');
  assert.equal(instanceLabel(null, 3), 'Saillogger (3)');
  assert.equal(instanceLabel('⛵'.repeat(40)), `Saillogger on ${'⛵'.repeat(16)}`);
  const renamed = instanceLabel('⛵'.repeat(40), 12);
  assert.equal(renamed, `Saillogger on ${'⛵'.repeat(14)} (12)`);
  assert.ok(Buffer.byteLength(renamed) <= 63);
  assert.equal(hostLabel(ID), 'saillogger-0a1b2c3d');
  assert.equal(hostLabel(ID, 2), 'saillogger-0a1b2c3d-2');

  const h = responder(t, { vesselName: null });
  const sent = await announce(h);
  assert.equal(sent[sent.length - 1].message.answers.map(brief)[0], '_saillogger._tcp.local PTR 4500 Saillogger._saillogger._tcp.local');
});

test('a PTR query is answered after 20 to 120 ms, with SRV, TXT, A and NSEC as additional records', async (t) => {
  const h = responder(t, { random: () => 0.5 });
  await announce(h);
  await step(h, 1000);
  h.socket.deliver(ask(SERVICE, TYPE.PTR), { address: PEER });
  assert.deepEqual(await step(h, 69), []);
  const [answer] = await step(h, 1);
  assert.equal(answer.iface, ETH0.address);
  assert.equal(answer.address, '224.0.0.251');
  assert.deepEqual(answer.message.answers.map(brief), [PTR]);
  assert.deepEqual(answer.message.additionals.map(brief), [SRV, TXT(0), A(), HOST_NSEC]);
});

test('SRV, TXT and A queries are answered at once; others for its names, with an NSEC record', async (t) => {
  const h = responder(t);
  await announce(h);
  await step(h, 1000);
  h.socket.deliver(query([{ name: INSTANCE, type: TYPE.SRV }, { name: INSTANCE, type: TYPE.TXT }]), { address: PEER });
  const [srv] = await step(h, 0);
  assert.deepEqual(srv.message.answers.map(brief), [SRV, TXT(0)]);
  assert.deepEqual(srv.message.additionals.map(brief), [A(), HOST_NSEC]);

  // A question asking for a unicast answer is answered by multicast; names in any ASCII case.
  h.socket.deliver(ask(['SAILLOGGER-0A1B2C3D', 'Local'], TYPE.A, { qu: true }), { address: PEER });
  const [a] = await step(h, 0);
  assert.equal(a.address, '224.0.0.251');
  assert.deepEqual(a.message.answers.map(brief), [A()]);
  assert.deepEqual(a.message.additionals.map(brief), [HOST_NSEC]);

  h.socket.deliver(ask(HOST, TYPE.AAAA), { address: PEER });
  assert.deepEqual((await step(h, 0)).map((s) => s.message.answers.map(brief)), [[HOST_NSEC]]);
  h.socket.deliver(ask(INSTANCE, TYPE.A), { address: PEER });
  assert.deepEqual((await step(h, 0)).map((s) => s.message.answers.map(brief)),
    [['Saillogger on Test Boat._saillogger._tcp.local NSEC 120 flush TXT,SRV']]);

  h.socket.deliver(ask(['other-device', 'local'], TYPE.A), { address: PEER });
  h.socket.deliver(ask(['_other', '_tcp', 'local'], TYPE.PTR), { address: PEER });
  h.socket.deliver(ask(SERVICE, TYPE.SRV), { address: PEER });
  assert.deepEqual(await step(h, 500), []);
});

test('a query is answered on the interface it came from, with the address there', async (t) => {
  const h = responder(t, { interfaces: [ETH0, WLAN0] });
  await announce(h);
  await step(h, 1000);
  h.socket.deliver(ask(HOST, TYPE.A), { address: '10.11.12.50' });
  const sent = await step(h, 0);
  assert.deepEqual(sent.map((s) => [s.iface, s.message.answers.map(brief)]), [[WLAN0.address, [A(WLAN0.address)]]]);
  // A link-local source may be on either network: both answer.
  await step(h, 1000);
  h.socket.deliver(ask(HOST, TYPE.A), { address: '169.254.10.20' });
  const both = await step(h, 0);
  assert.deepEqual(both.map((s) => [s.iface, s.message.answers.map(brief)]), [[ETH0.address, [A()]], [WLAN0.address, [A(WLAN0.address)]]]);
});

test('off-link sources, its own addresses, malformed messages and other opcodes or response codes get nothing', async (t) => {
  const h = responder(t);
  await announce(h);
  await step(h, 1000);
  h.socket.deliver(ask(HOST, TYPE.A), { address: '203.0.113.5' });
  h.socket.deliver(ask(HOST, TYPE.A), { address: '192.168.78.5' });
  h.socket.deliver(ask(HOST, TYPE.A), { address: ETH0.address });
  h.socket.deliver(Buffer.from('00000000000100', 'hex'), { address: PEER });
  h.socket.deliver(Buffer.from('000000000001000000000000c00c00010001', 'hex'), { address: PEER });
  h.socket.deliver(ask(HOST, TYPE.A, { flags: 0x2000 }), { address: PEER }); // opcode 4
  h.socket.deliver(ask(HOST, TYPE.A, { flags: 0x0003 }), { address: PEER }); // response code 3
  assert.deepEqual(await step(h, 500), []);
  assert.deepEqual({ ...h.mdns.status.stats, received: null }, { received: null, malformed: 2, offLink: 2, answered: 0, conflicts: 0, dropped: 0 });
});

test('nothing is answered before the names are announced', async (t) => {
  const h = responder(t);
  h.mdns.start();
  await settle();
  await step(h, 0);
  h.socket.deliver(ask(HOST, TYPE.A), { address: PEER });
  h.socket.deliver(ask(SERVICE, TYPE.PTR), { address: PEER });
  h.socket.deliver(Buffer.from(FIXTURES.legacyQuery, 'hex'), { address: PEER, port: 50000 });
  const sent = await step(h, 700);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((s) => !s.message.response));
});

test('answers the querier lists as known, with at least half their TTL, are left out', async (t) => {
  const h = responder(t);
  await announce(h);
  await step(h, 1000);
  const ptr = { name: SERVICE, type: TYPE.PTR, ttl: 4500, data: INSTANCE };
  h.socket.deliver(ask(SERVICE, TYPE.PTR, { answers: [{ ...ptr, ttl: 2250 }] }), { address: PEER });
  h.socket.deliver(Buffer.from(FIXTURES.knownAnswerQuery, 'hex'), { address: PEER });
  assert.deepEqual(await step(h, 500), []);
  h.socket.deliver(ask(SERVICE, TYPE.PTR, { answers: [{ ...ptr, ttl: 2249 }] }), { address: PEER });
  assert.deepEqual((await step(h, 500)).map((s) => s.message.answers.map(brief)), [[PTR]]);
});

test('a record is multicast on an interface at most once a second, or every 250 ms in answer to a probe', async (t) => {
  const h = responder(t);
  await announce(h); // the last announcement 250 ms ago
  h.socket.deliver(ask(HOST, TYPE.A), { address: PEER });
  assert.deepEqual(await step(h, 0), []);
  await step(h, 750);
  h.socket.deliver(ask(HOST, TYPE.A), { address: PEER });
  assert.equal((await step(h, 0)).length, 1);
  h.socket.deliver(ask(HOST, TYPE.A), { address: PEER });
  assert.deepEqual(await step(h, 249), []);
  const probe = query([{ name: HOST, type: TYPE.ANY }], { authorities: [{ name: HOST, type: TYPE.A, ttl: 120, flush: true, data: OTHER }] });
  h.socket.deliver(probe, { address: OTHER });
  assert.deepEqual(await step(h, 0), []);
  await step(h, 1);
  h.socket.deliver(probe, { address: OTHER });
  assert.deepEqual((await step(h, 0)).map((s) => s.message.answers.map(brief)), [[A()]]);
});

test('a truncated query is answered after 400 to 500 ms, without what its next packet lists as known', async (t) => {
  const h = responder(t);
  await announce(h);
  await step(h, 1000);
  h.socket.deliver(query([{ name: SERVICE, type: TYPE.PTR }, { name: HOST, type: TYPE.A }], { flags: packet.FLAG_TRUNCATED }), { address: PEER });
  assert.deepEqual(await step(h, 399), []);
  h.socket.deliver(query([], { answers: [{ name: HOST, type: TYPE.A, ttl: 120, data: ETH0.address }] }), { address: PEER });
  assert.deepEqual((await step(h, 1)).map((s) => s.message.answers.map(brief)), [[PTR]]);
});

test('a querier\'s known answers leave out answers for it only, never one waiting for another querier', async (t) => {
  const h = responder(t);
  await announce(h);
  await step(h, 1000);
  const ptr = { name: SERVICE, type: TYPE.PTR, ttl: 4500, data: INSTANCE };
  // Two phones browse at once; the second has the PTR, and lists it in its query and in a packet after it.
  h.socket.deliver(ask(SERVICE, TYPE.PTR), { address: PEER });
  h.socket.deliver(ask(SERVICE, TYPE.PTR, { answers: [ptr] }), { address: OTHER });
  h.socket.deliver(query([], { answers: [ptr] }), { address: OTHER });
  assert.deepEqual((await step(h, 500)).map((s) => s.message.answers.map(brief)), [[PTR]]);

  // The packet after a truncated query leaves the answer out for its querier only: another one waits for it.
  await step(h, 1000);
  h.socket.deliver(query([{ name: SERVICE, type: TYPE.PTR }], { flags: packet.FLAG_TRUNCATED }), { address: PEER });
  h.socket.deliver(ask(SERVICE, TYPE.PTR), { address: OTHER });
  h.socket.deliver(query([], { answers: [ptr] }), { address: PEER });
  assert.deepEqual((await step(h, 500)).map((s) => s.message.answers.map(brief)), [[PTR]]);

  // When every querier it waits for knows it, it is left out.
  await step(h, 1000);
  h.socket.deliver(query([{ name: SERVICE, type: TYPE.PTR }], { flags: packet.FLAG_TRUNCATED }), { address: PEER });
  h.socket.deliver(query([{ name: SERVICE, type: TYPE.PTR }], { flags: packet.FLAG_TRUNCATED }), { address: OTHER });
  h.socket.deliver(query([], { answers: [ptr] }), { address: PEER });
  h.socket.deliver(query([], { answers: [ptr] }), { address: OTHER });
  assert.deepEqual(await step(h, 500), []);
});

test('an answer is dropped when another responder sends it first', async (t) => {
  const h = responder(t);
  await announce(h);
  await step(h, 1000);
  h.socket.deliver(ask(SERVICE, TYPE.PTR), { address: PEER });
  h.socket.deliver({ flags: 0x8400, answers: [{ name: SERVICE, type: TYPE.PTR, ttl: 4500, data: INSTANCE }] }, { address: OTHER });
  assert.deepEqual(await step(h, 500), []);
});

test('a query from a port other than 5353 is answered to the querier: its id and question, TTLs of 10 s, no cache-flush', async (t) => {
  const h = responder(t);
  await announce(h);
  const legacy = Buffer.from(FIXTURES.legacyQuery, 'hex');
  h.socket.deliver(legacy, { address: PEER, port: 50000 });
  const [answer] = await step(h, 0);
  assert.deepEqual([answer.address, answer.port], [PEER, 50000]);
  assert.equal(answer.message.id, 0x1234);
  assert.equal(answer.message.flags, 0x8400);
  assert.deepEqual(answer.message.questions, [{ name: HOST, type: TYPE.A, cls: packet.CLASS_IN, qu: false }]);
  assert.deepEqual(answer.message.answers.map(brief), ['saillogger-0a1b2c3d.local A 10 192.168.77.10']);
  assert.deepEqual(answer.message.additionals.map(brief), ['saillogger-0a1b2c3d.local NSEC 10 A']);
  // Each source has a burst of 10, then 2 a second.
  for (let i = 0; i < 20; i += 1) h.socket.deliver(legacy, { address: PEER, port: 50000 });
  assert.equal((await step(h, 0)).length, 9);
  h.socket.deliver(legacy, { address: '192.168.77.21', port: 50000 });
  assert.equal((await step(h, 0)).length, 1);
  await step(h, 500);
  for (let i = 0; i < 3; i += 1) h.socket.deliver(legacy, { address: PEER, port: 50000 });
  assert.equal((await step(h, 0)).length, 1);
});

test('a query from a port other than 5353 takes no part in the tiebreak or in leaving answers out', async (t) => {
  const h = responder(t);
  h.mdns.start();
  await settle();
  await step(h, 0);
  h.socket.deliver(probeFor('f'.repeat(32)), { address: OTHER, port: 50000 });
  assert.equal((await step(h, 250)).length, 1, 'probing goes on');
  assert.equal((await step(h, 250)).length, 1);
  assert.equal((await step(h, 250))[0].message.response, true);

  await step(h, 2000);
  const ptr = { name: SERVICE, type: TYPE.PTR, ttl: 4500, data: INSTANCE };
  h.socket.deliver(ask(SERVICE, TYPE.PTR), { address: PEER });
  h.socket.deliver(query([], { answers: [ptr] }), { address: PEER, port: 50000 });
  assert.deepEqual((await step(h, 500)).map((s) => s.message.answers.map(brief)), [[PTR]]);
});

test('at most 16 messages wait to be sent: past that, the oldest are dropped', async (t) => {
  const socket = new FakeSocket();
  const h = responder(t, { sockets: [socket] });
  await announce(h);
  socket.hold = true;
  const sources = Array.from({ length: 20 }, (_, i) => `192.168.77.${100 + i}`);
  for (const address of sources) h.socket.deliver(Buffer.from(FIXTURES.legacyQuery, 'hex'), { address, port: 50000 });
  await settle();
  const { dropped } = h.mdns.status.stats;
  socket.release();
  const sent = await step(h, 0);
  assert.equal(dropped, 3, 'one is being sent, and 16 wait');
  assert.deepEqual(sent.map((s) => s.address), [sources[0], ...sources.slice(4)]);
});

test('when the pairing changes, the TXT record is announced again, twice, and answers carry it', async (t) => {
  const h = responder(t, { interfaces: [ETH0, WLAN0] });
  await announce(h);
  h.mdns.setPairing({ paired: false });
  assert.deepEqual(await step(h, 1000), []);
  h.mdns.setPairing({ paired: true });
  assert.deepEqual((await step(h, 0)).map((s) => [s.iface, s.message.answers.map(brief)]),
    [[ETH0.address, [TXT(1)]], [WLAN0.address, [TXT(1)]]]);
  assert.deepEqual(await step(h, 999), []);
  assert.deepEqual((await step(h, 1)).map((s) => s.message.answers.map(brief)), [[TXT(1)], [TXT(1)]]);
  await step(h, 1000);
  h.socket.deliver(ask(SERVICE, TYPE.PTR), { address: PEER });
  assert.deepEqual((await step(h, 200)).map((s) => s.message.additionals.map(brief)), [[SRV, TXT(1), A(), HOST_NSEC]]);
  assert.equal(h.mdns.status.paired, true);
});

test('a change of pairing puts the new TXT record in an answer that is waiting', async (t) => {
  const h = responder(t);
  await announce(h);
  await step(h, 1000);
  h.socket.deliver(ask(SERVICE, TYPE.PTR), { address: PEER });
  h.mdns.setPairing({ paired: true });
  const sent = await step(h, 200);
  assert.deepEqual(sent.map((s) => s.message.answers.map(brief)), [[TXT(1)], [PTR]]);
  assert.deepEqual(sent[1].message.additionals.map(brief), [SRV, TXT(1), A(), HOST_NSEC]);
});

test('the TXT record names the device\'s kind, and while paired with the watch port open, its port, protocols and key', async (t) => {
  const FP = 'ilw8v6wwvf67VvRcLS_eZkdmxHLv6_xiqExBJ9mlETs';
  const h = responder(t, { paired: true, watch: { port: 3858, protocols: [1], fp: FP } });
  const announced = await announce(h);
  assert.deepEqual(announced[announced.length - 1].message.answers.map(brief)[2], TXT(1, ` watch=3858 v=1 fp=${FP}`));
  assert.deepEqual(h.mdns.status.watch, { port: 3858, protocols: [1], fp: FP });
  await step(h, 1000);
  h.mdns.setPairing({ paired: true, watch: { port: 3858, protocols: [1], fp: FP } });
  assert.deepEqual(await step(h, 2000), [], 'nothing changed, nothing announced');
  h.mdns.setPairing({ paired: true, watch: { port: 41234, protocols: [1], fp: FP } });
  assert.deepEqual((await step(h, 0)).map((s) => s.message.answers.map(brief)), [[TXT(1, ` watch=41234 v=1 fp=${FP}`)]]);
  await step(h, 2000);
  h.mdns.setPairing({ paired: true, watch: null });
  assert.deepEqual((await step(h, 0)).map((s) => s.message.answers.map(brief)), [[TXT(1)]], 'the port closed');
  await step(h, 2000);
  h.mdns.setPairing({ paired: true, watch: { port: 3858, protocols: [1], fp: FP } });
  await step(h, 2000);
  h.mdns.setPairing({ paired: false });
  assert.deepEqual((await step(h, 0)).map((s) => s.message.answers.map(brief)), [[TXT(0)]], 'unpaired: no watch, no fp');
  assert.equal(h.mdns.status.watch, null);
});

test('a new vessel name: the old instance is said goodbye to, and the new one probed and announced', async (t) => {
  const h = responder(t);
  await announce(h);
  await step(h, 1000);
  h.mdns.setVesselName('Test Boat');
  assert.deepEqual(await step(h, 1000), [], 'the same name changes nothing');
  h.mdns.setVesselName(null);
  const sent = await step(h, 2000);
  assert.deepEqual(sent[0].message.answers.map(brief), [PTR, SRV, TXT()].map((r) => r.replace(/ (120|4500) /, ' 0 ')), 'goodbye');
  const named = '_saillogger._tcp.local PTR 4500 Saillogger._saillogger._tcp.local';
  assert.ok(sent.some((s) => s.message.answers.map(brief).includes(named)), 'announced as Saillogger');
  assert.equal(h.mdns.status.instance, 'Saillogger._saillogger._tcp.local');
  assert.ok(h.lines.includes('mDNS: the vessel\'s name changed: now Saillogger._saillogger._tcp.local'));
});

test('a vessel name set before it starts is the one it probes', async (t) => {
  const h = responder(t);
  h.mdns.setVesselName('Sea Breeze');
  const announced = await announce(h);
  assert.equal(h.mdns.status.instance, 'Saillogger on Sea Breeze._saillogger._tcp.local');
  assert.ok(announced.every((s) => s.message.answers.every((r) => r.ttl > 0)), 'no goodbye for a name never announced');
});

test('another device\'s answer for the instance name while probing renames it, and the new name is probed', async (t) => {
  const h = responder(t);
  h.mdns.start();
  await settle();
  await step(h, 0); // the first probe
  h.socket.deliver(Buffer.from(FIXTURES.conflictingResponse, 'hex'), { address: OTHER });
  const [probe] = await step(h, 0);
  assert.deepEqual(probe.message.questions.map((q) => packet.nameText(q.name)),
    ['Saillogger on Test Boat (2)._saillogger._tcp.local', 'saillogger-0a1b2c3d.local']);
  const sent = await step(h, 2000);
  assert.equal(sent.length, 4, 'two more probes, two announcements');
  assert.equal(sent[2].message.answers.map(brief)[0], '_saillogger._tcp.local PTR 4500 Saillogger on Test Boat (2)._saillogger._tcp.local');
  assert.equal(h.mdns.status.instance, 'Saillogger on Test Boat (2)._saillogger._tcp.local');
  assert.equal(h.mdns.status.stats.conflicts, 1);
  assert.ok(h.lines.includes(
    'mDNS: Saillogger on Test Boat._saillogger._tcp.local is in use on the network: now Saillogger on Test Boat (2)._saillogger._tcp.local',
  ));
});

test('another device\'s answer for the host name while probing renames the host', async (t) => {
  const h = responder(t);
  h.mdns.start();
  await settle();
  await step(h, 0);
  // An AAAA record for the host name, from the other device.
  h.socket.deliver(Buffer.concat([
    Buffer.from('000084000000000100000000', 'hex'),
    Buffer.from([19]), Buffer.from('saillogger-0a1b2c3d'), Buffer.from([5]), Buffer.from('local'), Buffer.from([0]),
    Buffer.from('001c8001000000780010', 'hex'), Buffer.from('fe800000000000000000000000000001', 'hex'),
  ]), { address: OTHER });
  const sent = await step(h, 2000);
  const last = sent[sent.length - 1].message.answers.map(brief);
  assert.deepEqual(last.slice(1), [
    'Saillogger on Test Boat._saillogger._tcp.local SRV 120 flush 27853 saillogger-0a1b2c3d-2.local',
    TXT(0),
    'saillogger-0a1b2c3d-2.local A 120 flush 192.168.77.10',
  ]);
  assert.equal(h.mdns.status.host, 'saillogger-0a1b2c3d-2.local');
});

test('records that agree, goodbyes, answers before the first probe and answers from another port are no conflict', async (t) => {
  const h = responder(t, { random: () => 0.5 }); // the first probe after 125 ms
  h.mdns.start();
  await settle();
  const other = Buffer.from(FIXTURES.conflictingResponse, 'hex');
  h.socket.deliver(other, { address: OTHER });
  await step(h, 125);
  h.socket.deliver(other, { address: OTHER, port: 50000 });
  const ours = {
    flags: 0x8400,
    answers: [
      { name: INSTANCE, type: TYPE.SRV, ttl: 120, flush: true, data: { priority: 0, weight: 0, port: 27853, target: HOST } },
      { name: INSTANCE, type: TYPE.TXT, ttl: 4500, flush: true, data: ['txtvers=1', `id=${ID}`, 'paired=0', 'dev=plugin'] },
      { name: HOST, type: TYPE.A, ttl: 120, flush: true, data: ETH0.address },
    ],
  };
  h.socket.deliver(ours, { address: OTHER });
  const goodbye = { name: INSTANCE, type: TYPE.SRV, ttl: 0, flush: true, data: { port: 1, target: ['other-device', 'local'] } };
  h.socket.deliver({ flags: 0x8400, answers: [goodbye] }, { address: OTHER });
  await step(h, 2000);
  assert.equal(h.mdns.status.instance, 'Saillogger on Test Boat._saillogger._tcp.local');
  assert.equal(h.mdns.status.host, 'saillogger-0a1b2c3d.local');
  assert.equal(h.mdns.status.stats.conflicts, 0);
  assert.equal(h.mdns.status.interfaces[0].state, 'announced');
});

test('a simultaneous probe with later records goes first: probing waits a second and starts again', async (t) => {
  const h = responder(t);
  h.mdns.start();
  await settle();
  await step(h, 0);
  h.socket.deliver(probeFor('f'.repeat(32)), { address: OTHER });
  assert.deepEqual(await step(h, 999), []);
  const [again] = await step(h, 1);
  assert.equal(again.message.response, false);
  assert.deepEqual(again.message.questions[0].name, INSTANCE);
  assert.deepEqual((await step(h, 500)).length, 2);
  assert.equal((await step(h, 250))[0].message.response, true);
});

test('a simultaneous probe with earlier records is ignored', async (t) => {
  const h = responder(t);
  h.mdns.start();
  await settle();
  await step(h, 0);
  h.socket.deliver(probeFor('0'.repeat(32)), { address: OTHER });
  assert.equal((await step(h, 250)).length, 1);
  assert.equal((await step(h, 250)).length, 1);
  assert.equal((await step(h, 250))[0].message.response, true);
});

test('a probe for an announced name is answered at once', async (t) => {
  const h = responder(t);
  await announce(h);
  h.socket.deliver(probeFor('f'.repeat(32)), { address: OTHER });
  const [answer] = await step(h, 0);
  assert.deepEqual(answer.message.answers.map(brief), [SRV, TXT(0)]);
  assert.equal(h.mdns.status.instance, 'Saillogger on Test Boat._saillogger._tcp.local');
});

test('another device\'s answer for an announced name is probed again, and renames it when it answers the probe', async (t) => {
  const h = responder(t);
  await announce(h);
  const other = Buffer.from(FIXTURES.conflictingResponse, 'hex');
  h.socket.deliver(other, { address: OTHER });
  const [probe] = await step(h, 0);
  assert.equal(probe.message.response, false);
  assert.deepEqual(probe.message.questions[0].name, INSTANCE);
  assert.equal(h.mdns.status.interfaces[0].state, 'probing');
  h.socket.deliver(other, { address: OTHER });
  const [renamed] = await step(h, 0);
  assert.deepEqual(renamed.message.questions[0].name, ['Saillogger on Test Boat (2)', ...SERVICE]);
  assert.equal(h.mdns.status.stats.conflicts, 2);
});

test('after 15 conflicts in 10 seconds, probing waits 5 seconds', async (t) => {
  const h = responder(t);
  h.mdns.start();
  await settle();
  await step(h, 0);
  for (let i = 0; i < 15; i += 1) {
    h.socket.deliver({ flags: 0x8400, answers: [{ name: h.mdns.hostName, type: TYPE.A, ttl: 120, flush: true, data: OTHER }] }, { address: OTHER });
    if (i < 14) assert.equal((await step(h, 0)).length, 1, `probing at once after conflict ${i + 1}`);
  }
  assert.equal(h.mdns.status.host, 'saillogger-0a1b2c3d-16.local');
  assert.deepEqual(await step(h, 4999), []);
  assert.equal((await step(h, 1)).length, 1);
});

test('it follows the interfaces: a new one is joined and announced on, a changed address probed and announced, a gone one left', async (t) => {
  const h = responder(t);
  await announce(h);
  h.setInterfaces([ETH0, WLAN0]);
  assert.deepEqual(await step(h, 57 * 1000), []);
  const added = await step(h, 3000 + 2000); // the look at 60 s, then probes and announcements
  assert.deepEqual(h.socket.joins.map((j) => j.address), [ETH0.address, ETH0.address, WLAN0.address], 'eth0 checked, wlan0 joined');
  assert.equal(added.length, 5);
  assert.ok(added.every((s) => s.iface === WLAN0.address));

  // A new address on eth0, where the system counts the group as joined already: probed again, then announced.
  h.socket.joinErrors['192.168.77.11'] = 'EADDRINUSE';
  h.setInterfaces([{ ...ETH0, address: '192.168.77.11' }, WLAN0]);
  const changed = await step(h, 60 * 1000);
  const probed = [SRV, TXT(0), A('192.168.77.11')];
  const announced = [PTR, SRV, TXT(0), A('192.168.77.11')];
  assert.deepEqual(changed.map((s) => [s.iface, s.message.response, (s.message.response ? s.message.answers : s.message.authorities).map(brief)]), [
    ['192.168.77.11', false, probed],
    ['192.168.77.11', false, probed],
    ['192.168.77.11', false, probed],
    ['192.168.77.11', true, announced],
    ['192.168.77.11', true, announced],
  ]);
  assert.deepEqual(h.socket.drops, [{ group: '224.0.0.251', address: ETH0.address }], 'left by the old address');

  h.setInterfaces([{ ...ETH0, address: '192.168.77.11' }]);
  assert.deepEqual(await step(h, 60 * 1000), []);
  assert.deepEqual(h.socket.drops.slice(1), [{ group: '224.0.0.251', address: WLAN0.address }]);
  assert.deepEqual(h.mdns.status.interfaces.map((i) => i.name), ['eth0']);
  assert.ok(h.lines.includes('mDNS: wlan0 is gone'));
});

test('an address that changes on an interface is probed before it is announced; the group is left by an old first address', async (t) => {
  const h = responder(t);
  await announce(h);
  const second = { ...ETH0, address: '192.168.77.12' };
  const brieflyAll = (sent) => sent.map((s) => [s.message.response, (s.message.response ? s.message.answers : s.message.authorities).map(brief)]);

  // A second address: the group stays joined by the first.
  h.setInterfaces([ETH0, second]);
  const both = [SRV, TXT(0), A(), A(second.address)];
  assert.deepEqual(brieflyAll(await step(h, 60 * 1000)), [
    [false, both], [false, both], [false, both], [true, [PTR, ...both]], [true, [PTR, ...both]],
  ]);
  assert.deepEqual(h.socket.drops, []);
  assert.equal(h.socket.joins.length, 1);

  // Another first address: the group is left by the old one, and joined by the new one.
  const moved = { ...ETH0, address: '192.168.77.13' };
  h.setInterfaces([moved]);
  const sent = await step(h, 60 * 1000);
  assert.deepEqual(brieflyAll(sent), [
    [false, [SRV, TXT(0), A(moved.address)]],
    [false, [SRV, TXT(0), A(moved.address)]],
    [false, [SRV, TXT(0), A(moved.address)]],
    [true, [PTR, SRV, TXT(0), A(moved.address)]],
    [true, [PTR, SRV, TXT(0), A(moved.address)]],
  ]);
  assert.ok(sent.every((s) => s.iface === moved.address));
  assert.deepEqual(h.socket.drops, [{ group: '224.0.0.251', address: ETH0.address }]);
  assert.deepEqual([...h.socket.memberships], [`224.0.0.251 ${moved.address}`]);
});

test('an interface that is gone is left by its address on Linux, which frees its membership, but not on macOS, which drops another', async (t) => {
  for (const [platform, drops] of [['linux', [WLAN0.address]], ['darwin', []]]) {
    const h = responder(t, { interfaces: [ETH0, WLAN0], platform });
    await announce(h);
    h.setInterfaces([ETH0]);
    assert.deepEqual(await step(h, 60 * 1000), [], `${platform}: nothing probed or announced again`);
    assert.deepEqual(h.socket.drops.map((d) => d.address), drops, platform);
    assert.ok(h.socket.memberships.has(`224.0.0.251 ${ETH0.address}`), platform);
    assert.deepEqual(h.mdns.status.interfaces.map((i) => [i.name, i.state]), [['eth0', 'announced']], platform);
  }
});

test('an address that changes is left by the old one on Linux, which matches it so even on a device replaced meanwhile; elsewhere by the new one', async (t) => {
  const renewed = { ...ETH0, address: '192.168.77.11' };
  for (const [platform, by] of [['linux', ETH0.address], ['darwin', renewed.address], ['win32', renewed.address]]) {
    const h = responder(t, { platform });
    await announce(h);
    h.setInterfaces([renewed]);
    assert.equal((await step(h, 60 * 1000)).length, 5, `${platform}: probed and announced again`);
    assert.deepEqual(h.socket.drops.map((d) => d.address), [by], platform);
    assert.deepEqual(h.mdns.status.interfaces.map((i) => [i.name, i.state, i.error]), [['eth0', 'announced', null]], platform);
  }
});

test('an address another interface has now is never left by: that would leave the group there', async (t) => {
  const h = responder(t, { interfaces: [WLAN0, ETH0] });
  await announce(h);
  // eth0's address moves to wlan0, looked at first, and eth0 gets another: eth0 is left by its new one.
  const renewed = { ...ETH0, address: '192.168.77.11' };
  h.setInterfaces([WLAN0, { ...ETH0, name: 'wlan0' }, renewed]);
  await step(h, 60 * 1000);
  assert.deepEqual(h.socket.drops.map((d) => d.address), [renewed.address]);
  // eth0 goes, its address now on wlan0: it is not left by it.
  h.setInterfaces([WLAN0, { ...ETH0, name: 'wlan0' }, { ...renewed, name: 'wlan0' }]);
  await step(h, 60 * 1000);
  assert.deepEqual(h.socket.drops.map((d) => d.address), [renewed.address]);
  assert.ok(h.lines.includes('mDNS: eth0 is gone'));
});

test('a membership lost behind its back is joined again at the next look, said once, and announced again', async (t) => {
  const h = responder(t, { interfaces: [ETH0, WLAN0] });
  await announce(h);
  h.socket.memberships.delete(`224.0.0.251 ${ETH0.address}`); // left behind its back
  assert.deepEqual(await step(h, 57 * 1000), []);
  const sent = await step(h, 3000 + 2000); // the look at 60 s, then probes and announcements
  assert.deepEqual(h.socket.joins.slice(2).map((j) => j.address), [ETH0.address, WLAN0.address], 'both checked');
  assert.ok(h.socket.memberships.has(`224.0.0.251 ${ETH0.address}`));
  assert.deepEqual(sent.map((s) => [s.iface, s.message.response]), [
    [ETH0.address, false], [ETH0.address, false], [ETH0.address, false], [ETH0.address, true], [ETH0.address, true],
  ]);
  const said = h.lines.filter((line) => line.includes('had been left'));
  assert.deepEqual(said, ['mDNS: eth0: the group had been left: joined again']);
  assert.deepEqual(await step(h, 60 * 1000), [], 'joined at the next look: nothing more');
  assert.deepEqual(h.lines.filter((line) => line.includes('had been left')), said);
});

test('on Windows, which answers EADDRNOTAVAIL for a group joined already, the looks leave it joined; a first join answered so still fails', async (t) => {
  const socket = new FakeSocket({ duplicateJoin: 'EADDRNOTAVAIL', joinErrors: { [WLAN0.address]: 'EADDRNOTAVAIL' } });
  const h = responder(t, { interfaces: [ETH0, WLAN0], platform: 'win32', sockets: [socket] });
  await announce(h);
  assert.deepEqual(await step(h, 3 * 60 * 1000), [], 'three looks: nothing probed or announced again');
  assert.deepEqual(h.mdns.status.interfaces.map((i) => [i.name, i.state, i.error]), [
    ['eth0', 'announced', null],
    ['wlan0', 'failed', 'EADDRNOTAVAIL'],
  ]);
  assert.equal(socket.joins.filter((j) => j.address === WLAN0.address).length, 4, 'wlan0 tried again at each look');
  socket.deliver(ask(HOST, TYPE.A), { address: PEER });
  assert.deepEqual((await step(h, 0)).map((s) => s.message.answers.map(brief)), [[A()]]);
});

test('on Linux, a socket full of memberships on devices replaced meanwhile is opened again, once for each loss', async (t) => {
  const full = new FakeSocket({ limit: 2 });
  const fresh = new FakeSocket({ limit: 2 });
  const h = responder(t, { sockets: [full, fresh] });
  await announce(h);
  // eth0's device is replaced between two looks, with its address: Linux keeps the old device's membership.
  const replace = (n) => {
    full.memberships.delete(`224.0.0.251 ${ETH0.address}`);
    full.memberships.add(`224.0.0.251 (replaced device ${n})`);
  };
  replace(1);
  assert.equal((await step(h, 60 * 1000)).length, 5, 'joined again, probed and announced');
  full.hold = true; // an answer is still being sent as the socket closes
  full.deliver(Buffer.from(FIXTURES.legacyQuery, 'hex'), { address: PEER, port: 50000 });
  replace(2);
  await step(h, 60 * 1000); // joining again is refused: ENOBUFS
  full.sendError = 'ECANCELED';
  full.release();
  await step(h, 2000);
  assert.equal(full.closed, true);
  assert.deepEqual(h.lines.filter((line) => /opening the socket again|could not be sent/.test(line)), [
    'mDNS: too many memberships, some on devices replaced meanwhile: opening the socket again',
  ]);
  assert.deepEqual(fresh.joins.map((j) => j.address), [ETH0.address]);
  assert.equal(fresh.take().length, 5, 'probed and announced on the new socket');
  assert.deepEqual(h.mdns.status.interfaces.map((i) => [i.name, i.state, i.error]), [['eth0', 'announced', null]]);

  // Full again, with no loss since: the join refused stays refused, and the socket stays.
  fresh.memberships.add('224.0.0.251 (another)');
  h.setInterfaces([ETH0, WLAN0]);
  await step(h, 60 * 1000);
  assert.equal(fresh.closed, false);
  assert.deepEqual(h.mdns.status.interfaces.map((i) => [i.name, i.state, i.error]), [['eth0', 'announced', null], ['wlan0', 'failed', 'ENOBUFS']]);
});

test('it keeps going when port 5353 cannot be opened: it says so, and tries again at the next look', async (t) => {
  const failing = new FakeSocket({ bindError: 'EADDRINUSE' });
  const working = new FakeSocket();
  const h = responder(t, { sockets: [failing, working] });
  h.mdns.start();
  await settle();
  assert.equal(h.mdns.status.error, 'EADDRINUSE');
  assert.equal(h.mdns.status.running, false);
  assert.deepEqual(h.changes, ['EADDRINUSE']);
  assert.equal(failing.closed, true);
  assert.ok(h.lines.includes('mDNS: cannot use UDP port 5353 (EADDRINUSE); trying again later'));
  h.clock.advance(60 * 1000);
  await settle();
  assert.equal(h.mdns.status.error, null);
  assert.equal(h.mdns.status.running, true);
  assert.deepEqual(h.changes, ['EADDRINUSE', null]);
  assert.deepEqual(working.joins.map((j) => j.address), [ETH0.address]);
});

test('a socket that cannot be made is reported the same way', async (t) => {
  const h = responder(t, { createSocket: () => { throw errno('EAFNOSUPPORT'); } });
  h.mdns.start();
  assert.equal(h.mdns.status.error, 'EAFNOSUPPORT');
  h.clock.advance(60 * 1000);
  assert.equal(h.mdns.status.error, 'EAFNOSUPPORT');
  assert.deepEqual(h.changes, ['EAFNOSUPPORT']);
  await h.mdns.stop();
});

test('an interface where the group cannot be joined is tried again later; it is reported when none can be', async (t) => {
  const socket = new FakeSocket({ joinErrors: { [WLAN0.address]: 'ENODEV' } });
  const h = responder(t, { interfaces: [ETH0, WLAN0], sockets: [socket] });
  const sent = await announce(h);
  assert.ok(sent.length === 5 && sent.every((s) => s.iface === ETH0.address));
  assert.equal(h.mdns.status.error, null);
  assert.deepEqual(h.mdns.status.interfaces.map((i) => [i.name, i.state, i.error]), [['eth0', 'announced', null], ['wlan0', 'failed', 'ENODEV']]);
  delete socket.joinErrors[WLAN0.address];
  const later = await step(h, 60 * 1000);
  assert.equal(later.filter((s) => s.iface === WLAN0.address).length, 5);

  const lonely = new FakeSocket({ joinErrors: { [ETH0.address]: 'ENOBUFS' } });
  const h2 = responder(t, { sockets: [lonely] });
  h2.mdns.start();
  await settle();
  assert.equal(h2.mdns.status.error, 'ENOBUFS');
  assert.deepEqual(h2.changes, ['ENOBUFS']);
  assert.ok(h2.lines.includes('mDNS: cannot join the group on eth0 (192.168.77.10): ENOBUFS'));
});

test('a group already joined on an interface counts as joined', async (t) => {
  const socket = new FakeSocket({ joinErrors: { [ETH0.address]: 'EADDRINUSE' } });
  const h = responder(t, { sockets: [socket] });
  assert.equal((await announce(h)).length, 5);
  assert.equal(h.mdns.status.error, null);
});

test('it reports when it cannot send on any interface, and when it can again', async (t) => {
  const socket = new FakeSocket({ sendError: 'EPERM' });
  const h = responder(t, { sockets: [socket] });
  h.mdns.start();
  await settle();
  await step(h, 0);
  assert.equal(h.mdns.status.error, 'EPERM');
  assert.deepEqual(h.changes, ['EPERM']);
  socket.sendError = null;
  assert.equal((await step(h, 250)).length, 1);
  assert.equal(h.mdns.status.error, null);
  assert.deepEqual(h.changes, ['EPERM', null]);
});

test('on stop, its records go out with a TTL of 0 where they were announced, then the socket closes', async (t) => {
  const h = responder(t, { interfaces: [ETH0, WLAN0] });
  await announce(h);
  await h.mdns.stop();
  assert.deepEqual(h.socket.take().map((s) => [s.iface, s.message.answers.map(brief)]), [
    [ETH0.address, [PTR, SRV, TXT(0), A()].map((line) => line.replace(/ (4500|120)( |$)/, ' 0$2'))],
    [WLAN0.address, [PTR, SRV, TXT(0), A(WLAN0.address)].map((line) => line.replace(/ (4500|120)( |$)/, ' 0$2'))],
  ]);
  assert.equal(h.socket.closed, true);
  assert.equal(h.clock.pending, 0);
  assert.equal(h.mdns.status.running, false);
  assert.equal(h.mdns.stop(), h.mdns.stop());
  h.socket.deliver(ask(HOST, TYPE.A), { address: PEER });
  await settle();
  assert.deepEqual(h.socket.take(), []);
});

test('stopping while probing sends nothing, and stopping before the socket is open closes it', async (t) => {
  const h = responder(t);
  h.mdns.start();
  await settle();
  await step(h, 0);
  await h.mdns.stop();
  assert.deepEqual(h.socket.take(), []);
  assert.equal(h.socket.closed, true);

  const h2 = responder(t);
  h2.mdns.start();
  await h2.mdns.stop();
  await settle();
  assert.equal(h2.socket.closed, true);
  assert.equal(h2.socket.bound, false);
  h2.mdns.start();
  assert.equal(h2.mdns.status.running, false, 'a stopped responder stays stopped');
});

test('the socket closes after a second when the last records cannot go out', async (t) => {
  const socket = new FakeSocket();
  const h = responder(t, { sockets: [socket] });
  await announce(h);
  socket.hold = true;
  let closed = false;
  h.mdns.stop().then(() => { closed = true; });
  await settle();
  assert.equal(closed, false);
  h.clock.advance(1000);
  await settle();
  assert.equal(closed, true);
  assert.equal(socket.closed, true);
});
