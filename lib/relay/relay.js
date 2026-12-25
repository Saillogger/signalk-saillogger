/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The relay: one WebSocket (websocket.js) to Saillogger's relay, while the
 * session is paired and her configuration has one (uplink/config.js),
 * with a watch on or not, so that Anchor Alarm by Saillogger sees the boat
 * live from ashore, and sends its commands (commands.js).
 *
 *   - Its first frame is hello, with the boat's pass; a new pass, as a
 *     fetched configuration brings one, goes in a fresh hello on the open
 *     socket. The pass is never logged. Within 30 minutes of the end of
 *     the pass, her configuration is asked for at once; a pass cached from
 *     an earlier run has no end known, and is tried as it is.
 *   - It closes with 1000 only as the session stops, or as the relay
 *     leaves her configuration, and the pass goes with it. After any other
 *     close it opens again a random 0 to 60 s later; after 4401, the pass
 *     refused, only with a new one, her configuration asked for at once.
 *     With no frame from the relay for 75 s, it closes, and opens again
 *     so. A close for what the relay sent, such as too many frames
 *     (websocket.js), is logged with what it was, at most once a minute.
 *   - Once it takes a hello, the relay sends viewers first. A socket that
 *     closes after its hello but before them, whatever the code but this
 *     end's 1000, has her configuration asked for too, as a refused pass
 *     can end the socket before its 4401 is read; but the pass is not taken
 *     as refused, as a dropped link looks the same: it opens again a random
 *     0 to 60 s later, with the pass then current.
 *   - The relay names the phones looking (viewers), 32 at most taken.
 *     While one looks, the state goes every 5 s, as the watch port's app
 *     sessions get it, and at once after a command is applied, by any
 *     road. No state while the watch has not judged for 45 s. Each alarm
 *     goes to the phones looking as it happens, as the watch port's
 *     sessions get it.
 *   - A phone that starts looking gets what an app session gets after its
 *     welcome, addressed to it alone ("to"): the state, the boat's track,
 *     but a point a minute, to fit the relay's 256 KiB a frame, then the
 *     boats nearby. Those go again to the phones looking every 3 minutes,
 *     not every 30 s as aboard, to spare the boat's internet: a boat at
 *     anchor reports on AIS about that often.
 *   - A ping is answered with a pong; a command goes to commands.js, and
 *     its result comes back to the phone that sent it, with "to".
 *   - Nothing the relay sends, nor a state, a track or boats nearby that
 *     cannot be built, throws out of it: each failure is logged, at most
 *     once a minute.
 *
 * Its times follow the watch's ticks, every second.
 */

'use strict';

const { WebSocket } = require('./websocket');
const { WATCH_STUCK_MS } = require('../anchor/watch');
const { SECOND, MINUTE } = require('../constants');

const RETRY_MAX_MS = 60 * SECOND; // after a close, opened again a random time up to this later
const DEAD_MS = 75 * SECOND; // closed with no frame from the relay for this long
const STATE_EVERY_MS = 5 * SECOND; // the state, while a phone looks
const PASS_REFRESH_MS = 30 * MINUTE; // her configuration asked for this long before the pass ends
const NEARBY_EVERY_MS = 3 * MINUTE; // the boats nearby, while a phone looks
const TRACK_EVERY_S = 60; // the track sent ashore: a point in each minute
const LOG_EVERY_MS = MINUTE; // a failure of each kind is logged at most this often

// Close codes.
const DONE = 1000;
const PASS_REFUSED = 4401;
const NOTHING_HEARD = 4408;

const MAX_PHONE_ID = 128; // characters of a viewer's key id
const MAX_VIEWERS = 32; // the phones looking taken from the relay

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A track's points, [[age, lat, lon], ...] the oldest first, thinned to
 * one in each minute counted back from now: the latest of each.
 */
function thinTrack(points, everySeconds = TRACK_EVERY_S) {
  const thinned = [];
  let minute = null;
  for (const point of points) {
    const at = Math.floor(point[0] / everySeconds);
    if (at === minute) thinned[thinned.length - 1] = point;
    else thinned.push(point);
    minute = at;
  }
  return thinned;
}

class Relay {
  /**
   * @param {Watch} watch          the anchor watch (anchor/watch.js): its state, alarms, track, boats nearby and ticks
   * @param {function} phones      () => how many phones can sound, as the state tells it (local/messages.js)
   * @param {object} commands      the commands from ashore (commands.js)
   * @param {Clock} clock          the session's
   * @param {function} onConfigurationWanted  her configuration is wanted at once, for a new pass
   * @param {function} connect     (url, options) => a WebSocket (tests)
   * @param {function} random      [0, 1), for the wait before opening again
   */
  constructor({
    watch, phones, commands, clock, onConfigurationWanted = () => {}, userAgent = null,
    connect = (url, options) => new WebSocket(url, options), random = Math.random, log = () => {},
  }) {
    this.watch = watch;
    this.phones = phones;
    this.commands = commands;
    this.clock = clock;
    this.onConfigurationWanted = onConfigurationWanted;
    this.userAgent = userAgent;
    this.connect = connect;
    this.random = random;
    this.log = (message) => log(`relay: ${message}`);
    this._relay = null; // { url, pass, expiresIn } from her configuration, or null
    this._socket = null; // the WebSocket while it opens or is open
    this._open = false;
    this._helloPass = null; // the pass the last hello sent on the socket carried
    this._taken = false; // the relay's first viewers came on the socket: it took the hello
    this._refused = null; // the pass the relay refused: not tried again
    this._retryAt = -Infinity; // not opened again before this
    this._refreshAt = Infinity; // her configuration asked for then, before the pass ends
    this._heardAt = 0; // the last frame from the relay
    this._stateAt = -Infinity; // the last state to every phone looking
    this._nearbyAt = -Infinity; // the last boats nearby to every phone looking
    this._viewers = new Set();
    this._loggedAt = -Infinity; // the last failure to connect logged
    this._logged = new Map(); // what failed -> when it was last logged
    this._stopped = false;
    this.stats = { opened: 0, closed: 0 };
    watch.on('tick', () => this._tick());
    watch.on('alarm', (alarm) => this._alarm(alarm));
  }

  /** For the status route: nothing secret. */
  get status() {
    return { configured: this._relay !== null, open: this._open, viewers: this._viewers.size, ...this.stats };
  }

  /**
   * Her relay, { url, pass, expiresIn }, or null for none: from a
   * configuration just fetched (`fresh`), so the pass ends expiresIn from
   * now, or cached, its end unknown. Opens the socket, or sends a fresh
   * hello with a new pass, or closes it when she has none.
   */
  setRelay(relay, { fresh = true } = {}) {
    if (this._stopped) return;
    const before = this._relay;
    this._relay = relay || null;
    this._refreshAt = relay && fresh ? this.clock.monoNow() + Math.max(0, relay.expiresIn * SECOND - PASS_REFRESH_MS) : Infinity;
    if (!relay) {
      if (this._socket) this.log('none in the configuration: closed');
      this._close(DONE);
      return;
    }
    if (this._socket && before && before.url !== relay.url) this._close(DONE); // another relay: opened at once
    this._update();
  }

  /** The state to every phone looking, at once: as after a command applied, by any road. */
  sendState() {
    if (!this._open || this._viewers.size === 0) return;
    this._stateAt = this.clock.monoNow();
    const state = this._state();
    if (state) this._send(state);
  }

  /** The boats nearby to every phone looking, whole. */
  _sendNearby() {
    this._nearbyAt = this.clock.monoNow();
    const nearby = this._nearby();
    if (nearby) this._send(nearby);
  }

  /** `message` to the phone `phone` alone, while the socket is open: a command's result. */
  sendTo(phone, message) {
    this._send({ ...message, to: phone });
  }

  /** Closes the socket with 1000, for good, and lets go of the pass: resolves once it has closed. */
  stop() {
    if (this._stopped) return Promise.resolve();
    this._stopped = true;
    this._relay = null;
    const socket = this._socket;
    this._close(DONE);
    return socket && socket.state !== 'closed' ? new Promise((resolve) => socket.once('close', resolve)) : Promise.resolve();
  }

  // ---- the socket ----

  /** Opens the socket when it should be open and is not, unless it waits to open again. */
  _update() {
    if (this._stopped || !this._relay) return;
    if (this._socket) {
      if (this._open && this._helloPass !== this._relay.pass) this._hello();
      return;
    }
    if (this.clock.monoNow() < this._retryAt || this._relay.pass === this._refused) return;
    let socket;
    try {
      socket = this.connect(this._relay.url, { headers: this.userAgent ? { 'User-Agent': this.userAgent } : {} });
    } catch (err) {
      this._failed(`cannot connect (${err.message}): again in ${Math.round(this._retry() / SECOND)} s`);
      return;
    }
    this._socket = socket;
    socket.on('open', () => this._safely('opening', () => this._opened(socket)));
    socket.on('frame', () => {
      if (socket === this._socket) this._heardAt = this.clock.monoNow();
    });
    socket.on('message', (text) => this._safely('a message', () => this._message(socket, text)));
    socket.on('close', (code, why) => this._safely('the close', () => this._closed(socket, code, why)));
  }

  _opened(socket) {
    if (socket !== this._socket) return;
    this._open = true;
    this._heardAt = this.clock.monoNow();
    this.stats.opened += 1;
    this._hello();
    this.log('opened');
  }

  _hello() {
    const { pass } = this._relay;
    if (this._send({ type: 'hello', v: 1, pass })) this._helloPass = pass;
  }

  /**
   * The socket closed, not by this end letting go of it: opened again a
   * random 0 to 60 s later, after 4401 only with a new pass. Her
   * configuration is asked for after 4401, and after any close between the
   * hello and the relay's first viewers.
   */
  _closed(socket, code, why) {
    if (socket !== this._socket) return; // one this end let go of
    const opened = this._open;
    const heard = this._helloPass; // the pass the relay last had
    const untaken = heard !== null && !this._taken; // the hello maybe refused
    this._forget();
    if (this._stopped || !this._relay) return;
    const wait = this._retry();
    const refused = code === PASS_REFUSED;
    if (refused) this._refused = heard || this._relay.pass;
    if (refused || untaken) this.onConfigurationWanted();
    const seconds = Math.round(wait / SECOND);
    const again = refused ? 'her configuration asked for, for a new pass' : `${untaken ? 'her configuration asked for, ' : ''}again in ${seconds} s`;
    const when = untaken && !refused ? ' before the relay took the hello' : '';
    if (opened) {
      this.stats.closed += 1;
      // One this end found wrong, such as too many frames, logged at most once a minute, with what it was.
      if (why) this._logRarely(`closed ${code}`, `closed (${code}, ${why})${when}: ${again}`);
      else this.log(`closed (${code})${when}: ${again}`);
    } else {
      this._failed(`could not connect (${why || code}): ${again}`);
    }
  }

  /** Waits a random 0 to 60 s before opening again: the wait. */
  _retry() {
    const wait = Math.round(this.random() * RETRY_MAX_MS);
    this._retryAt = this.clock.monoNow() + wait;
    return wait;
  }

  /** A failure to connect, logged at most once a minute. */
  _failed(message) {
    const now = this.clock.monoNow();
    if (now - this._loggedAt < LOG_EVERY_MS) return;
    this._loggedAt = now;
    this.log(message);
  }

  /** Lets go of the socket, closed with `code`: what it does after is not heard. */
  _close(code) {
    const socket = this._socket;
    this._forget();
    if (socket) socket.close(code);
  }

  _forget() {
    this._socket = null;
    this._open = false;
    this._helloPass = null;
    this._taken = false;
    this._viewers.clear();
  }

  // ---- what comes and goes ----

  _message(socket, text) {
    if (socket !== this._socket) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch (err) {
      return;
    }
    if (!isObject(message)) return;
    if (message.type === 'ping') {
      this._send({ type: 'pong' });
    } else if (message.type === 'viewers') {
      this._taken = true;
      this._setViewers(message.phones);
    } else if (message.type === 'command') {
      this.commands.receive(message, 'over the relay');
    }
  }

  /**
   * The phones looking now, 32 at most: each that starts looking gets the
   * state, the track and the boats nearby at once, each built once; all of
   * them the state first, as it is small and what matters most.
   */
  _setViewers(phones) {
    if (!Array.isArray(phones)) return;
    const looking = new Set();
    for (const phone of phones) {
      if (looking.size >= MAX_VIEWERS) break;
      if (typeof phone === 'string' && phone.length > 0 && phone.length <= MAX_PHONE_ID) looking.add(phone);
    }
    const added = [...looking].filter((phone) => !this._viewers.has(phone));
    if (this._viewers.size === 0 && looking.size > 0) { // each has its own now
      this._stateAt = this.clock.monoNow();
      this._nearbyAt = this._stateAt;
    }
    this._viewers = looking;
    if (added.length === 0) return;
    const messages = [this._state(), this._track(), this._nearby()].filter((message) => message !== null);
    for (const message of messages) {
      for (const phone of added) this._send({ ...message, to: phone });
    }
  }

  /** The state now: null while the watch has not judged for 45 s, or when it cannot be built. */
  _state() {
    return this._built('state', () => {
      if (this.watch.checkedAgo() >= WATCH_STUCK_MS) return null;
      return this.watch.state({ phones: this.phones() });
    });
  }

  /** Her track now, a point a minute: null when it cannot be built. */
  _track() {
    return this._built('track', () => ({ type: 'track', points: thinTrack(this.watch.trackMessage().points) }));
  }

  /** The boats nearby now, as aboard: null when they cannot be built. */
  _nearby() {
    return this._built('boats nearby', () => this.watch.nearbyMessage());
  }

  /** What `build` gives; null when it throws, logged with `what`, at most once a minute. */
  _built(what, build) {
    try {
      return build();
    } catch (err) {
      this._logRarely(what, `the ${what} could not be built (${err.message})`);
      return null;
    }
  }

  /** Runs `fn`, for `what` from the socket: what it throws is logged, at most once a minute. */
  _safely(what, fn) {
    try {
      fn();
    } catch (err) {
      this._logRarely(what, `${what} could not be handled (${err.message})`);
    }
  }

  _logRarely(what, message) {
    const now = this.clock.monoNow();
    const last = this._logged.get(what);
    if (last !== undefined && now - last < LOG_EVERY_MS) return;
    this._logged.set(what, now);
    this.log(message);
  }

  _alarm(alarm) {
    if (this._viewers.size > 0) this._send(alarm);
  }

  _send(message) {
    if (!this._open) return false;
    const text = JSON.stringify(message);
    if (this._socket.send(text)) return true;
    this._logRarely(`send ${message.type}`, `a ${message.type} message of ${Buffer.byteLength(text)} bytes could not be sent`);
    return false;
  }

  /**
   * At each tick of the watch: the pass's refresh, the dead socket, the
   * state every 5 s, the boats nearby every 3 minutes, and opening again.
   */
  _tick() {
    if (this._stopped || !this._relay) return;
    const now = this.clock.monoNow();
    if (now >= this._refreshAt) {
      this._refreshAt = Infinity;
      this.log('the pass ends within 30 minutes: her configuration asked for');
      this.onConfigurationWanted();
    }
    if (this._open && now - this._heardAt >= DEAD_MS) {
      const untaken = this._helloPass !== null && !this._taken; // no viewers since the hello: maybe refused
      const wait = Math.round(this._retry() / SECOND);
      this.log(`nothing heard for ${DEAD_MS / SECOND} s${untaken ? ', and no viewers since the hello' : ''}: closed, ${untaken ? 'her configuration asked for, ' : ''}again in ${wait} s`);
      this._close(NOTHING_HEARD);
      if (untaken) this.onConfigurationWanted();
      return;
    }
    if (this._open && this._viewers.size > 0) {
      if (now - this._stateAt >= STATE_EVERY_MS) this.sendState();
      if (now - this._nearbyAt >= NEARBY_EVERY_MS) this._sendNearby();
    }
    this._update();
  }
}

module.exports = { Relay, thinTrack, RETRY_MAX_MS, DEAD_MS, STATE_EVERY_MS, PASS_REFRESH_MS, MAX_VIEWERS };
