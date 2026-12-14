'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const path = require('path');
const {
  parseConfiguration, sampledKeys, configurationFromV1, defaultConfiguration, ConfigurationStore, DEFAULT_MONITORING,
} = require('../lib/uplink/config');
const { keyIdOf } = require('../lib/pairing/device-key');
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

/** A phone as her phones list has it. */
function listedPhone(role = 'crew', member = '4821') {
  const { kty, crv, x, y } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' });
  const key = { kty, crv, x, y };
  return { keyId: keyIdOf(key), key, role, member };
}

test('her phones and her registered device keys are read from every configuration, and kept with the cache', (t) => {
  const owner = listedPhone('owner', '7');
  const crew = listedPhone();
  const c = parseConfiguration({
    ...SERVED,
    anchorAlarm: { phones: [owner, { ...crew, role: 'guest' }, crew], futureField: 1 },
    deviceKeys: { plugin: 'ilw8v6wwvf67VvRcLS_eZkdmxHLv6_xiqExBJ9mlETs', link: 42 },
  });
  assert.deepEqual(c.anchorAlarm, { phones: [owner, crew] }, 'an entry that is not right is left out');
  assert.deepEqual(c.deviceKeys, { plugin: 'ilw8v6wwvf67VvRcLS_eZkdmxHLv6_xiqExBJ9mlETs' });
  const store = new ConfigurationStore(path.join(tmpdir(t), 'configuration.json'), { owner: 'tag' });
  store.save(c);
  assert.deepEqual(store.load().anchorAlarm, { phones: [owner, crew] });
  assert.deepEqual(store.load().deviceKeys, c.deviceKeys);

  const none = parseConfiguration(SERVED);
  assert.deepEqual(none.anchorAlarm, { phones: [] }, 'no list: no phones');
  assert.equal(none.deviceKeys, null, 'not said');
  assert.deepEqual(parseConfiguration({ ...SERVED, deviceKeys: {} }).deviceKeys, {}, 'she has no key');
  assert.deepEqual(parseConfiguration({ ...SERVED, anchorAlarm: { phones: 'all' }, deviceKeys: ['x'] }).anchorAlarm, { phones: [] });
  assert.deepEqual(parseConfiguration(SERVED, [owner]).anchorAlarm, { phones: [owner] }, 'no list: the phones in hand stay');
  assert.deepEqual(parseConfiguration({ ...SERVED, anchorAlarm: { phones: null } }, [owner]).anchorAlarm, { phones: [owner] });
  assert.deepEqual(parseConfiguration({ ...SERVED, anchorAlarm: { phones: [] } }, [owner]).anchorAlarm, { phones: [] }, 'an empty list: none');
  assert.deepEqual(defaultConfiguration().anchorAlarm, { phones: [] });
  assert.equal(defaultConfiguration().deviceKeys, null);
  assert.deepEqual(configurationFromV1({ version: 8 }).anchorAlarm, { phones: [] });
});
