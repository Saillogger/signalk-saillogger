/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * A WebSocket client (RFC 6455) on Node's own net and tls modules, as much
 * as the relay needs: text messages, over TLS.
 *
 *   - wss:// only, the server's certificate checked as for any TLS
 *     connection; ws:// only with `plain`, as tests give it.
 *   - The upgrade asks for no extension and no subprotocol, so nothing is
 *     compressed: an answer with either, or without the right
 *     Sec-WebSocket-Accept, fails the connection.
 *   - Each message it sends is one text frame, masked, of at most
 *     maxSendBytes (256 KiB, the relay's limit): send() sends nothing
 *     bigger.
 *   - The frames it gets must not be masked, nor use the bits extensions
 *     would. A message may come in fragments; each frame, and the message
 *     whole, at most maxFrameBytes (64 KiB), else it closes with 1009. A
 *     text message must be UTF-8, else it closes with 1007. Binary
 *     messages are not taken.
 *   - At most maxFrames (200) frames of any kind, control frames and
 *     fragments too, in each framesMs (10 s): one more, and it closes with
 *     1008, and reads nothing more, so that frames sent faster cannot hold
 *     the event loop.
 *   - A ping is answered with a pong. A close is answered with its code,
 *     and the connection ends; one this end starts waits closeMs at most
 *     for its answer.
 *   - The connection, TLS and the upgrade have connectMs in all.
 *   - What is sent waits for the other end to take it, maxBufferedBytes
 *     (4 MiB) at most: beyond that, the connection is dropped.
 *
 * Events: 'open'; 'message' (text); 'frame', for each frame that comes, of
 * any kind; 'close' (code, why), once: the code the other end closed
 * with, or the one this end closed with first, or 1006 when it ended
 * without one; `why` only for what this end found, such as a connection
 * refused, or an upgrade refused with the status line it answered, in
 * printable characters, never a close's reason.
 */

'use strict';

const buffer = require('buffer');
const crypto = require('crypto');
const net = require('net');
const { performance } = require('perf_hooks');
const tls = require('tls');
const { EventEmitter } = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const DEFAULTS = Object.freeze({
  connectMs: 10 * 1000, // for the connection, TLS and the upgrade, in all
  closeMs: 3 * 1000, // for the answer to a close this end starts
  maxFrameBytes: 64 * 1024, // a frame, or a message, that comes
  maxSendBytes: 256 * 1024, // a message sent
  maxUpgradeBytes: 16 * 1024, // the answer to the upgrade
  maxBufferedBytes: 8 * 1024 * 1024, // sent, waiting for the other end to take it: more than 32 phones get as they start looking (relay.js)
  maxFrames: 200, // frames that come, of any kind, in each framesMs
  framesMs: 10 * 1000,
});

// Opcodes.
const CONTINUATION = 0x0;
const TEXT = 0x1;
const BINARY = 0x2;
const CLOSE = 0x8;
const PING = 0x9;
const PONG = 0xa;
const OPCODES = new Set([CONTINUATION, TEXT, BINARY, CLOSE, PING, PONG]);

// Close codes this end uses.
const ABNORMAL = 1006; // never sent: the connection ended without a close
const NO_CODE = 1005; // never sent: a close without a code
const PROTOCOL_ERROR = 1002;
const NOT_UTF8 = 1007;
const TOO_MANY = 1008; // a policy broken: too many frames
const TOO_BIG = 1009;

const CONNECTING = 'connecting';
const OPEN = 'open';
const CLOSING = 'closing';
const CLOSED = 'closed';

const EMPTY = Buffer.alloc(0);

/** Whether `bytes` are UTF-8, by decoding them and back: as Node's buffer.isUtf8 tells, for a Node before 18.14 without it. */
function roundTrips(bytes) {
  return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
}

// Whether bytes are UTF-8: neither needs ICU, which a Node built without it lacks.
const isUtf8 = typeof buffer.isUtf8 === 'function' ? buffer.isUtf8 : roundTrips;

/** A close frame's payload: the code, then the reason, at most 123 bytes of it. */
function closePayload(code, reason = '') {
  const text = Buffer.from(reason, 'utf8').subarray(0, 123);
  const payload = Buffer.alloc(2 + text.length);
  payload.writeUInt16BE(code, 0);
  text.copy(payload, 2);
  return payload;
}

/** The headers of an upgrade's answer, by lower-case name, each repeated one joined with commas; and its status line. */
function parseHead(head) {
  const [status, ...lines] = head.split('\r\n');
  const headers = new Map();
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value);
  }
  return { status, headers };
}

class WebSocket extends EventEmitter {
  /**
   * @param {string} url       wss://, or ws:// with `plain`
   * @param {object} headers   more headers for the upgrade, such as User-Agent
   * @param {boolean} plain    ws:// allowed (tests)
   * @param {object} tlsOptions  for tls.connect, such as a CA (tests)
   * @param {object} timing    in place of DEFAULTS
   */
  constructor(url, { headers = {}, plain = false, tlsOptions = {}, timing = {} } = {}) {
    super();
    const target = new URL(url);
    const secure = target.protocol === 'wss:';
    if (!secure && !(plain && target.protocol === 'ws:')) throw new Error(`not a wss:// URL (${target.protocol})`);
    this.url = url;
    this.timing = { ...DEFAULTS, ...timing };
    this.state = CONNECTING;
    this._target = target;
    this._headers = headers;
    this._key = crypto.randomBytes(16).toString('base64');
    this._buffer = EMPTY;
    this._fragments = null; // a message coming in fragments: { opcode, parts, length }
    this._code = null; // the close code to tell, once known
    this._why = ''; // what this end found
    this._error = null;
    this._closeTimer = null;
    this._windowAt = -Infinity; // when the frames counted began to come
    this._counted = 0; // the frames that came since
    this._deaf = false; // too many came: nothing more is read
    const host = target.hostname.replace(/^\[|\]$/g, '');
    const port = Number(target.port) || (secure ? 443 : 80);
    this.socket = secure
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, ALPNProtocols: ['http/1.1'], ...tlsOptions })
      : net.connect({ host, port });
    this.socket.setNoDelay(true);
    this._connectTimer = setTimeout(() => this._fail(ABNORMAL, 'no connection in time'), this.timing.connectMs);
    this.socket.once(secure ? 'secureConnect' : 'connect', () => this._upgrade());
    this.socket.on('data', (chunk) => this._data(chunk));
    this.socket.on('error', (err) => {
      this._error = err;
    });
    this.socket.on('close', () => this._ended());
  }

  /** Sends `text` as one text frame: false, and nothing sent, unless open, at most maxSendBytes, and taken. */
  send(text) {
    if (this.state !== OPEN) return false;
    const payload = Buffer.from(String(text), 'utf8');
    if (payload.length > this.timing.maxSendBytes) return false;
    return this._write(TEXT, payload);
  }

  /** Closes with `code`: the connection ends once the other end answers, or closeMs later. */
  close(code = 1000, reason = '') {
    if (this.state === CLOSING || this.state === CLOSED) return;
    if (this.state === CONNECTING) {
      this._fail(code, 'closed before it opened');
      return;
    }
    this._code = code;
    this._closing(closePayload(code, reason));
  }

  // ---- the upgrade ----

  _upgrade() {
    const t = this._target;
    const lines = [
      `GET ${t.pathname || '/'}${t.search} HTTP/1.1`,
      `Host: ${t.host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${this._key}`,
      'Sec-WebSocket-Version: 13',
      ...Object.entries(this._headers).map(([name, value]) => `${name}: ${value}`).filter((line) => !/[\r\n]/.test(line)),
    ];
    this.socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  }

  /** Why the upgrade's answer `head` fails the connection, or null when it is good. */
  _refusal(head) {
    const { status, headers } = parseHead(head);
    if (!/^HTTP\/1\.1 101( |$)/.test(status)) return `the upgrade answered ${status.slice(0, 64).replace(/[^\x20-\x7e]/g, '?')}`;
    if ((headers.get('upgrade') || '').toLowerCase() !== 'websocket') return 'the upgrade answered without Upgrade: websocket';
    const connection = (headers.get('connection') || '').toLowerCase().split(',').map((token) => token.trim());
    if (!connection.includes('upgrade')) return 'the upgrade answered without Connection: Upgrade';
    const accept = crypto.createHash('sha1').update(`${this._key}${GUID}`).digest('base64');
    if (headers.get('sec-websocket-accept') !== accept) return 'the upgrade answered with a wrong Sec-WebSocket-Accept';
    if (headers.has('sec-websocket-extensions')) return 'the upgrade answered with an extension not asked for';
    if (headers.has('sec-websocket-protocol')) return 'the upgrade answered with a subprotocol not asked for';
    return null;
  }

  _data(chunk) {
    if (this.state === CLOSED || this._deaf) return;
    this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;
    if (this.state === CONNECTING) {
      const end = this._buffer.indexOf('\r\n\r\n');
      if (end === -1) {
        if (this._buffer.length > this.timing.maxUpgradeBytes) this._fail(ABNORMAL, 'the upgrade\'s answer is too long');
        return;
      }
      const refusal = this._refusal(this._buffer.subarray(0, end).toString('latin1'));
      if (refusal) {
        this._fail(ABNORMAL, refusal);
        return;
      }
      this._buffer = this._buffer.subarray(end + 4);
      clearTimeout(this._connectTimer);
      this.state = OPEN;
      this.emit('open');
    }
    this._frames();
  }

  // ---- frames ----

  /** Takes every whole frame in the buffer, until the connection is dropped, or too many have come. */
  _frames() {
    while ((this.state === OPEN || this.state === CLOSING) && !this.socket.destroyed) {
      const frame = this._next();
      if (!frame) return;
      if (frame.error) {
        this._fail(frame.error, frame.why);
        return;
      }
      if (this._tooMany()) {
        this._deaf = true;
        this._buffer = EMPTY;
        this._fail(TOO_MANY, 'too many frames');
        return;
      }
      this._frame(frame);
    }
  }

  /** Counts a frame that came: whether it is more than maxFrames in this framesMs. */
  _tooMany() {
    const now = performance.now();
    if (now - this._windowAt >= this.timing.framesMs) {
      this._windowAt = now;
      this._counted = 0;
    }
    this._counted += 1;
    return this._counted > this.timing.maxFrames;
  }

  /** The next whole frame in the buffer, taken from it: { fin, opcode, payload }, { error, why }, or null for none yet. */
  _next() {
    const b = this._buffer;
    if (b.length < 2) return null;
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    let length = b[1] & 0x7f;
    let offset = 2;
    if (b[0] & 0x70) return { error: PROTOCOL_ERROR, why: 'a frame with the bits of an extension' };
    if (b[1] & 0x80) return { error: PROTOCOL_ERROR, why: 'a masked frame' };
    if (!OPCODES.has(opcode)) return { error: PROTOCOL_ERROR, why: `a frame of opcode ${opcode}` };
    if (length === 126) {
      if (b.length < 4) return null;
      length = b.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (b.length < 10) return null;
      length = b.readUInt32BE(2) * 2 ** 32 + b.readUInt32BE(6);
      offset = 10;
    }
    if (opcode >= CLOSE && (!fin || length > 125)) return { error: PROTOCOL_ERROR, why: 'a control frame fragmented or too long' };
    if (length > this.timing.maxFrameBytes) return { error: TOO_BIG, why: `a frame of ${length} bytes` };
    if (b.length < offset + length) return null;
    this._buffer = b.subarray(offset + length);
    return { fin, opcode, payload: b.subarray(offset, offset + length) };
  }

  _frame({ fin, opcode, payload }) {
    this.emit('frame');
    if (opcode === CLOSE) {
      this._closed(payload);
      return;
    }
    if (this.state !== OPEN) return; // closing: only the answer counts
    if (opcode === PING) {
      this._write(PONG, payload);
      return;
    }
    if (opcode === PONG) return;
    if (opcode !== CONTINUATION) {
      if (this._fragments) {
        this._fail(PROTOCOL_ERROR, 'a message begun inside another');
        return;
      }
      if (fin) this._message(opcode, payload);
      else this._fragments = { opcode, parts: payload.length ? [Buffer.from(payload)] : [], length: payload.length };
      return;
    }
    const fragments = this._fragments;
    if (!fragments) {
      this._fail(PROTOCOL_ERROR, 'a continuation without a message');
      return;
    }
    fragments.length += payload.length;
    if (fragments.length > this.timing.maxFrameBytes) {
      this._fail(TOO_BIG, `a message of more than ${this.timing.maxFrameBytes} bytes`);
      return;
    }
    if (payload.length) fragments.parts.push(Buffer.from(payload)); // a copy: the chunk it came in is let go
    if (!fin) return;
    this._fragments = null;
    this._message(fragments.opcode, Buffer.concat(fragments.parts));
  }

  _message(opcode, payload) {
    if (opcode !== TEXT) return; // binary is not taken
    if (!isUtf8(payload)) {
      this._fail(NOT_UTF8, 'a text message that is not UTF-8');
      return;
    }
    this.emit('message', payload.toString('utf8')); // a BOM kept, as U+FEFF, where TextDecoder would strip it
  }

  /** The other end's close: answered with its code, unless it answers this end's; then the connection ends. */
  _closed(payload) {
    if (payload.length === 1) {
      this._fail(PROTOCOL_ERROR, 'a close with a broken code');
      return;
    }
    if (this.state === OPEN) {
      this._code = payload.length >= 2 ? payload.readUInt16BE(0) : NO_CODE;
      this._closing(this._code === NO_CODE ? EMPTY : closePayload(this._code));
    }
    this.socket.end();
  }

  /** Sends a close with `payload`, then waits closeMs at most for the connection to end. */
  _closing(payload) {
    this.state = CLOSING;
    this._fragments = null;
    this._write(CLOSE, payload);
    this._closeTimer = setTimeout(() => this.socket.destroy(), this.timing.closeMs);
  }

  /** Fails the connection with `code`: an open one is closed with it, any other ended at once. */
  _fail(code, why) {
    if (this.state === CLOSED) return;
    this._why = this._why || why;
    if (this.state === OPEN) {
      this._code = code;
      this._closing(closePayload(code));
      this.socket.end();
      return;
    }
    if (this._code === null) this._code = code;
    this.socket.destroy();
  }

  /**
   * A frame, masked: one frame whole, so that nothing comes between its
   * parts. False, and the connection dropped, when the other end has left
   * more than maxBufferedBytes waiting.
   */
  _write(opcode, payload) {
    if (this.socket.destroyed) return false;
    if (this.socket.writableLength > this.timing.maxBufferedBytes) {
      this._why = this._why || 'what is sent is not taken';
      this.socket.destroy();
      return false;
    }
    const length = payload.length;
    const head = length < 126 ? 2 : length < 65536 ? 4 : 10;
    const frame = Buffer.allocUnsafe(head + 4 + length);
    frame[0] = 0x80 | opcode;
    if (head === 2) {
      frame[1] = 0x80 | length;
    } else if (head === 4) {
      frame[1] = 0x80 | 126;
      frame.writeUInt16BE(length, 2);
    } else {
      frame[1] = 0x80 | 127;
      frame.writeUInt32BE(Math.floor(length / 2 ** 32), 2);
      frame.writeUInt32BE(length % 2 ** 32, 6);
    }
    const mask = crypto.randomBytes(4);
    mask.copy(frame, head);
    for (let i = 0; i < length; i++) frame[head + 4 + i] = payload[i] ^ mask[i & 3];
    this.socket.write(frame);
    return true;
  }

  /** The connection has ended: 'close', once. */
  _ended() {
    if (this.state === CLOSED) return;
    clearTimeout(this._connectTimer);
    clearTimeout(this._closeTimer);
    this.state = CLOSED;
    const code = this._code === null ? ABNORMAL : this._code;
    const why = this._why || (code === ABNORMAL && this._error ? this._error.code || this._error.message : '');
    this.emit('close', code, why);
  }
}

module.exports = { WebSocket, DEFAULTS, GUID, isUtf8, roundTrips };
