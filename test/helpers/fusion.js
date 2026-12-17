'use strict';

/*
 * Stand-ins for the Fusion alarm's tests: a Signal K app that keeps what is
 * sent to NMEA 2000, a stereo that answers those commands with status as
 * canboatjs 3 or 4 decodes it, and UPnP renderers and an SSDP responder on
 * loopback. loopbackOnly() makes any traffic beyond 127.0.0.1 throw.
 */

const { EventEmitter } = require('events');
const dgram = require('dgram');
const http = require('http');

// Orders what stereos receive and what renderers are asked, across both.
let sequence = 0;
const nextSeq = () => ++sequence;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isLoopback(host) {
  const h = String(host).replace(/^\[|\]$/g, '');
  return /^127(\.\d{1,3}){3}$/.test(h) || h === 'localhost' || h === '::1';
}

/** From now on, UDP and HTTP to anything but loopback throws. */
function loopbackOnly() {
  if (loopbackOnly.installed) return;
  loopbackOnly.installed = true;
  const refuse = (what, host) => {
    throw new Error(`test: ${what} to ${host} refused`);
  };
  const { send, connect } = dgram.Socket.prototype;
  dgram.Socket.prototype.send = function loopbackSend(...args) {
    // send(msg[, offset, length], port[, address][, callback])
    const address = typeof args[1] === 'number' && typeof args[2] === 'number' ? args[4] : args[2];
    if (typeof address === 'string' && !isLoopback(address)) refuse('UDP', address);
    return send.apply(this, args);
  };
  dgram.Socket.prototype.connect = function loopbackConnect(port, address, ...rest) {
    if (typeof address === 'string' && !isLoopback(address)) refuse('UDP', address);
    return connect.call(this, port, address, ...rest);
  };
  const request = http.request;
  http.request = function loopbackRequest(url, ...rest) {
    const host = typeof url === 'string' || url instanceof URL ? new URL(url).hostname : (url && (url.hostname || url.host)) || 'localhost';
    if (!isLoopback(host)) refuse('HTTP', host);
    return request.call(this, url, ...rest);
  };
}

/** A Signal K app: what plugins send to NMEA 2000 is kept in `sent`. */
class FusionApp extends EventEmitter {
  constructor({ sources = null } = {}) {
    super();
    this.sourcesTree = sources;
    this.sent = [];
    this.on('nmea2000JsonOut', (msg) => this.sent.push(msg));
  }

  getPath(path) {
    return path === '/sources' ? this.sourcesTree : undefined;
  }

  /** The commands sent since index `from`, as [id, fields without the Fusion header]. */
  commands(from = 0) {
    return this.sent.slice(from).map(({ id, fields }) => {
      const { manufacturerCode, industryCode, proprietaryId, ...rest } = fields;
      return [id, rest];
    });
  }
}

// canboat's id, description and message name of each status message.
const KINDS = {
  power: ['fusionPowerState', 'Fusion: Power State', 'Power'],
  mute: ['fusionMute', 'Fusion: Mute', 'Mute'],
  volumes: ['fusionVolumes', 'Fusion: Volumes', 'Volume'],
  limits: ['fusionVolumeLimits', 'Fusion: Volume Limits', 'Volume Limits'],
  source: ['fusionSource', 'Fusion: Source', 'Source'],
  title: ['fusionTrackName', 'Fusion: Track Name', 'Track Title'],
  progress: ['fusionTrackPosition', 'Fusion: Track Position', 'Track Progress'],
  media: ['fusionMedia', 'Fusion: Media', 'Track Info'],
  name: ['fusionDeviceName', 'Fusion: Device Name', 'Unit Name'],
};

/** A duration as canboatjs gives it: "HH:MM:SS.sssss" in version 3, seconds in 4. */
function duration(seconds, format) {
  if (format === 4) return seconds;
  if (seconds === 0) return '00:00:00';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}:${(seconds % 60).toFixed(5).padStart(8, '0')}`;
}

/** A Fusion status message as canboatjs parses it. */
function statusMessage(kind, fields, { src = 43 } = {}) {
  const [id, description, messageId] = KINDS[kind];
  return {
    prio: 7,
    src,
    dst: 255,
    pgn: 130820,
    fields: { manufacturerCode: 'Fusion Electronics', industryCode: 'Marine Industry', messageId, ...fields },
    description,
    id,
    timestamp: new Date().toISOString(),
    providerId: 'test',
  };
}

// The stand-in stereo's sources.
const BT = 5;
const AUX = 6;
const UPNP = 9;
const SOURCES = [
  { id: 2, type: 'AM', name: 'AM' },
  { id: 3, type: 'FM', name: 'FM' },
  { id: BT, type: 'Bluetooth', name: 'BT' },
  { id: AUX, type: 'Aux', name: 'Aux' },
  { id: UPNP, type: 18, name: 'UPnP' },
];
// Media flags while playing, as a number.
const PLAYING_FLAGS = 0x0101;

/**
 * A stereo at an NMEA 2000 address. It applies the Fusion commands sent to
 * it and reports its state; a renderer's Play makes it switch to UPnP and
 * report the track: its title (unless played untitled), then its progress,
 * one second every tickMs, until trackSeconds, when the track ends.
 * `drop(msg)` true ignores a command; `silent` lists kinds of status it
 * never sends, and `omit` fields it leaves out of its status. `onUpnp(stereo)`
 * runs when a Play switches it to UPnP from another source.
 */
class FakeStereo {
  constructor(app, {
    address = 43, format = 4, name = 'Test Stereo', power = true, mute = false,
    volumes = [6, 3, 0, 1], limits = [24, 24, 24, 24], source = BT, sources = SOURCES,
    tickMs = 40, trackSeconds = 600, replyMs = 3, switchMs = 15, unmuteOnVolume = true, announceMs = null, silent = [],
    onUpnp = null, bootMs = 0,
  } = {}) {
    Object.assign(this, { app, address, format, name, power, mute, source, tickMs, trackSeconds, replyMs, switchMs, unmuteOnVolume, onUpnp, bootMs });
    this.booting = false; // just turned on: for bootMs, it answers a status request with its power alone
    this.silent = new Set(silent);
    this.omit = new Set();
    this.drop = null;
    this.volumes = [...volumes];
    this.limits = [...limits];
    this.sources = sources;
    this.renderers = [];
    this.received = []; // { seq, id, ...fields }
    this.played = []; // { title, titled }
    this.track = { title: '', progress: 0, playing: false };
    this._timers = new Set();
    this._ticker = null;
    this._onCommand = (msg) => this._command(msg);
    app.on('nmea2000JsonOut', this._onCommand);
    // Unasked, its power state now and then.
    this._announcer = announceMs ? setInterval(() => this.report('power'), announceMs) : null;
  }

  get state() {
    return { power: this.power, mute: this.mute, source: this.source, volumes: [...this.volumes] };
  }

  _later(fn, ms = this.replyMs) {
    const timer = setTimeout(() => {
      this._timers.delete(timer);
      fn();
    }, ms);
    this._timers.add(timer);
  }

  _command(msg) {
    if (msg.pgn !== 126720 || msg.dst !== this.address) return;
    const f = msg.fields || {};
    if (f.manufacturerCode !== 419 || f.industryCode !== 4) return;
    if (this.drop && this.drop(msg)) return;
    this.received.push({ seq: nextSeq(), id: msg.id, ...f });
    this._later(() => {
      switch (f.proprietaryId) {
        case 1:
          this.dump();
          break;
        case 2:
          if (this.power) this.setSource(f.sourceId);
          break;
        case 17:
          if (this.power) {
            this.mute = f.command === 1;
            this.report('mute');
          }
          break;
        case 24:
          if (this.power) {
            this.volumes[f.zone] = Math.min(f.volume, this.limits[f.zone]);
            if (this.unmuteOnVolume && this.mute) {
              this.mute = false;
              this.report('mute');
            }
            this.report('volumes');
          }
          break;
        case 28:
          this.setPower(f.power === 1);
          break;
        default:
      }
    });
  }

  report(kind, extra = {}) {
    if (this.silent.has(kind)) return;
    for (const fields of this._fields(kind, extra)) {
      for (const field of this.omit) delete fields[field];
      this.app.emit('N2KAnalyzerOut', statusMessage(kind, fields, { src: this.address }));
    }
  }

  _fields(kind, { sourceId = UPNP } = {}) {
    const d = (s) => duration(s, this.format);
    switch (kind) {
      case 'power':
        return [{ state: this.power ? 'On' : 'Off' }];
      case 'mute':
        return [{ mute: this.mute ? 'Mute On' : 'Mute Off' }];
      case 'volumes':
        return [{ zone1: this.volumes[0], zone2: this.volumes[1], zone3: this.volumes[2], zone4: this.volumes[3] }];
      case 'limits':
        return [{ zone1VolumeLimit: this.limits[0], zone2VolumeLimit: this.limits[1], zone3VolumeLimit: this.limits[2], zone4VolumeLimit: this.limits[3] }];
      case 'name':
        return [{ name: this.name }];
      case 'source':
        return this.sources.map((s) => ({ sourceId: s.id, currentSourceId: this.source, sourceType: s.type, flags: 0, source: s.name }));
      case 'title':
        // canboatjs 4 leaves out an empty title.
        return [this.format === 4 && !this.track.title ? { sourceId, index: 0 } : { sourceId, index: 0, track: this.track.title }];
      case 'progress':
        return [{ sourceId, progress: d(this.track.progress) }];
      case 'media':
        return [{
          sourceId,
          flags: this.track.playing ? PLAYING_FLAGS : 'Paused',
          track: 0,
          trackCount: 0,
          length: d(this.track.playing ? this.trackSeconds : 0),
          positionInTrack: d(this.track.progress),
        }];
      default:
        return [];
    }
  }

  /** The answer to a status request: everything while on, the power state only in standby or while booting. */
  dump() {
    if (this.power && !this.booting) {
      for (const kind of ['name', 'source', 'mute', 'limits', 'volumes']) this.report(kind);
      if (this.source === UPNP) for (const kind of ['media', 'title', 'progress']) this.report(kind);
    }
    this.report('power');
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
          }, this.bootMs);
        }
      } else {
        this._stopTicking();
        this.track = { title: '', progress: 0, playing: false };
        for (const r of this.renderers) r.powerOff();
      }
    }
    this.report('power');
  }

  setSource(id) {
    if (id !== UPNP) this.pauseUpnp();
    this.source = id;
    this.report('source');
  }

  /** Another sender takes the stereo: a source, and maybe a zone 1 volume. */
  takeOver(sourceId, { zone1 } = {}) {
    this.setSource(sourceId);
    if (zone1 !== undefined) {
      this.volumes[0] = zone1;
      this.report('volumes');
    }
  }

  /** From a renderer's Play. */
  play(title, { titled = true, stopAfter = null } = {}) {
    this._stopTicking();
    this.played.push({ title, titled });
    this._later(() => {
      if (!this.power) return;
      const switched = this.source !== UPNP;
      this.track = { title: titled ? title : this.track.title, progress: 0, playing: true };
      this.source = UPNP;
      this.report('source');
      if (switched && this.onUpnp) this.onUpnp(this);
      if (titled) this.report('title');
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
        if (titled && ticks % 2 === 0) this.report('title');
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

  close() {
    this._stopTicking();
    clearInterval(this._announcer);
    for (const timer of this._timers) clearTimeout(timer);
    this._timers.clear();
    this.app.removeListener('nmea2000JsonOut', this._onCommand);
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
 * without a title and stops after three seconds of progress; coldMs later a
 * second port takes over, the first closing lingerMs after that.
 * `faults` lists the actions that fault, `delays` delays an action's answer,
 * and `broken` makes its description fail.
 */
class FakeRenderer {
  constructor({
    stereo = null, ssdp, udn = 'uuid:00000000-0000-4000-8000-00000000f001', name = 'Test Stereo',
    manufacturer = 'Fusion Entertainment', serial = '1234567890', model = 'Test Model',
    coldMs = 400, lingerMs = 800, on = true, delays = {},
  } = {}) {
    Object.assign(this, { stereo, udn, name, manufacturer, serial, model, coldMs, lingerMs, delays });
    this.listeners = []; // { server, port, untitled }
    this.actions = []; // { seq, action, port, title, uri, metadata }
    this.fetches = []; // { method, status, type, length }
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

  async _listen(untitled) {
    const entry = { server: null, port: null, untitled };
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
    this._listen(true).then((first) => {
      this._after(this.coldMs, () => {
        this._listen(false).then(() => this._after(this.lingerMs, () => this._close(first)));
      });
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
      this.loaded = { uri: record.uri, title: record.title, untitled: entry.untitled };
      return ok;
    }
    if (action === 'Play') {
      if (this.playing || !this.loaded) return fault(501, 'Action Failed');
      this.playing = true;
      const loaded = this.loaded;
      record.title = loaded.title;
      this._after(5, () => {
        fetch(loaded.uri, 'GET').then((got) => {
          this.fetches.push({ method: 'GET', status: got.status, type: got.headers['content-type'], length: got.body.length });
          if (this.stereo && this.playing) this.stereo.play(loaded.title, loaded.untitled ? { titled: false, stopAfter: 3 } : {});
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

/** Signal K's sources with a Fusion media player at an address, as the server lists it (serial null: none). */
function sourcesWith(...players) {
  const provider = { label: 'test', type: 'NMEA2000' };
  for (const { address = 43, serial = '1234567890', name = 'Test Stereo', deviceFunction = 130 } of players) {
    const n2k = {
      src: String(address),
      manufacturerCode: 'Fusion Electronics',
      deviceClass: 'Entertainment',
      deviceFunction,
      modelId: 'Test Model',
      installationDescription2: name,
    };
    if (serial !== null) n2k.modelSerialCode = serial;
    provider[address] = { n2k };
  }
  return { test: provider };
}

module.exports = {
  loopbackOnly, isLoopback, FusionApp, FakeStereo, FakeSsdp, FakeRenderer, statusMessage, duration, sourcesWith,
  BT, AUX, UPNP, PLAYING_FLAGS,
};
