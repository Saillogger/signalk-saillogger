/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The boat's anchor settings, the same for every phone: whether the stereo
 * sounds the alarm, and the alarm's volume on every zone; and whether the
 * alarm goes out to the boat's NMEA 2000 displays.
 */

'use strict';

// Each applies only to a boat that has not saved its own (loadSettings()).
// The first drop or change saves them all, so a new default leaves other boats as they are.
const DEFAULTS = Object.freeze({
  stereo: Object.freeze({ on: true, volume: 9 }),
  nmea2000: Object.freeze({ on: true }),
});

const RADIUS = [10, 1000];
const VOLUME = [1, 24];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function defaults() {
  return { stereo: { ...DEFAULTS.stereo }, nmea2000: { ...DEFAULTS.nmea2000 } };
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

/** The settings after a settings command's `nmea2000`, { on }, its other members ignored: as applyStereo(). */
function applyNmea2000(current, nmea2000) {
  if (!isObject(nmea2000) || typeof nmea2000.on !== 'boolean') return { reason: 'invalid' };
  return { settings: { ...current, nmea2000: { on: nmea2000.on } }, changed: nmea2000.on !== current.nmea2000.on };
}

/** Settings read back from disk: the stereo's and the NMEA 2000 displays', each when they are valid, else its defaults. */
function loadSettings(stored) {
  const settings = defaults();
  const { stereo, nmea2000 } = isObject(stored) ? stored : {};
  if (isObject(stereo) && typeof stereo.on === 'boolean' && validVolume(stereo.volume)) settings.stereo = { on: stereo.on, volume: stereo.volume };
  if (isObject(nmea2000) && typeof nmea2000.on === 'boolean') settings.nmea2000 = { on: nmea2000.on };
  return settings;
}

module.exports = { DEFAULTS, defaults, applyStereo, applyNmea2000, loadSettings, validVolume, RADIUS };
