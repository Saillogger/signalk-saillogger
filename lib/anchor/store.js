/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * anchor-watch/state.json: the watch, { watchId, revision, anchor, radius,
 * furthest, furthestAt }, with the furthest the boat has been from the
 * anchor since its latest move, in metres, and when it last grew, as a time
 * of day by the system clock (epoch ms), and the boat's settings, written
 * whole. A watch saved without that time, or with one that is not a time,
 * has none.
 *
 * A file whose contents cannot be used, or from a newer version, is set
 * aside as state.json.corrupt; one the disk does not give stays as it is.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { writeJsonAtomic } = require('../store/atomic-file');
const { isValidTime } = require('../clock');
const geo = require('./geo');
const { loadSettings, RADIUS } = require('./settings');

const STATE_FILE = 'state.json';
const CORRUPT_SUFFIX = '.corrupt';
const VERSION = 1;
const WATCH_ID = /^[A-Za-z0-9_-]{1,64}$/;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function point(value) {
  return isObject(value) ? geo.position(value.lat, value.lon) : null;
}

/** A watch read back, or undefined when it cannot be one. */
function parseWatch(w) {
  if (w === null || w === undefined) return null;
  if (!isObject(w) || typeof w.watchId !== 'string' || !WATCH_ID.test(w.watchId)) return undefined;
  if (!Number.isInteger(w.revision) || w.revision < 1) return undefined;
  const anchor = point(w.anchor);
  if (!anchor || !geo.isFiniteNumber(w.radius) || w.radius < RADIUS[0] || w.radius > RADIUS[1]) return undefined;
  const furthest = geo.isFiniteNumber(w.furthest) && w.furthest >= 0 ? w.furthest : null;
  const furthestAt = furthest !== null && isValidTime(w.furthestAt) ? w.furthestAt : null;
  return { watchId: w.watchId, revision: w.revision, anchor, radius: w.radius, furthest, furthestAt };
}

/** state.json's contents checked: { watch, settings }, or null when it is not a state. */
function parseState(data) {
  if (!isObject(data)) return null;
  const watch = parseWatch(data.watch);
  if (watch === undefined) return null;
  return { watch, settings: loadSettings(data.settings) };
}

class StateStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, STATE_FILE);
  }

  /**
   * What state.json holds, { watch, settings }, or null when there is no
   * file. Throws when it cannot be read, with the disk's error and its code;
   * when it cannot be used, or is from a newer version, with one that has none.
   */
  load() {
    let text;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
    const raw = JSON.parse(text);
    if (!isObject(raw) || !Number.isInteger(raw.v) || raw.v < 1) throw new Error('not an anchor watch');
    if (raw.v > VERSION) throw new Error(`saved by a newer version (v${raw.v})`);
    const data = parseState(raw);
    if (!data) throw new Error('not an anchor watch that can be used');
    return data;
  }

  /** Keeps the file as it is under another name, out of the way. */
  setAside() {
    fs.renameSync(this.file, `${this.file}${CORRUPT_SUFFIX}`);
  }

  /** Writes `data` whole, or throws. */
  save(data) {
    writeJsonAtomic(this.file, { v: VERSION, ...data }, { fsync: true, mode: 0o600 });
  }
}

/** Whether `dir`'s state.json holds a watch; false when it cannot be read. */
function armedOnDisk(dir) {
  try {
    const data = new StateStore(dir).load();
    return data !== null && data.watch !== null;
  } catch (err) {
    return false;
  }
}

module.exports = { StateStore, armedOnDisk, STATE_FILE };
