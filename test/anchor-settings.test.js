'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { defaults, applyPatch, loadSettings, bowHeight } = require('../lib/anchor/settings');

const refused = (patch, reason, current = defaults(), options) => {
  assert.deepEqual(applyPatch(current, patch, options), { reason }, JSON.stringify(patch));
};
const applied = (patch, current = defaults(), options) => {
  const out = applyPatch(current, patch, options);
  assert.ok(out.settings, `${JSON.stringify(patch)}: ${out.reason}`);
  return out;
};

test('the defaults', () => {
  assert.deepEqual(defaults(), {
    usualRadius: null,
    lastRadius: null,
    nearEdge: { on: false, margin: 10 },
    antenna: null,
    bowHeight: null,
    stereo: { on: true, stereo: null, zones: null, high: 14 },
    plotters: { on: true },
  });
  const a = defaults();
  a.stereo.high = 3;
  assert.equal(defaults().stereo.high, 14, 'each a copy');
});

test('a patch is checked whole: nothing applies when one setting is refused', () => {
  const current = defaults();
  refused({ usualRadius: 30, bowHeight: 99 }, 'out_of_range', current);
  refused({ usualRadius: 30, nope: 1 }, 'invalid_setting', current);
  assert.deepEqual(current, defaults(), 'the settings given are left as they were');
  refused({}, 'invalid_setting');
  refused(null, 'invalid_setting');
  refused([{ usualRadius: 30 }], 'invalid_setting');
  refused({ lastRadius: 30 }, 'invalid_setting');
  const out = applied({ usualRadius: 30, bowHeight: 1.5 }, current);
  assert.deepEqual(out.changed, ['usualRadius', 'bowHeight']);
  assert.equal(out.settings.usualRadius, 30);
  assert.deepEqual(applied({ usualRadius: null }).changed, [], 'the same value');
});

test('the usual radius and the bow height', () => {
  for (const r of [null, 10, 1000, 42.5]) applied({ usualRadius: r });
  refused({ usualRadius: 9.9 }, 'out_of_range');
  refused({ usualRadius: 1001 }, 'out_of_range');
  refused({ usualRadius: '30' }, 'invalid_setting');
  refused({ usualRadius: Infinity }, 'invalid_setting');
  for (const h of [null, 0, 10, 2.25]) applied({ bowHeight: h });
  refused({ bowHeight: -0.1 }, 'out_of_range');
  refused({ bowHeight: 10.1 }, 'out_of_range');
  refused({ bowHeight: true }, 'invalid_setting');
});

test('near the edge: on, and a margin', () => {
  const out = applied({ nearEdge: { on: true } });
  assert.deepEqual(out.settings.nearEdge, { on: true, margin: 10 });
  assert.deepEqual(applied({ nearEdge: { margin: 25 } }, out.settings).settings.nearEdge, { on: true, margin: 25 });
  refused({ nearEdge: { margin: 0.5 } }, 'out_of_range');
  refused({ nearEdge: { on: 'yes' } }, 'invalid_setting');
  refused({ nearEdge: { on: true, colour: 'red' } }, 'invalid_setting');
  refused({ nearEdge: true }, 'invalid_setting');
});

test('names an object has from its prototype are not settings', () => {
  for (const key of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
    refused(JSON.parse(`{"${key}":"x"}`), 'invalid_setting');
  }
});

test('antenna offsets: both needed, for the receiver named, else the one followed, else refused', () => {
  refused({ antenna: { fromBow: 5 } }, 'invalid_setting');
  refused({ antenna: { fromBow: 101, fromCenter: 0 } }, 'out_of_range');
  refused({ antenna: { fromBow: -1, fromCenter: 0 } }, 'out_of_range');
  refused({ antenna: { fromBow: 5, fromCenter: 20.5 } }, 'out_of_range');
  refused({ antenna: { fromBow: 5, fromCenter: 0, source: '' } }, 'invalid_setting');
  refused({ antenna: { fromBow: 5, fromCenter: 0, height: 2 } }, 'invalid_setting');
  const bound = applied({ antenna: { fromBow: 5, fromCenter: -1 } }, defaults(), { currentSource: 'can0.receiver-a' });
  assert.deepEqual(bound.settings.antenna, { source: 'can0.receiver-a', fromBow: 5, fromCenter: -1 });
  refused({ antenna: { fromBow: 5, fromCenter: 1 } }, 'invalid_setting');
  refused({ antenna: { fromBow: 5, fromCenter: 1, source: null } }, 'invalid_setting');
  const named = applied({ antenna: { fromBow: 5, fromCenter: 1, source: 'can0.receiver-b' } }, defaults(), { currentSource: 'can0.receiver-a' });
  assert.equal(named.settings.antenna.source, 'can0.receiver-b');
  const unnamed = applied({ antenna: { fromBow: 5, fromCenter: 1, source: null } }, defaults(), { currentSource: 'can0.receiver-a' });
  assert.equal(unnamed.settings.antenna.source, 'can0.receiver-a');
  const moved = applied({ antenna: { fromBow: 7 } }, bound.settings, { currentSource: 'can0.receiver-b' });
  assert.deepEqual(moved.settings.antenna, { source: 'can0.receiver-a', fromBow: 7, fromCenter: -1 }, 'a change keeps its receiver');
  assert.equal(applied({ antenna: null }, bound.settings).settings.antenna, null);
});

test('the stereo: which, its zones and its volume', () => {
  assert.deepEqual(applied({ stereo: { zones: [3, 1] } }).settings.stereo.zones, [1, 3]);
  refused({ stereo: { zones: [1, 1] } }, 'invalid_setting');
  refused({ stereo: { zones: [] } }, 'invalid_setting');
  refused({ stereo: { zones: [5] } }, 'out_of_range');
  refused({ stereo: { zones: [1.5] } }, 'invalid_setting');
  assert.equal(applied({ stereo: { zones: null } }).settings.stereo.zones, null);
  assert.equal(applied({ stereo: { high: 24 } }).settings.stereo.high, 24);
  refused({ stereo: { high: 25 } }, 'out_of_range');
  refused({ stereo: { high: 0 } }, 'out_of_range');
  refused({ stereo: { high: 7.5 } }, 'invalid_setting');
  refused({ stereo: { low: 3 } }, 'invalid_setting');
  assert.deepEqual(applied({ stereo: { stereo: { name: 'Saloon', serial: 'S1' } } }).settings.stereo.stereo, { name: 'Saloon', serial: 'S1' });
  refused({ stereo: { stereo: {} } }, 'invalid_setting');
  refused({ stereo: { stereo: { address: '192.0.2.10' } } }, 'invalid_setting');
  refused({ stereo: { stereo: { name: 'x'.repeat(65) } } }, 'invalid_setting');
  assert.equal(applied({ stereo: { on: false } }).settings.stereo.on, false);
  assert.equal(applied({ plotters: { on: false } }).settings.plotters.on, false);
  refused({ plotters: { on: 1 } }, 'invalid_setting');
});

test('settings read back: each one kept when valid, else its default', () => {
  assert.deepEqual(loadSettings(null), defaults());
  const loaded = loadSettings({
    usualRadius: 5,
    lastRadius: 35,
    nearEdge: { on: true, margin: 20 },
    antenna: { source: 'can0.receiver-a', fromBow: 4, fromCenter: 0.5 },
    bowHeight: 'high',
    stereo: { on: true, zones: [9], high: 20 },
    plotters: { on: false },
    unknown: 1,
  });
  assert.equal(loaded.usualRadius, null);
  assert.equal(loaded.lastRadius, 35);
  assert.deepEqual(loaded.nearEdge, { on: true, margin: 20 });
  assert.deepEqual(loaded.antenna, { source: 'can0.receiver-a', fromBow: 4, fromCenter: 0.5 });
  assert.equal(loaded.bowHeight, null);
  assert.deepEqual(loaded.stereo, defaults().stereo, 'one bad field: the whole setting is its default');
  assert.deepEqual(loaded.plotters, { on: false });
  assert.equal('unknown' in loaded, false);
  assert.equal(loadSettings({ lastRadius: 5000 }).lastRadius, null);
  assert.equal(loadSettings({ antenna: { source: null, fromBow: 4, fromCenter: 0 } }).antenna, null, 'offsets for no receiver');
});

test('the bow height: the setting, else Signal K\'s paths in order, within range', () => {
  const values = { 'design.bowAnchorRollerHeight.value': 12, 'design.bowAnchorHeight.value': 1.4 };
  const selfValue = (p) => values[p];
  assert.deepEqual(bowHeight({ bowHeight: 0.8 }, selfValue), { value: 0.8, source: 'settings' });
  assert.deepEqual(bowHeight({ bowHeight: null }, selfValue), { value: 1.4, source: 'design.bowAnchorHeight' });
  values['design.bowAnchorRollerHeight.value'] = 1.2;
  assert.deepEqual(bowHeight({ bowHeight: null }, selfValue), { value: 1.2, source: 'design.bowAnchorRollerHeight' });
  assert.equal(bowHeight({ bowHeight: null }), null);
});
