/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * Takes a sample every telemetry interval (a minute) while a valid position
 * arrives, stamps it with the wall clock, and stores it in the journal.
 */

'use strict';

const { buildSample } = require('./sample');

class Sampler {
  constructor({ model, clock, journal, anchor, keys, onSample = () => {}, log = () => {} }) {
    this.model = model;
    this.clock = clock;
    this.journal = journal;
    this.anchor = anchor;
    this.keys = keys; // () => the configured Signal K paths
    this.onSample = onSample;
    this.log = log;
    this._timer = null;
    this._intervalMs = 0;
    this.stats = { taken: 0, noPosition: 0, noClock: 0, failed: 0, lastSampleAt: null, lastPositionAt: null };
  }

  /** (Re)starts sampling every `intervalMs`. */
  start(intervalMs) {
    const ms = Math.max(30, Math.min(intervalMs / 1000, 3600)) * 1000;
    if (this._timer && ms === this._intervalMs) return;
    this.stop();
    this._intervalMs = ms;
    this._timer = setInterval(() => this.tick(), ms);
  }

  stop() {
    clearInterval(this._timer);
    this._timer = null;
  }

  get running() {
    return this._timer !== null;
  }

  tick() {
    const window = this.model.takeWindow();
    if (window.position) this.stats.lastPositionAt = this.clock.monoNow();
    const t = this.clock.wallNow();
    if (t === null) {
      this.stats.noClock += 1;
      return null;
    }
    const sample = buildSample({
      t,
      window,
      model: this.model,
      keys: this.keys(),
      anchor: this.anchor.block(this.model, window),
    });
    if (!sample) {
      this.stats.noPosition += 1;
      return null;
    }
    try {
      this.journal.append(sample);
    } catch (err) {
      this.stats.failed += 1;
      this.log(`sample could not be stored: ${err.message}`);
      return null;
    }
    this.stats.taken += 1;
    this.stats.lastSampleAt = this.clock.monoNow();
    this.onSample(sample);
    return sample;
  }
}

module.exports = { Sampler };
