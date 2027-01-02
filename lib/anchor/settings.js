/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The boat's anchor settings, the same for every phone: whether the stereo
 * sounds the alarm, the alarm's volume, and the zones of the stereo it
 * sounds in, every one unless some are chosen; and whether the alarm goes
 * out to the boat's NMEA 2000 displays.
 *
 * Zones chosen are kept as `zones`, { serial, on }: the stereo they were
 * chosen on, and their numbers, 1 to 4, those left out silent. Without it,
 * every zone sounds.
 */

'use strict';

const { isSerial, ZONES } = require('../fusion/stereo');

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
 * The choice that a settings command's `zones`, [{ zone, on }], makes of
 * `known`, the zones as the state tells them ({ serial, zones: [{ zone, on
 * }] }, or null): each of those it names as it says, the others as they are.
 * { serial, on }, the numbers of those to sound, or null for every one, so
 * that a zone the stereo gets later sounds too; `kept`, the choice so far,
 * when they all are so already. undefined when it is none: with no zone
 * named, one the state does not tell, or none left on.
 */
function choice(zones, known, kept = null) {
  if (!Array.isArray(zones) || !zones.length || !known) return undefined;
  const on = new Map(known.zones.map((z) => [z.zone, z.on]));
  for (const z of zones) {
    if (!isObject(z) || !on.has(z.zone) || typeof z.on !== 'boolean') return undefined;
    on.set(z.zone, z.on);
  }
  if (known.zones.every((z) => z.on === on.get(z.zone))) return kept; // it can name a zone that is not told now, as one disabled since
  const chosen = [...on.keys()].filter((zone) => on.get(zone));
  if (!chosen.length) return undefined;
  return chosen.length === on.size ? null : { serial: known.serial, on: chosen };
}

/** Whether `zones` is a choice as choice() makes it, and the settings keep it. */
function validChoice(zones) {
  return isObject(zones) && isSerial(zones.serial) && Array.isArray(zones.on) && zones.on.length > 0 &&
    zones.on.every((zone) => Number.isInteger(zone) && zone >= 1 && zone <= ZONES);
}

/**
 * The settings after a settings command's `stereo`, { on, volume, zones }
 * with any of them, its other members ignored: { settings, changed }, or
 * { reason } (invalid, out_of_range) and nothing changes. What it leaves
 * out stays. `known`: the stereo's zones to choose from, as choice() takes
 * them.
 */
function applyStereo(current, stereo, known = null) {
  const has = (key) => isObject(stereo) && Object.prototype.hasOwnProperty.call(stereo, key);
  if (!has('on') && !has('volume') && !has('zones')) return { reason: 'invalid' };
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
  if (has('zones')) {
    const zones = choice(stereo.zones, known, current.stereo.zones);
    if (zones === undefined) return { reason: 'invalid' };
    if (zones) next.zones = zones;
    else delete next.zones;
  }
  const changed = next.on !== current.stereo.on || next.volume !== current.stereo.volume ||
    JSON.stringify(next.zones) !== JSON.stringify(current.stereo.zones);
  return { settings: { ...current, stereo: next }, changed };
}

/** The settings after a settings command's `nmea2000`, { on }, its other members ignored: as applyStereo(). */
function applyNmea2000(current, nmea2000) {
  if (!isObject(nmea2000) || typeof nmea2000.on !== 'boolean') return { reason: 'invalid' };
  return { settings: { ...current, nmea2000: { on: nmea2000.on } }, changed: nmea2000.on !== current.nmea2000.on };
}

/**
 * Settings read back from disk: the stereo's and the NMEA 2000 displays',
 * each when they are valid, else its defaults; zones chosen that are not
 * valid left out, so that every zone sounds.
 */
function loadSettings(stored) {
  const settings = defaults();
  const { stereo, nmea2000 } = isObject(stored) ? stored : {};
  if (isObject(stereo) && typeof stereo.on === 'boolean' && validVolume(stereo.volume)) {
    settings.stereo = { on: stereo.on, volume: stereo.volume };
    if (validChoice(stereo.zones)) settings.stereo.zones = { serial: stereo.zones.serial, on: [...stereo.zones.on] };
  }
  if (isObject(nmea2000) && typeof nmea2000.on === 'boolean') settings.nmea2000 = { on: nmea2000.on };
  return settings;
}

module.exports = { DEFAULTS, defaults, applyStereo, applyNmea2000, loadSettings, validVolume, RADIUS };
