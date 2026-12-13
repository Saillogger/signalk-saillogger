/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The boat's anchor settings, the same for every phone: the stereo's alarm,
 * on or off, and its volume on every zone. A patch is checked whole before
 * any of it applies.
 */

'use strict';

const { isFiniteNumber } = require('./geo');

const DEFAULTS = Object.freeze({
  stereo: Object.freeze({ on: true, high: 14 }),
});

const RADIUS = [10, 1000];
const VOLUME = [1, 24];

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

function stereo(value, current) {
  onlyKeys(value, ['on', 'high']);
  const next = { ...current };
  if ('on' in value) next.on = bool(value.on);
  if ('high' in value) next.high = inRange(value.high, VOLUME, { integer: true });
  return next;
}

const PATCHABLE = {
  stereo: (value, current) => stereo(value, current.stereo),
};

/**
 * `patch` applied to `current`, checked whole: { settings, changed } with
 * the names of the settings that changed, or { reason } (invalid_setting,
 * out_of_range) and nothing applies.
 */
function applyPatch(current, patch) {
  if (!isObject(patch) || Object.keys(patch).length === 0) return { reason: 'invalid_setting' };
  const next = copy(current);
  const changed = [];
  try {
    for (const [key, value] of Object.entries(patch)) {
      const check = Object.hasOwn(PATCHABLE, key) ? PATCHABLE[key] : null;
      if (!check) throw new Refusal('invalid_setting');
      next[key] = check(value, current);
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
      out[key] = PATCHABLE[key](stored[key], out);
    } catch (err) {
      // its default
    }
  }
  return out;
}

module.exports = { DEFAULTS, defaults, applyPatch, loadSettings, RADIUS };
