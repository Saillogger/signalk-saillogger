/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

'use strict';

const fs = require('fs');
const path = require('path');

/** The temporary file a write of `file` goes through. */
function tempFileOf(file) {
  return `${file}.tmp`;
}

/**
 * Replaces `file` with `data` whole or not at all: written to a temporary
 * file, then renamed over the original. When that fails, the temporary file
 * is removed.
 *
 * @param {boolean} fsync  the data, then the rename, reach the disk before it returns
 * @param {number} mode    the file's permissions, such as 0o600
 */
function writeFileAtomic(file, data, { fsync = false, mode } = {}) {
  const tmp = tempFileOf(file);
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    try {
      if (mode !== undefined) {
        try {
          fs.fchmodSync(fd, mode); // a temporary file left from before keeps its own
        } catch (err) {
          // a file system without permissions
        }
      }
      let written = 0;
      while (written < buffer.length) {
        const n = fs.writeSync(fd, buffer, written, buffer.length - written);
        if (!(n > 0)) throw Object.assign(new Error('the disk took nothing'), { code: 'EIO' });
        written += n;
      }
      if (fsync) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch (unlinkErr) {
      // already gone, or it cannot be removed either
    }
    throw err;
  }
  if (fsync) syncDirectory(path.dirname(file));
}

function writeJsonAtomic(file, value, options) {
  writeFileAtomic(file, JSON.stringify(value), options);
}

/** Makes a rename in `dir` durable, where the system allows it. */
function syncDirectory(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (err) {
    // not on every system
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The JSON in `file`, or `fallback` when it is missing or unreadable. */
function readJson(file, fallback = null) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return fallback;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    return fallback;
  }
}

function removeIfExists(file) {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

module.exports = { writeFileAtomic, writeJsonAtomic, readJson, removeIfExists, tempFileOf };
