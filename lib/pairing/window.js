/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * Pairing with Saillogger, on the plugin's side.
 *
 *   - The first read of the pairing request opens a window of ten minutes,
 *     with a new 256-bit secret; reads during the window return the same
 *     request. At most three windows open in any hour.
 *   - While the window is open, the plugin asks Saillogger whether the
 *     request was claimed, presenting the secret: about every 3 s for the
 *     first two minutes, then about every 10 s. A 429 holds the polls for as
 *     long as its Retry-After asks, a later window's first poll included.
 *   - A claim ends the window, and goes to `onClaimed` with the secret. A
 *     window that ends without one forgets its secret.
 *   - The ack then tells Saillogger the claim arrived, and gives it the
 *     device key: retried for up to an hour after the claim. Its answer says
 *     whether Saillogger registered the key with it.
 *   - The device key is otherwise registered by Collector ID: retried with
 *     backoff until Saillogger registers it, or refuses it for good with a
 *     409.
 *
 * The request carries the secret's hash; the secret goes only to Saillogger.
 */

'use strict';

const crypto = require('crypto');
const { performance } = require('perf_hooks');
const {
  PAIRING_PATH, ACK_PATH, DEVICE_KEY_PATH, PENDING, isPairingAnswer, claimFrom, ackRegistered, isRegistered, isKeyRefused,
} = require('./contract');
const { backoffMs } = require('../uplink/policy');
const { retryAfterMs } = require('../http/client');
const { SECOND, MINUTE, HOUR } = require('../constants');

const TIMING = Object.freeze({
  windowMs: 10 * MINUTE,
  fastMs: 3 * SECOND, // between polls, for the first fastForMs of a window
  fastForMs: 2 * MINUTE,
  slowMs: 10 * SECOND, // between polls after that
  backoffMaxMs: MINUTE, // the longest wait after failures
  perHour: 3, // windows that may open in any hour
  ackFirstMs: 10 * SECOND, // the ack's first retry, doubling up to ackMaxMs
  ackMaxMs: 5 * MINUTE,
  ackForMs: HOUR, // how long after the claim the ack is retried
  registerFirstMs: 30 * SECOND, // the registration's first retry, doubling up to registerMaxMs
  registerMaxMs: HOUR,
});

/** 32 random bytes, as base64url text without padding. */
function newSecret(randomBytes = crypto.randomBytes) {
  return randomBytes(32).toString('base64url');
}

/** base64url(SHA-256(the secret's UTF-8 bytes)), without padding. */
function secretHash(secret) {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('base64url');
}

/** `ms`, +-20 %. */
function jitter(ms, random) {
  const r = Number.isFinite(random) ? Math.min(Math.max(random, 0), 1) : 0.5;
  return Math.round(ms * (0.8 + 0.4 * r));
}

function describe(answer) {
  return answer.status ? `HTTP ${answer.status}` : 'no answer';
}

class PairingWindow {
  /**
   * @param {object} request         the request's other fields: { instanceId, agentVersion, platform }
   * @param {function} createClient  (secret) => a client that presents it
   * @param {function} onClaimed     (claim, secret): { collectorId, anchorOnly, label }
   * @param {function} onChange      a window opened or ended
   * @param {function} now           monotonic ms
   */
  constructor({
    request, createClient, onClaimed, onChange = () => {}, log = () => {},
    now = () => performance.now(), random = Math.random, randomBytes = crypto.randomBytes, timing = {},
  }) {
    this.fields = request;
    this.createClient = createClient;
    this.onClaimed = onClaimed;
    this.onChange = onChange;
    this.log = log;
    this.now = now;
    this.random = random;
    this.randomBytes = randomBytes;
    this.timing = { ...TIMING, ...timing };
    this._window = null;
    this._opened = []; // when each window of the last hour opened
    this._notBefore = null; // no poll before this, as a 429's Retry-After asked
    this.stats = { windows: 0, polls: 0, lastStatus: null };
  }

  get isOpen() {
    return this._window !== null;
  }

  /** The time left in the open window, in ms, or null. */
  get expiresInMs() {
    return this._window ? Math.max(0, this._window.endsAt - this.now()) : null;
  }

  /**
   * The pairing request, { request, expiresInMs }, a window opening when none
   * is open; or { retryAfterMs } when no other window may open this hour.
   * `by` names the app that asked, for the log.
   */
  read({ by = null } = {}) {
    const now = this.now();
    if (this._window && now >= this._window.endsAt) this._end(this._window, 'ended without a claim');
    if (!this._window) {
      this._opened = this._opened.filter((at) => now - at < HOUR);
      if (this._opened.length >= this.timing.perHour) {
        return { retryAfterMs: Math.max(SECOND, this._opened[0] + HOUR - now) };
      }
      this._open(now, by);
    }
    return { request: this._window.request, expiresInMs: Math.max(0, this._window.endsAt - now) };
  }

  /** Ends any window: nothing more is sent, and its secret is forgotten. */
  stop() {
    if (this._window) this._end(this._window, null, { quiet: true });
  }

  _open(now, by) {
    const secret = newSecret(this.randomBytes);
    const { instanceId, agentVersion, platform } = this.fields;
    const w = {
      secret,
      request: { v: 1, instanceId, secretHash: secretHash(secret), agentVersion, platform },
      openedAt: now,
      endsAt: now + this.timing.windowMs,
      client: this.createClient(secret),
      timer: null, // the next poll
      endTimer: null,
      failures: 0,
    };
    this._window = w;
    this._opened.push(now);
    this.stats.windows += 1;
    this.log(by ? `pairing: window open (request read by ${by})` : 'pairing: window open');
    w.endTimer = setTimeout(() => this._end(w, 'ended without a claim'), this.timing.windowMs);
    const held = this._notBefore === null ? 0 : this._notBefore - now;
    this._schedule(w, Math.max(jitter(this.timing.fastMs, this.random()), held));
    this.onChange();
  }

  /** The next poll in `ms`, unless the window ends first. */
  _schedule(w, ms) {
    clearTimeout(w.timer);
    w.timer = null;
    if (this.now() + ms < w.endsAt) w.timer = setTimeout(() => this._poll(w), Math.max(0, ms));
  }

  async _poll(w) {
    w.timer = null;
    if (this._window !== w) return;
    this.stats.polls += 1;
    const answer = await w.client.post(PAIRING_PATH);
    if (this._window !== w) return; // ended meanwhile
    this.stats.lastStatus = answer.status;
    const claim = answer.status === 200 ? claimFrom(answer.body) : null;
    if (claim) {
      this._end(w, null, { quiet: true });
      this.log('pairing: claimed');
      this.onClaimed(claim, w.secret);
      this.onChange();
      return;
    }
    this._schedule(w, this._wait(w, answer));
  }

  /** The wait before the next poll, after `answer`. */
  _wait(w, answer) {
    const now = this.now();
    const period = now - w.openedAt < this.timing.fastForMs ? this.timing.fastMs : this.timing.slowMs;
    const served = answer.status === 200 && isPairingAnswer(answer.body);
    if (served && answer.body.state === PENDING) {
      w.failures = 0;
      return jitter(period, this.random());
    }
    w.failures += 1;
    if (served) this.log(`pairing: an answer the plugin cannot use (${answer.body.state}); asking again`);
    else if (answer.status === 200) this.log('pairing: HTTP 200 without the service\'s answer; asking again');
    else this.log(`pairing: ${describe(answer)}; asking again`);
    const asked = answer.status === 429 ? retryAfterMs(answer.headers) : null;
    if (asked !== null) {
      this._notBefore = now + asked;
      return Math.max(asked, period);
    }
    return backoffMs(w.failures, this.random(), period, this.timing.backoffMaxMs);
  }

  _end(w, reason, { quiet = false } = {}) {
    if (this._window !== w) return;
    this._window = null;
    clearTimeout(w.timer);
    clearTimeout(w.endTimer);
    w.timer = null;
    w.endTimer = null;
    w.client.close(); // ends a poll in flight
    if (reason) this.log(`pairing: window ${reason}`);
    if (!quiet) this.onChange();
  }
}

class PairingAck {
  /**
   * @param {object} client    a client presenting the pairing secret
   * @param {object} body      the ack's body
   * @param {number} until     when its tries end, in ms since 1970: by default an hour from start()
   * @param {function} onDone  (registered) answered, with whether Saillogger registered the device key; or given up (false)
   * @param {function} now     monotonic milliseconds
   */
  constructor({
    client, body, until = null, onDone = () => {}, log = () => {}, now = () => performance.now(), random = Math.random, timing = {},
  }) {
    this.client = client;
    this.body = body;
    this.until = until;
    this.onDone = onDone;
    this.log = log;
    this.now = now;
    this.random = random;
    this.timing = { ...TIMING, ...timing };
    this._timer = null;
    this._failures = 0;
    this._deadline = null;
    this._stopped = false;
    this.done = false;
    this.registered = false;
  }

  start() {
    // What is left of its time, counted from now on, so a change of the system clock does not move its end.
    this._deadline = this.now() + (this.until !== null ? this.until - Date.now() : this.timing.ackForMs);
    this._send();
  }

  stop() {
    this._stopped = true;
    clearTimeout(this._timer);
    this._timer = null;
    this.client.close();
  }

  get running() {
    return !this._stopped;
  }

  async _send() {
    this._timer = null;
    if (this._stopped) return;
    const answer = await this.client.post(ACK_PATH, this.body);
    if (this._stopped) return;
    if (answer.status === 200 && isPairingAnswer(answer.body)) {
      this.done = true;
      this.registered = ackRegistered(answer.body);
      this.log(`pairing: acknowledged${this.registered ? ', and the device key registered' : ''}`);
      this.stop();
      this.onDone(this.registered);
      return;
    }
    this._failures += 1;
    const asked = answer.status === 429 ? retryAfterMs(answer.headers) : null;
    const backoff = backoffMs(this._failures, this.random(), this.timing.ackFirstMs, this.timing.ackMaxMs);
    const wait = asked !== null ? Math.max(asked, backoff) : backoff;
    if (this.now() + wait > this._deadline) {
      this.log(`pairing: the acknowledgement got ${describe(answer)}; no more tries`);
      this.stop();
      this.onDone(false);
      return;
    }
    this.log(`pairing: the acknowledgement got ${describe(answer)}; trying again in ${Math.round(wait / 1000)} s`);
    this._timer = setTimeout(() => this._send(), wait);
  }
}

class KeyRegistration {
  /**
   * @param {object} client    a client presenting the Collector ID
   * @param {object} body      the device key's body (contract.js)
   * @param {function} onDone  ('registered' | 'refused'): Saillogger registered the key, or refused it for good
   */
  constructor({ client, body, onDone = () => {}, log = () => {}, random = Math.random, timing = {} }) {
    this.client = client;
    this.body = body;
    this.onDone = onDone;
    this.log = log;
    this.random = random;
    this.timing = { ...TIMING, ...timing };
    this._timer = null;
    this._failures = 0;
    this._stopped = false;
  }

  start() {
    this._send();
  }

  stop() {
    this._stopped = true;
    clearTimeout(this._timer);
    this._timer = null;
    this.client.close();
  }

  get running() {
    return !this._stopped;
  }

  async _send() {
    this._timer = null;
    if (this._stopped) return;
    const answer = await this.client.post(DEVICE_KEY_PATH, this.body);
    if (this._stopped) return;
    const outcome = isRegistered(answer.status, answer.body) ? 'registered' : isKeyRefused(answer.status, answer.body) ? 'refused' : null;
    if (outcome) {
      this.log(outcome === 'registered'
        ? 'device key: registered with Saillogger'
        : `device key: Saillogger refused it (${describe(answer)}), so it is not offered again; pair the plugin again from the Anchor Alarm App`);
      this.stop();
      this.onDone(outcome);
      return;
    }
    this._failures += 1;
    const asked = answer.status === 429 ? retryAfterMs(answer.headers) : null;
    const backoff = backoffMs(this._failures, this.random(), this.timing.registerFirstMs, this.timing.registerMaxMs);
    const wait = asked !== null ? Math.max(asked, backoff) : backoff;
    this.log(`device key: registering it got ${describe(answer)}; trying again in ${Math.round(wait / 1000)} s`);
    this._timer = setTimeout(() => this._send(), wait);
  }
}

module.exports = { PairingWindow, PairingAck, KeyRegistration, newSecret, secretHash, jitter, TIMING };
