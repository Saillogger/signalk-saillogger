/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * Samples the disk will not take (sample-store.js): in memory, oldest first,
 * up to `maxBytes`, the oldest giving way. They do not survive a restart, and
 * the status line says so. Same interface as Journal.
 */

'use strict';

class MemoryJournal {
  constructor({ maxBytes = 2 * 1024 * 1024 } = {}) {
    this.maxBytes = maxBytes;
    this.persistent = false;
    this._items = []; // { sample, bytes, seq }
    this._seq = 0;
    this._bytes = 0;
    this._evicted = 0;
  }

  open() {
    return this;
  }

  get count() {
    return this._items.length;
  }

  get bytes() {
    return this._bytes;
  }

  get evicted() {
    return this._evicted;
  }

  append(sample) {
    this.appendMany([sample]);
  }

  appendMany(samples) {
    for (const sample of samples) {
      const bytes = Buffer.byteLength(JSON.stringify(sample)) + 1;
      this._items.push({ sample, bytes, seq: ++this._seq });
      this._bytes += bytes;
    }
    while (this._bytes > this.maxBytes && this._items.length > 1) {
      this._bytes -= this._items.shift().bytes;
      this._evicted += 1;
    }
  }

  peek(limit) {
    const items = this._items.slice(0, limit);
    return {
      samples: items.map((i) => i.sample),
      lines: items.length,
      bytes: items.reduce((sum, i) => sum + i.bytes, 0),
      skipped: 0,
      lastSeq: items.length ? items[items.length - 1].seq : 0,
    };
  }

  ack(batch) {
    if (!batch || batch.lines === 0) return;
    // Up to the last sample of the batch, whatever eviction took meanwhile.
    while (this._items.length && this._items[0].seq <= batch.lastSeq) {
      this._bytes -= this._items.shift().bytes;
    }
  }

  /** Every sample waiting, oldest first. */
  all() {
    return this._items.map((i) => i.sample);
  }

  clear() {
    this._items = [];
    this._bytes = 0;
  }

  /** Lets go of the `n` oldest (stored elsewhere now). */
  dropOldest(n) {
    for (let i = 0; i < n && this._items.length; i++) this._bytes -= this._items.shift().bytes;
  }

  stats() {
    return { count: this.count, bytes: this._bytes, evicted: this._evicted, segments: 0, persistent: false };
  }
}

module.exports = { MemoryJournal };
