'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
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

test('a chosen reading keeps its name, whatever its sensor is called', () => {
  const chosen = ['environment.inside.Main Cabin.temperature', 'environment.inside.küche.temperature', 'electrical.batteries.LiFePO4 (stb) #1.voltage'];
  const c = parseConfiguration({ ...SERVED, monitoring: { insideTemperatureKey: chosen[0], additionalDataKeys: chosen } });
  assert.equal(c.monitoring.insideTemperatureKey, chosen[0]);
  assert.deepEqual(c.monitoring.additionalDataKeys, chosen);
  const refused = ['environment.*', 'environment.inside.*.temperature', 'a.b\nc', 'a.\u0000', 'a.(b\u2028c)', 'a.b\u2029c', `a.${'b'.repeat(200)}`, 'x.__proto__.y z', 'environment depth.x'];
  assert.deepEqual(parseConfiguration({ ...SERVED, monitoring: { additionalDataKeys: refused } }).monitoring.additionalDataKeys, []);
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

test('her relay is read from every configuration, and kept with the cache, owner-only: a wss:// URL, a pass of 1 to 4,096 characters, and its seconds above 0; else she has none', (t) => {
  const relay = { url: 'wss://relay.example.test/v1/boat', pass: 'an-opaque-pass', expiresIn: 10800 };
  const c = parseConfiguration({ ...SERVED, anchorAlarm: { phones: [], relay: { ...relay, futureField: 1 } } });
  assert.deepEqual(c.anchorAlarm, { phones: [], relay });
  const file = path.join(tmpdir(t), 'configuration.json');
  const store = new ConfigurationStore(file, { owner: 'tag' });
  store.save(c);
  assert.deepEqual(store.load().anchorAlarm, { phones: [], relay });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const longest = { ...relay, url: `wss://relay.example.test/${'a'.repeat(2048 - 25)}`, pass: 'p'.repeat(4096), expiresIn: 0.5 };
  assert.equal(longest.url.length, 2048);
  assert.deepEqual(parseConfiguration({ ...SERVED, anchorAlarm: { relay: longest } }).anchorAlarm, { phones: [], relay: longest });
  for (const [what, bad] of [
    ['ws://', { ...relay, url: 'ws://relay.example.test/v1/boat' }],
    ['https://', { ...relay, url: 'https://relay.example.test/v1/boat' }],
    ['not a URL', { ...relay, url: 'relay.example.test/v1/boat' }],
    ['no host', { ...relay, url: 'wss://' }],
    ['a URL too long', { ...relay, url: `${longest.url}a` }],
    ['no URL', { pass: relay.pass, expiresIn: relay.expiresIn }],
    ['an empty pass', { ...relay, pass: '' }],
    ['a pass that is not text', { ...relay, pass: 42 }],
    ['a pass too long', { ...relay, pass: 'p'.repeat(4097) }],
    ['no time left', { ...relay, expiresIn: 0 }],
    ['a time below 0', { ...relay, expiresIn: -5 }],
    ['a time that is not a number', { ...relay, expiresIn: '10800' }],
    ['a time that is not finite', { ...relay, expiresIn: Infinity }],
    ['no time', { url: relay.url, pass: relay.pass }],
    ['a URL alone', relay.url],
    ['a list', [relay]],
    ['null', null],
  ]) {
    assert.deepEqual(parseConfiguration({ ...SERVED, anchorAlarm: { phones: [], relay: bad } }).anchorAlarm, { phones: [] }, what);
  }
  assert.deepEqual(parseConfiguration(SERVED).anchorAlarm, { phones: [] }, 'not said: none');
  assert.deepEqual(defaultConfiguration().anchorAlarm, { phones: [] });
});
