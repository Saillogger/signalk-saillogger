'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { defaults, applyStereo, applyNmea2000, loadSettings } = require('../lib/anchor/settings');

const SERIAL = '1234567890';
// The stereo's zones to choose from, as the state tells them (stereo.js's zones()).
const KNOWN = { serial: SERIAL, zones: [{ zone: 1, name: 'Saloon', on: true }, { zone: 2, name: 'Cockpit', on: true }, { zone: 4, name: 'Bow', on: true }] };

const refused = (stereo, reason, current = defaults(), known = null) => {
  assert.deepEqual(applyStereo(current, stereo, known), { reason }, JSON.stringify(stereo));
};
const applied = (stereo, current = defaults(), known = null) => {
  const out = applyStereo(current, stereo, known);
  assert.ok(out.settings, `${JSON.stringify(stereo)}: ${out.reason}`);
  return out;
};

test('the defaults', () => {
  assert.deepEqual(defaults(), { stereo: { on: true, volume: 9 }, nmea2000: { on: true } });
  const a = defaults();
  a.stereo.volume = 3;
  a.nmea2000.on = false;
  assert.deepEqual([defaults().stereo.volume, defaults().nmea2000.on], [9, true], 'each a copy');
});

test('the stereo: on, volume or both, what is left out kept, nothing applied when one is refused', () => {
  const current = defaults();
  refused({ on: false, volume: 99 }, 'out_of_range', current);
  refused({ on: 'no', volume: 20 }, 'invalid', current);
  assert.deepEqual(current, defaults(), 'the settings given are left as they were');
  const both = applied({ on: false, volume: 20 }, current);
  assert.deepEqual(both, { settings: { ...current, stereo: { on: false, volume: 20 } }, changed: true });
  assert.deepEqual(applied({ on: false }).settings.stereo, { on: false, volume: 9 });
  assert.deepEqual(applied({ volume: 3 }).settings.stereo, { on: true, volume: 3 });
  assert.equal(applied({ volume: 9 }).changed, false, 'the same value');
  assert.deepEqual(applied({ volume: 18, name: 'Saloon' }).settings.stereo, { on: true, volume: 18 }, 'other members ignored');
});

/** KNOWN, as the state tells it with zones `on` chosen; and a command's zones, those turned on and off. */
const known = (...on) => ({ ...KNOWN, zones: KNOWN.zones.map((z) => ({ ...z, on: on.includes(z.zone) })) });
const turned = (on, off = []) => [...on.map((zone) => ({ zone, on: true })), ...off.map((zone) => ({ zone, on: false }))];

test('the stereo\'s zones: each one named turned on or off, the others as they are, kept with the stereo they were chosen on, and through a change of anything else; all of them on, no choice', () => {
  const some = applied({ zones: turned([], [2]) }, defaults(), KNOWN);
  const zones = { serial: SERIAL, on: [1, 4] };
  assert.deepEqual(some, { settings: { ...defaults(), stereo: { on: true, volume: 9, zones } }, changed: true });
  assert.deepEqual(applied({ volume: 20 }, some.settings).settings.stereo, { on: true, volume: 20, zones });
  assert.deepEqual(applied({ on: false }, some.settings).settings.stereo, { on: false, volume: 9, zones });
  const then = (...change) => applied({ zones: turned(...change) }, some.settings, known(1, 4));
  assert.deepEqual(then([], [4]).settings.stereo.zones, { serial: SERIAL, on: [1] });
  assert.deepEqual(then([2], [1, 4]).settings.stereo.zones, { serial: SERIAL, on: [2] }, 'one on as the others go off');
  assert.equal(then([1], [2]).changed, false, 'as they are');
  assert.deepEqual(applied({ zones: turned([1], [2]) }, some.settings, { ...KNOWN, zones: known(1).zones.slice(0, 2) }), { settings: some.settings, changed: false },
    'as they are: zone 4, disabled on the stereo since, stays chosen');
  assert.deepEqual(then([2]), { settings: defaults(), changed: true }, 'all of them on');
  assert.deepEqual(applied({ on: false, volume: 3, zones: [{ zone: 4, on: false, name: 'Bow' }] }, some.settings, known(1, 4)).settings.stereo,
    { on: false, volume: 3, zones: { serial: SERIAL, on: [1] } }, 'with the rest, other members ignored');
  assert.deepEqual(applied({ zones: turned([], [2]) }, some.settings, { ...KNOWN, serial: '2222222222' }), {
    settings: { ...defaults(), stereo: { on: true, volume: 9, zones: { serial: '2222222222', on: [1, 4] } } }, changed: true,
  }, 'the same numbers on another stereo');
  assert.equal(applied({ zones: turned([1, 2, 4]) }, defaults(), KNOWN).changed, false, 'all of them, as it was');
});

test('the stereo\'s zones: with none named, one it has not told or none left on, invalid, and so is any while it has told none; nothing applied', () => {
  const bad = [
    [], turned([3]), turned([1, 3]), turned([], [1, 2, 4]), [1], [null], [[1, true]], [{ zone: 1 }], [{ on: false }], [{ zone: '1', on: false }],
    [{ zone: 1, on: 'no' }], [{ zone: 1, on: 0 }], [...turned([], [1]), null], { zone: 1, on: false }, { 0: { zone: 1, on: false }, length: 1 }, 1, '1', null, true, {},
  ];
  for (const zones of bad) {
    refused({ zones }, 'invalid', defaults(), KNOWN);
    refused({ volume: 20, zones }, 'invalid', defaults(), KNOWN);
  }
  refused({ zones: turned([], [1]) }, 'invalid', defaults(), known(1));
  refused({ zones: turned([1]) }, 'invalid', defaults(), { serial: SERIAL, zones: [] });
  refused({ zones: turned([1]) }, 'invalid');
});

test('the stereo: missing, or no member it has, is invalid', () => {
  for (const stereo of [undefined, null, true, 7, 'on', [], [{ on: false }], {}, { zones: turned([1]) }]) refused(stereo, 'invalid');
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
    assert.deepEqual(loadSettings({ stereo, nmea2000: { on: false } }), { stereo: { on: true, volume: 9 }, nmea2000: { on: false } }, JSON.stringify(stereo));
  }
  for (const nmea2000 of [null, false, [], {}, { on: 'no' }]) {
    assert.deepEqual(loadSettings({ ...saved, nmea2000 }), { ...saved, nmea2000: { on: true } }, JSON.stringify(nmea2000));
  }
});

test('settings read back: the stereo\'s zones chosen, kept when valid, else left out, so that every zone sounds', () => {
  const read = (zones) => loadSettings({ stereo: { on: true, volume: 20, zones } }).stereo;
  const chosen = { serial: SERIAL, on: [2, 4] };
  assert.deepEqual(read({ ...chosen, unknown: 1 }), { on: true, volume: 20, zones: chosen });
  const bad = [
    null, true, [2, 4], {}, { serial: SERIAL }, { on: [2] }, { serial: 'no serial', on: [2] },
    ...[[], [0], [5], [2, 5], [1.5], ['2'], 2, null].map((on) => ({ serial: SERIAL, on })),
  ];
  for (const zones of bad) assert.deepEqual(read(zones), { on: true, volume: 20 }, JSON.stringify(zones));
});
