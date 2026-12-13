'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { defaults, applyPatch, loadSettings } = require('../lib/anchor/settings');

const refused = (patch, reason, current = defaults()) => {
  assert.deepEqual(applyPatch(current, patch), { reason }, JSON.stringify(patch));
};
const applied = (patch, current = defaults()) => {
  const out = applyPatch(current, patch);
  assert.ok(out.settings, `${JSON.stringify(patch)}: ${out.reason}`);
  return out;
};

test('the defaults', () => {
  assert.deepEqual(defaults(), { stereo: { on: true, high: 14 } });
  const a = defaults();
  a.stereo.high = 3;
  assert.equal(defaults().stereo.high, 14, 'each a copy');
});

test('a patch is checked whole: nothing applies when one setting is refused', () => {
  const current = defaults();
  refused({ stereo: { on: false, high: 99 } }, 'out_of_range', current);
  refused({ stereo: { on: false }, nope: 1 }, 'invalid_setting', current);
  assert.deepEqual(current, defaults(), 'the settings given are left as they were');
  refused({}, 'invalid_setting');
  refused(null, 'invalid_setting');
  refused([{ stereo: { on: false } }], 'invalid_setting');
  for (const gone of [{ usualRadius: 30 }, { lastRadius: 30 }, { nearEdge: { on: true } }, { antenna: null }, { bowHeight: 1 }, { plotters: { on: false } }]) {
    refused(gone, 'invalid_setting');
  }
  const out = applied({ stereo: { on: false, high: 20 } }, current);
  assert.deepEqual(out.changed, ['stereo']);
  assert.deepEqual(out.settings.stereo, { on: false, high: 20 });
  assert.deepEqual(applied({ stereo: { high: 14 } }).changed, [], 'the same value');
});

test('names an object has from its prototype are not settings', () => {
  for (const key of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
    refused(JSON.parse(`{"${key}":"x"}`), 'invalid_setting');
  }
});

test('the stereo: on or off, and the alarm\'s volume', () => {
  assert.equal(applied({ stereo: { on: false } }).settings.stereo.on, false);
  refused({ stereo: { on: 1 } }, 'invalid_setting');
  assert.equal(applied({ stereo: { high: 24 } }).settings.stereo.high, 24);
  assert.equal(applied({ stereo: { high: 1 } }).settings.stereo.high, 1);
  refused({ stereo: { high: 25 } }, 'out_of_range');
  refused({ stereo: { high: 0 } }, 'out_of_range');
  refused({ stereo: { high: 7.5 } }, 'invalid_setting');
  refused({ stereo: { zones: [1] } }, 'invalid_setting');
  refused({ stereo: { stereo: { name: 'Saloon' } } }, 'invalid_setting');
  refused({ stereo: true }, 'invalid_setting');
});

test('settings read back: each one kept when valid, else its default', () => {
  assert.deepEqual(loadSettings(null), defaults());
  assert.deepEqual(loadSettings({ stereo: { on: false, high: 20 }, usualRadius: 30, unknown: 1 }), { stereo: { on: false, high: 20 } });
  assert.deepEqual(loadSettings({ stereo: { on: true, high: 99 } }).stereo, defaults().stereo, 'one bad field: the whole setting is its default');
});
