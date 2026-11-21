/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

'use strict';

const fs = require('fs');

/**
 * Replaces `file` with `data` whole or not at all: written to a temporary
 * file, optionally synced, then renamed over the original.
 */
function writeFileAtomic(file, data, { fsync = false } = {}) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, data);
    if (fsync) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function writeJsonAtomic(file, value, options) {
  writeFileAtomic(file, JSON.stringify(value), options);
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

module.exports = { writeFileAtomic, writeJsonAtomic, readJson, removeIfExists };
