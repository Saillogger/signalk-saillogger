'use strict';

/*
 * Storage faults for the journal, root included: mocks of Node's fs that the
 * test context restores when it ends.
 */

const fs = require('fs');

const SEGMENT = /\d{10}\.ndjson$/;

/**
 * Segment writes fail as on a read-only file system (EROFS), reads still
 * work. Returns a function that lifts the fault.
 */
function refuseSegmentWrites(t, code = 'EROFS') {
  const open = fs.openSync;
  const mocked = t.mock.method(fs, 'openSync', function openSync(file, flags, ...rest) {
    if (typeof file === 'string' && SEGMENT.test(file) && typeof flags === 'string' && /[aw+]/.test(flags)) {
      throw Object.assign(new Error(`${code}: refused by the test`), { code });
    }
    return open.call(fs, file, flags, ...rest);
  });
  return () => mocked.mock.restore();
}

/**
 * Segment writes take `bytes` in all, then fail with EFBIG, as a file size
 * limit does: write(2) first comes back short, the next one refuses. Returns
 * a function that lifts the fault.
 */
function cutShortSegmentWrites(t, bytes) {
  const open = fs.openSync;
  const write = fs.writeSync;
  const close = fs.closeSync;
  const segmentFds = new Set();
  let budget = bytes;
  const mocks = [
    t.mock.method(fs, 'openSync', function openSync(file, ...rest) {
      const fd = open.call(fs, file, ...rest);
      if (typeof file === 'string' && SEGMENT.test(file)) segmentFds.add(fd);
      return fd;
    }),
    t.mock.method(fs, 'closeSync', function closeSync(fd) {
      segmentFds.delete(fd);
      return close.call(fs, fd);
    }),
    t.mock.method(fs, 'writeSync', function writeSync(fd, buffer, offset, length, ...rest) {
      if (!segmentFds.has(fd) || !Buffer.isBuffer(buffer)) return write.call(fs, fd, buffer, offset, length, ...rest);
      const from = offset === undefined ? 0 : offset;
      const wanted = length === undefined ? buffer.length - from : length;
      if (budget <= 0) throw Object.assign(new Error('EFBIG: file too large'), { code: 'EFBIG' });
      const n = Math.min(wanted, budget);
      budget -= n;
      return write.call(fs, fd, buffer, from, n, ...rest);
    }),
  ];
  return () => mocks.forEach((m) => m.mock.restore());
}

/**
 * Segment files cannot even be looked up, as when the journal directory
 * loses its search permission: stat and open fail with EACCES and the files
 * seem absent. Returns a function that gives access back.
 */
function denySegmentAccess(t) {
  const stat = fs.statSync;
  const open = fs.openSync;
  const exists = fs.existsSync;
  const denied = (file) => typeof file === 'string' && SEGMENT.test(file);
  const eacces = () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  const mocks = [
    t.mock.method(fs, 'statSync', function statSync(file, ...rest) {
      if (denied(file)) throw eacces();
      return stat.call(fs, file, ...rest);
    }),
    t.mock.method(fs, 'openSync', function openSync(file, ...rest) {
      if (denied(file)) throw eacces();
      return open.call(fs, file, ...rest);
    }),
    t.mock.method(fs, 'existsSync', function existsSync(file) {
      return denied(file) ? false : exists.call(fs, file);
    }),
  ];
  return () => mocks.forEach((m) => m.mock.restore());
}

/**
 * A disk that holds `capacity` bytes of segment files in `dir`: a write past
 * it comes back short, the next fails with ENOSPC, and deleting a segment
 * frees room, as on a real full disk. `disk.capacity` can be changed.
 */
function fullDisk(t, dir, capacity) {
  const open = fs.openSync;
  const write = fs.writeSync;
  const close = fs.closeSync;
  const stat = fs.statSync;
  const segmentFds = new Set();
  const disk = { capacity };
  const used = () => fs.readdirSync(dir)
    .filter((name) => SEGMENT.test(name))
    .reduce((sum, name) => sum + stat.call(fs, `${dir}/${name}`).size, 0);
  t.mock.method(fs, 'openSync', function openSync(file, ...rest) {
    const fd = open.call(fs, file, ...rest);
    if (typeof file === 'string' && SEGMENT.test(file)) segmentFds.add(fd);
    return fd;
  });
  t.mock.method(fs, 'closeSync', function closeSync(fd) {
    segmentFds.delete(fd);
    return close.call(fs, fd);
  });
  t.mock.method(fs, 'writeSync', function writeSync(fd, buffer, offset, length, ...rest) {
    if (!segmentFds.has(fd) || !Buffer.isBuffer(buffer)) return write.call(fs, fd, buffer, offset, length, ...rest);
    const from = offset === undefined ? 0 : offset;
    const wanted = length === undefined ? buffer.length - from : length;
    const room = disk.capacity - used();
    if (room <= 0) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    return write.call(fs, fd, buffer, from, Math.min(wanted, room), ...rest);
  });
  return disk;
}

module.exports = { refuseSegmentWrites, cutShortSegmentWrites, denySegmentAccess, fullDisk };
