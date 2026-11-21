'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { importV1, sampleFromV1Row } = require('../lib/legacy/v1');
const { Journal } = require('../lib/store/journal');
const { SampleStore } = require('../lib/store/sample-store');
const { refuseSegmentWrites } = require('./helpers/faults');
const { ConfigurationStore } = require('../lib/uplink/config');
const { tmpdir } = require('./helpers/tmp');

const V1_CONFIG = {
  version: 8,
  depthKey: 'environment.depth.belowKeel',
  waterTemperatureKey: 'environment.water.temperature',
  windSpeedKey: 'environment.wind.speedApparent',
  windDirectionKey: 'environment.wind.directionTrue',
  pressureKey: 'environment.outside.pressure',
  insideTemperatureKey: 'environment.inside.temperature',
  insideHumidityKey: 'environment.inside.humidity',
  batteryVoltageKey: 'electrical.batteries.service.voltage',
  batteryChargeKey: 'electrical.batteries.service.capacity.stateOfCharge',
  sendAisTargets: true,
  additionalDataKeys: ['tanks.freshWater.0.currentLevel'],
};

const ROW = {
  ts: Date.UTC(2026, 10, 19, 12, 0, 0),
  latitude: 48.253,
  longitude: -123.104,
  speedOverGround: 6.2,
  courseOverGroundTrue: 121.1,
  windSpeedApparent: 14.5,
  angleSpeedApparent: 35,
  portEngineHours: 1234.5,
  starboardEngineHours: null,
  additionalData: JSON.stringify({
    sog: 6.2, cog: 121.1, heading: 119.5, headingMagnetic: null,
    anchor: { position: null, radius: null },
    water: { depth: 12.5, temperature: 18 },
    wind: { speed: 14.5, direction: 270 },
    pressure: 1013.2,
    temperature: { inside: 21.5, outside: null },
    humidity: { inside: 55, outside: null },
    battery: { voltage: 13.2, charge: 87 },
    'tanks.freshWater.0.currentLevel': 0,
  }),
};

test('a 5.x row comes back in SI, the values under the paths they were sampled from', () => {
  const s = sampleFromV1Row(ROW, V1_CONFIG);
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-4, `${a} != ${b}`);
  assert.equal(s.t, ROW.ts);
  assert.deepEqual(s.position, { lat: 48.253, lon: -123.104 });
  close(s.sog, 6.2 / 1.94384);
  close(s.cog, 121.1 * Math.PI / 180);
  close(s.heading, 119.5 * Math.PI / 180);
  assert.equal(s.headingMagnetic, undefined);
  close(s.wind.aws, 14.5 / 1.94384);
  close(s.wind.awa, 35 * Math.PI / 180);
  assert.deepEqual(s.engineHours, { port: 1234.5 });
  assert.equal(s.anchor, undefined);
  close(s.values['environment.depth.belowKeel'], 12.5);
  close(s.values['environment.water.temperature'], 291.15);
  close(s.values['environment.outside.pressure'], 101320);
  close(s.values['environment.inside.temperature'], 294.65);
  close(s.values['environment.inside.humidity'], 0.55);
  close(s.values['electrical.batteries.service.capacity.stateOfCharge'], 0.87);
  close(s.values['environment.wind.directionTrue'], 270 * Math.PI / 180);
  assert.equal(s.values['tanks.freshWater.0.currentLevel'], 0);
});

test('5.x\'s zero wind without an angle is left out; rows without time or position are skipped', () => {
  const calm = sampleFromV1Row({ ...ROW, windSpeedApparent: 0, angleSpeedApparent: null, additionalData: null }, V1_CONFIG);
  assert.equal(calm.wind, undefined);
  assert.equal(sampleFromV1Row({ ...ROW, ts: 0 }, V1_CONFIG), null);
  assert.equal(sampleFromV1Row({ ...ROW, latitude: null }, V1_CONFIG), null);
  assert.equal(sampleFromV1Row({ ...ROW, latitude: 0, longitude: 0 }, V1_CONFIG), null);
});

test('the upgrade keeps what 5.x had waiting, seeds the configuration, and removes its files', (t) => {
  const dir = tmpdir(t);
  const rows = [{ ...ROW, ts: ROW.ts + 60000 }, ROW, { ts: 'junk' }];
  fs.writeFileSync(path.join(dir, 'saillogger_buffer.ndjson'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\nnot json\n`);
  fs.writeFileSync(path.join(dir, 'saillogger_config.json'), JSON.stringify(V1_CONFIG));
  for (const name of ['saillogger_v3.sqlite3', 'saillogger_v3.sqlite3-wal', 'saillogger_v3.sqlite3-shm', 'saillogger_v2.sqlite3']) {
    fs.writeFileSync(path.join(dir, name), 'x');
  }
  fs.writeFileSync(path.join(dir, 'unrelated.json'), '{}');
  const journal = new Journal(path.join(dir, 'journal'), { fsync: false }).open();
  const configStore = new ConfigurationStore(path.join(dir, 'configuration.json'));

  const result = importV1({ dataDir: dir, journal, configStore });
  assert.equal(result.imported, 2);
  assert.equal(result.skipped, 2);
  assert.deepEqual(journal.peek(10).samples.map((s) => s.t), [ROW.ts, ROW.ts + 60000], 'oldest first');
  assert.equal(configStore.load().monitoring.depthKey, 'environment.depth.belowKeel');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['configuration.json', 'journal', 'unrelated.json']);

  const again = importV1({ dataDir: dir, journal, configStore });
  assert.equal(again.imported, 0, 'once only');
  assert.equal(journal.count, 2);
});

test('a configuration this plugin already has is not overwritten by 5.x\'s', (t) => {
  const dir = tmpdir(t);
  const configStore = new ConfigurationStore(path.join(dir, 'configuration.json'));
  configStore.save({ configVersion: 5, intervals: {}, sendAisTargets: false, monitoring: { depthKey: 'environment.depth.belowSurface', additionalDataKeys: [] } });
  fs.writeFileSync(path.join(dir, 'saillogger_config.json'), JSON.stringify(V1_CONFIG));
  const journal = new Journal(path.join(dir, 'journal'), { fsync: false }).open();
  importV1({ dataDir: dir, journal, configStore });
  assert.equal(configStore.load().monitoring.depthKey, 'environment.depth.belowSurface');
});

test('an upgrade the disk cannot take keeps 5.x\'s files until its samples are on disk, readings included', (t) => {
  const dir = tmpdir(t);
  const buffer = path.join(dir, 'saillogger_buffer.ndjson');
  const v1Config = path.join(dir, 'saillogger_config.json');
  fs.writeFileSync(buffer, `${JSON.stringify(ROW)}\n${JSON.stringify({ ...ROW, ts: ROW.ts + 60000 })}\n`);
  fs.writeFileSync(v1Config, JSON.stringify(V1_CONFIG));
  const openStore = () => new SampleStore({ openDisk: () => new Journal(path.join(dir, 'journal'), { fsync: false }).open() });
  const configStore = new ConfigurationStore(path.join(dir, 'configuration.json'));

  const lift = refuseSegmentWrites(t); // the journal refuses writes during the upgrade
  const store = openStore();
  const first = importV1({ dataDir: dir, journal: store, configStore });
  assert.equal(first.imported, 2);
  assert.equal(store.stats().inMemory, 2, 'sent from memory meanwhile');
  assert.ok(fs.existsSync(buffer), 'the 5.x buffer stays: a restart now must not lose them');
  assert.ok(fs.existsSync(v1Config), 'and its configuration, which reads its readings back');

  lift(); // a restart, with a disk that writes
  const again = openStore();
  importV1({ dataDir: dir, journal: again, configStore });
  assert.equal(fs.existsSync(buffer), false);
  assert.equal(fs.existsSync(v1Config), false);
  const restored = new Journal(path.join(dir, 'journal'), { fsync: false }).open().peek(10).samples;
  assert.deepEqual(restored.map((s) => s.t), [ROW.ts, ROW.ts + 60000]);
  // The readings survive the second import, not only time and position.
  assert.equal(restored[0].values['environment.depth.belowKeel'], 12.5);
  assert.equal(restored[0].values['electrical.batteries.service.voltage'], 13.2);
  assert.equal(restored[0].values['tanks.freshWater.0.currentLevel'], 0);
});
