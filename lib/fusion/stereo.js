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
 * with the address and port it last announced, or the address an earlier
 * run kept (remember()). It is connected, and its status read, from
 * connect() to disconnect(): while an alarm, a test of it or a put-back
 * runs. Discovery listens from start() to stop(), and from attach() to
 * detach(). While discovery runs and no alarm is attached, each stereo
 * with an address that did not answer the latest probe is checked there
 * once each probeEveryMs, and one an earlier run kept as discovery starts,
 * as a stereo can stop answering probes and still answer on its control
 * port: a connection that opens, closed at once with nothing sent, counts
 * as hearing it (_check()). With no stereo heard over a whole round, the
 * stereos' UPnP players are searched for, at most once each searchEveryMs,
 * and for an alarm that finds no stereo, at most once each probeEveryMs
 * (search()): a Fusion player gives its stereo's serial number and
 * address, which counts once a check finds the stereo there, and where a
 * connection wanted then opens (_search()). No stereo heard for missingMs
 * is missing: that it goes missing, and that one is back, is logged and
 * told to the watchers, each once.
 *
 * A stereo tells its zones, with their names, only while it is on. While
 * discovery runs and no alarm is attached, they are read as it is found
 * on, and again each time it has been turned on (_readZones()).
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
  [0x2d, 'zone'], [0x14, 'setting'], [0x15, 'settings'],
]);
// Of a stereo's settings, by id, those read, 1 for yes and 0 for no: whether zone 2 is linked to
// zone 1, sharing its volume, and whether zones 2, 3 and 4 are enabled.
const ZONE_2_LINKED = 2;
const ZONES_ENABLED = [null, 3, 4, 5]; // by zone: zone 1 always is
// A track's play state, by the low byte the stereo sends.
const PLAY_STATES = ['invalid', 'playing', 'paused', 'stopped'];

const TIMING = {
  probeEveryMs: 60 * 1000, // between probes, and checks of the stereos that did not answer one, while discovery runs
  missingMs: 3 * 60 * 1000 + 5000, // with no stereo heard for this long, three probes and checks went unanswered
  searchEveryMs: 15 * 60 * 1000, // between searches for the stereos' UPnP players, while none is heard
  connectMs: 5000, // for a connection to open
  deadMs: 15 * 1000, // a connection with no frame read for this long is dead: the stereo sends its power every second
  reconnectMs: 1000, // after a connection closes, before it opens again
  closeMs: 1000, // for a connection ended to close, before it is destroyed
  zonesMs: 15 * 1000, // for a stereo that is on to tell its zones: one just turned on takes up to 8 s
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
    this.zoneNames = new Array(ZONES).fill(null);
    this.settings = new Map(); // id -> value, of those read
    this.zonesTold = false; // it has told its zones, whole
    this.zonesRead = false; // they have been read since it was last heard in standby (_readZones())
    this.keptZones = null; // its zones() as an earlier run kept them
    this.source = null; // the current source's id
    this.sources = new Map(); // id -> { type, name }
    this.name = null; // the unit's name
    this.tracks = new Map(); // source id -> { title, progress, state, picture }
    this._pieces = new Map(); // source id -> { size, got }: its track's picture, as its pieces come
    this.seenAt = null; // monotonic ms of the latest thing heard from it
    this.announcedAt = null; // monotonic ms of its latest announcement
    this.answeredAt = null; // monotonic ms of the latest message on its connection
    this._checkOnly = false; // a check found it at its address since it last announced itself, as logged
    this.reportedAt = new Map(); // what it reported (see reportedSince()) -> monotonic ms of the latest report
    this._wanted = false; // to be connected: from connect() to disconnect()
    this._socket = null; // the connection, open or opening
    this._ready = false; // it is open
    this.connection = 0; // how many have opened: the open one's number, while connected
    this.connectedAt = null; // monotonic ms the latest one opened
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

  /**
   * The zones it can sound in, as it last told them, else as an earlier run
   * kept them, [{ zones, name }]: each with its number, 1 to 4, and two that
   * are linked as one entry, as they share a volume. Left out: one whose
   * volume it does not report, one disabled in its settings, and one limited
   * to 0. null until it has told them, which it does only while on, whole
   * once it has told their names: as it is turned on, those and its settings
   * come up to 3 s after the volumes.
   */
  zones() {
    if (!this.zonesTold) return this.keptZones;
    const sounding = this.volumes.flatMap((volume, z) => (
      volume === null || this.limits[z] === 0 || this.settings.get(ZONES_ENABLED[z]) === 0 ? [] : [z]
    ));
    const linked = this.settings.get(ZONE_2_LINKED) === 1 && sounding.includes(0) && sounding.includes(1);
    return (linked ? [[0, 1], ...sounding.slice(2).map((z) => [z])] : sounding.map((z) => [z])).map((zones) => ({
      zones: zones.map((z) => z + 1),
      name: cleanName(zones.map((z) => this.zoneNames[z] || `Zone ${z + 1}`).join(' + ')),
    }));
  }

  /**
   * Of its zones, 1 to 4, the Set an alarm sounds in when only some are
   * chosen: `only`, { serial, on }, the stereo they were chosen on and their
   * numbers; one linked to a zone chosen is in it too. null for every zone:
   * with none chosen, or chosen on another stereo, or once none of those
   * chosen can sound, so that no choice leaves an alarm silent.
   */
  chosenZones(only) {
    if (!only || only.serial !== this.serial) return null;
    const zones = this.zones();
    if (zones === null) return new Set(only.on);
    const chosen = zones.flatMap((entry) => (entry.zones.some((zone) => only.on.includes(zone)) ? entry.zones : []));
    return chosen.length ? new Set(chosen) : null;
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

  /**
   * Bytes read from its connection, or from another (_readZones()) with its
   * own deframer: each status in them applied, and told to the watchers.
   * The number of frames read.
   */
  receive(bytes, deframer = this._deframer) {
    const frames = deframer.push(bytes);
    for (const { id, kind, body } of frames) {
      this._network._seen(this);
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
      this.connectedAt = network.clock.monoNow();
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
    this.announcedAt = now;
    if (name) this.name = name;
    if (model) this.model = model;
    // While its connection is open, that reports its power: an announcement can be older, as one sent before it woke.
    if (power !== null && !this._ready) {
      this.power = power;
      this.reportedAt.set('power', now);
      if (!power) this.zonesRead = false;
    }
    if (ip !== this.ip || port !== this.port) {
      this.ip = ip;
      this.port = port;
      this._reopen();
    }
    // Heard once its address is set, so that one back is told where it is.
    this._network._seen(this, now);
  }

  /** At a new address: a connection wanted opens there at once. */
  _reopen() {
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
        if (kind === 'power' && !on) this.zonesRead = false;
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
      case 'zone':
        if (body[0] < ZONES) this.zoneNames[body[0]] = cleanName(textAt(body, 1));
        this.zonesTold = true;
        return null;
      case 'setting':
      case 'settings':
        // Each an id and its value (4 bytes each): one alone, or after how many there are (4 bytes), in several messages.
        for (let i = kind === 'setting' ? 0 : 4; i + 8 <= body.length; i += 8) {
          const id = body.readUInt32LE(i);
          if (id === ZONE_2_LINKED || ZONES_ENABLED.includes(id)) this.settings.set(id, body.readUInt32LE(i + 4));
        }
        return null;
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
   * @param {object} upnp  the Upnp (upnp.js) that searches for the stereos' players, or null for no search
   * @param {object} timing  any of TIMING
   */
  constructor({
    clock = new Clock(), log = () => {}, createSocket = dgram.createSocket, bind = LISTEN, target = BROADCAST, interfaces = localInterfaces,
    controlPort = CONTROL_PORT, upnp = null, timing = {},
  } = {}) {
    this.clock = clock;
    this.log = log;
    this.createSocket = createSocket;
    this.bind = bind;
    this.target = target;
    this.interfaces = interfaces;
    this.controlPort = controlPort;
    this.upnp = upnp;
    this.timing = { ...TIMING, ...timing };
    this.startedAt = null; // monotonic ms of start()
    this._stereos = new Map(); // serial -> Stereo
    this._watchers = new Set();
    this._started = false;
    this._attached = false;
    this._socket = null; // the UDP socket, once bound
    this._binding = null; // the UDP socket being bound
    this._probing = null; // the timer of the next round, while started
    this._roundAt = null; // monotonic ms of the latest round's probe
    this._checks = new Map(); // stereo -> { own, end }: its check, or the read of its zones, while one runs; whether at its own address
    this._searching = false; // a search for the stereos' players runs
    this._searchedAt = null; // monotonic ms of the latest, while no stereo is heard, or for an alarm
    this._missing = false; // missing, as last told
    this._missingTimer = null; // when missingMs will have passed, as last heard
    this._probeOnBind = false;
    this._listenFailed = false; // logged
    this._probeFailed = new Set(); // the addresses a probe could not be sent to, as logged
    this._interfacesFailed = false; // logged
  }

  _log(message) {
    this.log(`Fusion: ${message}`);
  }

  /**
   * Discovery, until stop(): listens for announcements, probes now, and
   * then every probeEveryMs, a round (_round()). A stereo only remembered
   * is checked at its address at once too: one that answers on its control
   * port only is heard, and not searched for at the first round.
   */
  start() {
    if (this._started) return;
    this._started = true;
    this.startedAt = this.clock.monoNow();
    this._roundAt = this.startedAt;
    this._listen();
    this.probe();
    for (const stereo of this._stereos.values()) if (stereo.seenAt === null) this._check(stereo, stereo.ip, { quiet: true });
    this._probing = setInterval(() => this._round(), this.timing.probeEveryMs);
    if (typeof this._probing.unref === 'function') this._probing.unref();
    this._checkMissing();
  }

  /** Ends discovery; the connections of an alarm still attached stay until detach(). */
  stop() {
    this._started = false;
    clearInterval(this._probing);
    this._probing = null;
    clearTimeout(this._missingTimer);
    this._missingTimer = null;
    this._missing = false;
    this._searchedAt = null;
    this._endChecks();
    if (!this._attached) this._unlisten();
  }

  /**
   * For an alarm, until detach(): listens for announcements, and stereos
   * can be connected; no check at a stereo's own address runs meanwhile.
   */
  attach() {
    this._attached = true;
    this._endChecks(true);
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

  /**
   * Discovery's round, every probeEveryMs: a probe, and, unless an alarm is
   * attached, a check of each stereo with an address that did not answer
   * the round before's (_check()); then, with no stereo heard since the
   * round before, a search for their players (_search()), at once, and
   * again each searchEveryMs while none is.
   */
  _round() {
    const since = this._roundAt;
    const now = this.clock.monoNow();
    this._roundAt = now;
    this.probe();
    if (!this._attached) {
      const stereos = [...this._stereos.values()];
      for (const stereo of stereos) {
        if (stereo.announcedAt === null || stereo.announcedAt < since) this._check(stereo);
      }
      if (stereos.some((s) => s.seenAt !== null && s.seenAt >= since)) {
        this._searchedAt = null;
      } else if (this.upnp && !this._searching && (this._searchedAt === null || now - this._searchedAt >= this.timing.searchEveryMs)) {
        this._searchedAt = now;
        this._search();
      }
    }
    this._checkMissing();
  }

  /**
   * Checks that a stereo is at an address, its own unless another is given:
   * a connection to its control port, closed as soon as it opens, with
   * nothing sent. One that opens counts as hearing it. At its own address,
   * as the stereo did not answer a probe, that is told to the watchers as
   * 'answered', and the first since the stereo last announced itself is
   * logged, unless `quiet`; only while discovery runs, no alarm is attached
   * and nothing connects to the stereo, and ended as an alarm attaches. At
   * another address, as its UPnP player gives, the stereo is found there,
   * unless it is connected meanwhile: that is logged, a connection wanted
   * opens there, and it is told as 'found'. One at a time for each stereo.
   */
  _check(stereo, ip = stereo.ip, { quiet = false } = {}) {
    const own = ip === stereo.ip;
    if (ip === null || this._checks.has(stereo)) return;
    if (own ? !this._started || this._attached || stereo._wanted || stereo._socket : (!this._started && !this._attached) || stereo.connected) return;
    const was = stereo.ip;
    const { port } = stereo;
    let socket;
    try {
      socket = net.connect({ host: ip, port });
    } catch (err) {
      return;
    }
    let timer = null;
    const check = { own, end: null };
    check.end = () => {
      clearTimeout(timer);
      if (this._checks.get(stereo) === check) this._checks.delete(stereo);
      socket.destroy();
    };
    this._checks.set(stereo, check);
    timer = setTimeout(check.end, this.timing.connectMs);
    if (typeof timer.unref === 'function') timer.unref();
    socket.on('error', check.end);
    socket.on('connect', () => {
      check.end();
      // Not if it has announced another address since; at its own, nor if an alarm wants it; at another, nor if connected.
      if (stereo.ip !== was || stereo.port !== port || (own ? stereo._wanted : stereo.connected)) return;
      if (!own) {
        // An address and port are one stereo's at a time.
        for (const other of this._stereos.values()) if (other !== stereo && other.ip === ip && other.port === port) other._moved();
        stereo.ip = ip;
        stereo._checkOnly = true;
        stereo._reopen();
        this._log(`stereo ${stereo.serial} found through its UPnP player at ${ip}: it does not answer probes`);
        this._seen(stereo);
        this._notify(stereo, 'found', null);
        return;
      }
      this._seen(stereo);
      this._notify(stereo, 'answered', null);
      this._readZones(stereo); // it may be on: it has not said
      if (stereo._checkOnly || quiet) return;
      stereo._checkOnly = true;
      this._log(`stereo ${stereo.serial} at ${ip} answers on its control port, not to probes`);
    });
  }

  /**
   * Reads a stereo's zones, unless they have been since it was last heard
   * in standby: on a connection of its own, as a check's, its status asked
   * for once, kept open for zonesMs, as a stereo just turned on tells them
   * up to 8 s later. Told to the watchers as 'zones' once over: one that
   * answered, and told no volumes, has no zones to choose from. Ended
   * sooner, as it reports standby, as an alarm attaches or with the
   * connection lost, they are read again as it is next heard. Only while
   * discovery runs, no alarm is attached and nothing connects to it.
   */
  _readZones(stereo) {
    const { ip, port } = stereo;
    if (stereo.zonesRead || ip === null || this._checks.has(stereo)) return;
    if (!this._started || this._attached || stereo._wanted || stereo._socket) return;
    let socket;
    try {
      socket = net.connect({ host: ip, port });
    } catch (err) {
      return;
    }
    const since = this.clock.monoNow();
    const deframer = new Deframer();
    let timer = null;
    const read = { own: true, end: null };
    read.end = () => {
      clearTimeout(timer);
      if (this._checks.get(stereo) === read) this._checks.delete(stereo);
      socket.destroy();
    };
    this._checks.set(stereo, read);
    timer = setTimeout(() => {
      read.end();
      stereo.zonesRead = stereo.reportedSince(since, 'volumes');
      if (stereo.zonesRead) stereo.zonesTold = true;
      else if (stereo.answeredAt >= since && !stereo.keptZones) stereo.keptZones = [];
      this._notify(stereo, 'zones', null);
    }, this.timing.zonesMs);
    if (typeof timer.unref === 'function') timer.unref();
    socket.on('error', read.end);
    socket.on('close', read.end);
    socket.on('connect', () => socket.write(frame(Buffer.from([0x01, 0x00]))));
    socket.on('data', (bytes) => {
      if (this._checks.get(stereo) !== read) return;
      // Not once it has another address: what answers here may be another stereo.
      if (stereo.ip !== ip || stereo.port !== port) {
        read.end();
        return;
      }
      stereo.receive(bytes, deframer);
      if (stereo.power === false && stereo.reportedSince(since, 'power')) read.end(); // as it says now, not as it last said
    });
  }

  /**
   * For an alarm that finds no stereo, or whose stereo is not connected: a
   * search for the stereos' UPnP players now (_search()), unless one runs,
   * or one ran within probeEveryMs.
   */
  search() {
    const now = this.clock.monoNow();
    if (!this.upnp || this._searching || (this._searchedAt !== null && now - this._searchedAt < this.timing.probeEveryMs)) return;
    this._searchedAt = now;
    this._search();
  }

  /**
   * Searches for the stereos' UPnP players, from the host's addresses on
   * the boat's network, as a stereo can stop answering probes and still
   * answer SSDP: the address of each Fusion player with a serial number is
   * checked for that stereo (_check()), unless it is the stereo's own
   * already, or the stereo is connected. A stereo counts as there only once
   * it answers there, as an alarm needs its control port. Nothing comes of
   * a search once discovery has stopped, unless an alarm is attached.
   */
  async _search() {
    this._searching = true;
    try {
      const answers = await this.upnp.search({ addresses: () => this._lanAddresses() });
      if (!this._started && !this._attached) return;
      const locations = [...new Set(answers.map((a) => a.location))];
      const described = await Promise.all(locations.map((location) => this.upnp.describe(location).catch(() => [])));
      const found = new Map(); // serial -> address, the first player's
      for (const player of described.flat()) {
        const serial = typeof player.serialNumber === 'string' ? player.serialNumber.trim() : '';
        if (!/\bfusion\b/i.test(player.manufacturer || '') || !isSerial(serial) || !net.isIPv4(player.address)) continue;
        if (!found.has(serial)) found.set(serial, player.address);
      }
      for (const [serial, address] of found) {
        if (!this._started && !this._attached) return;
        if (!this._stereos.has(serial) && this._stereos.size >= MAX_STEREOS) continue;
        const stereo = this.stereo(serial);
        if (stereo.ip === address || stereo.connected) continue;
        // A check at its old address gives way.
        const check = this._checks.get(stereo);
        if (check) check.end();
        this._check(stereo, address);
      }
    } catch (err) {
      this._log(`cannot search for the stereos' UPnP players (${err.message})`);
    } finally {
      this._searching = false;
    }
  }

  /** Ends the checks under way: every one, or those at the stereos' own addresses. */
  _endChecks(ownOnly = false) {
    for (const check of [...this._checks.values()]) if (check.own || !ownOnly) check.end();
  }

  /** The host's IPv4 addresses on the boat's network, from interfaces(): a failure to list them is logged as a probe goes. */
  _lanAddresses() {
    let list = [];
    try {
      list = this.interfaces();
    } catch (err) {
      // Logged by _broadcasts().
    }
    return (Array.isArray(list) ? list : []).map((iface) => iface && iface.address).filter((address) => net.isIPv4(address));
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

  /** A stereo's last address, as an earlier run kept it, connected to there until it announces another; and its zones, if it kept them. */
  remember(serial, ip, zones = null) {
    const stereo = this.stereo(serial);
    if (!stereo.ip && net.isIPv4(ip)) stereo.ip = ip;
    if (zones) stereo.keptZones = zones;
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

  /** Whether a stereo has been found: one heard since the network was made, or one with an address, as one remembered. */
  found() {
    return [...this._stereos.values()].some((s) => s.seenAt !== null || s.ip !== null);
  }

  /**
   * Whether no stereo has been heard for missingMs, counted from start(): by
   * an announcement, on a connection, or by a check at its address.
   */
  missing() {
    return this.clock.monoNow() - this._heardLast() >= this.timing.missingMs;
  }

  /** Monotonic ms of the latest thing heard from any stereo, or of start(). */
  _heardLast() {
    let latest = this.startedAt ?? -Infinity;
    for (const stereo of this._stereos.values()) {
      if (stereo.seenAt !== null && stereo.seenAt > latest) latest = stereo.seenAt;
    }
    return latest;
  }

  /** A stereo heard, at `now`; one that ends a time missing is back. */
  _seen(stereo, now = this.clock.monoNow()) {
    stereo.seenAt = now;
    if (this._missing) this._checkMissing(stereo);
  }

  /**
   * While discovery runs, whether missing() has changed since it was last
   * told: as it turns true, 'missing' is logged and told to the watchers,
   * with no stereo; as it turns false again, 'back', with the stereo heard.
   * Checked as missingMs pass, at each round, and as a stereo is heard
   * while missing.
   */
  _checkMissing(heard = null) {
    clearTimeout(this._missingTimer);
    this._missingTimer = null;
    if (!this._started) return;
    const missing = this.missing();
    if (missing !== this._missing) {
      this._missing = missing;
      if (missing) this._log(`no stereo heard for ${Math.round(this.timing.missingMs / 1000)} s: missing`);
      else this._log(`stereo ${heard.serial} at ${heard.ip}: heard again, no longer missing`);
      this._notify(missing ? null : heard, missing ? 'missing' : 'back', null);
    }
    if (missing) return;
    this._missingTimer = setTimeout(() => this._checkMissing(), this._heardLast() + this.timing.missingMs - this.clock.monoNow());
    if (typeof this._missingTimer.unref === 'function') this._missingTimer.unref();
  }

  /**
   * fn(stereo, kind, sourceId) after every status message and announcement,
   * as a check finds a stereo at its address ('answered') or is 'found' at
   * a new one through its UPnP player, once its 'zones' have been read, and
   * as stereos go 'missing' (with no stereo) or one is 'back' while
   * discovery runs, until the function returned is called.
   */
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
    // Named as it first announces itself, even if a check heard it before, and at each new address.
    if (stereo.announcedAt === null || stereo.ip !== found.ip) {
      const what = [found.name, found.model].filter(Boolean).join(', ');
      this._log(`stereo ${found.serial}${what ? ` (${what})` : ''} at ${found.ip}`);
    } else if (stereo._checkOnly) {
      this._log(`stereo ${found.serial} at ${found.ip} answers probes again`);
    }
    stereo._checkOnly = false;
    stereo._announced(found, this.clock.monoNow());
    this._notify(stereo, 'announcement', null);
    if (found.power === true) this._readZones(stereo);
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
