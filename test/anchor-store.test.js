'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { StateStore, armedOnDisk } = require('../lib/anchor/store');
const { defaults } = require('../lib/anchor/settings');
const { tmpdir } = require('./helpers/tmp');
const { EQUATOR } = require('./helpers/anchor');

const WATCH = {
  watchId: 'MKiJMmCVB4jDANAO7c6JP_',
  revision: 2,
  anchor: { ...EQUATOR },
  radius: 40,
  furthest: 31.5,
  furthestAt: Date.UTC(2026, 10, 20, 13, 40),
};

function data(extra = {}) {
  return { watch: WATCH, settings: { stereo: { on: false, volume: 20 }, nmea2000: { on: false } }, ...extra };
}

function write(store, value) {
  fs.writeFileSync(store.file, typeof value === 'string' ? value : JSON.stringify(value));
}

test('saved whole, read back the same, only by its owner', (t) => {
  const store = new StateStore(tmpdir(t));
  assert.equal(store.load(), null);
  store.save(data());
  const raw = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  assert.equal(raw.v, 1);
  if (process.platform !== 'win32') assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  assert.deepEqual(store.load(), data());
  assert.deepEqual(fs.readdirSync(path.dirname(store.file)), ['state.json'], 'no temporary file left');
  assert.equal(armedOnDisk(store.dir), true);
  store.save(data({ watch: null }));
  assert.equal(armedOnDisk(store.dir), false);
});

test('a file saved by 6.0, before the NMEA 2000 displays: its watch and the stereo\'s settings kept, the displays on', (t) => {
  const store = new StateStore(tmpdir(t));
  write(store, { v: 1, watch: WATCH, settings: { stereo: { on: false, volume: 20 } } });
  assert.deepEqual(store.load(), data({ settings: { stereo: { on: false, volume: 20 }, nmea2000: { on: true } } }));
});

test('a volume of 14 saved by 6.0 or 6.1, whose default it was, is kept', (t) => {
  const store = new StateStore(tmpdir(t));
  write(store, { v: 1, watch: null, settings: { stereo: { on: true, volume: 14 }, nmea2000: { on: true } } });
  assert.deepEqual(store.load().settings.stereo, { on: true, volume: 14 });
});

test('the stereo\'s zones chosen: saved and read back; a file saved before them, every zone', (t) => {
  const store = new StateStore(tmpdir(t));
  const chosen = { on: true, volume: 20, zones: { serial: '1234567890', on: [2, 4] } };
  store.save(data({ settings: { stereo: chosen, nmea2000: { on: true } } }));
  assert.deepEqual(store.load().settings.stereo, chosen);
  store.save(data());
  assert.deepEqual(store.load().settings.stereo, { on: false, volume: 20 });
});

test('a file that cannot be used, or from a newer version, throws, and is set aside', (t) => {
  const store = new StateStore(tmpdir(t));
  for (const text of ['{"v":1,', '[]', '{}', '{"v":0}', '{"v":"1"}', '{"v":1,"watch":{"watchId":"W1"}}', 'null', '{"v":2,"watch":null}']) {
    write(store, text);
    assert.throws(() => store.load(), Error, text);
    assert.equal(armedOnDisk(store.dir), false, text);
  }
  store.setAside();
  assert.ok(fs.existsSync(`${store.file}.corrupt`));
  assert.equal(store.load(), null);
});

test('a file that cannot be read at all throws', (t) => {
  const store = new StateStore(tmpdir(t));
  fs.mkdirSync(store.file);
  assert.throws(() => store.load(), { code: 'EISDIR' });
});

test('a save that fails leaves the file before it', (t) => {
  const store = new StateStore(tmpdir(t));
  store.save(data());
  const before = fs.readFileSync(store.file, 'utf8');
  const write = fs.writeSync;
  t.mock.method(fs, 'writeSync', function writeSync(fd, buffer, offset, length, ...rest) {
    write.call(fs, fd, buffer, offset, Math.min(length, 10), ...rest);
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  });
  assert.throws(() => store.save(data({ watch: null })), { code: 'ENOSPC' });
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(store.file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.dirname(store.file)), ['state.json']);
});

test('what is read back is checked field by field', (t) => {
  const store = new StateStore(tmpdir(t));
  const loads = (watch) => {
    write(store, { v: 1, watch });
    return store.load();
  };
  const bad = [
    { revision: 0 }, { anchor: { lat: 0, lon: 0 } },
    ...[-1, 9.9, 1000.1, 30000].map((radius) => ({ radius })),
    ...['', '../W1', 'W1/x', 'W 1', 'x'.repeat(65), 7].map((watchId) => ({ watchId })),
  ];
  for (const fields of bad) assert.throws(() => loads({ ...WATCH, ...fields }), Error, JSON.stringify(fields));
  for (const furthest of [-1, 'far', { distance: 31.5 }, undefined]) {
    assert.deepEqual(loads({ ...WATCH, furthest }).watch, { ...WATCH, furthest: null, furthestAt: null }, JSON.stringify(furthest));
  }
  for (const furthestAt of [undefined, null, 'yesterday', -1, Date.UTC(2020, 0, 1), Date.UTC(2100, 0, 1), Infinity]) {
    assert.deepEqual(loads({ ...WATCH, furthestAt }).watch, { ...WATCH, furthestAt: null }, `saved before it, or not a time: ${furthestAt}`);
  }
  const odd = loads({ ...WATCH, placed: 'bow', by: 'someone' });
  assert.deepEqual(odd.watch, WATCH, 'what a watch does not have is left out');
  assert.deepEqual(odd.settings, defaults());
});
