'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const {
  parseConfiguration, sampledKeys, configurationFromV1, defaultConfiguration, ConfigurationStore, DEFAULT_MONITORING,
} = require('../lib/uplink/config');
const { tmpdir } = require('./helpers/tmp');

const SERVED = {
  configVersion: 3,
  intervals: { telemetrySeconds: 60, aisSeconds: 300, metadataSeconds: 3600 },
  sendAisTargets: true,
  futureOption: true,
  monitoring: {
    ...DEFAULT_MONITORING,
    depthKey: 'environment.depth.belowKeel',
    additionalDataKeys: ['tanks.freshWater.0.currentLevel', 'propulsion.port.temperature', 'tanks.freshWater.0.currentLevel'],
  },
};

test('the served configuration is read, its keys each once', () => {
  const c = parseConfiguration(SERVED);
  assert.equal(c.configVersion, 3);
  assert.equal(c.sendAisTargets, true);
  assert.equal(c.monitoring.depthKey, 'environment.depth.belowKeel');
  assert.deepEqual(c.monitoring.additionalDataKeys, ['tanks.freshWater.0.currentLevel', 'propulsion.port.temperature']);
  const keys = sampledKeys(c);
  assert.equal(keys.length, 13);
  assert.ok(keys.includes('environment.depth.belowKeel'));
});

test('anything odd in it reads as a default, never as a path', () => {
  const c = parseConfiguration({
    configVersion: 'x',
    intervals: { telemetrySeconds: -5, aisSeconds: 'soon' },
    sendAisTargets: 'yes',
    monitoring: { depthKey: 'environment depth', pressureKey: '__proto__', additionalDataKeys: [42, 'a.b', 'x.__proto__.y', ''] },
  });
  assert.equal(c.configVersion, -1);
  assert.equal(c.intervals.telemetrySeconds, 60);
  assert.equal(c.intervals.aisSeconds, 300);
  assert.equal(c.sendAisTargets, false);
  assert.equal(c.monitoring.depthKey, null);
  assert.equal(c.monitoring.pressureKey, null);
  assert.deepEqual(c.monitoring.additionalDataKeys, ['a.b']);
  assert.equal(parseConfiguration(null), null);
  assert.equal(parseConfiguration([]), null);
});

test('with nothing known: the default paths, and no AIS', () => {
  const c = defaultConfiguration();
  assert.equal(c.sendAisTargets, false);
  assert.equal(sampledKeys(c).length, 11);
});

test('the 5.x cached configuration reads as this plugin\'s', () => {
  const v1 = {
    version: 8, depthKey: 'environment.depth.belowKeel', windSpeedKey: 'environment.wind.speedTrue',
    sendAisTargets: true, additionalDataKeys: ['electrical.batteries.service.current'],
  };
  const c = configurationFromV1(v1);
  assert.equal(c.configVersion, 8);
  assert.equal(c.sendAisTargets, true);
  assert.equal(c.monitoring.windSpeedKey, 'environment.wind.speedTrue');
  assert.deepEqual(c.monitoring.additionalDataKeys, ['electrical.batteries.service.current']);
});

test('the cache survives a restart', (t) => {
  const store = new ConfigurationStore(path.join(tmpdir(t), 'configuration.json'));
  assert.equal(store.load(), null);
  store.save(parseConfiguration(SERVED));
  assert.equal(store.load().configVersion, 3);
});
