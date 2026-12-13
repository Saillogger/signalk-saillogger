/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * GNSS fixes as the anchor watch reads them, from every receiver the input
 * handler sees: whether each fix qualifies, where on the hull its position
 * is, and the one receiver followed at a time. Also the headings and other
 * readings Signal K selects, kept with their ages.
 *
 * Times are monotonic milliseconds.
 */

'use strict';

const geo = require('./geo');
const { sourceRef } = require('../vessel/model');

const METHODS = new Set(['gnss fix', 'dgnss fix', 'precise gnss', 'rtk fixed integer', 'rtk float']);
const BAD_INTEGRITY = new Set(['caution', 'unsafe', 'not valid']);
const MIN_SATELLITES = 4;
const MAX_HDOP = 4;
// Satellites, HDOP and integrity from an earlier update count this long;
// so does a qualified fix for the positions without a method after it.
const QUALITY_MS = 10 * 1000;
const SWITCH_AFTER_MS = 5000;
const MAX_SOURCES = 16;
const FORGET_AFTER_MS = 10 * 60 * 1000;
const CONFIG_REFRESH_MS = 10 * 1000;
const HERE_MAX_AGE_MS = 5000;
const HEADING_MAX_AGE_MS = 3000;
// A true heading at most this old is the one for a corrected fix.
const CORRECTOR_TRUE_MS = 2500;
const CCRP_SUFFIX = '.ccrp';

const POSITION = 'navigation.position';
const METHOD = 'navigation.gnss.methodQuality';
const INTEGRITY = 'navigation.gnss.integrity';
const SATELLITES = 'navigation.gnss.satellites';
const HDOP = 'navigation.gnss.horizontalDilution';
const DATETIME = 'navigation.datetime';
const ANCHOR_POSITION = 'navigation.anchor.position';
const ANCHOR_STATE = 'navigation.anchor.state';

const HEADING_TRUE = 'navigation.headingTrue';
const HEADING_MAGNETIC = 'navigation.headingMagnetic';
const VARIATION = 'navigation.magneticVariation';

// What the readings follow, through a subscription.
const READING_PATHS = Object.freeze([
  HEADING_TRUE,
  HEADING_MAGNETIC,
  VARIATION,
  'navigation.speedOverGround',
  'environment.depth.belowSurface',
  'environment.depth.belowTransducer',
  'environment.depth.belowKeel',
  'environment.wind.speedTrue',
  'environment.wind.directionTrue',
  'environment.wind.speedApparent',
  'environment.wind.angleApparent',
]);
const READING_SET = new Set(READING_PATHS);

function text(value) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : null;
}

function number(value) {
  return geo.isFiniteNumber(value) ? value : null;
}

/** Signal K's own selection of the boat's headings, speed, depth and wind, with their ages. */
class Readings {
  constructor({ now }) {
    this._now = now;
    this._values = new Map(); // path -> { value, at }: at null for a value replayed at subscription
  }

  /** A delta from the subscription; `replay` marks values handed over while subscribing. */
  handleDelta(delta, { replay = false } = {}) {
    if (!delta || !Array.isArray(delta.updates)) return;
    for (const update of delta.updates) {
      if (!update || !Array.isArray(update.values)) continue;
      for (const pv of update.values) {
        if (pv && READING_SET.has(pv.path)) this.put(pv.path, pv.value, { replay });
      }
    }
  }

  put(path, value, { replay = false } = {}) {
    if (geo.isFiniteNumber(value)) this._values.set(path, { value, at: replay ? null : this._now() });
    else this._values.delete(path);
  }

  /** { value, age } (age null when it was replayed), or null. */
  get(path) {
    const r = this._values.get(path);
    if (!r) return null;
    return { value: r.value, age: r.at === null ? null : this._now() - r.at };
  }

  /** The value of `path` when it is at most `maxAge` old, else null. */
  fresh(path, maxAge) {
    const r = this.get(path);
    return r && r.age !== null && r.age <= maxAge ? r.value : null;
  }

  /** The true heading for a drop at the bow: { value, type, age }, or null. */
  heading() {
    const t = this.get(HEADING_TRUE);
    if (t && t.age !== null && t.age <= HEADING_MAX_AGE_MS) return { value: geo.wrapAngle(t.value), type: 'true', age: t.age };
    const m = this.get(HEADING_MAGNETIC);
    const v = this.get(VARIATION);
    if (m && v && m.age !== null && m.age <= HEADING_MAX_AGE_MS) {
      return { value: geo.wrapAngle(m.value + v.value), type: 'magnetic', age: m.age };
    }
    return null;
  }

  /** The latest heading, fresh or not: { value, type, age }, or null. */
  latestHeading() {
    const fresh = this.heading();
    if (fresh) return fresh;
    const t = this.get(HEADING_TRUE);
    if (t) return { value: geo.wrapAngle(t.value), type: 'true', age: t.age };
    const m = this.get(HEADING_MAGNETIC);
    const v = this.get(VARIATION);
    return m && v ? { value: geo.wrapAngle(m.value + v.value), type: 'magnetic', age: m.age } : null;
  }

  /**
   * The heading to take a corrected fix back to its antenna with: the true
   * heading when it is fresh or alone; magnetic plus variation when there
   * is no true heading; else null.
   */
  correctorHeading() {
    const t = this.get(HEADING_TRUE);
    const m = this.get(HEADING_MAGNETIC);
    const v = this.get(VARIATION);
    const magnetic = Boolean(m && v);
    if (t && ((t.age !== null && t.age <= CORRECTOR_TRUE_MS) || !magnetic)) return t.value;
    if (!t && magnetic) return m.value + v.value;
    return null;
  }
}

/** What the fixes need from Signal K, read safely: source names, the corrector, the hull. */
class SignalKView {
  constructor(app, now) {
    this.app = app || {};
    this._now = now;
    this._config = null; // { mode, rows: Map(source -> offsets), rowCount, at }
    const self = this.app.selfContext;
    this.selfContext = typeof self === 'string' ? self : this.app.selfId ? `vessels.${this.app.selfId}` : null;
  }

  isSelf(context) {
    return context === undefined || context === 'vessels.self' || (this.selfContext !== null && context === this.selfContext);
  }

  canonical(ref) {
    const cache = this.app.deltaCache;
    if (cache && typeof cache.canonicaliseSourceRef === 'function') {
      try {
        const canonical = cache.canonicaliseSourceRef(ref);
        if (typeof canonical === 'string' && canonical) return canonical;
      } catch (err) {
        // the name as sent
      }
    }
    return ref;
  }

  /** The correction mode and the receivers' rows, read again every few seconds. */
  correction() {
    const now = this._now();
    if (this._config && now - this._config.at < CONFIG_REFRESH_MS) return this._config;
    const settings = (this.app.config && this.app.config.settings) || {};
    const mode = typeof settings.gnssCorrection === 'string' ? settings.gnssCorrection : 'off';
    const list = Array.isArray(settings.gnssSensors) ? settings.gnssSensors : [];
    const rows = new Map();
    for (const row of list) {
      if (!row || typeof row.$source !== 'string' || !row.$source || row.$source.endsWith(CCRP_SUFFIX)) continue;
      if (!geo.isFiniteNumber(row.fromBow) || !geo.isFiniteNumber(row.fromCenter)) continue;
      rows.set(this.canonical(row.$source), { fromBow: row.fromBow, fromCenter: row.fromCenter });
    }
    this._config = { mode, rows, rowCount: list.length, at: now };
    return this._config;
  }

  refresh() {
    this._config = null;
  }

  /** The corrector's status, or null where the server has none. */
  status() {
    const corrector = this.app.gnssOffsetCorrector;
    if (!corrector || typeof corrector.getStatus !== 'function') return null;
    try {
      const status = corrector.getStatus();
      return status && typeof status === 'object' ? status : null;
    } catch (err) {
      return null;
    }
  }

  selfValue(path) {
    if (typeof this.app.getSelfPath !== 'function') return undefined;
    try {
      return this.app.getSelfPath(path);
    } catch (err) {
      return undefined;
    }
  }

  /** The hull's length overall, or null. */
  length() {
    const length = this.selfValue('design.length.value');
    const overall = typeof length === 'number' ? length : length && typeof length === 'object' ? length.overall : null;
    return geo.isFiniteNumber(overall) && overall > 0 ? overall : null;
  }

  /** sensors.gps.fromBow and fromCenter, or null. */
  gpsOffsets() {
    const fromBow = this.selfValue('sensors.gps.fromBow.value');
    const fromCenter = this.selfValue('sensors.gps.fromCenter.value');
    return geo.isFiniteNumber(fromBow) && geo.isFiniteNumber(fromCenter) ? { fromBow, fromCenter } : null;
  }
}

/**
 * The fixes of every receiver, and the one followed.
 *
 * A fix: { source, at, n, received, position (at the antenna, or null),
 * reference ('antenna' | 'unresolved'), qualified, usable, method,
 * satellites, hdop }.
 */
class Fixes {
  /**
   * @param {function} now            monotonic ms
   * @param {object} app              the Signal K app, or a part of it
   * @param {Readings} readings
   * @param {function} onSwitch       (from, to, at) the receiver followed changed
   * @param {function} onPeerValue    (source, path, value) an anchor path from any source
   * @param {function} onDatetime     (value) a navigation.datetime from the receiver followed
   */
  constructor({ now, app = null, readings = null, onSwitch = () => {}, onPeerValue = () => {}, onDatetime = () => {} }) {
    this._now = now;
    this.view = new SignalKView(app, now);
    this.readings = readings || new Readings({ now });
    this.onSwitch = onSwitch;
    this.onPeerValue = onPeerValue;
    this.onDatetime = onDatetime;
    this._sources = new Map(); // id -> record
    this._current = null; // the id followed
    this._n = 0; // fixes counted, to tell the ones since the last sample
    this._sampled = 0;
  }

  /** The receiver followed, or null. */
  get current() {
    return this._current;
  }

  /** A delta from the input handler. Never written to. */
  onDelta(delta) {
    if (!delta || !Array.isArray(delta.updates) || !this.view.isSelf(delta.context)) return;
    for (const update of delta.updates) {
      if (!update || !Array.isArray(update.values)) continue;
      const datetime = this._update(update);
      if (datetime !== undefined && this._current !== null && this.view.canonical(sourceRef(update)) === this._current) this.onDatetime(datetime);
    }
  }

  /** One update's values: its navigation.datetime, if it has one. */
  _update(update) {
    let gnss = false;
    let hasPosition = false;
    let position;
    let hasMethod = false;
    let method;
    let hasIntegrity = false;
    let integrity;
    let hasSatellites = false;
    let satellites;
    let hasHdop = false;
    let hdop;
    let source = null;
    let datetime;
    for (const pv of update.values) {
      if (!pv || typeof pv.path !== 'string') continue;
      switch (pv.path) {
        case POSITION: gnss = true; hasPosition = true; position = pv.value; break;
        case METHOD: gnss = true; hasMethod = true; method = pv.value; break;
        case INTEGRITY: gnss = true; hasIntegrity = true; integrity = pv.value; break;
        case SATELLITES: gnss = true; hasSatellites = true; satellites = pv.value; break;
        case HDOP: gnss = true; hasHdop = true; hdop = pv.value; break;
        case DATETIME: datetime = pv.value; break;
        case ANCHOR_POSITION:
        case ANCHOR_STATE:
          if (source === null) source = sourceRef(update);
          this.onPeerValue(source, pv.path, pv.value);
          break;
        default:
      }
    }
    if (!gnss) return datetime;
    if (source === null) source = sourceRef(update);
    if (source.endsWith(CCRP_SUFFIX)) return datetime;
    const now = this._now();
    const record = this._record(this.view.canonical(source), now);
    if (!record) return datetime;
    record.seen = now;
    if (hasIntegrity) record.integrity = { value: text(integrity), at: now };
    if (hasSatellites) record.satellites = { value: number(satellites), at: now };
    if (hasHdop) record.hdop = { value: number(hdop), at: now };
    const methodText = hasMethod ? text(method) : null;
    if (hasMethod) record.method = { value: typeof method === 'string' ? method : null, at: now };
    const methodOk = hasMethod && METHODS.has(methodText);
    const qualityOk = this._qualityOk(record, now);
    if ((hasMethod && !methodOk) || !qualityOk || (hasPosition && position === null)) {
      record.qualifiedAt = null;
      record.valid = false;
      record.disqualified = true;
    }
    if (!hasPosition) return datetime;
    const received = position && typeof position === 'object' ? geo.position(position.latitude, position.longitude) : null;
    let qualified = false;
    if (received && qualityOk) {
      if (hasMethod) qualified = methodOk;
      else qualified = record.qualifiedAt !== null && now - record.qualifiedAt <= QUALITY_MS;
    }
    if (hasMethod && qualified) record.qualifiedAt = now;
    if (qualified) record.disqualified = false;
    const where = received ? this._reference(record, received) : { reference: 'antenna', position: null };
    this._n += 1;
    const fix = {
      source: record.id,
      at: now,
      n: this._n,
      received,
      position: where.position,
      reference: where.reference,
      qualified,
      usable: qualified && where.position !== null,
      method: record.method && now - record.method.at <= QUALITY_MS ? record.method.value : null,
      satellites: this._quality(record.satellites, now),
      hdop: this._quality(record.hdop, now),
    };
    record.last = fix;
    if (received === null) return datetime;
    if (fix.usable) {
      record.usable = fix;
      record.valid = true;
      if (this._current === null) this._follow(record.id, now);
    } else {
      record.valid = false;
    }
    return datetime;
  }

  _quality(entry, now) {
    return entry && now - entry.at <= QUALITY_MS ? entry.value : null;
  }

  _qualityOk(record, now) {
    const integrity = this._quality(record.integrity, now);
    if (integrity !== null && BAD_INTEGRITY.has(integrity)) return false;
    const satellites = this._quality(record.satellites, now);
    if (satellites !== null && satellites < MIN_SATELLITES) return false;
    const hdop = this._quality(record.hdop, now);
    if (hdop !== null && hdop > MAX_HDOP) return false;
    return true;
  }

  /**
   * Where on the hull a fix is: { reference, position } with the position
   * at the antenna, or null when it cannot be told.
   */
  _reference(record, received) {
    const { mode, rows } = this.view.correction();
    const row = rows.get(record.id);
    if (mode !== 'replace' || !row) {
      record.status = null;
      return { reference: 'antenna', position: received };
    }
    const status = this.view.status();
    let key = null;
    if (status) key = status.mode !== 'replace' ? 'off' : status.active ? 'active' : status.blocked ? `blocked:${status.blocked}` : null;
    const stable = key !== null && key === record.status;
    record.status = key;
    if (key === 'off') return { reference: 'antenna', position: received };
    if (stable && key.startsWith('blocked:')) return { reference: 'antenna', position: received };
    if (stable && key === 'active') {
      const heading = this.readings.correctorHeading();
      const length = this.view.length();
      if (heading !== null && length !== null) return { reference: 'antenna', position: geo.fromCentre(received, heading, row, length) };
    }
    return { reference: 'unresolved', position: null };
  }

  _record(id, now) {
    let record = this._sources.get(id);
    if (record) return record;
    if (this._sources.size >= MAX_SOURCES) {
      let stalest = null;
      for (const r of this._sources.values()) {
        if (r.id !== this._current && (!stalest || r.seen < stalest.seen)) stalest = r;
      }
      if (!stalest || now - stalest.seen < FORGET_AFTER_MS) return null;
      this._sources.delete(stalest.id);
    }
    record = {
      id, seen: now, integrity: null, satellites: null, hdop: null, method: null,
      qualifiedAt: null, valid: false, disqualified: false, last: null, usable: null, status: null,
    };
    this._sources.set(id, record);
    return record;
  }

  _follow(id, at) {
    const from = this._current;
    this._current = id;
    this.onSwitch(from, id, at);
  }

  /** Forgets receivers silent too long, never the one followed. */
  maintain(now = this._now()) {
    for (const r of this._sources.values()) {
      if (r.id !== this._current && now - r.seen >= FORGET_AFTER_MS) this._sources.delete(r.id);
    }
  }

  /**
   * At a tick: switches receivers when the one followed has given no usable
   * fix for 5 s and another has given one since the last call, then returns
   * the newest usable fix of the receiver followed since the last call, or
   * null.
   */
  takeSample(now = this._now()) {
    this._choose(now);
    const record = this._current !== null ? this._sources.get(this._current) : null;
    const fix = record && record.usable && record.usable.n > this._sampled ? record.usable : null;
    this._sampled = this._n;
    return fix;
  }

  _choose(now) {
    if (this._current === null) return;
    const current = this._sources.get(this._current);
    const lastAt = current && current.usable ? current.usable.at : -Infinity;
    if (now - lastAt < SWITCH_AFTER_MS) return;
    let best = null;
    for (const r of this._sources.values()) {
      if (r.id === this._current || !r.valid || !r.usable || r.usable.n <= this._sampled || now - r.usable.at >= SWITCH_AFTER_MS) continue;
      if (!best || r.usable.at > best.usable.at || (r.usable.at === best.usable.at && r.id < best.id)) best = r;
    }
    if (best) this._follow(best.id, now);
  }

  /** The latest fix of the receiver followed (else of any receiver), usable or not, or null. */
  latest() {
    const record = this._current !== null ? this._sources.get(this._current) : null;
    if (record && record.last) return record.last;
    let best = null;
    for (const r of this._sources.values()) {
      if (r.last && (!best || r.last.at > best.at)) best = r.last;
    }
    return best;
  }

  /**
   * The fix a drop at the bow starts from: the latest qualified fix of the
   * receiver followed, at most a few seconds old and with nothing since
   * that disqualifies it, or null.
   */
  hereFix(now = this._now()) {
    let record = this._current !== null ? this._sources.get(this._current) : null;
    if (!record) {
      for (const r of this._sources.values()) {
        if (r.last && r.last.qualified && (!record || r.last.at > record.last.at)) record = r;
      }
    }
    const fix = record && record.last;
    return fix && fix.qualified && !record.disqualified && now - fix.at <= HERE_MAX_AGE_MS ? fix : null;
  }

  /**
   * The antenna offsets for `source`: from its row in Signal K's GNSS
   * sensors, else sensors.gps when there are no rows and positions are not
   * replaced, else the boat's own when they are for that receiver.
   * { applied: 'row' | 'signalk' | 'settings' | null, offsets, row, signalk }
   */
  offsetsFor(source, own = null) {
    const { mode, rows, rowCount } = this.view.correction();
    const row = source !== null && rows.has(source) ? rows.get(source) : null;
    const signalk = rowCount === 0 && mode !== 'replace' ? this.view.gpsOffsets() : null;
    const settings = own && source !== null && own.source === source
      ? { fromBow: own.fromBow, fromCenter: own.fromCenter }
      : null;
    if (row) return { applied: 'row', offsets: row, row, signalk };
    if (signalk) return { applied: 'signalk', offsets: signalk, row, signalk };
    if (settings) return { applied: 'settings', offsets: settings, row, signalk };
    return { applied: null, offsets: null, row, signalk };
  }
}

module.exports = {
  Fixes,
  Readings,
  SignalKView,
  READING_PATHS,
  HERE_MAX_AGE_MS,
  HEADING_MAX_AGE_MS,
  SWITCH_AFTER_MS,
  MAX_SOURCES,
  QUALITY_MS,
};
