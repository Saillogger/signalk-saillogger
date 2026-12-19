'use strict';

/*
 * Doubles for the mDNS responder: a socket that records what it is asked to
 * do and lets a test deliver packets to it, and a clock the test moves.
 * Nothing here touches the network.
 */

const { EventEmitter } = require('events');
const packet = require('../../lib/local/dns-packet');

// Made by another DNS implementation (dnspython).
const FIXTURES = {
  // A PTR query listing the PTR to "Saillogger on Test Boat" as a known answer.
  knownAnswerQuery: '0000000000010001000000000b5f7361696c6c6f67676572045f746370056c6f63616c00000c0001c00c000c000100001194001a175361696c6c6f67676572206f6e205465737420426f6174c00c',
  // A response for "Saillogger on Test Boat": SRV to other-device.local:8080, TXT, and an A record.
  conflictingResponse: '000084000000000200000001175361696c6c6f67676572206f6e205465737420426f61740b5f7361696c6c6f67676572045f746370056c6f63616c0000210001000000780015000000001f900c6f746865722d646576696365c035c00c0010000100001194003709747874766572733d312369643d6666666666666666666666666666666666666666666666666666666666666666087061697265643d31c04c00010001000000780004c0a84d1e',
  // A plain resolver's query for saillogger-0a1b2c3d.local, type A, id 0x1234, recursion desired.
  legacyQuery: '123401000001000000000000137361696c6c6f676765722d3061316232633364056c6f63616c0000010001',
};

function errno(code) {
  const err = new Error(`${code} (test)`);
  err.code = code;
  return err;
}

/**
 * A udp4 socket: binds, memberships and sends are recorded. As with a real
 * socket, a send goes out on the next tick, on the multicast interface set
 * then, and its callback comes after.
 *
 * @param {string} bindError   the code bind fails with
 * @param {object} joinErrors  address -> the code addMembership throws for it
 * @param {string} duplicateJoin  the code it throws for a group joined already (Windows: EADDRNOTAVAIL)
 * @param {number} limit  the memberships it may hold, past which a join throws ENOBUFS (Linux: 20)
 * @param {string|function} sendError  the code sends fail with, or (sent) => a code or null
 * @param {boolean} hold  sends wait until release()
 */
class FakeSocket extends EventEmitter {
  constructor({ bindError = null, joinErrors = {}, duplicateJoin = 'EADDRINUSE', limit = Infinity, sendError = null, hold = false } = {}) {
    super();
    this.bindError = bindError;
    this.joinErrors = joinErrors;
    this.duplicateJoin = duplicateJoin;
    this.limit = limit;
    this.sendError = sendError;
    this.hold = hold;
    this.boundTo = null;
    this.bound = false;
    this.closed = false;
    this.options = {};
    this.memberships = new Set();
    this.joins = []; // { group, address }, every call
    this.drops = [];
    this.multicastInterface = null;
    this.calls = []; // 'interface <address>' and 'send', in order
    this.sent = []; // { buffer, port, address, iface, message }, what went out
    this.held = []; // sends waiting for release()
  }

  bind(options, callback) {
    this.boundTo = { ...options };
    if (callback) this.once('listening', callback);
    process.nextTick(() => {
      if (this.closed) return;
      if (this.bindError) {
        this.emit('error', errno(this.bindError));
        return;
      }
      this.bound = true;
      this.emit('listening');
    });
    return this;
  }

  setMulticastTTL(ttl) {
    this.options.multicastTTL = ttl;
  }

  setTTL(ttl) {
    this.options.ttl = ttl;
  }

  setMulticastLoopback(flag) {
    this.options.loopback = flag;
  }

  addMembership(group, address) {
    this.joins.push({ group, address });
    if (this.joinErrors[address]) throw errno(this.joinErrors[address]);
    const key = `${group} ${address}`;
    if (this.memberships.has(key)) throw errno(this.duplicateJoin);
    if (this.memberships.size >= this.limit) throw errno('ENOBUFS');
    this.memberships.add(key);
  }

  dropMembership(group, address) {
    this.drops.push({ group, address });
    this.memberships.delete(`${group} ${address}`);
  }

  setMulticastInterface(address) {
    this.calls.push(`interface ${address}`);
    this.multicastInterface = address;
  }

  send(buffer, port, address, callback) {
    if (this.closed || !this.bound) throw errno('ERR_SOCKET_DGRAM_NOT_RUNNING');
    this.calls.push('send');
    const iface = this.multicastInterface;
    const finish = () => {
      const item = { buffer, port, address, iface, message: packet.decode(buffer) };
      const code = typeof this.sendError === 'function' ? this.sendError(item) : this.sendError;
      if (!code) this.sent.push(item);
      if (callback) callback(code ? errno(code) : null);
    };
    if (this.hold) this.held.push(finish);
    else process.nextTick(finish);
  }

  /** Lets the held sends finish, and the next ones go at once. */
  release() {
    this.hold = false;
    for (const finish of this.held.splice(0)) process.nextTick(finish);
  }

  close(callback) {
    if (this.closed) throw errno('ERR_SOCKET_DGRAM_NOT_RUNNING');
    this.closed = true;
    process.nextTick(() => {
      this.emit('close');
      if (callback) callback();
    });
  }

  /** Delivers a message (encoded, or a Buffer) to the socket, as from `address`:`port`. */
  deliver(message, { address, port = 5353 }) {
    const buffer = Buffer.isBuffer(message) ? message : packet.encode(message);
    this.emit('message', buffer, { address, family: 'IPv4', port, size: buffer.length });
  }

  /** What went out since the last call: [{ ...sent }]. */
  take() {
    return this.sent.splice(0);
  }
}

/** setTimeout and clearTimeout on a time the test moves with advance(). */
class FakeClock {
  constructor(start = 0) {
    this.time = start;
    this._timers = new Map();
    this._nextId = 1;
    this.now = () => this.time;
  }

  setTimeout(fn, ms) {
    const id = this._nextId;
    this._nextId += 1;
    this._timers.set(id, { id, at: this.time + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(id) {
    this._timers.delete(id);
  }

  /** Moves the time on by `ms`, running the timers due, in order. */
  advance(ms) {
    const end = this.time + ms;
    for (;;) {
      let due = null;
      for (const timer of this._timers.values()) {
        if (timer.at <= end && (!due || timer.at < due.at || (timer.at === due.at && timer.id < due.id))) due = timer;
      }
      if (!due) break;
      this._timers.delete(due.id);
      this.time = due.at;
      due.fn();
    }
    this.time = end;
  }

  get pending() {
    return this._timers.size;
  }
}

/** Lets the sockets' ticks and callbacks run. */
async function settle() {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

module.exports = { FakeSocket, FakeClock, settle, errno, FIXTURES };
