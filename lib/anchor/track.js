/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The boat's track: where the boat has been over the last 24 hours, for
 * Anchor Alarm by Saillogger to show. At each tick, with or without a watch
 * on, the latest usable fix of the receiver followed is taken as a point
 * when it is at least 10 s after the last fix taken, so a fix is never
 * taken twice; while no fix is usable, none is taken, and the track has a
 * gap. A point is dropped once it is 24 hours old, and the oldest when there
 * are more than 8,640. Kept in memory only: a restart starts it again.
 *
 * Times are monotonic milliseconds.
 */

'use strict';

const EVERY_MS = 10 * 1000; // at most one point this often
const KEEP_MS = 24 * 60 * 60 * 1000; // a point is dropped once it is this old
const MAX_POINTS = 8640; // a day of points, 10 s apart

class Track {
  constructor() {
    this._points = []; // { at, lat, lon }, the oldest first
    this._lastAt = -Infinity; // when the latest fix taken was, kept after its point is dropped
  }

  /** At a tick, `now`: `fix` (fixes.js), the latest usable fix or null, taken at least EVERY_MS after the last. */
  add(now, fix) {
    if (fix && fix.at - this._lastAt >= EVERY_MS) {
      this._points.push({ at: fix.at, lat: fix.position.lat, lon: fix.position.lon });
      this._lastAt = fix.at;
      if (this._points.length > MAX_POINTS) this._points.shift();
    }
    this._drop(now);
  }

  /** The points at `now`, the oldest first: [{ at, lat, lon }]. */
  points(now) {
    this._drop(now);
    return [...this._points];
  }

  /** Drops the points KEEP_MS old or older. */
  _drop(now) {
    let old = 0;
    while (old < this._points.length && now - this._points[old].at >= KEEP_MS) old += 1;
    if (old > 0) this._points.splice(0, old);
  }
}

module.exports = { Track, EVERY_MS, KEEP_MS, MAX_POINTS };
