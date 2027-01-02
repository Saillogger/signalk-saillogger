'use strict';

/*
 * Synthetic positions and GNSS deltas for the anchor watch's tests:
 * offsets in metres from points at the equator, at 70° N and by the
 * antimeridian.
 */

const { EventEmitter } = require('events');
const geo = require('../../lib/anchor/geo');
const { SELF_CONTEXT: SELF } = require('./fakes');

const EQUATOR = Object.freeze({ lat: 0, lon: -140 });
const NORTH = Object.freeze({ lat: 70, lon: 25 });
const ANTIMERIDIAN = Object.freeze({ lat: -17, lon: 179.9997 });

/** `meters` from `from` along `bearing` (radians, default east). */
function at(from, meters, bearing = Math.PI / 2) {
  return geo.offset(from, bearing, meters, 0);
}

/**
 * A delta with one update from `source`: navigation.position, plus the
 * quality fields given (method, integrity, satellites, hdop), in the order
 * given by `order` when set.
 */
function fixDelta(source, position, { method, integrity, satellites, hdop, context = SELF, order = null } = {}) {
  const values = [];
  if (position !== undefined) {
    values.push({ path: 'navigation.position', value: position === null ? null : { latitude: position.lat, longitude: position.lon } });
  }
  if (method !== undefined) values.push({ path: 'navigation.gnss.methodQuality', value: method });
  if (integrity !== undefined) values.push({ path: 'navigation.gnss.integrity', value: integrity });
  if (satellites !== undefined) values.push({ path: 'navigation.gnss.satellites', value: satellites });
  if (hdop !== undefined) values.push({ path: 'navigation.gnss.horizontalDilution', value: hdop });
  if (order === 'reversed') values.reverse();
  return { context, updates: [{ $source: source, timestamp: '2030-01-01T00:00:00.000Z', values }] };
}

/** As NMEA 2000's GNSS position data: position, method, integrity, satellites and HDOP together. */
function n2kFix(source, position, quality = {}) {
  return fixDelta(source, position, { method: 'GNSS Fix', integrity: 'no Integrity checking', satellites: 10, hdop: 0.8, ...quality });
}

/** As NMEA 0183's GGA: position, method, satellites and HDOP. */
function ggaFix(source, position, quality = {}) {
  return fixDelta(source, position, { method: 'DGNSS fix', satellites: 9, hdop: 1.1, ...quality });
}

/** As NMEA 2000's rapid position, or NMEA 0183's RMC: the position alone. */
function positionOnly(source, position) {
  return fixDelta(source, position);
}

/**
 * A stereo for the watch that records what it is told, [['take', settings],
 * ['quiet', settings, until] or ['putBack']], and says `playing` while taken
 * (starting until the test sets sounding), off as the settings have it,
 * else ready. take()'s silencer is kept, as `silencer`.
 */
function recordingStereo() {
  return {
    calls: [],
    playing: 'starting',
    taken: false,
    silencer: null,
    title: null, // what it was told to show, as it was last taken
    take(settings, silencer, title = null) {
      this.calls.push(['take', settings]);
      this.taken = settings.on;
      this.silencer = silencer;
      this.title = title;
    },
    quiet(settings, until) {
      this.calls.push(['quiet', settings, until]);
      this.taken = false;
    },
    putBack() {
      this.calls.push(['putBack']);
      this.taken = false;
    },
    // Why it cannot sound while on, as the network tells (stereo.js's status().why), as a test sets it.
    why: null,
    status(settings) {
      const why = settings.on ? this.why : 'off';
      return why ? { canSound: false, why, phase: 'idle' } : { canSound: true, phase: 'idle' };
    },
    word(settings) {
      if (!settings.on) return 'off';
      if (this.why) return this.why;
      return this.taken ? this.playing : 'ready';
    },
    // Its zones to choose from, as a test sets them: { serial, zones: [{ zone, name }, ...] }, or null (stereo.js's zones()).
    told: null,
    zones(settings) {
      if (!this.told) return null;
      const { serial, zones } = this.told;
      return { serial, zones: zones.map((z) => ({ ...z, on: !settings.zones || settings.zones.on.includes(z.zone) })) };
    },
    // Its proof as the watch tells it, apart from the calls; when it was last heard and its proof, as a test sets them.
    proofs: [],
    ago: null,
    proven: null,
    prove(kind, settings) {
      this.proofs.push(['prove', kind, settings]);
    },
    clearProof() {
      this.proofs.push(['clear']);
    },
    heardAgo() {
      return this.ago;
    },
    proof() {
      return this.proven;
    },
  };
}

/**
 * An NMEA 2000 network for a watch: `app`, what Signal K's app has for it;
 * take(), the alerts sent since the last take, ['alarm', n] while one
 * sounds, ['text', n, text], and ['over', n]; and acknowledge(n), as a
 * display on it does: `n` the alerts as they came, from 1.
 */
function n2kNetwork() {
  const bus = new EventEmitter();
  const sent = [];
  const ids = []; // the alerts' own, as they came
  bus.on('nmea2000JsonOut', ({ pgn, fields }) => {
    const id = fields['Alert ID'];
    if (!ids.includes(id)) ids.push(id);
    const n = ids.indexOf(id) + 1;
    if (pgn === 126985) sent.push(['text', n, fields['Alert Text Description']]);
    else sent.push([fields['Alert State'] === 2 ? 'alarm' : 'over', n]);
  });
  return {
    app: { on: bus.on.bind(bus), emit: bus.emit.bind(bus), isNmea2000OutAvailable: true },
    take: () => sent.splice(0),
    acknowledge: (n) => {
      const fields = { 'Alert System': 201, 'Alert Sub-System': 201, 'Alert ID': ids[n - 1], 'Response Command': 'Acknowledge' };
      bus.emit('N2KAnalyzerOut', { pgn: 126984, src: 9, dst: 255, prio: 2, fields });
    },
  };
}

/** A clock for the fixes and readings: { now(), advance(ms) }. */
function manualClock(start = 1000) {
  const clock = { t: start };
  clock.now = () => clock.t;
  clock.advance = (ms) => {
    clock.t += ms;
  };
  return clock;
}

module.exports = { SELF, EQUATOR, NORTH, ANTIMERIDIAN, at, fixDelta, n2kFix, ggaFix, positionOnly, recordingStereo, n2kNetwork, manualClock };
