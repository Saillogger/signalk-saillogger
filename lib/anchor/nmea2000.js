/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The anchor alarm on the boat's NMEA 2000 displays, such as a Victron GX
 * or a chart plotter. While an alarm sounds, or a test of the displays
 * runs, it goes out on the boat's NMEA 2000 network once a second, through
 * Signal K's connection to it: the standard alert, PGN 126983, then its
 * text, PGN 126985, in that order, as a display puts a text to an alert it
 * already has. A display that supports these alerts shows it, and most
 * beep; the others ignore it. Nothing tells the plugin which do.
 *
 *   - Each time an alarm sounds, it is a new alert, with the next id: a
 *     display does not beep again for one that was acknowledged on it. The
 *     first id is a random one, so that no alert is taken for one from before
 *     a restart, or for one of another Signal K on the network.
 *   - One that no longer sounds goes out OVER_TIMES more, acknowledged and
 *     back to normal, for the displays to drop it.
 *   - An alert acknowledged or silenced on a display, PGN 126984, is told to
 *     onAnswer while it sounds. An answer to one that is over is not taken:
 *     a display can send that by itself.
 */

'use strict';

const { EventEmitter } = require('events');

const ALERT = 126983;
const RESPONSE = 126984;
const TEXT = 126985;

const SYSTEM = 201; // and the sub-system: an alert that is not one of the standard's own has both above 200
const LAST_ID = 60000; // an alert's id is 1 to this, then 1 again
const OVER_TIMES = 5;
const SILENCING = new Set(['Acknowledge', 'Temporary Silence']); // a display's answers that silence an alert

// Each app's listeners, added once and never removed: Signal K keeps every
// listener a plugin adds until the plugin is unloaded. They note that it can
// send, and hand the messages to the alarm that last had an alert out, until
// that stops.
const hubs = new WeakMap(); // app -> { canSend, receiver }

/** Called as the plugin is loaded, too: a connection says that it can send only once, as it opens, which can be before the plugin starts. */
function listen(app) {
  let hub = hubs.get(app);
  if (!hub) {
    hub = { canSend: app.isNmea2000OutAvailable === true, receiver: null };
    app.on('nmea2000OutAvailable', () => {
      hub.canSend = true;
    });
    app.on('N2KAnalyzerOut', (msg) => hub.receiver && hub.receiver(msg));
    hubs.set(app, hub);
  }
  return hub;
}

/** A field of a message Signal K heard, under either of the names its versions give it. */
function field(fields, name, id) {
  return fields[name] === undefined ? fields[id] : fields[name];
}

class Nmea2000Alarm {
  /**
   * @param {object} app         the Signal K server; one without events sends nothing
   * @param {function} onAnswer  (key) an alert that sounds was acknowledged or silenced on a display
   */
  constructor({ app, onAnswer, log = () => {} }) {
    this.app = typeof app.on === 'function' ? app : new EventEmitter();
    this.hub = listen(this.app);
    this.onAnswer = onAnswer;
    this.log = log;
    this._ids = new Map(); // key -> its alert's id, for each that sounds
    this._over = []; // { id, left }: an alert that is over, and how often it still goes out
    this._lastId = Math.floor(Math.random() * LAST_ID);
    // A listener must not throw.
    this._onMessage = (msg) => {
      try {
        this._heard(msg);
      } catch (err) {
        this.log(`NMEA 2000 alarm: an answer could not be taken (${err.message})`);
      }
    };
  }

  /** Whether Signal K has an NMEA 2000 connection it can send on: one that opened since Signal K started. */
  get connected() {
    return this.hub.canSend;
  }

  /**
   * Called once a second with what sounds now, [{ key, text }], the gravest
   * first, each time it sounds with a key of its own: sends each, and then
   * as over, each that no longer does. Where not all gets out (_sendText()),
   * the gravest does.
   */
  send(sounding) {
    for (const [key, id] of this._ids) {
      if (sounding.some((alarm) => alarm.key === key)) continue;
      this._ids.delete(key);
      this._over.push({ id, left: OVER_TIMES });
    }
    if (sounding.length) this.hub.receiver = this._onMessage;
    for (const { key, text } of sounding) {
      if (!this._ids.has(key)) {
        this._lastId = (this._lastId % LAST_ID) + 1;
        this._ids.set(key, this._lastId);
        this.log(`NMEA 2000 alarm: "${text}", alert ${this._lastId}, ${this.connected ? 'goes out' : 'has no NMEA 2000 connection to go out on'}`);
      }
      this._sendAlert(this._ids.get(key), true);
      this._sendText(this._ids.get(key), text);
    }
    for (const alert of this._over) {
      this._sendAlert(alert.id, false);
      alert.left -= 1;
    }
    this._over = this._over.filter(({ left }) => left > 0);
  }

  /** The plugin stops: each alert that sounds goes out once more, as over. */
  stop() {
    if (this.hub.receiver === this._onMessage) this.hub.receiver = null;
    for (const id of this._ids.values()) this._sendAlert(id, false);
    this._ids.clear();
    this._over = [];
  }

  _sendAlert(id, sounds) {
    this._emit(ALERT, id, {
      'Temporary Silence Status': 0,
      'Acknowledge Status': sounds ? 0 : 1,
      'Escalation Status': 0,
      'Temporary Silence Support': 1,
      'Acknowledge Support': 1,
      'Escalation Support': 0,
      'Trigger Condition': 1, // Auto
      'Threshold Status': sounds ? 1 : 0, // Threshold Exceeded, or Normal
      'Alert Priority': 0,
      'Alert State': sounds ? 2 : 1, // Active, or Normal
    });
  }

  /**
   * An alert's text, short, with no location: an alert and its text then
   * take 11 CAN frames at most, as many as a CAN interface on Linux takes at
   * once with the queue it has unless set longer. It drops the rest.
   */
  _sendText(id, text) {
    this._emit(TEXT, id, { 'Language ID': 0, 'Alert Text Description': text, 'Alert Location Text Description': '' });
  }

  /**
   * One message about alert `id`, which Signal K sends to every device on
   * the network, from its own address. The fields have the names that every
   * version of Signal K takes, and numbers, as the names of what they hold
   * differ between versions. The devices' names (NAME, 64 bits) are left
   * out: not known.
   */
  _emit(pgn, id, fields) {
    const alert = {
      'Alert Type': 2, // Alarm
      'Alert Category': 1, // Technical
      'Alert System': SYSTEM,
      'Alert Sub-System': SYSTEM,
      'Alert ID': id,
      'Data Source Instance': 0,
      'Data Source Index-Source': 0,
      'Alert Occurrence Number': 1,
    };
    this.app.emit('nmea2000JsonOut', { pgn, prio: 2, dst: 255, fields: { ...alert, ...fields } });
  }

  /** A message on the network: an answer to one of these alerts, while that sounds, is told. */
  _heard(msg) {
    if (!msg || msg.pgn !== RESPONSE || !msg.fields) return;
    const f = msg.fields;
    if (field(f, 'Alert System', 'alertSystem') !== SYSTEM || field(f, 'Alert Sub-System', 'alertSubSystem') !== SYSTEM) return;
    const id = field(f, 'Alert ID', 'alertId');
    const alert = [...this._ids].find(([, own]) => own === id);
    if (!alert || !SILENCING.has(field(f, 'Response Command', 'responseCommand'))) return;
    this.log(`NMEA 2000 alarm: alert ${id} acknowledged on the display at address ${msg.src}`);
    this.onAnswer(alert[0]);
  }
}

module.exports = { Nmea2000Alarm, listen, OVER_TIMES };
