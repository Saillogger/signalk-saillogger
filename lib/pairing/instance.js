/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The installation's id: 32 random hex digits, made once and kept in
 * instance.json, through pairings and unpairings.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { writeJsonAtomic } = require('../store/atomic-file');

const INSTANCE_FILE = 'instance.json';
const INSTANCE_ID = /^[0-9a-f]{32}$/;

function isInstanceId(value) {
  return typeof value === 'string' && INSTANCE_ID.test(value);
}

/** The JSON in `text`, or null. */
function parse(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    return null;
  }
}

/**
 * The installation's id: the one saved in `dataDir`, or a new one. A new id
 * is saved when instance.json is missing or holds no valid id. When the file
 * cannot be read, the new id lasts this run, and the file is left as it is.
 * Returns { instanceId, readError, writeError }: why instance.json could not
 * be read, and why a new id could not be saved.
 */
function loadInstance(dataDir, { randomBytes = crypto.randomBytes } = {}) {
  const file = path.join(dataDir, INSTANCE_FILE);
  const newId = () => randomBytes(16).toString('hex');
  let text = null;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') return { instanceId: newId(), readError: err, writeError: null };
  }
  const saved = text === null ? null : parse(text);
  if (saved && saved.v === 1 && isInstanceId(saved.instanceId)) return { instanceId: saved.instanceId, readError: null, writeError: null };
  const instanceId = newId();
  try {
    writeJsonAtomic(file, { v: 1, instanceId }, { fsync: true, mode: 0o600 });
    return { instanceId, readError: null, writeError: null };
  } catch (err) {
    return { instanceId, readError: null, writeError: err };
  }
}

module.exports = { loadInstance, isInstanceId, INSTANCE_FILE };
