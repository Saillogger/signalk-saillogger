'use strict';

/*
 * A phone, as Anchor Alarm by Saillogger is one to the watch port: its key,
 * its entry in her phones list, and its connection over TLS, on loopback.
 */

const assert = require('node:assert');
const crypto = require('crypto');
const tls = require('tls');
const { keyIdOf } = require('../../lib/pairing/device-key');
const { proofMessage } = require('../../lib/local/phones');
const { sleep } = require('./fakes');

/** A phone: its key, and its entry as her phones list has it. */
function phone({ role = 'crew', member = '4821' } = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { kty, crv, x, y } = publicKey.export({ format: 'jwk' });
  const key = { kty, crv, x, y };
  return { privateKey, entry: { keyId: keyIdOf(key), key, role, member } };
}

async function until(predicate, what, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/**
 * A connection as a phone makes it to `port` on loopback, once TLS is up
 * or it closed: the lines it got, and send(), next() and waitClosed().
 */
function connect(port, options = {}) {
  return new Promise((resolve) => {
    const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, ...options });
    const c = { socket, lines: [], read: 0, closed: false, error: null, session: null };
    let partial = '';
    socket.setEncoding('utf8');
    socket.on('session', (session) => { c.session = session; });
    socket.on('data', (text) => {
      partial += text;
      for (let i = partial.indexOf('\n'); i !== -1; i = partial.indexOf('\n')) {
        c.lines.push(JSON.parse(partial.slice(0, i)));
        partial = partial.slice(i + 1);
      }
    });
    socket.on('error', (err) => { c.error = err; });
    socket.on('close', () => {
      c.closed = true;
      resolve(c);
    });
    socket.on('secureConnect', () => resolve(c));
    c.send = (message) => socket.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`);
    c.next = async (ms = 2000) => {
      await until(() => c.lines.length > c.read || c.closed, 'a line', ms);
      if (c.lines.length > c.read) return c.lines[c.read++];
      return null;
    };
    c.waitClosed = (ms = 2000) => until(() => c.closed, 'the connection to close', ms);
  });
}

const sign = (privateKey, message) => crypto.sign('sha256', message, { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');

/**
 * The phone's hello and auth on `c`, its proof for the device key whose id
 * is `deviceKeyId`: the device's hello, and its answer to the auth.
 */
async function handshake(c, who, { deviceKeyId, extension = false, name = 'Ayşe\'s iPhone' }) {
  c.send({ type: 'hello', protocols: [1], app: 'ios/1.0.0' });
  const hello = await c.next();
  const proof = sign(who.privateKey, proofMessage(Buffer.from(hello.nonce, 'base64url'), deviceKeyId));
  c.send({ type: 'auth', keyId: who.entry.keyId, proof, phone: name, alerts: true, extension });
  return { hello, answer: await c.next() };
}

module.exports = { phone, connect, sign, handshake };
