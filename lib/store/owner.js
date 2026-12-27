/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * Whose data a store holds: a tag derived from the Collector ID, kept with
 * the data. A directory is claimed for one tag before it is opened; data
 * under another tag is removed first, unless it was released.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { writeJsonAtomic } = require('./atomic-file');

const OWNER_FILE = 'owner.json';

/** The tag for a Collector ID. */
function ownerTag(collectorId) {
  return crypto.createHash('sha256').update(`saillogger-data\n${String(collectorId).trim().toLowerCase()}`).digest('hex').slice(0, 32);
}

/** The tag `dir` carries: a string, undefined when it has none, or null when its tag cannot be read as one. */
function readTag(dir) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, OWNER_FILE), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  }
  try {
    const saved = JSON.parse(text);
    return saved && typeof saved.owner === 'string' ? saved.owner : null;
  } catch (err) {
    return null;
  }
}

/**
 * Makes `dir` hold `owner`'s data: kept when it carries that tag, adopted
 * when it carries none and `adopt` is set, and emptied otherwise. Returns
 * { kept | adopted | removed: entries removed }. Throws when it cannot.
 */
function claimDir(dir, owner, { adopt = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const tag = readTag(dir);
  if (tag === owner) return { kept: true };
  if (tag === undefined && adopt) {
    writeJsonAtomic(path.join(dir, OWNER_FILE), { v: 1, owner }, { mode: 0o600 });
    return { adopted: true };
  }
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    if (name === OWNER_FILE) continue;
    fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    removed += 1;
  }
  // The tag goes last: a run cut short here empties the rest next time.
  writeJsonAtomic(path.join(dir, OWNER_FILE), { v: 1, owner }, { mode: 0o600 });
  return { removed };
}

/** Takes `owner`'s tag off `dir`, so that a claim that adopts gets its data. Throws when it cannot. */
function releaseDir(dir, owner) {
  if (readTag(dir) === owner) fs.unlinkSync(path.join(dir, OWNER_FILE));
}

module.exports = { ownerTag, claimDir, releaseDir, readTag, OWNER_FILE };
