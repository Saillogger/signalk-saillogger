'use strict';

/*
 * Stand-ins for the Fusion alarm's tests, all on loopback: stereos that
 * speak the stereo's network protocol (frames over TCP, and announcements
 * when a FakeLan is probed), and UPnP renderers and an SSDP responder.
 * loopbackOnly() makes any traffic beyond loopback throw.
 */

const dgram = require('dgram');
const http = require('http');
const net = require('net');
const { frame, Deframer, PROBE } = require('../../lib/fusion/stereo');

// Orders what stereos receive and what renderers are asked, across both.
let sequence = 0;
const nextSeq = () => ++sequence;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isLoopback(host) {
  const h = String(host).replace(/^\[|\]$/g, '');
  return /^127(\.\d{1,3}){3}$/.test(h) || h === 'localhost' || h === '::1';
}

/**
 * From now on, UDP, TCP and HTTP to anything but loopback throws, and so
 * does UDP bound to anything else. A UDP socket that sends or connects
 * unbound is bound to loopback first, where dgram would bind it to every
 * address.
 */
function loopbackOnly() {
  if (loopbackOnly.installed) return;
  loopbackOnly.installed = true;
  const refuse = (what, host) => {
    throw new Error(`test: ${what} to ${host} refused`);
  };
  const { send, connect, bind } = dgram.Socket.prototype;
  const bound = new WeakSet(); // sockets bound, or binding
  const bindToLoopback = (socket) => {
    if (!bound.has(socket)) socket.bind({ port: 0, address: socket.type === 'udp6' ? '::1' : '127.0.0.1', exclusive: true });
  };
  dgram.Socket.prototype.send = function loopbackSend(...args) {
    // send(msg[, offset, length], port[, address][, callback])
    const address = typeof args[1] === 'number' && typeof args[2] === 'number' ? args[4] : args[2];
    if (typeof address === 'string' && !isLoopback(address)) refuse('UDP', address);
    bindToLoopback(this);
    return send.apply(this, args);
  };
  dgram.Socket.prototype.connect = function loopbackConnect(port, address, ...rest) {
    if (typeof address === 'string' && !isLoopback(address)) refuse('UDP', address);
    bindToLoopback(this);
    return connect.call(this, port, address, ...rest);
  };
  dgram.Socket.prototype.bind = function loopbackBind(...args) {
    const [first, second] = args;
    const address = first && typeof first === 'object' ? first.address : second;
    if (typeof address !== 'string' || !isLoopback(address)) refuse('binding UDP', address || 'every address');
    const result = bind.apply(this, args);
    bound.add(this);
    return result;
  };
  const { connect: tcpConnect } = net.Socket.prototype;
  net.Socket.prototype.connect = function loopbackTcp(...args) {
    const options = Array.isArray(args[0]) ? args[0][0] || {} : args[0];
    const host = options && typeof options === 'object' ? options.host : typeof args[1] === 'string' ? args[1] : undefined;
    if (typeof host === 'string' && net.isIP(host) && !isLoopback(host)) refuse('TCP', host);
    return tcpConnect.apply(this, args);
  };
  const request = http.request;
  http.request = function loopbackRequest(url, ...rest) {
    const host = typeof url === 'string' || url instanceof URL ? new URL(url).hostname : (url && (url.hostname || url.host)) || 'localhost';
    if (!isLoopback(host)) refuse('HTTP', host);
    return request.call(this, url, ...rest);
  };
}

// ---- The stereo's messages ----

const u32 = (n) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
/** Text as the stereo sends it: its length, its UTF-8 bytes and a 0. */
const text = (value) => {
  const bytes = Buffer.from(String(value), 'utf8');
  return [bytes.length, ...bytes, 0];
};
const status = (id, ...args) => frame(Buffer.from([id, 0x80, ...args.flat()]));

/** Status messages, each in its frame. A zone's level null is left out (FF). */
const messages = {
  power: (on) => status(0x20, on ? 1 : 2),
  mute: (on) => status(0x17, on ? 1 : 2),
  volumes: (levels) => status(0x1d, levels.map((v) => (v === null ? 0xff : v))),
  limits: (levels) => status(0x1c, levels.map((v) => (v === null ? 0xff : v))),
  sourceCount: (count) => status(0x03, count),
  source: ({ id, type, name, flags = 0 }, current) => status(0x02, id, current, type, flags, text(name)),
  title: (sourceId, title) => status(0x05, sourceId, u32(0), text(title)),
  progress: (sourceId, ms) => status(0x09, sourceId, u32(ms)),
  media: (sourceId, state, lengthMs = 0, positionMs = 0) => status(0x04, sourceId, state & 0xff, state >> 8, u32(0), u32(0), u32(lengthMs), u32(positionMs)),
  name: (value) => status(0x21, text(value)),
  zoneName: (zone, name) => status(0x2d, zone, text(name)),
  setting: (id, value) => status(0x14, u32(id), u32(value)),
  // Its settings, { id: value }: how many, then each one's id and value.
  settings: (values) => status(0x15, u32(Object.keys(values).length), Object.entries(values).flatMap(([id, value]) => [...u32(Number(id)), ...u32(value)])),
  // A track's picture, as frames: in pieces of 1 KB at most, each numbered at [10..11] (big-endian), the
  // first one's data starting with 9 bytes that give the picture's size at [5..8]. None: the source, then two zero bytes.
  picture: (sourceId, image = null) => {
    if (!image) return [status(0x08, sourceId, 0, 0)];
    const pieces = [];
    for (let n = 0; n * 1024 < image.length; n++) {
      const size = n === 0 ? [0, 0, 0, 0, 0, ...u32(image.length).reverse()] : [];
      pieces.push(status(0x08, sourceId, new Array(9).fill(0), n >> 8, n & 0xff, size, [...image.subarray(n * 1024, (n + 1) * 1024)]));
    }
    return pieces;
  },
};
// The picture of the tracks the stand-in stereo plays: a JPEG's first bytes, in two pieces.
const PICTURE = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1500, 0x5a)]);

/** The commands the plugin sends, by message id, as a stand-in stereo reads them. */
function readCommand(id, args) {
  switch (id) {
    case 0x01: return { name: 'requestStatus' };
    case 0x02: return { name: 'setSource', source: args[0] };
    case 0x11: return { name: 'setMute', on: args[0] === 1 };
    case 0x18: return { name: 'setZoneVolume', zone: args[0], volume: args[1] };
    case 0x1c: return { name: 'setPower', on: args[0] === 1 };
    default: return { name: 'unknown', id };
  }
}

// The stand-in stereo's sources, with the stereo's type numbers.
const AM = 2;
const FM = 3;
const BT = 5;
const AUX = 6;
const UPNP = 9;
const SOURCES = [
  { id: AM, type: 0, name: 'AM' },
  { id: FM, type: 1, name: 'FM' },
  { id: BT, type: 10, name: 'BT' },
  { id: AUX, type: 2, name: 'Aux' },
  { id: UPNP, type: 18, name: 'UPnP' },
];
// A track's play state: its low byte 1 playing, 2 paused; its high byte flags.
const PLAYING_STATE = 0x0101;
const PAUSED_STATE = 0x0002;

/**
 * The network around the stand-in stereos: one UDP socket on loopback that
 * answers each probe with the announcement of every stereo registered, as
 * each stereo would, to where the probe came from (a stereo broadcasts it
 * to the port the plugin listens on). `lose(n)` true drops the nth probe.
 * announce() sends a stereo's announcement unasked, to every socket that
 * probed.
 */
class FakeLan {
  constructor() {
    this.stereos = [];
    this.probes = []; // { address, port }, each probe
    this.lose = null;
    this._probers = new Map(); // 'address port' -> { address, port }
  }

  async start() {
    this.socket = dgram.createSocket('udp4');
    this.socket.on('message', (data, rinfo) => this._message(data, rinfo));
    this.socket.on('error', () => {});
    await new Promise((resolve) => this.socket.bind(0, '127.0.0.1', resolve));
    this.port = this.socket.address().port;
    return this;
  }

  /**
   * What the alarm's FusionNetwork is given, so that it listens and probes
   * here only, with no interface's broadcast address; a stereo it has not
   * heard is looked for on port 9, where nothing answers.
   */
  get networkOptions() {
    return {
      bind: { address: '127.0.0.1', port: 0 },
      target: { address: '127.0.0.1', port: this.port },
      interfaces: () => [],
      controlPort: 9,
      timing: { connectMs: 1000, reconnectMs: 40, zonesMs: 1000 },
    };
  }

  _message(data, rinfo) {
    if (!data.equals(PROBE)) return;
    const to = { address: rinfo.address, port: rinfo.port };
    this.probes.push(to);
    this._probers.set(`${to.address} ${to.port}`, to);
    if (this.lose && this.lose(this.probes.length)) return;
    for (const stereo of this.stereos) {
      if (!stereo.hidden) this.send(stereo.announcement(), to);
    }
  }

  /** A stereo's announcement, unasked, to every socket that probed. */
  announce(stereo) {
    for (const to of this._probers.values()) this.send(stereo.announcement(), to);
  }

  /** A datagram from loopback, to one socket that probed, or to every one. */
  send(data, to = null) {
    if (this.socket === null) return;
    for (const target of to ? [to] : [...this._probers.values()]) {
      this.socket.send(Buffer.from(data), target.port, target.address, () => {});
    }
  }

  close() {
    const socket = this.socket;
    this.socket = null;
    return new Promise((resolve) => socket.close(resolve));
  }
}

/**
 * A stereo on loopback that speaks the stereo's protocol: it announces
 * itself on its FakeLan, takes connections on a TCP port of its own,
 * applies the commands sent to it, and sends its status to every client,
 * and its power every heartbeatMs. A status request gets everything while
 * on, the track's picture too, its power alone in standby or for bootMs
 * after it turns on, when it sends everything unasked; with
 * dropsWhileBooting, the settings sent to it before that are lost too. A
 * renderer's Play makes it switch to UPnP and report the
 * track: its title and its picture (unless played untitled; none without
 * `pictures`, or played without), then its progress, one second every
 * tickMs, until trackSeconds, when the track ends; with titleOnSet, the title is
 * reported as the renderer's SetAVTransportURI sets the track, and not as
 * it plays. Every command is kept in
 * `received`; `drop(command)` true ignores one. `silent` lists kinds of
 * status it never sends, and `omit` the zones (0 to 3) it leaves out of
 * its volumes. Of its settings, by id, 2 links zone 2 to zone 1, which then
 * have one volume, and 3 to 5 enable zones 2 to 4. `hidden` answers no probe;
 * `stalled` sends nothing, its connections left open. `onUpnp(stereo)`
 * runs when a Play switches it to UPnP from another source.
 */
class FakeStereo {
  constructor({
    lan = null, serial = '1234567890', name = 'Test Stereo', model = 'Test Model', ip = '127.0.0.1', power = true, mute = false,
    volumes = [6, 3, 0, 1], limits = [24, 24, 24, 24], zoneNames = ['Saloon', 'Cockpit', 'Lounge', 'Bow'], settings = {}, source = BT, sources = SOURCES,
    tickMs = 40, trackSeconds = 600, replyMs = 3, switchMs = 15, unmuteOnVolume = true, announceMs = null, heartbeatMs = 1000, silent = [],
    onUpnp = null, bootMs = 0, dropsWhileBooting = false, hidden = false, titleOnSet = false, pictures = true,
  } = {}) {
    Object.assign(this, {
      lan, serial, name, model, ip, power, mute, source, tickMs, trackSeconds, replyMs, switchMs, unmuteOnVolume, onUpnp, bootMs, dropsWhileBooting,
      hidden, titleOnSet, pictures,
    });
    this.booting = false; // just turned on: for bootMs, it answers a status request with its power alone
    this.closed = false;
    this.stalled = false;
    this.silent = new Set(silent);
    this.omit = new Set();
    this.drop = null;
    this.volumes = [...volumes];
    this.limits = [...limits];
    this.zoneNames = [...zoneNames];
    this.settings = { 2: 0, 3: 1, 4: 1, 5: 1, ...settings };
    this.sources = sources;
    this.renderers = [];
    this.received = []; // { seq, name, ...fields }
    this.frames = []; // every payload received, as hex
    this.bad = 0; // bytes or frames it could not read
    this.connections = 0; // ever accepted
    this.clients = new Set();
    this.played = []; // { title, titled, picture }
    this.track = { title: '', progress: 0, playing: false };
    this._timers = new Set();
    this._ticker = null;
    this._heartbeatMs = heartbeatMs;
    this._announceMs = announceMs;
  }

  async start() {
    this.server = net.createServer((socket) => this._accept(socket));
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    if (this.lan) this.lan.stereos.push(this);
    this._heartbeat = this._heartbeatMs ? setInterval(() => this.report('power'), this._heartbeatMs) : null;
    // Unasked, its announcement now and then.
    this._announcer = this._announceMs ? setInterval(() => this.announce(), this._announceMs) : null;
    return this;
  }

  get state() {
    return { power: this.power, mute: this.mute, source: this.source, volumes: [...this.volumes] };
  }

  /** The commands received since index `from`, as [name, fields]. */
  commands(from = 0) {
    return this.received.slice(from).map(({ seq, name, ...fields }) => [name, fields]);
  }

  /** Its announcement, as it answers a probe; `power` as an older one has it. */
  announcement({ ip = this.ip, port = this.port, power = this.power } = {}) {
    return '<?xml version="1.0" encoding="utf-8"?>\n<server\n' +
      `\tname="${xml(this.name)}"\n\tesn="${xml(this.serial)}"\n\tmodel="${xml(this.model)}"\n\tservice_count="1"\n` +
      `\tpower_state="${power ? 'on' : 'off'}"\n\tnetwork="Wi-Fi"\n\tsw_ver="1.0.0"\n>\n` +
      `\t<service name="fusion.audio.server" ip_address="${ip}" port="${port}" version="1.0" />\n</server>\n`;
  }

  announce() {
    if (this.lan && !this.hidden) this.lan.announce(this);
  }

  _accept(socket) {
    this.connections += 1;
    this.clients.add(socket);
    const deframer = new Deframer();
    socket.on('data', (bytes) => {
      const before = deframer.bad;
      for (const { id, kind, body } of deframer.push(bytes)) {
        this.frames.push(Buffer.from([id, kind, ...body]).toString('hex'));
        if (kind === 0x00) this._command(readCommand(id, body), socket);
      }
      this.bad += deframer.bad - before;
    });
    socket.on('error', () => {});
    socket.on('close', () => this.clients.delete(socket));
  }

  _later(fn, ms = this.replyMs) {
    const timer = setTimeout(() => {
      this._timers.delete(timer);
      fn();
    }, ms);
    this._timers.add(timer);
  }

  _command(command, client) {
    this.received.push({ seq: nextSeq(), ...command });
    if (this.drop && this.drop(command)) return;
    this._later(() => {
      const takes = this.power && !(this.booting && this.dropsWhileBooting); // its settings
      switch (command.name) {
        case 'requestStatus':
          this.dump(client);
          break;
        case 'setSource':
          if (takes) this.setSource(command.source);
          break;
        case 'setMute':
          if (takes) {
            this.mute = command.on;
            this.report('mute');
          }
          break;
        case 'setZoneVolume':
          if (takes) {
            const linked = this.settings[2] === 1 && command.zone < 2;
            for (const zone of linked ? [0, 1] : [command.zone]) this.volumes[zone] = Math.min(command.volume, this.limits[zone]);
            if (this.unmuteOnVolume && this.mute) {
              this.mute = false;
              this.report('mute');
            }
            this.report('volumes');
          }
          break;
        case 'setPower':
          this.setPower(command.on);
          break;
        default:
      }
    });
  }

  /** Its status of a kind, as frames. */
  _frames(kind) {
    switch (kind) {
      case 'power':
        return [messages.power(this.power)];
      case 'mute':
        return [messages.mute(this.mute)];
      case 'volumes':
        return [messages.volumes(this.volumes.map((v, z) => (this.omit.has(z) ? null : v)))];
      case 'limits':
        return [messages.limits(this.limits)];
      case 'name':
        return [messages.name(this.name)];
      case 'zoneNames':
        return this.zoneNames.map((name, zone) => messages.zoneName(zone, name));
      case 'settings':
        // In several messages, as it has many more: Telemute, the ones above, then its language.
        return [messages.settings({ 6: 0, ...this.settings }), messages.settings({ 66: 3 })];
      case 'source':
        return [messages.sourceCount(this.sources.length), ...this.sources.map((s) => messages.source(s, this.source))];
      case 'title':
        return [messages.title(UPNP, this.track.title)];
      case 'picture':
        return messages.picture(UPNP, this.track.picture ? PICTURE : null);
      case 'progress':
        return [messages.progress(UPNP, Math.round(this.track.progress * 1000))];
      case 'media':
        return [messages.media(UPNP, this.track.playing ? PLAYING_STATE : PAUSED_STATE, this.track.playing ? this.trackSeconds * 1000 : 0,
          Math.round(this.track.progress * 1000))];
      default:
        return [];
    }
  }

  /** Sends its status of a kind, to one client or to all. */
  report(kind, to = null) {
    if (this.silent.has(kind) || this.stalled) return;
    for (const bytes of this._frames(kind)) {
      for (const client of to ? [to] : this.clients) {
        if (!client.destroyed) client.write(bytes);
      }
    }
  }

  /** Sends raw bytes to every client, as they are. */
  write(bytes) {
    for (const client of this.clients) client.write(Buffer.from(bytes));
  }

  /** The answer to a status request: everything while on, the power alone in standby or while booting. */
  dump(client) {
    if (this.power && !this.booting) {
      for (const kind of ['name', 'mute', 'settings', 'limits', 'volumes', 'zoneNames']) this.report(kind, client);
      if (this.source === UPNP) for (const kind of ['media', 'title', 'picture', 'progress']) this.report(kind, client);
      this.report('source', client);
    }
    this.report('power', client);
  }

  setPower(on) {
    if (on !== this.power) {
      this.power = on;
      if (on) {
        for (const r of this.renderers) r.powerOn();
        if (this.bootMs > 0) {
          this.booting = true;
          this._later(() => {
            this.booting = false;
            for (const client of this.clients) this.dump(client);
          }, this.bootMs);
        }
      } else {
        this._stopTicking();
        this.track = { title: '', progress: 0, playing: false };
        for (const r of this.renderers) r.powerOff();
      }
      this.announce();
    }
    this.report('power');
  }

  setSource(id) {
    if (id !== UPNP) this.pauseUpnp();
    this.source = id;
    this.report('source');
  }

  /** Another client takes the stereo: a source, and maybe a zone 1 volume. */
  takeOver(sourceId, { zone1 } = {}) {
    this.setSource(sourceId);
    if (zone1 !== undefined) {
      this.volumes[0] = zone1;
      this.report('volumes');
    }
  }

  /** From a renderer's SetAVTransportURI, for a track with its title: with titleOnSet, the title reported at once. Whether it was. */
  trackSet(title) {
    if (!this.titleOnSet || !this.power) return false;
    this.track.title = title;
    this.report('title');
    return true;
  }

  /** From a renderer's Play. */
  play(title, { titled = true, stopAfter = null, picture = this.pictures } = {}) {
    this._stopTicking();
    this.played.push({ title, titled, picture: titled && picture });
    this._later(() => {
      if (!this.power) return;
      const switched = this.source !== UPNP;
      this.track = { title: titled ? title : this.track.title, progress: 0, playing: true, picture: titled && picture };
      this.source = UPNP;
      this.report('source');
      if (switched && this.onUpnp) this.onUpnp(this);
      if (titled && !this.titleOnSet) this.report('title');
      if (titled) this.report('picture');
      this.report('media');
      this.report('progress');
      let ticks = 0;
      this._ticker = setInterval(() => {
        ticks += 1;
        this.track.progress += 1;
        if (this.track.progress >= this.trackSeconds || (stopAfter !== null && ticks >= stopAfter)) {
          this.endTrack();
          return;
        }
        this.report('progress');
        if (titled && !this.titleOnSet && ticks % 2 === 0) this.report('title');
      }, this.tickMs);
    }, this.switchMs);
  }

  /** The track goes on being reported, its progress no longer advancing. */
  freeze() {
    this._stopTicking();
  }

  /** From a renderer's Stop, or another source taking over. */
  pauseUpnp() {
    this._stopTicking();
    this.track.playing = false;
  }

  endTrack() {
    this._stopTicking();
    this.track = { title: '', progress: 0, playing: false };
    for (const r of this.renderers) r.ended();
    this.report('progress');
    this.report('media');
    this.report('title');
  }

  _stopTicking() {
    clearInterval(this._ticker);
    this._ticker = null;
  }

  /**
   * Listens on a new port, its connections dropped, as a stereo given a new
   * address would; and announces it there, unless `announce` is false.
   */
  async move({ announce = true } = {}) {
    const old = this.server;
    this.disconnectAll();
    await new Promise((resolve) => old.close(() => resolve()));
    this.server = net.createServer((socket) => this._accept(socket));
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    if (announce) this.announce();
  }

  /** Drops every connection, as a network that fails would. */
  disconnectAll() {
    for (const client of this.clients) client.destroy();
    this.clients.clear();
  }

  async close() {
    this.closed = true;
    this._stopTicking();
    clearInterval(this._heartbeat);
    clearInterval(this._announcer);
    for (const timer of this._timers) clearTimeout(timer);
    this._timers.clear();
    if (this.lan) this.lan.stereos = this.lan.stereos.filter((s) => s !== this);
    this.disconnectAll();
    if (this.server) await new Promise((resolve) => this.server.close(() => resolve()));
  }
}

/** Answers M-SEARCHes on loopback for every renderer registered, once per location. */
class FakeSsdp {
  constructor() {
    this.renderers = [];
    this.searches = [];
  }

  async start() {
    this.socket = dgram.createSocket('udp4');
    this.socket.on('message', (buf, rinfo) => this._search(buf.toString('utf8'), rinfo));
    await new Promise((resolve) => this.socket.bind(0, '127.0.0.1', resolve));
    this.port = this.socket.address().port;
    return this;
  }

  /** What the alarm's Upnp is given, so that it searches here only. */
  get upnpOptions() {
    return { addresses: () => ['127.0.0.1'], target: { address: '127.0.0.1', port: this.port }, searchMs: 120, resendMs: 40, describeMs: 1000, soapMs: 2000 };
  }

  _search(text, rinfo) {
    if (!/^M-SEARCH \* HTTP\/1\.1\r\n/.test(text)) return;
    const st = ((/^ST:(.*)$/im.exec(text) || [])[1] || '').trim();
    this.searches.push(st);
    if (!['ssdp:all', 'upnp:rootdevice', 'urn:schemas-upnp-org:device:MediaRenderer:1'].includes(st)) return;
    for (const renderer of this.renderers) {
      for (const location of renderer.locations) {
        const answer = [
          'HTTP/1.1 200 OK',
          `Location: ${location}`,
          'Ext:',
          `USN: ${renderer.udn}::${st}`,
          'Server: Test/1.0 UPnP/1.0 Test/1.0',
          'Cache-Control: max-age=1800',
          `ST: ${st}`,
          'Content-Length: 0',
          '', '',
        ].join('\r\n');
        this.socket.send(Buffer.from(answer), rinfo.port, rinfo.address);
      }
    }
  }

  close() {
    return new Promise((resolve) => this.socket.close(resolve));
  }
}

const TYPES = { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/mp4' };

function xml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}

function unxml(value) {
  return String(value).replace(/&(lt|gt|quot|apos|amp);/g, (all, e) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[e]));
}

function fetch(url, method) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * A media renderer on loopback for these tests: a description and an
 * AVTransport. SetAVTransportURI fetches the URL with HEAD and faults unless
 * its Content-Type is the one for the URL's extension; Play fetches it with
 * GET, then has its stereo, if any, play it. Each start, restart or power-on
 * listens on a new port. In the power-on scenario, the first port plays
 * without a title and stops after three seconds of progress, or with
 * coldTitled, plays with its title and stops after a moment; coldMs later a
 * second port takes over, the first closing lingerMs after that. With
 * lateMs, a power-on listens only that long after, on one port that plays
 * with its title: a player slow to answer. With noPictureAfterWake, the
 * first track played after a power-on has no picture. With resumes, as a
 * power-on listens, it fetches its last track again, and plays it if that
 * is served, as a stereo's player resumes what it played.
 * `faults` lists the actions that fault, `delays` delays an action's answer,
 * and `broken` makes its description fail.
 */
class FakeRenderer {
  constructor({
    stereo = null, ssdp, udn = 'uuid:00000000-0000-4000-8000-00000000f001', name = 'Test Stereo',
    manufacturer = 'Fusion Entertainment', serial = '1234567890', model = 'Test Model',
    coldMs = 400, lingerMs = 800, lateMs = 0, on = true, delays = {}, coldTitled = false, noPictureAfterWake = false, resumes = false,
  } = {}) {
    Object.assign(this, { stereo, udn, name, manufacturer, serial, model, coldMs, lingerMs, lateMs, delays, coldTitled, noPictureAfterWake, resumes });
    this.listeners = []; // { server, port, cold }
    this._unpictured = false; // the next track played has no picture
    this.actions = []; // { seq, action, port, title, uri, metadata }
    this.fetches = []; // { method, status, type, length }
    this.resumed = []; // with resumes: { title, status }, the status null until fetched, and 0 if it could not be
    this.faults = new Set();
    this.broken = false;
    this.playing = false;
    this._on = on;
    this._timers = new Set();
    ssdp.renderers.push(this);
    if (stereo) stereo.renderers.push(this);
  }

  get locations() {
    return this.listeners.map((l) => `http://127.0.0.1:${l.port}/description.xml`);
  }

  get location() {
    const latest = this.listeners[this.listeners.length - 1];
    return latest ? `http://127.0.0.1:${latest.port}/description.xml` : null;
  }

  async start() {
    if (this._on) await this._listen(false);
    return this;
  }

  async _listen(cold) {
    const entry = { server: null, port: null, cold };
    entry.server = http.createServer((req, res) => this._handle(req, res, entry));
    await new Promise((resolve) => entry.server.listen(0, '127.0.0.1', resolve));
    entry.port = entry.server.address().port;
    this.listeners.push(entry);
    if (this._closed) await this._close(entry);
    return entry;
  }

  _close(entry) {
    this.listeners = this.listeners.filter((l) => l !== entry);
    entry.server.closeAllConnections?.();
    return new Promise((resolve) => entry.server.close(() => resolve()));
  }

  _after(ms, fn) {
    if (this._closed) return;
    const timer = setTimeout(() => {
      this._timers.delete(timer);
      fn();
    }, ms);
    this._timers.add(timer);
  }

  /** Listens on a new port, the old one answering `lingerMs` more. */
  async restart({ lingerMs = 0 } = {}) {
    const old = this.listeners.slice();
    await this._listen(false);
    for (const entry of old) {
      if (lingerMs) this._after(lingerMs, () => this._close(entry));
      else await this._close(entry);
    }
  }

  powerOn() {
    this._unpictured = this.noPictureAfterWake;
    if (this.lateMs) {
      this._after(this.lateMs, () => this._listen(false).then(() => this._resume()));
      return;
    }
    this._listen(true).then((first) => {
      this._resume();
      this._after(this.coldMs, () => {
        this._listen(false).then(() => this._after(this.lingerMs, () => this._close(first)));
      });
    });
  }

  /** With resumes: its last track fetched again, and played if that is served. */
  _resume() {
    const loaded = this.loaded;
    if (!this.resumes || !loaded || this._closed) return;
    const resumed = { title: loaded.title, status: null };
    this.resumed.push(resumed);
    // Nothing more once it or its stereo is closed, or another track is set: a ticker started then would outlive the test.
    const done = () => this._closed || this.loaded !== loaded || (this.stereo !== null && this.stereo.closed);
    fetch(loaded.uri, 'GET').then((got) => {
      if (done()) return;
      resumed.status = got.status;
      if (got.status !== 200 || !this.stereo || !this.stereo.power) return;
      this.playing = true;
      this.stereo.play(loaded.title);
    }, () => {
      if (!done()) resumed.status = 0;
    });
  }

  powerOff() {
    this.playing = false;
    for (const entry of this.listeners.slice()) this._close(entry);
  }

  ended() {
    this.playing = false;
  }

  description() {
    return '<?xml version="1.0" encoding="UTF-8"?>' +
      '<root xmlns="urn:schemas-upnp-org:device-1-0"><specVersion><major>1</major><minor>0</minor></specVersion><device>' +
      '<deviceType>urn:schemas-upnp-org:device:MediaRenderer:2</deviceType>' +
      `<friendlyName>${xml(this.name)}</friendlyName><manufacturer>${xml(this.manufacturer)}</manufacturer>` +
      `<modelName>${xml(this.model)}</modelName><modelNumber/><serialNumber>${xml(this.serial)}</serialNumber><UDN>${this.udn}</UDN>` +
      '<serviceList>' +
      '<service><serviceType>urn:schemas-upnp-org:service:RenderingControl:2</serviceType><serviceId>urn:upnp-org:serviceId:RenderingControl</serviceId>' +
      '<SCPDURL>/rc.xml</SCPDURL><controlURL>/control/rendering</controlURL><eventSubURL>/event/rendering</eventSubURL></service>' +
      '<service><serviceType>urn:schemas-upnp-org:service:AVTransport:2</serviceType><serviceId>urn:upnp-org:serviceId:AVTransport</serviceId>' +
      '<SCPDURL>/avt.xml</SCPDURL><controlURL>/control/transport</controlURL><eventSubURL>/event/transport</eventSubURL></service>' +
      '</serviceList></device></root>';
  }

  _handle(req, res, entry) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/description.xml') {
        if (this.broken) {
          res.writeHead(500);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
        res.end(this.description());
        return;
      }
      if (req.method === 'POST' && req.url === '/control/transport') {
        this._soap(req, Buffer.concat(chunks).toString('utf8'), entry)
          .then(([status, body]) => {
            res.writeHead(status, { 'Content-Type': 'text/xml; charset="utf-8"' });
            res.end(body);
          });
        return;
      }
      res.writeHead(404);
      res.end();
    });
  }

  async _soap(req, body, entry) {
    const action = ((/#(\w+)"?$/.exec(req.headers.soapaction || '')) || [])[1];
    const arg = (name) => unxml(((new RegExp(`<${name}>([\\s\\S]*?)</${name}>`)).exec(body) || [])[1] || '');
    const ok = [200, '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' +
      `<u:${action}Response xmlns:u="urn:schemas-upnp-org:service:AVTransport:2"/></s:Body></s:Envelope>`];
    const fault = (code, description) => [500, '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' +
      '<s:Fault><faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring><detail>' +
      `<UPnPError xmlns="urn:schemas-upnp-org:control-1-0"><errorCode>${code}</errorCode><errorDescription>${description}</errorDescription></UPnPError>` +
      '</detail></s:Fault></s:Body></s:Envelope>'];
    const record = { seq: nextSeq(), action, port: entry.port };
    this.actions.push(record);
    if (this.delays[action]) await sleep(this.delays[action]);
    if (this.faults.has(action)) return fault(501, 'Action Failed');
    if (action === 'Stop') {
      this.playing = false;
      if (this.stereo) this.stereo.pauseUpnp();
      return ok;
    }
    if (action === 'SetAVTransportURI') {
      record.uri = arg('CurrentURI');
      record.metadata = arg('CurrentURIMetaData');
      record.title = unxml(((/<dc:title>([\s\S]*?)<\/dc:title>/.exec(record.metadata)) || [])[1] || '');
      const head = await fetch(record.uri, 'HEAD').catch(() => null);
      const type = head && head.headers['content-type'];
      this.fetches.push({ method: 'HEAD', status: head ? head.status : 0, type, length: head ? Number(head.headers['content-length']) : null });
      if (!head || head.status !== 200 || type !== TYPES[record.uri.split('.').pop()]) return fault(402, 'Invalid Args');
      this.loaded = { uri: record.uri, title: record.title, cold: entry.cold };
      const titled = !entry.cold || this.coldTitled;
      if (this.stereo && titled && this.stereo.trackSet(record.title)) await sleep(20); // answered once the title is reported
      return ok;
    }
    if (action === 'Play') {
      if (this.playing || !this.loaded) return fault(501, 'Action Failed');
      this.playing = true;
      const loaded = this.loaded;
      record.title = loaded.title;
      const options = !loaded.cold ? {} : this.coldTitled ? { stopAfter: 1 } : { titled: false, stopAfter: 3 };
      if (this._unpictured) options.picture = false;
      this._unpictured = false;
      this._after(5, () => {
        fetch(loaded.uri, 'GET').then((got) => {
          this.fetches.push({ method: 'GET', status: got.status, type: got.headers['content-type'], length: got.body.length });
          if (this.stereo && this.playing) this.stereo.play(loaded.title, options);
        }).catch(() => {});
      });
      return ok;
    }
    return fault(401, 'Invalid Action');
  }

  plays() {
    return this.actions.filter((a) => a.action === 'Play');
  }

  async close() {
    this._closed = true;
    for (const timer of this._timers) clearTimeout(timer);
    this._timers.clear();
    await Promise.all(this.listeners.slice().map((entry) => this._close(entry)));
  }
}

module.exports = {
  loopbackOnly, isLoopback, FakeLan, FakeStereo, FakeSsdp, FakeRenderer, messages, BT, AUX, UPNP, PLAYING_STATE, PAUSED_STATE,
};
