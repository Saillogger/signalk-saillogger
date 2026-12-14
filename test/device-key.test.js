'use strict';

/*
 * The device key and its certificate, the ids the phones and Saillogger
 * know it by, and the phones list and proofs the watch port checks.
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { makeDeviceKey, loadDeviceKey, jwkOf, keyIdOf, deviceKeyOf } = require('../lib/pairing/device-key');
const { phonesFrom, phoneFrom, proofMessage, verifyProof } = require('../lib/local/phones');

// The protocol's test vector: a throwaway key's certificate, made with OpenSSL.
const VECTOR = {
  cert: `-----BEGIN CERTIFICATE-----
MIIBYDCCAQagAwIBAgIUCFHxd5yW8QlHSc+y/Mr1iEpXWuEwCgYIKoZIzj0EAwIw
FTETMBEGA1UEAwwKU2FpbGxvZ2dlcjAgFw0wMDAxMDEwMDAwMDBaGA85OTk5MTIz
MTIzNTk1OVowFTETMBEGA1UEAwwKU2FpbGxvZ2dlcjBZMBMGByqGSM49AgEGCCqG
SM49AwEHA0IABH/CK0gWgLd5Oz2hZt6f3rhOCDwDCGoIcHno+qpY8mFFZY903H80
d3vIqeDbQNhT3bwSdYUzpFaceBBWXYQzHLGjMjAwMB0GA1UdDgQWBBThp/nX9wi7
5+ASvli5LhY88N51hjAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUC
IQDi9gYafBEmC78KhT3cmAWL/vY7ke+2Pxmn3DZeu20NIQIgASUVtLQtza1ZoFjj
GE8Tv+6F7SbQ4i6FtqgipOU4jts=
-----END CERTIFICATE-----
`,
  jwk: '{"crv":"P-256","kty":"EC","x":"f8IrSBaAt3k7PaFm3p_euE4IPAMIaghweej6qljyYUU","y":"ZY903H80d3vIqeDbQNhT3bwSdYUzpFaceBBWXYQzHLE"}',
  deviceKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEf8IrSBaAt3k7PaFm3p_euE4IPAMIaghweej6qljyYUVlj3TcfzR3e8ip4NtA2FPdvBJ1hTOkVpx4EFZdhDMcsQ',
  id: 'ilw8v6wwvf67VvRcLS_eZkdmxHLv6_xiqExBJ9mlETs',
  idHex: '8a5c3cbfac30bdfebb56f45c2d2fde664766c472efebfc62a84c4127d9a5113b',
  nonce: 'QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8',
  signed: '7361696c6c6f676765722d70686f6e652d70726f6f662f32'
    + '00'
    + '404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f'
    + '8a5c3cbfac30bdfebb56f45c2d2fde664766c472efebfc62a84c4127d9a5113b',
};

/** The elements of a DER SEQUENCE's content: [{ tag, content }]. */
function children(buffer) {
  const out = [];
  for (let i = 0; i < buffer.length;) {
    const tag = buffer[i];
    let length = buffer[i + 1];
    let start = i + 2;
    if (length & 0x80) {
      const n = length & 0x7f;
      length = buffer.subarray(start, start + n).reduce((sum, byte) => sum * 256 + byte, 0);
      start += n;
    }
    out.push({ tag, content: buffer.subarray(start, start + length) });
    i = start + length;
  }
  return out;
}

const derOf = (pem) => Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ''), 'base64');

/** A phone key, and its entry as her phones list has it. */
function phone({ role = 'crew', member = '4821' } = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { kty, crv, x, y } = publicKey.export({ format: 'jwk' });
  const key = { kty, crv, x, y };
  return { privateKey, entry: { keyId: keyIdOf(key), key, role, member } };
}

const sign = (privateKey, message) => crypto.sign('sha256', message, { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');

test('the test vector\'s certificate gives its JWK, its deviceKey, its id, and the 89 bytes a phone signs', () => {
  const publicKey = new crypto.X509Certificate(VECTOR.cert).publicKey;
  assert.equal(JSON.stringify(jwkOf(publicKey)), VECTOR.jwk);
  assert.equal(deviceKeyOf(publicKey), VECTOR.deviceKey);
  assert.equal(Buffer.from(VECTOR.deviceKey, 'base64url').length, 91);
  assert.equal(keyIdOf(publicKey), VECTOR.id);
  assert.equal(keyIdOf(JSON.parse(VECTOR.jwk)), VECTOR.id);
  assert.equal(Buffer.from(VECTOR.id, 'base64url').toString('hex'), VECTOR.idHex);
  const signed = proofMessage(Buffer.from(VECTOR.nonce, 'base64url'), VECTOR.id);
  assert.equal(signed.length, 89);
  assert.equal(signed.toString('hex'), VECTOR.signed);
});

test('a device key\'s certificate: X.509 v3, ECDSA with SHA-256, CN=Saillogger, from 2000 to 9999, self-signed, and nothing else', () => {
  const made = makeDeviceKey();
  const cert = new crypto.X509Certificate(made.cert);
  assert.equal(cert.subject, 'CN=Saillogger');
  assert.equal(cert.issuer, 'CN=Saillogger');
  assert.equal(new Date(cert.validFrom).toISOString(), '2000-01-01T00:00:00.000Z');
  assert.equal(new Date(cert.validTo).toISOString(), '9999-12-31T23:59:59.000Z');
  assert.equal(cert.verify(cert.publicKey), true, 'signed by its own key');
  assert.equal(cert.checkPrivateKey(crypto.createPrivateKey(made.key)), true);
  assert.equal(cert.publicKey.asymmetricKeyDetails.namedCurve, 'prime256v1');

  const [tbs, algorithm, signature] = children(children(derOf(made.cert))[0].content);
  assert.deepEqual(children(algorithm.content).map((e) => e.content.toString('hex')), ['2a8648ce3d040302'], 'ecdsa-with-SHA256');
  assert.equal(signature.tag, 0x03);
  const fields = children(tbs.content);
  assert.deepEqual(fields.map((e) => e.tag), [0xa0, 0x02, 0x30, 0x30, 0x30, 0x30, 0x30], 'version, serial, algorithm, issuer, validity, subject, key: no extensions');
  assert.equal(fields[0].content.toString('hex'), '020102', 'v3');
  assert.equal(fields[1].content.length, 16);
  assert.ok(fields[1].content[0] >= 0x40 && fields[1].content[0] < 0x80, 'a positive serial, in as few bytes as DER asks');
  const text = derOf(made.cert).toString('latin1');
  assert.equal((text.match(/Saillogger/g) || []).length, 2, 'the names, and nothing else to read');

  const other = new crypto.X509Certificate(makeDeviceKey().cert);
  assert.notEqual(other.serialNumber, cert.serialNumber, 'a random serial');
  assert.notEqual(other.fingerprint256, cert.fingerprint256);
});

test('a kept device key gives its id and deviceKey; one that cannot be used gives null', () => {
  const made = makeDeviceKey();
  const loaded = loadDeviceKey(made);
  const publicKey = new crypto.X509Certificate(made.cert).publicKey;
  assert.deepEqual(loaded, { key: made.key, cert: made.cert, id: keyIdOf(publicKey), deviceKey: deviceKeyOf(publicKey) });
  assert.match(loaded.id, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(loaded.deviceKey, 'base64url').length, 91);
  assert.equal(loadDeviceKey({ key: makeDeviceKey().key, cert: made.cert }), null, 'a certificate for another key');
  assert.equal(loadDeviceKey({ key: 'not a key', cert: made.cert }), null);
  assert.equal(loadDeviceKey({ key: made.key, cert: 'not a certificate' }), null);
  const ed25519 = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.equal(loadDeviceKey({ key: ed25519, cert: made.cert }), null, 'not a P-256 key');
});

test('her phones: each entry checked, and those that are not right left out', () => {
  const good = phone({ role: 'owner', member: '7' });
  const crew = phone();
  const { x, y } = good.entry.key;
  const bad = [
    null, 'phone', [], {},
    { ...crew.entry, keyId: good.entry.keyId }, // a keyId of another key
    { ...crew.entry, role: 'skipper' },
    { ...crew.entry, member: 4821 },
    { ...crew.entry, key: { ...crew.entry.key, d: 'secret' } }, // more than kty, crv, x and y
    { ...crew.entry, key: { kty: 'EC', crv: 'P-384', x, y } },
    { ...crew.entry, key: { kty: 'EC', crv: 'P-256', x: `${x}=`, y } },
    { ...crew.entry, key: { kty: 'EC', crv: 'P-256', x: x.slice(0, 42), y } },
    { ...crew.entry, key: { kty: 'EC', crv: 'P-256', x, y: x } }, // not on the curve
    { ...crew.entry, key: 'a key' },
  ];
  for (const entry of bad) assert.equal(phoneFrom(entry), null, JSON.stringify(entry));
  const listed = phonesFrom({ phones: [good.entry, ...bad, crew.entry, { ...good.entry, role: 'crew' }] });
  assert.deepEqual(listed, [good.entry, crew.entry], 'in order, each key once');
  assert.deepEqual(phonesFrom({ phones: [] }), []);
  assert.deepEqual(phonesFrom({}), []);
  assert.deepEqual(phonesFrom(null), []);
  assert.deepEqual(phonesFrom({ phones: { 0: good.entry } }), []);
});

test('a proof verifies with the phone\'s key over the same 89 bytes, and nothing else does', () => {
  const p = phone();
  const nonce = crypto.randomBytes(32);
  const message = proofMessage(nonce, VECTOR.id);
  const proof = sign(p.privateKey, message);
  assert.equal(verifyProof(p.entry, message, proof), true);
  assert.equal(verifyProof(p.entry, proofMessage(crypto.randomBytes(32), VECTOR.id), proof), false, 'another nonce');
  assert.equal(verifyProof(p.entry, proofMessage(nonce, keyIdOf(phone().entry.key)), proof), false, 'another device key');
  assert.equal(verifyProof(phone().entry, message, proof), false, 'another phone');
  const der = crypto.sign('sha256', message, p.privateKey).toString('base64url');
  assert.equal(verifyProof(p.entry, message, der), false, 'DER, not r‖s');
  for (const odd of [undefined, 42, '', `${proof}=`, proof.slice(1), Buffer.from(proof, 'base64url').toString('base64')]) {
    assert.equal(verifyProof(p.entry, message, odd), false, String(odd));
  }
});
