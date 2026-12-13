'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  WatchLog, MemoryLog, TRACK_HOURS, TRACK_POINTS, POINT_MS, SEGMENT_POINTS, SEGMENTS_KEPT, TRACK_SYNC_MS, READ_CHUNK,
} = require('../lib/anchor/log');
const { tmpdir } = require('./helpers/tmp');
const { manualClock } = require('./helpers/anchor');

const WALL0 = Date.UTC(2030, 0, 1);

/** A log in a fresh directory, with a wall clock that moves with `clock`. */
function newLog(t, options = {}) {
  const dir = options.dir || tmpdir(t);
  const clock = options.clock || manualClock(0);
  const errors = [];
  const log = new WatchLog({ dir, now: clock.now, wall: () => WALL0 + clock.now(), onError: (code) => errors.push(code), ...options });
  return { log, dir, clock, errors, eventsFile: (id) => path.join(dir, 'log', id, 'events.ndjson') };
}

const fileLines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const segments = (dir, id) => fs.readdirSync(path.join(dir, 'log', id)).filter((n) => n.startsWith('track-')).sort();

test('events: numbered in order, timed, on disk at once, only for the owner', (t) => {
  const { log, clock, eventsFile } = newLog(t);
  assert.deepEqual(log.open('W1'), { lastSeq: 0, lastT: null, open: [] });
  log.append({ k: 'drop', radius: 40 });
  clock.advance(1000);
  const line = log.append({ k: 'alarm', event: 'raised', incident: 'I1', id: 'I1.1', kind: 'drag', sounding: 1 });
  assert.deepEqual(line, { seq: 2, t: WALL0 + 1000, k: 'alarm', event: 'raised', incident: 'I1', id: 'I1.1', kind: 'drag', sounding: 1 });
  assert.deepEqual(fileLines(eventsFile('W1')).map((l) => l.seq), [1, 2]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(eventsFile('W1')).mode & 0o777, 0o600);
  assert.deepEqual(log.readEvents({ fromSeq: 2 }).map((l) => l.k), ['alarm']);
  log.close();
});

test('staged lines wait for a flush, and go out in order', (t) => {
  const { log, eventsFile } = newLog(t);
  log.open('W1');
  log.stage({ k: 'a' });
  log.stage({ k: 'b' });
  assert.equal(fs.readFileSync(eventsFile('W1'), 'utf8'), '');
  assert.equal(log.flush(), true);
  assert.deepEqual(fileLines(eventsFile('W1')).map((l) => l.k), ['a', 'b']);
  log.close();
});

test('pruned: the log open and the one named kept, no other', (t) => {
  const { log, dir } = newLog(t);
  log.open('W1');
  log.append({ k: 'drop' });
  log.open('W2');
  log.prune('W1');
  log.append({ k: 'drop' });
  assert.deepEqual(fs.readdirSync(path.join(dir, 'log')).sort(), ['W1', 'W2']);
  log.open('W3');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'log')).sort(), ['W1', 'W2', 'W3'], 'nothing removed until pruned');
  log.prune('W2');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'log')).sort(), ['W2', 'W3']);
  assert.equal(log.readEvents({ watchId: 'W2' }).length, 1);
  log.close();
});

test('opened again: where it left off, and the incidents still open', (t) => {
  const { log, dir, clock } = newLog(t);
  log.open('W1');
  log.append({ k: 'drop' });
  log.append({ k: 'alarm', event: 'raised', incident: 'I1', id: 'I1.1', kind: 'drag', sounding: 1 });
  log.append({ k: 'alarm', event: 'raised', incident: 'I2', id: 'I2.1', kind: 'position_lost', sounding: 1 });
  log.append({ k: 'alarm', event: 'resounded', incident: 'I1', id: 'I1.3', kind: 'drag', sounding: 2 });
  clock.advance(5000);
  log.append({ k: 'alarm', event: 'ended', incident: 'I2', id: 'I2.2', kind: 'position_lost', sounding: 1 });
  log.close();
  const again = newLog(t, { dir, clock }).log;
  assert.deepEqual(again.open('W1'), {
    lastSeq: 5,
    lastT: WALL0 + 5000,
    open: [{ incident: 'I1', kind: 'drag', sounding: 2, events: 3 }],
  });
  assert.equal(again.append({ k: 'resume' }).seq, 6);
  again.close();
});

test('a last line cut short is removed when the log is opened; lines that do not parse are skipped', (t) => {
  const { log, dir, clock, eventsFile } = newLog(t);
  log.open('W1');
  log.append({ k: 'drop' });
  log.close();
  fs.appendFileSync(eventsFile('W1'), 'not json\n{"seq":2,"t":1,"k":"weigh"}\n{"seq":3,"t":2,"k":"al');
  const again = newLog(t, { dir, clock }).log;
  assert.equal(again.open('W1').lastSeq, 2);
  assert.ok(fs.readFileSync(eventsFile('W1'), 'utf8').endsWith('"k":"weigh"}\n'));
  again.append({ k: 'resume' });
  assert.deepEqual(again.readEvents().map((l) => l.seq), [1, 2, 3]);
  again.close();
});

test('track: a point a minute in segments, the oldest going, read back as its last points', (t) => {
  const { log, dir, clock } = newLog(t);
  log.open('W1');
  const total = (SEGMENTS_KEPT + 2) * SEGMENT_POINTS;
  for (let i = 0; i < total; i++) {
    assert.equal(log.point({ lat: 1, lon: 2 }), true);
    clock.advance(POINT_MS);
  }
  assert.deepEqual(segments(dir, 'W1'), Array.from({ length: SEGMENTS_KEPT }, (_, j) => `track-${String(j + 2).padStart(6, '0')}.ndjson`));
  const track = log.readTrack();
  assert.equal(track.length, TRACK_POINTS);
  assert.equal(track[track.length - 1].i, total - 1);
  assert.ok(track[track.length - 1].t - track[0].t <= TRACK_HOURS * 3600 * 1000);
  log.close();

  const again = newLog(t, { dir, clock }).log;
  again.open('W1');
  again.point({ lat: 1, lon: 2 });
  assert.equal(again.readTrack().at(-1).i, total, 'opened again, it carries on');
  again.close();
});

test('track: read back by count, whatever the wall clock says', (t) => {
  let wall = WALL0;
  const { log, clock } = newLog(t, { wall: () => wall });
  log.open('W1');
  log.point({ lat: 1, lon: 2 });
  wall -= 4 * 24 * 3600 * 1000;
  clock.advance(POINT_MS);
  log.point({ lat: 1, lon: 3 });
  wall += 10 * 24 * 3600 * 1000;
  clock.advance(POINT_MS);
  log.point({ lat: 1, lon: 4 });
  wall = null;
  clock.advance(POINT_MS);
  log.point({ lat: 1, lon: 5 });
  assert.deepEqual(log.readTrack().map((p) => p.i), [0, 1, 2, 3]);
  log.close();
});

test('track: synced at least every few minutes', (t) => {
  const { log, clock } = newLog(t);
  log.open('W1');
  const fsync = t.mock.method(fs, 'fsyncSync');
  log.point({ lat: 1, lon: 2 });
  assert.equal(fsync.mock.callCount(), 0);
  clock.advance(TRACK_SYNC_MS);
  log.point({ lat: 1, lon: 2 });
  assert.equal(fsync.mock.callCount(), 1);
  t.mock.restoreAll();
  log.close();
});

test('a write that fails: the file put back, the line kept, written later in order', (t) => {
  const { log, clock, errors, eventsFile } = newLog(t);
  log.open('W1');
  log.append({ k: 'drop' });
  const write = fs.writeSync;
  const mocked = t.mock.method(fs, 'writeSync', function writeSync(fd, buffer, offset, length, ...rest) {
    write.call(fs, fd, buffer, offset, Math.min(length, 7), ...rest);
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  });
  const line = log.append({ k: 'adjust', radius: 50 });
  assert.equal(line.seq, 2, 'given its place');
  assert.equal(log.failing, 'ENOSPC');
  assert.deepEqual(errors, ['ENOSPC']);
  assert.deepEqual(fileLines(eventsFile('W1')).map((l) => l.seq), [1], 'nothing of it left on disk');
  log.stage({ k: 'note' });
  assert.equal(log.flush({ force: false }), false, 'not tried again so soon');
  mocked.mock.restore();
  clock.advance(10000);
  assert.equal(log.flush({ force: false }), true);
  assert.equal(log.failing, null);
  assert.deepEqual(fileLines(eventsFile('W1')).map((l) => l.seq), [1, 2, 3]);
  log.close();
});

test('a sync that fails: the file put back to its size before the write, each line written once', (t) => {
  const { log, clock, errors, eventsFile } = newLog(t);
  log.open('W1');
  log.append({ k: 'drop' });
  const mocked = t.mock.method(fs, 'fsyncSync', () => {
    throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
  });
  assert.equal(log.append({ k: 'adjust', radius: 50 }).seq, 2);
  assert.deepEqual(errors, ['EIO']);
  assert.deepEqual(fileLines(eventsFile('W1')).map((l) => l.seq), [1]);
  mocked.mock.restore();
  clock.advance(10000);
  assert.equal(log.flush(), true);
  log.append({ k: 'note' });
  assert.deepEqual(fileLines(eventsFile('W1')).map((l) => l.seq), [1, 2, 3]);
  log.close();
});

test('a write cut short that cannot be put back: the file opened again, and the line cut short removed', (t) => {
  const { log, clock, eventsFile } = newLog(t);
  log.open('W1');
  log.append({ k: 'drop' });
  const write = fs.writeSync;
  const writes = t.mock.method(fs, 'writeSync', function writeSync(fd, buffer, offset, length, ...rest) {
    write.call(fs, fd, buffer, offset, Math.min(length, 7), ...rest);
    throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
  });
  const truncate = t.mock.method(fs, 'ftruncateSync', () => {
    throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
  });
  log.append({ k: 'adjust', radius: 50 });
  writes.mock.restore();
  truncate.mock.restore();
  clock.advance(10000);
  assert.equal(log.flush(), true);
  log.append({ k: 'note' });
  assert.deepEqual(fileLines(eventsFile('W1')).map((l) => l.seq), [1, 2, 3]);
  log.close();
});

test('a line with a character split between two reads: read whole, and the line cut short after it removed at its first byte', (t) => {
  const { log, dir, clock, eventsFile } = newLog(t);
  log.open('W1');
  log.close();
  const head = '{"seq":1,"k":"note","name":"';
  const whole = `${head}${'a'.repeat(READ_CHUNK - 1 - Buffer.byteLength(head))}é"}\n`;
  assert.equal(Buffer.from(whole)[READ_CHUNK - 1], 0xc3, 'the é starts at the last byte of the first read');
  fs.writeFileSync(eventsFile('W1'), `${whole}{"seq":2,"k":"al`);
  const again = newLog(t, { dir, clock }).log;
  assert.equal(again.open('W1').lastSeq, 1);
  assert.equal(fs.readFileSync(eventsFile('W1'), 'utf8'), whole);
  again.append({ k: 'resume' });
  assert.deepEqual(again.readEvents().map((l) => [l.seq, l.k]), [[1, 'note'], [2, 'resume']]);
  assert.ok(again.readEvents()[0].name.endsWith('aé'));
  again.close();
});

test('a log that cannot be opened keeps its lines in memory, and writes them once it can', (t) => {
  const { log, errors, eventsFile } = newLog(t);
  const open = fs.openSync;
  const mocked = t.mock.method(fs, 'openSync', function openSync(file, flags, ...rest) {
    if (typeof file === 'string' && file.endsWith('events.ndjson') && flags === 'a') {
      throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    }
    return open.call(fs, file, flags, ...rest);
  });
  assert.deepEqual(log.open('W1'), { lastSeq: 0, lastT: null, open: [] });
  assert.equal(log.failing, 'EROFS');
  log.append({ k: 'drop' });
  assert.equal(errors.length, 2);
  mocked.mock.restore();
  assert.equal(log.flush(), true);
  assert.deepEqual(fileLines(eventsFile('W1')).map((l) => l.k), ['drop']);
  log.close();
});

test('lines past what memory holds are lost, and the next line written says which', (t) => {
  const { log, eventsFile } = newLog(t);
  log.open('W1');
  const mocked = t.mock.method(fs, 'writeSync', () => {
    throw Object.assign(new Error('EIO'), { code: 'EIO' });
  });
  for (let i = 0; i < 300; i++) log.stage({ k: 'note', i });
  mocked.mock.restore();
  assert.equal(log.flush(), true);
  const lines = fileLines(eventsFile('W1'));
  assert.equal(lines.length, 256);
  assert.deepEqual(lines[0].gap, { from: 1, to: 44 });
  assert.equal(lines[0].seq, 45);
  assert.equal('gap' in lines[1], false);
  log.close();
});

test('the lines of the latest change put back when the log missed them', (t) => {
  const { log, eventsFile } = newLog(t);
  log.open('W1');
  log.append({ k: 'drop' });
  log.append({ k: 'adjust' });
  log.restore([{ seq: 2, t: 5, k: 'adjust' }, { seq: 3, t: 6, k: 'alarm', event: 'silenced' }]);
  log.restore([{ seq: 5, t: 7, k: 'weigh' }]);
  const lines = fileLines(eventsFile('W1'));
  assert.deepEqual(lines.map((l) => l.seq), [1, 2, 3, 5]);
  assert.deepEqual(lines[3].gap, { from: 4, to: 4 });
  assert.equal(log.append({ k: 'note' }).seq, 6);
  log.close();
});

test('past its size the events file takes nothing more, after a last line saying so', (t) => {
  const { log, eventsFile } = newLog(t, { maxBytes: 2048 });
  log.open('W1');
  let taken = 0;
  while (log.append({ k: 'note', text: 'x'.repeat(100) })) taken++;
  assert.ok(taken > 5 && taken < 20, `${taken} lines`);
  assert.equal(log.full, true);
  const lines = fileLines(eventsFile('W1'));
  assert.equal(lines.at(-1).k, 'log_full');
  assert.equal(lines.at(-1).seq, taken + 1);
  assert.ok(fs.statSync(eventsFile('W1')).size <= 2048);
  log.close();
});

test('the track is not counted in the events file\'s size, and goes on when that is full', (t) => {
  const { log, dir, eventsFile } = newLog(t, { maxBytes: 2048 });
  log.open('W1');
  const total = (SEGMENTS_KEPT + 1) * SEGMENT_POINTS;
  for (let i = 0; i < total; i++) assert.equal(log.point({ lat: 1.123456789, lon: 2.123456789 }), true);
  assert.equal(log.full, false);
  assert.ok(log.append({ k: 'drop' }));
  while (log.append({ k: 'note', text: 'x'.repeat(100) }));
  assert.equal(log.full, true);
  for (let i = 0; i < SEGMENT_POINTS; i++) assert.equal(log.point({ lat: 1, lon: 2 }), true);
  assert.equal(segments(dir, 'W1').length, SEGMENTS_KEPT);
  assert.equal(log.readTrack().at(-1).i, total + SEGMENT_POINTS - 1);
  assert.ok(fs.statSync(eventsFile('W1')).size <= 2048);
  log.close();
});

test('a full events file is still full when opened again, with its one last line', (t) => {
  const { log, dir, clock, eventsFile } = newLog(t, { maxBytes: 1024 });
  log.open('W1');
  while (log.append({ k: 'note', text: 'x'.repeat(100) }));
  log.close();
  const again = newLog(t, { dir, clock, maxBytes: 1024 }).log;
  again.open('W1');
  assert.equal(again.full, true);
  assert.equal(again.append({ k: 'resume' }), null);
  assert.equal(again.point({ lat: 1, lon: 2 }), true);
  assert.equal(fileLines(eventsFile('W1')).filter((l) => l.k === 'log_full').length, 1);
  again.close();
});

test('a log in memory: the same answers, the track as bounded', () => {
  const log = new MemoryLog({ wall: () => 7 });
  log.open('W1');
  log.append({ k: 'drop' });
  log.append({ k: 'alarm', event: 'raised', incident: 'I1', id: 'I1.1', kind: 'drag', sounding: 1 });
  for (let i = 0; i < TRACK_POINTS + 5; i++) log.point({ lat: 1, lon: 2 });
  const track = log.readTrack();
  assert.equal(track.length, TRACK_POINTS);
  assert.equal(track.at(-1).i, TRACK_POINTS + 4);
  log.open('W2');
  log.prune('W1');
  log.open('W3');
  log.prune('W2');
  assert.deepEqual([...log.watches.keys()].sort(), ['W2', 'W3']);
  log.open('W1');
  assert.deepEqual(log.open('W2'), { lastSeq: 0, lastT: null, open: [] });
});
