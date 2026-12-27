/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * Two clocks:
 *
 *   - monotonic milliseconds, for every interval, deadline and age the plugin
 *     measures;
 *   - the wall clock, for the times the plugin reports: the system clock's
 *     or, where that is more than a minute away from it, Saillogger's time
 *     as last heard. Until Saillogger is heard, and once the system clock
 *     has been set since, a current GNSS time (navigation.datetime) takes
 *     its place: second, as nothing says whether a receiver has it right.
 *     Either counts only until the system clock is set.
 *
 * A clock can take its GNSS times from a receiver of its own, and another
 * clock's correction while it has none.
 */

'use strict';

const { performance } = require('perf_hooks');
const { CLOCK_FLOOR_MS, CLOCK_CEILING_MS, MINUTE } = require('./constants');

// A GNSS time counts while one arrived this recently.
const GNSS_CURRENT_MS = 2 * MINUTE;
// The system clock is corrected only when it is this far off, and taken as set when it moves this far.
const CORRECTION_THRESHOLD_MS = MINUTE;

function defaultMonotonic() {
  return performance.now();
}

class Clock {
  constructor({ now = Date.now, monotonic = defaultMonotonic } = {}) {
    this._now = now;
    this._monotonic = monotonic;
    this._gnss = null; // { offset, zero, at }: GNSS minus system time, the system time at monotonic 0, and when (monotonic)
    this._server = null; // { offset, zero }: the same of Saillogger's time
    this._fallback = null; // the clock whose correction applies while no GNSS time of this one's is current
  }

  /**
   * A clock on the same system and monotonic clocks, with GNSS times of its
   * own: corrected by them while one is current, else as this one is.
   */
  withOwnGnss() {
    const own = new Clock({ now: this._now, monotonic: this._monotonic });
    own._fallback = this;
    return own;
  }

  /** Monotonic milliseconds. */
  monoNow() {
    return this._monotonic();
  }

  /** The raw system clock, epoch milliseconds. */
  systemNow() {
    return this._now();
  }

  /** A GNSS time as Signal K publishes it (an ISO 8601 string). */
  noteGnss(value) {
    const gnss = typeof value === 'string' ? Date.parse(value) : NaN;
    if (!isValidTime(gnss)) return;
    this._gnss = { ...this._against(gnss), at: this._monotonic() };
  }

  /** Saillogger's time (epoch ms), as an answer has just given it. */
  noteServer(ms) {
    if (isValidTime(ms)) this._server = this._against(ms);
  }

  /** The right time now, `ms`, against the system clock as it stands: { offset, zero }. */
  _against(ms) {
    const now = this._now();
    return { offset: ms - now, zero: now - this._monotonic() };
  }

  /** Whether the system clock has not been set since `noted` (_against()). */
  _stands(noted) {
    return Math.abs(this._now() - this._monotonic() - noted.zero) <= CORRECTION_THRESHOLD_MS;
  }

  /** How far the system clock is corrected now, in ms (0 when it is not). */
  correction() {
    const offset = this._offset();
    return Math.abs(offset) > CORRECTION_THRESHOLD_MS ? offset : 0;
  }

  /** The right time minus the system clock's, as far as is known. */
  _offset() {
    const { _server: server } = this._fallback || this;
    if (server && this._stands(server)) return server.offset;
    const g = this._gnss;
    if (g && this._monotonic() - g.at <= GNSS_CURRENT_MS && this._stands(g)) return g.offset;
    return this._fallback ? this._fallback._offset() : 0;
  }

  /** The time to report now, epoch ms, or null when there is none to trust. */
  wallNow() {
    return this.toWall(this._now());
  }

  /** A system-clock time (a Signal K timestamp) as the time to report, or null. */
  toWall(systemMs) {
    if (!Number.isFinite(systemMs)) return null;
    const t = Math.round(systemMs + this.correction());
    return isValidTime(t) ? t : null;
  }
}

function isValidTime(ms) {
  return Number.isFinite(ms) && ms >= CLOCK_FLOOR_MS && ms < CLOCK_CEILING_MS;
}

module.exports = { Clock, isValidTime, GNSS_CURRENT_MS, CORRECTION_THRESHOLD_MS };
