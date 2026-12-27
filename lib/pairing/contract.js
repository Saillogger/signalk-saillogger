/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The pairing as Saillogger's collector API has it: the paths, the header
 * and the fields of the answers the plugin reads, all here; and where a
 * telemetry answer carries commands from ashore (relay/commands.js).
 */

'use strict';

const { isValidCollectorId } = require('../collector-id');
const { DEVICE_KIND } = require('../constants');

// Under the collector API's base URL, with the pairing secret as the bearer
// token. Both are POSTs; the poll has no body.
const PAIRING_PATH = '/pairing';
const ACK_PATH = '/pairing/ack';

// Registers the device key, with the Collector ID as the bearer token: a POST.
const DEVICE_KEY_PATH = '/device-key';

// Sent with every request to the collector API: the installation's id.
const INSTALLATION_HEADER = 'Saillogger-Installation';

// The pairing answer's `state`.
const PENDING = 'pending';
const CLAIMED = 'claimed';

// The configuration's anchor-only flag.
const ANCHOR_ONLY_FIELD = 'anchorOnly';

// A 410 with exactly this body ends the pairing.
const UNLINKED_STATUS = 410;
const UNLINKED_ERROR = 'unlinked';

// Commands from ashore in a telemetry answer: anchorAlarm.commands, as
// [{ phone, command, sig }]. The answer's own `commands` is another queue,
// Saillogger's website's, never read.
const ANCHOR_ALARM_FIELD = 'anchorAlarm';
const COMMANDS_FIELD = 'commands';

const MAX_LABEL_LENGTH = 100;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The commands from ashore a telemetry answer carries, [{ phone, command, sig }, ...]: [] when it has none. */
function commandsOf(body) {
  const block = isObject(body) ? body[ANCHOR_ALARM_FIELD] : null;
  return isObject(block) && Array.isArray(block[COMMANDS_FIELD]) ? block[COMMANDS_FIELD] : [];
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
  return { collectorId, anchorOnly: body.anchorOnly, label: boatLabel(body.boatName, collectorId) };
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

/** The body that registers the device key, of the ack or by Collector ID: its kind, and the key (device-key.js). */
function deviceKeyBody({ deviceKey }) {
  return { kind: DEVICE_KIND, deviceKey };
}

/** Whether an answer to the ack says Saillogger registered the device key with it. */
function ackRegistered(body) {
  return isObject(body) && body.deviceKey === 'registered';
}

/** Whether an answer to the registration by Collector ID registered the key: a 200 {"state":"registered"}. */
function isRegistered(status, body) {
  return status === 200 && isObject(body) && body.state === 'registered';
}

/**
 * Whether it refused the key for good: a 409 with Saillogger's error, such
 * as {"error":"key_registered"} when she has another key, or
 * {"error":"pairing_required"}. Trying again changes neither. A 409
 * without one, such as a proxy's, is tried again.
 */
function isKeyRefused(status, body) {
  return status === 409 && isObject(body) && typeof body.error === 'string';
}

module.exports = {
  PAIRING_PATH,
  ACK_PATH,
  DEVICE_KEY_PATH,
  INSTALLATION_HEADER,
  PENDING,
  CLAIMED,
  ANCHOR_ONLY_FIELD,
  UNLINKED_STATUS,
  commandsOf,
  isPairingAnswer,
  boatLabel,
  claimFrom,
  isUnlinked,
  anchorOnlyOf,
  deviceKeyBody,
  ackRegistered,
  isRegistered,
  isKeyRefused,
};
