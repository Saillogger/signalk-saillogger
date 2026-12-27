'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { boatIdentity, detectGx, detectPlatform, serialNumber } = require('../lib/vessel/identity');
const { availableKeys, KeyTracker } = require('../lib/vessel/available-keys');
const { FakeApp } = require('./helpers/fakes');

test('identity: what Signal K knows, and nothing in place of what it does not', () => {
  const app = new FakeApp({
    self: {
      name: 'TEST BOAT', mmsi: '111222333',
      design: { length: { value: { overall: 13.4 } }, beam: { value: 4.2 }, airHeight: { value: 19 }, aisShipType: { value: { id: 36, name: 'Sailing' } } },
    },
  });
  assert.deepEqual(boatIdentity(app), { name: 'TEST BOAT', mmsi: 111222333, length: 13, beam: 4, height: 19, shipType: 36 });
  assert.deepEqual(boatIdentity(new FakeApp({ self: {} })), {}, 'no name is sent rather than an identifier');
  assert.equal(boatIdentity(new FakeApp({ self: { mmsi: '123456789' } })).mmsi, undefined, 'a placeholder MMSI');
  assert.equal(boatIdentity(new FakeApp({ self: { mmsi: '11122233' } })).mmsi, undefined, 'eight digits');
  assert.equal(boatIdentity(new FakeApp({ self: { name: '   ' } })).name, undefined);
});

test('platform: a Victron GX by its product name and Venus OS version', () => {
  const files = { '/opt/victronenergy/version': 'v3.70\nVictron Energy\n20260301120000\n' };
  const platform = detectPlatform({
    signalkVersion: '2.27.0',
    exists: (f) => f === '/etc/venus',
    run: () => 'Cerbo GX\n',
    readFile: (f) => files[f] || null,
  });
  assert.equal(platform, 'Victron Cerbo GX (Venus OS v3.70, Signal K 2.27.0)');
  assert.ok(platform.includes('Victron'));
});

test('platform: a Raspberry Pi by its device tree, anything else by its CPU', () => {
  const pi = detectPlatform({
    signalkVersion: '2.37.0',
    exists: () => false,
    readFile: (f) => (f === '/sys/firmware/devicetree/base/model' ? 'Raspberry Pi 4 Model B Rev 1.4\0' : null),
  });
  assert.equal(pi, 'Raspberry Pi 4 Model B Rev 1.4 (Signal K 2.37.0)');
  const x86 = detectPlatform({
    exists: () => false,
    readFile: (f) => (f === '/proc/cpuinfo' ? 'processor\t: 0\nmodel name\t: Intel(R) N100\n' : null),
  });
  assert.equal(x86, 'Intel(R) N100');
});

test('a Victron GX: known by /etc/venus and named by product-name, read once for the platform and the boat check, the platform as before', () => {
  const ran = [];
  const onGx = {
    exists: (f) => f === '/etc/venus',
    run: (command) => {
      ran.push(command);
      return 'Ekrano GX\n';
    },
    readFile: (f) => (f === '/opt/victronenergy/version' ? 'v3.70\n' : null),
  };
  const gx = detectGx(onGx);
  assert.deepEqual(gx, { gx: true, gxName: 'Ekrano GX' });
  const platform = detectPlatform({ signalkVersion: '2.38.0', gx, ...onGx });
  assert.equal(platform, 'Victron Ekrano GX (Venus OS v3.70, Signal K 2.38.0)');
  assert.deepEqual(ran, ['/usr/bin/product-name'], 'read once');
  assert.equal(detectPlatform({ signalkVersion: '2.38.0', ...onGx }), platform, 'as when it reads them itself');

  const unnamed = detectGx({ exists: onGx.exists, run: () => null });
  assert.deepEqual(unnamed, { gx: true, gxName: null });
  assert.equal(detectPlatform({ gx: unnamed, readFile: () => null }), 'Victron GX device');
  const elsewhere = detectGx({ exists: () => false, run: () => assert.fail('product-name runs only on a GX') });
  assert.deepEqual(elsewhere, { gx: false, gxName: null });
  const pi = (f) => (f === '/sys/firmware/devicetree/base/model' ? 'Raspberry Pi 5 Model B Rev 1.0\0' : null);
  assert.equal(detectPlatform({ signalkVersion: '2.38.0', gx: elsewhere, readFile: pi }), 'Raspberry Pi 5 Model B Rev 1.0 (Signal K 2.38.0)');
});

test('serial number: the same machine id hash earlier versions sent', () => {
  const id = '0123456789abcdef0123456789abcdef';
  const expected = crypto.createHash('sha256').update(id).digest('hex');
  const both = { '/var/lib/dbus/machine-id': `${id}\n`, '/etc/machine-id': `${id}\n` };
  assert.equal(serialNumber({ platform: 'linux', readFile: (f) => both[f] ?? null, hostname: () => 'h' }), expected);
  const dbusOnly = { '/var/lib/dbus/machine-id': `${id}\n` };
  assert.equal(serialNumber({ platform: 'linux', readFile: (f) => dbusOnly[f] ?? null, hostname: () => 'h' }), expected);
  const neither = serialNumber({ platform: 'linux', readFile: () => null, hostname: () => 'MyBoat' });
  assert.equal(neither, crypto.createHash('sha256').update('myboat').digest('hex'));
});

test('available keys: numeric readings with their units, sorted', () => {
  const tree = {
    name: 'Test Boat',
    navigation: {
      position: { value: { latitude: 1, longitude: 2 }, $source: 'a', timestamp: 't' },
      speedOverGround: { value: 3.2, $source: 'a', timestamp: 't', meta: { units: 'm/s' } },
    },
    environment: { depth: { belowTransducer: { value: 12.5, $source: 'b', meta: { units: 'm' } } } },
    tanks: { freshWater: { 0: { currentLevel: { value: 0, timestamp: 't' } } } },
    notifications: { mob: { value: { state: 'alarm' }, timestamp: 't' } },
    electrical: { switches: { s1: { state: { value: true, $source: 'c' } } } },
  };
  assert.deepEqual(availableKeys(tree), [
    { key: 'environment.depth.belowTransducer', unit: 'm' },
    { key: 'navigation.speedOverGround', unit: 'm/s' },
    { key: 'tanks.freshWater.0.currentLevel' },
  ]);
  assert.deepEqual(availableKeys(null), []);
});

test('the key tracker counts up only when something new appears', () => {
  const k = new KeyTracker();
  assert.equal(k.update([{ key: 'a' }, { key: 'b' }]), true);
  assert.equal(k.version, 1);
  assert.equal(k.update([{ key: 'a' }]), false);
  assert.equal(k.update([{ key: 'a' }, { key: 'b' }, { key: 'c' }]), true);
  assert.equal(k.version, 2);
});
