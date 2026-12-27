'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { SampleStore, REOPEN_EVERY_MS } = require('../lib/store/sample-store');
const { Journal } = require('../lib/store/journal');
const { MemoryJournal } = require('../lib/store/memory-journal');
const { refuseSegmentWrites, cutShortSegmentWrites, fullDisk } = require('./helpers/faults');
const { tmpdir } = require('./helpers/tmp');

const sample = (t) => ({ t, position: { lat: 48.25, lon: -123.1 } });
const ts = (batch) => batch.samples.map((s) => s.t);
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

function setup(t, { memory, segmentBytes, maxBytes } = {}) {
  const dir = path.join(tmpdir(t), 'journal');
  const time = { now: 0 };
  const logs = [];
  const store = new SampleStore({
    openDisk: () => new Journal(dir, {
      fsync: false,
      ...(segmentBytes ? { segmentBytes } : {}),
      ...(maxBytes ? { maxBytes } : {}),
    }).open(),
    memory,
    now: () => time.now,
    log: (line) => logs.push(line),
  });
  const reopen = () => new Journal(dir, { fsync: false }).open();
  return { dir, store, time, logs, reopen };
}

test('a sample the disk refuses is kept in memory, sent, and acknowledged like any other', (t) => {
  const { store, logs } = setup(t);
  refuseSegmentWrites(t);
  store.append(sample(1));
  store.append(sample(2));
  assert.equal(store.count, 2);
  assert.equal(store.degraded, true);
  assert.equal(store.stats().inMemory, 2);
  assert.equal(store.stats().error, 'EROFS');
  assert.equal(logs.length, 1, 'said once, not every minute');
  const batch = store.peek(60);
  assert.deepEqual(ts(batch), [1, 2]);
  store.ack(batch);
  assert.equal(store.count, 0);
});

test('when the disk takes writes again, what waited in memory goes to it first, in order', (t) => {
  const { store, reopen } = setup(t);
  const lift = refuseSegmentWrites(t);
  store.append(sample(1));
  store.append(sample(2));
  lift();
  store.append(sample(3));
  assert.equal(store.stats().inMemory, 0);
  assert.equal(store.degraded, false);
  assert.deepEqual(ts(store.peek(60)), [1, 2, 3]);
  assert.deepEqual(ts(reopen().peek(60)), [1, 2, 3], 'on disk, surviving a restart');
});

test('the disk\'s backlog goes before what waits only in memory', (t) => {
  const { store } = setup(t);
  store.append(sample(1));
  refuseSegmentWrites(t);
  store.append(sample(2));
  assert.deepEqual([store.stats().onDisk, store.stats().inMemory], [1, 1]);
  assert.deepEqual(ts(store.peek(1)), [1]);
  assert.deepEqual(ts(store.peek(60)), [1, 2]);
  store.ack(store.peek(60));
  assert.equal(store.count, 0);
});

test('a write the disk cuts short loses nothing and stores nothing twice', (t) => {
  const { store, reopen } = setup(t);
  const lift = refuseSegmentWrites(t);
  for (let i = 1; i <= 9; i++) store.append(sample(i)); // nine wait in memory
  lift();
  // The ten then go to disk together, and the disk takes only part of them.
  const total = Array.from({ length: 10 }, (_, i) => Buffer.byteLength(`${JSON.stringify(sample(i + 1))}\n`))
    .reduce((a, b) => a + b, 0);
  const liftLimit = cutShortSegmentWrites(t, Math.floor(total * 0.7));
  store.append(sample(10));
  assert.equal(store.degraded, true);
  assert.equal(store.stats().error, 'EFBIG');
  assert.deepEqual([store.stats().onDisk, store.stats().inMemory], [0, 10], 'the cut-short segment went back');
  assert.deepEqual(ts(store.peek(60)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(ts(reopen().peek(60)), [], 'nothing half-written left on disk');
  liftLimit();
  store.append(sample(11));
  assert.equal(store.degraded, false);
  assert.deepEqual(ts(reopen().peek(60)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test('segments written whole before a failure stay on disk, and only the rest waits in memory', (t) => {
  const line = Buffer.byteLength(`${JSON.stringify(sample(1))}\n`);
  const { store, reopen } = setup(t, { segmentBytes: line * 4 });
  const lift = refuseSegmentWrites(t);
  for (let i = 1; i <= 9; i++) store.append(sample(i));
  lift();
  cutShortSegmentWrites(t, line * 4 + 10); // the first segment fits, the second is cut short
  store.append(sample(10));
  assert.deepEqual([store.stats().onDisk, store.stats().inMemory], [4, 6]);
  assert.deepEqual(ts(store.peek(60)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'each once, in order');
  assert.deepEqual(ts(reopen().peek(60)), [1, 2, 3, 4]);
});

test('a data directory that cannot be opened at start: memory, then the disk once it can be', (t) => {
  const base = tmpdir(t);
  const blocker = path.join(base, 'data');
  fs.writeFileSync(blocker, 'not a directory');
  const time = { now: 0 };
  const store = new SampleStore({
    openDisk: () => new Journal(path.join(blocker, 'journal'), { fsync: false }).open(),
    now: () => time.now,
  });
  assert.equal(store.disk, null);
  store.append(sample(1));
  assert.equal(store.stats().inMemory, 1);
  fs.unlinkSync(blocker); // the directory can be made now
  time.now += REOPEN_EVERY_MS - 1;
  store.append(sample(2));
  assert.equal(store.disk, null, 'not tried again before five minutes');
  time.now += 1;
  store.append(sample(3));
  assert.notEqual(store.disk, null);
  assert.equal(store.degraded, false);
  assert.deepEqual(ts(store.peek(60)), [1, 2, 3]);
});

test('memory is bounded: the oldest give way, counted', (t) => {
  const one = Buffer.byteLength(JSON.stringify(sample(1000))) + 1;
  const { store } = setup(t, { memory: new MemoryJournal({ maxBytes: one * 3 }) });
  refuseSegmentWrites(t);
  for (let i = 1000; i < 1005; i++) store.append(sample(i));
  assert.equal(store.count, 3);
  assert.equal(store.evicted, 2);
  assert.deepEqual(ts(store.peek(60)), [1002, 1003, 1004]);
});

test('a batch acknowledged after the disk came back still clears what it sent', (t) => {
  const { store } = setup(t);
  const lift = refuseSegmentWrites(t);
  store.append(sample(1));
  const inFlight = store.peek(60); // sent from memory...
  lift();
  store.append(sample(2)); // ...while the disk comes back and takes both
  store.ack(inFlight);
  // The copy that moved to disk goes again.
  assert.deepEqual(ts(store.peek(60)), [1, 2]);
  assert.equal(store.degraded, false);
});

test('a journal directory out of reach and back: its backlog waits, and is never written over', (t) => {
  if (isRoot) {
    t.skip('root reaches through permissions');
    return;
  }
  const { dir, store, reopen } = setup(t);
  store.append(sample(1));
  store.append(sample(2));
  fs.chmodSync(dir, 0o000); // not even a lookup
  try {
    assert.throws(() => store.peek(60), /EACCES/, 'uploads wait for access');
    store.append(sample(3));
    assert.equal(store.stats().inMemory, 1);
  } finally {
    fs.chmodSync(dir, 0o755);
  }
  store.append(sample(4));
  assert.deepEqual(ts(store.peek(60)), [1, 2, 3, 4]);
  assert.deepEqual(ts(reopen().peek(60)), [1, 2, 3, 4]);
});

test('on a full disk the journal\'s own oldest samples make the room it needs: it recovers by itself', (t) => {
  const line = Buffer.byteLength(`${JSON.stringify(sample(100))}\n`);
  const cap = line * 8;
  const { dir, store, reopen } = setup(t, { segmentBytes: line * 2, maxBytes: cap });
  for (let i = 100; i < 108; i++) store.append(sample(i)); // the journal at its size
  const lift = refuseSegmentWrites(t);
  for (let i = 108; i < 114; i++) store.append(sample(i)); // an outage: six wait in memory
  lift();
  fullDisk(t, dir, cap + line * 2); // then a full disk, with room for one segment more

  let last = 113;
  for (let attempt = 0; attempt < 10 && (attempt === 0 || store.degraded); attempt++) store.append(sample(++last));
  assert.equal(store.degraded, false, 'back on disk, every minute a segment further');
  assert.equal(store.stats().inMemory, 0);
  assert.ok(store.disk.bytes <= cap, `${store.disk.bytes} bytes, within ${cap}`);
  const kept = ts(reopen().peek(100));
  assert.equal(kept.length, 8);
  assert.deepEqual(kept, Array.from({ length: 8 }, (_, i) => last - 7 + i), 'the newest kept, in order; the oldest gave way');
});
