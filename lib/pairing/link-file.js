/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * link.json, the pairing with Saillogger:
 *
 *   { v: 1, source: 'app' | 'legacy', collectorId, anchorOnly, boat: { label }, pairedAt }
 *
 * It is written whole or not at all, readable by its owner only.
 */

'use strict';

const fs = require('fs');
const { writeJsonAtomic, removeIfExists, tempFileOf } = require('../store/atomic-file');
const { isValidCollectorId } = require('../collector-id');

const LINK_FILE = 'link.json';
const SOURCES = Object.freeze(['app', 'legacy']);

function newLink({ source, collectorId, anchorOnly = false, label = null, pairedAt = new Date().toISOString() }) {
  return { v: 1, source, collectorId, anchorOnly, boat: { label }, pairedAt };
}

function isLink(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    value.v === 1 &&
    SOURCES.includes(value.source) &&
    isValidCollectorId(value.collectorId) &&
    typeof value.anchorOnly === 'boolean' &&
    Boolean(value.boat) && typeof value.boat === 'object' &&
    (value.boat.label === null || typeof value.boat.label === 'string') &&
    typeof value.pairedAt === 'string';
}

function invalid() {
  return Object.assign(new Error('not a pairing'), { code: 'EINVAL' });
}

class LinkFile {
  constructor(file) {
    this.file = file;
  }

  /** { link }, null when there is none; or { error } when it cannot be read. */
  read() {
    let text;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      // No such file, or no directory it could be in.
      return err.code === 'ENOENT' || err.code === 'ENOTDIR' ? { link: null } : { error: err };
    }
    let value;
    try {
      value = JSON.parse(text);
    } catch (err) {
      return { error: invalid() };
    }
    return isLink(value) ? { link: value } : { error: invalid() };
  }

  /** Writes `link` to disk; throws when it cannot. */
  write(link) {
    if (!isLink(link)) throw invalid();
    writeJsonAtomic(this.file, link, { fsync: true, mode: 0o600 });
  }

  /** Removes the file, and the temporary file of a write cut short; throws when it cannot. */
  remove() {
    removeIfExists(tempFileOf(this.file));
    removeIfExists(this.file);
  }
}

module.exports = { LinkFile, newLink, isLink, LINK_FILE, SOURCES };
