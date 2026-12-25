/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * Where samples wait for Saillogger: the journal on disk, and memory for the
 * samples the disk will not take.
 *
 * Same interface as Journal: append, appendMany, peek, ack, count, evicted.
 */

'use strict';

const { performance } = require('perf_hooks');
const { MemoryJournal } = require('./memory-journal');

const REOPEN_EVERY_MS = 5 * 60 * 1000;

function describeError(err) {
  return (err && (err.code || err.message)) || 'error';
}

class SampleStore {
  /**
   * @param {function} openDisk  opens the disk journal (throws if it cannot)
   * @param {function} now       monotonic milliseconds
   * @param {string} what        what it holds, for the log
   */
  constructor({ openDisk, memory = new MemoryJournal(), now = () => performance.now(), log = () => {}, what = 'samples' }) {
    this._openDisk = openDisk;
    this._now = now;
    this._log = log;
    this._what = what;
    this.memory = memory;
    this.disk = null;
    this.lastError = null; // the storage failure while degraded
    this._lastOpenAttempt = -Infinity;
    this._tryOpen();
  }

  open() {
    return this;
  }

  get count() {
    return (this.disk ? this.disk.count : 0) + this.memory.count;
  }

  get bytes() {
    return (this.disk ? this.disk.bytes : 0) + this.memory.bytes;
  }

  get evicted() {
    return (this.disk ? this.disk.evicted : 0) + this.memory.evicted;
  }

  /** True while the disk is not taking samples. */
  get degraded() {
    return this.disk === null || this.lastError !== null || this.memory.count > 0;
  }

  get persistent() {
    return !this.degraded;
  }

  append(sample) {
    this.appendMany([sample]);
  }

  appendMany(samples) {
    if (samples.length === 0) return;
    if (!this.disk) this._tryOpen();
    if (this.disk) {
      // What waited in memory is older than these: it goes first.
      const waiting = this.memory.all();
      try {
        this.disk.appendMany(waiting.length ? waiting.concat(samples) : samples);
        if (waiting.length) this.memory.clear();
        if (this.lastError || waiting.length) {
          this._log(`${this._what} are written to disk again${waiting.length ? `; ${waiting.length} kept in memory moved there` : ''}`);
        }
        this.lastError = null;
        return;
      } catch (err) {
        if (!this.lastError) {
          this._log(`${this._what} cannot be written to disk (${describeError(err)}): keeping them in memory until sent`);
        }
        this.lastError = err;
        // The disk keeps the samples it took whole; memory keeps the rest.
        const stored = Number.isInteger(err.stored) ? Math.max(0, err.stored) : 0;
        const fromWaiting = Math.min(stored, waiting.length);
        if (fromWaiting > 0) this.memory.dropOldest(fromWaiting);
        this.memory.appendMany(samples.slice(Math.max(0, stored - waiting.length)));
        return;
      }
    }
    this.memory.appendMany(samples);
  }

  /** The oldest samples, up to `limit`: the disk's first, then memory's. */
  peek(limit) {
    const disk = this.disk ? this.disk.peek(limit) : null;
    const fromDisk = disk ? disk.samples.length : 0;
    const memory = this.memory.peek(Math.max(0, limit - fromDisk));
    return {
      samples: disk ? disk.samples.concat(memory.samples) : memory.samples,
      lines: (disk ? disk.lines : 0) + memory.lines,
      bytes: (disk ? disk.bytes : 0) + memory.bytes,
      skipped: disk ? disk.skipped : 0,
      disk,
      memory,
    };
  }

  ack(batch) {
    if (!batch) return;
    if (batch.disk && this.disk) this.disk.ack(batch.disk);
    if (batch.memory) this.memory.ack(batch.memory);
  }

  stats() {
    return {
      count: this.count,
      bytes: this.bytes,
      evicted: this.evicted,
      onDisk: this.disk ? this.disk.count : 0,
      inMemory: this.memory.count,
      diskOpen: this.disk !== null,
      degraded: this.degraded,
      error: this.degraded ? describeError(this.lastError) : null,
    };
  }

  _tryOpen() {
    const now = this._now();
    if (now - this._lastOpenAttempt < REOPEN_EVERY_MS) return;
    this._lastOpenAttempt = now;
    try {
      this.disk = this._openDisk();
    } catch (err) {
      if (!this.lastError) {
        this._log(`${this._what} cannot be kept on disk (${describeError(err)}): keeping them in memory until sent`);
      }
      this.lastError = err;
      this.disk = null;
    }
  }
}

module.exports = { SampleStore, REOPEN_EVERY_MS };
