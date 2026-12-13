/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * Fusion stereos on NMEA 2000, through Signal K: their state, from the
 * PGN 130820 status they send as canboatjs decodes it, and the PGN 126720
 * commands that change it. Nothing listens until attach().
 */

'use strict';

const FUSION = 419;
const STATUS_PGN = 130820;
const COMMAND_PGN = 126720;
const ZONES = 4;
const MAX_VOLUME = 24;
// The source type of a stereo's UPnP renderer.
const UPNP_SOURCE_TYPE = 18;

// The status messages read, by canboatjs id or, without one, by description.
const KINDS = new Map([
  ['fusionPowerState', 'power'], ['Fusion: Power State', 'power'],
  ['fusionMute', 'mute'], ['Fusion: Mute', 'mute'],
  ['fusionVolumes', 'volumes'], ['Fusion: Volumes', 'volumes'],
  ['fusionVolumeLimits', 'limits'], ['Fusion: Volume Limits', 'limits'],
  ['fusionSource', 'source'], ['Fusion: Source', 'source'],
  ['fusionTrackName', 'title'], ['Fusion: Track Name', 'title'],
  ['fusionTrackPosition', 'progress'], ['Fusion: Track Position', 'progress'],
  ['fusionMedia', 'media'], ['Fusion: Media', 'media'],
  ['fusionDeviceName', 'name'], ['Fusion: Device Name', 'name'],
]);

const PLAY_STATES = ['invalid', 'playing', 'paused', 'stopped'];

// Each app's listener, added once and never removed, hands the messages to
// the bus attached last, and drops them while none is.
const hubs = new WeakMap(); // app -> { receiver }

function hubFor(app) {
  let hub = hubs.get(app);
  if (!hub) {
    hub = { receiver: null };
    app.on('N2KAnalyzerOut', (msg) => hub.receiver && hub.receiver._onPgn(msg));
    hubs.set(app, hub);
  }
  return hub;
}

// canboatjs keys the fields in camelCase or in canboat's own words,
// depending on its version and options: both read the same.
function canonicalFields(fields) {
  const map = {};
  if (!fields || typeof fields !== 'object') return map;
  for (const key of Object.keys(fields)) {
    const canon = key.replace(/[^A-Za-z0-9]+/g, '').toLowerCase();
    if (!(canon in map)) map[canon] = fields[key];
  }
  return map;
}

function isFusion(code) {
  return code === undefined || code === FUSION || String(code).trim() === String(FUSION) || /fusion/i.test(String(code));
}

function int(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return Number.isInteger(n) ? n : null;
}

/** A duration in seconds: canboatjs 3 gives "HH:MM:SS.sssss", canboatjs 4 seconds. */
function seconds(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const m = /^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d*)?)$/.exec(value.trim());
  if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  const n = value.trim() === '' ? NaN : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 'On' and 'Off', 'Mute On' and 'Mute Off', or their codes: 1 on, 2 off. */
function onOff(value) {
  const n = int(value);
  if (n === 1) return true;
  if (n === 2) return false;
  if (typeof value !== 'string') return null;
  if (/\bon$/i.test(value.trim())) return true;
  if (/\boff$/i.test(value.trim())) return false;
  return null;
}

// A lookup name, or the number canboatjs gives when it has none.
function sourceType(value) {
  return int(value) ?? (typeof value === 'string' ? value.trim() : null);
}

function playState(flags) {
  if (typeof flags === 'string') return flags.trim().toLowerCase();
  const n = int(flags);
  return n === null ? null : PLAY_STATES[n & 0xff] || 'unknown';
}

/** A PGN 130820 the alarm reads, as canboatjs parses it: { kind, src, fields }, or null. */
function parseStatus(msg) {
  if (!msg || typeof msg !== 'object' || Number(msg.pgn) !== STATUS_PGN) return null;
  const kind = KINDS.get(msg.id) || KINDS.get(msg.description);
  if (!kind) return null;
  const fields = canonicalFields(msg.fields);
  if (!isFusion(fields.manufacturercode)) return null;
  const src = int(msg.src);
  if (src === null || src < 0 || src > 253) return null;
  return { kind, src, fields };
}

/** One stereo, by its NMEA 2000 address. null is unknown throughout. */
class Stereo {
  constructor(bus, address) {
    this._bus = bus;
    this.address = address;
    this.providerId = null;
    this.power = null; // true on, false off
    this.mute = null; // true muted
    this.volumes = new Array(ZONES).fill(null);
    this.limits = new Array(ZONES).fill(null);
    this.source = null; // the current source's id
    this.sources = new Map(); // id -> { type, name }
    this.name = null; // the unit's name
    this.tracks = new Map(); // source id -> { title, progress, state }
    this.seenAt = null; // monotonic ms of its latest status
    this.reportedAt = new Map(); // what it reported (see reportedSince()) -> monotonic ms of the latest report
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
    let byTypeName = null;
    let byName = null;
    for (const [id, s] of this.sources) {
      if (s.type === UPNP_SOURCE_TYPE) return id;
      if (byTypeName === null && typeof s.type === 'string' && /^upnp$/i.test(s.type)) byTypeName = id;
      if (byName === null && typeof s.name === 'string' && /upnp/i.test(s.name)) byName = id;
    }
    return byTypeName ?? byName;
  }

  track(sourceId) {
    let track = this.tracks.get(sourceId);
    if (!track) {
      track = { title: null, progress: null, state: null };
      this.tracks.set(sourceId, track);
    }
    return track;
  }

  requestStatus() {
    this._command('fusionRequestStatus', 1);
  }

  setSource(sourceId) {
    this._command('fusionSetSource', 2, { sourceId });
  }

  setMute(on) {
    this._command('fusionSetMute', 17, { command: on ? 1 : 2 });
  }

  /** zone 0 to 3, volume 0 to 24. */
  setZoneVolume(zone, volume) {
    this._command('fusionSetZoneVolume', 24, { zone, volume });
  }

  setPower(on) {
    this._command('fusionSetPower', 28, { power: on ? 1 : 2 });
  }

  _command(id, proprietaryId, fields = {}) {
    this._bus.app.emit('nmea2000JsonOut', {
      pgn: COMMAND_PGN,
      id,
      dst: this.address,
      prio: 3,
      fields: { manufacturerCode: FUSION, industryCode: 4, proprietaryId, ...fields },
    });
  }

  /** Applies a status message; the source id it concerns, if any. */
  _apply(kind, f) {
    switch (kind) {
      case 'power':
      case 'mute': {
        const on = onOff(kind === 'power' ? f.state : f.mute);
        if (on === null) return null;
        this[kind] = on;
        this.reportedAt.set(kind, this.seenAt);
        return null;
      }
      case 'volumes':
      case 'limits':
        this.reportedAt.set(kind, this.seenAt);
        for (let z = 0; z < ZONES; z++) {
          const v = int(kind === 'volumes' ? f[`zone${z + 1}`] : f[`zone${z + 1}volumelimit`]);
          if (v === null) continue;
          (kind === 'volumes' ? this.volumes : this.limits)[z] = v;
          this.reportedAt.set(`${kind}${z}`, this.seenAt);
        }
        return null;
      case 'source': {
        const id = int(f.sourceid);
        if (id !== null) this.sources.set(id, { type: sourceType(f.sourcetype), name: typeof f.source === 'string' ? f.source : null });
        const current = int(f.currentsourceid);
        if (current !== null) {
          this.source = current;
          this.reportedAt.set('source', this.seenAt);
        }
        return id;
      }
      case 'title': {
        const id = int(f.sourceid);
        // canboatjs 4 leaves out an empty title.
        if (id !== null) this.track(id).title = typeof f.track === 'string' ? f.track : '';
        return id;
      }
      case 'progress': {
        // Only a message with a progress concerns its source.
        const id = int(f.sourceid);
        const t = seconds(f.progress);
        if (id === null || t === null) return null;
        this.track(id).progress = t;
        return id;
      }
      case 'media': {
        const id = int(f.sourceid);
        if (id !== null) this.track(id).state = playState(f.flags);
        return id;
      }
      case 'name':
        if (typeof f.name === 'string' && f.name.trim()) this.name = f.name.trim();
        return null;
      default:
        return null;
    }
  }
}

/** Every Fusion stereo on the bus, from the status they send. */
class FusionBus {
  constructor({ app, clock, log = () => {} }) {
    this.app = app;
    this.clock = clock;
    this.log = log;
    this._stereos = new Map(); // address -> Stereo
    this._watchers = new Set();
    // A listener must not throw.
    this._onPgn = (msg) => {
      try {
        this.handle(msg);
      } catch (err) {
        this.log(`Fusion: ${err.message}`);
      }
    };
  }

  /** Receives the app's messages from now on, in place of any other bus. */
  attach() {
    if (typeof this.app.on !== 'function') return;
    hubFor(this.app).receiver = this;
  }

  detach() {
    const hub = hubs.get(this.app);
    if (hub && hub.receiver === this) hub.receiver = null;
  }

  get attached() {
    const hub = hubs.get(this.app);
    return Boolean(hub && hub.receiver === this);
  }

  /** A message as canboatjs parses it: the stereo whose status it was, or null. */
  handle(msg) {
    const status = parseStatus(msg);
    if (!status) return null;
    const stereo = this.stereo(status.src);
    if (typeof msg.providerId === 'string') stereo.providerId = msg.providerId;
    stereo.seenAt = this.clock.monoNow();
    const sourceId = stereo._apply(status.kind, status.fields);
    for (const watcher of [...this._watchers]) watcher(stereo, status.kind, sourceId);
    return stereo;
  }

  /** The stereo at an address, whether or not it has sent its status yet. */
  stereo(address) {
    let stereo = this._stereos.get(address);
    if (!stereo) {
      stereo = new Stereo(this, address);
      this._stereos.set(address, stereo);
    }
    return stereo;
  }

  /** The stereos that have sent their status. */
  get stereos() {
    return [...this._stereos.values()].filter((s) => s.seenAt !== null);
  }

  /** fn(stereo, kind, sourceId) after every status message, until the function returned is called. */
  watch(fn) {
    this._watchers.add(fn);
    return () => this._watchers.delete(fn);
  }
}

/** Signal K's sources, or null. */
function sourcesTree(app) {
  if (!app || typeof app.getPath !== 'function') return null;
  for (const path of ['/sources', 'sources']) {
    try {
      const tree = app.getPath(path);
      if (tree && typeof tree === 'object') return tree;
    } catch (err) {
      // An older server: try the other form.
    }
  }
  return null;
}

/** The NMEA 2000 devices in Signal K's sources: [{ address, providerId, n2k }]. */
function n2kDevices(app) {
  const tree = sourcesTree(app);
  const devices = [];
  if (!tree) return devices;
  for (const [providerId, provider] of Object.entries(tree)) {
    if (!provider || typeof provider !== 'object') continue;
    for (const node of Object.values(provider)) {
      const n2k = node && typeof node === 'object' ? node.n2k : null;
      const address = n2k && typeof n2k === 'object' ? int(n2k.src) : null;
      if (address !== null) devices.push({ address, providerId, n2k });
    }
  }
  return devices;
}

/** What Signal K knows of the device at an address (its claim, product and configuration information), or null. */
function deviceInfo(app, address, providerId = null) {
  const matches = n2kDevices(app).filter((d) => d.address === address);
  const own = matches.find((d) => d.providerId === providerId);
  return (own || matches[0] || {}).n2k || null;
}

/** Whether two device ids (CAN NAMEs or serial numbers) are the same, whatever their case or the spaces around them. */
function sameId(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  const x = String(a).trim().toLowerCase();
  return x !== '' && x === String(b).trim().toLowerCase();
}

/** A device's CAN NAME and serial number, from what Signal K knows of it: { canName, serial }, each null when not known. */
function deviceIds(info) {
  const id = (value) => (value === undefined || value === null || String(value).trim() === '' ? null : String(value).trim());
  return { canName: id(info && info.canName), serial: id(info && info.modelSerialCode) };
}

/** Whether one address alone, of the devices listed, has a serial number. */
function uniqueSerial(devices, serial) {
  return new Set(devices.filter(({ n2k }) => sameId(n2k.modelSerialCode, serial)).map((d) => d.address)).size === 1;
}

/**
 * The device listed that has these ids, or null: the one with the CAN NAME;
 * else, by the serial number, the one address that has it, unless its own
 * CAN NAME is another.
 */
function findDevice(devices, { canName = null, serial = null } = {}) {
  if (canName) {
    const device = devices.find(({ n2k }) => sameId(n2k.canName, canName));
    if (device) return device;
  }
  if (!serial || !uniqueSerial(devices, serial)) return null;
  const device = devices.find(({ n2k }) => sameId(n2k.modelSerialCode, serial));
  const own = deviceIds(device.n2k).canName;
  return canName && own && !sameId(own, canName) ? null : device;
}

/** A key for the stereo at an address: by its CAN NAME, else its serial number if no other device has it, else its unit name, else its address. */
function stereoKey(app, address, providerId = null, name = null) {
  const { canName, serial } = deviceIds(deviceInfo(app, address, providerId));
  if (canName) return `can:${canName.toLowerCase()}`;
  if (serial && uniqueSerial(n2kDevices(app), serial)) return `serial:${serial.toLowerCase()}`;
  if (typeof name === 'string' && name.trim()) return `name:${name.trim().toLowerCase()}`;
  return `address:${address}`;
}

/** The addresses of the Fusion media players in Signal K's sources. */
function fusionPlayers(app) {
  const addresses = n2kDevices(app)
    .filter(({ n2k }) => {
      const maker = n2k.manufacturerCode;
      const cls = n2k.deviceClass;
      const fn = n2k.deviceFunction;
      return maker !== undefined && isFusion(maker) &&
        (cls === undefined || int(cls) === 125 || /entertainment/i.test(String(cls))) &&
        (int(fn) === 130 || /multimedia player/i.test(String(fn)));
    })
    .map((d) => d.address);
  return [...new Set(addresses)];
}

module.exports = {
  FusionBus,
  Stereo,
  parseStatus,
  seconds,
  deviceInfo,
  deviceIds,
  sameId,
  findDevice,
  stereoKey,
  n2kDevices,
  fusionPlayers,
  ZONES,
  MAX_VOLUME,
  UPNP_SOURCE_TYPE,
};
