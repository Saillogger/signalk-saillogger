/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The boat as the plugin samples her: the latest value of each Signal K path
 * it watches, from each source that sends it, with its age; and, between two
 * samples, what a sample is made from.
 *
 * Time is monotonic milliseconds from the clock.
 */

'use strict';

const SWITCH_AFTER_MS = 5000; // a followed source silent this long (or 3 intervals) gives way
const REPORT_MS = 1000; // what a source sends within this long is one report: a fix comes in several sentences
const FRESH_SHORT_MS = 60 * 1000;
const FRESH_DEFAULT_MS = 90 * 1000;
const FRESH_MAX_MS = 10 * 60 * 1000;
const FORGET_SOURCE_MS = 60 * 60 * 1000;
const GNSS_TIME_MAX_AGE_MS = 5000;
const AWA_PAIRING_MS = 3000;
// Revolutions (Hz) above which an engine turned: 30 RPM.
const ENGINE_TURNING_HZ = 0.5;
const ENGINES = ['port', 'starboard'];
const ENGINE_PATH = /^propulsion\.([^.]+)\.(runTime|revolutions)$/;

function freshnessFor(path, interval) {
  const base = /^(environment\.depth\.|electrical\.)/.test(path) ? FRESH_SHORT_MS : FRESH_DEFAULT_MS;
  if (!interval) return base;
  return Math.min(Math.max(base, 3 * interval), FRESH_MAX_MS);
}

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// On the anchor's paths null is a value: the anchor is up.
function absent(value, path) {
  if (value === null) return !path.startsWith('navigation.anchor.');
  return value === undefined || (typeof value === 'number' && !Number.isFinite(value));
}

function validPosition(value) {
  if (!value || typeof value !== 'object') return null;
  const { latitude, longitude } = value;
  if (!isNumber(latitude) || !isNumber(longitude)) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  if (Math.abs(latitude) < 1e-7 && Math.abs(longitude) < 1e-7) return null; // 0,0: no fix
  return { lat: latitude, lon: longitude };
}

function sourceRef(update) {
  if (typeof update.$source === 'string' && update.$source) return update.$source;
  const s = update.source;
  if (s && typeof s === 'object') {
    const id = s.src ?? s.talker ?? s.sentence ?? '';
    return `${s.label || 'unknown'}${id !== '' ? `.${id}` : ''}`;
  }
  return 'unknown';
}

function newWindow(start) {
  const engines = {};
  for (const id of ENGINES) engines[id] = { runTime: null, maxRevolutions: null };
  return {
    start,
    position: null,
    maxSog: null,
    maxAws: null,
    maxAwsTimestamp: null,
    maxAwsAt: null,
    awaAtMaxAws: null,
    awaPairedExactly: false,
    maxAnchorRange: null,
    engines,
  };
}

class VesselModel {
  /**
   * @param {string} gpsSource   the GPS source in the settings, or null: no other's positions count
   * @param {function} receiver  (source) => the GPS it is, by one name: Signal K can have several for it (anchor/fixes.js)
   */
  constructor({ clock, gpsSource = null, receiver = (source) => source }) {
    this.clock = clock;
    this.gpsSource = gpsSource || null;
    this.receiver = receiver;
    this._paths = new Map(); // path -> { followed, sources: Map(source -> slot) }
    this._window = newWindow(clock.monoNow());
    this._engineReportsRevolutions = new Set();
  }

  /**
   * A Signal K delta. `replay` marks the values Signal K hands a new
   * subscription from its cache: their age comes from their timestamps.
   * Every other delta is live, whatever its timestamp says.
   */
  handleDelta(delta, { replay = false } = {}) {
    if (!delta || !Array.isArray(delta.updates)) return;
    const nowMono = this.clock.monoNow();
    const nowSystem = this.clock.systemNow();
    for (const update of delta.updates) {
      if (!update || !Array.isArray(update.values)) continue;
      const source = sourceRef(update);
      let age = 0;
      if (replay) {
        const ts = typeof update.timestamp === 'string' ? Date.parse(update.timestamp) : NaN;
        age = Number.isFinite(ts) ? Math.max(0, nowSystem - ts) : 0;
      }
      const at = nowMono - age;
      for (const pv of update.values) {
        if (pv && typeof pv.path === 'string') this._put(pv.path, pv.value, source, at, update.timestamp, nowMono);
      }
    }
  }

  /** The value of `path` now: { value, source, ageMs }, or null if no source has a fresh one. */
  reading(path) {
    const state = this._paths.get(path);
    if (!state) return null;
    const now = this.clock.monoNow();
    const followed = state.followed !== null ? state.sources.get(state.followed) : null;
    if (followed && this._has(path, followed, now)) {
      return { value: followed.value, source: state.followed, ageMs: now - followed.at };
    }
    let best = null;
    for (const [source, slot] of state.sources) {
      if (this._has(path, slot, now) && (!best || slot.at > best.slot.at)) best = { source, slot };
    }
    if (!best) return null;
    state.followed = best.source;
    return { value: best.slot.value, source: best.source, ageMs: now - best.slot.at };
  }

  /** A fresh number at `path`, 1 or 0 for an on/off reading, or null. */
  number(path) {
    const r = this.reading(path);
    if (r && typeof r.value === 'boolean') return r.value ? 1 : 0;
    return r && isNumber(r.value) ? r.value : null;
  }

  /** The boat's position now, { lat, lon }, or null. */
  position() {
    const r = this.reading('navigation.position');
    return r ? validPosition(r.value) : null;
  }

  /** What arrived since the last call, and a new window from now. */
  takeWindow() {
    const now = this.clock.monoNow();
    const w = this._window;
    this._window = newWindow(now);
    const engineHours = {};
    for (const id of ENGINES) {
      const e = w.engines[id];
      if (e.runTime === null) continue;
      if (this._engineReportsRevolutions.has(id) && !(e.maxRevolutions > ENGINE_TURNING_HZ)) continue;
      engineHours[id] = e.runTime / 3600;
    }
    return {
      start: w.start,
      end: now,
      position: w.position,
      maxSog: w.maxSog,
      maxAws: w.maxAws,
      awaAtMaxAws: w.awaAtMaxAws,
      maxAnchorRange: w.maxAnchorRange,
      engineHours,
    };
  }

  // ---- internals ----

  _put(path, value, source, at, timestamp, now) {
    if (path === 'navigation.position') {
      if (this.gpsSource && this.receiver(source) !== this.receiver(this.gpsSource)) return;
      if (!validPosition(value)) return;
    }
    const followed = this._store(path, value, source, at, now);
    if (path === 'navigation.datetime') {
      // Only the receiver the position comes from.
      const position = this._paths.get('navigation.position');
      const same = position && this.receiver(source) === this.receiver(position.followed);
      if (same && now - at <= GNSS_TIME_MAX_AGE_MS) this.clock.noteGnss(value);
      return;
    }
    const engine = ENGINE_PATH.exec(path);
    if (engine && engine[2] === 'revolutions' && isNumber(value)) {
      this._engineReportsRevolutions.add(engine[1]);
    }
    if (!followed || at < this._window.start) return;
    this._aggregate(path, value, at, timestamp, engine);
  }

  _aggregate(path, value, at, timestamp, engine) {
    const w = this._window;
    switch (path) {
      case 'navigation.position':
        w.position = validPosition(value);
        return;
      case 'navigation.speedOverGround':
        if (isNumber(value) && value >= 0) w.maxSog = w.maxSog === null ? value : Math.max(w.maxSog, value);
        return;
      case 'environment.wind.speedApparent':
        if (isNumber(value) && value >= 0 && (w.maxAws === null || value > w.maxAws)) {
          w.maxAws = value;
          w.maxAwsTimestamp = timestamp;
          w.maxAwsAt = at;
          // The angle that came with it: from the same message when Signal K
          // delivers it after the speed, else the latest one just before.
          const angle = this._latest('environment.wind.angleApparent', at, AWA_PAIRING_MS);
          w.awaAtMaxAws = angle;
          w.awaPairedExactly = false;
        }
        return;
      case 'environment.wind.angleApparent':
        if (!isNumber(value) || w.maxAws === null) return;
        if (timestamp && timestamp === w.maxAwsTimestamp) {
          w.awaAtMaxAws = value; // the same message as the gust
          w.awaPairedExactly = true;
        } else if (!w.awaPairedExactly && w.awaAtMaxAws === null && at - w.maxAwsAt <= AWA_PAIRING_MS) {
          w.awaAtMaxAws = value; // none before it: the one just after
        }
        return;
      case 'navigation.anchor.currentRadius':
        if (isNumber(value) && value >= 0) {
          w.maxAnchorRange = w.maxAnchorRange === null ? value : Math.max(w.maxAnchorRange, value);
        }
        return;
      default:
        if (engine && w.engines[engine[1]] && isNumber(value)) {
          const e = w.engines[engine[1]];
          if (engine[2] === 'runTime') {
            if (value >= 0) e.runTime = value;
          } else {
            e.maxRevolutions = e.maxRevolutions === null ? value : Math.max(e.maxRevolutions, value);
          }
        }
    }
  }

  /** The followed source's value of `path` if it arrived within `withinMs` of `at`. */
  _latest(path, at, withinMs) {
    const state = this._paths.get(path);
    if (!state || state.followed === null) return null;
    const slot = state.sources.get(state.followed);
    if (!slot || !isNumber(slot.value) || Math.abs(at - slot.at) > withinMs) return null;
    return slot.value;
  }

  /** Stores the value; true when it comes from the source the path follows. */
  _store(path, value, source, at, now) {
    let state = this._paths.get(path);
    if (!state) {
      state = { followed: null, sources: new Map() };
      this._paths.set(path, state);
    }
    let slot = state.sources.get(source);
    if (!slot) {
      slot = { value, at, reportAt: at, interval: 0 };
      state.sources.set(source, slot);
    } else {
      const gap = at - slot.reportAt; // from the start of one report to the next one's
      if (gap >= REPORT_MS) {
        if (slot.interval === 0 && gap <= FORGET_SOURCE_MS) {
          slot.interval = gap;
        } else if (gap > Math.max(3 * slot.interval, SWITCH_AFTER_MS)) {
          slot.interval = 0; // gone and back: learnt again from the next gap
        } else {
          slot.interval = Math.round(0.75 * slot.interval + 0.25 * gap);
        }
        slot.reportAt = at;
      }
      slot.at = Math.max(slot.at, at);
      slot.value = value;
    }

    if (state.followed === null || state.followed === source) {
      state.followed = source;
    } else {
      const current = state.sources.get(state.followed);
      if (!current || this._takesOver(path, slot, current, now)) state.followed = source;
    }
    // Sources long gone are forgotten.
    if (state.sources.size > 1) {
      for (const [other, s] of state.sources) {
        if (other !== state.followed && now - s.at > FORGET_SOURCE_MS) state.sources.delete(other);
      }
    }
    return state.followed === source;
  }

  /** Whether the source of `slot` has a fresh value of `path`. */
  _has(path, slot, now) {
    return now - slot.at <= freshnessFor(path, slot.interval) && !absent(slot.value, path);
  }

  /**
   * Whether the source of `slot` takes over from the followed one: a source
   * that has the reading wins over one that hasn't, else silence decides:
   * three intervals of whichever sends more often, so that a GPS takes over
   * from an AIS transponder's own position, sent every few minutes.
   */
  _takesOver(path, slot, current, now) {
    const has = this._has(path, slot, now);
    if (has !== this._has(path, current, now)) return has;
    const interval = slot.interval > 0 ? Math.min(slot.interval, current.interval) : current.interval;
    return slot.at - current.at > Math.max(SWITCH_AFTER_MS, 3 * interval);
  }
}

module.exports = { VesselModel, freshnessFor, validPosition, sourceRef, ENGINE_TURNING_HZ };
