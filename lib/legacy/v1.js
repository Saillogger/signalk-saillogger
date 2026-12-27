/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The upgrade from the 5.x plugin, once, at the first start:
 *
 *   - samples 5.x had not sent yet (saillogger_buffer.ndjson) are converted
 *     to this plugin's samples and go into the journal, oldest first;
 *   - its cached configuration (saillogger_config.json), which uses the same
 *     key names, seeds this plugin's cache;
 *   - the SQLite caches of versions before 5.1 (saillogger*.sqlite3) are
 *     removed.
 *
 * 5.x stored display units (knots, degrees, Celsius, hectopascal, percent).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { readJson, removeIfExists } = require('../store/atomic-file');
const { configurationFromV1 } = require('../uplink/config');
const { isValidTime } = require('../clock');
const { sig, coordinate } = require('../vessel/sample');

const BUFFER_FILE = 'saillogger_buffer.ndjson';
const CONFIG_FILE = 'saillogger_config.json';
const SQLITE_FILES = ['saillogger.sqlite3', 'saillogger_v2.sqlite3', 'saillogger_v3.sqlite3']
  .flatMap((name) => ['', '-wal', '-shm', '-journal'].map((suffix) => `${name}${suffix}`));

const KNOTS_PER_MPS = 1.94384; // the factor 5.x converted with
const RAD_PER_DEG = Math.PI / 180;

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function position(lat, lon) {
  lat = finite(lat);
  lon = finite(lon);
  if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  if (lat === 0 && lon === 0) return null;
  return { lat: coordinate(lat), lon: coordinate(lon) };
}

/** A 5.x buffer row as a sample, or null when it has no time or position. */
function sampleFromV1Row(row, v1Config) {
  if (!row || typeof row !== 'object') return null;
  const t = finite(Number(row.ts));
  if (t === null || !isValidTime(t)) return null;
  const at = position(row.latitude, row.longitude);
  if (!at) return null;
  const sample = { t: Math.round(t), position: at };

  const sog = finite(row.speedOverGround);
  if (sog !== null && sog >= 0) sample.sog = sig(sog / KNOTS_PER_MPS);
  const cog = finite(row.courseOverGroundTrue);
  if (cog !== null) sample.cog = sig(cog * RAD_PER_DEG);

  // 5.x sent an apparent wind speed of 0 when it had none; a 0 counts only
  // with an angle beside it.
  const aws = finite(row.windSpeedApparent);
  const awa = finite(row.angleSpeedApparent);
  if (aws !== null && (aws > 0 || awa !== null)) {
    sample.wind = { aws: sig(aws / KNOTS_PER_MPS) };
    if (awa !== null) sample.wind.awa = sig(awa * RAD_PER_DEG);
  }

  const port = finite(row.portEngineHours);
  const starboard = finite(row.starboardEngineHours);
  if (port !== null || starboard !== null) {
    sample.engineHours = {};
    if (port !== null) sample.engineHours.port = port;
    if (starboard !== null) sample.engineHours.starboard = starboard;
  }

  let data = row.additionalData;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch (err) {
      data = null;
    }
  }
  if (data && typeof data === 'object') {
    const heading = finite(data.heading);
    if (heading !== null) sample.heading = sig(heading * RAD_PER_DEG);
    const headingMagnetic = finite(data.headingMagnetic);
    if (headingMagnetic !== null) sample.headingMagnetic = sig(headingMagnetic * RAD_PER_DEG);

    const anchorAt = data.anchor && data.anchor.position
      ? position(data.anchor.position.latitude, data.anchor.position.longitude)
      : null;
    const radius = data.anchor ? finite(data.anchor.radius) : null;
    if (anchorAt && radius !== null && radius > 0) sample.anchor = { position: anchorAt, radius: sig(radius) };

    if (v1Config && typeof v1Config === 'object') {
      const values = {};
      const put = (key, value, convert) => {
        const v = finite(value);
        if (typeof key === 'string' && key && v !== null) values[key] = sig(convert(v));
      };
      const same = (v) => v;
      const water = data.water || {};
      const wind = data.wind || {};
      const temperature = data.temperature || {};
      const humidity = data.humidity || {};
      const battery = data.battery || {};
      put(v1Config.depthKey, water.depth, same);
      put(v1Config.waterTemperatureKey, water.temperature, (c) => c + 273.15);
      put(v1Config.windSpeedKey, wind.speed, (kn) => kn / KNOTS_PER_MPS);
      put(v1Config.windDirectionKey, wind.direction, (deg) => deg * RAD_PER_DEG);
      put(v1Config.pressureKey, data.pressure, (hpa) => hpa * 100);
      put(v1Config.insideTemperatureKey, temperature.inside, (c) => c + 273.15);
      put(v1Config.outsideTemperatureKey, temperature.outside, (c) => c + 273.15);
      put(v1Config.insideHumidityKey, humidity.inside, (pct) => pct / 100);
      put(v1Config.outsideHumidityKey, humidity.outside, (pct) => pct / 100);
      put(v1Config.batteryVoltageKey, battery.voltage, same);
      put(v1Config.batteryChargeKey, battery.charge, (pct) => pct / 100);
      // The owner's own monitoring keys went as Signal K had them, in SI.
      if (Array.isArray(v1Config.additionalDataKeys)) {
        for (const key of v1Config.additionalDataKeys) put(key, data[key], same);
      }
      if (Object.keys(values).length > 0) sample.values = values;
    }
  }
  return sample;
}

/**
 * Imports what 5.x left in `dataDir` into `journal` and `configStore`, then
 * removes its files. Safe to call on every start: it does nothing once done.
 */
function importV1({ dataDir, journal, configStore, log = () => {} }) {
  const result = { imported: 0, skipped: 0, removed: [] };
  const configFile = path.join(dataDir, CONFIG_FILE);
  const v1Config = readJson(configFile);
  if (v1Config && !configStore.load()) {
    const configuration = configurationFromV1(v1Config);
    if (configuration) configStore.save(configuration);
  }

  const bufferFile = path.join(dataDir, BUFFER_FILE);
  let text = null;
  try {
    text = fs.readFileSync(bufferFile, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (text !== null) {
    const samples = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch (err) {
        result.skipped += 1;
        continue;
      }
      const sample = sampleFromV1Row(row, v1Config);
      if (sample) samples.push(sample);
      else result.skipped += 1;
    }
    samples.sort((a, b) => a.t - b.t);
    if (samples.length > 0) journal.appendMany(samples);
    result.imported = samples.length;
    if (samples.length > 0 && journal.persistent === false) {
      // The disk did not take them: they are in memory, and a restart would
      // lose them. 5.x's files stay, and are imported again at the next start.
      result.keptBuffer = true;
    } else {
      removeIfExists(bufferFile);
      result.removed.push(BUFFER_FILE);
    }
  }
  // 5.x's configuration goes with its buffer: the buffer's readings are
  // read back with it.
  if (!result.keptBuffer && removeIfExists(configFile)) result.removed.push(CONFIG_FILE);
  for (const name of SQLITE_FILES) {
    if (removeIfExists(path.join(dataDir, name))) result.removed.push(name);
  }
  if (result.imported || result.removed.length) {
    log(`upgrade from 5.x: ${result.imported} waiting sample(s) kept${result.skipped ? `, ${result.skipped} unreadable` : ''}` +
      `${result.keptBuffer ? `; ${BUFFER_FILE} and ${CONFIG_FILE} stay until they are on disk` : ''}; removed ${result.removed.join(', ') || 'nothing'}`);
  }
  return result;
}

/** Removes what 5.x left in `dataDir` without importing it; returns the names removed. */
function discardV1(dataDir) {
  const removed = [];
  for (const name of [BUFFER_FILE, CONFIG_FILE, ...SQLITE_FILES]) {
    if (removeIfExists(path.join(dataDir, name))) removed.push(name);
  }
  return removed;
}

module.exports = { importV1, discardV1, sampleFromV1Row, BUFFER_FILE, CONFIG_FILE, SQLITE_FILES };
