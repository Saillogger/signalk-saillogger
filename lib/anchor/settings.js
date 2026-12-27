/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The boat's anchor settings, the same for every phone: whether the stereo
 * sounds the alarm, and the alarm's volume on every zone.
 */

'use strict';

const DEFAULTS = Object.freeze({
  stereo: Object.freeze({ on: true, volume: 14 }),
});

const RADIUS = [10, 1000];
const VOLUME = [1, 24];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function defaults() {
  return { stereo: { ...DEFAULTS.stereo } };
}

function validVolume(value) {
  return Number.isInteger(value) && value >= VOLUME[0] && value <= VOLUME[1];
}

/**
 * The settings after a settings command's `stereo`, { on, volume } with
 * either or both, its other members ignored: { settings, changed }, or
 * { reason } (invalid, out_of_range) and nothing changes. What it leaves
 * out stays.
 */
function applyStereo(current, stereo) {
  const has = (key) => isObject(stereo) && Object.prototype.hasOwnProperty.call(stereo, key);
  if (!has('on') && !has('volume')) return { reason: 'invalid' };
  const next = { ...current.stereo };
  if (has('on')) {
    if (typeof stereo.on !== 'boolean') return { reason: 'invalid' };
    next.on = stereo.on;
  }
  if (has('volume')) {
    if (!Number.isInteger(stereo.volume)) return { reason: 'invalid' };
    if (!validVolume(stereo.volume)) return { reason: 'out_of_range' };
    next.volume = stereo.volume;
  }
  const changed = next.on !== current.stereo.on || next.volume !== current.stereo.volume;
  return { settings: { ...current, stereo: next }, changed };
}

/** Settings read back from disk: the stereo's when they are valid, else the defaults. */
function loadSettings(stored) {
  const stereo = isObject(stored) ? stored.stereo : null;
  if (!isObject(stereo) || typeof stereo.on !== 'boolean' || !validVolume(stereo.volume)) return defaults();
  return { stereo: { on: stereo.on, volume: stereo.volume } };
}

module.exports = { DEFAULTS, defaults, applyStereo, loadSettings, validVolume, RADIUS };
