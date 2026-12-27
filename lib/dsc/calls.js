/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * DSC messages as events for POST /events: the NMEA 0183 sentences Signal K's
 * connections pass on ($--DSC, and the $--DSE that refines a call's position)
 * and NMEA 2000 PGN 129808 as canboatjs decodes it. Nothing is written to
 * Signal K.
 */

'use strict';

const crypto = require('crypto');
const { dscSentence, parseDsc, parseDse, refinePosition, normalizePgn129808 } = require('./parsers');
const { coordinate } = require('../vessel/sample');

const PGN = 129808;
// A $--DSE refines the latest call from the same station, this recent.
const DSE_PAIRING_MS = 2 * 60 * 1000;

// What makes a PGN 129808 worth an event, besides a known format or category.
const READABLE = ['mmsi', 'distressedMmsi', 'natureOfDistress', 'workingChannel', 'position', 'utcTime'];

// Each app's listeners, added once and never removed, hand the messages to
// the receiver started last, and drop them while none is.
const hubs = new WeakMap(); // app -> { receiver }

function hubFor(app) {
  let hub = hubs.get(app);
  if (!hub) {
    hub = { receiver: null };
    app.on('nmea0183', (line) => hub.receiver && hub.receiver._onSentence(line));
    app.on('N2KAnalyzerOut', (data) => hub.receiver && hub.receiver._onPgn(data));
    hubs.set(app, hub);
  }
  return hub;
}

// The fields of a parsed call that go as they are.
const FIELDS = [
  'mmsi', 'natureOfDistress', 'relay', 'distressedMmsi', 'deviceBeacon', 'workingChannel',
  'utcTime', 'positionResolution', 'positionRefined', 'expansion', 'acknowledgement',
];

/**
 * The event for one message received.
 *
 * @param {object} call  a call from parsers.js
 * @param {string} id    the event's own, never repeated
 * @param {number|null} t  when it was received, epoch ms, or null when unknown
 * @param {string} source  'nmea0183' or 'n2k'
 * @param {string|object} raw  the sentence, or the PGN's fields
 * @param {object|null} ownPosition  the boat's, { lat, lon }
 * @param {string|null} ownMmsi  the boat's, nine digits
 */
function dscEvent(call, { id, t, source, raw, ownPosition = null, ownMmsi = null }) {
  const event = { type: 'dsc', id };
  if (Number.isFinite(t)) event.t = t;
  event.source = source;
  event.format = call.format;
  event.category = call.category;
  for (const key of FIELDS) {
    if (call[key] !== undefined) event[key] = call[key];
  }
  if (call.position) {
    event.position = { lat: coordinate(call.position.latitude), lon: coordinate(call.position.longitude) };
  }
  if (ownPosition) event.ownPosition = { lat: coordinate(ownPosition.lat), lon: coordinate(ownPosition.lon) };
  if (event.mmsi && event.mmsi === ownMmsi) event.self = true;
  event.raw = raw;
  return event;
}

/** The boat's MMSI as a DSC address has it, nine digits, or null. */
function nineDigits(mmsi) {
  const digits = typeof mmsi === 'number' && Number.isInteger(mmsi) ? String(mmsi) : typeof mmsi === 'string' ? mmsi.trim() : '';
  return /^\d{1,9}$/.test(digits) && Number(digits) > 0 ? digits.padStart(9, '0') : null;
}

// The fields as they will be sent, apart from whatever the server's other
// listeners do with the same object later.
function copyFields(fields) {
  return JSON.parse(JSON.stringify(fields || {}, (key, value) => (typeof value === 'bigint' ? value.toString() : value)));
}

class DscReceiver {
  /**
   * @param {object} app       the Signal K server, for its 'nmea0183' and 'N2KAnalyzerOut' events
   * @param {function} position  the boat's position now, { lat, lon } or null
   * @param {function} ownMmsi   the boat's MMSI, or null
   * @param {function} onCall    (event, monotonic ms received) for every event
   */
  constructor({ app, clock, position = () => null, ownMmsi = () => null, onCall, log = () => {}, newId = () => crypto.randomUUID() }) {
    this.app = app;
    this.clock = clock;
    this.position = position;
    this.ownMmsi = ownMmsi;
    this.onCall = onCall;
    this.log = log;
    this.newId = newId;
    this._recent = new Map(); // MMSI -> { call, at }: each station's latest NMEA 0183 call
    this._listening = false;
    this.stats = { received: 0 };
    // A listener must not throw.
    this._onSentence = (line) => {
      try {
        this.sentence(line);
      } catch (err) {
        this.log(`DSC: ${err.message}`);
      }
    };
    this._onPgn = (data) => {
      try {
        this.pgn(data);
      } catch (err) {
        this.log(`DSC: ${err.message}`);
      }
    };
  }

  start() {
    if (this._listening || typeof this.app.on !== 'function') return;
    this._listening = true;
    hubFor(this.app).receiver = this;
  }

  stop() {
    if (!this._listening) return;
    this._listening = false;
    const hub = hubs.get(this.app);
    if (hub && hub.receiver === this) hub.receiver = null;
    this._recent.clear();
  }

  /** An NMEA 0183 sentence: the event it makes, or null. */
  sentence(line) {
    const s = dscSentence(line);
    if (!s) return null;
    const now = this.clock.monoNow();
    if (s.id === 'DSE') return this._refinement(s, now);
    const call = parseDsc(s.parts);
    if (!call) return null;
    if (call.position) call.positionResolution = 'minute';
    if (call.mmsi) this._remember(call, now);
    return this._event(call, 'nmea0183', s.sentence, now);
  }

  /** A PGN as canboatjs parses it: the event it makes, or null. */
  pgn(data) {
    if (!data || data.pgn !== PGN) return null;
    const call = normalizePgn129808(data);
    if (call.format === 'unknown' && call.category === 'unknown' && !READABLE.some((key) => call[key])) {
      this.log(`DSC: a PGN ${PGN} with nothing readable (${Object.keys(data.fields || {}).join(', ')})`);
      return null;
    }
    return this._event(call, 'n2k', copyFields(data.fields), this.clock.monoNow());
  }

  /** The call a $--DSE refines, with the position it gives. */
  _refinement(s, now) {
    const ext = parseDse(s.parts);
    if (!ext) return null;
    const paired = this._recent.get(ext.mmsi);
    if (!paired || now - paired.at > DSE_PAIRING_MS || !paired.call.position) {
      this.log(`DSC: a $--DSE from ${ext.mmsi} with no call to refine`);
      return null;
    }
    const call = {
      ...paired.call,
      position: refinePosition(paired.call.position, ext),
      positionResolution: 'enhanced',
      positionRefined: true,
    };
    return this._event(call, 'nmea0183', s.sentence, now);
  }

  _remember(call, now) {
    this._recent.delete(call.mmsi);
    this._recent.set(call.mmsi, { call, at: now });
    for (const [mmsi, entry] of this._recent) {
      if (now - entry.at <= DSE_PAIRING_MS) break;
      this._recent.delete(mmsi);
    }
  }

  _event(call, source, raw, receivedAt) {
    const event = dscEvent(call, {
      id: this.newId(),
      t: this.clock.wallNow(),
      source,
      raw,
      ownPosition: this.position(),
      ownMmsi: nineDigits(this.ownMmsi()),
    });
    this.stats.received += 1;
    this.log(`DSC: ${event.category} call from ${event.mmsi || 'an unknown station'} (${source}${event.positionRefined ? ', refined position' : ''})`);
    this.onCall(event, receivedAt);
    return event;
  }
}

module.exports = { DscReceiver, dscEvent, nineDigits, DSE_PAIRING_MS };
