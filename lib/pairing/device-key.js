/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The device key: the P-256 key of the watch port's TLS certificate, made
 * when the plugin is paired and kept with the pairing. Saillogger lists it
 * for the boat, and her phones trust the plugin's watch by it.
 *
 *   - Its certificate is self-signed and long-lived: X.509 v3, ECDSA with
 *     SHA-256, a random serial number, CN=Saillogger as subject and issuer,
 *     valid from 1 January 2000 to 31 December 9999. It names no boat and
 *     carries no id: the phones pin the key, not the certificate.
 *   - `deviceKey` is the key as Saillogger takes it: its DER
 *     SubjectPublicKeyInfo, the point uncompressed (91 bytes).
 *   - Its id is its RFC 7638 thumbprint: the SHA-256 of its JWK, with
 *     exactly crv, kty, x and y, in that order and without spaces. mDNS
 *     announces it as `fp`.
 *
 * base64url is always without padding.
 */

'use strict';

const crypto = require('crypto');

const CURVE = 'prime256v1'; // P-256

// DER tags.
const INTEGER = 0x02;
const BIT_STRING = 0x03;
const OID = 0x06;
const UTF8_STRING = 0x0c;
const UTC_TIME = 0x17;
const GENERALIZED_TIME = 0x18;
const SEQUENCE = 0x30;
const SET = 0x31;
const VERSION = 0xa0; // [0], explicit

function lengthOf(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  for (let n = length; n > 0; n = Math.floor(n / 256)) bytes.unshift(n % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

/** A DER element: `tag`, the length, then `content`. */
function der(tag, ...content) {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), lengthOf(body.length), body]);
}

// ecdsa-with-SHA256 (1.2.840.10045.4.3.2)
const ECDSA_WITH_SHA256 = der(SEQUENCE, der(OID, Buffer.from('2a8648ce3d040302', 'hex')));
// CN=Saillogger (commonName is 2.5.4.3)
const NAME = der(SEQUENCE, der(SET, der(SEQUENCE, der(OID, Buffer.from('550403', 'hex')), der(UTF8_STRING, Buffer.from('Saillogger')))));
// From 1 January 2000 to 31 December 9999: UTCTime until 2049, GeneralizedTime from 2050 (RFC 5280).
const VALIDITY = der(SEQUENCE, der(UTC_TIME, Buffer.from('000101000000Z')), der(GENERALIZED_TIME, Buffer.from('99991231235959Z')));

/** The DER certificate for `publicKey`, signed by `privateKey`, its own. */
function certificate(privateKey, publicKey, randomBytes = crypto.randomBytes) {
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x3f) | 0x40; // positive, and in as few bytes as DER asks
  const tbs = der(SEQUENCE,
    der(VERSION, der(INTEGER, Buffer.from([2]))), // v3
    der(INTEGER, serial),
    ECDSA_WITH_SHA256,
    NAME,
    VALIDITY,
    NAME,
    publicKey.export({ type: 'spki', format: 'der' }));
  const signature = crypto.sign('sha256', tbs, privateKey); // DER, as X.509 has it
  return der(SEQUENCE, tbs, ECDSA_WITH_SHA256, der(BIT_STRING, Buffer.from([0]), signature));
}

function pem(label, data) {
  return `-----BEGIN ${label}-----\n${data.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;
}

/** What a device key needs that this Node.js lacks, or null. */
const KEY_NEEDS = crypto.X509Certificate ? null : 'Node.js 16 or later';

/** A new device key and its certificate, as the pairing keeps them: { key, cert }, both PEM. Throws on a Node.js that could not use them. */
function makeDeviceKey() {
  if (KEY_NEEDS) throw new Error(`it needs ${KEY_NEEDS}`);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: CURVE });
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: pem('CERTIFICATE', certificate(privateKey, publicKey)),
  };
}

/** A P-256 public key's JWK as RFC 7638 has it: exactly crv, kty, x and y, in that order. */
function jwkOf(publicKey) {
  const { crv, kty, x, y } = publicKey.export({ format: 'jwk' });
  return { crv, kty, x, y };
}

/** The id of a P-256 key, given as a KeyObject or a JWK: its RFC 7638 thumbprint, in base64url. */
function keyIdOf(key) {
  const { crv, kty, x, y } = key instanceof crypto.KeyObject ? jwkOf(key) : key;
  return crypto.createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest('base64url');
}

/** A public key as Saillogger takes it: its DER SubjectPublicKeyInfo, in base64url. */
function deviceKeyOf(publicKey) {
  return publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
}

/**
 * A device key as the pairing keeps it, ready for use: { key, cert, id,
 * deviceKey }; null when it cannot be used, as when its certificate is not
 * its own.
 */
function loadDeviceKey(kept) {
  try {
    const privateKey = crypto.createPrivateKey(kept.key);
    const details = privateKey.asymmetricKeyDetails || {};
    if (privateKey.asymmetricKeyType !== 'ec' || details.namedCurve !== CURVE) return null;
    if (!new crypto.X509Certificate(kept.cert).checkPrivateKey(privateKey)) return null;
    const publicKey = crypto.createPublicKey(privateKey);
    return { key: kept.key, cert: kept.cert, id: keyIdOf(publicKey), deviceKey: deviceKeyOf(publicKey) };
  } catch (err) {
    return null;
  }
}

module.exports = { makeDeviceKey, loadDeviceKey, certificate, jwkOf, keyIdOf, deviceKeyOf, KEY_NEEDS };
