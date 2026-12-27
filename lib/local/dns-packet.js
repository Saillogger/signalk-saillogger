/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * DNS messages as Multicast DNS uses them (RFC 1035, RFC 6762): decoding
 * any message, and encoding the records the plugin's responder sends.
 *
 * A name is an array of labels, each a UTF-8 string of 1 to 63 bytes:
 * ['saillogger-0a1b2c3d', 'local']. Names are compared without regard to
 * ASCII case.
 */

'use strict';

const net = require('net');

const TYPE = Object.freeze({ A: 1, PTR: 12, TXT: 16, AAAA: 28, SRV: 33, NSEC: 47, ANY: 255 });
const CLASS_IN = 1;
const CLASS_ANY = 255;
// In a question, unicast response wanted (QU); in a record, the cache-flush bit.
const TOP_BIT = 0x8000;

const FLAG_RESPONSE = 0x8000;
const FLAG_AUTHORITATIVE = 0x0400;
const FLAG_TRUNCATED = 0x0200;

const MAX_LABEL = 63; // bytes
const MAX_NAME = 255; // bytes, encoded
const MAX_POINTERS = 32; // followed while decoding one name

class PacketError extends Error {}

function fail(message) {
  throw new PacketError(message);
}

const lower = (text) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** A name's key, the same for names that differ only in ASCII case. */
function nameKey(labels) {
  return JSON.stringify(labels.map(lower));
}

function sameName(a, b) {
  return a.length === b.length && a.every((label, i) => lower(label) === lower(b[i]));
}

/** Text for logs: labels joined with dots, and dots within a label escaped. */
function nameText(labels) {
  return labels.map((label) => label.replace(/[.\\]/g, (c) => `\\${c}`)).join('.');
}

function labelBytes(label) {
  const bytes = Buffer.from(label, 'utf8');
  if (bytes.length === 0 || bytes.length > MAX_LABEL) fail(`a label of ${bytes.length} bytes`);
  return bytes;
}

// ---- decoding ----

function readName(buf, start) {
  const labels = [];
  let offset = start;
  let end = -1; // where the name ends in the message, after its first pointer
  let pointers = 0;
  let length = 1;
  for (;;) {
    if (offset >= buf.length) fail('a name runs past the end');
    const size = buf[offset];
    if (size === 0) {
      if (end < 0) end = offset + 1;
      return { labels, end };
    }
    if ((size & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) fail('a name runs past the end');
      pointers += 1;
      if (pointers > MAX_POINTERS) fail('a name has too many pointers');
      if (end < 0) end = offset + 2;
      offset = ((size & 0x3f) << 8) | buf[offset + 1];
      continue;
    }
    if (size & 0xc0) fail('a label of an unknown type');
    length += size + 1;
    if (length > MAX_NAME) fail('a name is too long');
    if (offset + 1 + size > buf.length) fail('a label runs past the end');
    labels.push(buf.toString('utf8', offset + 1, offset + 1 + size));
    offset += 1 + size;
  }
}

function readTxt(rdata) {
  const strings = [];
  let offset = 0;
  while (offset < rdata.length) {
    const size = rdata[offset];
    if (offset + 1 + size > rdata.length) fail('a TXT string runs past the end');
    strings.push(rdata.toString('utf8', offset + 1, offset + 1 + size));
    offset += 1 + size;
  }
  return strings;
}

function readBitmap(buf, start, end) {
  const types = [];
  let offset = start;
  while (offset < end) {
    if (offset + 2 > end) fail('an NSEC bitmap runs past the end');
    const window = buf[offset];
    const size = buf[offset + 1];
    if (size < 1 || size > 32 || offset + 2 + size > end) fail('an NSEC bitmap of a bad size');
    for (let i = 0; i < size; i += 1) {
      for (let bit = 0; bit < 8; bit += 1) {
        if (buf[offset + 2 + i] & (0x80 >> bit)) types.push(window * 256 + i * 8 + bit);
      }
    }
    offset += 2 + size;
  }
  return types;
}

/** The rdata of the types the responder looks into, decoded; null for others. */
function readData(buf, type, start, size) {
  const end = start + size;
  switch (type) {
    case TYPE.A:
      if (size !== 4) fail('an A record of a bad size');
      return [...buf.subarray(start, end)].join('.');
    case TYPE.PTR: {
      const name = readName(buf, start);
      if (name.end !== end) fail('a PTR name does not end with its record');
      return name.labels;
    }
    case TYPE.SRV: {
      if (size < 7) fail('an SRV record of a bad size');
      const target = readName(buf, start + 6);
      if (target.end !== end) fail('an SRV name does not end with its record');
      return { priority: buf.readUInt16BE(start), weight: buf.readUInt16BE(start + 2), port: buf.readUInt16BE(start + 4), target: target.labels };
    }
    case TYPE.TXT:
      return readTxt(buf.subarray(start, end));
    case TYPE.NSEC: {
      const next = readName(buf, start);
      if (next.end > end) fail('an NSEC name runs past its record');
      return { next: next.labels, types: readBitmap(buf, next.end, end) };
    }
    default:
      return null;
  }
}

/**
 * A DNS message: { id, flags, response, truncated, opcode, rcode,
 * questions: [{ name, type, cls, qu }], answers, authorities, additionals },
 * each record { name, type, cls, flush, ttl, rdata, data }: `rdata` the raw
 * bytes, `data` decoded for A, PTR, SRV, TXT and NSEC. Throws a PacketError
 * when the message is malformed.
 */
function decode(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) fail('shorter than a header');
  const flags = buf.readUInt16BE(2);
  const message = {
    id: buf.readUInt16BE(0),
    flags,
    response: (flags & FLAG_RESPONSE) !== 0,
    truncated: (flags & FLAG_TRUNCATED) !== 0,
    opcode: (flags >> 11) & 0x0f,
    rcode: flags & 0x0f,
    questions: [],
    answers: [],
    authorities: [],
    additionals: [],
  };
  const counts = [buf.readUInt16BE(4), buf.readUInt16BE(6), buf.readUInt16BE(8), buf.readUInt16BE(10)];
  let offset = 12;
  for (let i = 0; i < counts[0]; i += 1) {
    const name = readName(buf, offset);
    offset = name.end;
    if (offset + 4 > buf.length) fail('a question runs past the end');
    const cls = buf.readUInt16BE(offset + 2);
    message.questions.push({ name: name.labels, type: buf.readUInt16BE(offset), cls: cls & ~TOP_BIT, qu: (cls & TOP_BIT) !== 0 });
    offset += 4;
  }
  for (const [section, count] of [['answers', counts[1]], ['authorities', counts[2]], ['additionals', counts[3]]]) {
    for (let i = 0; i < count; i += 1) {
      const name = readName(buf, offset);
      offset = name.end;
      if (offset + 10 > buf.length) fail('a record runs past the end');
      const type = buf.readUInt16BE(offset);
      const cls = buf.readUInt16BE(offset + 2);
      const size = buf.readUInt16BE(offset + 8);
      const start = offset + 10;
      if (start + size > buf.length) fail('a record\'s data runs past the end');
      message[section].push({
        name: name.labels,
        type,
        cls: cls & ~TOP_BIT,
        flush: (cls & TOP_BIT) !== 0,
        ttl: buf.readUInt32BE(offset + 4),
        rdata: buf.subarray(start, start + size),
        data: readData(buf, type, start, size),
      });
      offset = start + size;
    }
  }
  return message;
}

// ---- encoding ----

/** The labels of a name, uncompressed, as in rdata. */
function nameBytes(labels) {
  const parts = [];
  let length = 1;
  for (const label of labels) {
    const bytes = labelBytes(label);
    length += bytes.length + 1;
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  if (length > MAX_NAME) fail('a name is too long');
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function txtBytes(strings) {
  if (strings.length === 0) return Buffer.from([0]);
  return Buffer.concat(strings.map((text) => {
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > 255) fail('a TXT string is too long');
    return Buffer.concat([Buffer.from([bytes.length]), bytes]);
  }));
}

function bitmapBytes(types) {
  const windows = new Map();
  for (const type of [...new Set(types)].sort((a, b) => a - b)) {
    const window = type >> 8;
    const bits = windows.get(window) || Buffer.alloc(32);
    bits[(type & 0xff) >> 3] |= 0x80 >> (type & 7);
    windows.set(window, bits);
  }
  const parts = [];
  for (const [window, bits] of windows) {
    let size = 32;
    while (size > 1 && bits[size - 1] === 0) size -= 1;
    parts.push(Buffer.from([window, size]), bits.subarray(0, size));
  }
  return Buffer.concat(parts);
}

/**
 * A record's rdata, without compression: A (data: '192.0.2.1'), PTR
 * (labels), SRV ({ priority, weight, port, target }), TXT (strings) and
 * NSEC ({ next, types }).
 */
function dataBytes(type, data) {
  switch (type) {
    case TYPE.A:
      if (!net.isIPv4(data)) fail(`not an IPv4 address: ${data}`);
      return Buffer.from(data.split('.').map(Number));
    case TYPE.PTR:
      return nameBytes(data);
    case TYPE.SRV: {
      const head = Buffer.alloc(6);
      head.writeUInt16BE(data.priority || 0, 0);
      head.writeUInt16BE(data.weight || 0, 2);
      head.writeUInt16BE(data.port, 4);
      return Buffer.concat([head, nameBytes(data.target)]);
    }
    case TYPE.TXT:
      return txtBytes(data);
    case TYPE.NSEC:
      return Buffer.concat([nameBytes(data.next), bitmapBytes(data.types)]);
    default:
      fail(`cannot encode records of type ${type}`);
  }
  return null;
}

/** A message being written, with the names written so far for compression. */
class Writer {
  constructor() {
    this.parts = [];
    this.length = 0;
    this.names = new Map(); // exact labels from a label on -> offset
  }

  push(bytes) {
    this.parts.push(bytes);
    this.length += bytes.length;
  }

  name(labels) {
    nameBytes(labels); // checked whole
    for (let i = 0; i < labels.length; i += 1) {
      const key = JSON.stringify(labels.slice(i));
      const at = this.names.get(key);
      if (at !== undefined) {
        this.push(Buffer.from([0xc0 | (at >> 8), at & 0xff]));
        return;
      }
      if (this.length < 0x4000) this.names.set(key, this.length);
      const bytes = labelBytes(labels[i]);
      this.push(Buffer.concat([Buffer.from([bytes.length]), bytes]));
    }
    this.push(Buffer.from([0]));
  }

  record(r) {
    this.name(r.name);
    const head = Buffer.alloc(10);
    head.writeUInt16BE(r.type, 0);
    head.writeUInt16BE((r.cls || CLASS_IN) | (r.flush ? TOP_BIT : 0), 2);
    head.writeUInt32BE(r.ttl, 4);
    if (r.type === TYPE.PTR) {
      // PTR rdata is compressed like any name; the length is filled in after.
      this.push(head);
      const before = this.length;
      this.name(r.data);
      head.writeUInt16BE(this.length - before, 8);
      return;
    }
    const rdata = dataBytes(r.type, r.data);
    head.writeUInt16BE(rdata.length, 8);
    this.push(head);
    this.push(rdata);
  }

  bytes() {
    return Buffer.concat(this.parts, this.length);
  }
}

/**
 * Encodes a message: { id, flags, questions: [{ name, type, qu }], answers,
 * authorities, additionals }, each record { name, type, flush, ttl, data }.
 * Owner names and PTR targets are compressed.
 */
function encode({ id = 0, flags = 0, questions = [], answers = [], authorities = [], additionals = [] }) {
  const writer = new Writer();
  const head = Buffer.alloc(12);
  head.writeUInt16BE(id, 0);
  head.writeUInt16BE(flags, 2);
  head.writeUInt16BE(questions.length, 4);
  head.writeUInt16BE(answers.length, 6);
  head.writeUInt16BE(authorities.length, 8);
  head.writeUInt16BE(additionals.length, 10);
  writer.push(head);
  for (const q of questions) {
    writer.name(q.name);
    const tail = Buffer.alloc(4);
    tail.writeUInt16BE(q.type, 0);
    tail.writeUInt16BE((q.cls || CLASS_IN) | (q.qu ? TOP_BIT : 0), 2);
    writer.push(tail);
  }
  for (const r of [...answers, ...authorities, ...additionals]) writer.record(r);
  return writer.bytes();
}

const NAMED = new Set([TYPE.PTR, TYPE.SRV, TYPE.NSEC]); // types with a name in their rdata

function foldNames(type, data) {
  if (type === TYPE.PTR) return data.map(lower);
  if (type === TYPE.SRV) return { ...data, target: data.target.map(lower) };
  if (type === TYPE.NSEC) return { ...data, next: data.next.map(lower) };
  return data;
}

/**
 * A record's rdata, uncompressed, as records are compared: one of ours
 * ({ type, data }) or a received one. With `fold`, the names in it are in
 * lower case.
 */
function rdataOf(record, { fold = false } = {}) {
  const received = Buffer.isBuffer(record.rdata);
  if (received && (!NAMED.has(record.type) || record.data === null)) return record.rdata;
  try {
    return dataBytes(record.type, fold ? foldNames(record.type, record.data) : record.data);
  } catch (err) {
    if (received && err instanceof PacketError) return record.rdata;
    throw err;
  }
}

/** Whether two records have the same name, type, class and rdata. */
function sameRecord(a, b) {
  return a.type === b.type && (a.cls || CLASS_IN) === (b.cls || CLASS_IN) && sameName(a.name, b.name) &&
    rdataOf(a, { fold: true }).equals(rdataOf(b, { fold: true }));
}

module.exports = {
  TYPE,
  CLASS_IN,
  CLASS_ANY,
  TOP_BIT,
  FLAG_RESPONSE,
  FLAG_AUTHORITATIVE,
  FLAG_TRUNCATED,
  MAX_LABEL,
  PacketError,
  decode,
  encode,
  nameKey,
  sameName,
  nameText,
  rdataOf,
  sameRecord,
};
