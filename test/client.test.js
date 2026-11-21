'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const zlib = require('zlib');
const { CollectorClient } = require('../lib/http/client');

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
  return new CollectorClient({ baseUrl: url, collectorId: ID, userAgent: 'test/1.0', ...options });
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

test('small bodies go plain, bodies of a kilobyte or more gzipped', async (t) => {
  const got = [];
  const { url } = await serve(t, async (req, res) => {
    got.push({ encoding: req.headers['content-encoding'], body: JSON.parse(await readBody(req)) });
    res.statusCode = 204;
    res.end();
  });
  const c = client(url);
  t.after(() => c.close());
  const small = { samples: [] };
  const large = { samples: Array.from({ length: 40 }, (_, i) => ({ t: i, position: { lat: 1, lon: 2 } })) };
  assert.equal((await c.post('/telemetry', small)).status, 204);
  assert.equal((await c.post('/telemetry', large)).status, 204);
  assert.equal(got[0].encoding, undefined);
  assert.deepEqual(got[0].body, small);
  assert.equal(got[1].encoding, 'gzip');
  assert.deepEqual(got[1].body, large);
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
