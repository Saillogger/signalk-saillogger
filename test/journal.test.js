'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Journal } = require('../lib/store/journal');
const { cutShortSegmentWrites } = require('./helpers/faults');
const { tmpdir } = require('./helpers/tmp');

const sample = (t) => ({ t, position: { lat: 48.25, lon: -123.1 } });

function open(dir, options) {
  return new Journal(dir, { fsync: false, ...options }).open();
}

test('samples come back oldest first and go once acknowledged', (t) => {
  const dir = tmpdir(t);
  const j = open(dir);
  for (let i = 1; i <= 5; i++) j.append(sample(i));
  assert.equal(j.count, 5);

  const batch = j.peek(3);
  assert.deepEqual(batch.samples.map((s) => s.t), [1, 2, 3]);
  assert.equal(j.count, 5, 'peeking removes nothing');
  j.ack(batch);
  assert.equal(j.count, 2);
  assert.deepEqual(j.peek(10).samples.map((s) => s.t), [4, 5]);
});

test('what waits survives a restart, and what was acknowledged stays gone', (t) => {
  const dir = tmpdir(t);
  let j = open(dir);
  for (let i = 1; i <= 4; i++) j.append(sample(i));
  j.ack(j.peek(2));

  j = open(dir);
  assert.equal(j.count, 2);
  assert.deepEqual(j.peek(10).samples.map((s) => s.t), [3, 4]);
});

test('segments rotate, and one with nothing left to send is deleted', (t) => {
  const dir = tmpdir(t);
  const j = open(dir, { segmentBytes: 200 });
  for (let i = 1; i <= 12; i++) j.append(sample(i));
  const before = fs.readdirSync(dir).filter((n) => n.endsWith('.ndjson'));
  assert.ok(before.length > 2, `expected several segments, got ${before.length}`);

  let batch;
  while ((batch = j.peek(5)).lines > 0) j.ack(batch);
  assert.equal(j.count, 0);
  const after = fs.readdirSync(dir).filter((n) => n.endsWith('.ndjson'));
  assert.equal(after.length, 1, 'only the newest segment stays, to append to');

  j.append(sample(13));
  assert.deepEqual(open(dir).peek(10).samples.map((s) => s.t), [13]);
});

test('a batch can span segments', (t) => {
  const dir = tmpdir(t);
  const j = open(dir, { segmentBytes: 120 });
  for (let i = 1; i <= 9; i++) j.append(sample(i));
  const batch = j.peek(9);
  assert.deepEqual(batch.samples.map((s) => s.t), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  j.ack(batch);
  assert.equal(j.count, 0);
  assert.equal(open(dir).count, 0);
});

test('a sample cut short by a power cut is dropped at start', (t) => {
  const dir = tmpdir(t);
  const j = open(dir);
  j.append(sample(1));
  j.append(sample(2));
  const file = path.join(dir, fs.readdirSync(dir).find((n) => n.endsWith('.ndjson')));
  fs.appendFileSync(file, '{"t":3,"posit');

  const reopened = open(dir);
  assert.equal(reopened.count, 2);
  reopened.append(sample(4));
  assert.deepEqual(reopened.peek(10).samples.map((s) => s.t), [1, 2, 4]);
});

test('a line that cannot be read back is skipped and dropped with its batch', (t) => {
  const dir = tmpdir(t);
  const j = open(dir);
  j.append(sample(1));
  const file = path.join(dir, fs.readdirSync(dir).find((n) => n.endsWith('.ndjson')));
  fs.appendFileSync(file, 'not json\n');
  const reopened = open(dir);
  reopened.append(sample(2));
  assert.equal(reopened.count, 3);

  const batch = reopened.peek(10);
  assert.deepEqual(batch.samples.map((s) => s.t), [1, 2]);
  assert.equal(batch.skipped, 1);
  reopened.ack(batch);
  assert.equal(reopened.count, 0);
});

test('past its size the oldest samples make room, counted as evicted', (t) => {
  const dir = tmpdir(t);
  const one = Buffer.byteLength(`${JSON.stringify(sample(1000))}\n`);
  const j = open(dir, { segmentBytes: one * 4, maxBytes: one * 10 });
  for (let i = 1000; i < 1030; i++) j.append(sample(i));
  assert.ok(j.bytes <= one * 10, `${j.bytes} bytes kept`);
  assert.ok(j.evicted > 0);
  assert.equal(j.count + j.evicted, 30);
  const kept = j.peek(100).samples.map((s) => s.t);
  assert.equal(kept[kept.length - 1], 1029, 'the newest is kept');
  assert.equal(kept[0], 1030 - j.count, 'the oldest went first');
  assert.equal(open(dir, { segmentBytes: one * 4, maxBytes: one * 10 }).count, j.count);
});

test('acknowledging a batch the eviction overtook changes nothing it should not', (t) => {
  const dir = tmpdir(t);
  const one = Buffer.byteLength(`${JSON.stringify(sample(1000))}\n`);
  const j = open(dir, { segmentBytes: one * 2, maxBytes: one * 6 });
  for (let i = 1000; i < 1006; i++) j.append(sample(i));
  const inFlight = j.peek(2); // 1000, 1001
  for (let i = 1006; i < 1012; i++) j.append(sample(i)); // evicts them
  j.ack(inFlight);
  const left = j.peek(100).samples.map((s) => s.t);
  assert.equal(j.count, left.length);
  assert.equal(left[left.length - 1], 1011);
});

test('a tail naming a deleted segment moves on to the next one', (t) => {
  const dir = tmpdir(t);
  const j = open(dir, { segmentBytes: 120 });
  for (let i = 1; i <= 6; i++) j.append(sample(i));
  const segments = fs.readdirSync(dir).filter((n) => n.endsWith('.ndjson')).sort();
  fs.writeFileSync(path.join(dir, 'tail.json'), JSON.stringify({ segment: 1, offset: 0 }));
  fs.unlinkSync(path.join(dir, segments[0]));
  const reopened = open(dir, { segmentBytes: 120 });
  const ts = reopened.peek(10).samples.map((s) => s.t);
  assert.ok(ts.length > 0 && ts.length < 6);
  assert.equal(ts[ts.length - 1], 6);
});

test('an unreadable tail file starts from the oldest segment', (t) => {
  const dir = tmpdir(t);
  const j = open(dir);
  for (let i = 1; i <= 3; i++) j.append(sample(i));
  j.ack(j.peek(1));
  fs.writeFileSync(path.join(dir, 'tail.json'), '{garbage');
  assert.deepEqual(open(dir).peek(10).samples.map((s) => s.t), [1, 2, 3]);
});

test('appendMany stores in order', (t) => {
  const dir = tmpdir(t);
  const j = open(dir, { segmentBytes: 150 });
  j.appendMany([1, 2, 3, 4, 5, 6, 7].map(sample));
  assert.equal(j.count, 7);
  assert.deepEqual(open(dir, { segmentBytes: 150 }).peek(10).samples.map((s) => s.t), [1, 2, 3, 4, 5, 6, 7]);
});

test('a segment deleted from under the journal counts as sent, and nothing wedges', (t) => {
  const dir = tmpdir(t);
  const j = open(dir, { segmentBytes: 120 });
  for (let i = 1; i <= 6; i++) j.append(sample(i));
  const segments = fs.readdirSync(dir).filter((n) => n.endsWith('.ndjson')).sort();
  fs.unlinkSync(path.join(dir, segments[0])); // as an earlier run acknowledging it would
  const batch = j.peek(10);
  assert.ok(batch.samples.length > 0 && batch.samples.length < 6);
  assert.equal(batch.samples[batch.samples.length - 1].t, 6);
  assert.equal(j.count, batch.samples.length);
  j.ack(batch);
  assert.equal(j.count, 0);
  j.append(sample(7));
  assert.deepEqual(j.peek(10).samples.map((s) => s.t), [7]);
});

test('bookkeeping that cannot be written: the journal carries on in memory, consistently', (t) => {
  const dir = tmpdir(t);
  const errors = [];
  const j = new Journal(dir, { fsync: false, onError: (e) => errors.push(e) }).open();
  for (let i = 1; i <= 3; i++) j.append(sample(i));
  fs.rmSync(path.join(dir, 'tail.json'), { force: true });
  fs.mkdirSync(path.join(dir, 'tail.json')); // the tail can no longer be replaced
  j.ack(j.peek(2));
  assert.ok(errors.length > 0, 'the failure is reported');
  assert.equal(j.count, 1, 'the count follows what was acknowledged');
  assert.deepEqual(j.peek(10).samples.map((s) => s.t), [3]);
  j.ack(j.peek(10));
  assert.equal(j.count, 0);
  assert.equal(j.peek(10).lines, 0, 'and nothing is found where nothing is counted');
});

test('a count that disagrees with the files is corrected from the files', (t) => {
  const dir = tmpdir(t);
  const j = open(dir);
  j.append(sample(1));
  j._count = 5; // as a bug might leave it
  assert.equal(j.peek(10).samples.length, 1);
  j.ack(j.peek(10));
  assert.equal(j.peek(10).lines, 0);
  assert.equal(j.count, 0);
});

test('a write the disk cuts short leaves the journal as it was', (t) => {
  const dir = tmpdir(t);
  const j = open(dir);
  j.append(sample(1));
  j.append(sample(2));
  const segment = path.join(dir, fs.readdirSync(dir).find((n) => n.endsWith('.ndjson')));
  const before = fs.statSync(segment).size;
  cutShortSegmentWrites(t, 100); // write(2) takes 100 bytes, then EFBIG
  const err = assert.throws(() => j.appendMany([3, 4, 5, 6, 7, 8, 9, 10].map(sample)), { code: 'EFBIG' }) || null;
  void err;
  assert.equal(j.count, 2);
  assert.equal(fs.statSync(segment).size, before, 'the part written was taken back');
  assert.deepEqual(open(dir).peek(60).samples.map((s) => s.t), [1, 2]);
});

test('a failed append says how many samples it stored whole', (t) => {
  const dir = tmpdir(t);
  const line = Buffer.byteLength(`${JSON.stringify(sample(10))}\n`);
  const j = open(dir, { segmentBytes: line * 3 });
  cutShortSegmentWrites(t, line * 3 + 5); // one segment fits, the next is cut short
  let caught;
  try {
    j.appendMany([10, 11, 12, 13, 14, 15].map(sample));
  } catch (err) {
    caught = err;
  }
  assert.equal(caught.code, 'EFBIG');
  assert.equal(caught.stored, 3);
  assert.equal(j.count, 3);
  assert.deepEqual(open(dir, { segmentBytes: line * 3 }).peek(60).samples.map((s) => s.t), [10, 11, 12]);
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.ndjson')).length, 1, 'no empty segment left behind');
});

test('a file at the next segment number that the journal does not know is never written over', (t) => {
  const dir = tmpdir(t);
  const line = Buffer.byteLength(`${JSON.stringify(sample(1))}\n`);
  const j = open(dir, { segmentBytes: line });
  j.append(sample(1)); // segment 1, full
  const stranger = path.join(dir, '0000000002.ndjson');
  fs.writeFileSync(stranger, `${JSON.stringify(sample(99))}\n`);
  j.append(sample(2)); // would start segment 2: goes to 3
  assert.equal(fs.readFileSync(stranger, 'utf8'), `${JSON.stringify(sample(99))}\n`);
  assert.ok(fs.existsSync(path.join(dir, '0000000003.ndjson')));
  assert.deepEqual(j.peek(60).samples.map((s) => s.t), [1, 2]);
});

test('a segment that cannot be looked up for now is kept, not taken for sent', (t) => {
  const dir = tmpdir(t);
  const j = open(dir);
  j.append(sample(1));
  j.append(sample(2));
  const stat = fs.statSync;
  const denied = t.mock.method(fs, 'statSync', function statSync(file, ...rest) {
    if (typeof file === 'string' && /\.ndjson$/.test(file)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return stat.call(fs, file, ...rest);
  });
  assert.deepEqual(j.peek(60).samples.map((s) => s.t), [1, 2]);
  assert.equal(j.count, 2);
  denied.mock.restore();
  j.append(sample(3));
  assert.deepEqual(open(dir).peek(60).samples.map((s) => s.t), [1, 2, 3]);
});

test('under a real file size limit, a cut-short write leaves the journal as it was (Linux)', (t) => {
  if (process.platform !== 'linux') {
    t.skip('ulimit -f is enforced on Linux');
    return;
  }
  const dir = tmpdir(t);
  const journal = require.resolve('../lib/store/journal');
  const script = `
    const { Journal } = require(${JSON.stringify(journal)});
    const j = new Journal(${JSON.stringify(dir)}).open();
    const samples = Array.from({ length: 40 }, (_, i) => ({ t: 1700000000000 + i, position: { lat: 48.25, lon: -123.1 } }));
    try { j.appendMany(samples); console.log('stored all'); }
    catch (err) { console.log(err.code, err.stored, j.count); }
  `;
  const out = require('child_process').execFileSync('sh', ['-c', `ulimit -f 1; exec "${process.execPath}" -e '${script.replace(/'/g, "'\\''")}'`]).toString().trim();
  assert.equal(out, 'EFBIG 0 0', 'the limit refused the write, and nothing was counted');
  assert.equal(open(dir).count, 0, 'nothing half-written on disk');
});

test('a write the disk refuses reads none of the journal back, and leaves it as it was', (t) => {
  const dir = tmpdir(t);
  const j = open(dir, { segmentBytes: 200 });
  for (let i = 1; i <= 12; i++) j.append(sample(i));
  const { bytes } = j;
  cutShortSegmentWrites(t, 10);
  const reads = t.mock.method(fs, 'readSync');
  assert.throws(() => j.append(sample(13)), { code: 'EFBIG' });
  assert.equal(reads.mock.callCount(), 0);
  assert.deepEqual([j.count, j.bytes], [12, bytes]);
  assert.deepEqual(open(dir).peek(60).samples.map((s) => s.t), Array.from({ length: 12 }, (_, i) => i + 1));
});

test('a batch the disk cuts short still leaves the journal within its size', (t) => {
  const dir = tmpdir(t);
  const line = Buffer.byteLength(`${JSON.stringify(sample(10))}\n`);
  const j = open(dir, { segmentBytes: line * 2, maxBytes: line * 4 });
  for (let i = 10; i < 14; i++) j.append(sample(i)); // at its size: two segments of two
  cutShortSegmentWrites(t, line * 2 + 5); // the next segment fits, the one after is cut short
  let caught;
  try {
    j.appendMany([20, 21, 22, 23].map(sample));
  } catch (err) {
    caught = err;
  }
  assert.equal(caught.stored, 2);
  assert.ok(j.bytes <= line * 4, `${j.bytes} bytes kept, past ${line * 4}`);
  assert.equal(j.evicted, 2, 'the oldest gave way');
  assert.deepEqual(open(dir, { segmentBytes: line * 2, maxBytes: line * 4 }).peek(60).samples.map((s) => s.t), [12, 13, 20, 21]);
});
