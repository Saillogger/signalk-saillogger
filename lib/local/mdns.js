/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The plugin's Multicast DNS responder (RFC 6762, RFC 6763), over IPv4: it
 * announces the local API on the boat's network as a _saillogger._tcp
 * service, so the Anchor Alarm App finds it.
 *
 *   - One UDP socket on 224.0.0.251 port 5353 (0.0.0.0 on Windows and
 *     macOS), shared with the device's other responders, in the group on
 *     each LAN interface (lan.js). The interfaces, and the group on each,
 *     are looked at again as often as the local API looks at them.
 *   - Its records: PTR _saillogger._tcp.local to the instance, "Saillogger
 *     on <vessel>" or "Saillogger"; SRV to saillogger-<the installation
 *     id's first 8 digits>.local and the local API's port; TXT txtvers=1,
 *     id=<installation id>, paired=0|1, dev=plugin, and while the watch port
 *     is open, watch=<its port>, v=<the session protocols> and fp=<the
 *     device key's id>; and on each interface an A record with its address
 *     there.
 *   - On each interface it probes its names with three queries, then
 *     announces its records twice; again when the interface's address
 *     changes. A name another device holds is changed, to "<name> (2)" or
 *     saillogger-<id>-2, and probed again.
 *   - Every 30 s it announces its records again, though RFC 6762 (8.3) rules
 *     that out: some networks seem to lose what a phone on the Wi-Fi asks a
 *     device on the cable. Such a phone only hears what it didn't ask for,
 *     and forgets an address after 2 minutes (TTL_HOST).
 *   - It answers queries for its names from sources on an interface's
 *     subnet, or link-local: by multicast on that interface, or to the
 *     querier when it asks from a port other than 5353. The answers a
 *     querier lists as known are left out of the answers for that querier
 *     only.
 *   - It announces the TXT record again when the pairing or the watch port
 *     changes, and probes a new instance name when the vessel's changes,
 *     saying goodbye to the old one. It sends its records with a TTL of 0
 *     when it stops.
 */

'use strict';

const dgram = require('dgram');
const { performance } = require('perf_hooks');
const { lanAddresses, isOnLink } = require('./lan');
const { RateLimit, DEFAULTS: LOCAL_API_DEFAULTS } = require('./api');
const packet = require('./dns-packet');
const { LOCAL_API_PORT, DEVICE_KIND, SECOND } = require('../constants');

const { TYPE, CLASS_IN, CLASS_ANY } = packet;

const MDNS_ADDRESS = '224.0.0.251';
const MDNS_PORT = 5353;
const SERVICE = Object.freeze(['_saillogger', '_tcp', 'local']);
const TTL_HOST = 120; // SRV, A and NSEC
const TTL_OTHER = 4500; // PTR and TXT
const LEGACY_TTL = 10; // the most an answer to a legacy unicast query carries
const RESPONSE = packet.FLAG_RESPONSE | packet.FLAG_AUTHORITATIVE;

const DEFAULTS = Object.freeze({
  recheckMs: LOCAL_API_DEFAULTS.recheckMs, // how often the interfaces are looked at
  probeWaitMs: 250, // before the first probe, a random wait up to this
  probeIntervalMs: 250,
  probes: 3,
  announceIntervalMs: SECOND,
  announcements: 2,
  repeatIntervalMs: 30 * SECOND, // how often the records are announced again
  sharedDelayMs: [20, 120], // before an answer with a shared record (the PTR)
  truncatedDelayMs: [400, 500], // before answering a query with more known answers to come
  recordIntervalMs: SECOND, // a record is multicast on an interface at most this often,
  probeAnswerIntervalMs: 250, // or this often in answer to a probe
  tiebreakWaitMs: SECOND, // a probe that lost a tiebreak probes again after this
  conflictWindowMs: 10 * SECOND, // after this many conflicts within this window,
  conflictBurst: 15,
  conflictWaitMs: 5 * SECOND, // each probe waits this long first
  closeWaitMs: SECOND, // for the last records to be sent, at most
  legacyBurst: 10, // answers to legacy unicast queries from one source, at once
  legacyPerSecond: 2, // and then, each second
  queueLimit: 16, // messages waiting to be sent; past this, the oldest are dropped
});

const State = Object.freeze({ PROBING: 'probing', ANNOUNCED: 'announced', FAILED: 'failed' });

function errorCode(err) {
  return (err && (err.code || err.message)) || 'error';
}

/** `text` cut to at most `bytes` bytes of UTF-8, between characters. */
function fitBytes(text, bytes) {
  const chars = Array.from(text);
  while (chars.length && Buffer.byteLength(chars.join(''), 'utf8') > bytes) chars.pop();
  return chars.join('');
}

/**
 * The service's instance name: "Saillogger on <vessel>", or "Saillogger",
 * with " (n)" after the nth name; at most 63 bytes, without control
 * characters.
 */
function instanceLabel(vesselName, n = 1) {
  const vessel = typeof vesselName === 'string'
    ? vesselName.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  const suffix = n > 1 ? ` (${n})` : '';
  const base = vessel ? `Saillogger on ${vessel}` : 'Saillogger';
  return `${fitBytes(base, packet.MAX_LABEL - Buffer.byteLength(suffix)).trimEnd()}${suffix}`;
}

/** The host name's first label: saillogger-<the id's first 8 characters>, with -n after the nth name. */
function hostLabel(instanceId, n = 1) {
  return `saillogger-${String(instanceId).slice(0, 8)}${n > 1 ? `-${n}` : ''}`;
}

/** The IPv4 LAN addresses by interface: name -> [{ address, family, prefix }]. */
function ipv4Interfaces(entries) {
  const found = new Map();
  for (const entry of entries || []) {
    if (!entry || entry.family !== 'IPv4' || typeof entry.name !== 'string') continue;
    const list = found.get(entry.name) || [];
    if (!list.some((local) => local.address === entry.address)) list.push({ address: entry.address, family: 'IPv4', prefix: entry.prefix });
    found.set(entry.name, list);
  }
  return found;
}

function sameWatch(a, b) {
  return a === b || (a !== null && b !== null && a.port === b.port && a.fp === b.fp && a.protocols.join() === b.protocols.join());
}

function sameAddresses(a, b) {
  return a.length === b.length && a.every((local, i) => local.address === b[i].address && local.prefix === b[i].prefix);
}

function recordKey(record) {
  return `${packet.nameKey(record.name)}|${record.type}|${packet.rdataOf(record, { fold: true }).toString('hex')}`;
}

/** Whether `known` holds `record` with at least `share` of its TTL. */
function isKnown(record, known, share) {
  return known.some((k) => k.ttl >= record.ttl * share && packet.sameRecord(k, record));
}

function compareRecords(a, b) {
  const cls = (a.cls || CLASS_IN) - (b.cls || CLASS_IN);
  if (cls !== 0) return cls;
  if (a.type !== b.type) return a.type - b.type;
  return Buffer.compare(packet.rdataOf(a), packet.rdataOf(b));
}

/**
 * Two sets of records for a name, compared as a probe tiebreak does: below
 * 0 when `ours` is lexicographically earlier, above 0 when later, 0 when
 * they are the same.
 */
function compareSets(ours, theirs) {
  const a = [...ours].sort(compareRecords);
  const b = [...theirs].sort(compareRecords);
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const order = compareRecords(a[i], b[i]);
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

class MdnsResponder {
  /**
   * @param {string} instanceId   the installation's id
   * @param {string} vesselName   for the instance name, or null
   * @param {number} port         the local API's port, for the SRV record
   * @param {object} watch        the watch port, for the TXT record: { port, protocols, fp }, or null
   * @param {function} createSocket  () => a dgram socket, udp4 with reuseAddr
   * @param {function} addresses  () => the LAN addresses, [{ name, address, family, prefix }]
   * @param {object} clock        { now, setTimeout, clearTimeout }
   * @param {function} onChange   whether it can announce the plugin changed (status.error)
   */
  constructor({
    instanceId, vesselName = null, port = LOCAL_API_PORT, paired = false, watch = null,
    createSocket = () => dgram.createSocket({ type: 'udp4', reuseAddr: true }),
    addresses = () => lanAddresses(),
    clock = { now: () => performance.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
    random = Math.random, platform = process.platform, log = () => {}, onChange = () => {}, timing = {},
  } = {}) {
    this.instanceId = instanceId;
    this.vesselName = vesselName;
    this.port = port;
    this.paired = Boolean(paired);
    this.watch = this.paired && watch ? { ...watch } : null;
    this.createSocket = createSocket;
    this.addresses = addresses;
    this.clock = clock;
    this.random = random;
    this.platform = platform;
    this.log = (message) => log(`mDNS: ${message}`);
    this.onChange = onChange;
    this.timing = { ...DEFAULTS, ...timing };
    this.legacyLimit = new RateLimit({
      burst: this.timing.legacyBurst, perSecond: this.timing.legacyPerSecond, maxSources: 64, now: () => this.clock.now(),
    });
    this.renames = { instance: 1, host: 1 };
    this._names = null; // { instance, host }, as named now
    this.socket = null;
    this.bound = false;
    this.bindError = null; // why the socket could not be opened
    this.interfaces = new Map(); // name -> { name, addresses, joined, joinError, sendError, state, probes, timer, txtTimer, pending, sent }
    this.stats = { received: 0, malformed: 0, offLink: 0, answered: 0, conflicts: 0, dropped: 0 };
    this._queue = []; // { iface, address, port, buffer }, sent one at a time
    this._sending = false;
    this._drained = null;
    this._conflicts = []; // when the recent conflicts were
    this._recheckTimer = null;
    this._repeatTimer = null;
    this._running = false;
    this._stopping = null;
    this._reported = null;
    this._rejoined = false; // whether the group was joined again on this socket, after it was lost
  }

  _named() {
    if (!this._names) {
      this._names = {
        instance: Object.freeze([instanceLabel(this.vesselName, this.renames.instance), ...SERVICE]),
        host: Object.freeze([hostLabel(this.instanceId, this.renames.host), 'local']),
      };
    }
    return this._names;
  }

  /** The instance's full name: [label, '_saillogger', '_tcp', 'local']. */
  get instanceName() {
    return this._named().instance;
  }

  /** The host's full name: [label, 'local']. */
  get hostName() {
    return this._named().host;
  }

  /**
   * { running, error, instance, host, port, paired, watch, interfaces, stats }:
   * error is set when the socket cannot be opened, or no interface can be
   * joined or sent on.
   */
  get status() {
    const interfaces = [...this.interfaces.values()].map((iface) => ({
      name: iface.name,
      addresses: iface.addresses.map((local) => local.address),
      state: iface.joined ? iface.state : State.FAILED,
      error: iface.joinError || iface.sendError || null,
    }));
    let error = this.bindError;
    if (!error && this.bound && interfaces.length > 0 && interfaces.every((iface) => iface.error)) error = interfaces[0].error;
    return {
      running: this._running && this.bound,
      error,
      instance: packet.nameText(this.instanceName),
      host: packet.nameText(this.hostName),
      port: this.port,
      paired: this.paired,
      watch: this.watch,
      interfaces,
      stats: { ...this.stats },
    };
  }

  start() {
    if (this._running || this._stopping) return;
    this._running = true;
    this._open();
    this._scheduleRecheck();
    this._scheduleRepeat();
  }

  /**
   * Whether the plugin is paired, and its watch port while it is open
   * ({ port, protocols, fp }, or null), for the TXT record: announced again
   * when they change.
   */
  setPairing({ paired, watch = null }) {
    const value = Boolean(paired);
    const open = value && watch ? { port: watch.port, protocols: [...watch.protocols], fp: watch.fp } : null;
    if (value === this.paired && sameWatch(open, this.watch)) return;
    this.paired = value;
    this.watch = open;
    if (!this._running) return;
    for (const iface of this.interfaces.values()) {
      if (iface.state !== State.ANNOUNCED) continue;
      this._refreshPending(iface);
      this._announceTxt(iface);
    }
  }

  /**
   * The vessel's name, for the instance name. A new one is probed on every
   * interface, and the records of the old one sent with a TTL of 0.
   */
  setVesselName(vesselName) {
    const name = vesselName || null;
    if (name === this.vesselName) return;
    if (this._running && this.bound) {
      for (const iface of this.interfaces.values()) {
        if (iface.state !== State.ANNOUNCED || !iface.joined) continue;
        const r = this._records(iface);
        this._multicast(iface, { flags: RESPONSE, answers: [r.ptr, r.srv, r.txt].map((record) => ({ ...record, ttl: 0 })) });
      }
    }
    this.vesselName = name;
    this.renames.instance = 1;
    this._names = null;
    if (!this._running) return;
    this.log(`the vessel's name changed: now ${packet.nameText(this.instanceName)}`);
    for (const iface of this.interfaces.values()) {
      if (iface.joined) this._probe(iface, this._probeWait());
    }
  }

  /** Sends the records with a TTL of 0 and closes the socket; resolves once it is closed. */
  stop() {
    if (this._stopping) return this._stopping;
    this._running = false;
    this._clear(this, '_recheckTimer');
    this._clear(this, '_repeatTimer');
    const socket = this.socket;
    for (const iface of this.interfaces.values()) {
      const announced = iface.state === State.ANNOUNCED;
      this._halt(iface);
      if (announced && iface.joined && this.bound) {
        const r = this._records(iface);
        this._multicast(iface, { flags: RESPONSE, answers: [r.ptr, r.srv, r.txt, ...r.a].map((record) => ({ ...record, ttl: 0 })) });
      }
    }
    this._stopping = new Promise((resolve) => {
      if (!socket) {
        resolve();
        return;
      }
      let timer = null;
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        if (timer !== null) this.clock.clearTimeout(timer);
        this._drained = null;
        this._queue = [];
        this.socket = null;
        this.bound = false;
        try {
          socket.close(() => resolve());
        } catch (err) {
          resolve(); // closed already
        }
      };
      if (!this._sending && this._queue.length === 0) {
        close();
        return;
      }
      this._drained = close;
      timer = this.clock.setTimeout(close, this.timing.closeWaitMs);
    });
    return this._stopping;
  }

  // ---- the socket and the interfaces ----

  /** Runs `fn`, logging what it throws: nothing here may throw into Signal K. */
  _safely(fn) {
    try {
      fn();
    } catch (err) {
      this.log(`error: ${err.stack || err.message}`);
    }
  }

  _after(ms, fn) {
    return this.clock.setTimeout(() => this._safely(fn), ms);
  }

  _clear(owner, key) {
    if (owner[key] !== null && owner[key] !== undefined) this.clock.clearTimeout(owner[key]);
    owner[key] = null;
  }

  _scheduleRecheck() {
    this._recheckTimer = this._after(this.timing.recheckMs, () => {
      this._recheckTimer = null;
      if (!this._running) return;
      this._scheduleRecheck();
      if (!this.socket) this._open();
      else if (this.bound) this._sync();
    });
  }

  _open() {
    let socket;
    try {
      socket = this.createSocket();
    } catch (err) {
      this._bindFailed(err);
      return;
    }
    this.socket = socket;
    socket.on('error', (err) => this._safely(() => this._socketError(socket, err)));
    socket.on('message', (buffer, rinfo) => {
      if (socket === this.socket) this._safely(() => this._receive(buffer, rinfo));
    });
    // macOS binds the group's address but won't send from it (EADDRNOTAVAIL).
    const address = this.platform === 'win32' || this.platform === 'darwin' ? '0.0.0.0' : MDNS_ADDRESS;
    try {
      socket.bind({ port: MDNS_PORT, address }, () => this._safely(() => this._listening(socket, address)));
    } catch (err) {
      this._socketError(socket, err);
    }
  }

  _socketError(socket, err) {
    if (socket !== this.socket) return;
    if (this.bound) {
      this.log(`socket: ${err.message}`);
      return;
    }
    this.socket = null;
    try {
      socket.close();
    } catch (closeErr) {
      // closed already
    }
    this._bindFailed(err);
  }

  _bindFailed(err) {
    const code = errorCode(err);
    if (code !== this.bindError) this.log(`cannot use UDP port ${MDNS_PORT} (${code}); trying again later`);
    this.bindError = code;
    this._report();
  }

  _listening(socket, address) {
    if (socket !== this.socket || !this._running) return;
    try {
      socket.setMulticastTTL(255);
      socket.setTTL(255);
      socket.setMulticastLoopback(false);
    } catch (err) {
      this.log(`socket options: ${errorCode(err)}`);
    }
    this.bound = true;
    this.bindError = null;
    this.log(`listening on ${address} port ${MDNS_PORT}, as ${packet.nameText(this.instanceName)} at ${packet.nameText(this.hostName)}`);
    this._sync();
    this._report();
  }

  /**
   * Joins the group on the LAN interfaces there are now, or checks that it
   * still holds where joined, and leaves the ones that are gone.
   */
  _sync() {
    let found;
    try {
      found = ipv4Interfaces(this.addresses());
    } catch (err) {
      this.log(`the network interfaces could not be read (${err.message})`);
      return;
    }
    for (const [name, iface] of this.interfaces) {
      if (found.has(name)) continue;
      this._halt(iface);
      this._leave(iface, found);
      this.interfaces.delete(name);
      this.log(`${name} is gone`);
    }
    for (const [name, addresses] of found) {
      let iface = this.interfaces.get(name);
      if (!iface) {
        iface = {
          name, addresses, joined: false, joinError: null, sendError: null, membership: null,
          state: State.FAILED, probes: 0, timer: null, txtTimer: null, pending: null, sent: new Map(),
        };
        this.interfaces.set(name, iface);
        this._join(iface);
        continue;
      }
      if (sameAddresses(iface.addresses, addresses)) {
        this._join(iface); // joined already: checked
        continue;
      }
      iface.addresses = addresses;
      this.log(`${name} is now ${addresses.map((local) => local.address).join(', ')}: probing again`);
      if (iface.joined && iface.membership !== addresses[0].address) this._leave(iface, found);
      if (iface.joined) this._probe(iface, this._probeWait());
      else this._join(iface);
    }
    const crowded = this._rejoined && [...this.interfaces.values()].some((iface) => iface.joinError === 'ENOBUFS');
    if (crowded && this.platform === 'linux') this._reopen();
    this._report();
  }

  /**
   * Opens the socket again: Linux keeps the membership of a device replaced
   * between two looks until the socket closes, and a socket may hold 20 by
   * default. Done when a join is refused for that (ENOBUFS) after the group
   * was joined again on the socket, so at most once for each such loss.
   */
  _reopen() {
    const socket = this.socket;
    this.log('too many memberships, some on devices replaced meanwhile: opening the socket again');
    for (const iface of this.interfaces.values()) this._halt(iface);
    this.interfaces.clear();
    this._queue = [];
    this._sending = false;
    this._rejoined = false;
    this.socket = null;
    this.bound = false;
    try {
      socket.close();
    } catch (err) {
      // closed already
    }
    this._open();
  }

  /**
   * Joins the group on `iface`, by its first address; then probes there.
   * Joined already, it checks that the membership holds, as the system
   * answers EADDRINUSE while it does, and Windows EADDRNOTAVAIL: one lost
   * is joined again.
   */
  _join(iface) {
    const address = iface.addresses[0].address;
    const again = iface.joined;
    let code = null;
    try {
      this.socket.addMembership(MDNS_ADDRESS, address);
    } catch (err) {
      code = errorCode(err);
    }
    if (again && (code === 'EADDRINUSE' || (code === 'EADDRNOTAVAIL' && this.platform === 'win32'))) return;
    if (code === null || code === 'EADDRINUSE') {
      iface.membership = address;
      iface.joinError = null;
      iface.joined = true;
      if (again) this._rejoined = true;
      this.log(again ? `${iface.name}: the group had been left: joined again` : `joined the group on ${iface.name} (${address})`);
      this._probe(iface, this._probeWait());
      return;
    }
    if (code !== iface.joinError) this.log(`cannot join the group on ${iface.name} (${address}): ${code}`);
    iface.joinError = code;
    iface.joined = false;
    this._halt(iface);
    iface.state = State.FAILED;
  }

  /**
   * Leaves the group on `iface`, by an address that reaches its own
   * membership, never by one another interface has now (`found`), which
   * would leave the group there:
   *   - by the address it was joined by, once no interface has that: Linux
   *     matches it by that address, even for a device replaced meanwhile;
   *     other systems only for an interface that is gone, as before, and
   *     not macOS, which drops another membership by an address that is gone;
   *   - else, while it is still there, by the first address it has now,
   *     whatever address joined it.
   */
  _leave(iface, found) {
    const now = found.get(iface.name);
    const vanished = ![...found.values()].some((list) => list.some((local) => local.address === iface.membership));
    let by = null;
    if (vanished && (now ? this.platform === 'linux' : this.platform !== 'darwin')) by = iface.membership;
    else if (now) by = now[0].address;
    if (iface.joined && by !== null) {
      try {
        this.socket.dropMembership(MDNS_ADDRESS, by);
      } catch (err) {
        // not joined there, or gone with its address
      }
    }
    iface.joined = false;
    iface.membership = null;
  }

  /** Reports a change in whether the plugin can be announced. */
  _report() {
    const { error } = this.status;
    if (error === this._reported) return;
    this._reported = error;
    this.onChange();
  }

  // ---- sending ----

  _multicast(iface, message) {
    let buffer;
    try {
      buffer = packet.encode(message);
    } catch (err) {
      this.log(`a message could not be encoded (${err.message})`);
      return;
    }
    this._enqueue({ iface, address: MDNS_ADDRESS, port: MDNS_PORT, buffer });
  }

  /** Queues a message to be sent; past the limit, the oldest waiting are dropped. */
  _enqueue(item) {
    this._queue.push(item);
    const over = this._queue.length - this.timing.queueLimit;
    if (over > 0) {
      this._queue.splice(0, over);
      this.stats.dropped += over;
    }
    if (!this._sending) this._next();
  }

  /** Sends what is queued, one message at a time: the interface is set for each. */
  _next() {
    while (this._queue.length > 0) {
      const item = this._queue.shift();
      const socket = this.socket;
      if (!socket || !this.bound) continue;
      if (item.iface && this.interfaces.get(item.iface.name) !== item.iface) continue;
      try {
        if (item.iface) socket.setMulticastInterface(item.iface.addresses[0].address);
        this._sending = true;
        socket.send(item.buffer, item.port, item.address, (err) => {
          if (socket !== this.socket) return; // closed, or opened again, meanwhile
          this._sending = false;
          this._safely(() => this._sent(item, err));
          this._safely(() => this._next());
        });
        return;
      } catch (err) {
        this._sending = false;
        this._sent(item, err);
      }
    }
    if (this._drained) this._drained();
  }

  _sent(item, err) {
    const code = err ? errorCode(err) : null;
    if (!item.iface) {
      if (code) this.log(`an answer to ${item.address} port ${item.port} could not be sent (${code})`);
      return;
    }
    const iface = item.iface;
    if (code === iface.sendError) return;
    if (code) this.log(`cannot send on ${iface.name} (${code})`);
    else this.log(`sending on ${iface.name} again`);
    iface.sendError = code;
    this._report();
  }

  /**
   * Multicasts `answers` on `iface`, but those multicast there in the last
   * `interval` ms, with `additionals`.
   */
  _respond(iface, answers, additionals = [], interval = 0) {
    const now = this.clock.now();
    const due = answers.filter((record) => {
      const last = iface.sent.get(recordKey(record));
      return interval <= 0 || last === undefined || now - last >= interval;
    });
    if (due.length === 0) return;
    if (iface.sent.size > 64) {
      for (const [key, at] of iface.sent) {
        if (now - at >= this.timing.recordIntervalMs) iface.sent.delete(key);
      }
    }
    for (const record of due) iface.sent.set(recordKey(record), now);
    this._multicast(iface, { flags: RESPONSE, answers: due, additionals });
  }

  // ---- probing and announcing ----

  /** The records on `iface`. */
  _records(iface) {
    const instance = this.instanceName;
    const host = this.hostName;
    return {
      ptr: { name: [...SERVICE], type: TYPE.PTR, ttl: TTL_OTHER, flush: false, data: instance },
      srv: { name: instance, type: TYPE.SRV, ttl: TTL_HOST, flush: true, data: { priority: 0, weight: 0, port: this.port, target: host } },
      txt: { name: instance, type: TYPE.TXT, ttl: TTL_OTHER, flush: true, data: this._txt() },
      a: iface.addresses.map(({ address }) => ({ name: host, type: TYPE.A, ttl: TTL_HOST, flush: true, data: address })),
      hostNsec: { name: host, type: TYPE.NSEC, ttl: TTL_HOST, flush: true, data: { next: host, types: [TYPE.A] } },
      instanceNsec: { name: instance, type: TYPE.NSEC, ttl: TTL_HOST, flush: true, data: { next: instance, types: [TYPE.TXT, TYPE.SRV] } },
    };
  }

  /** The TXT record's strings. */
  _txt() {
    const txt = ['txtvers=1', `id=${this.instanceId}`, `paired=${this.paired ? 1 : 0}`, `dev=${DEVICE_KIND}`];
    if (this.watch) txt.push(`watch=${this.watch.port}`, `v=${this.watch.protocols.join(',')}`, `fp=${this.watch.fp}`);
    return txt;
  }

  /** A random wait before probing, or a long one after many conflicts. */
  _probeWait() {
    const now = this.clock.now();
    this._conflicts = this._conflicts.filter((at) => now - at < this.timing.conflictWindowMs);
    if (this._conflicts.length >= this.timing.conflictBurst) return this.timing.conflictWaitMs;
    return this.random() * this.timing.probeWaitMs;
  }

  _halt(iface) {
    this._clear(iface, 'timer');
    this._clear(iface, 'txtTimer');
    this._dropPending(iface);
  }

  _dropPending(iface) {
    if (!iface.pending) return;
    this._clear(iface.pending, 'timer');
    iface.pending = null;
  }

  /** Puts the TXT record there is now in the answers waiting on `iface`. */
  _refreshPending(iface) {
    if (!iface.pending) return;
    const txt = this._records(iface).txt;
    for (const map of [iface.pending.answers, iface.pending.additionals]) {
      const entries = [...map];
      map.clear();
      for (const [key, entry] of entries) {
        if (entry.record.type === TYPE.TXT) map.set(recordKey(txt), { ...entry, record: txt });
        else map.set(key, entry);
      }
    }
  }

  /** Probes the names on `iface`, after `waitMs`: three queries, then the announcements. */
  _probe(iface, waitMs) {
    this._halt(iface);
    iface.state = State.PROBING;
    iface.probes = 0;
    const step = () => {
      iface.timer = null;
      if (iface.probes >= this.timing.probes) {
        this._announce(iface);
        return;
      }
      const r = this._records(iface);
      this._multicast(iface, {
        flags: 0,
        questions: [{ name: r.srv.name, type: TYPE.ANY }, { name: this.hostName, type: TYPE.ANY }],
        authorities: [r.srv, r.txt, ...r.a],
      });
      iface.probes += 1;
      iface.timer = this._after(this.timing.probeIntervalMs, step);
    };
    iface.timer = this._after(waitMs, step);
  }

  /** Announces all the records on `iface`, twice. */
  _announce(iface) {
    this._halt(iface);
    if (iface.state !== State.ANNOUNCED) this.log(`${iface.name}: announced ${packet.nameText(this.instanceName)} at ${packet.nameText(this.hostName)}`);
    iface.state = State.ANNOUNCED;
    let left = this.timing.announcements;
    const step = () => {
      iface.timer = null;
      const r = this._records(iface);
      this._respond(iface, [r.ptr, r.srv, r.txt, ...r.a]);
      left -= 1;
      if (left > 0) iface.timer = this._after(this.timing.announceIntervalMs, step);
    };
    step();
  }

  /**
   * Announces the records again, every 30 s, on each interface where they
   * are announced. On all of them at once: with two on the same network, a
   * phone that hears one's address forgets the other's, unless it heard that
   * within the last second.
   */
  _scheduleRepeat() {
    this._repeatTimer = this._after(this.timing.repeatIntervalMs, () => {
      this._scheduleRepeat();
      for (const iface of this.interfaces.values()) {
        if (iface.state !== State.ANNOUNCED) continue;
        const r = this._records(iface);
        this._respond(iface, [r.ptr, r.srv, r.txt, ...r.a], [], this.timing.recordIntervalMs);
      }
    });
  }

  /** Announces the TXT record on `iface`, twice. */
  _announceTxt(iface) {
    this._clear(iface, 'txtTimer');
    let left = this.timing.announcements;
    const step = () => {
      iface.txtTimer = null;
      this._respond(iface, [this._records(iface).txt]);
      left -= 1;
      if (left > 0) iface.txtTimer = this._after(this.timing.announceIntervalMs, step);
    };
    step();
  }

  // ---- receiving ----

  _isOwn(address) {
    for (const iface of this.interfaces.values()) {
      if (iface.addresses.some((local) => local.address === address)) return true;
    }
    return false;
  }

  _receive(buffer, rinfo) {
    if (!this._running || !this.bound || !rinfo) return;
    this.stats.received += 1;
    // Sent by this device: from this socket, or from another interface on the same network.
    if (this._isOwn(rinfo.address)) return;
    let message;
    try {
      message = packet.decode(buffer);
    } catch (err) {
      if (!(err instanceof packet.PacketError)) throw err;
      this.stats.malformed += 1;
      return;
    }
    if (message.opcode !== 0 || message.rcode !== 0) return;
    const ifaces = [...this.interfaces.values()]
      .filter((iface) => iface.joined && iface.addresses.some((local) => isOnLink(rinfo.address, local)));
    if (ifaces.length === 0) {
      this.stats.offLink += 1;
      return;
    }
    if (message.response) {
      if (rinfo.port === MDNS_PORT) this._onResponse(message, ifaces);
    } else {
      this._onQuery(message, ifaces, rinfo);
    }
  }

  _onResponse(message, ifaces) {
    for (const iface of ifaces) this._suppress(iface, message.answers);
    for (const record of [...message.answers, ...message.additionals]) {
      const owner = this._claimedBy(record);
      if (!owner) continue;
      if (ifaces.some((iface) => iface.state === State.PROBING && iface.probes > 0)) {
        this._rename(owner);
        return;
      }
      const announced = ifaces.filter((iface) => iface.state === State.ANNOUNCED);
      if (announced.length > 0) {
        this._conflicted(announced, owner);
        return;
      }
    }
  }

  /** 'instance' or 'host' when `record` gives one of the names other data than this responder's; else null. */
  _claimedBy(record) {
    if (record.cls !== CLASS_IN || record.ttl === 0) return null;
    if (packet.sameName(record.name, this.instanceName)) {
      if (record.type !== TYPE.SRV && record.type !== TYPE.TXT) return null;
      const r = this._records({ addresses: [] });
      return packet.sameRecord(record, record.type === TYPE.SRV ? r.srv : r.txt) ? null : 'instance';
    }
    if (packet.sameName(record.name, this.hostName)) {
      if (record.type === TYPE.A) return this._isOwn(record.data) ? null : 'host';
      return record.type === TYPE.AAAA ? 'host' : null;
    }
    return null;
  }

  /** Another device holds a name being probed: it is changed, and probed on every interface. */
  _rename(owner) {
    const before = owner === 'instance' ? this.instanceName : this.hostName;
    this.renames[owner] += 1;
    this._names = null;
    this.stats.conflicts += 1;
    this._conflicts.push(this.clock.now());
    const after = owner === 'instance' ? this.instanceName : this.hostName;
    this.log(`${packet.nameText(before)} is in use on the network: now ${packet.nameText(after)}`);
    for (const iface of this.interfaces.values()) {
      if (iface.joined) this._probe(iface, this._probeWait());
    }
  }

  /** Another device answers for an announced name: it is probed again there. */
  _conflicted(ifaces, owner) {
    this.stats.conflicts += 1;
    this._conflicts.push(this.clock.now());
    const name = owner === 'instance' ? this.instanceName : this.hostName;
    this.log(`another device answers for ${packet.nameText(name)} on ${ifaces.map((iface) => iface.name).join(', ')}: probing again`);
    for (const iface of ifaces) this._probe(iface, this._probeWait());
  }

  /**
   * A query from port 5353 takes part in the tiebreak, and its known answers
   * drop the answers waiting for its querier; one from another port is only
   * answered.
   */
  _onQuery(message, ifaces, rinfo) {
    const legacy = rinfo.port !== MDNS_PORT;
    const probe = message.questions.length > 0 && message.authorities.length > 0;
    if (probe && !legacy) this._tiebreak(message, ifaces);
    if (!legacy) {
      for (const iface of ifaces) this._known(iface, message.answers, rinfo.address);
    }
    if (message.questions.length === 0) return;
    const ready = ifaces.filter((iface) => iface.state === State.ANNOUNCED);
    if (ready.length === 0) return;
    if (legacy) {
      this._answerLegacy(message, ready[0], rinfo);
      return;
    }
    for (const iface of ready) this._answer(message, iface, probe, rinfo.address);
  }

  /** A probe for names being probed here too: the lexicographically later records win; a loss probes again later. */
  _tiebreak(message, ifaces) {
    for (const iface of ifaces) {
      if (iface.state !== State.PROBING || iface.probes === 0) continue;
      const r = this._records(iface);
      for (const [name, ours] of [[this.instanceName, [r.srv, r.txt]], [this.hostName, r.a]]) {
        const theirs = message.authorities.filter((record) => packet.sameName(record.name, name));
        if (theirs.length === 0 || compareSets(ours, theirs) >= 0) continue;
        this.log(`${iface.name}: another device probes for ${packet.nameText(name)} too, and goes first`);
        this._probe(iface, this.timing.tiebreakWaitMs);
        break;
      }
    }
  }

  /** Our answers to `questions` on `iface`, and the records that go with them. */
  _answers(questions, iface) {
    const r = this._records(iface);
    const answers = new Map();
    const additionals = new Map();
    const add = (map, records) => {
      for (const record of records) map.set(recordKey(record), record);
    };
    for (const q of questions) {
      if (q.cls !== CLASS_IN && q.cls !== CLASS_ANY) continue;
      const any = q.type === TYPE.ANY;
      if (packet.sameName(q.name, SERVICE)) {
        if (!any && q.type !== TYPE.PTR) continue;
        add(answers, [r.ptr]);
        add(additionals, [r.srv, r.txt, ...r.a, r.hostNsec]);
      } else if (packet.sameName(q.name, r.srv.name)) {
        if (any || q.type === TYPE.SRV) {
          add(answers, [r.srv]);
          add(additionals, [...r.a, r.hostNsec]);
        }
        if (any || q.type === TYPE.TXT) add(answers, [r.txt]);
        if (!any && q.type !== TYPE.SRV && q.type !== TYPE.TXT) add(answers, [r.instanceNsec]);
      } else if (packet.sameName(q.name, r.srv.data.target)) {
        if (any || q.type === TYPE.A) {
          add(answers, r.a);
          add(additionals, [r.hostNsec]);
        } else {
          add(answers, [r.hostNsec]);
        }
      }
    }
    for (const key of answers.keys()) additionals.delete(key);
    return { answers: [...answers.values()], additionals: [...additionals.values()] };
  }

  /**
   * Answers `querier`'s query on `iface` by multicast: at once, or after a
   * short random wait when others may answer too.
   */
  _answer(message, iface, probe, querier) {
    const { answers, additionals } = this._answers(message.questions, iface);
    const fresh = answers.filter((record) => !isKnown(record, message.answers, 0.5));
    if (fresh.length === 0) return;
    this.stats.answered += 1;
    if (probe) {
      this._respond(iface, fresh, additionals, this.timing.probeAnswerIntervalMs);
      return;
    }
    let range = null;
    if (message.truncated) range = this.timing.truncatedDelayMs;
    else if (fresh.some((record) => !record.flush)) range = this.timing.sharedDelayMs;
    if (!range) {
      this._respond(iface, fresh, additionals, this.timing.recordIntervalMs);
      return;
    }
    this._later(iface, fresh, additionals, range[0] + this.random() * (range[1] - range[0]), querier);
  }

  /**
   * Answers `querier` on `iface` after `wait` ms, with whatever else is to
   * be answered there by then. Each answer waiting keeps the queriers it is
   * for.
   */
  _later(iface, answers, additionals, wait, querier) {
    if (!iface.pending) iface.pending = { answers: new Map(), additionals: new Map(), at: Infinity, timer: null };
    const pending = iface.pending;
    for (const record of answers) {
      const key = recordKey(record);
      const entry = pending.answers.get(key) || { record, queriers: new Set() };
      entry.queriers.add(querier);
      pending.answers.set(key, entry);
    }
    for (const record of additionals) pending.additionals.set(recordKey(record), { record });
    const at = this.clock.now() + wait;
    if (at >= pending.at) return;
    this._clear(pending, 'timer');
    pending.at = at;
    pending.timer = this._after(wait, () => {
      pending.timer = null;
      iface.pending = null;
      const answering = [...pending.answers.values()].map((entry) => entry.record);
      const extra = [...pending.additionals].filter(([key]) => !pending.answers.has(key)).map(([, entry]) => entry.record);
      this._respond(iface, answering, extra, this.timing.recordIntervalMs);
    });
  }

  /**
   * The answers `querier` lists as known, with at least half their TTL, are
   * no longer waiting on `iface` for it; one waiting for no one else is
   * dropped.
   */
  _known(iface, known, querier) {
    const pending = iface.pending;
    if (!pending || known.length === 0) return;
    for (const [key, entry] of pending.answers) {
      if (!entry.queriers.has(querier) || !isKnown(entry.record, known, 0.5)) continue;
      entry.queriers.delete(querier);
      if (entry.queriers.size === 0) pending.answers.delete(key);
    }
    if (pending.answers.size === 0) this._dropPending(iface);
  }

  /** Drops the answers waiting on `iface` that another responder sent, with at least their TTL. */
  _suppress(iface, sent) {
    const pending = iface.pending;
    if (!pending || sent.length === 0) return;
    for (const [key, entry] of pending.answers) {
      if (isKnown(entry.record, sent, 1)) pending.answers.delete(key);
    }
    if (pending.answers.size === 0) this._dropPending(iface);
  }

  /** Answers a query from a port other than 5353 to the querier: its id and questions, short TTLs, no cache-flush. */
  _answerLegacy(message, iface, rinfo) {
    const { answers, additionals } = this._answers(message.questions, iface);
    if (answers.length === 0 || this.legacyLimit.take(rinfo.address) > 0) return;
    const legacy = (record) => ({ ...record, flush: false, ttl: Math.min(record.ttl, LEGACY_TTL) });
    let buffer;
    try {
      buffer = packet.encode({
        id: message.id,
        flags: RESPONSE,
        questions: message.questions.map((q) => ({ name: q.name, type: q.type, cls: q.cls })),
        answers: answers.map(legacy),
        additionals: additionals.map(legacy),
      });
    } catch (err) {
      if (!(err instanceof packet.PacketError)) throw err;
      return;
    }
    this.stats.answered += 1;
    this._enqueue({ iface: null, address: rinfo.address, port: rinfo.port, buffer });
  }
}

module.exports = {
  MdnsResponder,
  instanceLabel,
  hostLabel,
  MDNS_ADDRESS,
  MDNS_PORT,
  SERVICE,
  DEFAULTS,
};
