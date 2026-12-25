/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The phones that may open a session on the watch port. Saillogger lists
 * them in the boat's configuration, oldest first, as
 * anchorAlarm.phones: [{ keyId, key, role, member }].
 *
 *   - `key` is the phone's P-256 key, a JWK of exactly kty, crv, x and y;
 *     `keyId` its RFC 7638 thumbprint; `role` owner or crew; `member` the
 *     member's account id, as a string. An entry that is not so is left
 *     out, and so is a key listed again.
 *   - A phone proves it holds its key with an ES256 signature (r‖s) over 89
 *     bytes: "saillogger-phone-proof/2", a zero byte, the device's nonce for
 *     the session (32 bytes), and the device key's id, decoded (32 bytes).
 *     So a signature is good on no other connection.
 */

'use strict';

const crypto = require('crypto');
const { keyIdOf } = require('../pairing/device-key');

const PROOF_LABEL = Buffer.from('saillogger-phone-proof/2\0', 'ascii');
const ROLES = Object.freeze(['owner', 'crew']);
const COORDINATE = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, in base64url
const PROOF = /^[A-Za-z0-9_-]{86}$/; // 64 bytes, in base64url

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isCoordinate(value) {
  return typeof value === 'string' && COORDINATE.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value;
}

/** A P-256 key's JWK, if `key` is one of exactly kty, crv, x and y; else null, as always before Node.js 16, which cannot use one. */
function jwkFrom(key) {
  if (!isObject(key) || Object.keys(key).sort().join(',') !== 'crv,kty,x,y') return null;
  if (key.kty !== 'EC' || key.crv !== 'P-256') return null;
  const jwk = { kty: 'EC', crv: 'P-256', x: key.x, y: key.y };
  try {
    if (!isCoordinate(key.x) || !isCoordinate(key.y)) return null;
    crypto.createPublicKey({ key: jwk, format: 'jwk' }); // a point on the curve
  } catch (err) {
    return null;
  }
  return jwk;
}

/** One entry of the list, checked: { keyId, key, role, member }, or null. */
function phoneFrom(entry) {
  if (!isObject(entry) || typeof entry.keyId !== 'string' || !ROLES.includes(entry.role) || typeof entry.member !== 'string') return null;
  const key = jwkFrom(entry.key);
  if (!key || keyIdOf(key) !== entry.keyId) return null;
  return { keyId: entry.keyId, key, role: entry.role, member: entry.member };
}

/** The phones a configuration's anchorAlarm block lists, checked; `inHand` when it has no list. */
function phonesFrom(anchorAlarm, inHand = []) {
  if (!isObject(anchorAlarm) || !Array.isArray(anchorAlarm.phones)) return inHand;
  const phones = [];
  for (const phone of anchorAlarm.phones.map(phoneFrom)) {
    if (phone && !phones.some((p) => p.keyId === phone.keyId)) phones.push(phone);
  }
  return phones;
}

/** The 89 bytes a phone signs for a session: the label, a zero byte, the nonce, and the device key's id, decoded. */
function proofMessage(nonce, deviceKeyId) {
  return Buffer.concat([PROOF_LABEL, nonce, Buffer.from(deviceKeyId, 'base64url')]);
}

/** Whether `proof`, base64url of the 64 bytes r‖s, is `phone`'s ES256 signature over `message`. */
function verifyProof(phone, message, proof) {
  if (typeof proof !== 'string' || !PROOF.test(proof)) return false;
  try {
    const key = crypto.createPublicKey({ key: phone.key, format: 'jwk' });
    return crypto.verify('sha256', message, { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(proof, 'base64url'));
  } catch (err) {
    return false;
  }
}

module.exports = { phonesFrom, phoneFrom, proofMessage, verifyProof, ROLES };
