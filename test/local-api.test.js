'use strict';

/*
 * The local API on loopback, with the LAN addresses given by the test.
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const net = require('net');
const { LocalApi, RateLimit } = require('../lib/local/api');
const { LOCAL_API_PORT } = require('../lib/constants');
const { LOOPBACK, localGet, sleep } = require('./helpers/fakes');

const INFO = '/saillogger/v1/info';

async function until(predicate, what, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}

function startApi(t, options = {}) {
  const changes = [];
  const lines = [];
  const api = new LocalApi({
    port: 0,
    addresses: () => [LOOPBACK],
    hostName: 'testhost',
    routes: { [INFO]: () => ({ status: 200, body: { v: 1, hello: 'app' } }) },
    onChange: () => changes.push(api.status),
    log: (line) => lines.push(line),
    ...options,
  });
  api.start();
  t.after(() => api.stop());
  return { api, changes, lines };
}

const portOf = (api) => api.status.listening[0].port;

/** Raw bytes to `port`, and what came back before the connection closed. */
function raw(port, text, { waitMs = 2000 } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let got = '';
    const timer = setTimeout(() => {
      socket.destroy();
      resolve({ got, closed: false });
    }, waitMs);
    socket.on('data', (chunk) => { got += chunk.toString('utf8'); });
    socket.on('close', () => {
      clearTimeout(timer);
      resolve({ got, closed: true });
    });
    socket.on('error', () => {});
    socket.write(text);
  });
}

/** A loopback address other than 127.0.0.1 this machine can send from, or null. */
async function secondLoopback() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.on('error', () => resolve(null));
    server.listen(0, '127.0.0.2', () => server.close(() => resolve('127.0.0.2')));
  });
}

test('the port is 27853 unless a test says otherwise', () => {
  assert.equal(LOCAL_API_PORT, 27853);
  assert.equal(new LocalApi({ addresses: () => [] }).port, 27853);
});

test('the app gets JSON that is never cached, and no CORS headers', async (t) => {
  const { api } = startApi(t);
  await until(() => api.status.listening.length === 1, 'the listener');
  assert.deepEqual(api.status.listening.map((l) => l.address), ['127.0.0.1']);
  const answer = await localGet(portOf(api), INFO);
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, { v: 1, hello: 'app' });
  assert.match(answer.headers['content-type'], /^application\/json/);
  assert.equal(answer.headers['cache-control'], 'no-store');
  assert.deepEqual(Object.keys(answer.headers).filter((h) => h.startsWith('access-control-')), []);
  const query = await localGet(portOf(api), `${INFO}?x=1`);
  assert.equal(query.status, 200, 'a query string changes nothing');
});

test('a browser request is refused, Saillogger-App header or not: Origin or any Fetch Metadata header', async (t) => {
  const { api } = startApi(t);
  await until(() => api.status.listening.length === 1, 'the listener');
  const port = portOf(api);
  const browsers = [
    { Origin: 'http://evil.example' },
    { Origin: 'null' },
    { 'Sec-Fetch-Site': 'cross-site' },
    { 'Sec-Fetch-Mode': 'no-cors' },
    { 'Sec-Fetch-Dest': 'image' },
    { 'Sec-Fetch-User': '?1' },
  ];
  for (const headers of browsers) {
    const answer = await localGet(port, INFO, { headers });
    assert.equal(answer.status, 403, JSON.stringify(headers));
    assert.deepEqual(answer.body, { error: 'forbidden' });
    assert.deepEqual(Object.keys(answer.headers).filter((h) => h.startsWith('access-control-')), []);
    const without = await localGet(port, INFO, { headers: { ...headers, 'Saillogger-App': undefined } });
    assert.equal(without.status, 403, JSON.stringify(headers));
  }
  const preflight = await localGet(port, INFO, { method: 'OPTIONS', headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'GET' } });
  assert.equal(preflight.status, 403);
  assert.equal(preflight.headers['access-control-allow-origin'], undefined);
});

test('a request for another host is refused; IP literals, localhost, .local names and the host name are not', async (t) => {
  const { api } = startApi(t);
  await until(() => api.status.listening.length === 1, 'the listener');
  const port = portOf(api);
  for (const host of ['192.168.1.5:27853', 'localhost', 'saillogger-1a2b3c4d.local:27853', 'TestHost']) {
    assert.equal((await localGet(port, INFO, { headers: { Host: host } })).status, 200, host);
  }
  for (const host of ['evil.example', 'rebind.evil.example:27853']) {
    assert.equal((await localGet(port, INFO, { headers: { Host: host } })).status, 403, host);
  }
  const noHost = await raw(port, `GET ${INFO} HTTP/1.0\r\n\r\n`);
  assert.match(noHost.got, /^HTTP\/1\.1 403/, 'no Host header at all');
});

test('GET only, on the API\'s paths only', async (t) => {
  const { api } = startApi(t);
  await until(() => api.status.listening.length === 1, 'the listener');
  const port = portOf(api);
  for (const method of ['POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']) {
    const answer = await localGet(port, INFO, { method });
    assert.equal(answer.status, 405, method);
    assert.equal(answer.headers.allow, 'GET');
  }
  assert.equal((await localGet(port, '/saillogger/v1/other')).status, 404);
  assert.equal((await localGet(port, '/')).status, 404);
  assert.equal((await localGet(port, '/__proto__')).status, 404);
  const absolute = await raw(port, `GET http://127.0.0.1${INFO} HTTP/1.1\r\nHost: 127.0.0.1\r\nSaillogger-App: test/1.0\r\nConnection: close\r\n\r\n`);
  assert.match(absolute.got, /^HTTP\/1\.1 400/);
});

test('every request must carry a Saillogger-App header, not empty and not too long', async (t) => {
  const { api } = startApi(t, { routes: { [INFO]: ({ app }) => ({ status: 200, body: { app } }) } });
  await until(() => api.status.listening.length === 1, 'the listener');
  const port = portOf(api);
  for (const value of [undefined, '', '   ', 'x'.repeat(65)]) {
    const answer = await localGet(port, INFO, { headers: { 'Saillogger-App': value } });
    assert.equal(answer.status, 403, String(value));
    assert.deepEqual(answer.body, { error: 'saillogger-app-required' });
    assert.equal(answer.headers['cache-control'], 'no-store');
    assert.deepEqual(Object.keys(answer.headers).filter((h) => h.startsWith('access-control-')), []);
  }
  assert.equal((await localGet(port, '/saillogger/v1/other', { headers: { 'Saillogger-App': undefined } })).status, 403);
  for (const value of ['ios/1.4.0', ' android/2.0.1 ', 'x'.repeat(64)]) {
    const answer = await localGet(port, INFO, { headers: { 'Saillogger-App': value } });
    assert.equal(answer.status, 200, value);
    assert.deepEqual(answer.body, { app: value.trim() }, 'the route is told which app asked');
  }
  assert.equal(api.stats.refused, 5);
});

test('each source is held to a rate', async (t) => {
  const time = { now: 0 };
  const { api } = startApi(t, { now: () => time.now, timing: { burst: 3, perSecond: 1 } });
  await until(() => api.status.listening.length === 1, 'the listener');
  const port = portOf(api);
  for (let i = 0; i < 3; i++) assert.equal((await localGet(port, INFO)).status, 200);
  const limited = await localGet(port, INFO);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['retry-after'], '1');
  assert.deepEqual(limited.body, { error: 'rate-limited' });
  time.now += 1000;
  assert.equal((await localGet(port, INFO)).status, 200, 'a second later, one more');
  assert.equal((await localGet(port, INFO)).status, 429);
});

test('the rate limit keeps a bounded number of sources, the oldest let go first', () => {
  const time = { now: 0 };
  const limit = new RateLimit({ burst: 1, perSecond: 0.001, maxSources: 2, now: () => time.now });
  assert.equal(limit.take('a'), 0);
  assert.ok(limit.take('a') > 0);
  assert.equal(limit.take('b'), 0);
  assert.equal(limit.take('c'), 0);
  assert.equal(limit.take('a'), 0, 'a was let go, and starts over');
});

test('a source off the link is closed unanswered', async (t) => {
  const other = await secondLoopback();
  if (!other) {
    t.skip('no second loopback address here');
    return;
  }
  const { api } = startApi(t, { addresses: () => [{ ...LOOPBACK, prefix: 32 }] });
  await until(() => api.status.listening.length === 1, 'the listener');
  const port = portOf(api);
  assert.equal((await localGet(port, INFO)).status, 200, 'from the address itself');
  const offLink = await localGet(port, INFO, { localAddress: other });
  assert.equal(offLink.status, 0, 'no answer at all');
  assert.ok(api.stats.dropped >= 1);
});

test('a port another program holds is an error, and the API listens once it is free', async (t) => {
  const holder = http.createServer();
  await new Promise((resolve) => holder.listen(0, '127.0.0.1', resolve));
  const port = holder.address().port;
  t.after(() => new Promise((resolve) => holder.close(resolve)));
  const { api, changes, lines } = startApi(t, { port });
  await until(() => api.status.error === 'EADDRINUSE', 'the error');
  assert.deepEqual(api.status.listening, []);
  assert.deepEqual(api.status.failed, [{ address: '127.0.0.1', code: 'EADDRINUSE' }]);
  assert.ok(changes.some((s) => s.error === 'EADDRINUSE'), 'reported');
  assert.ok(lines.some((l) => /cannot listen on 127\.0\.0\.1 port \d+ \(EADDRINUSE\)/.test(l)));
  api.sync();
  await sleep(50);
  assert.equal(api.status.error, 'EADDRINUSE', 'still held');
  await new Promise((resolve) => holder.close(resolve));
  api.sync();
  await until(() => api.status.listening.length === 1, 'the listener, once the port is free');
  assert.equal(api.status.error, null);
  assert.equal(changes[changes.length - 1].error, null, 'reported too');
  assert.equal((await localGet(port, INFO)).status, 200);
});

test('listeners follow the LAN addresses as they come and go', async (t) => {
  let addresses = [];
  const { api } = startApi(t, { addresses: () => addresses });
  await sleep(20);
  assert.deepEqual(api.status.listening, []);
  addresses = [LOOPBACK];
  api.sync();
  await until(() => api.status.listening.length === 1, 'the listener');
  const port = portOf(api);
  assert.equal((await localGet(port, INFO)).status, 200);
  addresses = [];
  api.sync();
  assert.deepEqual(api.status.listening, []);
  assert.equal((await localGet(port, INFO)).status, 0, 'nothing listens there now');
});

test('the addresses are looked at again on a timer', async (t) => {
  let addresses = [];
  const { api } = startApi(t, { addresses: () => addresses, timing: { recheckMs: 30 } });
  addresses = [LOOPBACK];
  await until(() => api.status.listening.length === 1, 'the listener');
});

test('interfaces that cannot be read leave the listeners as they are', async (t) => {
  let fail = false;
  const { api, lines } = startApi(t, { addresses: () => { if (fail) throw new Error('no interfaces'); return [LOOPBACK]; } });
  await until(() => api.status.listening.length === 1, 'the listener');
  fail = true;
  api.sync();
  assert.equal(api.status.listening.length, 1);
  assert.ok(lines.some((l) => /network interfaces could not be read/.test(l)));
});

test('the status holds when a listener\'s address can no longer be read, its interface gone', async (t) => {
  const { api } = startApi(t);
  await until(() => api.status.listening.length === 1, 'the listener');
  const port = portOf(api);
  for (const entry of api._listeners.values()) {
    entry.server.address = () => { throw Object.assign(new Error('ENXIO: no such device or address, uv_if_indextoiid'), { code: 'ENXIO' }); };
  }
  assert.deepEqual(api.status.listening, [{ address: '127.0.0.1', port }]);
});

test('a request that never ends is cut off', async (t) => {
  const { api } = startApi(t, { timing: { idleTimeoutMs: 200, headersTimeoutMs: 200 } });
  await until(() => api.status.listening.length === 1, 'the listener');
  const started = Date.now();
  const slow = await raw(portOf(api), `GET ${INFO} HTTP/1.1\r\nHost: 127.0.0.1\r\n`, { waitMs: 4000 });
  assert.equal(slow.closed, true);
  assert.ok(Date.now() - started < 3000, 'within a few seconds');
});

test('stopping closes the listeners and the connections open on them', async (t) => {
  const { api } = startApi(t);
  await until(() => api.status.listening.length === 1, 'the listener');
  const port = portOf(api);
  const open = raw(port, `GET ${INFO} HTTP/1.1\r\nHost: 127.0.0.1\r\n`, { waitMs: 3000 });
  await sleep(50);
  api.stop();
  const result = await open;
  assert.equal(result.closed, true);
  assert.equal((await localGet(port, INFO)).status, 0);
  assert.deepEqual(api.status.listening, []);
});

test('a route that throws answers 500', async (t) => {
  const { api } = startApi(t, { routes: { [INFO]: () => { throw new Error('broken'); } } });
  await until(() => api.status.listening.length === 1, 'the listener');
  const answer = await localGet(portOf(api), INFO);
  assert.equal(answer.status, 500);
  assert.deepEqual(answer.body, { error: 'internal' });
});
