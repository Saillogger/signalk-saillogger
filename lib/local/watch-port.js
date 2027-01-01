/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The watch port: where Anchor Alarm by Saillogger opens a session with the
 * plugin, over TLS 1.3, with the device key's certificate.
 *
 *   - On each LAN address, as the local API is (lan.js), on port 3858, or,
 *     when another program holds it on any of them, on one the system gives,
 *     the same on every address: mDNS and /info say which. A connection from
 *     a source that is not on-link is closed at once. The addresses are
 *     looked at again every minute.
 *   - Every connection is a full handshake that shows the certificate:
 *     TLS 1.3 still sends a session ticket, but the session it names is
 *     kept nowhere, so one offered back is not resumed. No early data.
 *   - One JSON object a line, each ending in \n. A line from a phone longer
 *     than 16 KiB ends its connection.
 *   - The handshake: the phone's hello, the device's hello with a fresh
 *     nonce, then the phone's auth, whose key must be in her phones list
 *     (phones.js) and whose proof must verify with it. Then welcome, or
 *     refused with the reason, and the connection closes.
 *   - A connection has 30 s to authenticate: a small device can keep Signal K
 *     from answering for seconds at a time, and it answers three times before
 *     a session opens. At most 8 wait at once, and 2 from one address: a
 *     third from that address closes its oldest, and with 8 waiting a new
 *     one is closed at once. There is room for 16 sessions, and a phone has
 *     one of each kind, app or extension: the newer replaces the older.
 *   - A ping on every session straight after what it opens with
 *     (onWelcome), written in the same step so that nothing comes between,
 *     then every 15 s; a session the phone has said nothing on for 45 s is
 *     closed. A newer phones list that no longer has a session's key closes
 *     it. Stopping, the device says why on every session, then closes them.
 *   - A connection that gets no session is logged: whose, why, how far it
 *     got, and how long after the plugin got to it. While Signal K is busy, a
 *     connection waits for that, and a phone may have given up by then.
 *
 * What a session carries after welcome comes through the hooks: onWelcome,
 * onMessage, send() and broadcast().
 */

'use strict';

const crypto = require('crypto');
const { performance } = require('perf_hooks');
const tls = require('tls');
const { lanAddresses, isOnLink, bindAddress, plainAddress } = require('./lan');
const { proofMessage, verifyProof } = require('./phones');
const { VERSION, WATCH_PORT, DEVICE_KIND, SECOND, MINUTE } = require('../constants');

// The session protocols the plugin speaks.
const PROTOCOLS = Object.freeze([1]);

const DEFAULTS = Object.freeze({
  recheckMs: MINUTE, // how often the LAN addresses are looked at
  authMs: 30 * SECOND, // for a connection to authenticate
  pingMs: 15 * SECOND,
  silenceMs: 45 * SECOND, // a session the phone says nothing on for this long is closed
  closeMs: 2 * SECOND, // for a closing connection's last lines to go, at most
  maxLineBytes: 16 * 1024,
  maxWaiting: 8, // connections not authenticated yet, at once,
  maxWaitingPerSource: 2, // and from one address
  maxSessions: 16,
});

const NAME_MAX = 64; // characters of a phone's name

// What a connection is doing.
const WAITING = 'waiting'; // for the TLS handshake
const HELLO = 'hello'; // for the phone's hello
const AUTH = 'auth'; // for its auth
const SESSION = 'session'; // authenticated
const CLOSED = 'closed';

// How far one that got no session had come, for the log.
const HOW_FAR = Object.freeze({ [WAITING]: 'in the TLS handshake', [HELLO]: 'before its hello', [AUTH]: 'before its auth' });
const LEFT = 'it closed the connection';

const NEWLINE = 0x0a;
const EMPTY = Buffer.alloc(0);

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function keyOf(local) {
  return `${local.name}|${local.address}|${local.prefix}`;
}

function nameOf(text) {
  return Array.from(text).slice(0, NAME_MAX).join('');
}

/** Resolves once `socket` has closed. */
function closed(socket) {
  return socket.destroyed ? Promise.resolve() : new Promise((resolve) => socket.once('close', resolve));
}

class WatchPort {
  /**
   * @param {string} key, cert   the device key and its certificate, PEM
   * @param {string} keyId       the device key's id
   * @param {object[]} phones    her phones list (phones.js)
   * @param {number} port        the port wanted, on every address
   * @param {function} addresses () => the LAN addresses, [{ name, address, family, prefix }]
   * @param {function} pingFields () => what a ping carries: { t, checkedAt }
   * @param {function} commands  (session) => the commands it may send, for its welcome
   * @param {function} onWelcome (session) a session opened
   * @param {function} onMessage (session, message) a message after welcome that is not ping, pong or phone
   * @param {function} onClock   ({ timeZone, hour12 }) a phone's clock, from its auth and each phone message, as sent:
   *   its time zone's name and whether it shows a 12-hour clock, either undefined when not sent
   * @param {function} onUnknownKey  a phone her list does not have tried to authenticate
   * @param {function} onChange  the port it listens on changed (port)
   */
  constructor({
    key, cert, keyId, phones = [], port = WATCH_PORT, addresses = () => lanAddresses(),
    pingFields = () => ({ t: Date.now() }), commands = () => [], onWelcome = () => {}, onMessage = () => {}, onClock = () => {},
    onUnknownKey = () => {}, onChange = () => {}, log = () => {}, timing = {},
  }) {
    this.keyId = keyId;
    this.wantedPort = port;
    this.addresses = addresses;
    this.pingFields = pingFields;
    this.commands = commands;
    this.onWelcome = onWelcome;
    this.onMessage = onMessage;
    this.onClock = onClock;
    this.onUnknownKey = onUnknownKey;
    this.onChange = onChange;
    this.log = (message) => log(`watch port: ${message}`);
    this.timing = { ...DEFAULTS, ...timing };
    this.tlsOptions = {
      key,
      cert,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      // No stateless tickets. TLS 1.3 still sends a ticket, but it names a
      // session kept nowhere: one offered back gets a full handshake, with
      // the certificate. Node takes no early data.
      secureOptions: crypto.constants.SSL_OP_NO_TICKET,
      handshakeTimeout: this.timing.authMs,
    };
    tls.createSecureContext(this.tlsOptions); // throws now if the key or the certificate cannot be used
    this._listeners = new Map(); // key -> { local, server, connections, listening, port }
    this._failed = new Map(); // key -> { local, code }
    this._port = null; // the port chosen, once a listener has it
    this._choosing = false;
    this._waiting = new Set(); // connections not authenticated yet, oldest first
    this._sessions = new Set();
    this._phones = new Map();
    this._timer = null;
    this._running = false;
    this._shown = null; // the port last reported
    this.stats = { connections: 0, dropped: 0, failed: 0, refused: 0, sessions: 0 };
    this.setPhones(phones);
  }

  /** The port it listens on, or null while it listens on none. */
  get port() {
    return [...this._listeners.values()].some((entry) => entry.listening) ? this._port : null;
  }

  /** The sessions open now. */
  get sessions() {
    return [...this._sessions];
  }

  get status() {
    return {
      port: this.port,
      listening: [...this._listeners.values()].filter((e) => e.listening).map((e) => ({ address: bindAddress(e.local), port: e.port })),
      failed: [...this._failed.values()].map((f) => ({ address: bindAddress(f.local), code: f.code })),
      sessions: this._sessions.size,
      waiting: this._waiting.size,
      stats: { ...this.stats },
    };
  }

  start() {
    if (this._running) return;
    this._running = true;
    this.sync();
    this._timer = setInterval(() => this.sync(), this.timing.recheckMs);
  }

  /**
   * Says `reason` (restart or unpaired) on every session, then closes them,
   * and the port: resolves once the sessions have closed, their last lines
   * gone, closeMs at most.
   */
  stop(reason = 'restart') {
    if (!this._running) return Promise.resolve();
    this._running = false;
    clearInterval(this._timer);
    this._timer = null;
    const closing = [];
    for (const session of this.sessions) {
      this.send(session, { type: 'stopping', reason });
      closing.push(closed(session.socket || session.raw));
      this._end(session);
    }
    for (const conn of [...this._waiting]) this._drop(conn, 'the port closed');
    for (const entry of this._listeners.values()) entry.server.close();
    this._listeners.clear();
    this._failed.clear();
    this._report();
    return Promise.all(closing).then(() => {});
  }

  /** Her phones list, newer: a session whose key it no longer has is closed. */
  setPhones(phones) {
    this._phones = new Map(phones.map((phone) => [phone.keyId, phone]));
    for (const session of this.sessions) {
      const phone = this._phones.get(session.keyId);
      if (phone) {
        session.member = phone.member;
        session.role = phone.role;
        continue;
      }
      this.log(`member ${session.member}'s phone is no longer listed: its ${session.kind} session closes`);
      this._refuse(session, 'unauthorized');
    }
  }

  /** Sends `message` on `session`; false when it is closed. */
  send(session, message) {
    if (session.state === CLOSED || !session.socket) return false;
    session.socket.write(`${JSON.stringify(message)}\n`);
    return true;
  }

  /** Sends `message` on every session `which` takes. */
  broadcast(message, which = () => true) {
    for (const session of this.sessions) {
      if (which(session)) this.send(session, message);
    }
  }

  // ---- listening ----

  /** Opens and closes listeners to match the LAN addresses now. */
  sync() {
    if (!this._running) return;
    let wanted;
    try {
      wanted = new Map(this.addresses().map((local) => [keyOf(local), local]));
    } catch (err) {
      this.log(`the network interfaces could not be read (${err.message})`);
      return;
    }
    for (const [key, entry] of this._listeners) {
      if (wanted.has(key)) continue;
      this._close(entry);
      this._listeners.delete(key);
      this.log(`${bindAddress(entry.local)} is gone`);
    }
    for (const key of [...this._failed.keys()]) {
      if (!wanted.has(key)) this._failed.delete(key);
    }
    const missing = [...wanted].filter(([key]) => !this._listeners.has(key));
    if (this._port === null) {
      if (!this._choosing) this._choose(missing, this.wantedPort);
    } else {
      for (const [key, local] of missing) this._listen(key, local, this._port, (err) => this._held(err, local));
    }
    this._report();
  }

  /**
   * Listens on the first address of `candidates` that can be, on `port`, or
   * on a port the system gives when another program holds it there. That
   * port is then the one for every address.
   */
  _choose(candidates, port) {
    this._choosing = candidates.length > 0 && this._running;
    if (!this._choosing) return;
    const [[key, local], ...rest] = candidates;
    this._listen(key, local, port, (err, entry) => {
      if (!err) {
        this._choosing = false;
        this._port = entry.port;
        this.sync();
        return;
      }
      if (err.code === 'EADDRINUSE' && port !== 0) {
        this.log(`port ${port} is in use on ${bindAddress(local)}: another is taken`);
        this._choose(candidates, 0);
        return;
      }
      this._choose(rest, port);
    });
  }

  /**
   * Another program holds the wanted port on `local`, an address that came
   * after the first: the sessions are told, and every address moves to a
   * port the system gives.
   */
  _held(err, local) {
    if (!err || err.code !== 'EADDRINUSE' || !this._running || this.wantedPort === 0 || this._port !== this.wantedPort) return;
    this.log(`port ${this._port} is in use on ${bindAddress(local)}: another is taken, for every address`);
    this.stop('restart');
    this._port = null;
    this.wantedPort = 0;
    this.start();
  }

  _listen(key, local, port, done = () => {}) {
    const server = tls.createServer(this.tlsOptions);
    const entry = { local, server, connections: new Map(), listening: false };
    server.on('connection', (raw) => this._connection(entry, raw));
    server.on('secureConnection', (socket) => this._secure(entry, socket));
    server.on('tlsClientError', (err, socket) => {
      const conn = entry.connections.get(`${socket.remoteAddress}|${socket.remotePort}`);
      const why = { ECONNRESET: LEFT, ERR_TLS_HANDSHAKE_TIMEOUT: 'time ran out' }[err.code] || `failed (${err.code || err.message})`;
      if (conn) conn.why = why; // logged once it has closed
      socket.destroy();
    });
    server.on('error', (err) => {
      if (entry.listening) {
        this.log(`on ${bindAddress(local)}: ${err.message}`);
        return;
      }
      if (this._listeners.get(key) === entry) this._listeners.delete(key);
      const before = this._failed.get(key);
      this._failed.set(key, { local, code: err.code || 'error' });
      if (!before || before.code !== err.code) this.log(`cannot listen on ${bindAddress(local)} port ${port} (${err.code || err.message})`);
      done(err, entry);
    });
    this._listeners.set(key, entry);
    server.listen({ host: bindAddress(local), port }, () => {
      if (this._listeners.get(key) !== entry) {
        server.close(); // closed meanwhile
        return;
      }
      entry.listening = true;
      entry.port = port || server.address().port; // kept: address() throws once the interface is gone
      this._failed.delete(key);
      this.log(`listening on ${bindAddress(local)} port ${entry.port}`);
      done(null, entry);
      this._report();
    });
  }

  _close(entry) {
    entry.listening = false;
    entry.server.close();
    for (const conn of entry.connections.values()) this._drop(conn, 'the port closed');
    entry.connections.clear();
  }

  /** Tells onChange when the port it listens on changed. */
  _report() {
    const port = this.port;
    if (port === this._shown) return;
    this._shown = port;
    this.onChange();
  }

  // ---- connections ----

  /** A TCP connection, before TLS: closed at once unless on-link, and with room to wait. */
  _connection(entry, raw) {
    raw.on('error', () => {});
    this.stats.connections += 1;
    const source = plainAddress(raw.remoteAddress);
    if (this._running && !source) { // it has no address once it is gone
      this.stats.failed += 1;
      this.log('no session for a phone that gave up before the plugin got to it');
      raw.destroy();
      return;
    }
    if (!this._running || !isOnLink(raw.remoteAddress, entry.local)) {
      this.stats.dropped += 1;
      if (this._running) this.log(`no session for ${source}: not on this device's network`);
      raw.destroy();
      return;
    }
    if (this._waiting.size >= this.timing.maxWaiting) {
      this.stats.dropped += 1;
      this.log(`no session for ${source}: ${this._waiting.size} connections wait for one already`);
      raw.destroy();
      return;
    }
    const fromSource = [...this._waiting].filter((conn) => conn.source === source);
    if (fromSource.length >= this.timing.maxWaitingPerSource) this._drop(fromSource[0], 'a newer connection took its place');
    raw.setNoDelay(true);
    const conn = { source, raw, socket: null, state: WAITING, since: performance.now(), why: LEFT, partial: EMPTY, nonce: null, timer: null };
    conn.timer = setTimeout(() => this._drop(conn, 'time ran out'), this.timing.authMs);
    this._waiting.add(conn);
    const key = `${raw.remoteAddress}|${raw.remotePort}`;
    entry.connections.set(key, conn);
    raw.on('close', () => {
      if (entry.connections.get(key) === conn) entry.connections.delete(key);
      this._closed(conn, conn.why);
    });
  }

  /** The TLS handshake is done: the phone's hello is next. */
  _secure(entry, socket) {
    socket.on('error', () => {});
    const conn = entry.connections.get(`${socket.remoteAddress}|${socket.remotePort}`);
    if (!conn || conn.state !== WAITING) {
      socket.destroy();
      return;
    }
    conn.socket = socket;
    conn.state = HELLO;
    socket.on('data', (chunk) => this._receive(conn, chunk));
    socket.on('close', () => this._closed(conn, LEFT));
  }

  /** Closes `conn` at once: `why`, for the log. */
  _drop(conn, why) {
    this._closed(conn, why);
    (conn.socket || conn.raw).destroy();
  }

  /** Closes `conn` once what was written to it has gone, or soon after. */
  _end(conn) {
    if (conn.state === CLOSED) return;
    this._closed(conn);
    const socket = conn.socket || conn.raw;
    socket.end();
    setTimeout(() => socket.destroy(), this.timing.closeMs).unref();
  }

  /** Sends refused with `reason`, and closes `conn`. */
  _refuse(conn, reason) {
    if (conn.state === CLOSED) return;
    this.stats.refused += 1;
    if (conn.state !== SESSION) this.log(`refused ${conn.source} (${reason})`);
    this.send(conn, { type: 'refused', reason });
    this._end(conn);
  }

  /** `conn` is closed, or closing: it is forgotten. `why` is for one that got no session, unless that is logged already. */
  _closed(conn, why = null) {
    const { state } = conn;
    if (state === CLOSED) return;
    conn.state = CLOSED;
    clearTimeout(conn.timer);
    clearInterval(conn.ping);
    clearTimeout(conn.silence);
    this._waiting.delete(conn);
    this._sessions.delete(conn);
    if (state === SESSION) {
      this.log(`member ${conn.member}'s ${conn.kind} session closed`);
    } else if (why) {
      this.stats.failed += 1;
      this.log(`no session for ${conn.source}: ${why} ${HOW_FAR[state]}, ${((performance.now() - conn.since) / SECOND).toFixed(1)} s after the plugin got to it`);
    }
  }

  // ---- lines ----

  _receive(conn, chunk) {
    if (conn.state === CLOSED) return;
    if (conn.silence) conn.silence.refresh();
    let data = conn.partial.length > 0 ? Buffer.concat([conn.partial, chunk]) : chunk;
    for (let end = data.indexOf(NEWLINE); end !== -1; end = data.indexOf(NEWLINE)) {
      if (end > this.timing.maxLineBytes) {
        this._drop(conn, 'a line too long');
        return;
      }
      const line = data.subarray(0, end);
      data = data.subarray(end + 1);
      this._line(conn, line);
      if (conn.state === CLOSED) return;
    }
    if (data.length > this.timing.maxLineBytes) {
      this._drop(conn, 'a line too long');
      return;
    }
    conn.partial = data;
  }

  _line(conn, line) {
    let message = null;
    try {
      message = JSON.parse(line.toString('utf8'));
    } catch (err) {
      // not JSON
    }
    if (!isObject(message) || typeof message.type !== 'string') {
      if (conn.state !== SESSION) this._refuse(conn, 'unauthorized');
      return;
    }
    if (conn.state === HELLO) this._hello(conn, message);
    else if (conn.state === AUTH) this._auth(conn, message);
    else this._message(conn, message);
  }

  /** The phone's hello: the device's, with a fresh nonce, in the highest protocol both speak. */
  _hello(conn, message) {
    if (message.type !== 'hello' || !Array.isArray(message.protocols)) {
      this._refuse(conn, 'unauthorized');
      return;
    }
    const common = message.protocols.filter((p) => PROTOCOLS.includes(p));
    if (common.length === 0) {
      this._refuse(conn, 'unsupported_protocol');
      return;
    }
    conn.app = typeof message.app === 'string' ? message.app.slice(0, NAME_MAX) : null;
    conn.nonce = crypto.randomBytes(32);
    conn.state = AUTH;
    this.send(conn, { type: 'hello', protocol: Math.max(...common), kind: DEVICE_KIND, version: VERSION, nonce: conn.nonce.toString('base64url') });
  }

  /** The phone's auth: a key her phones list has, and a proof by it over this connection's 89 bytes. */
  _auth(conn, message) {
    const { keyId, proof, phone: name, alerts, extension } = message;
    if (message.type !== 'auth' || typeof keyId !== 'string' || typeof proof !== 'string' || typeof name !== 'string' ||
        typeof alerts !== 'boolean' || typeof extension !== 'boolean') {
      this._refuse(conn, 'unauthorized');
      return;
    }
    const phone = this._phones.get(keyId);
    if (!phone) {
      this.log(`a phone not on the boat's list (${keyId.slice(0, 8)}…): asking Saillogger for the boat's phones`);
      this.onUnknownKey();
      this._refuse(conn, 'unauthorized');
      return;
    }
    if (!verifyProof(phone, proofMessage(conn.nonce, this.keyId), proof)) {
      this._refuse(conn, 'unauthorized');
      return;
    }
    const kind = extension ? 'extension' : 'app';
    const older = this.sessions.find((s) => s.keyId === keyId && s.kind === kind);
    if (!older && this._sessions.size >= this.timing.maxSessions) {
      this._refuse(conn, 'busy');
      return;
    }
    if (older) this._refuse(older, 'replaced');
    clearTimeout(conn.timer);
    this._waiting.delete(conn);
    Object.assign(conn, { state: SESSION, keyId, member: phone.member, role: phone.role, kind, phone: nameOf(name), alerts });
    this._sessions.add(conn);
    this.stats.sessions += 1;
    this.send(conn, { type: 'welcome', member: phone.member, role: phone.role, commands: this.commands(conn) });
    const ping = () => this.send(conn, { type: 'ping', ...this.pingFields() });
    conn.ping = setInterval(ping, this.timing.pingMs);
    conn.silence = setTimeout(() => {
      this.log(`member ${conn.member}'s ${conn.kind} session has been silent too long`);
      this._end(conn);
    }, this.timing.silenceMs);
    this.log(`member ${phone.member} (${phone.role}) opened ${kind === 'app' ? 'an app' : 'an extension'} session${conn.app ? ` from ${conn.app}` : ''}`);
    this.onWelcome(conn);
    ping(); // straight after what the session opens with
    this.onClock({ timeZone: message.timeZone, hour12: message.hour12 });
  }

  /** After welcome: pong, the phone's name, alerts and clock, and the rest to onMessage. */
  _message(conn, message) {
    if (message.type === 'pong') return;
    if (message.type === 'phone') {
      if (typeof message.phone === 'string') conn.phone = nameOf(message.phone);
      if (typeof message.alerts === 'boolean') conn.alerts = message.alerts;
      this.onClock({ timeZone: message.timeZone, hour12: message.hour12 });
      return;
    }
    this.onMessage(conn, message);
  }
}

module.exports = { WatchPort, PROTOCOLS, DEFAULTS };
