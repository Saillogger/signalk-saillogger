/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * Fusion stereos on the boat's network.
 *
 *   - Found over UDP: the 19 bytes "fusion.client.probe" sent to port 9631
 *     are answered with an XML announcement broadcast to port 9630, so the
 *     plugin listens there. A stereo also announces itself unasked, as when
 *     its power changes, and answers in standby too. A probe goes to
 *     255.255.255.255, which may leave by one network only, and to the
 *     broadcast address of each of the host's networks on the boat (as
 *     lan.js counts them); and since broadcasts get lost on Wi-Fi, to each
 *     stereo's last address too. While a stereo's connection is open, its
 *     power is as the connection reports it: an announcement can be older.
 *   - Controlled over TCP, port 7931, with no login. A frame is FF, the
 *     payload's length (2 bytes, little-endian), the payload, and the XOR
 *     of the payload's bytes. A payload is a message id, its kind (00 a
 *     command, 80 a status, 40 a network status) and its arguments; numbers
 *     are little-endian, and text is its length, its UTF-8 bytes and a 0.
 *     Every client connected gets every status, and the power about every
 *     second.
 *
 * A stereo is known by its serial number, since its address can change,
 * with the address and port it last announced. It is connected, and its
 * status read, from connect() to disconnect(): while an alarm, a test of
 * it or a put-back runs. Discovery listens from start() to stop(), and
 * from attach() to detach().
 */

'use strict';

const dgram = require('dgram');
const net = require('net');
const os = require('os');
const { Clock } = require('../clock');
const { isLanInterface, isLanAddress } = require('../local/lan');
const { decodeEntities } = require('./upnp');

const PROBE = Buffer.from('fusion.client.probe', 'ascii');
const ANNOUNCE_PORT = 9630;
const PROBE_PORT = 9631;
const CONTROL_PORT = 7931;
// Where the plugin listens for announcements, and where probes go.
const LISTEN = Object.freeze({ address: '0.0.0.0', port: ANNOUNCE_PORT });
const BROADCAST = Object.freeze({ address: '255.255.255.255', port: PROBE_PORT });
const ZONES = 4;
const MAX_VOLUME = 24;
// The source type of a stereo's UPnP renderer.
const UPNP_SOURCE_TYPE = 18;
const MAX_PAYLOAD = 8192; // bytes: the largest a stereo sends, a piece of cover art, is about 1 KB
const MAX_ANNOUNCEMENT = 4096; // bytes: a stereo's is under 1 KB
const MAX_QUEUED = 64; // commands kept while a connection opens
const MAX_STEREOS = 16; // stereos kept: a boat has a few
const NOT_REPORTED = 0xff; // a zone's level the stereo leaves out
const SERIAL = /^[A-Za-z0-9._-]{1,64}$/;
const EMPTY = Buffer.alloc(0);

const STATUS = 0x80;
// The status messages read, by message id, with the kind watch() tells.
const KINDS = new Map([
  [0x20, 'power'], [0x17, 'mute'], [0x1d, 'volumes'], [0x1c, 'limits'], [0x02, 'source'],
  [0x05, 'title'], [0x09, 'progress'], [0x04, 'media'], [0x08, 'picture'], [0x21, 'name'],
]);
// A track's play state, by the low byte the stereo sends.
const PLAY_STATES = ['invalid', 'playing', 'paused', 'stopped'];

const TIMING = {
  probeEveryMs: 60 * 1000, // between probes, while discovery runs
  missingMs: 3 * 60 * 1000 + 5000, // with no stereo heard for this long, three probes went unanswered
  connectMs: 5000, // for a connection to open
  deadMs: 15 * 1000, // a connection with no frame read for this long is dead: the stereo sends its power every second
  reconnectMs: 1000, // after a connection closes, before it opens again
  closeMs: 1000, // for a connection ended to close, before it is destroyed
};

function xor(bytes) {
  let x = 0;
  for (const b of bytes) x ^= b;
  return x;
}

/** A payload in its frame: FF, its length (2 bytes, little-endian), the payload, and the XOR of its bytes. */
function frame(payload) {
  const out = Buffer.alloc(payload.length + 4);
  out[0] = 0xff;
  out.writeUInt16LE(payload.length, 1);
  Buffer.from(payload).copy(out, 3);
  out[out.length - 1] = xor(payload);
  return out;
}

/**
 * The frames in a byte stream, where a read can hold several frames or part
 * of one: push(bytes) gives the messages it completes, [{ id, kind, body }].
 * Bytes before an FF, an FF with a length no frame has (under 2, or over
 * MAX_PAYLOAD), and a frame whose check fails are dropped, and counted in
 * `bad`; reading goes on from the next FF. It holds one frame at most.
 */
class Deframer {
  constructor() {
    this._buf = EMPTY;
    this.bad = 0;
  }

  push(bytes) {
    let buf = this._buf.length ? Buffer.concat([this._buf, bytes]) : bytes;
    const out = [];
    while (buf.length >= 3) {
      if (buf[0] !== 0xff) {
        const next = buf.indexOf(0xff);
        buf = next < 0 ? EMPTY : buf.subarray(next);
        this.bad += 1;
        continue;
      }
      const length = buf.readUInt16LE(1);
      if (length < 2 || length > MAX_PAYLOAD) {
        buf = buf.subarray(1);
        this.bad += 1;
        continue;
      }
      if (buf.length < length + 4) break;
      const payload = buf.subarray(3, 3 + length);
      const good = xor(payload) === buf[3 + length];
      buf = buf.subarray(length + 4);
      if (good) out.push({ id: payload[0], kind: payload[1], body: payload.subarray(2) });
      else this.bad += 1;
    }
    // A copy, so that a large read is not kept for the part of a frame it ends with.
    this._buf = buf.length ? Buffer.from(buf) : EMPTY;
    return out;
  }
}

/** Text the stereo sends at `offset`: its length, its UTF-8 bytes and a 0. null without one. */
function textAt(body, offset) {
  if (offset >= body.length) return null;
  const end = Math.min(body.length, offset + 1 + body[offset]);
  return body.subarray(offset + 1, end).toString('utf8').replace(/\0+$/, '');
}

/** A name as told: without control characters, 64 characters at most; null when empty. */
function cleanName(value) {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const text = Array.from(value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()).slice(0, 64).join('').trim();
  return text || null;
}

/**
 * The host's IPv4 addresses on the boat's network, as lan.js counts it:
 * [{ address, netmask }], from os.networkInterfaces() or its like.
 */
function localInterfaces(interfaces = os.networkInterfaces()) {
  const out = [];
  for (const [name, list] of Object.entries(interfaces || {})) {
    if (!isLanInterface(name) || !Array.isArray(list)) continue;
    for (const a of list) {
      if (!a || a.internal || !(a.family === 'IPv4' || a.family === 4) || !isLanAddress(a.address, 'IPv4')) continue;
      out.push({ address: a.address, netmask: a.netmask });
    }
  }
  return out;
}

/** An interface's directed broadcast address: its address with the host bits set. null without host bits, or if not IPv4. */
function directedBroadcast(iface) {
  if (!iface || !net.isIPv4(iface.address) || !net.isIPv4(iface.netmask)) return null;
  const mask = iface.netmask.split('.').map(Number);
  if (mask.every((b) => b === 255)) return null;
  return iface.address.split('.').map((b, i) => Number(b) | (~mask[i] & 0xff)).join('.');
}

function isSerial(value) {
  return typeof value === 'string' && SERIAL.test(value);
}

/** An element's attributes, the first of each name: XML's own entities only are read. Names are short, so that hostile text reads fast. */
function attributes(text) {
  const out = Object.create(null);
  const re = /([\w.:-]{1,64})\s*=\s*"([^"]*)"/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (!(m[1] in out)) out[m[1]] = decodeEntities(m[2]);
  }
  return out;
}

/**
 * A stereo's announcement, from a datagram that came from `from`:
 * { serial, name, model, power, ip, port }, or null. It is small and flat:
 * its <server> attributes are read, and the address and port of its
 * fusion.audio.server service, which must be the address it came from, so
 * that nothing can point the plugin at another host.
 */
function parseAnnouncement(data, from) {
  if (!Buffer.isBuffer(data) || data.length > MAX_ANNOUNCEMENT) return null;
  const text = data.toString('utf8');
  const server = /<server\b([^<>]*)>/.exec(text);
  if (!server) return null;
  let control = null;
  const services = /<service\b([^<>]*)>/g;
  for (let m = services.exec(text); m !== null && !control; m = services.exec(text)) {
    const service = attributes(m[1]);
    if (service.name === 'fusion.audio.server') control = service;
  }
  if (!control) return null;
  const attrs = attributes(server[1]);
  const serial = (attrs.esn || '').trim();
  const ip = (control.ip_address || '').trim();
  const port = control.port === undefined ? CONTROL_PORT : Number(control.port);
  const source = String(from || '').replace(/^::ffff:/i, '');
  if (!isSerial(serial) || !net.isIPv4(ip) || ip !== source) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const state = String(attrs.power_state || '').trim().toLowerCase();
  return {
    serial,
    name: cleanName(attrs.name),
    model: cleanName(attrs.model),
    power: state === 'on' ? true : state === 'off' ? false : null,
    ip,
    port,
  };
}

function byte(value, what) {
  if (!Number.isInteger(value) || value < 0 || value > 255) throw new Error(`${what}: ${value} is not a byte`);
  return value;
}

/** One stereo, by its serial number. null is unknown throughout. */
class Stereo {
  constructor(network, serial) {
    this._network = network;
    this.serial = serial;
    this.ip = null; // the address it last announced
    this.port = network.controlPort;
    this.model = null;
    this.power = null; // true on, false off
    this.mute = null; // true muted
    this.volumes = new Array(ZONES).fill(null);
    this.limits = new Array(ZONES).fill(null);
    this.source = null; // the current source's id
    this.sources = new Map(); // id -> { type, name }
    this.name = null; // the unit's name
    this.tracks = new Map(); // source id -> { title, progress, state, picture }
    this._pieces = new Map(); // source id -> { size, got }: its track's picture, as its pieces come
    this.seenAt = null; // monotonic ms of the latest thing heard from it
    this.answeredAt = null; // monotonic ms of the latest message on its connection
    this.reportedAt = new Map(); // what it reported (see reportedSince()) -> monotonic ms of the latest report
    this._wanted = false; // to be connected: from connect() to disconnect()
    this._socket = null; // the connection, open or opening
    this._ready = false; // it is open
    this.connection = 0; // how many have opened: the open one's number, while connected
    this._queue = []; // frames waiting for it to open
    this._deframer = new Deframer();
    this._retry = null; // the timer that opens it again
    this._quiet = null; // the timer that ends it when it says nothing
    this._failing = false; // a failure was logged, and the stereo has not been heard on a connection since
  }

  /**
   * Whether it has reported a value for each of these since a monotonic
   * time: 'power', 'mute', 'source' (the current one), each zone's
   * 'volumes0' to 'volumes3' and 'limits0' to 'limits3', and 'volumes' and
   * 'limits' for a message of them, whatever zones it gives.
   */
  reportedSince(since, ...kinds) {
    return kinds.every((kind) => (this.reportedAt.get(kind) ?? -Infinity) >= since);
  }

  /** The id of its UPnP source: by type, else by name; null while unknown. */
  upnpSource() {
    let byName = null;
    for (const [id, s] of this.sources) {
      if (s.type === UPNP_SOURCE_TYPE) return id;
      if (byName === null && typeof s.name === 'string' && /upnp/i.test(s.name)) byName = id;
    }
    return byName;
  }

  track(sourceId) {
    let track = this.tracks.get(sourceId);
    if (!track) {
      // picture: true once it came whole, false while none or until then, null before any
      track = { title: null, progress: null, state: null, picture: null };
      this.tracks.set(sourceId, track);
    }
    return track;
  }

  /** Whether its connection is open. */
  get connected() {
    return this._ready;
  }

  /**
   * Keeps a connection to it open from now until disconnect(), opened again
   * whenever it closes or goes silent; each one asks for its status as it
   * opens. Without an address, it probes every reconnectMs, and opens once
   * one is announced.
   */
  connect() {
    this._wanted = true;
    if (!this._socket && !this._retry) this._open();
  }

  /** Closes its connection; commands not sent yet are dropped. The next connect() logs its own first failure. */
  disconnect() {
    this._wanted = false;
    this._queue = [];
    this._failing = false;
    clearTimeout(this._retry);
    this._retry = null;
    this._close();
  }

  requestStatus() {
    this._send([0x01, 0x00]);
  }

  setSource(sourceId) {
    this._send([0x02, 0x00, byte(sourceId, 'source')]);
  }

  setMute(on) {
    this._send([0x11, 0x00, on ? 1 : 2]);
  }

  /** zone 0 to 3, volume 0 to 24. */
  setZoneVolume(zone, volume) {
    this._send([0x18, 0x00, byte(zone, 'zone'), byte(volume, 'volume')]);
  }

  setPower(on) {
    this._send([0x1c, 0x00, on ? 1 : 2]);
  }

  /** Bytes read from its connection: each status in them applied, and told to the watchers. The number of frames read. */
  receive(bytes) {
    const frames = this._deframer.push(bytes);
    for (const { id, kind, body } of frames) {
      this.seenAt = this._network.clock.monoNow();
      this.answeredAt = this.seenAt;
      const name = kind === STATUS ? KINDS.get(id) : undefined;
      if (name === undefined) continue;
      const sourceId = this._apply(name, body);
      this._network._notify(this, name, sourceId);
    }
    return frames.length;
  }

  /** A command, sent now if its connection is open, else once it opens; dropped while it is not wanted. */
  _send(payload) {
    const bytes = frame(Buffer.from(payload));
    if (this._ready) {
      this._socket.write(bytes);
    } else if (this._wanted) {
      this._queue.push(bytes);
      if (this._queue.length > MAX_QUEUED) this._queue.shift();
    }
  }

  _open() {
    this._retry = null;
    if (!this._wanted) return;
    const network = this._network;
    const { connectMs, deadMs, reconnectMs } = network.timing;
    // Without an address, or failing, it may have a new one: probes find it there.
    if (!this.ip || this._failing) network.probe();
    if (!this.ip) {
      this._retry = setTimeout(() => this._open(), reconnectMs);
      return;
    }
    let socket;
    try {
      socket = net.connect({ host: this.ip, port: this.port });
    } catch (err) {
      this._failed(err.code || err.message);
      this._retry = setTimeout(() => this._open(), reconnectMs);
      return;
    }
    this._socket = socket;
    this._ready = false;
    this._deframer = new Deframer();
    const mine = () => this._socket === socket;
    // Opening, then each read, puts off the end of a connection that says nothing.
    this._quiet = setTimeout(() => {
      if (!mine()) return;
      this._failed(`no answer in ${connectMs / 1000} s`);
      socket.destroy();
    }, connectMs);
    socket.setNoDelay(true);
    socket.on('connect', () => {
      if (!mine()) return;
      this.connection += 1;
      this._ready = true;
      clearTimeout(this._quiet);
      this._quiet = setTimeout(() => {
        if (!mine()) return;
        this._failed(`nothing heard for ${deadMs / 1000} s`);
        socket.destroy();
      }, deadMs);
      socket.write(frame(Buffer.from([0x01, 0x00])));
      for (const bytes of this._queue.splice(0)) socket.write(bytes);
    });
    socket.on('data', (bytes) => {
      if (!mine()) return;
      let frames = 0;
      try {
        frames = this.receive(bytes);
      } catch (err) {
        network._log(`stereo ${this.serial}: ${err.message}`);
      }
      // Frames, not bytes, keep a connection open: one whose bytes cannot be read is as dead as a silent one.
      if (frames === 0) return;
      this._quiet.refresh();
      if (this._failing) network._log(`stereo ${this.serial} at ${this.ip}: connected again`);
      this._failing = false;
    });
    socket.on('error', (err) => {
      if (mine()) this._failed(err.code || err.message);
    });
    socket.on('close', () => {
      if (!mine()) return;
      this._socket = null;
      this._ready = false;
      clearTimeout(this._quiet);
      if (!this._wanted) return;
      this._failed('the connection closed');
      this._retry = setTimeout(() => this._open(), reconnectMs);
    });
  }

  /** Logs the first failure of a connection, until the stereo is heard on one again or disconnect(). */
  _failed(why) {
    if (this._failing) return;
    this._failing = true;
    this._network._log(`stereo ${this.serial} at ${this.ip}: ${why}; connecting again`);
  }

  /**
   * Ends its connection, after what was written to it: destroying it at
   * once could drop the last command. One not closed within closeMs is
   * destroyed.
   */
  _close() {
    const socket = this._socket;
    this._socket = null;
    this._ready = false;
    clearTimeout(this._quiet);
    if (!socket) return;
    socket.end();
    const timer = setTimeout(() => socket.destroy(), this._network.timing.closeMs);
    if (typeof timer.unref === 'function') timer.unref();
    socket.once('close', () => clearTimeout(timer));
  }

  /** What an announcement tells; its power only while no connection is open. A new address, while wanted, is connected to at once. */
  _announced({ name, model, power, ip, port }, now) {
    this.seenAt = now;
    if (name) this.name = name;
    if (model) this.model = model;
    // While its connection is open, that reports its power: an announcement can be older, as one sent before it woke.
    if (power !== null && !this._ready) {
      this.power = power;
      this.reportedAt.set('power', now);
    }
    if (ip === this.ip && port === this.port) return;
    this.ip = ip;
    this.port = port;
    if (!this._wanted) return;
    clearTimeout(this._retry);
    this._close();
    this._open();
  }

  /** Another stereo announced its address: this one has moved, to an address not known yet, looked for while wanted. */
  _moved() {
    this.ip = null;
    this._close();
    if (this._wanted && !this._retry) this._open();
  }

  /** Applies a status message; the source id it concerns, if any. */
  _apply(kind, body) {
    const at = this.seenAt;
    switch (kind) {
      case 'power':
      case 'mute': {
        const on = body[0] === 1 ? true : body[0] === 2 ? false : null;
        if (on === null) return null;
        this[kind] = on;
        this.reportedAt.set(kind, at);
        return null;
      }
      case 'volumes':
      case 'limits':
        this.reportedAt.set(kind, at);
        for (let z = 0; z < ZONES && z < body.length; z++) {
          if (body[z] === NOT_REPORTED) continue;
          this[kind][z] = body[z];
          this.reportedAt.set(`${kind}${z}`, at);
        }
        return null;
      case 'source': {
        if (body.length < 4) return null;
        this.sources.set(body[0], { type: body[2], name: textAt(body, 4) });
        this.source = body[1];
        this.reportedAt.set('source', at);
        return body[0];
      }
      case 'title':
        if (body.length < 1) return null;
        this.track(body[0]).title = textAt(body, 5) ?? '';
        return body[0];
      case 'progress':
        // Only a message with a position concerns its source.
        if (body.length < 5) return null;
        this.track(body[0]).progress = body.readUInt32LE(1) / 1000;
        return body[0];
      case 'media':
        if (body.length < 3) return null;
        this.track(body[0]).state = PLAY_STATES[body[1]] || 'unknown';
        return body[0];
      case 'picture': {
        // A JPEG in pieces of about 1 KB, each numbered at [10..11] (big-endian); the first piece's
        // data, after those 12 bytes, gives the picture's size at [5..8], then the picture. Under 12 bytes: none.
        if (body.length < 1) return null;
        const track = this.track(body[0]);
        if (body.length < 12) {
          track.picture = false;
          this._pieces.delete(body[0]);
          return body[0];
        }
        let data = body.subarray(12);
        if (body.readUInt16BE(10) === 0) {
          if (data.length < 9) return null;
          this._pieces.set(body[0], { size: data.readUInt32BE(5), got: 0 });
          track.picture = false;
          data = data.subarray(9);
        }
        const pieces = this._pieces.get(body[0]);
        if (!pieces) return null;
        pieces.got += data.length;
        if (pieces.got < pieces.size) return null;
        track.picture = true;
        this._pieces.delete(body[0]);
        return body[0];
      }
      case 'name': {
        const name = cleanName(textAt(body, 0));
        if (name) this.name = name;
        return null;
      }
      default:
        return null;
    }
  }
}

/** The Fusion stereos on the network, by serial number. */
class FusionNetwork {
  /**
   * @param {Clock} clock  for when a stereo was heard
   * @param {function} createSocket  dgram's, or a stand-in
   * @param {object} bind  where announcements are listened for, { address, port }
   * @param {object} target  where probes go, { address, port }; they also go, on that port, to the
   *   broadcast address of each interface, and to each stereo's last address
   * @param {function} interfaces  the host's IPv4 addresses on the boat's network, [{ address, netmask }]
   * @param {number} controlPort  a stereo's TCP port until it announces one
   * @param {object} timing  any of TIMING
   */
  constructor({
    clock = new Clock(), log = () => {}, createSocket = dgram.createSocket, bind = LISTEN, target = BROADCAST, interfaces = localInterfaces,
    controlPort = CONTROL_PORT, timing = {},
  } = {}) {
    this.clock = clock;
    this.log = log;
    this.createSocket = createSocket;
    this.bind = bind;
    this.target = target;
    this.interfaces = interfaces;
    this.controlPort = controlPort;
    this.timing = { ...TIMING, ...timing };
    this.startedAt = null; // monotonic ms of start()
    this._stereos = new Map(); // serial -> Stereo
    this._watchers = new Set();
    this._started = false;
    this._attached = false;
    this._socket = null; // the UDP socket, once bound
    this._binding = null; // the UDP socket being bound
    this._probing = null; // the timer of the next probe, while started
    this._probeOnBind = false;
    this._listenFailed = false; // logged
    this._probeFailed = new Set(); // the addresses a probe could not be sent to, as logged
    this._interfacesFailed = false; // logged
  }

  _log(message) {
    this.log(`Fusion: ${message}`);
  }

  /** Discovery, until stop(): listens for announcements, and probes now and every probeEveryMs. */
  start() {
    if (this._started) return;
    this._started = true;
    this.startedAt = this.clock.monoNow();
    this._listen();
    this.probe();
    this._probing = setInterval(() => this.probe(), this.timing.probeEveryMs);
    if (typeof this._probing.unref === 'function') this._probing.unref();
  }

  /** Ends discovery; the connections of an alarm still attached stay until detach(). */
  stop() {
    this._started = false;
    clearInterval(this._probing);
    this._probing = null;
    if (!this._attached) this._unlisten();
  }

  /** For an alarm, until detach(): listens for announcements, and stereos can be connected. */
  attach() {
    this._attached = true;
    this._listen();
  }

  /** Every connection closed; listening too, unless discovery runs. */
  detach() {
    this._attached = false;
    for (const stereo of this._stereos.values()) stereo.disconnect();
    if (!this._started) this._unlisten();
  }

  get attached() {
    return this._attached;
  }

  /**
   * Probes for stereos: to the target, to the broadcast address of each
   * interface, and to each stereo's last address. Once listening, if it is
   * not yet.
   */
  probe() {
    if (!this._socket) {
      this._probeOnBind = true;
      this._listen();
      return;
    }
    this._probeOnBind = false;
    const addresses = new Set([this.target.address, ...this._broadcasts()]);
    for (const stereo of this._stereos.values()) if (stereo.ip) addresses.add(stereo.ip);
    for (const address of this._probeFailed) if (!addresses.has(address)) this._probeFailed.delete(address);
    for (const address of addresses) {
      try {
        this._socket.send(PROBE, this.target.port, address, (err) => this._probed(address, err));
      } catch (err) {
        this._probed(address, err);
      }
    }
  }

  /** The broadcast address of each of the host's networks on the boat: each one's with host bits. */
  _broadcasts() {
    let list;
    try {
      list = this.interfaces();
    } catch (err) {
      if (!this._interfacesFailed) this._log(`cannot list the network interfaces (${err.code || err.message}): probing ${this.target.address} only`);
      this._interfacesFailed = true;
      return [];
    }
    return (Array.isArray(list) ? list : []).map(directedBroadcast).filter(Boolean);
  }

  /** A failure to send a probe is logged once for each address, until one goes there. */
  _probed(address, err) {
    if (!err) {
      this._probeFailed.delete(address);
    } else if (!this._probeFailed.has(address)) {
      this._probeFailed.add(address);
      this._log(`cannot send a probe to ${address} (${err.code || err.message})`);
    }
  }

  /** The stereo with a serial number, whether or not it has been heard. */
  stereo(serial) {
    let stereo = this._stereos.get(serial);
    if (!stereo) {
      stereo = new Stereo(this, serial);
      this._stereos.set(serial, stereo);
    }
    return stereo;
  }

  /** A stereo's last address, as an earlier run kept it: connected to there until it announces another. */
  remember(serial, ip) {
    const stereo = this.stereo(serial);
    if (!stereo.ip && net.isIPv4(ip)) stereo.ip = ip;
    return stereo;
  }

  /** The stereos heard. */
  get stereos() {
    return [...this._stereos.values()].filter((s) => s.seenAt !== null);
  }

  /** The stereos with an address: those heard, and those remembered. */
  get known() {
    return [...this._stereos.values()].filter((s) => s.ip !== null);
  }

  /** Whether no stereo has been heard for missingMs, counted from start(). */
  missing() {
    let latest = this.startedAt ?? -Infinity;
    for (const stereo of this._stereos.values()) {
      if (stereo.seenAt !== null && stereo.seenAt > latest) latest = stereo.seenAt;
    }
    return this.clock.monoNow() - latest >= this.timing.missingMs;
  }

  /** fn(stereo, kind, sourceId) after every status message and announcement, until the function returned is called. */
  watch(fn) {
    this._watchers.add(fn);
    return () => this._watchers.delete(fn);
  }

  _notify(stereo, kind, sourceId) {
    for (const watcher of [...this._watchers]) {
      try {
        watcher(stereo, kind, sourceId);
      } catch (err) {
        this._log(err.message);
      }
    }
  }

  /** Binds the UDP socket, unless it is bound or being bound. A failure is logged once, and tried again at the next probe. */
  _listen() {
    if (this._socket || this._binding) return;
    let socket;
    try {
      socket = this.createSocket({ type: 'udp4', reuseAddr: true });
      this._binding = socket;
      socket.on('message', (data, rinfo) => {
        try {
          this._heard(data, rinfo);
        } catch (err) {
          this._log(err.message);
        }
      });
      socket.on('error', (err) => {
        if (this._binding === socket) this._cannotListen(socket, err);
        else if (this._socket === socket) this._log(`UDP port ${this.bind.port}: ${err.code || err.message}`);
      });
      socket.bind({ address: this.bind.address, port: this.bind.port }, () => {
        if (this._binding !== socket) return;
        this._binding = null;
        this._socket = socket;
        if (typeof socket.unref === 'function') socket.unref();
        try {
          socket.setBroadcast(true);
        } catch (err) {
          this._log(`cannot send broadcasts (${err.code || err.message}): only stereos at a known address are probed`);
        }
        if (this._listenFailed) this._log(`listening for stereos on UDP port ${this.bind.port}`);
        this._listenFailed = false;
        if (this._probeOnBind) this.probe();
      });
    } catch (err) {
      this._cannotListen(socket, err);
    }
  }

  _cannotListen(socket, err) {
    if (this._binding === socket) this._binding = null;
    try {
      if (socket) socket.close();
    } catch (closeErr) {
      // Closed already.
    }
    if (this._listenFailed) return;
    this._listenFailed = true;
    this._log(`cannot listen on UDP port ${this.bind.port} (${err.code || err.message}): stereos are not found on the network, ` +
      'and one found before is reached at its last address');
  }

  _unlisten() {
    const socket = this._socket || this._binding;
    this._socket = null;
    this._binding = null;
    this._probeOnBind = false;
    try {
      if (socket) socket.close();
    } catch (err) {
      // Closed already.
    }
  }

  /** A datagram on the UDP socket: a stereo's announcement, or nothing. Stereos beyond MAX_STEREOS are not kept. */
  _heard(data, rinfo) {
    const found = parseAnnouncement(data, rinfo && rinfo.address);
    if (!found || (!this._stereos.has(found.serial) && this._stereos.size >= MAX_STEREOS)) return;
    for (const other of this._stereos.values()) {
      // An address and port are one stereo's at a time.
      if (other.serial !== found.serial && other.ip === found.ip && other.port === found.port) other._moved();
    }
    const stereo = this.stereo(found.serial);
    if (stereo.seenAt === null || stereo.ip !== found.ip) {
      const what = [found.name, found.model].filter(Boolean).join(', ');
      this._log(`stereo ${found.serial}${what ? ` (${what})` : ''} at ${found.ip}`);
    }
    stereo._announced(found, this.clock.monoNow());
    this._notify(stereo, 'announcement', null);
  }
}

module.exports = {
  FusionNetwork,
  Stereo,
  Deframer,
  frame,
  parseAnnouncement,
  directedBroadcast,
  localInterfaces,
  isSerial,
  PROBE,
  TIMING,
  ANNOUNCE_PORT,
  PROBE_PORT,
  CONTROL_PORT,
  ZONES,
  MAX_VOLUME,
  MAX_PAYLOAD,
  MAX_ANNOUNCEMENT,
  MAX_STEREOS,
  UPNP_SOURCE_TYPE,
};
