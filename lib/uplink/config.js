/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The configuration Saillogger serves the boat: which Signal K paths to
 * sample, how often to report, whether to send AIS targets, whether the
 * boat is anchor-only, the phones that may open a session on the watch port
 * (local/phones.js), the relay that Anchor Alarm by Saillogger reaches the
 * boat through from ashore (relay/relay.js), and the id of her registered
 * device key of each kind. It is cached on disk, so the phones are known
 * across restarts and offline.
 *
 * The relay, anchorAlarm.relay, is { url, pass, expiresIn }: a wss:// URL,
 * the boat's pass for it, opaque, and the seconds it is good for from the
 * fetch. Saillogger works it out at each fetch; a configuration without
 * one, or with one that is not so, has none.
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
const RELAY_URL_MAX = 2048; // characters
const RELAY_PASS_MAX = 4096; // characters
// A sensor's own name can be in a path, with spaces and signs. Not a *: Signal K takes it for any path.
const PATH = /^[A-Za-z0-9_:-]+(\.[^*\u0000-\u001f\u007f\u2028\u2029]+)?$/;
const PATH_MAX = 200; // characters
const FORBIDDEN = /(^|\.)(__proto__|prototype|constructor)(\.|$)/;

function isSignalKPath(value) {
  return typeof value === 'string' && value.length <= PATH_MAX && PATH.test(value) && !FORBIDDEN.test(value);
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

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The relay a configuration's anchorAlarm block gives: { url, pass,
 * expiresIn } with a wss:// URL, a pass of 1 to 4,096 characters, and its
 * seconds above 0; else null.
 */
function relayFrom(anchorAlarm) {
  const relay = isObject(anchorAlarm) ? anchorAlarm.relay : null;
  if (!isObject(relay)) return null;
  const { url, pass, expiresIn } = relay;
  if (typeof url !== 'string' || url.length > RELAY_URL_MAX) return null;
  if (typeof pass !== 'string' || pass.length === 0 || pass.length > RELAY_PASS_MAX) return null;
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch (err) {
    return null;
  }
  if (parsed.protocol !== 'wss:' || !parsed.hostname) return null;
  return { url, pass, expiresIn };
}

/** Her phones and her relay, as the configuration's anchorAlarm block gives them: { phones, relay? }, the relay only when it has one. */
function anchorAlarmFrom(anchorAlarm, phones) {
  const relay = relayFrom(anchorAlarm);
  const block = { phones: phonesFrom(anchorAlarm, phones) };
  if (relay) block.relay = relay;
  return block;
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
 * One without a list of her phones keeps `phones`, those in hand; one
 * without a relay has none.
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
    anchorAlarm: anchorAlarmFrom(body.anchorAlarm, phones),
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
  relayFrom,
  sampledKeys,
  configurationFromV1,
  isSignalKPath,
  ConfigurationStore,
};
