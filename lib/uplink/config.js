/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The configuration Saillogger serves the boat: which Signal K paths to
 * sample, how often to report, and whether to send AIS targets. It is cached
 * on disk.
 */

'use strict';

const { writeJsonAtomic, readJson } = require('../store/atomic-file');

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
    monitoring: { ...DEFAULT_MONITORING, additionalDataKeys: [] },
  };
}

function positiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** The configuration from a GET /configuration body, or null if unreadable. */
function parseConfiguration(body) {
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
    monitoring,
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

class ConfigurationStore {
  constructor(file) {
    this.file = file;
  }

  /** The cached configuration, or null. */
  load() {
    const cached = readJson(this.file);
    return cached ? parseConfiguration(cached) : null;
  }

  save(configuration) {
    writeJsonAtomic(this.file, configuration);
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
