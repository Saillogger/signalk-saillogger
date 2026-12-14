/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The configuration Saillogger serves the boat: which Signal K paths to
 * sample, how often to report, whether to send AIS targets, whether the
 * boat is anchor-only, the phones that may open a session on the watch port
 * (local/phones.js), and the id of her registered device key of each kind.
 * It is cached on disk, so the phones are known across restarts and
 * offline.
 */

'use strict';

const { writeJsonAtomic, readJson } = require('../store/atomic-file');
const { anchorOnlyOf } = require('../pairing/contract');
const { phonesFrom } = require('../local/phones');

const DEFAULT_INTERVALS = Object.freeze({
  telemetrySeconds: 60,
  aisSeconds: 300,
  metadataSeconds: 3600,
});

// The instruments on the owner's dashboard, and the default path for each.
const DEFAULT_MONITORING = Object.freeze({
  depthKey: 'environment.depth.belowTransducer',
  waterTemperatureKey: 'environment.water.temperature',
  insideTemperatureKey: 'environment.inside.temperature',
  outsideTemperatureKey: 'environment.outside.temperature',
  insideHumidityKey: 'environment.inside.humidity',
  outsideHumidityKey: 'environment.outside.humidity',
  windSpeedKey: 'environment.wind.speedApparent',
  windDirectionKey: 'environment.wind.directionTrue',
  pressureKey: 'environment.outside.pressure',
  batteryVoltageKey: 'electrical.batteries.house.voltage',
  batteryChargeKey: 'electrical.batteries.house.capacity.stateOfCharge',
});

const MONITORING_KEYS = Object.freeze(Object.keys(DEFAULT_MONITORING));
const MAX_ADDITIONAL_KEYS = 500;
const PATH = /^[A-Za-z0-9_.:-]{1,200}$/;
const FORBIDDEN = /(^|\.)(__proto__|prototype|constructor)(\.|$)/;

function isSignalKPath(value) {
  return typeof value === 'string' && PATH.test(value) && !FORBIDDEN.test(value);
}

function defaultConfiguration() {
  return {
    configVersion: -1,
    intervals: { ...DEFAULT_INTERVALS },
    sendAisTargets: false,
    anchorOnly: null,
    monitoring: { ...DEFAULT_MONITORING, additionalDataKeys: [] },
    anchorAlarm: { phones: [] },
    deviceKeys: null,
  };
}

function positiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** The ids of her registered device keys by kind, such as { plugin: '<key id>' }; null when the configuration does not say. */
function deviceKeysFrom(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = {};
  for (const [kind, id] of Object.entries(value)) {
    if (typeof id === 'string') keys[kind] = id;
  }
  return keys;
}

/**
 * The configuration from a GET /configuration body, or null if unreadable.
 * One without a list of her phones keeps `phones`, those in hand.
 */
function parseConfiguration(body, phones = []) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const monitoringIn = body.monitoring && typeof body.monitoring === 'object' ? body.monitoring : {};
  const intervalsIn = body.intervals && typeof body.intervals === 'object' ? body.intervals : {};
  const monitoring = {};
  for (const key of MONITORING_KEYS) {
    const value = typeof monitoringIn[key] === 'string' ? monitoringIn[key].trim() : '';
    monitoring[key] = isSignalKPath(value) ? value : null;
  }
  const additional = [];
  if (Array.isArray(monitoringIn.additionalDataKeys)) {
    for (const raw of monitoringIn.additionalDataKeys) {
      const key = typeof raw === 'string' ? raw.trim() : '';
      if (isSignalKPath(key) && !additional.includes(key)) additional.push(key);
      if (additional.length >= MAX_ADDITIONAL_KEYS) break;
    }
  }
  monitoring.additionalDataKeys = additional;
  const intervals = {};
  for (const [key, fallback] of Object.entries(DEFAULT_INTERVALS)) {
    intervals[key] = positiveNumber(intervalsIn[key], fallback);
  }
  const version = body.configVersion;
  return {
    configVersion: typeof version === 'number' && Number.isFinite(version) ? version : -1,
    intervals,
    sendAisTargets: body.sendAisTargets === true,
    anchorOnly: anchorOnlyOf(body), // null when the configuration does not say
    monitoring,
    anchorAlarm: { phones: phonesFrom(body.anchorAlarm, phones) },
    deviceKeys: deviceKeysFrom(body.deviceKeys),
  };
}

/** Every Signal K path a sample reports in `values`, each once. */
function sampledKeys(configuration) {
  const keys = [];
  const add = (key) => {
    if (isSignalKPath(key) && !keys.includes(key)) keys.push(key);
  };
  for (const key of MONITORING_KEYS) add(configuration.monitoring[key]);
  for (const key of configuration.monitoring.additionalDataKeys) add(key);
  return keys;
}

/**
 * The configuration the previous plugin (5.x) cached, which uses the same
 * key names, as this plugin's.
 */
function configurationFromV1(v1) {
  if (!v1 || typeof v1 !== 'object' || Array.isArray(v1)) return null;
  const parsed = parseConfiguration({
    configVersion: v1.version,
    sendAisTargets: v1.sendAisTargets,
    monitoring: v1,
  });
  return parsed;
}

/**
 * The cache. With an `owner` tag, it is saved with the tag, and loads only a
 * configuration saved with it, or one saved with no tag if `adopt` is set.
 */
class ConfigurationStore {
  constructor(file, { owner = null, adopt = false } = {}) {
    this.file = file;
    this.owner = owner;
    this.adopt = adopt;
  }

  /** The cached configuration, or null. */
  load() {
    const cached = readJson(this.file);
    if (!cached || typeof cached !== 'object' || !this._owned(cached)) return null;
    return parseConfiguration(cached);
  }

  save(configuration) {
    writeJsonAtomic(this.file, this.owner ? { ...configuration, owner: this.owner } : configuration, { mode: 0o600 });
  }

  _owned(cached) {
    if (!this.owner) return true;
    return cached.owner === this.owner || (cached.owner === undefined && this.adopt);
  }
}

module.exports = {
  DEFAULT_MONITORING,
  DEFAULT_INTERVALS,
  MONITORING_KEYS,
  defaultConfiguration,
  parseConfiguration,
  sampledKeys,
  configurationFromV1,
  isSignalKPath,
  ConfigurationStore,
};
