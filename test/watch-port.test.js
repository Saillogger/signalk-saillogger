'use strict';

/*
 * The watch port, over TLS on loopback: the handshake, the limits, keeping
 * a session, and stopping. The phones are keys the test makes.
 */

const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const { execFileSync } = require('child_process');
const { WatchPort, DEFAULTS } = require('../lib/local/watch-port');
const { makeDeviceKey, loadDeviceKey, keyIdOf } = require('../lib/pairing/device-key');
const { proofMessage } = require('../lib/local/phones');
const constants = require('../lib/constants');
const { LOOPBACK, sleep } = require('./helpers/fakes');
const { phone, connect, sign, handshake: phoneHandshake } = require('./helpers/phone');

const DEVICE = loadDeviceKey(makeDeviceKey());

const OWNER = phone({ role: 'owner', member: '7' });
const CREW = phone({ member: '4821' });

async function until(predicate, what, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** The watch port on loopback, stopped when the test ends: { wp, lines, welcomed, messages, unknown }. */
async function startPort(t, options = {}) {
  const seen = { lines: [], welcomed: [], messages: [], unknown: 0, changes: [] };
  const wp = new WatchPort({
    key: DEVICE.key,
    cert: DEVICE.cert,
    keyId: DEVICE.id,
    phones: [OWNER.entry, CREW.entry],
    port: 0,
    addresses: () => [LOOPBACK],
    log: (line) => seen.lines.push(line),
    onWelcome: (session) => seen.welcomed.push(session),
    onMessage: (session, message) => seen.messages.push(message),
    onUnknownKey: () => { seen.unknown += 1; },
    onChange: () => seen.changes.push(wp.port),
    ...options,
  });
  wp.start();
  t.after(() => wp.stop());
  await until(() => wp.port !== null, 'the port');
  return { wp, ...seen, seen };
}

/** The phone's hello and auth on `c`, its proof for the device key: the device's hello, and its answer to the auth. */
const handshake = (c, who = OWNER, options = {}) => phoneHandshake(c, who, { deviceKeyId: DEVICE.id, ...options });

/** A session of `who`'s, once welcomed, its first ping taken. */
async function session(port, who = OWNER, options = {}) {
  const c = await connect(port);
  const { answer } = await handshake(c, who, options);
  assert.equal(answer.type, 'welcome', JSON.stringify(answer));
  assert.equal((await c.next()).type, 'ping', 'the first ping, straight after welcome');
  return c;
}

test('a phone her list has opens a session: hello, the device\'s hello with a fresh nonce, auth, then welcome', async (t) => {
  const { wp, welcomed } = await startPort(t);
  const c = await connect(wp.port);
  c.send({ type: 'hello', protocols: [3, 1, 2], app: 'ios/1.0.0' });
  const hello = await c.next();
  assert.deepEqual(Object.keys(hello).sort(), ['kind', 'nonce', 'protocol', 'type', 'version']);
  assert.deepEqual({ ...hello, nonce: null }, { type: 'hello', protocol: 1, kind: 'plugin', version: constants.VERSION, nonce: null });
  assert.equal(Buffer.from(hello.nonce, 'base64url').length, 32);
  assert.match(hello.nonce, /^[A-Za-z0-9_-]{43}$/);
  const proof = sign(OWNER.privateKey, proofMessage(Buffer.from(hello.nonce, 'base64url'), DEVICE.id));
  c.send({ type: 'auth', keyId: OWNER.entry.keyId, proof, phone: 'Ayşe\'s iPhone', alerts: true, extension: false, later: 'ignored' });
  assert.deepEqual(await c.next(), { type: 'welcome', member: '7', role: 'owner', commands: [] });
  assert.equal(wp.sessions.length, 1);
  const [s] = wp.sessions;
  assert.deepEqual({ keyId: s.keyId, member: s.member, role: s.role, kind: s.kind, phone: s.phone, alerts: s.alerts },
    { keyId: OWNER.entry.keyId, member: '7', role: 'owner', kind: 'app', phone: 'Ayşe\'s iPhone', alerts: true });
  assert.deepEqual(welcomed, [s]);

  const other = await connect(wp.port);
  other.send({ type: 'hello', protocols: [1] });
  assert.notEqual((await other.next()).nonce, hello.nonce, 'a fresh nonce for each connection');
});

test('a phone\'s clock, from its auth and each phone message, handed on as it is sent; nothing from an auth refused', async (t) => {
  const clocks = [];
  const { wp } = await startPort(t, { onClock: (clock) => clocks.push(clock) });
  const c = await connect(wp.port);
  c.send({ type: 'hello', protocols: [1] });
  const hello = await c.next();
  const proof = sign(OWNER.privateKey, proofMessage(Buffer.from(hello.nonce, 'base64url'), DEVICE.id));
  c.send({
    type: 'auth', keyId: OWNER.entry.keyId, proof, phone: 'Test Phone', alerts: true, extension: false, timeZone: 'Europe/Istanbul', hour12: false,
  });
  assert.equal((await c.next()).type, 'welcome');
  assert.deepStrictEqual(clocks, [{ timeZone: 'Europe/Istanbul', hour12: false }]);
  c.send({ type: 'phone', phone: 'Test Phone', alerts: true, timeZone: 'America/New_York', hour12: true });
  c.send({ type: 'phone', phone: 'Test Phone', alerts: false });
  await until(() => clocks.length === 3, 'both phone messages');
  assert.deepStrictEqual(clocks.slice(1), [{ timeZone: 'America/New_York', hour12: true }, { timeZone: undefined, hour12: undefined }]);

  const other = await connect(wp.port);
  other.send({ type: 'hello', protocols: [1] });
  await other.next();
  other.send({ type: 'auth', keyId: OWNER.entry.keyId, proof: 'x', phone: 'x', alerts: true, extension: false, timeZone: 'Asia/Tokyo' });
  assert.deepStrictEqual(await other.next(), { type: 'refused', reason: 'unauthorized' });
  assert.equal(clocks.length, 3);
});

test('TLS 1.3 only, with the device key\'s certificate', async (t) => {
  const { wp } = await startPort(t);
  const c = await connect(wp.port);
  assert.equal(c.socket.getProtocol(), 'TLSv1.3');
  assert.equal(keyIdOf(c.socket.getPeerX509Certificate().publicKey), DEVICE.id);
  const old = await connect(wp.port, { maxVersion: 'TLSv1.2' });
  assert.equal(old.closed, true);
  assert.ok(old.error, 'TLS 1.2 is refused');
});

test('every connection is a full handshake: a phone offering a saved session gets none', async (t) => {
  const { wp } = await startPort(t);
  const first = await connect(wp.port);
  await until(() => first.session !== null, 'a session to save');
  first.socket.destroy();
  const second = await connect(wp.port, { session: first.session });
  assert.equal(second.socket.isSessionReused(), false);
  assert.equal(keyIdOf(second.socket.getPeerX509Certificate().publicKey), DEVICE.id, 'the certificate shown again');
});

test('no protocol in common: refused, unsupported_protocol', async (t) => {
  const { wp } = await startPort(t);
  const c = await connect(wp.port);
  c.send({ type: 'hello', protocols: [2, '1'] });
  assert.deepEqual(await c.next(), { type: 'refused', reason: 'unsupported_protocol' });
  await c.waitClosed();
});

test('a key her list does not have is refused, unauthorized, and Saillogger is asked for her phones', async (t) => {
  const { wp, seen } = await startPort(t);
  const c = await connect(wp.port);
  const { answer } = await handshake(c, phone());
  assert.deepEqual(answer, { type: 'refused', reason: 'unauthorized' });
  await c.waitClosed();
  assert.equal(seen.unknown, 1);
  assert.equal(wp.sessions.length, 0);
});

test('a proof that does not verify, a message that is malformed or out of turn: refused, unauthorized', async (t) => {
  const { wp, seen } = await startPort(t);
  const cases = {
    'a proof for another device key': async (c) => (await handshake(c, OWNER, { deviceKeyId: keyIdOf(phone().entry.key) })).answer,
    'a proof by another phone': async (c) => {
      c.send({ type: 'hello', protocols: [1] });
      const hello = await c.next();
      const proof = sign(CREW.privateKey, proofMessage(Buffer.from(hello.nonce, 'base64url'), DEVICE.id));
      c.send({ type: 'auth', keyId: OWNER.entry.keyId, proof, phone: 'x', alerts: true, extension: false });
      return c.next();
    },
    'not JSON': async (c) => {
      c.send('hello');
      return c.next();
    },
    'auth first': async (c) => {
      c.send({ type: 'auth', keyId: OWNER.entry.keyId, proof: 'x', phone: 'x', alerts: true, extension: false });
      return c.next();
    },
    'hello again': async (c) => {
      c.send({ type: 'hello', protocols: [1] });
      await c.next();
      c.send({ type: 'hello', protocols: [1] });
      return c.next();
    },
    'an auth without alerts': async (c) => {
      c.send({ type: 'hello', protocols: [1] });
      const hello = await c.next();
      const proof = sign(OWNER.privateKey, proofMessage(Buffer.from(hello.nonce, 'base64url'), DEVICE.id));
      c.send({ type: 'auth', keyId: OWNER.entry.keyId, proof, phone: 'x', extension: false });
      return c.next();
    },
    'a hello without protocols': async (c) => {
      c.send({ type: 'hello' });
      return c.next();
    },
  };
  for (const [what, run] of Object.entries(cases)) {
    const c = await connect(wp.port);
    assert.deepEqual(await run(c), { type: 'refused', reason: 'unauthorized' }, what);
    await c.waitClosed();
  }
  assert.equal(seen.unknown, 0);
  assert.equal(wp.sessions.length, 0);
});

test('a line from a phone longer than 16 KiB ends its connection, as soon as that much has come', async (t) => {
  const { wp, seen } = await startPort(t);
  assert.equal(DEFAULTS.maxLineBytes, 16 * 1024);
  const c = await session(wp.port);
  const pad = (bytes) => {
    const shell = JSON.stringify({ type: 'note', pad: '' });
    return JSON.stringify({ type: 'note', pad: 'x'.repeat(bytes - shell.length) });
  };
  c.send(pad(16 * 1024));
  await until(() => seen.messages.length === 1, 'the longest line there may be');
  assert.equal(c.closed, false);
  c.socket.write(pad(16 * 1024 + 1)); // no newline yet
  await c.waitClosed();
  assert.equal(seen.messages.length, 1);

  const early = await connect(wp.port);
  early.socket.write('x'.repeat(16 * 1024 + 1));
  await early.waitClosed();
});

test('a connection has 30 s to authenticate', async (t) => {
  const { wp } = await startPort(t, { timing: { authMs: 150 } });
  assert.equal(DEFAULTS.authMs, 30 * 1000);
  const silent = await connect(wp.port);
  const greeted = await connect(wp.port);
  greeted.send({ type: 'hello', protocols: [1] });
  await greeted.next();
  const started = Date.now();
  await silent.waitClosed();
  await greeted.waitClosed();
  assert.ok(Date.now() - started < 1000);
  const c = await session(wp.port);
  await sleep(300);
  assert.equal(c.closed, false, 'a session stays');
});

test('at most 2 connections wait from one address: a third closes its oldest', async (t) => {
  const { wp, seen } = await startPort(t);
  assert.equal(DEFAULTS.maxWaitingPerSource, 2);
  const first = await connect(wp.port);
  const second = await connect(wp.port);
  const third = await connect(wp.port);
  await first.waitClosed();
  await sleep(50);
  assert.match(seen.lines.at(-1), /: a newer connection took its place before its hello, \d+\.\d s after the plugin got to it$/);
  assert.deepEqual([second.closed, third.closed], [false, false]);
  const { answer } = await handshake(second);
  assert.equal(answer.type, 'welcome', 'it is not cut short');
});

test('at most 8 connections wait at once: then a new one is closed at once', async (t) => {
  const { wp, seen } = await startPort(t, { timing: { maxWaiting: 3, maxWaitingPerSource: 10 } });
  assert.equal(DEFAULTS.maxWaiting, 8);
  const waiting = [await connect(wp.port), await connect(wp.port), await connect(wp.port)];
  const late = await connect(wp.port);
  await late.waitClosed();
  assert.deepEqual(waiting.map((c) => c.closed), [false, false, false], 'nobody\'s handshake is cut short');
  assert.equal(seen.lines.at(-1), 'watch port: no session for 127.0.0.1: 3 connections wait for one already');
  const { answer } = await handshake(waiting[0]);
  assert.equal(answer.type, 'welcome');
  const now = await connect(wp.port);
  assert.equal(now.closed, false, 'room again');
});

test('a connection that gets no session is logged once: whose, why, how far it got, and how long after the plugin got to it', async (t) => {
  const { wp, seen } = await startPort(t, { timing: { authMs: 2000 } });
  const logged = () => seen.lines.filter((line) => /no session|refused/.test(line))
    .map((line) => line.replace(/\(ERR_\w+\)/, '(CODE)').replace(/\d+\.\d s after the plugin got to it$/, 'N s'));
  const expected = [];
  const now = async (...lines) => {
    expected.push(...lines.map((line) => `watch port: ${line}`));
    await until(() => logged().length >= expected.length, lines.at(-1), 10000);
    assert.deepEqual(logged(), expected);
  };

  const plain = net.connect({ host: '127.0.0.1', port: wp.port });
  await until(() => wp.status.waiting === 1, 'the connection');
  plain.destroy();
  await now('no session for 127.0.0.1: it closed the connection in the TLS handshake, N s');

  await connect(wp.port, { maxVersion: 'TLSv1.2' });
  await now('no session for 127.0.0.1: failed (CODE) in the TLS handshake, N s');

  const left = await connect(wp.port);
  await until(() => wp._waiting.size === 1 && [...wp._waiting][0].socket, 'TLS, on the plugin\'s side');
  left.socket.destroy();
  await now('no session for 127.0.0.1: it closed the connection before its hello, N s');

  net.connect({ host: '127.0.0.1', port: wp.port }).on('error', () => {}); // and says nothing
  await until(() => wp.status.waiting === 1, 'the silent one');
  const greeted = await connect(wp.port);
  greeted.send({ type: 'hello', protocols: [1] });
  await now('no session for 127.0.0.1: time ran out in the TLS handshake, N s', 'no session for 127.0.0.1: time ran out before its auth, N s');
  assert.ok(Number(/, (\d+\.\d) s after/.exec(seen.lines.at(-1))[1]) >= 2, seen.lines.at(-1));

  const stranger = await connect(wp.port);
  await handshake(stranger, phone());
  await stranger.waitClosed();
  await now('refused 127.0.0.1 (unauthorized)');

  const c = await session(wp.port);
  c.socket.destroy();
  await until(() => wp.sessions.length === 0, 'the session to close');
  assert.deepEqual(logged(), expected, 'nothing for one that had a session');
  assert.deepEqual(wp.status.stats, { connections: 7, dropped: 0, failed: 5, refused: 1, sessions: 1 });
});

test('a phone that gave up while Signal K was busy is logged as that, and never as one on another network', async (t) => {
  const { wp, seen } = await startPort(t);
  // Its own process, as this one is held until it has given up.
  const givesUp = (how) => execFileSync(process.execPath, ['-e',
    `const s = require('net').connect(${wp.port}, '127.0.0.1', () => { s.${how}(); s.on('close', () => process.exit()); });`]);
  givesUp('resetAndDestroy');
  await until(() => wp.status.stats.failed === 1, 'the one that reset its connection');
  assert.equal(seen.lines.at(-1), 'watch port: no session for a phone that gave up before the plugin got to it');
  givesUp('destroy');
  await until(() => wp.status.stats.failed === 2, 'the one that closed it');
  assert.match(seen.lines.at(-1), /: no session for 127\.0\.0\.1: it closed the connection in the TLS handshake, \d+\.\d s after the plugin got to it$/);
  assert.equal(wp.status.stats.dropped, 0);
});

test('with as many waiting as there is room for, a new connection is closed at once, even from an address with 2 waiting', async (t) => {
  const { wp } = await startPort(t, { timing: { maxWaiting: 2 } });
  const waiting = [await connect(wp.port), await connect(wp.port)];
  const late = await connect(wp.port);
  await late.waitClosed();
  await sleep(50);
  assert.deepEqual(waiting.map((c) => c.closed), [false, false], 'its address\'s oldest is not closed for it');
});

test('room for 16 sessions, then busy; a phone has one of each kind, the newer replacing the older', async (t) => {
  const { wp } = await startPort(t, { timing: { maxSessions: 3 } });
  assert.equal(DEFAULTS.maxSessions, 16);
  const app = await session(wp.port, OWNER);
  const extension = await session(wp.port, OWNER, { extension: true });
  const crew = await session(wp.port, CREW);
  assert.deepEqual(wp.sessions.map((s) => `${s.member} ${s.kind}`), ['7 app', '7 extension', '4821 app']);

  const full = await connect(wp.port);
  assert.deepEqual((await handshake(full, CREW, { extension: true })).answer, { type: 'refused', reason: 'busy' });
  await full.waitClosed();

  const newer = await session(wp.port, OWNER);
  assert.deepEqual(await app.next(), { type: 'refused', reason: 'replaced' });
  await app.waitClosed();
  assert.deepEqual([extension.closed, crew.closed, newer.closed], [false, false, false]);
  assert.deepEqual(wp.sessions.map((s) => `${s.member} ${s.kind}`), ['7 extension', '4821 app', '7 app']);
});

test('a ping straight after welcome, then every 15 s, with the watch\'s last check when there is one; a phone silent for 45 s is closed', async (t) => {
  let checkedAt;
  const { wp } = await startPort(t, {
    timing: { pingMs: 40, silenceMs: 200 },
    pingFields: () => ({ t: 1765000000000, ...(checkedAt !== undefined ? { checkedAt } : {}) }),
  });
  assert.deepEqual([DEFAULTS.pingMs, DEFAULTS.silenceMs], [15 * 1000, 45 * 1000]);
  const c = await connect(wp.port);
  assert.equal((await handshake(c)).answer.type, 'welcome');
  assert.deepEqual(await c.next(), { type: 'ping', t: 1765000000000 }, 'straight after welcome');
  assert.deepEqual(await c.next(), { type: 'ping', t: 1765000000000 });
  checkedAt = 1764999999500;
  assert.deepEqual(await c.next(), { type: 'ping', t: 1765000000000, checkedAt });

  // Answered, it stays; the phone's name and alerts change with its word.
  const until350 = Date.now() + 350;
  while (Date.now() < until350) {
    c.send({ type: 'pong', t: 1765000000000 });
    await sleep(30);
  }
  c.send({ type: 'phone', phone: 'Tom\'s iPhone', alerts: false });
  await until(() => wp.sessions[0].phone === 'Tom\'s iPhone', 'the new name');
  assert.equal(wp.sessions[0].alerts, false);
  assert.equal(c.closed, false);

  // Silent, it is closed.
  const silentFrom = Date.now();
  await c.waitClosed();
  assert.ok(Date.now() - silentFrom >= 150, 'not before its time');
  assert.equal(wp.sessions.length, 0);
});

test('a newer phones list that no longer has a session\'s key closes it, refused, unauthorized', async (t) => {
  const { wp } = await startPort(t);
  const owner = await session(wp.port, OWNER);
  const crew = await session(wp.port, CREW);
  wp.setPhones([{ ...OWNER.entry, role: 'crew', member: '8' }]);
  assert.deepEqual(await crew.next(), { type: 'refused', reason: 'unauthorized' });
  await crew.waitClosed();
  assert.equal(owner.closed, false);
  assert.deepEqual(wp.sessions.map((s) => [s.member, s.role]), [['8', 'crew']], 'the others take their entry as it is now');
  const again = await connect(wp.port);
  assert.deepEqual((await handshake(again, CREW)).answer, { type: 'refused', reason: 'unauthorized' });
});

test('stopping says why on every session, the extension\'s included, then closes them and the port, resolving once they have closed', async (t) => {
  for (const reason of ['restart', 'unpaired']) {
    const { wp, seen } = await startPort(t);
    const port = wp.port;
    const app = await session(port, OWNER);
    const extension = await session(port, OWNER, { extension: true });
    const waiting = await connect(port);
    await wp.stop(reason);
    assert.ok(app.closed && extension.closed, 'resolved once the sessions have closed');
    for (const c of [app, extension]) assert.deepEqual(await c.next(), { type: 'stopping', reason });
    await waiting.waitClosed();
    assert.equal(wp.port, null);
    assert.equal(seen.changes.at(-1), null, 'onChange says so');
    const after = await new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      socket.on('error', (err) => resolve(err.code));
      socket.on('connect', () => {
        socket.destroy();
        resolve('connected');
      });
    });
    assert.equal(after, 'ECONNREFUSED');
  }
});

test('after welcome: other types go to onMessage, and messages go to one session or to all', async (t) => {
  const { wp, seen } = await startPort(t);
  const owner = await session(wp.port, OWNER);
  const extension = await session(wp.port, CREW, { extension: true });
  owner.send({ type: 'drop', id: 'x', radius: 45 });
  owner.send('not JSON');
  await until(() => seen.messages.length === 1, 'the message');
  assert.deepEqual(seen.messages, [{ type: 'drop', id: 'x', radius: 45 }]);
  assert.equal(owner.closed, false, 'a malformed line after welcome is ignored');
  const [first] = wp.sessions;
  assert.equal(wp.send(first, { type: 'state', anchor: null }), true);
  assert.deepEqual(await owner.next(), { type: 'state', anchor: null });
  wp.broadcast({ type: 'alarm', action: 'test' });
  assert.deepEqual(await owner.next(), { type: 'alarm', action: 'test' });
  assert.deepEqual(await extension.next(), { type: 'alarm', action: 'test' });
  wp.broadcast({ type: 'state' }, (s) => s.kind === 'app');
  assert.deepEqual(await owner.next(), { type: 'state' });
  await sleep(50);
  assert.equal(extension.lines.length, extension.read, 'only those taken');
});

test('port 3858, or one the system gives when another program holds it', async (t) => {
  assert.equal(constants.WATCH_PORT, 3858);
  assert.equal(new WatchPort({ key: DEVICE.key, cert: DEVICE.cert, keyId: DEVICE.id }).wantedPort, 3858);
  const holder = net.createServer();
  await new Promise((resolve) => holder.listen(0, '127.0.0.1', resolve));
  t.after(() => holder.close());
  const held = holder.address().port;
  const { wp, lines, changes } = await startPort(t, { port: held });
  assert.notEqual(wp.port, held);
  assert.deepEqual(changes, [wp.port], 'onChange gives the port it listens on');
  assert.ok(lines.includes(`watch port: port ${held} is in use on 127.0.0.1: another is taken`));
  assert.deepEqual(wp.status.listening, [{ address: '127.0.0.1', port: wp.port }]);
  const c = await session(wp.port);
  assert.equal(c.closed, false);
});

test('another program holding the port on a later address moves every address to a port the system gives', async (t) => {
  const v6 = await new Promise((resolve) => {
    const server = net.createServer();
    server.on('error', () => resolve(false));
    server.listen(0, '::1', () => server.close(() => resolve(true)));
  });
  if (!v6) {
    t.skip('no IPv6 loopback here');
    return;
  }
  const holder = net.createServer();
  await new Promise((resolve) => holder.listen(0, '127.0.0.1', resolve));
  t.after(() => holder.close());
  const held = holder.address().port;
  const IPV6_LOOPBACK = { name: 'test0', address: '::1', family: 'IPv6', prefix: 128 };
  const { wp, lines } = await startPort(t, { port: held, addresses: () => [IPV6_LOOPBACK, LOOPBACK] });
  await until(() => wp.status.listening.length === 2, 'both addresses');
  assert.notEqual(wp.port, held);
  assert.deepEqual(wp.status.listening.map((l) => l.port), [wp.port, wp.port]);
  assert.ok(lines.includes(`watch port: port ${held} is in use on 127.0.0.1: another is taken, for every address`));
});

test('the status holds when a listener\'s address can no longer be read, its interface gone', async (t) => {
  const { wp } = await startPort(t);
  for (const entry of wp._listeners.values()) {
    entry.server.address = () => { throw Object.assign(new Error('ENXIO: no such device or address, uv_if_indextoiid'), { code: 'ENXIO' }); };
  }
  assert.deepEqual(wp.status.listening, [{ address: '127.0.0.1', port: wp.port }]);
});

test('a key or certificate that cannot be used throws at once', () => {
  assert.throws(() => new WatchPort({ key: 'not a key', cert: DEVICE.cert, keyId: DEVICE.id }));
});

test('a source off the link is closed at once', async (t) => {
  const other = await new Promise((resolve) => {
    const server = net.createServer();
    server.on('error', () => resolve(null));
    server.listen(0, '127.0.0.2', () => server.close(() => resolve('127.0.0.2')));
  });
  if (!other) {
    t.skip('no second loopback address here');
    return;
  }
  const { wp } = await startPort(t, { addresses: () => [{ ...LOOPBACK, prefix: 32 }] });
  const offLink = await connect(wp.port, { localAddress: other });
  assert.equal(offLink.closed, true);
  assert.equal(wp.status.stats.dropped, 1);
});
