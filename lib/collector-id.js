/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The Collector ID, the boat's credential. It travels only in the
 * Authorization header, and is never logged in full; only the plugin's
 * settings show it.
 */

'use strict';

// Must never let through anything that could end a header.
const PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** The Collector ID as entered, trimmed, or null when there is none. */
function normalizeCollectorId(raw) {
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  return id === '' ? null : id;
}

function isValidCollectorId(id) {
  return typeof id === 'string' && PATTERN.test(id);
}

/** Whether two Collector IDs are the same one, whatever their case. */
function sameCollectorId(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
}

/** Enough of the ID to tell which one is set: its last four characters. */
function redactCollectorId(id) {
  if (typeof id !== 'string' || id.length < 4) return '…';
  return `…${id.slice(-4)}`;
}

module.exports = { normalizeCollectorId, isValidCollectorId, sameCollectorId, redactCollectorId };
