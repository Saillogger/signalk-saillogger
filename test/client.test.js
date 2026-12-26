'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const zlib = require('zlib');
const { CollectorClient, retryAfterMs } = require('../lib/http/client');

const ID = 'ABCDEFGH12345678XY';

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const { port } = server.address();
  return { server, url: `http://127.0.0.1:${port}/api/v2/collector` };
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let raw = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') raw = zlib.gunzipSync(raw);
      resolve(raw.toString('utf8'));
    });
  });
}

function client(url, options = {}) {
  return new CollectorClient({ baseUrl: url, token: ID, userAgent: 'test/1.0', ...options });
}

test('requests carry the Collector ID as a bearer token, never in the URL', async (t) => {
  let seen;
  const { url } = await serve(t, (req, res) => {
    seen = { url: req.url, auth: req.headers.authorization, ua: req.headers['user-agent'] };
    res.setHeader('Content-Type', 'application/json');
    res.end('{"configVersion":3}');
  });
  const c = client(url);
  t.after(() => c.close());
  const answer = await c.get('/configuration');
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body, { configVersion: 3 });
  assert.equal(seen.url, '/api/v2/collector/configuration');
  assert.equal(seen.auth, `Bearer ${ID}`);
  assert.equal(seen.ua, 'test/1.0');
  assert.ok(!seen.url.includes(ID));
});

test('bodies go gzipped when that makes the request smaller, and plain otherwise', async (t) => {
  const got = [];
  const { url } = await serve(t, async (req, res) => {
    got.push({ encoding: req.headers['content-encoding'], body: JSON.parse(await readBody(req)) });
    res.statusCode = 204;
    res.end();
  });
  const c = client(url);
  t.after(() => c.close());
  const position = { lat: 31.4159265, lon: -42.7182818 };
  const values = {
    'environment.depth.belowTransducer': 6.412345, 'environment.wind.speedTrue': 4.823154,
    'environment.outside.temperature': 291.1523, 'environment.outside.pressure': 101523.4,
    'environment.water.temperature': 288.7012, 'electrical.batteries.0.voltage': 12.84123,
    'electrical.batteries.0.current': -3.412345, 'electrical.batteries.0.capacity.stateOfCharge': 0.92,
    'electrical.batteries.1.voltage': 13.11234, 'electrical.solar.0.panelPower': 142.5123,
    'tanks.fuel.0.currentLevel': 0.6512345, 'tanks.freshWater.0.currentLevel': 0.4312345,
    'navigation.speedThroughWater': 2.871234, 'environment.inside.temperature': 294.2512,
  };
  const bodies = [
    // A keepalive: below the size worth trying.
    { samples: [] },
    // One sample with no values: gzip saves less than its header line costs.
    { samples: [{ t: 1797000000000, position, sog: 2.912345, cog: 3.141593, heading: 1.570796 }] },
    // Three samples with no values, about 300 bytes: gzip saves more than half.
    { samples: [0, 1, 2].map((i) => ({ t: 1797000000000 + i * 60000, position, sog: 2.912345, cog: 3.141593 })) },
    // One sample with values, under a kilobyte: gzip halves it.
    { samples: [{ t: 1797000000000, position, sog: 2.912345, cog: 3.141593, values }] },
    // Many samples.
    { samples: Array.from({ length: 40 }, (_, i) => ({ t: i, position: { lat: 1, lon: 2 } })) },
  ];
  for (const body of bodies) assert.equal((await c.post('/telemetry', body)).status, 204);
  assert.deepEqual(got.map((r) => r.encoding), [undefined, undefined, 'gzip', 'gzip', 'gzip']);
  assert.deepEqual(got.map((r) => r.body), bodies);
});

test('the time an answer gives goes to onServerTime, a 200\'s alone', async (t) => {
  const answers = [[200, '{"serverTime":1765000000000}'], [200, '{"serverTime":"1765000000000"}'], [200, ''], [204, ''], [403, '{"serverTime":1765000000001}']];
  const { url } = await serve(t, (req, res) => {
    const [status, body] = answers.shift();
    res.statusCode = status;
    res.end(body);
  });
  const times = [];
  const c = client(url, { onServerTime: (ms) => times.push(ms) });
  t.after(() => c.close());
  while (answers.length > 0) await c.get('/configuration');
  assert.deepEqual(times, [1765000000000]);
});

test('a POST without a payload goes with an empty body, of length 0', async (t) => {
  let seen;
  const { url } = await serve(t, async (req, res) => {
    seen = {
      method: req.method,
      length: req.headers['content-length'],
      type: req.headers['content-type'],
      chunked: req.headers['transfer-encoding'],
      body: await readBody(req),
    };
    res.setHeader('Content-Type', 'application/json');
    res.end('{"state":"pending","serverTime":1765000000000}');
  });
  const c = client(url);
  t.after(() => c.close());
  const answer = await c.post('/pairing');
  assert.equal(answer.status, 200);
  assert.deepEqual(seen, { method: 'POST', length: '0', type: undefined, chunked: undefined, body: '' });
});

test('an unused connection stays open for the next request, then closes', async (t) => {
  const ports = [];
  const { url } = await serve(t, (req, res) => {
    ports.push(req.socket.remotePort);
    res.setHeader('Content-Type', 'application/json');
    res.end('{"ok":true}');
  });
  const c = client(url, { keepOpenMs: 400 });
  t.after(() => c.close());
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  assert.equal((await c.get('/configuration')).status, 200);
  await pause(100);
  assert.equal((await c.get('/configuration')).status, 200);
  await pause(1000);
  assert.equal((await c.get('/configuration')).status, 200);
  assert.equal(ports[1], ports[0], 'the second request went on the first connection');
  assert.notEqual(ports[2], ports[1], 'the third request needed a new connection');
  // No TCP keep-alive probe starts while a connection is kept open.
  assert.ok(c.agent.keepAliveMsecs > c.agent.options.timeout);
});

test('statuses come through with their bodies; an empty or non-JSON body is null', async (t) => {
  const { url } = await serve(t, (req, res) => {
    if (req.url.endsWith('/metadata')) {
      res.statusCode = 403;
      res.end();
    } else {
      res.statusCode = 502;
      res.end('<html>Bad gateway</html>');
    }
  });
  const c = client(url);
  t.after(() => c.close());
  assert.deepEqual((await c.post('/metadata', {})).status, 403);
  const bad = await c.get('/configuration');
  assert.equal(bad.status, 502);
  assert.equal(bad.body, null);
});

test('a gzipped answer is read', async (t) => {
  const { url } = await serve(t, (req, res) => {
    res.setHeader('Content-Encoding', 'gzip');
    res.end(zlib.gzipSync('{"ok":true}'));
  });
  const c = client(url);
  t.after(() => c.close());
  assert.deepEqual((await c.post('/ais', { targets: [] })).body, { ok: true });
});

test('an answer too large is no answer: on the wire, or gzipped and inflating past the cap', async (t) => {
  const json = (bytes) => `{"pad":"${' '.repeat(bytes)}"}`;
  const { url } = await serve(t, (req, res) => {
    if (req.url.endsWith('/wire')) return res.end(json(1024 * 1024)); // just over 1 MiB as sent
    res.setHeader('Content-Encoding', 'gzip');
    // Valid JSON either way: 4 MiB inflated from about 4 KiB, or 900 KiB.
    return res.end(zlib.gzipSync(json(req.url.endsWith('/small') ? 900 * 1024 : 4 * 1024 * 1024)));
  });
  const c = client(url);
  t.after(() => c.close());
  const wire = await c.get('/wire');
  assert.equal(wire.status, 0);
  assert.equal(wire.body, null);
  const bomb = await c.get('/configuration');
  assert.equal(bomb.status, 0, 'as on the wire');
  assert.equal(bomb.body, null);
  assert.equal(bomb.error.code, 'ERR_BUFFER_TOO_LARGE', 'stopped at the cap, not inflated whole');
  assert.equal((await c.get('/small')).body.pad.length, 900 * 1024, 'under the cap once inflated: read');
});

test('no server at all is status 0', async () => {
  const c = client('http://127.0.0.1:9/api/v2/collector');
  const answer = await c.get('/configuration');
  c.close();
  assert.equal(answer.status, 0);
  assert.ok(answer.error);
  assert.ok(!String(answer.error.message).includes(ID));
});

test('a server that goes quiet is given up on after the idle deadline', async (t) => {
  const { url } = await serve(t, () => {}); // never answers
  const c = client(url, { idleTimeoutMs: 100 });
  t.after(() => c.close());
  const started = Date.now();
  const answer = await c.get('/configuration');
  assert.equal(answer.status, 0);
  assert.ok(Date.now() - started < 2000);
});

test('a connection that never gets set up is given up on after the idle deadline', async (t) => {
  const dns = require('dns');
  const lookup = dns.lookup;
  dns.lookup = () => {}; // a lookup that never answers, and sends nothing
  t.after(() => { dns.lookup = lookup; });
  const c = client('http://stall.invalid/api/v2/collector', { idleTimeoutMs: 100, totalTimeoutMs: 5000 });
  t.after(() => c.close());
  const started = Date.now();
  const answer = await c.get('/configuration');
  assert.equal(answer.status, 0);
  assert.equal(answer.error.code, 'ETIMEDOUT');
  assert.ok(Date.now() - started < 2000);
});

test('a server that trickles bytes is given up on after the total deadline', async (t) => {
  const { url } = await serve(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const timer = setInterval(() => res.write(' '), 20);
    res.on('close', () => clearInterval(timer));
  });
  const c = client(url, { idleTimeoutMs: 1000, totalTimeoutMs: 200 });
  t.after(() => c.close());
  const started = Date.now();
  const answer = await c.get('/configuration');
  assert.equal(answer.status, 0);
  assert.ok(Date.now() - started < 2000);
});

test('a connection that ends with no answer and no error is given up on after the total deadline', { timeout: 5000 }, async (t) => {
  // On Node.js 14, one closed partway through an answer ends so; after a status 101, on any version.
  const { url } = await serve(t, (req) => {
    req.socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  const c = client(url, { totalTimeoutMs: 200 });
  t.after(() => c.close());
  const answer = await c.get('/configuration');
  assert.equal(answer.status, 0);
  assert.equal(answer.error.code, 'ETIMEDOUT');
});

test('a kept-alive connection the server dropped is retried once on a new one', async (t) => {
  const perSocket = new Map();
  let requests = 0;
  const { url } = await serve(t, (req, res) => {
    requests += 1;
    const n = (perSocket.get(req.socket) || 0) + 1;
    perSocket.set(req.socket, n);
    if (n === 2) {
      req.socket.destroy(); // as a server closing an idle connection would
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end('{"ok":true}');
  });
  const c = client(url);
  t.after(() => c.close());
  assert.equal((await c.get('/configuration')).status, 200);
  const second = await c.get('/configuration');
  assert.equal(second.status, 200);
  assert.equal(requests, 3, 'the dropped request went once more');
});

test('a client closed while a body is being packed sends nothing', async (t) => {
  let requests = 0;
  const { url } = await serve(t, (req, res) => {
    requests += 1;
    res.end();
  });
  const c = client(url);
  const pending = c.post('/telemetry', { samples: [0, 1, 2, 3, 4].map((i) => ({ t: i, position: { lat: 1, lon: 2 } })) });
  c.close();
  assert.equal((await pending).status, 0);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(requests, 0);
});

test('a closed client sends nothing', async (t) => {
  let requests = 0;
  const { url } = await serve(t, (req, res) => {
    requests += 1;
    res.end();
  });
  const c = client(url);
  c.close();
  assert.equal((await c.get('/configuration')).status, 0);
  assert.equal(requests, 0);
});

test('every request names the installation, when there is one', async (t) => {
  const seen = [];
  const { url } = await serve(t, (req, res) => {
    seen.push(req.headers['saillogger-installation'] ?? null);
    res.statusCode = 204;
    res.end();
  });
  const named = client(url, { installationId: '0123456789abcdef0123456789abcdef' });
  const unnamed = client(url);
  t.after(() => {
    named.close();
    unnamed.close();
  });
  await named.get('/configuration');
  await named.post('/telemetry', { samples: [] });
  await unnamed.get('/configuration');
  assert.deepEqual(seen, ['0123456789abcdef0123456789abcdef', '0123456789abcdef0123456789abcdef', null]);
});

test('a 410 {"error":"unlinked"} is reported to onUnlinked; no other answer is', async (t) => {
  const answers = {
    '/unlinked': [410, '{"error":"unlinked"}'],
    '/gone': [410, '{"error":"gone"}'],
    '/more': [410, '{"error":"unlinked","detail":"x"}'],
    '/empty': [410, ''],
    '/forbidden': [403, '{"error":"unlinked"}'],
    '/missing': [404, '{"error":"unlinked"}'],
  };
  const { url } = await serve(t, (req, res) => {
    const [status, body] = answers[req.url.slice('/api/v2/collector'.length)];
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.end(body);
  });
  const reported = [];
  const c = client(url, { onUnlinked: () => reported.push('unlinked') });
  t.after(() => c.close());
  for (const route of Object.keys(answers)) {
    const answer = await c.get(route);
    assert.equal(answer.status, answers[route][0]);
    assert.equal(reported.length, 1, route);
  }
  assert.deepEqual(reported, ['unlinked']);
});

test('the answer carries its headers, and Retry-After reads as seconds or a date', async (t) => {
  const { url } = await serve(t, (req, res) => {
    res.statusCode = 429;
    res.setHeader('Retry-After', '30');
    res.end();
  });
  const c = client(url);
  t.after(() => c.close());
  const answer = await c.get('/pairing');
  assert.equal(answer.status, 429);
  assert.equal(retryAfterMs(answer.headers), 30000);
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  assert.equal(retryAfterMs({ 'retry-after': 'Thu, 10 Dec 2026 12:01:00 GMT' }, now), 60000);
  assert.equal(retryAfterMs({ 'retry-after': 'Thu, 10 Dec 2026 11:00:00 GMT' }, now), 0);
  assert.equal(retryAfterMs({ 'retry-after': 'soon' }, now), null);
  assert.equal(retryAfterMs({ 'retry-after': '' }, now), null);
  assert.equal(retryAfterMs({}, now), null);
  assert.equal(retryAfterMs(undefined, now), null);
});
