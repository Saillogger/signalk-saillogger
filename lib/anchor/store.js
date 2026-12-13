/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * anchor-watch/state.json: the watch, with the furthest the boat has been
 * from the anchor, and the boat's settings, written whole.
 *
 * A file that cannot be read, whose watch cannot be used, or from a newer
 * version, is set aside as state.json.corrupt.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { writeJsonAtomic } = require('../store/atomic-file');
const geo = require('./geo');
const { loadSettings, RADIUS } = require('./settings');

const STATE_FILE = 'state.json';
const CORRUPT_SUFFIX = '.corrupt';
const VERSION = 1;
const PLACEMENTS = new Set(['bow', 'antenna', 'chart']);
const WATCH_ID = /^[A-Za-z0-9-]{1,64}$/;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function time(value) {
  return geo.isFiniteNumber(value) ? value : null;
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
  let furthest = null;
  if (isObject(w.furthest) && geo.isFiniteNumber(w.furthest.distance) && w.furthest.distance >= 0) {
    furthest = { distance: w.furthest.distance, at: time(w.furthest.at) };
  }
  return {
    watchId: w.watchId,
    revision: w.revision,
    anchor,
    placed: PLACEMENTS.has(w.placed) ? w.placed : 'chart',
    radius: w.radius,
    droppedAt: time(w.droppedAt),
    changedAt: time(w.changedAt),
    by: isObject(w.by) ? w.by : null,
    furthest,
  };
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
   * file. Throws when it cannot be read or used, or is from a newer version.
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
