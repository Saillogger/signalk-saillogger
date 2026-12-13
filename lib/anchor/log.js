/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The watch's log, one directory per watch under anchor-watch/log/, for the
 * current watch and the one before it:
 *
 *   - events.ndjson: the watch's events, { seq, t, k, ... }, written as they
 *     happen; past LOG_MAX_BYTES it takes nothing more, after a last
 *     `log_full` line;
 *   - track-NNNNNN.ndjson: points, { i, t, ... }, in segments of
 *     SEGMENT_POINTS; the oldest segment is removed as each new one starts,
 *     and the track read back is its last TRACK_POINTS points.
 *
 * `t` is epoch ms, or null. Lines that do not parse are skipped, and a line
 * cut short is removed when the file is opened.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const LOG_DIR = 'log';
const EVENTS_FILE = 'events.ndjson';
const SEGMENT = /^track-(\d{6})\.ndjson$/;

const TRACK_HOURS = 72;
const POINT_MS = 60 * 1000;
const TRACK_POINTS = (TRACK_HOURS * 60 * 60 * 1000) / POINT_MS;
const SEGMENT_POINTS = 360;
const SEGMENTS_KEPT = Math.ceil(TRACK_POINTS / SEGMENT_POINTS) + 1;
const LOG_MAX_BYTES = 8 * 1024 * 1024;
const FULL_LINE_BYTES = 128;
const TRACK_SYNC_MS = 10 * 60 * 1000;
const QUEUE_MAX = 256;
const RETRY_MS = 10 * 1000;
const READ_CHUNK = 64 * 1024;

/** The count at the end of an alarm event's id, `<incident>.<n>`, or 0. */
function eventNumber(id) {
  const n = typeof id === 'string' ? Number(id.slice(id.lastIndexOf('.') + 1)) : NaN;
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function segmentName(k) {
  return `track-${String(k).padStart(6, '0')}.ndjson`;
}

function errorCode(err) {
  return (err && (err.code || err.message)) || 'error';
}

function writeAll(fd, text) {
  const buffer = Buffer.from(text, 'utf8');
  let written = 0;
  while (written < buffer.length) {
    const n = fs.writeSync(fd, buffer, written, buffer.length - written);
    if (!(n > 0)) throw Object.assign(new Error('the disk took nothing'), { code: 'EIO' });
    written += n;
  }
  return buffer.length;
}

function parseLine(bytes) {
  if (!bytes.length) return null;
  try {
    const value = JSON.parse(bytes.toString('utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch (err) {
    return null;
  }
}

/**
 * Reads `file` line by line, calling `onLine(object)` for each complete line
 * that parses, and removes a last line cut short. Returns the file's size
 * after that, or 0 when it does not exist.
 */
function scanLines(file, onLine) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch (err) {
    if (err.code === 'ENOENT') return 0;
    throw err;
  }
  let complete = 0; // bytes up to the end of the last complete line
  let size = 0;
  try {
    size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(READ_CHUNK);
    let carry = []; // the bytes read of a line not yet ended
    let offset = 0;
    while (offset < size) {
      const n = fs.readSync(fd, buffer, 0, Math.min(READ_CHUNK, size - offset), offset);
      if (n <= 0) break;
      offset += n;
      const chunk = buffer.subarray(0, n);
      let start = 0;
      for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, start)) {
        const line = carry.length ? Buffer.concat([...carry, chunk.subarray(start, end)]) : chunk.subarray(start, end);
        carry = [];
        complete += line.length + 1;
        start = end + 1;
        const value = parseLine(line);
        if (value) onLine(value);
      }
      if (start < n) carry.push(Buffer.from(chunk.subarray(start)));
    }
  } finally {
    fs.closeSync(fd);
  }
  if (complete < size) {
    try {
      fs.truncateSync(file, complete);
    } catch (err) {
      return size; // a file that cannot be written: left as it is
    }
  }
  return complete;
}

/** The lines of `file` that parse, or [] when it cannot be read. */
function readLines(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object') out.push(value);
    } catch (err) {
      // skipped
    }
  }
  return out;
}

class WatchLog {
  /**
   * @param {string} dir        anchor-watch/
   * @param {function} now      monotonic ms
   * @param {function} wall     the time to report, epoch ms, or null
   * @param {function} onError  (code) a write failed
   * @param {number} maxBytes    the most a watch's events file holds
   */
  constructor({ dir, now, wall, onError = () => {}, maxBytes = LOG_MAX_BYTES }) {
    this.root = path.join(dir, LOG_DIR);
    this._now = now;
    this._wall = wall;
    this._onError = onError;
    this._maxBytes = maxBytes;
    this.watchId = null;
    this._dir = null;
    this._eventsFd = null;
    this._eventsBytes = 0;
    this._trackFd = null;
    this._trackBytes = 0; // the open segment's size
    this._segment = null;
    this._seq = 0;
    this._queue = [];
    this._gap = null; // { from, to }: lines never written
    this._point = -1;
    this._syncedAt = 0;
    this._retryAt = -Infinity;
    this.full = false;
    this.failing = null; // why the last write failed, or null
  }

  /** The last seq given. */
  get seq() {
    return this._seq;
  }

  /**
   * Opens `watchId`'s log, new or on disk. Returns what it holds:
   * { lastSeq, lastT, open: [{ incident, kind, sounding }] }, the incidents
   * raised and not ended. Never throws: a log that cannot be opened keeps
   * its lines in memory and tries again.
   */
  open(watchId) {
    this.close();
    this.watchId = watchId;
    this._dir = path.join(this.root, watchId);
    this._seq = 0;
    this._point = -1;
    this._queue = [];
    this._gap = null;
    this.full = false;
    this.failing = null;
    this._eventsBytes = 0;
    this._trackBytes = 0;
    this._segment = null;
    const found = { lastSeq: 0, lastT: null, open: [] };
    try {
      fs.mkdirSync(this._dir, { recursive: true });
      this._scanEvents(found);
      this._scanTrack(found);
      this._eventsFd = fs.openSync(path.join(this._dir, EVENTS_FILE), 'a', 0o600);
      this._syncedAt = this._now();
    } catch (err) {
      this._failed(err);
    }
    this._seq = found.lastSeq;
    return found;
  }

  /** Removes every watch's log but the one open and `keep`'s. Never throws. */
  prune(keep = null) {
    let names = [];
    try {
      names = fs.readdirSync(this.root);
    } catch (err) {
      if (err.code !== 'ENOENT') this._onError(errorCode(err));
      return;
    }
    for (const name of names) {
      if (name === this.watchId || name === keep) continue;
      try {
        fs.rmSync(path.join(this.root, name), { recursive: true, force: true });
      } catch (err) {
        this._onError(errorCode(err));
      }
    }
  }

  _scanEvents(found) {
    const open = new Map();
    this._eventsBytes = scanLines(path.join(this._dir, EVENTS_FILE), (line) => {
      if (Number.isInteger(line.seq) && line.seq > found.lastSeq) found.lastSeq = line.seq;
      if (Number.isFinite(line.t) && (found.lastT === null || line.t > found.lastT)) found.lastT = line.t;
      if (line.k === 'log_full') this.full = true;
      if (line.k !== 'alarm' || typeof line.incident !== 'string') return;
      if (line.event === 'ended') open.delete(line.incident);
      else open.set(line.incident, { incident: line.incident, kind: line.kind, sounding: line.sounding, events: eventNumber(line.id) });
    });
    found.open = [...open.values()];
  }

  _scanTrack(found) {
    const segments = this._segments();
    for (const k of segments.slice(0, -SEGMENTS_KEPT)) fs.rmSync(path.join(this._dir, segmentName(k)), { force: true });
    const last = segments.slice(-SEGMENTS_KEPT).pop();
    if (last === undefined) return;
    this._trackBytes = scanLines(path.join(this._dir, segmentName(last)), (point) => {
      if (Number.isInteger(point.i) && point.i > this._point) this._point = point.i;
      if (Number.isFinite(point.t) && (found.lastT === null || point.t > found.lastT)) found.lastT = point.t;
    });
    if (this._point < last * SEGMENT_POINTS) this._point = last * SEGMENT_POINTS - 1;
    this._segment = last;
  }

  _segments(dir = this._dir) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      return [];
    }
    return names.map((name) => SEGMENT.exec(name)).filter(Boolean).map((m) => Number(m[1])).sort((a, b) => a - b);
  }

  /**
   * Gives `entry` its seq and time and queues it, unwritten: flush() writes
   * it. Returns the line, or null when the log takes nothing.
   */
  stage(entry) {
    if (this.watchId === null || this.full) return null;
    this._seq += 1;
    const line = { seq: this._seq, t: this._wall(), ...entry };
    this._queue.push(line);
    if (this._queue.length > QUEUE_MAX) {
      const lost = this._queue.shift();
      this._gap = { from: this._gap ? this._gap.from : lost.seq, to: lost.seq };
    }
    return line;
  }

  /** Appends `entry` now: its line, or null. */
  append(entry) {
    const line = this.stage(entry);
    if (line) this.flush();
    return line;
  }

  /**
   * Puts lines given seqs before (the latest change's, kept with it) back in
   * the queue when the log does not hold them yet.
   */
  restore(entries) {
    if (this.watchId === null || this.full) return;
    const missing = entries.filter((e) => e.seq > this._seq).sort((a, b) => a.seq - b.seq);
    for (const entry of missing) {
      if (entry.seq > this._seq + 1) this._gap = { from: this._gap ? this._gap.from : this._seq + 1, to: entry.seq - 1 };
      this._queue.push({ ...entry });
      this._seq = entry.seq;
    }
    if (missing.length) this.flush();
  }

  /** Writes the queued lines, in order, to disk. True when none is left. */
  flush({ force = true } = {}) {
    if (!this._queue.length) return true;
    if (!force && this._now() < this._retryAt) return false;
    if (this._eventsFd === null && !this._reopen()) return false;
    let text = '';
    const lines = [];
    for (const line of this._queue) {
      const out = this._gap && !lines.length ? { ...line, gap: this._gap } : line;
      const next = `${JSON.stringify(out)}\n`;
      if (this._eventsBytes + Buffer.byteLength(text) + Buffer.byteLength(next) > this._maxBytes - FULL_LINE_BYTES) break;
      text += next;
      lines.push(line);
    }
    if (text) {
      try {
        this._writeEvents(text);
      } catch (err) {
        this._failed(err);
        return false;
      }
      this._queue.splice(0, lines.length);
      this._gap = null;
      this.failing = null;
    }
    if (this._queue.length) {
      this._writeFull();
      return false;
    }
    return true;
  }

  _writeFull() {
    this._queue = [];
    this._seq += 1;
    try {
      this._writeEvents(`${JSON.stringify({ seq: this._seq, t: this._wall(), k: 'log_full' })}\n`);
    } catch (err) {
      this._failed(err);
    }
    this.full = true;
  }

  /**
   * Appends `text` to the events file and syncs it. When either fails, the
   * file is put back to its size before, and the error thrown.
   */
  _writeEvents(text) {
    const before = this._eventsBytes;
    try {
      const written = writeAll(this._eventsFd, text);
      fs.fsyncSync(this._eventsFd);
      this._eventsBytes = before + written;
    } catch (err) {
      try {
        fs.ftruncateSync(this._eventsFd, before);
      } catch (truncateErr) {
        this._closeEvents(); // opened again, at its size then, by the next flush
      }
      throw err;
    }
  }

  _closeEvents() {
    if (this._eventsFd === null) return;
    try {
      fs.closeSync(this._eventsFd);
    } catch (err) {
      // closed anyway
    }
    this._eventsFd = null;
  }

  _reopen() {
    try {
      fs.mkdirSync(this._dir, { recursive: true });
      const file = path.join(this._dir, EVENTS_FILE);
      scanLines(file, () => {}); // removes a last line cut short
      this._eventsFd = fs.openSync(file, 'a', 0o600);
      this._eventsBytes = fs.fstatSync(this._eventsFd).size;
      return true;
    } catch (err) {
      this._failed(err);
      return false;
    }
  }

  _failed(err) {
    this.failing = errorCode(err);
    this._retryAt = this._now() + RETRY_MS;
    this._onError(this.failing);
  }

  /** Appends a track point: written now, on disk within TRACK_SYNC_MS. */
  point(fields) {
    if (this.watchId === null) return false;
    const i = this._point + 1;
    const k = Math.floor(i / SEGMENT_POINTS);
    const text = `${JSON.stringify({ i, t: this._wall(), ...fields })}\n`;
    try {
      if (k !== this._segment || this._trackFd === null) this._openSegment(k);
      this._trackBytes += writeAll(this._trackFd, text);
    } catch (err) {
      if (this._trackFd !== null) {
        try {
          fs.ftruncateSync(this._trackFd, this._trackBytes);
        } catch (truncateErr) {
          // the next open removes a line cut short
        }
      }
      this._failed(err);
      return false;
    }
    this._point = i;
    if (this._now() - this._syncedAt >= TRACK_SYNC_MS) this.sync();
    return true;
  }

  _openSegment(k) {
    if (k !== this._segment) {
      this._closeTrack();
      this._trackBytes = 0;
      this._segment = k;
      for (const old of this._segments()) {
        if (old <= k - SEGMENTS_KEPT) fs.rmSync(path.join(this._dir, segmentName(old)), { force: true });
      }
    }
    fs.mkdirSync(this._dir, { recursive: true });
    this._trackFd = fs.openSync(path.join(this._dir, segmentName(k)), 'a', 0o600);
    this._trackBytes = fs.fstatSync(this._trackFd).size;
  }

  /** The track on disk now. */
  sync() {
    this._syncedAt = this._now();
    if (this._trackFd === null) return;
    try {
      fs.fsyncSync(this._trackFd);
    } catch (err) {
      this._failed(err);
    }
  }

  _closeTrack() {
    if (this._trackFd === null) return;
    try {
      fs.fsyncSync(this._trackFd);
    } catch (err) {
      // closed anyway
    }
    try {
      fs.closeSync(this._trackFd);
    } catch (err) {
      // closed anyway
    }
    this._trackFd = null;
  }

  /** Writes what it can, and lets go of the files. */
  close() {
    if (this.watchId !== null) this.flush();
    this._closeTrack();
    this._closeEvents();
    this.watchId = null;
  }

  /** The events of `watchId` (default: the one open) from `fromSeq`. */
  readEvents({ watchId = this.watchId, fromSeq = 0 } = {}) {
    if (!watchId) return [];
    return readLines(path.join(this.root, watchId, EVENTS_FILE)).filter((e) => Number.isInteger(e.seq) && e.seq >= fromSeq);
  }

  /** The track of `watchId` (default: the one open): its last TRACK_POINTS points, in order. */
  readTrack({ watchId = this.watchId } = {}) {
    if (!watchId) return [];
    const dir = path.join(this.root, watchId);
    const points = [];
    for (const k of this._segments(dir)) points.push(...readLines(path.join(dir, segmentName(k))).filter((p) => Number.isInteger(p.i)));
    return points.slice(-TRACK_POINTS);
  }
}

/** A log held in memory, for a watch whose files cannot be used. */
class MemoryLog {
  constructor({ wall = () => null } = {}) {
    this._wall = wall;
    this.watches = new Map(); // watchId -> { events, track, points }
    this.watchId = null;
    this.full = false;
    this.failing = null;
    this._seq = 0;
  }

  get seq() {
    return this._seq;
  }

  open(watchId) {
    if (!this.watches.has(watchId)) this.watches.set(watchId, { events: [], track: [], points: 0 });
    this.watchId = watchId;
    const { events } = this.watches.get(watchId);
    const open = new Map();
    let lastT = null;
    for (const e of events) {
      if (Number.isFinite(e.t) && (lastT === null || e.t > lastT)) lastT = e.t;
      if (e.k !== 'alarm') continue;
      if (e.event === 'ended') open.delete(e.incident);
      else open.set(e.incident, { incident: e.incident, kind: e.kind, sounding: e.sounding, events: eventNumber(e.id) });
    }
    this._seq = events.length ? events[events.length - 1].seq : 0;
    return { lastSeq: this._seq, lastT, open: [...open.values()] };
  }

  prune(keep = null) {
    for (const id of [...this.watches.keys()]) if (id !== keep && id !== this.watchId) this.watches.delete(id);
  }

  stage(entry) {
    if (this.watchId === null) return null;
    this._seq += 1;
    const line = { seq: this._seq, t: this._wall(), ...entry };
    this.watches.get(this.watchId).events.push(line);
    return line;
  }

  append(entry) {
    return this.stage(entry);
  }

  restore(entries) {
    if (this.watchId === null) return;
    for (const entry of entries.filter((e) => e.seq > this._seq).sort((a, b) => a.seq - b.seq)) {
      this.watches.get(this.watchId).events.push({ ...entry });
      this._seq = entry.seq;
    }
  }

  flush() {
    return true;
  }

  point(fields) {
    if (this.watchId === null) return false;
    const w = this.watches.get(this.watchId);
    w.track.push({ i: w.points, t: this._wall(), ...fields });
    w.points += 1;
    if (w.track.length > TRACK_POINTS) w.track.shift();
    return true;
  }

  sync() {}

  close() {
    this.watchId = null;
  }

  readEvents({ watchId = this.watchId, fromSeq = 0 } = {}) {
    const w = this.watches.get(watchId);
    return w ? w.events.filter((e) => e.seq >= fromSeq) : [];
  }

  readTrack({ watchId = this.watchId } = {}) {
    const w = this.watches.get(watchId);
    return w ? w.track.slice(-TRACK_POINTS) : [];
  }
}

module.exports = {
  WatchLog,
  MemoryLog,
  TRACK_HOURS,
  TRACK_POINTS,
  POINT_MS,
  SEGMENT_POINTS,
  SEGMENTS_KEPT,
  LOG_MAX_BYTES,
  TRACK_SYNC_MS,
  READ_CHUNK,
  LOG_DIR,
  EVENTS_FILE,
};
