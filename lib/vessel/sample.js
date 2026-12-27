/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * Where a window of the vessel model becomes a telemetry sample, and where
 * nothing is invented: a reading that did not arrive is left out, never sent
 * as zero. Values stay in Signal K's SI units; engine hours are hours.
 */

'use strict';

/** A number to 7 significant digits. */
function sig(value) {
  return Number(value.toPrecision(7));
}

/** A coordinate to 1e-7 degrees (about a centimetre). */
function coordinate(value) {
  return Math.round(value * 1e7) / 1e7;
}

/**
 * A sample, or null when no valid position arrived in the window.
 *
 * @param {number} t        the time to stamp it with, epoch ms
 * @param {object} window   VesselModel.takeWindow()
 * @param {object} model    the VesselModel, for the latest readings
 * @param {string[]} keys   the configured Signal K paths to report in `values`
 * @param {object|null} anchor  the anchor block, when a watch is kept
 */
function buildSample({ t, window, model, keys, anchor = null }) {
  if (!window.position || !Number.isFinite(t)) return null;
  const sample = {
    t,
    position: { lat: coordinate(window.position.lat), lon: coordinate(window.position.lon) },
  };
  if (window.maxSog !== null) sample.sog = sig(window.maxSog);
  const cog = model.number('navigation.courseOverGroundTrue');
  if (cog !== null) sample.cog = sig(cog);
  const heading = model.number('navigation.headingTrue');
  if (heading !== null) sample.heading = sig(heading);
  // A magnetic heading travels under its own name, never as `heading`.
  const headingMagnetic = model.number('navigation.headingMagnetic');
  if (headingMagnetic !== null) sample.headingMagnetic = sig(headingMagnetic);

  if (window.maxAws !== null) {
    sample.wind = { aws: sig(window.maxAws) };
    if (window.awaAtMaxAws !== null) sample.wind.awa = sig(window.awaAtMaxAws);
  }

  const engines = Object.keys(window.engineHours);
  if (engines.length > 0) {
    sample.engineHours = {};
    for (const id of engines) sample.engineHours[id] = sig(window.engineHours[id]);
  }

  if (anchor) sample.anchor = anchor;

  const values = {};
  let any = false;
  for (const key of keys) {
    const value = model.number(key);
    if (value !== null) {
      values[key] = sig(value);
      any = true;
    }
  }
  if (any) sample.values = values;
  return sample;
}

module.exports = { buildSample, sig, coordinate };
