/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * DSC calls to POST /events, from a queue and a loop of their own, next to
 * the telemetry's.
 */

'use strict';

const { Loop } = require('./loop');
const { backoffMs } = require('./policy');
const { describe } = require('./uplink');
const { SampleStore } = require('../store/sample-store');
const { Journal } = require('../store/journal');
const { MemoryJournal } = require('../store/memory-journal');
const { isValidTime } = require('../clock');
const { isBatchAnswer } = require('../http/client');
const constants = require('../constants');

const GAP_MS = 1000; // between two requests
const RETRY_FIRST_MS = 10 * 1000;
const RETRY_MAX_MS = 2 * 60 * 1000;
const HALT_MS = 60 * 60 * 1000; // after a 401 or 404
const REFUSALS = 3; // a call refused this many times in a row, sent alone, is dropped
const UNTIMED_MAX = 1000;

/**
 * The calls waiting: on disk in `dir`, in memory while the disk will not take
 * them. `claim(dir)` runs before the directory is opened, and may refuse it
 * by throwing.
 */
function eventQueue({ dir, now, log = () => {}, fsync = true, claim = () => {} }) {
  return new SampleStore({
    openDisk: () => {
      claim(dir);
      return new Journal(dir, {
        maxBytes: constants.EVENT_QUEUE_BYTES,
        segmentBytes: constants.EVENT_SEGMENT_BYTES,
        fsync,
        onError: (err) => log(`DSC queue: ${err.message}`),
      }).open();
    },
    memory: new MemoryJournal({ maxBytes: constants.EVENT_QUEUE_BYTES }),
    now,
    log,
    what: 'DSC calls',
  });
}

class EventUplink extends Loop {
  constructor({ client, queue, clock, random = Math.random, log = () => {} }) {
    super({ clock, log, name: 'DSC calls' });
    this.client = client;
    this.queue = queue;
    this.random = random;
    this._limit = constants.EVENTS_PER_REQUEST;
    this._failures = 0; // in a row, for the backoff
    this._refusals = 0; // in a row, of the call at the head sent alone
    this._holdUntil = -Infinity; // nothing is sent before this
    this._untimed = new Map(); // id -> monotonic ms received, for a call received with no time to stamp it with
    this.stats = { sent: 0, rejected: 0, dropped: 0, lastStatus: null, lastSent: null };
  }

  /** Stores a call received at `receivedAt` (monotonic ms) and sends it at once. */
  add(event, receivedAt) {
    if (event.t === undefined && Number.isFinite(receivedAt)) {
      this._untimed.set(event.id, receivedAt);
      if (this._untimed.size > UNTIMED_MAX) this._untimed.delete(this._untimed.keys().next().value);
    }
    this.queue.append(event);
    this.wake();
  }

  /** Sends the calls waiting, if it may; returns { idleUntil } when it may not. */
  async step() {
    const now = this.clock.monoNow();
    if (this.queue.count === 0) return { idleUntil: Infinity };
    if (now < this._holdUntil) return { idleUntil: this._holdUntil };
    const batch = this.queue.peek(this._limit);
    if (batch.samples.length === 0) {
      if (batch.lines === 0) return { idleUntil: now + GAP_MS };
      this.queue.ack(batch);
      this.log(`DSC calls: ${batch.lines} stored call(s) could not be read back; dropped`);
      return { idleUntil: null };
    }
    if (batch.skipped) this.log(`DSC calls: ${batch.skipped} stored call(s) could not be read back; dropped`);
    await this._send(batch);
    return { idleUntil: null };
  }

  async _send(batch) {
    const events = batch.samples.map((event) => this._timed(event));
    const answer = await this.client.post('/events', { events });
    if (this._stopped) return; // they stay queued, for the next run
    let status = answer.status;
    // Delivered only on a 200 with the service's answer in it: any other 2xx
    // is as good as no answer, and the calls stay queued for a retry.
    if (status >= 200 && status < 300 && !(status === 200 && isBatchAnswer(answer.body))) {
      this.log(`DSC calls: HTTP ${status} without the service's answer; kept for a retry`);
      status = 0;
    }
    const now = this.clock.monoNow();
    this.stats.lastStatus = status;
    if (status === 200) {
      this._delivered(batch, answer.body);
      this._failures = 0;
      this._refusals = 0;
      this._limit = constants.EVENTS_PER_REQUEST;
      this._holdUntil = now + GAP_MS;
    } else if ((status === 400 || status === 413) && events.length > 1) {
      this._limit = Math.max(1, Math.floor(events.length / 2));
      this._holdUntil = now + GAP_MS;
    } else if (status === 400 || status === 413) {
      this._refusals += 1;
      if (this._refusals < REFUSALS) {
        this._holdUntil = now + backoffMs(this._refusals, this.random(), RETRY_FIRST_MS, RETRY_MAX_MS);
        return;
      }
      this._refusals = 0;
      this.queue.ack(batch);
      this._forget(batch);
      this.stats.dropped += 1;
      this._holdUntil = now + GAP_MS;
      this.log(`DSC calls: a call refused ${REFUSALS} times on its own (HTTP ${status}); dropped`);
    } else if (status === 401 || status === 404) {
      this._holdUntil = now + HALT_MS;
      this.log(`DSC calls: ${describe(status)}; ${this.queue.count} waiting, trying again in an hour`);
    } else {
      this._failures += 1;
      const wait = backoffMs(this._failures, this.random(), RETRY_FIRST_MS, RETRY_MAX_MS);
      this._holdUntil = now + wait;
      this.log(`DSC calls: ${describe(status)}; ${this.queue.count} waiting, trying again in ${Math.round(wait / 1000)} s`);
    }
  }

  /** A call as sent: one received with no wall time gets its time once the clock has one. */
  _timed(event) {
    if (event.t !== undefined) return event;
    const receivedAt = this._untimed.get(event.id);
    const wall = this.clock.wallNow();
    if (receivedAt === undefined || wall === null) return event;
    const t = Math.round(wall - (this.clock.monoNow() - receivedAt));
    return isValidTime(t) ? { ...event, t } : event;
  }

  /** Answered: the batch leaves the queue; the calls listed as rejected are counted and logged. */
  _delivered(batch, body) {
    this.queue.ack(batch);
    this._forget(batch);
    const count = batch.samples.length;
    this.stats.sent += count;
    this.stats.lastSent = this.clock.wallNow();
    const rejected = body && Array.isArray(body.rejected) ? body.rejected : [];
    if (rejected.length > 0) {
      this.stats.rejected += rejected.length;
      const reasons = [...new Set(rejected.map((r) => r && r.reason).filter(Boolean))].join('; ');
      this.log(`DSC calls: ${count} sent, ${rejected.length} rejected (${reasons})`);
    } else {
      this.log(`DSC calls: ${count} sent`);
    }
  }

  _forget(batch) {
    for (const event of batch.samples) this._untimed.delete(event.id);
  }
}

module.exports = { EventUplink, eventQueue, GAP_MS, RETRY_FIRST_MS, RETRY_MAX_MS, HALT_MS, REFUSALS };
