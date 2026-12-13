/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The boat's anchor settings, the same for every phone: their defaults, a
 * patch checked whole before any of it applies, and the bow's height, from
 * the settings or from Signal K.
 */

'use strict';

const { isFiniteNumber } = require('./geo');

const DEFAULTS = Object.freeze({
  usualRadius: null,
  lastRadius: null,
  nearEdge: Object.freeze({ on: false, margin: 10 }),
  antenna: null, // { source, fromBow, fromCenter }
  bowHeight: null,
  stereo: Object.freeze({ on: true, stereo: null, zones: null, high: 14 }), // zones null: every zone the stereo reports
  plotters: Object.freeze({ on: true }),
});

const RADIUS = [10, 1000];
const MARGIN = [1, 1000];
const FROM_BOW = [0, 100];
const FROM_CENTER = [-20, 20];
const BOW_HEIGHT = [0, 10];
const VOLUME = [1, 24];
const ZONES = [1, 4];
const IDENTITY_KEYS = new Set(['canName', 'serial', 'name']);
const MAX_TEXT = 64;

// Signal K paths the bow's height may come from, in order.
const BOW_HEIGHT_PATHS = Object.freeze(['design.bowAnchorRollerHeight', 'design.bowAnchorHeight']);

class Refusal extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function copy(value) {
  return value === null || typeof value !== 'object' ? value : JSON.parse(JSON.stringify(value));
}

function defaults() {
  return copy(DEFAULTS);
}

/** A number in [min, max]: else out_of_range, or invalid_setting when not a number. */
function inRange(value, [min, max], { integer = false } = {}) {
  if (!isFiniteNumber(value) || (integer && !Number.isInteger(value))) throw new Refusal('invalid_setting');
  if (value < min || value > max) throw new Refusal('out_of_range');
  return value;
}

function bool(value) {
  if (typeof value !== 'boolean') throw new Refusal('invalid_setting');
  return value;
}

function onlyKeys(value, keys) {
  if (!isObject(value)) throw new Refusal('invalid_setting');
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new Refusal('invalid_setting');
  }
  return value;
}

function nullableRadius(value) {
  return value === null ? null : inRange(value, RADIUS);
}

function nearEdge(value, current) {
  onlyKeys(value, ['on', 'margin']);
  const next = { ...current };
  if ('on' in value) next.on = bool(value.on);
  if ('margin' in value) next.margin = inRange(value.margin, MARGIN);
  return next;
}

function receiver(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !value || value.length > 256) throw new Refusal('invalid_setting');
  return value;
}

/** Antenna offsets for the receiver named, else the one they are for, else `currentSource`; refused with none. */
function antenna(value, current, currentSource) {
  if (value === null) return null;
  onlyKeys(value, ['source', 'fromBow', 'fromCenter']);
  const next = current ? { ...current } : {};
  if ('source' in value) next.source = receiver(value.source);
  if ('fromBow' in value) next.fromBow = inRange(value.fromBow, FROM_BOW);
  if ('fromCenter' in value) next.fromCenter = inRange(value.fromCenter, FROM_CENTER);
  if (!isFiniteNumber(next.fromBow) || !isFiniteNumber(next.fromCenter)) throw new Refusal('invalid_setting');
  const source = typeof next.source === 'string' ? next.source : receiver(currentSource === undefined ? null : currentSource);
  if (source === null) throw new Refusal('invalid_setting');
  return { source, fromBow: next.fromBow, fromCenter: next.fromCenter };
}

function identity(value) {
  if (value === null) return null;
  if (!isObject(value) || Object.keys(value).length === 0) throw new Refusal('invalid_setting');
  const out = {};
  for (const [key, text] of Object.entries(value)) {
    if (!IDENTITY_KEYS.has(key) || typeof text !== 'string' || !text || text.length > MAX_TEXT) throw new Refusal('invalid_setting');
    out[key] = text;
  }
  return out;
}

function zones(value) {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length === 0) throw new Refusal('invalid_setting');
  const seen = new Set();
  for (const zone of value) {
    inRange(zone, ZONES, { integer: true });
    if (seen.has(zone)) throw new Refusal('invalid_setting');
    seen.add(zone);
  }
  return [...seen].sort((a, b) => a - b);
}

function stereo(value, current) {
  onlyKeys(value, ['on', 'stereo', 'zones', 'high']);
  const next = { ...current };
  if ('on' in value) next.on = bool(value.on);
  if ('stereo' in value) next.stereo = identity(value.stereo);
  if ('zones' in value) next.zones = zones(value.zones);
  if ('high' in value) next.high = inRange(value.high, VOLUME, { integer: true });
  return next;
}

function plotters(value, current) {
  onlyKeys(value, ['on']);
  return { ...current, ...('on' in value ? { on: bool(value.on) } : {}) };
}

const PATCHABLE = {
  usualRadius: (value) => nullableRadius(value),
  nearEdge: (value, current) => nearEdge(value, current.nearEdge),
  antenna: (value, current, source) => antenna(value, current.antenna, source),
  bowHeight: (value) => (value === null ? null : inRange(value, BOW_HEIGHT)),
  stereo: (value, current) => stereo(value, current.stereo),
  plotters: (value, current) => plotters(value, current.plotters),
};

/**
 * `patch` applied to `current`, checked whole: { settings, changed } with
 * the names of the settings that changed, or { reason } (invalid_setting,
 * out_of_range) and nothing applies. Antenna offsets given without a
 * receiver are for `currentSource`, the receiver followed.
 */
function applyPatch(current, patch, { currentSource = null } = {}) {
  if (!isObject(patch) || Object.keys(patch).length === 0) return { reason: 'invalid_setting' };
  const next = copy(current);
  const changed = [];
  try {
    for (const [key, value] of Object.entries(patch)) {
      const check = Object.hasOwn(PATCHABLE, key) ? PATCHABLE[key] : null;
      if (!check) throw new Refusal('invalid_setting');
      next[key] = check(value, current, currentSource);
      if (JSON.stringify(next[key]) !== JSON.stringify(current[key])) changed.push(key);
    }
  } catch (err) {
    if (err instanceof Refusal) return { reason: err.reason };
    throw err;
  }
  return { settings: next, changed };
}

/** Settings read back from disk: each one kept when valid, else its default. */
function loadSettings(stored) {
  const out = defaults();
  if (!isObject(stored)) return out;
  for (const key of Object.keys(PATCHABLE)) {
    if (!(key in stored)) continue;
    try {
      out[key] = PATCHABLE[key](stored[key], out, null);
    } catch (err) {
      // its default
    }
  }
  if (stored.lastRadius === null || (isFiniteNumber(stored.lastRadius) && stored.lastRadius >= RADIUS[0] && stored.lastRadius <= RADIUS[1])) {
    out.lastRadius = stored.lastRadius;
  }
  return out;
}

/** The bow's height above the water: { value, source } from the settings, else Signal K, or null. */
function bowHeight(settings, selfValue = () => undefined) {
  if (isFiniteNumber(settings.bowHeight)) return { value: settings.bowHeight, source: 'settings' };
  for (const path of BOW_HEIGHT_PATHS) {
    const value = selfValue(`${path}.value`);
    if (isFiniteNumber(value) && value >= BOW_HEIGHT[0] && value <= BOW_HEIGHT[1]) return { value, source: path };
  }
  return null;
}

module.exports = { DEFAULTS, defaults, applyPatch, loadSettings, bowHeight, RADIUS };
