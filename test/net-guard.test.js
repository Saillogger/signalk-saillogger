'use strict';

/*
 * The guard every test file runs under (test/helpers/net-guard.js): it
 * throws before anything listens, binds or sends where a test must not.
 */

const test = require('node:test');
const assert = require('node:assert');
const { once } = require('events');
const http = require('http');
const https = require('https');
const net = require('net');
const dgram = require('dgram');
const dns = require('dns');
const guard = require('./helpers/net-guard');
const { LOCAL_API_PORT } = require('../lib/constants');

// Not loopback, yet they reach only this machine: a connection let through would stay here.
const NOT_LOOPBACK = '0.0.0.0';
const NOT_LOOPBACK_V6 = '::';
const NAME = 'printer.invalid';

test('the guard refuses the local API\'s port, any address but loopback, the mDNS port and multicast', (t) => {
  t.after(() => guard.refused.splice(0));
  const server = http.createServer();
  assert.throws(() => server.listen(LOCAL_API_PORT, '127.0.0.1'), /refused/);
  assert.throws(() => server.listen(0), /refused/);
  assert.throws(() => server.listen({ port: 0, host: '0.0.0.0' }), /refused/);
  assert.throws(() => server.listen(0, '192.168.1.10'), /refused/);
  assert.equal(server.listening, false);
  const socket = dgram.createSocket('udp4');
  t.after(() => socket.close());
  assert.throws(() => socket.bind(5353), /refused/);
  assert.throws(() => socket.bind({ port: 0, address: '0.0.0.0' }), /refused/);
  assert.throws(() => socket.addMembership('224.0.0.251'), /refused/);
  assert.throws(() => socket.send(Buffer.from('test'), 5353, '224.0.0.251'), /refused/);
  assert.equal(guard.refused.length, 8);
});

test('loopback is allowed', async (t) => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  assert.ok(server.address().port > 0);
  assert.equal(guard.isLoopback('::1'), true);
  assert.equal(guard.isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(guard.isLoopback('10.0.0.1'), false);
});

test('the guard refuses TCP to anything but loopback: net, http, https and fetch', async (t) => {
  t.after(() => guard.refused.splice(0));
  assert.throws(() => net.connect(80, NOT_LOOPBACK), /TCP to 0\.0\.0\.0 refused/);
  assert.throws(() => net.connect({ port: 80, host: NOT_LOOPBACK, path: null }), /refused/);
  assert.throws(() => new net.Socket().connect(80, NOT_LOOPBACK_V6), /TCP to :: refused/);
  assert.throws(() => http.get(`http://${NOT_LOOPBACK}/`), /refused/);
  assert.throws(() => https.get(`https://${NOT_LOOPBACK}/`), /refused/);
  await assert.rejects(fetch(`http://${NOT_LOOPBACK}/`), (err) => /refused/.test(err.cause && err.cause.message));
  await assert.rejects(fetch(`http://[${NOT_LOOPBACK_V6}]/`), (err) => /refused/.test(err.cause && err.cause.message));
  assert.equal(guard.refused.length, 7);
});

test('the guard refuses a TCP server on every address, whatever else its options hold', (t) => {
  t.after(() => guard.refused.splice(0));
  const server = http.createServer();
  assert.throws(() => server.listen({ port: 0, path: '/never/used' }), /listening on every address refused/);
  assert.throws(() => server.listen({ port: undefined, path: '/never/used' }), /listening on every address refused/);
  assert.equal(server.listening, false);
  assert.equal(guard.refused.length, 2);
});

test('the guard refuses looking up any name but localhost, and every query to a DNS server', async (t) => {
  t.after(() => guard.refused.splice(0));
  assert.throws(() => dns.lookup(NAME, () => {}), /looking up printer\.invalid refused/);
  assert.throws(() => dns.promises.lookup(NAME), /refused/);
  assert.throws(() => require('dns/promises').lookup(NAME), /refused/);
  assert.throws(() => dns.lookupService(NOT_LOOPBACK, 80, () => {}), /refused/);
  assert.throws(() => dns.resolve4(NAME, () => {}), /resolving printer\.invalid refused/);
  assert.throws(() => dns.promises.resolveTxt(NAME), /refused/);
  assert.throws(() => new dns.Resolver().resolve4('localhost', () => {}), /refused/);
  assert.throws(() => new dns.promises.Resolver().resolveSrv(NAME), /refused/);
  assert.throws(() => dns.reverse(NOT_LOOPBACK, () => {}), /refused/);
  assert.throws(() => http.get(`http://${NAME}/`), /looking up printer\.invalid refused/, 'the connection\'s lookup');
  await assert.rejects(fetch(`http://${NAME}/`), (err) => /refused/.test(err.cause && err.cause.message));
  assert.equal(guard.refused.length, 11);
  const { address } = await dns.promises.lookup('localhost');
  assert.equal(guard.isLoopback(address), true);
  assert.equal(guard.refused.length, 11);
});

test('a connection to a name goes only to the loopback addresses its lookup gives', async (t) => {
  t.after(() => guard.refused.splice(0));
  const answer = (address) => (hostname, options, callback) => {
    const done = typeof options === 'function' ? options : callback;
    if (options && options.all) done(null, [{ address, family: 4 }]);
    else done(null, address, 4);
  };
  const socket = net.connect({ port: 80, host: NAME, lookup: answer(NOT_LOOPBACK) });
  const [err] = await once(socket, 'error');
  assert.match(err.message, /TCP to printer\.invalid \(0\.0\.0\.0\) refused/);

  // dns.lookup itself answering so: the guard asks it when the connection does.
  t.mock.method(dns, 'lookup', answer(NOT_LOOPBACK));
  const request = http.get('http://localhost:80/');
  const [requestErr] = await once(request, 'error');
  assert.match(requestErr.message, /TCP to localhost \(0\.0\.0\.0\) refused/);
  await assert.rejects(fetch('http://localhost:80/'), (e) => /TCP to localhost \(0\.0\.0\.0\) refused/.test(e.cause && e.cause.message));
  t.mock.restoreAll();
  assert.equal(guard.refused.length, 3);

  // localhost reaches a server on loopback.
  const server = http.createServer((req, res) => res.end('ok'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://localhost:${server.address().port}/`, { headers: { connection: 'close' } });
  assert.equal(await response.text(), 'ok');
  assert.equal(guard.refused.length, 3);
});

test('UDP binds only to a loopback address; a socket that sends or connects unbound is bound to loopback', async (t) => {
  t.after(() => guard.refused.splice(0));
  const socket = dgram.createSocket('udp4');
  t.after(() => socket.close());
  assert.throws(() => socket.bind(), /binding UDP to every address refused/);
  assert.throws(() => socket.bind(0), /refused/);
  assert.throws(() => socket.bind({ port: 0 }), /refused/);
  assert.throws(() => socket.bind(0, ''), /refused/);
  assert.equal(guard.refused.length, 4);

  const receiver = dgram.createSocket('udp4');
  t.after(() => receiver.close());
  await new Promise((resolve) => receiver.bind(0, '127.0.0.1', resolve));
  const sender = dgram.createSocket('udp4');
  t.after(() => sender.close());
  const arrived = once(receiver, 'message');
  sender.send(Buffer.from('ping'), receiver.address().port, '127.0.0.1');
  const [message, from] = await arrived;
  assert.equal(message.toString(), 'ping');
  assert.equal(from.address, '127.0.0.1');
  assert.equal(sender.address().address, '127.0.0.1');

  const connected = dgram.createSocket('udp4');
  t.after(() => connected.close());
  connected.connect(receiver.address().port, '127.0.0.1');
  await once(connected, 'connect');
  assert.equal(connected.address().address, '127.0.0.1');
  assert.equal(guard.refused.length, 4);
});
