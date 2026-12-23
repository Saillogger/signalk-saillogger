'use strict';

/*
 * The WebSocket client the relay uses (lib/relay/websocket.js), against the
 * stand-in relay of the test helpers, on loopback: over ws://, and once
 * over wss://.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const buffer = require('buffer');
const net = require('net');
const { WebSocket, DEFAULTS, isUtf8, roundTrips } = require('../lib/relay/websocket');
const { makeDeviceKey } = require('../lib/pairing/device-key');
const { sleep } = require('./helpers/fakes');
const { TestRelay, frame, acceptOf, until, TEXT, BINARY, CLOSE, PING, PONG } = require('./helpers/relay');

/** The stand-in, listening: closed when the test ends. */
async function relay(t, options) {
  const r = new TestRelay(options);
  await r.listen();
  t.after(() => r.close());
  return r;
}

/** A client to `url`, ws:// allowed, with what it heard: { ws, events, messages, closed: [code, why] }. */
function client(t, url, options = {}) {
  const ws = new WebSocket(url, { plain: true, ...options });
  const c = { ws, events: [], messages: [], frames: 0, closed: null };
  ws.on('open', () => c.events.push('open'));
  ws.on('message', (text) => {
    c.events.push('message');
    c.messages.push(text);
  });
  ws.on('frame', () => {
    c.frames += 1;
  });
  ws.on('close', (code, why) => {
    c.events.push('close');
    c.closed = [code, why];
  });
  c.opened = () => until(() => c.events.includes('open') || c.closed, 'open');
  c.waitClosed = (ms) => until(() => c.closed !== null, 'the close', ms);
  t.after(() => ws.socket.destroy());
  return c;
}

/** A client, open, and its connection on the stand-in. */
async function connected(t, r, options) {
  const c = client(t, r.url, options);
  await c.opened();
  assert.deepEqual(c.events, ['open']);
  return { c, conn: await r.connection(r.connections.length) };
}

test('the upgrade: a GET with a fresh key, version 13, no extension or subprotocol asked for; open once the accept is right; text both ways, the client\'s frames masked', async (t) => {
  const r = await relay(t);
  const c = client(t, `${r.url}?b=1`, { headers: { 'User-Agent': 'test/1', 'X-Broken': 'a\r\nX-Injected: 1' } });
  await c.opened();
  const conn = await r.connection();
  const { request } = conn;
  assert.equal(request.line, 'GET /boat?b=1 HTTP/1.1');
  assert.equal(request.headers.host, `127.0.0.1:${r.port}`);
  assert.equal(request.headers.upgrade, 'websocket');
  assert.equal(request.headers.connection, 'Upgrade');
  assert.equal(request.headers['sec-websocket-version'], '13');
  assert.equal(Buffer.from(request.headers['sec-websocket-key'], 'base64').length, 16);
  assert.equal(request.headers['user-agent'], 'test/1');
  assert.deepEqual([request.headers['x-broken'], request.headers['x-injected']], [undefined, undefined], 'a header line broken by CR or LF: left out');
  assert.equal(request.headers['sec-websocket-extensions'], undefined, 'no compression asked for');
  assert.equal(request.headers['sec-websocket-protocol'], undefined);
  assert.equal(c.ws.send('{"type":"hello"}'), true);
  const big = 'é'.repeat(40000); // 80,000 bytes: a 64-bit length
  assert.equal(c.ws.send(big), true);
  await conn.next();
  await until(() => conn.texts.length === 2, 'both messages');
  assert.deepEqual(conn.texts, ['{"type":"hello"}', big]);
  assert.ok(conn.frames.every((f) => f.masked && f.fin && f.opcode === TEXT), 'each one frame, masked');
  assert.notEqual(conn.frames[0].key, conn.frames[1].key, 'a fresh masking key for each frame');
  conn.send({ type: 'ping' });
  conn.send('ünïcode');
  await until(() => c.messages.length === 2, 'the relay\'s messages');
  assert.deepEqual(c.messages, ['{"type":"ping"}', 'ünïcode']);
  const other = client(t, r.url);
  await other.opened();
  assert.notEqual((await r.connection(2)).request.headers['sec-websocket-key'], request.headers['sec-websocket-key'], 'a key each');
});

test('an upgrade answered with a wrong accept, another status, without Upgrade, or with an extension or a subprotocol: never open, closed 1006 with why', async (t) => {
  const cases = [
    ['a wrong accept', () => TestRelay.upgrade(acceptOf('another key')), /wrong Sec-WebSocket-Accept/],
    ['no accept', () => 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n', /wrong Sec-WebSocket-Accept/],
    ['a refusal', () => 'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n', /answered HTTP\/1\.1 403 Forbidden$/],
    ['a status line of control characters', () => 'HTTP/1.1 403 Forbid\nden\x1b[2J\r\n\r\n', /answered HTTP\/1\.1 403 Forbid\?den\?\[2J$/],
    ['no Upgrade', (key) => 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptOf(key) + '\r\n\r\n', /Upgrade: websocket/],
    ['compression', (key) => TestRelay.upgrade(acceptOf(key), ['Sec-WebSocket-Extensions: permessage-deflate']), /extension/],
    ['a subprotocol', (key) => TestRelay.upgrade(acceptOf(key), ['Sec-WebSocket-Protocol: chat']), /subprotocol/],
  ];
  for (const [what, answer, why] of cases) {
    const r = await relay(t, { answer: (request, key) => answer(key) });
    const c = client(t, r.url);
    await c.waitClosed();
    assert.deepEqual(c.events, ['close'], what);
    assert.equal(c.closed[0], 1006, what);
    assert.match(c.closed[1], why, what);
    assert.equal(c.ws.send('x'), false, `${what}: nothing sent`);
  }
});

test('a message in fragments, a ping between them, is taken whole; a continuation alone, or a message begun inside another, closes it with 1002', async (t) => {
  const r = await relay(t);
  const { c, conn } = await connected(t, r);
  conn.sendRaw(Buffer.concat([
    frame(TEXT, '{"type":"vie', { fin: false }),
    frame(0x0, '', { fin: false }),
    frame(0x0, 'wers","phones"', { fin: false }),
    frame(PING, 'between'),
    frame(0x0, '', { fin: false }),
    frame(0x0, ':[]}'),
  ]));
  await until(() => c.messages.length === 1, 'the message');
  assert.deepEqual(JSON.parse(c.messages[0]), { type: 'viewers', phones: [] });
  await until(() => conn.pongs.length === 1, 'the pong');
  conn.sendRaw(frame(0x0, 'alone'));
  await c.waitClosed();
  assert.equal(c.closed[0], 1002);
  await until(() => conn.closeCode !== null, 'the relay told');
  assert.equal(conn.closeCode, 1002);

  const second = await connected(t, r);
  second.conn.sendRaw(Buffer.concat([frame(TEXT, 'a', { fin: false }), frame(TEXT, 'b')]));
  await second.c.waitClosed();
  assert.equal(second.c.closed[0], 1002);
});

test('a ping is answered with a pong carrying its payload, and counts as a frame heard', async (t) => {
  const r = await relay(t);
  const { c, conn } = await connected(t, r);
  conn.ping('are you there');
  await until(() => conn.pongs.length === 1, 'the pong');
  assert.deepEqual(conn.pongs, ['are you there']);
  const pong = conn.frames.at(-1);
  assert.deepEqual([pong.opcode, pong.masked, pong.fin], [0xa, true, true]);
  assert.equal(c.frames, 1);
  assert.deepEqual(c.messages, [], 'not a message');
});

test('the relay\'s close is answered with its code, and the connection ends with it; the client\'s reaches the relay, and ends once answered', async (t) => {
  const r = await relay(t);
  for (const code of [1001, 4401, 4408, 4409, 4429]) {
    const { c, conn } = await connected(t, r);
    conn.close(code, 'reason');
    await c.waitClosed();
    assert.deepEqual(c.closed, [code, ''], 'the relay\'s words are not told');
    assert.equal(conn.closeCode, code, 'answered with the same code');
    assert.deepEqual(c.events, ['open', 'close']);
  }
  const { c, conn } = await connected(t, r);
  const before = Date.now();
  c.ws.close(1000);
  assert.equal(c.ws.send('late'), false, 'nothing after the close');
  await c.waitClosed();
  assert.ok(Date.now() - before < 1000, 'ended as the relay answered');
  assert.deepEqual(c.closed, [1000, '']);
  assert.equal(conn.closeCode, 1000);
  assert.deepEqual(conn.texts, []);

  const silent = await relay(t);
  const s = await connected(t, silent);
  s.conn._closeSent = true; // the stand-in never answers this one
  s.conn.socket.end = () => {};
  s.c.ws.timing.closeMs = 200;
  s.c.ws.close(4408);
  await s.c.waitClosed(2000);
  assert.deepEqual(s.c.closed, [4408, ''], 'no answer: ended closeMs later, with its own code');
});

test('size limits: a frame over 64 KiB, or a message whose fragments make more, closes it with 1009; a message to send over 256 KiB is not sent', async (t) => {
  const r = await relay(t);
  const { c, conn } = await connected(t, r);
  assert.equal(c.ws.send('x'.repeat(256 * 1024)), true, '256 KiB: sent');
  assert.equal(c.ws.send('x'.repeat(256 * 1024 + 1)), false, 'one byte more: not sent');
  await until(() => conn.texts.length === 1, 'the one sent');
  assert.equal(conn.texts[0].length, 256 * 1024);
  conn.send('y'.repeat(64 * 1024));
  await until(() => c.messages.length === 1, 'a frame of 64 KiB');
  conn.sendRaw(frame(TEXT, 'y'.repeat(64 * 1024 + 1)));
  await c.waitClosed();
  assert.equal(c.closed[0], 1009);
  await until(() => conn.closeCode !== null, 'the relay told');
  assert.equal(conn.closeCode, 1009);

  const second = await connected(t, r);
  const half = 'z'.repeat(40 * 1024);
  second.conn.sendRaw(Buffer.concat([frame(TEXT, half, { fin: false }), frame(0x0, half)]));
  await second.c.waitClosed();
  assert.equal(second.c.closed[0], 1009);
  assert.deepEqual(second.c.messages, []);
});

test('a masked frame from the relay, the bits of an extension, a long or fragmented control frame, or an unknown opcode close it with 1002; text that is not UTF-8 with 1007; binary is not taken', async (t) => {
  const r = await relay(t);
  const broken = [
    ['masked', frame(TEXT, '{}', { mask: true }), 1002],
    ['compressed', frame(TEXT, '{}', { rsv: 4 }), 1002],
    ['a long ping', frame(PING, 'p'.repeat(126)), 1002],
    ['a fragmented ping', frame(PING, 'p', { fin: false }), 1002],
    ['opcode 3', frame(0x3, 'x'), 1002],
    ['a close with half a code', frame(CLOSE, Buffer.from([0x03])), 1002],
    ['not UTF-8', frame(TEXT, Buffer.from([0x7b, 0xff, 0x7d])), 1007],
  ];
  for (const [what, bytes, code] of broken) {
    const { c, conn } = await connected(t, r);
    conn.sendRaw(bytes);
    await c.waitClosed();
    assert.equal(c.closed[0], code, what);
    assert.deepEqual(c.messages, [], what);
    await until(() => conn.closeCode !== null, `${what}: the relay told`);
    assert.equal(conn.closeCode, code, what);
  }
  const { c, conn } = await connected(t, r);
  conn.sendRaw(frame(BINARY, Buffer.from([1, 2, 3])));
  conn.send('after');
  await until(() => c.messages.length === 1, 'the text after');
  assert.deepEqual(c.messages, ['after'], 'binary not taken, and the connection kept');
});

test('no answer to the upgrade within connectMs, or no connection: closed 1006, never open; ws:// only with plain', async (t) => {
  const r = await relay(t, { answer: () => null });
  const before = Date.now();
  const c = client(t, r.url, { timing: { connectMs: 300 } });
  await c.waitClosed(3000);
  assert.ok(Date.now() - before >= 250);
  assert.deepEqual(c.events, ['close']);
  assert.deepEqual(c.closed, [1006, 'no connection in time']);

  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  const refused = client(t, `ws://127.0.0.1:${port}/boat`);
  await refused.waitClosed();
  assert.deepEqual(refused.closed, [1006, 'ECONNREFUSED']);

  assert.throws(() => new WebSocket(r.url), /not a wss:\/\/ URL/);
  assert.throws(() => new WebSocket('https://relay.example/boat', { plain: true }), /not a wss:\/\/ URL/);
});

test('over wss://, TLS first, the relay\'s certificate checked as for any TLS connection: one not trusted, or not for the name connected to, fails it', async (t) => {
  const { key, cert } = makeDeviceKey(); // self-signed, for no name
  const r = await relay(t, { secure: { key, cert } });
  assert.match(r.url, /^wss:\/\//);
  const anyName = () => undefined;
  const { c, conn } = await connected(t, r, { plain: false, tlsOptions: { ca: cert, checkServerIdentity: anyName } });
  assert.equal(c.ws.send('{"type":"hello"}'), true);
  assert.deepEqual(await conn.next(), { type: 'hello' });
  conn.send({ type: 'ping' });
  await until(() => c.messages.length === 1, 'the relay\'s message');
  c.ws.close(1000);
  await c.waitClosed();
  assert.deepEqual(c.closed, [1000, '']);
  for (const [options, why] of [
    [{}, 'DEPTH_ZERO_SELF_SIGNED_CERT'],
    [{ tlsOptions: { ca: cert } }, 'ERR_TLS_CERT_ALTNAME_INVALID'],
  ]) {
    const refused = client(t, r.url, { plain: false, ...options });
    await refused.waitClosed();
    assert.deepEqual([refused.events, refused.closed], [['close'], [1006, why]]);
  }
  assert.equal(r.connections.filter((x) => x.request).length, 1, 'no upgrade asked for without TLS');
});

test('what is sent waits for the relay to take it, maxBufferedBytes at most: a relay that takes nothing has the connection dropped, 1006', async (t) => {
  const r = await relay(t);
  const { c, conn } = await connected(t, r, { timing: { maxBufferedBytes: 512 * 1024 } });
  conn.socket.pause(); // the relay takes nothing more
  const big = 'x'.repeat(200 * 1024);
  let sent = 0;
  while (sent < 500 && c.ws.send(big)) sent += 1;
  assert.ok(sent > 2 && sent < 500, `${sent} sent before the drop`);
  assert.ok(c.ws.socket.writableLength <= 512 * 1024 + 210 * 1024, 'waiting: at most the limit, and one message more');
  await c.waitClosed();
  assert.deepEqual(c.closed, [1006, 'what is sent is not taken']);
  assert.equal(c.ws.send('x'), false);
});

/** `n` frames, as one chunk: `make(i)` gives each. */
function many(n, make) {
  return Buffer.concat(Array.from({ length: n }, (_, i) => make(i)));
}

test('more than 200 frames in 10 s, of any kind, close it with 1008: what came with them is dropped', async (t) => {
  assert.deepEqual([DEFAULTS.maxFrames, DEFAULTS.framesMs], [200, 10 * 1000]);
  const r = await relay(t);
  const floods = [
    ['pings', many(1000, () => frame(PING))],
    ['pongs', many(1000, () => frame(PONG))],
    ['text messages', many(1000, () => frame(TEXT, 'x'))],
    ['the fragments of one message', many(1000, (i) => frame(i === 0 ? TEXT : 0x0, 'x', { fin: i === 999 }))],
  ];
  for (const [what, flood] of floods) {
    const { c, conn } = await connected(t, r);
    conn.sendRaw(flood);
    await c.waitClosed();
    assert.deepEqual(c.closed, [1008, 'too many frames'], what);
    assert.equal(c.frames, 200, `${what}: 200 taken`);
    await until(() => conn.closeCode !== null, `${what}: the relay told`);
    assert.equal(conn.closeCode, 1008, what);
    if (what === 'pings') assert.equal(conn.pongs.length, 200, 'a pong for each taken, none after');
    if (what === 'text messages') assert.equal(c.messages.length, 200);
    if (what === 'the fragments of one message') assert.deepEqual(c.messages, []);
  }
});

test('the frames are counted in each framesMs on its own: as many again once one has passed is taken; after the close, nothing more is read', async (t) => {
  const r = await relay(t);
  const timing = { maxFrames: 10, framesMs: 200, closeMs: 1000 };
  const { c, conn } = await connected(t, r, { timing });
  conn.sendRaw(many(10, () => frame(PING)));
  await until(() => conn.pongs.length === 10, 'the pongs');
  await sleep(250);
  conn.sendRaw(many(10, () => frame(PING)));
  await until(() => conn.pongs.length === 20, 'the pongs, in another framesMs');
  assert.equal(c.closed, null, 'still open');

  await sleep(250);
  conn._closeSent = true; // the relay does not answer the close, and goes on sending
  conn.socket.end = () => {};
  conn.sendRaw(many(11, () => frame(PING)));
  await until(() => conn.closeCode !== null, 'the close');
  assert.equal(conn.closeCode, 1008);
  assert.equal(c.frames, 30);
  await sleep(250); // another framesMs begun
  conn.sendRaw(many(5, () => frame(PING)));
  conn.send('late');
  await c.waitClosed(3000);
  assert.deepEqual(c.closed, [1008, 'too many frames']);
  assert.equal(c.frames, 30, 'nothing read after the close');
  assert.equal(conn.pongs.length, 30);
  assert.deepEqual(c.messages, []);
});

test('UTF-8 is told without ICU: by Node\'s buffer.isUtf8, else by decoding and back, as alike', () => {
  const cases = [
    ['', true],
    ['{"type":"ping"}', true],
    ['ünïcode, ☃ and 😀', true],
    [Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]), true], // a BOM, then {}
    [Buffer.from([0xef, 0xbf, 0xbd]), true], // U+FFFD itself
    [Buffer.from([0xf4, 0x8f, 0xbf, 0xbf]), true], // U+10FFFF
    [Buffer.from([0x7b, 0xff, 0x7d]), false],
    [Buffer.from([0xc0, 0x80]), false], // overlong
    [Buffer.from([0xed, 0xa0, 0x80]), false], // a surrogate
    [Buffer.from([0xf4, 0x90, 0x80, 0x80]), false], // past U+10FFFF
    [Buffer.from([0xe2, 0x98]), false], // cut short
    [Buffer.from([0x80]), false], // a continuation alone
  ];
  for (const [value, expected] of cases) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    const what = bytes.toString('hex');
    assert.equal(roundTrips(bytes), expected, `decoding and back: ${what}`);
    assert.equal(isUtf8(bytes), expected, what);
    if (typeof buffer.isUtf8 === 'function') assert.equal(buffer.isUtf8(bytes), expected, `buffer.isUtf8: ${what}`);
    const within = Buffer.concat([Buffer.from('ab'), bytes, Buffer.from('cd')]).subarray(2, 2 + bytes.length);
    assert.equal(roundTrips(within), expected, `a view: ${what}`);
  }
  assert.equal(isUtf8, typeof buffer.isUtf8 === 'function' ? buffer.isUtf8 : roundTrips);
});

test('the client loads on a Node built without ICU, where a fatal TextDecoder cannot be made', () => {
  const real = globalThis.TextDecoder;
  globalThis.TextDecoder = class extends real {
    constructor(label, options = {}) {
      if (options.fatal) throw Object.assign(new TypeError('no ICU'), { code: 'ERR_NO_ICU' });
      super(label, options);
    }
  };
  const file = require.resolve('../lib/relay/websocket');
  const loaded = require.cache[file];
  delete require.cache[file];
  try {
    const fresh = require('../lib/relay/websocket');
    assert.equal(typeof fresh.WebSocket, 'function');
    for (const check of [fresh.isUtf8, fresh.roundTrips]) {
      assert.deepEqual([check(Buffer.from('ünïcode')), check(Buffer.from([0x7b, 0xff, 0x7d]))], [true, false], 'and tells UTF-8');
    }
  } finally {
    globalThis.TextDecoder = real;
    require.cache[file] = loaded;
  }
});

test('frames that come while this end\'s close waits for its answer count too: too many, and it ends at once', async (t) => {
  const r = await relay(t);
  const { c, conn } = await connected(t, r);
  conn._closeSent = true; // the relay does not answer the close
  conn.socket.end = () => {};
  c.ws.close(1000);
  await until(() => conn.closeCode !== null, 'the close');
  const before = Date.now();
  conn.sendRaw(many(300, () => frame(PING)));
  await c.waitClosed();
  assert.ok(Date.now() - before < 2000, 'before closeMs');
  assert.deepEqual(c.closed, [1000, 'too many frames'], 'the code this end closed with');
  assert.equal(c.frames, 200);
  assert.deepEqual(conn.pongs, [], 'closing: no pong');
});
