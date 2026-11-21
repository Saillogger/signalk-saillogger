/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The anchor watch, as a sample's `anchor` block: the anchor's position and
 * the alarm radius (navigation.anchor.position and maxRadius, as an anchor
 * alarm plugin publishes them), how far the boat is from the anchor now
 * (currentRadius), and the furthest she has been during this watch.
 */

'use strict';

const { validPosition } = require('./model');
const { sig, coordinate } = require('./sample');

class AnchorWatch {
  constructor() {
    this._watch = null; // the anchor position that identifies this watch
    this._maxRange = null;
  }

  /** The block for a sample, or null when no watch is kept. */
  block(model, window) {
    const reading = model.reading('navigation.anchor.position');
    const position = reading ? validPosition(reading.value) : null;
    const radius = model.number('navigation.anchor.maxRadius');
    if (!position || radius === null || radius <= 0) {
      this._watch = null;
      this._maxRange = null;
      return null;
    }
    const watch = `${position.lat.toFixed(6)},${position.lon.toFixed(6)}`;
    if (watch !== this._watch) {
      // A new watch, or the anchor moved: the furthest starts over.
      this._watch = watch;
      this._maxRange = null;
    }
    const range = model.number('navigation.anchor.currentRadius');
    for (const r of [window.maxAnchorRange, range]) {
      if (r !== null && r >= 0) this._maxRange = this._maxRange === null ? r : Math.max(this._maxRange, r);
    }
    const block = {
      position: { lat: coordinate(position.lat), lon: coordinate(position.lon) },
      radius: sig(radius),
    };
    if (range !== null && range >= 0) block.range = sig(range);
    if (this._maxRange !== null) block.maxRange = sig(this._maxRange);
    return block;
  }
}

module.exports = { AnchorWatch };
