'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { StateStore, MemoryStateStore, parseState, VERSION } = require('../lib/anchor/store');
const { defaults } = require('../lib/anchor/settings');
const { tmpdir } = require('./helpers/tmp');
const { EQUATOR } = require('./helpers/anchor');

const WATCH = {
  watchId: 'W1',
  revision: 2,
  anchor: { ...EQUATOR },
  placed: 'bow',
  radius: 40,
  droppedAt: 1000,
  changedAt: 2000,
  by: { via: 'app', member: 'M' },
  furthest: { distance: 31.5, position: { lat: 0.0002, lon: -140 }, at: 1500 },
};

function data(extra = {}) {
  return {
    watch: WATCH,
    lastWatchId: 'W1',
    settings: { ...defaults(), lastRadius: 40 },
    results: [['c1', { id: 'c1', status: 'applied', watchId: 'W1' }]],
    lines: { watchId: 'W1', entries: [{ seq: 4, t: 1, k: 'adjust' }] },
    ...extra,
  };
}

test('saved whole, read back the same, only by its owner', (t) => {
  const store = new StateStore(tmpdir(t));
  assert.deepEqual(store.load(), { status: 'missing' });
  store.save(data());
  const raw = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  assert.equal(raw.v, VERSION);
  if (process.platform !== 'win32') assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  const loaded = store.load();
  assert.equal(loaded.status, 'ok');
  assert.deepEqual(loaded.data.watch, WATCH);
  assert.equal(loaded.data.settings.lastRadius, 40);
  assert.deepEqual(loaded.data.results, data().results);
  assert.deepEqual(loaded.data.lines, data().lines);
  assert.equal(loaded.data.recovery, null);
  assert.deepEqual(fs.readdirSync(path.dirname(store.file)), ['state.json'], 'no temporary file left');
});

test('a file that cannot be read is corrupt, and is set aside', (t) => {
  const store = new StateStore(tmpdir(t));
  for (const text of ['{"v":1,', '[]', '{}', '{"v":0}', '{"v":"1"}', '{"v":1,"watch":{"watchId":"W1"}}', 'null']) {
    fs.writeFileSync(store.file, text);
    assert.deepEqual(store.load(), { status: 'corrupt' }, text);
  }
  assert.equal(store.setAsideKept(), false);
  store.setAside();
  assert.ok(fs.existsSync(`${store.file}.corrupt`));
  assert.equal(store.setAsideKept(), true);
  assert.deepEqual(store.load(), { status: 'missing' });
});

test('a file from a newer version is newer, and is left alone', (t) => {
  const store = new StateStore(tmpdir(t));
  fs.writeFileSync(store.file, JSON.stringify({ v: VERSION + 1, watch: 'whatever' }));
  assert.deepEqual(store.load(), { status: 'newer', v: VERSION + 1 });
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
  assert.throws(() => store.save(data({ lastWatchId: 'W2' })), { code: 'ENOSPC' });
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(store.file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.dirname(store.file)), ['state.json']);
});

test('what is read back is checked field by field', () => {
  assert.equal(parseState({ watch: { ...WATCH, revision: 0 } }), null);
  assert.equal(parseState({ watch: { ...WATCH, anchor: { lat: 0, lon: 0 } } }), null);
  for (const radius of [-1, 9.9, 1000.1, 30000]) assert.equal(parseState({ watch: { ...WATCH, radius } }), null, `radius ${radius}`);
  for (const watchId of ['', '../W1', 'W1/x', 'W 1', 'x'.repeat(65), 7]) assert.equal(parseState({ watch: { ...WATCH, watchId } }), null, `watch ${watchId}`);
  assert.equal(parseState({ watch: null, lastWatchId: '../W1' }).lastWatchId, null);
  assert.equal(parseState({ watch: null, lines: { watchId: '../W1', entries: [{ seq: 3, k: 'adjust' }] } }).lines, null);
  const odd = parseState({
    watch: { ...WATCH, placed: 'sideways', furthest: { distance: 'far' }, by: 'someone' },
    lastWatchId: '',
    results: [['c1', { status: 'applied' }], ['c2', { status: 'pending' }], 'c3', [4, { status: 'failed' }], ['c4', { status: 'failed' }, false], ['c5', { status: 'applied' }, 'no']],
    lines: { watchId: 'W1', entries: [{ seq: 0, k: 'x' }, { seq: 2 }, { seq: 3, k: 'adjust' }] },
    recovery: { since: 5, notice: true, cutoff: 'yes' },
  });
  assert.equal(odd.watch.placed, 'coordinates');
  assert.equal(odd.watch.furthest, null);
  assert.equal(odd.watch.by, null);
  assert.equal(odd.lastWatchId, null);
  assert.deepEqual(odd.results, [['c1', { status: 'applied' }], ['c4', { status: 'failed' }, false], ['c5', { status: 'applied' }]]);
  assert.deepEqual(odd.lines, { watchId: 'W1', entries: [{ seq: 3, k: 'adjust' }] });
  assert.deepEqual(odd.recovery, { since: 5, notice: true, cutoff: false });
  assert.equal(parseState({ watch: null, recovery: { notice: false, cutoff: false } }).recovery, null);
  assert.equal(parseState({ watch: null, lines: { watchId: 'W1', entries: [] } }).lines, null);
});

test('a store in memory: a copy each way, and a failure to order', () => {
  const store = new MemoryStateStore();
  assert.deepEqual(store.load(), { status: 'missing' });
  const saved = data();
  store.save(saved);
  saved.lastWatchId = 'changed';
  assert.equal(store.load().data.lastWatchId, 'W1');
  store.failure = Object.assign(new Error('EROFS'), { code: 'EROFS' });
  assert.throws(() => store.save(data()), { code: 'EROFS' });
  assert.equal(store.saves, 1);
});
