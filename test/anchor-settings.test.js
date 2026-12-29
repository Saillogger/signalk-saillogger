'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { defaults, applyStereo, applyNmea2000, loadSettings } = require('../lib/anchor/settings');

const refused = (stereo, reason, current = defaults()) => {
  assert.deepEqual(applyStereo(current, stereo), { reason }, JSON.stringify(stereo));
};
const applied = (stereo, current = defaults()) => {
  const out = applyStereo(current, stereo);
  assert.ok(out.settings, `${JSON.stringify(stereo)}: ${out.reason}`);
  return out;
};

test('the defaults', () => {
  assert.deepEqual(defaults(), { stereo: { on: true, volume: 14 }, nmea2000: { on: true } });
  const a = defaults();
  a.stereo.volume = 3;
  a.nmea2000.on = false;
  assert.deepEqual([defaults().stereo.volume, defaults().nmea2000.on], [14, true], 'each a copy');
});

test('the stereo: on, volume or both, what is left out kept, nothing applied when one is refused', () => {
  const current = defaults();
  refused({ on: false, volume: 99 }, 'out_of_range', current);
  refused({ on: 'no', volume: 20 }, 'invalid', current);
  assert.deepEqual(current, defaults(), 'the settings given are left as they were');
  const both = applied({ on: false, volume: 20 }, current);
  assert.deepEqual(both, { settings: { ...current, stereo: { on: false, volume: 20 } }, changed: true });
  assert.deepEqual(applied({ on: false }).settings.stereo, { on: false, volume: 14 });
  assert.deepEqual(applied({ volume: 3 }).settings.stereo, { on: true, volume: 3 });
  assert.equal(applied({ volume: 14 }).changed, false, 'the same value');
  assert.deepEqual(applied({ volume: 18, zones: [1], name: 'Saloon' }).settings.stereo, { on: true, volume: 18 }, 'other members ignored');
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

test('the NMEA 2000 displays: on or off, the stereo\'s settings kept; anything else is invalid', () => {
  const current = { stereo: { on: false, volume: 20 }, nmea2000: { on: true } };
  assert.deepEqual(applyNmea2000(current, { on: false, volume: 3 }), { settings: { stereo: { on: false, volume: 20 }, nmea2000: { on: false } }, changed: true });
  assert.deepEqual(applyNmea2000(current, { on: true }), { settings: current, changed: false }, 'the same value');
  assert.deepEqual(current, { stereo: { on: false, volume: 20 }, nmea2000: { on: true } }, 'the settings given are left as they were');
  for (const nmea2000 of [undefined, null, true, 'on', [], {}, { volume: 20 }, { on: 1 }, { on: 'true' }, { on: null }]) {
    assert.deepEqual(applyNmea2000(current, nmea2000), { reason: 'invalid' }, JSON.stringify(nmea2000));
  }
});

test('settings read back: the stereo\'s and the displays\', each kept when valid, else its defaults', () => {
  assert.deepEqual(loadSettings(null), defaults());
  const saved = { stereo: { on: false, volume: 20 }, nmea2000: { on: false } };
  assert.deepEqual(loadSettings({ ...saved, usualRadius: 30, unknown: 1 }), saved);
  assert.deepEqual(loadSettings({ stereo: { on: false, volume: 20 } }), { stereo: { on: false, volume: 20 }, nmea2000: { on: true } }, 'as saved before the displays');
  for (const stereo of [undefined, { on: true, volume: 99 }, { on: true, high: 20 }]) {
    assert.deepEqual(loadSettings({ stereo, nmea2000: { on: false } }), { stereo: { on: true, volume: 14 }, nmea2000: { on: false } }, JSON.stringify(stereo));
  }
  for (const nmea2000 of [null, false, [], {}, { on: 'no' }]) {
    assert.deepEqual(loadSettings({ ...saved, nmea2000 }), { ...saved, nmea2000: { on: true } }, JSON.stringify(nmea2000));
  }
});
