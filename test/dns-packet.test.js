'use strict';

/*
 * DNS messages for Multicast DNS (lib/local/dns-packet.js): what the
 * responder sends, and decoding what other implementations send.
 */

const test = require('node:test');
const assert = require('node:assert');
const packet = require('../lib/local/dns-packet');
const { FIXTURES } = require('./helpers/mdns');

const { TYPE } = packet;
const SERVICE = ['_saillogger', '_tcp', 'local'];
const INSTANCE = ['Saillogger on Test Boat', ...SERVICE];
const HOST = ['saillogger-0a1b2c3d', 'local'];

const records = () => [
  { name: SERVICE, type: TYPE.PTR, ttl: 4500, flush: false, data: INSTANCE },
  { name: INSTANCE, type: TYPE.SRV, ttl: 120, flush: true, data: { priority: 0, weight: 0, port: 27853, target: HOST } },
  { name: INSTANCE, type: TYPE.TXT, ttl: 4500, flush: true, data: ['txtvers=1', 'id=0a1b2c3d4e5f60718293a4b5c6d7e8f9', 'paired=0'] },
  { name: HOST, type: TYPE.A, ttl: 120, flush: true, data: '192.168.77.10' },
  { name: HOST, type: TYPE.NSEC, ttl: 120, flush: true, data: { next: HOST, types: [TYPE.A] } },
];

test('the records the responder sends decode as they were given', () => {
  const flags = packet.FLAG_RESPONSE | packet.FLAG_AUTHORITATIVE;
  const buffer = packet.encode({ id: 0, flags, answers: records().slice(0, 4), additionals: records().slice(4) });
  const message = packet.decode(buffer);
  assert.equal(message.response, true);
  assert.equal(message.flags, 0x8400);
  assert.equal(message.opcode, 0);
  assert.equal(message.rcode, 0);
  const got = [...message.answers, ...message.additionals].map(({ name, type, ttl, flush, data }) => ({ name, type, ttl, flush, data }));
  assert.deepEqual(got, records());
  assert.ok(message.answers.every((r) => r.cls === packet.CLASS_IN));
});

test('a question carries its type and the QU bit', () => {
  const message = packet.decode(packet.encode({
    questions: [{ name: INSTANCE, type: TYPE.ANY }, { name: HOST, type: TYPE.ANY, qu: true }],
  }));
  assert.equal(message.response, false);
  assert.deepEqual(message.questions, [
    { name: INSTANCE, type: TYPE.ANY, cls: packet.CLASS_IN, qu: false },
    { name: HOST, type: TYPE.ANY, cls: packet.CLASS_IN, qu: true },
  ]);
});

test('owner names and PTR targets are compressed; SRV and NSEC names are not', () => {
  const buffer = packet.encode({ answers: records() });
  // Each name in full once: the service, the instance label, the host label.
  assert.equal(buffer.indexOf('_saillogger'), buffer.lastIndexOf('_saillogger'));
  assert.equal(buffer.indexOf('Saillogger on Test Boat'), buffer.lastIndexOf('Saillogger on Test Boat'));
  // SRV and NSEC rdata spell out the host name; the A record's owner name points back.
  const hosts = [];
  for (let at = buffer.indexOf('saillogger-0a1b2c3d'); at >= 0; at = buffer.indexOf('saillogger-0a1b2c3d', at + 1)) hosts.push(at);
  assert.equal(hosts.length, 3);
});

test('an NSEC record lists the types in a type bitmap', () => {
  const nsec = { name: INSTANCE, type: TYPE.NSEC, ttl: 120, flush: true, data: { next: INSTANCE, types: [TYPE.SRV, TYPE.TXT, TYPE.A] } };
  const buffer = packet.encode({ answers: [nsec] });
  // window 0, 5 bytes: A (1), TXT (16), SRV (33)
  assert.equal(buffer.subarray(buffer.length - 7).toString('hex'), '00054000800040');
  assert.deepEqual(packet.decode(buffer).answers[0].data.types, [TYPE.A, TYPE.TXT, TYPE.SRV]);
});

test('messages from another implementation decode, compressed names included', () => {
  const query = packet.decode(Buffer.from(FIXTURES.knownAnswerQuery, 'hex'));
  assert.deepEqual(query.questions, [{ name: SERVICE, type: TYPE.PTR, cls: packet.CLASS_IN, qu: false }]);
  assert.equal(query.answers.length, 1);
  assert.deepEqual(query.answers[0].data, INSTANCE);
  assert.equal(query.answers[0].ttl, 4500);

  const response = packet.decode(Buffer.from(FIXTURES.conflictingResponse, 'hex'));
  assert.equal(response.response, true);
  assert.deepEqual(response.answers[0].data, { priority: 0, weight: 0, port: 8080, target: ['other-device', 'local'] });
  assert.deepEqual(response.answers[1].data, ['txtvers=1', `id=${'f'.repeat(32)}`, 'paired=1']);
  assert.deepEqual(response.additionals[0].name, ['other-device', 'local']);
  assert.equal(response.additionals[0].data, '192.168.77.30');

  const legacy = packet.decode(Buffer.from(FIXTURES.legacyQuery, 'hex'));
  assert.equal(legacy.id, 0x1234);
  assert.deepEqual(legacy.questions[0].name, HOST);
});

// A response with one answer, a. IN, TTL 120, up to its RDLENGTH: a PTR, and an SRV.
const PTR_ANSWER = '000084000000000100000000016100000c000100000078';
const SRV_ANSWER = '0000840000000001000000000161000021000100000078';

test('PTR and SRV data end with the record: a name that ends sooner or later is refused', () => {
  assert.deepEqual(packet.decode(Buffer.from(`${PTR_ANSWER}0003016200`, 'hex')).answers[0].data, ['b']);
  assert.deepEqual(packet.decode(Buffer.from(`${SRV_ANSWER}0009000000001f90016200`, 'hex')).answers[0].data,
    { priority: 0, weight: 0, port: 8080, target: ['b'] });
  for (const hex of [`${PTR_ANSWER}000401620000`, `${PTR_ANSWER}0002016200`]) {
    assert.throws(() => packet.decode(Buffer.from(hex, 'hex')), /a PTR name does not end with its record/, hex);
  }
  for (const hex of [`${SRV_ANSWER}000a000000001f9001620000`, `${SRV_ANSWER}0008000000001f90016200`]) {
    assert.throws(() => packet.decode(Buffer.from(hex, 'hex')), /an SRV name does not end with its record/, hex);
  }
});

test('malformed messages are refused', () => {
  const good = packet.encode({ answers: records() });
  const bad = {
    'shorter than a header': Buffer.alloc(11),
    'cut short': good.subarray(0, good.length - 3),
    'a pointer loop': Buffer.from('000000000001000000000000c00c00010001', 'hex'),
    'a pointer past the end': Buffer.from('000000000001000000000000c0ff00010001', 'hex'),
    'a label of an unknown type': Buffer.from('00000000000100000000000040610000010001', 'hex'),
    'an A record of 3 bytes': Buffer.from('00008400000000010000000001610000010001000000780003010203', 'hex'),
    'more records than there are': Buffer.from('000084000000000500000000', 'hex'),
  };
  for (const [what, buffer] of Object.entries(bad)) {
    assert.throws(() => packet.decode(buffer), packet.PacketError, what);
  }
  // A name of more than 255 bytes.
  const label = Buffer.concat([Buffer.from([63]), Buffer.alloc(63, 0x61)]);
  const long = Buffer.concat([Buffer.from('000000000001000000000000', 'hex'), ...Array(5).fill(label), Buffer.from('0000010001', 'hex')]);
  assert.throws(() => packet.decode(long), /too long/);
});

test('labels over 63 bytes and names over 255 are not encoded', () => {
  assert.throws(() => packet.encode({ questions: [{ name: ['a'.repeat(64), 'local'], type: TYPE.A }] }), packet.PacketError);
  assert.throws(() => packet.encode({ questions: [{ name: [...Array(5).fill('a'.repeat(60)), 'local'], type: TYPE.A }] }), packet.PacketError);
  assert.throws(() => packet.encode({ questions: [{ name: ['', 'local'], type: TYPE.A }] }), packet.PacketError);
});

test('names compare without regard to ASCII case; records by their data', () => {
  assert.equal(packet.sameName(['Saillogger-0A1B2C3D', 'LOCAL'], HOST), true);
  assert.equal(packet.sameName(['Ünïcode'], ['üNïCODE']), false);
  const srv = records()[1];
  const shouted = { ...srv, name: srv.name.map((l) => l.toUpperCase()), data: { ...srv.data, target: ['SAILLOGGER-0A1B2C3D', 'LOCAL'] } };
  assert.equal(packet.sameRecord(srv, shouted), true);
  assert.equal(packet.sameRecord(srv, { ...srv, data: { ...srv.data, port: 80 } }), false);
  // A received record compares with one of ours.
  const received = packet.decode(packet.encode({ answers: [srv] })).answers[0];
  assert.equal(packet.sameRecord(received, srv), true);
  assert.equal(packet.nameText(['Test Boat. One', 'local']), 'Test Boat\\. One.local');
});
