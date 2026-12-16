/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The boat check, as Anchor Alarm by Saillogger asks for it: whether Signal
 * K gets NMEA 2000 data, whether it can send on NMEA 2000, whether a Fusion
 * stereo is on NMEA 2000, whether the plugin runs on a Victron GX, and
 * Signal K's version. true is yes, false no, null not known.
 *
 *   check  { nmea2000, canSend, fusion, gx, gxName, signalkVersion, signalkForStereo }
 *
 *   - A check listens to Signal K's NMEA 2000 data, and at once asks every
 *     device on the bus to announce itself: an ISO request for address
 *     claims, which each device answers with its own. It asks only when
 *     Signal K is 2.15 or later, whose output takes field ids, as the
 *     stereo alarm needs (signalkForStereo), or its version cannot be read.
 *   - Signal K's own NMEA 2000 device answers inside the server, bus or no
 *     bus: whatever comes from its addresses is left out. They are those
 *     of whatever is heard while the request is being sent, and the one
 *     canboatjs gives the request.
 *   - After 3 s it ends, unless data flows and nothing answered: then it
 *     asks once more, and ends 3 s later.
 *   - Signal K can send if a device answered, a claim another device asked
 *     for too, and cannot if data flowed and none did. A Fusion is there if
 *     one answered or sent its status, and is not if devices answered and
 *     none was a Fusion. A claim counts only from an address, 0 to 253.
 *   - A check starts at most once every 10 s: one asked for sooner gets
 *     the latest check's findings, once it ends.
 */

'use strict';

const { Clock } = require('../clock');
const { isFusionPlayer, parseStatus } = require('../fusion/stereo');
const { takesFieldIds } = require('../fusion/alarm');

const ADDRESS_CLAIM_PGN = 60928;

const TIMING = {
  listenMs: 3000, // after a request, for the devices to answer
  everyMs: 10000, // a check starts at most this often
};

/** A global ISO request for address claims. */
function claimRequest() {
  return { pgn: 59904, dst: 255, prio: 6, fields: { pgn: ADDRESS_CLAIM_PGN } };
}

/** An address a device sends from, 0 to 253, or null: 254 is a device that cannot claim one. */
function address(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return Number.isInteger(n) && n >= 0 && n <= 253 ? n : null;
}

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
      asked: false, // a request was sent: at once, or never
      retried: false,
      asking: false, // a request is being sent
      own: new Set(), // Signal K's own addresses
      data: false, // a message was heard
      answered: false, // a claim was heard
      fusion: false, // a Fusion's claim or status was heard
      timer: null,
      findings: null,
    };
    if (this._listens) hubFor(this.app).receiver = this._onMessage;
    if (takesFieldIds(this.app, null) !== false && typeof this.app.emit === 'function') this._ask();
    this._wait();
  }

  /** A message, as canboatjs parses it, unless it is not one, with its PGN, or is Signal K's own. */
  _heard(msg) {
    if (!msg || typeof msg !== 'object' || !Number.isInteger(Number(msg.pgn))) return;
    const run = this._run;
    const src = address(msg.src);
    if (run.asking) {
      // Only something inside the server can arrive now.
      if (src !== null) run.own.add(src);
      return;
    }
    if (run.own.has(src)) return;
    run.data = true;
    if (Number(msg.pgn) === ADDRESS_CLAIM_PGN) {
      if (src === null) return;
      run.answered = true;
      if (isFusionPlayer(msg.fields)) run.fusion = true;
    } else if (parseStatus(msg)) {
      run.fusion = true;
    }
  }

  /**
   * Sends the request: canboatjs gives it the address of Signal K's own
   * device, if any. A gateway with no device of Signal K's own gives it 0,
   * which is then some other device's.
   */
  _ask() {
    const run = this._run;
    const request = claimRequest();
    run.asking = true;
    try {
      this.app.emit('nmea2000JsonOut', request);
      run.asked = true;
    } catch (err) {
      this.log(`boat check: the request could not be sent (${err.message})`);
    } finally {
      run.asking = false;
    }
    const src = address(request.src);
    if (src) run.own.add(src);
  }

  _wait() {
    this._run.timer = this.timers.setTimeout(() => this._listened(), this.timing.listenMs);
  }

  /** listenMs after a request: asks once more while data flows and nothing answered, else ends. */
  _listened() {
    const run = this._run;
    if (run.asked && run.data && !run.answered && !run.retried) {
      run.retried = true;
      this._ask();
      this._wait();
      return;
    }
    const waiting = run.waiting;
    this._end();
    const f = this._findings(run);
    run.findings = f;
    this.log(`boat check: NMEA 2000 ${word(f.nmea2000)}, can send ${word(f.canSend)}, Fusion ${word(f.fusion)}`);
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
    let canSend = null;
    if (run.asked) canSend = run.answered ? true : run.data ? false : null;
    const version = this.app.config && this.app.config.version;
    return {
      nmea2000: this._listens ? run.data : null,
      canSend,
      // Every device answers a request: none was a Fusion.
      fusion: run.fusion ? true : canSend === true ? false : null,
      gx: this.gx.gx,
      gxName: this.gx.gxName,
      signalkVersion: version ? String(version) : null,
      signalkForStereo: takesFieldIds(this.app, null),
    };
  }
}

module.exports = { BoatCheck, TIMING };
