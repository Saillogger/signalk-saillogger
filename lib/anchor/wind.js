/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The true wind, as the state tells it: the wind as it blows, not as she
 * feels it while she moves. Its speed and where it comes from, each the
 * mean of its readings in the last 10 s, so that they hold steady; and its
 * highest single reading in the last hour, as Saillogger's "1h max": the
 * strongest gust.
 *
 * Each reading is taken as a Signal K update of the wind arrives, once its
 * values are all in (watch.js), not only at each tick:
 *   - Of its speed: Signal K's true wind speed; else, with none under 10 s
 *     old, the speed worked out from the apparent wind, as each update of
 *     it arrives, with her speed over ground, from a reading under 10 s
 *     old, else 0, taken along her bow.
 *   - Of where it comes from: Signal K's true wind direction; else, with
 *     none under 10 s old, her heading then, turned by the true wind's
 *     angle off her bow, worked out from the apparent wind the same way.
 *     None while its speed then is 0, nor from an apparent wind worked out
 *     as still: a still wind comes from nowhere.
 * The apparent wind's speed and angle each count from a reading under 10 s
 * old.
 *
 * Its age is the wind instrument's: since the latest value of Signal K's
 * true wind or of the apparent wind, whether or not it made a reading.
 *
 * Kept in memory only, and as little of it however often readings arrive:
 * the sums and highest speed of each second, for the last 10 s, the
 * highest speed of each minute, for the last hour, and when the latest
 * value arrived. The mean of where it comes from is of the readings'
 * directions alone, not weighted by their speeds: the direction of the sum
 * of their unit vectors, and none when they cancel.
 *
 * A value replayed at subscription has no age: it is never fresh, so it is
 * never a reading. Speeds in m/s; angles in radians, true ones clockwise
 * from north, the apparent wind's off her bow, positive to starboard, as
 * Signal K has them. Times are monotonic milliseconds.
 */

'use strict';

const geo = require('./geo');

const SPEED_TRUE = 'environment.wind.speedTrue';
const DIRECTION_TRUE = 'environment.wind.directionTrue';
const SPEED_APPARENT = 'environment.wind.speedApparent';
const ANGLE_APPARENT = 'environment.wind.angleApparent';
const SPEED_OVER_GROUND = 'navigation.speedOverGround';

// What the true wind is worked out from, followed by the readings (fixes.js).
const WIND_PATHS = Object.freeze([SPEED_TRUE, DIRECTION_TRUE, SPEED_APPARENT, ANGLE_APPARENT, SPEED_OVER_GROUND]);
// An update with one of these may bring a reading of the wind; her speed over ground alone brings none.
const HEARD_PATHS = new Set([SPEED_TRUE, DIRECTION_TRUE, SPEED_APPARENT, ANGLE_APPARENT]);
const FRESH_MS = 10 * 1000; // a reading counts while it is at most this old
const SECOND_MS = 1000;
const SECONDS_KEPT = 10; // the sums of each of the last 10 seconds: the means'
const MINUTE_MS = 60 * 1000;
const MINUTES_KEPT = 60; // the highest of each of the last 60 minutes: the last hour
const CANCELLED = 1e-9; // unit vectors whose mean is shorter than this cancel: no direction

/**
 * The last of `buckets`, the oldest first, when it is of `key`; else a new
 * one, `make(key)`, put last, and those of keys `kept` or more before
 * `key` forgotten.
 */
function bucketOf(buckets, key, kept, make) {
  const last = buckets[buckets.length - 1];
  if (last && last.key === key) return last;
  const made = make(key);
  buckets.push(made);
  while (buckets[0].key <= key - kept) buckets.shift();
  return made;
}

/** Those of `buckets` of `key` and the `kept` - 1 keys before it. */
function within(buckets, key, kept) {
  return buckets.filter((b) => b.key > key - kept);
}

class Wind {
  /**
   * @param {Readings} readings  Signal K's readings, with their ages (fixes.js)
   * @param {function} heading   () => her heading now, radians true, or null: what turns the apparent wind true
   */
  constructor({ readings, heading = () => null }) {
    this.readings = readings;
    this.heading = heading;
    this._seconds = []; // { key, speed, speeds, top, cos, sin, directions }: the sums and highest speed of each second with a reading, the oldest first
    this._minutes = []; // { key, max }: the highest speed of each minute with one, the oldest first
    this.heardAt = null; // when the latest value of the true or apparent wind arrived; null before any
  }

  /** The value of `path` from a reading at most 10 s old, or null. */
  _fresh(path) {
    const r = this.readings.get(path);
    return r && r.age !== null && r.age <= FRESH_MS ? r.value : null;
  }

  /**
   * The true wind worked out from the apparent wind and her speed over
   * ground, taken along her bow: { speed, angle }, the angle off her bow,
   * positive to starboard; or null without a fresh apparent wind.
   */
  _fromApparent() {
    const speed = this._fresh(SPEED_APPARENT);
    const angle = this._fresh(ANGLE_APPARENT);
    if (speed === null || angle === null || speed < 0) return null;
    const ahead = speed * Math.cos(angle) - (this._fresh(SPEED_OVER_GROUND) ?? 0);
    const abeam = speed * Math.sin(angle);
    return { speed: Math.hypot(ahead, abeam), angle: Math.atan2(abeam, ahead) };
  }

  /**
   * The readings an update of `paths` brings, its values all in: { speed,
   * direction }, m/s and radians true, each null when it brings none. Each
   * from Signal K's true wind while it has one under 10 s old, so the
   * apparent wind's updates then bring none of it; else from the apparent
   * wind's.
   */
  _readingsIn(paths) {
    const has = (path) => paths.includes(path);
    const apparent = has(SPEED_APPARENT) || has(ANGLE_APPARENT);
    const worked = this._fromApparent();
    const speedTrue = this._fresh(SPEED_TRUE);
    const signalK = speedTrue !== null && speedTrue >= 0; // its speed Signal K's, not the apparent wind's
    const speedThen = signalK ? speedTrue : worked ? worked.speed : null;
    const speed = (signalK ? has(SPEED_TRUE) : apparent) ? speedThen : null;
    if (speedThen === 0) return { speed, direction: null }; // a still wind comes from nowhere
    const directionTrue = this._fresh(DIRECTION_TRUE);
    if (directionTrue !== null) return { speed, direction: has(DIRECTION_TRUE) ? directionTrue : null };
    const heading = apparent && worked && worked.speed > 0 ? this.heading() : null;
    return { speed, direction: heading === null ? null : heading + worked.angle };
  }

  /**
   * The paths of a Signal K update the readings took, its values all in,
   * at `now`, not replayed: the readings of the wind it brings, kept toward
   * the means and the highest; with a value of the wind, the wind's age
   * counts from now. Signal K hands each value of an update over on its own
   * (watch.js), so its speed is heard with its own angle.
   */
  heard(paths, now) {
    if (!paths.some((path) => HEARD_PATHS.has(path))) return;
    if (paths.some((path) => HEARD_PATHS.has(path) && this._fresh(path) !== null)) this.heardAt = now;
    const { speed, direction } = this._readingsIn(paths);
    if (speed === null && direction === null) return;
    const sums = bucketOf(this._seconds, Math.floor(now / SECOND_MS), SECONDS_KEPT,
      (key) => ({ key, speed: 0, speeds: 0, top: -Infinity, cos: 0, sin: 0, directions: 0 }));
    if (speed !== null) {
      sums.speed += speed;
      sums.speeds += 1;
      sums.top = Math.max(sums.top, speed);
      const minute = bucketOf(this._minutes, Math.floor(now / MINUTE_MS), MINUTES_KEPT, (key) => ({ key, max: speed }));
      minute.max = Math.max(minute.max, speed);
    }
    if (direction !== null) {
      sums.cos += Math.cos(direction);
      sums.sin += Math.sin(direction);
      sums.directions += 1;
    }
  }

  /** The sums of the last 10 s at `now`: of the second now and the 9 before it, so never of a reading 10 s old. */
  _recent(now) {
    return within(this._seconds, Math.floor(now / SECOND_MS), SECONDS_KEPT);
  }

  /**
   * Its speed at `now`, m/s: the mean of its readings in the last 10 s, and
   * never above the highest of them, as floating point can put the mean of
   * readings all the same a hair above them; null with none.
   */
  speed(now) {
    let sum = 0;
    let count = 0;
    let top = -Infinity;
    for (const s of this._recent(now)) {
      sum += s.speed;
      count += s.speeds;
      top = Math.max(top, s.top);
    }
    return count > 0 ? Math.min(sum / count, top) : null;
  }

  /**
   * Where it comes from at `now`, radians true: the mean of its readings in
   * the last 10 s, the direction of the sum of their unit vectors; null
   * with none, or when they cancel.
   */
  direction(now) {
    let cos = 0;
    let sin = 0;
    let count = 0;
    for (const s of this._recent(now)) {
      cos += s.cos;
      sin += s.sin;
      count += s.directions;
    }
    if (count === 0 || Math.hypot(cos, sin) < CANCELLED * count) return null;
    return geo.wrapAngle(Math.atan2(sin, cos));
  }

  /**
   * Its highest single reading at `now`, m/s: of those of the minute now and
   * the 59 before it, so never one an hour old; null with none. Never under
   * its speed, which is never above the readings it is the mean of.
   */
  max(now) {
    let max = null;
    for (const m of within(this._minutes, Math.floor(now / MINUTE_MS), MINUTES_KEPT)) {
      if (max === null || m.max > max) max = m.max;
    }
    return max;
  }
}

module.exports = { Wind, WIND_PATHS, HEARD_PATHS };
