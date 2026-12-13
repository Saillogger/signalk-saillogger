/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * anchor-watch/state.json: the watch, the boat's settings, the results of
 * recent commands and the log lines of the latest change, written whole.
 *
 * A file that cannot be read, or whose watch cannot be used, is kept as
 * state.json.corrupt. A file from a newer version is neither read nor
 * written.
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
const PLACEMENTS = new Set(['bow', 'antenna', 'chart', 'coordinates', 'back', 'relative']);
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

function watchId(value) {
  return typeof value === 'string' && WATCH_ID.test(value) ? value : null;
}

/** A watch read back, or undefined when it cannot be one. */
function parseWatch(w) {
  if (w === null || w === undefined) return null;
  if (!isObject(w) || watchId(w.watchId) === null) return undefined;
  if (!Number.isInteger(w.revision) || w.revision < 1) return undefined;
  const anchor = point(w.anchor);
  if (!anchor || !geo.isFiniteNumber(w.radius) || w.radius < RADIUS[0] || w.radius > RADIUS[1]) return undefined;
  let furthest = null;
  if (isObject(w.furthest) && geo.isFiniteNumber(w.furthest.distance) && w.furthest.distance >= 0) {
    furthest = { distance: w.furthest.distance, position: point(w.furthest.position), at: time(w.furthest.at) };
  }
  return {
    watchId: w.watchId,
    revision: w.revision,
    anchor,
    placed: PLACEMENTS.has(w.placed) ? w.placed : 'coordinates',
    radius: w.radius,
    droppedAt: time(w.droppedAt),
    changedAt: time(w.changedAt),
    by: isObject(w.by) ? w.by : null,
    furthest,
  };
}

/** The results kept: [[id, result]], or [id, result, false] for one not saved when it was made; the valid ones. */
function parseResults(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((entry) => Array.isArray(entry) && typeof entry[0] === 'string' && isObject(entry[1])
    && (entry[1].status === 'applied' || entry[1].status === 'failed'))
    .map(([id, result, saved]) => (saved === false ? [id, result, false] : [id, result]));
}

/** The log lines of the latest change: { watchId, entries }, or null. */
function parseLines(lines) {
  if (!isObject(lines) || watchId(lines.watchId) === null || !Array.isArray(lines.entries)) return null;
  const entries = lines.entries.filter((e) => isObject(e) && Number.isInteger(e.seq) && e.seq > 0 && typeof e.k === 'string');
  return entries.length ? { watchId: lines.watchId, entries } : null;
}

function parseRecovery(r) {
  if (!isObject(r)) return null;
  const recovery = { since: time(r.since), notice: r.notice === true, cutoff: r.cutoff === true };
  return recovery.notice || recovery.cutoff ? recovery : null;
}

/** state.json's contents checked: the data, or null when it is not a state. */
function parseState(data) {
  if (!isObject(data)) return null;
  const watch = parseWatch(data.watch);
  if (watch === undefined) return null;
  return {
    watch,
    lastWatchId: watchId(data.lastWatchId),
    settings: loadSettings(data.settings),
    results: parseResults(data.results),
    lines: parseLines(data.lines),
    recovery: parseRecovery(data.recovery),
  };
}

class StateStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, STATE_FILE);
  }

  /**
   * { status: 'missing' } | { status: 'ok', data } | { status: 'corrupt' }
   * | { status: 'newer', v }. Throws when the file cannot be read at all.
   */
  load() {
    let text;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return { status: 'missing' };
      throw err;
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      return { status: 'corrupt' };
    }
    if (!isObject(raw) || !Number.isInteger(raw.v) || raw.v < 1) return { status: 'corrupt' };
    if (raw.v > VERSION) return { status: 'newer', v: raw.v };
    const data = parseState(raw);
    return data ? { status: 'ok', data } : { status: 'corrupt' };
  }

  /** Keeps the file as it is under another name, out of the way. */
  setAside() {
    fs.renameSync(this.file, `${this.file}${CORRUPT_SUFFIX}`);
  }

  /** Whether a file set aside is kept. */
  setAsideKept() {
    return fs.existsSync(`${this.file}${CORRUPT_SUFFIX}`);
  }

  /** Writes `data` whole, or throws. */
  save(data) {
    writeJsonAtomic(this.file, { v: VERSION, ...data }, { fsync: true, mode: 0o600 });
  }
}

/** A store held in memory, for a watch whose files cannot be used. */
class MemoryStateStore {
  constructor(initial = null) {
    this.data = initial;
    this.saves = 0;
    this.failure = null; // when set, save() throws it
  }

  load() {
    return this.data ? { status: 'ok', data: parseState(JSON.parse(JSON.stringify(this.data))) } : { status: 'missing' };
  }

  setAside() {}

  setAsideKept() {
    return false;
  }

  save(data) {
    if (this.failure) throw this.failure;
    this.data = JSON.parse(JSON.stringify(data));
    this.saves += 1;
  }
}

/** Whether `dir`'s state.json holds a watch; false when it cannot be read. */
function armedOnDisk(dir) {
  try {
    const loaded = new StateStore(dir).load();
    return loaded.status === 'ok' && loaded.data.watch !== null;
  } catch (err) {
    return false;
  }
}

module.exports = { StateStore, MemoryStateStore, parseState, armedOnDisk, STATE_FILE, VERSION };
