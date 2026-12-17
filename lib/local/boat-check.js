/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The boat check, as Anchor Alarm by Saillogger asks for it: whether Signal
 * K gets NMEA 2000 data, whether the plugin runs on a Victron GX, and
 * Signal K's version. true is yes, false no, null not known.
 *
 *   check  { nmea2000, gx, gxName, signalkVersion }
 *
 *   - A check listens to Signal K's NMEA 2000 data for 3 s, and sends
 *     nothing. Any message with a PGN is data.
 *   - A check starts at most once every 10 s: one asked for sooner gets
 *     the latest check's findings, once it ends.
 */

'use strict';

const { Clock } = require('../clock');

const TIMING = {
  listenMs: 3000, // how long a check listens
  everyMs: 10000, // a check starts at most this often
};

function word(value) {
  if (value === null) return 'unknown';
  return value ? 'yes' : 'no';
}

// Each app's listener, added once and never removed, hands the messages to
// the check running, and drops them while none is: Signal K keeps every
// listener a plugin adds until the plugin is unloaded.
const hubs = new WeakMap(); // app -> { receiver }

function hubFor(app) {
  let hub = hubs.get(app);
  if (!hub) {
    hub = { receiver: null };
    app.on('N2KAnalyzerOut', (msg) => hub.receiver && hub.receiver(msg));
    hubs.set(app, hub);
  }
  return hub;
}

class BoatCheck {
  /**
   * @param {object} app     the Signal K server
   * @param {object} gx      whether the plugin runs on a Victron GX, and its name: { gx, gxName } (vessel/identity.js)
   * @param {Clock} clock    for when a check starts
   * @param {object} timing  any of TIMING
   * @param {object} timers  { setTimeout, clearTimeout }
   */
  constructor({ app, gx = { gx: false, gxName: null }, clock = new Clock(), timing = {}, timers = null, log = () => {} }) {
    this.app = app;
    this.gx = gx;
    this.clock = clock;
    this.timing = { ...TIMING, ...timing };
    this.timers = timers || { setTimeout, clearTimeout };
    this.log = log;
    this._listens = typeof app.on === 'function';
    this._run = null; // the latest check
    this._stopped = false;
    // A listener must not throw.
    this._onMessage = (msg) => {
      try {
        this._heard(msg);
      } catch (err) {
        // not a message it can read
      }
    };
  }

  /**
   * Calls done(findings): when the check running ends; else at once, with
   * the latest check's, if it started less than everyMs ago; else when a
   * new check ends.
   */
  request(done) {
    if (this._stopped) return;
    const run = this._run;
    if (run && !run.findings) run.waiting.push(done);
    else if (run && this.clock.monoNow() - run.startedAt < this.timing.everyMs) this._answer(done, run.findings);
    else this._start(done);
  }

  /** Ends a check running, quietly: nothing is answered, and none starts after. */
  stop() {
    this._stopped = true;
    if (this._run && !this._run.findings) this._end();
  }

  _start(done) {
    this._run = {
      startedAt: this.clock.monoNow(),
      waiting: [done], // the requests waiting for its findings
      data: false, // a message was heard
      timer: null,
      findings: null,
    };
    if (this._listens) hubFor(this.app).receiver = this._onMessage;
    this._run.timer = this.timers.setTimeout(() => this._listened(), this.timing.listenMs);
  }

  /** A message, as canboatjs parses it, unless it is not one, with its PGN. */
  _heard(msg) {
    if (!msg || typeof msg !== 'object' || !Number.isInteger(msg.pgn) || msg.pgn <= 0) return;
    this._run.data = true;
  }

  /** listenMs after it started: the findings, to every request waiting. */
  _listened() {
    const run = this._run;
    const waiting = run.waiting;
    this._end();
    const f = this._findings(run);
    run.findings = f;
    this.log(`boat check: NMEA 2000 ${word(f.nmea2000)}`);
    for (const done of waiting) this._answer(done, f);
  }

  /** Answers a request: one that cannot be answered is logged. */
  _answer(done, findings) {
    try {
      done(findings);
    } catch (err) {
      this.log(`boat check: an answer could not be sent (${err.message})`);
    }
  }

  /** Stops listening and waiting; the requests waiting are dropped. */
  _end() {
    const run = this._run;
    this.timers.clearTimeout(run.timer);
    run.waiting = [];
    const hub = hubs.get(this.app);
    if (hub && hub.receiver === this._onMessage) hub.receiver = null;
  }

  _findings(run) {
    const version = this.app.config && this.app.config.version;
    return {
      nmea2000: this._listens ? run.data : null,
      gx: this.gx.gx,
      gxName: this.gx.gxName,
      signalkVersion: version ? String(version) : null,
    };
  }
}

module.exports = { BoatCheck, TIMING };
