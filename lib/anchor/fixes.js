/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * GNSS fixes as the anchor watch reads them, from every receiver the input
 * handler sees: whether each fix qualifies, and the one receiver followed
 * at a time. Positions are taken as received. Also the headings, the speed
 * over ground and the wind Signal K selects, kept with their ages: a
 * magnetic heading is made true with Signal K's magnetic variation, else
 * with the World Magnetic Model's (wmm.js) at the boat's latest fix.
 *
 * Times are monotonic milliseconds.
 */

'use strict';

const geo = require('./geo');
const wmm = require('./wmm');
const { LOST_AFTER_MS } = require('./judge');
const { WIND_PATHS } = require('./wind');
const { sourceRef } = require('../vessel/model');

const METHODS = new Set(['gnss fix', 'dgnss fix', 'precise gnss', 'rtk fixed integer', 'rtk float']);
const BAD_INTEGRITY = new Set(['caution', 'unsafe', 'not valid']);
const MIN_SATELLITES = 4;
const MAX_HDOP = 4;
// Satellites, HDOP and integrity from an earlier update count this long;
// so does a qualified fix for the positions without a method after it.
// A receiver that has never reported a method, such as an AIS transponder's
// own position, is a fallback: its positions count once it has sent them for
// this long, and only after no receiver that reports a method has given a
// usable fix for as long as the watch takes to call the GPS lost.
const QUALITY_MS = 10 * 1000;
const SWITCH_AFTER_MS = 5000;
const MAX_SOURCES = 16;
const FORGET_AFTER_MS = 10 * 60 * 1000;
const HERE_MAX_AGE_MS = 5000;
const HEADING_MAX_AGE_MS = 3000;
// Signal K's own corrected copy of a receiver's positions: not a receiver.
const CCRP_SUFFIX = '.ccrp';

const POSITION = 'navigation.position';
const METHOD = 'navigation.gnss.methodQuality';
const INTEGRITY = 'navigation.gnss.integrity';
const SATELLITES = 'navigation.gnss.satellites';
const HDOP = 'navigation.gnss.horizontalDilution';
const DATETIME = 'navigation.datetime';

const HEADING_TRUE = 'navigation.headingTrue';
const HEADING_MAGNETIC = 'navigation.headingMagnetic';
const VARIATION = 'navigation.magneticVariation';

// What the readings follow, through a subscription: the headings, and what the true wind is worked out from.
const READING_PATHS = Object.freeze([HEADING_TRUE, HEADING_MAGNETIC, VARIATION, ...WIND_PATHS]);
const READING_SET = new Set(READING_PATHS);

function text(value) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : null;
}

function number(value) {
  return geo.isFiniteNumber(value) ? value : null;
}

/** Signal K's own selection of the boat's headings, her speed over ground and the wind, with their ages. */
class Readings {
  /**
   * @param {function} now        monotonic ms
   * @param {function} position   () => the boat's latest fix, { lat, lon }, however old, or null: where the World
   *                              Magnetic Model's variation is taken
   * @param {function} wallNow    () => the time of day, epoch ms: the date it is taken for
   */
  constructor({ now, position = () => null, wallNow = Date.now }) {
    this._now = now;
    this._position = position;
    this._wallNow = wallNow;
    this._values = new Map(); // path -> { value, at }: at null for a value replayed at subscription
  }

  /** A delta from the subscription; `replay` marks values handed over while subscribing. The paths it gave values of. */
  handleDelta(delta, { replay = false } = {}) {
    const paths = [];
    if (!delta || !Array.isArray(delta.updates)) return paths;
    for (const update of delta.updates) {
      if (!update || !Array.isArray(update.values)) continue;
      for (const pv of update.values) {
        if (!pv || !READING_SET.has(pv.path)) continue;
        this.put(pv.path, pv.value, { replay });
        paths.push(pv.path);
      }
    }
    return paths;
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

  /**
   * The true heading, from a reading at most `maxAgeMs` old, as a drop at
   * the bow needs it fresh: { value, type, age }, or null. Magnetic counts
   * with the variation (variation()).
   */
  heading(maxAgeMs = HEADING_MAX_AGE_MS) {
    const t = this.get(HEADING_TRUE);
    if (t && t.age !== null && t.age <= maxAgeMs) return { value: geo.wrapAngle(t.value), type: 'true', age: t.age };
    const m = this.get(HEADING_MAGNETIC);
    if (!m || m.age === null || m.age > maxAgeMs) return null;
    const variation = this.variation();
    return variation === null ? null : { value: geo.wrapAngle(m.value + variation), type: 'magnetic', age: m.age };
  }

  /**
   * The magnetic variation, radians, east positive: Signal K's, of any age,
   * as it changes slowly; else the World Magnetic Model's at the boat's
   * latest fix, however old, for the date `wallNow` gives (the watch's: the
   * GNSS time, else the system clock's); null before her first fix.
   */
  variation() {
    const v = this.get(VARIATION);
    if (v) return v.value;
    const at = this._position();
    if (!at) return null;
    const value = wmm.declination(at.lat, at.lon, wmm.decimalYear(this._wallNow()));
    return geo.isFiniteNumber(value) ? value : null;
  }
}

/** What the fixes need from Signal K, read safely: source names and the antenna's offsets. */
class SignalKView {
  constructor(app) {
    this.app = app || {};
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

  selfValue(path) {
    if (typeof this.app.getSelfPath !== 'function') return undefined;
    try {
      return this.app.getSelfPath(path);
    } catch (err) {
      return undefined;
    }
  }

  /** The antenna's offsets: sensors.gps.fromBow, and fromCenter or else 0; null without fromBow. */
  gpsOffsets() {
    const fromBow = this.selfValue('sensors.gps.fromBow.value');
    const fromCenter = this.selfValue('sensors.gps.fromCenter.value');
    if (!geo.isFiniteNumber(fromBow)) return null;
    return { fromBow, fromCenter: geo.isFiniteNumber(fromCenter) ? fromCenter : 0 };
  }
}

/**
 * The fixes of every receiver, and the one followed.
 *
 * A fix: { source, at, n, position (or null), usable, method, satellites,
 * hdop }.
 */
class Fixes {
  /**
   * @param {function} now            monotonic ms
   * @param {object} app              the Signal K app, or a part of it
   * @param {function} onSwitch       (from, to, at) the receiver followed changed
   * @param {function} onDatetime     (value) a navigation.datetime from the receiver followed
   */
  constructor({ now, app = null, onSwitch = () => {}, onDatetime = () => {} }) {
    this._now = now;
    this.view = new SignalKView(app);
    this.onSwitch = onSwitch;
    this.onDatetime = onDatetime;
    this._sources = new Map(); // id -> record
    this._current = null; // the id followed
    this._n = 0; // fixes counted, to tell the ones since the last sample
    this._methodFixAt = -Infinity; // the latest usable fix from a receiver that reports a method
    this._methodSources = new Set(); // the receivers that have reported a method, kept once forgotten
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
        default:
      }
    }
    if (!gnss) return datetime;
    const source = sourceRef(update);
    if (source.endsWith(CCRP_SUFFIX)) return datetime;
    const now = this._now();
    const id = this.view.canonical(source);
    if (hasMethod) this._methodSources.add(id);
    const record = this._record(id, now);
    if (!record) return datetime;
    record.seen = now;
    if (hasMethod) record.reportsMethod = true;
    if (hasIntegrity) record.integrity = { value: text(integrity), at: now };
    if (hasSatellites) record.satellites = { value: number(satellites), at: now };
    if (hasHdop) record.hdop = { value: number(hdop), at: now };
    const methodOk = hasMethod && METHODS.has(text(method));
    const qualityOk = this._qualityOk(record, now);
    if ((hasMethod && !methodOk) || !qualityOk || (hasPosition && position === null)) {
      record.qualifiedAt = null;
      record.valid = false;
      record.disqualified = true;
    }
    if (!hasPosition) return datetime;
    const received = position && typeof position === 'object' ? geo.position(position.latitude, position.longitude) : null;
    if (received && record.since === null) record.since = now;
    let qualified = false;
    if (received && qualityOk) {
      if (hasMethod) qualified = methodOk;
      else if (record.reportsMethod) qualified = record.qualifiedAt !== null && now - record.qualifiedAt <= QUALITY_MS;
      else qualified = now - record.since >= QUALITY_MS && now - this._methodFixAt >= LOST_AFTER_MS;
    }
    if (hasMethod && qualified) record.qualifiedAt = now;
    if (qualified && record.reportsMethod) this._methodFixAt = now;
    if (qualified) record.disqualified = false;
    this._n += 1;
    const fix = { source: record.id, at: now, n: this._n, position: received, usable: qualified };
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
      id, seen: now, since: null, reportsMethod: this._methodSources.has(id), integrity: null, satellites: null, hdop: null,
      qualifiedAt: null, valid: false, disqualified: false, last: null, usable: null,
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
   * fix for 5 s, or is a fallback that no longer counts, and another has
   * given one since the last call; then returns the newest usable fix of the
   * receiver followed since the last call, or null.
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
    const handBack = current && !current.reportsMethod && now - this._methodFixAt < LOST_AFTER_MS;
    if (!handBack && now - lastAt < SWITCH_AFTER_MS) return;
    let best = null;
    for (const r of this._sources.values()) {
      if (r.id === this._current || !r.valid || !r.usable || r.usable.n <= this._sampled || now - r.usable.at >= SWITCH_AFTER_MS) continue;
      if (handBack && !r.reportsMethod) continue;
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

  /** The latest usable fix of the receiver followed, or null: where the boat is shown. */
  latestUsable() {
    const record = this._current !== null ? this._sources.get(this._current) : null;
    return record ? record.usable : null;
  }

  /**
   * The fix a drop here starts from: the latest usable fix of the receiver
   * followed, at most a few seconds old and with nothing since that
   * disqualifies it, or null.
   */
  hereFix(now = this._now()) {
    let record = this._current !== null ? this._sources.get(this._current) : null;
    if (!record) {
      for (const r of this._sources.values()) {
        if (r.last && r.last.usable && (!record || r.last.at > record.last.at)) record = r;
      }
    }
    const fix = record && record.last;
    return fix && fix.usable && !record.disqualified && now - fix.at <= HERE_MAX_AGE_MS ? fix : null;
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
