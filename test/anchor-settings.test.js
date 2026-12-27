'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { defaults, applyStereo, loadSettings } = require('../lib/anchor/settings');

const refused = (stereo, reason, current = defaults()) => {
  assert.deepEqual(applyStereo(current, stereo), { reason }, JSON.stringify(stereo));
};
const applied = (stereo, current = defaults()) => {
  const out = applyStereo(current, stereo);
  assert.ok(out.settings, `${JSON.stringify(stereo)}: ${out.reason}`);
  return out;
};

test('the defaults', () => {
  assert.deepEqual(defaults(), { stereo: { on: true, volume: 14 } });
  const a = defaults();
  a.stereo.volume = 3;
  assert.equal(defaults().stereo.volume, 14, 'each a copy');
});

test('the stereo: on, volume or both, what is left out kept, nothing applied when one is refused', () => {
  const current = defaults();
  refused({ on: false, volume: 99 }, 'out_of_range', current);
  refused({ on: 'no', volume: 20 }, 'invalid', current);
  assert.deepEqual(current, defaults(), 'the settings given are left as they were');
  const both = applied({ on: false, volume: 20 }, current);
  assert.deepEqual(both, { settings: { stereo: { on: false, volume: 20 } }, changed: true });
  assert.deepEqual(applied({ on: false }).settings.stereo, { on: false, volume: 14 });
  assert.deepEqual(applied({ volume: 3 }).settings.stereo, { on: true, volume: 3 });
  assert.equal(applied({ volume: 14 }).changed, false, 'the same value');
  assert.deepEqual(applied({ volume: 18, zones: [1], name: 'Saloon' }).settings, { stereo: { on: true, volume: 18 } }, 'other members ignored');
});

test('the stereo: missing, or neither member, is invalid', () => {
  for (const stereo of [undefined, null, true, 7, 'on', [], [{ on: false }], {}, { zones: [1] }]) refused(stereo, 'invalid');
  for (const key of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
    refused(JSON.parse(`{"${key}":"x"}`), 'invalid');
  }
});

test('the volume: an integer from 1 to 24, else out of range; not an integer, invalid', () => {
  assert.equal(applied({ volume: 24 }).settings.stereo.volume, 24);
  assert.equal(applied({ volume: 1 }).settings.stereo.volume, 1);
  for (const volume of [25, 0, -1, 1000]) refused({ volume }, 'out_of_range');
  for (const volume of [7.5, 0.5, 24.5, Infinity, -Infinity, NaN, '18', null, true, {}]) refused({ volume }, 'invalid');
  for (const on of [1, 'true', null]) refused({ on }, 'invalid');
});

test('settings read back: kept when valid, else the defaults', () => {
  assert.deepEqual(loadSettings(null), defaults());
  assert.deepEqual(loadSettings({ stereo: { on: false, volume: 20 }, usualRadius: 30, unknown: 1 }), { stereo: { on: false, volume: 20 } });
  assert.deepEqual(loadSettings({ stereo: { on: true, volume: 99 } }), defaults());
  assert.deepEqual(loadSettings({ stereo: { on: true, high: 20 } }), defaults());
});
