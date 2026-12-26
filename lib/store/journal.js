/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The samples waiting for Saillogger, on disk, oldest first.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { writeJsonAtomic, readJson } = require('./atomic-file');
const { JOURNAL_MAX_BYTES, JOURNAL_SEGMENT_BYTES } = require('../constants');

const SEGMENT_NAME = /^(\d{10})\.ndjson$/;
const NEWLINE = 0x0a;
const READ_CHUNK = 64 * 1024;

function segmentName(n) {
  return `${String(n).padStart(10, '0')}.ndjson`;
}

function compareCursor(a, b) {
  return a.segment !== b.segment ? a.segment - b.segment : a.offset - b.offset;
}

// Only a segment that is no longer there has vanished. One that cannot be
// reached for now (no permission) is still the boat's track, waiting.
function vanished(err) {
  return Boolean(err) && (err.code === 'ENOENT' || err.code === 'ENOTDIR');
}

class Journal {
  constructor(dir, { maxBytes = JOURNAL_MAX_BYTES, segmentBytes = JOURNAL_SEGMENT_BYTES, fsync = true, onError = () => {} } = {}) {
    this.dir = dir;
    this.maxBytes = maxBytes;
    this.segmentBytes = segmentBytes;
    this.fsync = fsync;
    this.persistent = true;
    // Bookkeeping that could not be written (a read-only or full disk): the
    // journal carries on in memory, and the disk catches up later.
    this._onError = onError;
    this._sealedHead = false; // the newest segment could not be repaired: append to a new one
    this._segments = []; // segment numbers on disk, oldest first
    this._sizes = new Map(); // segment -> bytes
    this._tail = { segment: 1, offset: 0 };
    this._count = 0;
    this._bytes = 0;
    this._evicted = 0;
    this._generation = 0; // bumps whenever eviction moves the tail
    this._opened = false;
  }

  /** Samples waiting. */
  get count() {
    return this._count;
  }

  /** Bytes they take on disk. */
  get bytes() {
    return this._bytes;
  }

  /** Samples evicted for room since the journal was opened. */
  get evicted() {
    return this._evicted;
  }

  open() {
    fs.mkdirSync(this.dir, { recursive: true });
    this._segments = fs
      .readdirSync(this.dir)
      .map((name) => SEGMENT_NAME.exec(name))
      .filter(Boolean)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
    for (const segment of this._segments) {
      this._sizes.set(segment, fs.statSync(this._file(segment)).size);
    }

    const saved = readJson(this._tailFile());
    const valid =
      saved && Number.isSafeInteger(saved.segment) && saved.segment > 0 &&
      Number.isSafeInteger(saved.offset) && saved.offset >= 0;
    this._tail = valid ? { segment: saved.segment, offset: saved.offset } : null;

    if (this._segments.length === 0) {
      const next = this._tail ? this._tail.segment + 1 : 1;
      this._tail = { segment: next, offset: 0 };
    } else {
      if (!this._tail || this._tail.segment < this._segments[0]) {
        // No tail, or one naming a segment already deleted: from the oldest.
        this._tail = { segment: this._segments[0], offset: 0 };
      } else if (!this._sizes.has(this._tail.segment)) {
        const next = this._segments.find((s) => s > this._tail.segment);
        this._tail = next === undefined
          ? { segment: this._head() + 1, offset: 0 }
          : { segment: next, offset: 0 };
      }
      const size = this._sizes.get(this._tail.segment);
      if (size !== undefined && this._tail.offset > size) this._tail.offset = size;
      // Segments wholly before the tail were sent; their deletion may not
      // have happened before a restart.
      for (const segment of this._segments.filter((s) => s < this._tail.segment)) {
        this._delete(segment);
      }
      this._repairHead();
    }
    this._recount();
    this._opened = true;
    return this;
  }

  /** Stores one sample durably. */
  append(sample) {
    this.appendMany([sample]);
  }

  /**
   * Stores samples in order. If a segment write fails, the error's `stored`
   * is how many were stored; the rest are the caller's.
   */
  appendMany(samples) {
    this._assertOpen();
    if (samples.length === 0) return;
    // Plan which segment each line goes to, write, and only then count them.
    // A segment number the journal does not know, but the disk has, is
    // skipped: a file is never written over.
    const writes = new Map(); // segment -> [Buffer]
    const sizes = new Map();
    let head = this._segments.length ? this._head() : this._tail.segment;
    if (this._sealedHead && this._sizes.has(head)) head += 1;
    head = this._free(head);
    let size = this._sizes.get(head) || 0;
    for (const sample of samples) {
      const line = Buffer.from(`${JSON.stringify(sample)}\n`, 'utf8');
      if (size > 0 && size + line.length > this.segmentBytes) {
        head = this._free(head + 1);
        size = 0;
      }
      if (!writes.has(head)) writes.set(head, []);
      writes.get(head).push(line);
      size += line.length;
      sizes.set(head, size);
    }
    let stored = 0;
    let current = null; // the segment being written: { segment, base, created }
    try {
      for (const [segment, lines] of writes) {
        const known = this._sizes.has(segment);
        // A new segment is created, never opened over an existing file.
        const fd = fs.openSync(this._file(segment), known ? 'a' : 'wx');
        current = { segment, base: known ? this._sizes.get(segment) : 0, created: !known };
        if (!known) {
          this._segments.push(segment);
          this._sizes.set(segment, 0);
        }
        try {
          const data = Buffer.concat(lines);
          let written = 0;
          while (written < data.length) {
            // write(2) may take less than it is given.
            const n = fs.writeSync(fd, data, written, data.length - written);
            if (!(n > 0)) throw Object.assign(new Error('the disk took nothing'), { code: 'EIO' });
            written += n;
          }
          if (this.fsync) fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        this._sizes.set(segment, sizes.get(segment));
        stored += lines.length;
        current = null;
      }
    } catch (err) {
      this._rollBack(current, stored);
      if (stored > 0) {
        // The segments written whole may take the journal past its size: the
        // oldest give way, as after any append.
        try {
          this._makeRoom();
        } catch (roomErr) {
          this._onError(roomErr);
        }
      }
      err.stored = stored;
      throw err;
    }
    this._sealedHead = false;
    let count = 0;
    let bytes = 0;
    for (const lines of writes.values()) {
      count += lines.length;
      for (const line of lines) bytes += line.length;
    }
    this._count += count;
    this._bytes += bytes;
    this._makeRoom();
  }

  /**
   * The oldest samples, up to `limit`, without removing them. A line that
   * cannot be read back is skipped but counted in the batch, so acknowledging
   * the batch drops it too.
   */
  peek(limit) {
    this._assertOpen();
    this._forgetVanished();
    const batch = { samples: [], lines: 0, bytes: 0, skipped: 0, end: { ...this._tail }, generation: this._generation };
    for (const segment of this._segments) {
      if (segment < this._tail.segment) continue;
      if (batch.samples.length >= limit) break;
      const start = segment === this._tail.segment ? this._tail.offset : 0;
      const buffer = this._read(segment, start);
      let lineStart = 0;
      for (let i = 0; i < buffer.length && batch.samples.length < limit; i++) {
        if (buffer[i] !== NEWLINE) continue;
        const line = buffer.subarray(lineStart, i);
        let sample;
        try {
          sample = JSON.parse(line.toString('utf8'));
        } catch (err) {
          sample = undefined;
        }
        if (sample && typeof sample === 'object' && !Array.isArray(sample)) {
          batch.samples.push(sample);
        } else {
          batch.skipped += 1;
        }
        batch.lines += 1;
        batch.bytes += i + 1 - lineStart;
        lineStart = i + 1;
        batch.end = { segment, offset: start + lineStart };
      }
    }
    if (batch.lines === 0 && this._count > 0) {
      // The count says something waits, the files say nothing does: the
      // files are right.
      this._resync();
    }
    return batch;
  }

  /** Saillogger has the batch: it no longer waits. */
  ack(batch) {
    this._assertOpen();
    if (!batch || batch.lines === 0) return;
    if (compareCursor(batch.end, this._tail) <= 0) return; // evicted meanwhile
    const evictedMeanwhile = batch.generation !== this._generation;
    this._tail = { ...batch.end };
    // A tail at the end of a segment that is not the newest moves on.
    while (
      this._tail.segment !== this._head() &&
      this._tail.offset >= (this._sizes.get(this._tail.segment) || 0)
    ) {
      const next = this._segments.find((s) => s > this._tail.segment);
      this._tail = { segment: next, offset: 0 };
    }
    if (evictedMeanwhile) {
      this._recount();
    } else {
      this._count -= batch.lines;
      this._bytes -= batch.bytes;
    }
    // The state above is complete; the disk follows as it can.
    this._saveTail();
    for (const segment of this._segments.filter((s) => s < this._tail.segment)) {
      this._delete(segment);
    }
  }

  stats() {
    return { count: this._count, bytes: this._bytes, evicted: this._evicted, segments: this._segments.length };
  }

  // ---- internals ----

  /** `n`, or the first number after it the disk has no file for, unless the journal knows `n`. */
  _free(n) {
    let segment = n;
    while (!this._sizes.has(segment) && fs.existsSync(this._file(segment))) segment += 1;
    return segment;
  }

  /** Restores the segment a failed append was writing to, after it stored `stored` samples in others. */
  _rollBack(current, stored) {
    try {
      if (current) {
        const file = this._file(current.segment);
        if (current.created) {
          fs.rmSync(file, { force: true });
          this._segments = this._segments.filter((s) => s !== current.segment);
          this._sizes.delete(current.segment);
        } else {
          fs.truncateSync(file, current.base);
          this._sizes.set(current.segment, current.base);
        }
      }
      // With none stored the counts stand: a full disk would have every sample read the whole journal.
      if (stored > 0) this._recount();
    } catch (err) {
      this._onError(err);
      try {
        this._resync();
        this._repairHead();
        this._recount();
      } catch (repairErr) {
        this._onError(repairErr);
      }
    }
  }

  /**
   * Segments deleted from under the journal (by an earlier run of the plugin
   * finishing an acknowledgement as this one starts) were sent: they are
   * forgotten, and the tail moves past them.
   */
  _forgetVanished() {
    const gone = this._segments.filter((segment) => {
      try {
        fs.statSync(this._file(segment));
        return false;
      } catch (err) {
        return vanished(err);
      }
    });
    if (gone.length === 0) return;
    for (const segment of gone) {
      this._segments = this._segments.filter((s) => s !== segment);
      this._sizes.delete(segment);
    }
    if (!this._sizes.has(this._tail.segment)) {
      const next = this._segments.find((s) => s > this._tail.segment);
      this._tail = next === undefined
        ? { segment: (this._segments.length ? this._head() : this._tail.segment) + 1, offset: 0 }
        : { segment: next, offset: 0 };
      this._saveTail();
    }
    this._generation += 1;
    this._recount();
  }

  _makeRoom() {
    while (this._bytes > this.maxBytes && this._segments.length > 1) {
      const oldest = this._segments[0];
      const start = oldest === this._tail.segment ? this._tail.offset : 0;
      const { lines, bytes } = this._countFrom(oldest, start);
      this._evicted += lines;
      this._count -= lines;
      this._bytes -= bytes;
      this._tail = { segment: this._segments[1], offset: 0 };
      this._generation += 1;
      this._delete(oldest);
      this._saveTail();
    }
  }

  _repairHead() {
    const head = this._head();
    const size = this._sizes.get(head);
    if (!size) return;
    let keep = size;
    const fd = fs.openSync(this._file(head), 'r');
    try {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] === NEWLINE) return;
      // The last write was cut short: keep the whole lines before it.
      let end = size;
      const chunk = Buffer.alloc(READ_CHUNK);
      keep = 0;
      while (end > 0) {
        const from = Math.max(0, end - READ_CHUNK);
        const n = fs.readSync(fd, chunk, 0, end - from, from);
        const i = chunk.subarray(0, n).lastIndexOf(NEWLINE);
        if (i >= 0) {
          keep = from + i + 1;
          break;
        }
        end = from;
      }
    } finally {
      fs.closeSync(fd);
    }
    this._sizes.set(head, keep); // the cut-short line is never read
    if (this._tail.segment === head && this._tail.offset > keep) this._tail.offset = keep;
    try {
      fs.truncateSync(this._file(head), keep);
    } catch (err) {
      // It stays on disk; nothing is appended after it.
      this._sealedHead = true;
      this._onError(err);
    }
  }

  /** The sizes and counts as the disk has them. */
  _resync() {
    for (const segment of this._segments.slice()) {
      try {
        const size = fs.statSync(this._file(segment)).size;
        // A sealed head keeps its repaired size: past it lies a cut-short line.
        if (!(this._sealedHead && segment === this._head() && size > (this._sizes.get(segment) || 0))) {
          this._sizes.set(segment, size);
        }
      } catch (err) {
        // Gone, it goes; out of reach for now, it is kept as last known.
        if (vanished(err)) {
          this._segments = this._segments.filter((s) => s !== segment);
          this._sizes.delete(segment);
        }
      }
    }
    // A tail on a segment that is gone moves to the next one; with none at
    // all it stays where the next append will start.
    if (this._segments.length > 0 && !this._sizes.has(this._tail.segment)) {
      const next = this._segments.find((s) => s > this._tail.segment);
      this._tail = next === undefined ? { segment: this._head() + 1, offset: 0 } : { segment: next, offset: 0 };
    }
    this._generation += 1;
    this._recount();
  }

  _recount() {
    let count = 0;
    let bytes = 0;
    for (const segment of this._segments) {
      if (segment < this._tail.segment) continue;
      const start = segment === this._tail.segment ? this._tail.offset : 0;
      const counted = this._countFrom(segment, start);
      count += counted.lines;
      bytes += counted.bytes;
    }
    this._count = count;
    this._bytes = bytes;
  }

  _countFrom(segment, start) {
    const size = this._sizes.get(segment) || 0;
    if (start >= size) return { lines: 0, bytes: 0 };
    const fd = fs.openSync(this._file(segment), 'r');
    let lines = 0;
    let lastNewline = -1;
    try {
      const chunk = Buffer.alloc(READ_CHUNK);
      let position = start;
      while (position < size) {
        const n = fs.readSync(fd, chunk, 0, Math.min(READ_CHUNK, size - position), position);
        if (n <= 0) break;
        for (let i = 0; i < n; i++) {
          if (chunk[i] === NEWLINE) {
            lines += 1;
            lastNewline = position + i;
          }
        }
        position += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    return { lines, bytes: lastNewline < 0 ? 0 : lastNewline + 1 - start };
  }

  _read(segment, start) {
    const size = this._sizes.get(segment) || 0;
    if (start >= size) return Buffer.alloc(0);
    const buffer = Buffer.alloc(size - start);
    const fd = fs.openSync(this._file(segment), 'r');
    try {
      let read = 0;
      while (read < buffer.length) {
        const n = fs.readSync(fd, buffer, read, buffer.length - read, start + read);
        if (n <= 0) break;
        read += n;
      }
      return buffer.subarray(0, read);
    } finally {
      fs.closeSync(fd);
    }
  }

  _delete(segment) {
    this._segments = this._segments.filter((s) => s !== segment);
    this._sizes.delete(segment);
    try {
      fs.unlinkSync(this._file(segment));
    } catch (err) {
      if (err.code !== 'ENOENT') this._onError(err); // sent already; deleted at the next start
    }
  }

  _saveTail() {
    try {
      writeJsonAtomic(this._tailFile(), this._tail);
    } catch (err) {
      this._onError(err);
    }
  }

  _head() {
    return this._segments[this._segments.length - 1];
  }

  _file(segment) {
    return path.join(this.dir, segmentName(segment));
  }

  _tailFile() {
    return path.join(this.dir, 'tail.json');
  }

  _assertOpen() {
    if (!this._opened) throw new Error('journal is not open');
  }
}

module.exports = { Journal };
