'use strict';

/*
 * A stand-in for Saillogger's relay: a WebSocket server (RFC 6455) on
 * loopback, plain ws://, or wss:// with a certificate given, its handshake
 * and frames written out here, apart
 * from the plugin's client. Each connection records what it got: the
 * upgrade's request, every frame (whether it came masked, and with what
 * key, then unmasked), the text messages, as JSON, and the close code; and
 * the test sends what frames it likes, broken ones too. A close is
 * answered with its code. With `viewersFirst`, it answers the first hello
 * on a connection with viewers [], as the relay does once it takes one.
 */

const assert = require('node:assert');
const crypto = require('crypto');
const net = require('net');
const tls = require('tls');
const { sleep } = require('./fakes');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const TEXT = 0x1;
const BINARY = 0x2;
const CLOSE = 0x8;
const PING = 0x9;
const PONG = 0xa;

function acceptOf(key) {
  return crypto.createHash('sha1').update(`${key}${GUID}`).digest('base64');
}

async function until(predicate, what, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** A frame as a server sends it: FIN unless `fin` is false, unmasked unless `mask`, with the RSV bits `rsv`. */
function frame(opcode, payload = Buffer.alloc(0), { fin = true, mask = false, rsv = 0 } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const length = data.length;
  const head = length < 126 ? 2 : length < 65536 ? 4 : 10;
  const out = Buffer.alloc(head + (mask ? 4 : 0) + length);
  out[0] = (fin ? 0x80 : 0) | (rsv << 4) | opcode;
  if (head === 2) {
    out[1] = length;
  } else if (head === 4) {
    out[1] = 126;
    out.writeUInt16BE(length, 2);
  } else {
    out[1] = 127;
    out.writeUInt32BE(Math.floor(length / 2 ** 32), 2);
    out.writeUInt32BE(length % 2 ** 32, 6);
  }
  if (mask) {
    out[1] |= 0x80;
    const key = crypto.randomBytes(4);
    key.copy(out, head);
    for (let i = 0; i < length; i++) out[head + 4 + i] = data[i] ^ key[i & 3];
  } else {
    data.copy(out, head);
  }
  return out;
}

/** A close frame's payload: the code, then the reason. */
function closePayload(code, reason = '') {
  const text = Buffer.from(reason, 'utf8');
  const out = Buffer.alloc(2 + text.length);
  out.writeUInt16BE(code, 0);
  text.copy(out, 2);
  return out;
}

/** One connection to the stand-in: what the client sent, and what the test sends it. */
class Connection {
  constructor(socket, relay = null) {
    this.socket = socket;
    this.relay = relay; // the stand-in, for viewersFirst
    this.helloed = false;
    this.request = null; // { line, path, headers }, once the upgrade came
    this.frames = []; // { fin, opcode, masked, key (its masking key, in hex), payload }
    this.texts = []; // text messages, as sent
    this.messages = []; // text messages, as JSON (null for one that is not)
    this.read = 0; // messages taken by next()
    this.pongs = [];
    this.closeCode = null; // the code of the client's close, once it came
    this.closed = false;
    this._buffer = Buffer.alloc(0);
    this._closeSent = false;
  }

  /** Sends `message`, JSON unless a string, as one text frame. */
  send(message) {
    this.sendRaw(frame(TEXT, typeof message === 'string' ? message : JSON.stringify(message)));
  }

  sendRaw(bytes) {
    if (!this.socket.destroyed) this.socket.write(bytes);
  }

  ping(payload = '') {
    this.sendRaw(frame(PING, payload));
  }

  /** Closes with `code`, as the relay does: the client answers, then the connection ends. */
  close(code, reason = '') {
    this._closeSent = true;
    this.sendRaw(frame(CLOSE, code === undefined ? Buffer.alloc(0) : closePayload(code, reason)));
  }

  destroy() {
    this.socket.destroy();
  }

  /** The next message, as JSON, that `which` takes, skipping those it does not: null once closed. */
  async next(which = () => true, ms = 4000) {
    const find = () => {
      for (let i = this.read; i < this.messages.length; i++) {
        if (which(this.messages[i])) return i;
      }
      return -1;
    };
    await until(() => find() !== -1 || this.closed, 'a message from the plugin', ms);
    const i = find();
    if (i === -1) return null;
    this.read = i + 1;
    return this.messages[i];
  }

  /** The next message of type `type`. */
  nextOf(type, ms) {
    return this.next((m) => m && m.type === type, ms);
  }

  waitClosed(ms = 4000) {
    return until(() => this.closed, 'the connection to close', ms);
  }

  _data(chunk) {
    this._buffer = Buffer.concat([this._buffer, chunk]);
    for (;;) {
      const b = this._buffer;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let length = b[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (b.length < 4) return;
        length = b.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (b.length < 10) return;
        length = b.readUInt32BE(2) * 2 ** 32 + b.readUInt32BE(6);
        offset = 10;
      }
      const key = masked ? b.subarray(offset, offset + 4) : null;
      if (masked) offset += 4;
      if (b.length < offset + length) return;
      const payload = Buffer.from(b.subarray(offset, offset + length));
      if (key) for (let i = 0; i < payload.length; i++) payload[i] ^= key[i & 3];
      this._buffer = b.subarray(offset + length);
      this._frame({ fin, opcode, masked, key: key ? key.toString('hex') : null, payload });
    }
  }

  _frame(f) {
    this.frames.push(f);
    if (f.opcode === TEXT) {
      const text = f.payload.toString('utf8');
      this.texts.push(text);
      let message = null;
      try {
        message = JSON.parse(text);
      } catch (err) {
        // kept as null
      }
      this.messages.push(message);
      if (message && message.type === 'hello' && !this.helloed) {
        this.helloed = true;
        if (this.relay && this.relay.viewersFirst) this.send({ type: 'viewers', phones: [] });
      }
    } else if (f.opcode === PING) {
      this.sendRaw(frame(PONG, f.payload));
    } else if (f.opcode === PONG) {
      this.pongs.push(f.payload.toString('utf8'));
    } else if (f.opcode === CLOSE) {
      this.closeCode = f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 1005;
      if (!this._closeSent) {
        this._closeSent = true;
        this.sendRaw(frame(CLOSE, f.payload.subarray(0, 2)));
      }
      this.socket.end();
    }
  }
}

/**
 * The stand-in. `answer(request, key)` gives the upgrade's answer as text,
 * or null to give none; by default a good one, with the right accept.
 * With `secure`, { key, cert }, it is a wss:// one. `viewersFirst` is read
 * as each connection's first hello comes, so a test may change it between
 * them.
 */
class TestRelay {
  constructor({ answer = null, secure = null, viewersFirst = false } = {}) {
    this.answer = answer || ((request, key) => TestRelay.upgrade(acceptOf(key)));
    this.viewersFirst = viewersFirst;
    this.connections = [];
    this.secure = Boolean(secure);
    this.server = secure
      ? tls.createServer(secure, (socket) => this._connection(socket))
      : net.createServer((socket) => this._connection(socket));
  }

  /** A 101 answer with `accept`, and `extra` header lines. */
  static upgrade(accept, extra = []) {
    return ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${accept}`, ...extra, '', ''].join('\r\n');
  }

  listen() {
    return new Promise((resolve) => {
      this.server.listen(0, '127.0.0.1', () => {
        this.port = this.server.address().port;
        this.url = `${this.secure ? 'wss' : 'ws'}://127.0.0.1:${this.port}/boat`;
        resolve(this.url);
      });
    });
  }

  /** Connection number `n` (from 1), once it has come: upgraded, unless the test answered otherwise. */
  async connection(n = 1, ms = 4000) {
    await until(() => this.connections.length >= n && this.connections[n - 1].request, `connection ${n}`, ms);
    return this.connections[n - 1];
  }

  /** The connections still open. */
  get open() {
    return this.connections.filter((c) => !c.closed);
  }

  close() {
    for (const c of this.connections) c.destroy();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  _connection(socket) {
    const c = new Connection(socket, this);
    this.connections.push(c);
    socket.on('error', () => {});
    socket.on('close', () => {
      c.closed = true;
    });
    let head = Buffer.alloc(0);
    const onData = (chunk) => {
      if (c.request) {
        c._data(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end === -1) return;
      const [line, ...lines] = head.subarray(0, end).toString('latin1').split('\r\n');
      const headers = {};
      for (const l of lines) {
        const colon = l.indexOf(':');
        headers[l.slice(0, colon).trim().toLowerCase()] = l.slice(colon + 1).trim();
      }
      c.request = { line, path: line.split(' ')[1], headers };
      const answer = this.answer(c.request, headers['sec-websocket-key']);
      if (answer !== null) socket.write(answer);
      const rest = head.subarray(end + 4);
      if (rest.length) c._data(rest);
    };
    socket.on('data', onData);
  }
}

module.exports = { TestRelay, frame, closePayload, acceptOf, until, TEXT, BINARY, CLOSE, PING, PONG };
