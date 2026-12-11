/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The pairing as Saillogger's collector API has it: the paths, the header
 * and the fields of the answers the plugin reads, all here.
 */

'use strict';

const { isValidCollectorId } = require('../collector-id');

// Under the collector API's base URL, with the pairing secret as the bearer token.
const PAIRING_PATH = '/pairing';
const ACK_PATH = '/pairing/ack';

// Sent with every request to the collector API: the installation's id.
const INSTALLATION_HEADER = 'Saillogger-Installation';

// The pairing answer's `state`.
const WAITING = 'waiting';
const CLAIMED = 'claimed';

// The configuration's anchor-only flag.
const ANCHOR_ONLY_FIELD = 'anchorOnly';

// A 410 with exactly this body ends the pairing.
const UNLINKED_STATUS = 410;
const UNLINKED_ERROR = 'unlinked';

const MAX_LABEL_LENGTH = 100;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Whether a 200's body is the service's answer to the poll or the ack: a `state` string and a numeric `serverTime`. */
function isPairingAnswer(body) {
  return isObject(body) && typeof body.state === 'string' &&
    typeof body.serverTime === 'number' && Number.isFinite(body.serverTime);
}

/** A boat label fit to show: text without the Collector ID in it, shortened, or null. */
function boatLabel(raw, collectorId) {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (typeof collectorId === 'string' && collectorId !== '' && text.toLowerCase().includes(collectorId.toLowerCase())) return null;
  const label = Array.from(text).slice(0, MAX_LABEL_LENGTH).join('').trim();
  return label === '' ? null : label;
}

/**
 * What a claimed answer gives: { collectorId, anchorOnly, label }, or null
 * when the answer is not a claim the plugin can use.
 */
function claimFrom(body) {
  if (!isPairingAnswer(body) || body.state !== CLAIMED) return null;
  const collectorId = typeof body.collectorId === 'string' ? body.collectorId.trim() : '';
  if (!isValidCollectorId(collectorId) || typeof body.anchorOnly !== 'boolean') return null;
  const boat = isObject(body.boat) ? body.boat : {};
  return { collectorId, anchorOnly: body.anchorOnly, label: boatLabel(boat.label, collectorId) };
}

/** Whether an answer ends the pairing: a 410 whose body is exactly {"error":"unlinked"}. */
function isUnlinked(status, body) {
  return status === UNLINKED_STATUS && isObject(body) &&
    Object.keys(body).length === 1 && body.error === UNLINKED_ERROR;
}

/** The anchor-only flag of a configuration body: true, false, or null when it has none. */
function anchorOnlyOf(body) {
  const value = isObject(body) ? body[ANCHOR_ONLY_FIELD] : undefined;
  return typeof value === 'boolean' ? value : null;
}

/** The ack's body. */
function ackBody({ instanceId, agentVersion }) {
  return { instanceId, agentVersion };
}

module.exports = {
  PAIRING_PATH,
  ACK_PATH,
  INSTALLATION_HEADER,
  WAITING,
  CLAIMED,
  ANCHOR_ONLY_FIELD,
  UNLINKED_STATUS,
  isPairingAnswer,
  boatLabel,
  claimFrom,
  isUnlinked,
  anchorOnlyOf,
  ackBody,
};
