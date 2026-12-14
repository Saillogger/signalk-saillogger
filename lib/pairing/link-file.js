/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * link.json, the pairing with Saillogger:
 *
 *   { v: 1, source: 'app' | 'legacy', collectorId, anchorOnly, boat: { label }, pairedAt,
 *     device: { key, cert, refused }, ack: { secret, until } }
 *
 *   - `device`, the device key and its certificate (device-key.js), made
 *     when the plugin is paired, or on upgrade for a pairing without one;
 *     `refused` once Saillogger refused to register it by Collector ID.
 *   - `ack`, the ack still owed for a claim: the pairing secret, and when
 *     its tries end, in ms since 1970. It goes once the ack is answered.
 *
 * It is written whole or not at all, readable by its owner only. A
 * `device` or `ack` that cannot be used is left out when it is read.
 */

'use strict';

const fs = require('fs');
const { writeJsonAtomic, removeIfExists, tempFileOf } = require('../store/atomic-file');
const { isValidCollectorId } = require('../collector-id');

const LINK_FILE = 'link.json';
const SOURCES = Object.freeze(['app', 'legacy']);

function newLink({
  source, collectorId, anchorOnly = false, label = null, pairedAt = new Date().toISOString(), device, ack,
}) {
  const link = { v: 1, source, collectorId, anchorOnly, boat: { label }, pairedAt };
  if (device) link.device = device;
  if (ack) link.ack = ack;
  return link;
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isDevice(value) {
  return isObject(value) && typeof value.key === 'string' && typeof value.cert === 'string' &&
    (value.refused === undefined || typeof value.refused === 'boolean');
}

function isAck(value) {
  return isObject(value) && typeof value.secret === 'string' && value.secret !== '' && Number.isFinite(value.until);
}

function isLink(value) {
  return isObject(value) &&
    value.v === 1 &&
    SOURCES.includes(value.source) &&
    isValidCollectorId(value.collectorId) &&
    typeof value.anchorOnly === 'boolean' &&
    Boolean(value.boat) && typeof value.boat === 'object' &&
    (value.boat.label === null || typeof value.boat.label === 'string') &&
    typeof value.pairedAt === 'string' &&
    (value.device === undefined || isDevice(value.device)) &&
    (value.ack === undefined || isAck(value.ack));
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
    if (isObject(value) && value.device !== undefined && !isDevice(value.device)) delete value.device;
    if (isObject(value) && value.ack !== undefined && !isAck(value.ack)) delete value.ack;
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
