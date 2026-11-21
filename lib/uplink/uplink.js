/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The uplink: one request at a time to Saillogger's device API, in order of
 * need, as the policy decides.
 *
 * step() does the one thing due, or says when something will be; the loop
 * sleeps until then or until woken (a new sample, new readings).
 */

'use strict';

const { parseConfiguration } = require('./config');
const { LinkState } = require('./policy');
const { AIS_CHUNK } = require('../constants');

const MAX_SLEEP_MS = 60 * 1000;
const AIS_WARMUP_MS = 60 * 1000;
const AIS_NO_CLOCK_RETRY_MS = 30 * 1000;
const ERROR_PAUSE_MS = 5 * 1000;

class Uplink {
  constructor({ client, policy, journal, settings, metadata, keysVersion, ais, clock, random = Math.random, log = () => {}, onChange = () => {} }) {
    this.client = client;
    this.policy = policy;
    this.journal = journal;
    this.settings = settings; // { current, apply(configuration) }
    this.metadata = metadata; // () => the metadata body
    this.keysVersion = keysVersion; // () => number
    this.ais = ais; // { pending(): entries, sent(entries) }
    this.clock = clock;
    this.random = random;
    this.log = log;
    this.onChange = onChange;
    this._running = false;
    this._stopped = false; // for good: nothing it does after an answer counts
    this._wake = null;
    this._woken = false;
    this._sleepTimer = null;
    this._nextAis = clock.monoNow() + AIS_WARMUP_MS;
    this._loopDone = null;
    this.stats = {
      lastContact: null, // wall ms of the last answer of any kind
      lastUpload: null, // wall ms of the last accepted batch
      lastUploadMono: null, // and by the monotonic clock, for ages
      samplesSent: 0,
      samplesRefused: 0,
      samplesRejected: 0,
      aisSent: 0,
      lastAisCount: 0,
    };
  }

  start() {
    if (this._running) return;
    this._running = true;
    this._loopDone = this._loop();
  }

  async stop() {
    this._running = false;
    this._stopped = true;
    this.wake();
    if (this._loopDone) await this._loopDone;
  }

  /** Something new to send: look again now (or as soon as the current request ends). */
  wake() {
    this._woken = true;
    if (this._wake) {
      const resolve = this._wake;
      this._wake = null;
      clearTimeout(this._sleepTimer);
      resolve();
    }
  }

  get running() {
    return this._running;
  }

  /** Does the one thing due; returns { idleUntil } when nothing is. */
  async step() {
    const now = this.clock.monoNow();
    if (this.policy.configDue(now)) {
      await this._fetchConfiguration();
    } else if (this.policy.metadataDue(now, this.keysVersion())) {
      await this._sendMetadata();
    } else if (this.policy.telemetryDue(now)) {
      await this._sendTelemetry();
    } else if (this._aisDue(now)) {
      await this._sendAis();
    } else {
      return { idleUntil: this._nextWake(now) };
    }
    this.onChange();
    return { idleUntil: null };
  }

  async _loop() {
    while (this._running) {
      let idleUntil = null;
      this._woken = false;
      try {
        ({ idleUntil } = await this.step());
      } catch (err) {
        this.log(`uplink: ${err.message}`);
        idleUntil = this.clock.monoNow() + ERROR_PAUSE_MS;
      }
      if (idleUntil !== null && this._running) {
        await this._sleep(Math.min(Math.max(0, idleUntil - this.clock.monoNow()), MAX_SLEEP_MS));
      } else {
        // Between two requests, the rest of the server always gets its turn.
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  }

  _sleep(ms) {
    if (this._woken) {
      // Woken while busy: something new is waiting, so look again at once.
      this._woken = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this._wake = resolve;
      this._sleepTimer = setTimeout(() => {
        this._wake = null;
        resolve();
      }, Math.max(ms, 10));
    });
  }

  _nextWake(now) {
    const times = [this.policy.nextWakeMs(now, this.keysVersion())];
    if (this._aisWanted()) times.push(this._nextAis);
    return Math.min(...times);
  }

  _note(status) {
    if (status >= 200 && status < 500) this.stats.lastContact = this.clock.wallNow();
  }

  async _fetchConfiguration() {
    const answer = await this.client.get('/configuration');
    if (this._stopped) return; // stopped meanwhile: a newer run owns the state now
    let status = answer.status;
    let version = -1;
    if (status === 200) {
      const configuration = parseConfiguration(answer.body);
      if (configuration) {
        version = configuration.configVersion;
        const changed = version !== this.settings.current.configVersion;
        try {
          this.settings.apply(configuration);
        } catch (err) {
          this.log(`configuration: ${err.message}`);
        }
        const { telemetrySeconds, metadataSeconds } = configuration.intervals;
        this.policy.setIntervals(telemetrySeconds, metadataSeconds);
        if (changed) this.log(`configuration ${version}: ${configuration.monitoring.additionalDataKeys.length} custom key(s), AIS ${configuration.sendAisTargets ? 'on' : 'off'}`);
      } else {
        this.log('configuration: unreadable answer');
        status = 0; // as good as no answer
      }
    } else {
      this.log(`configuration: ${describe(status)}`);
    }
    this._note(status);
    this.policy.configResult(status, version, this.clock.monoNow(), this.random());
  }

  async _sendMetadata() {
    const keysVersion = this.keysVersion();
    const body = this.metadata();
    const answer = await this.client.post('/metadata', body);
    if (this._stopped) return;
    this._note(answer.status);
    this.policy.metadataResult(answer.status, keysVersion, this.clock.monoNow(), this.random());
    if (answer.status === 200) {
      this.log(`metadata sent: ${(body.availableKeys || []).length} key(s)${body.name ? `, name ${body.name}` : ''}`);
    } else {
      this.log(`metadata: ${describe(answer.status)}`);
    }
  }

  async _sendTelemetry() {
    const waiting = this.journal.count;
    let batch = null;
    if (this.policy.rowsAllowed() && waiting > 0) {
      batch = this.journal.peek(this.policy.batchLimit);
      if (batch.samples.length === 0 && batch.lines > 0) {
        // Only lines that cannot be read back: they go, and nothing is sent.
        this.journal.ack(batch);
        this.log(`telemetry: ${batch.lines} stored sample(s) could not be read back; dropped`);
        return;
      }
      if (batch.samples.length === 0) batch = null; // none after all: the keepalive
      else if (batch.skipped) this.log(`telemetry: ${batch.skipped} stored sample(s) could not be read back; dropped`);
    }
    const rows = batch ? batch.samples.length : 0;
    const answer = await this.client.post('/telemetry', { samples: batch ? batch.samples : [] });
    // Stopped meanwhile: the batch stays where it is, for the next run to send.
    if (this._stopped) return;
    const status = answer.status;
    this._note(status);
    const drop = this.policy.telemetryResult(status, rows, waiting > rows, this.clock.monoNow(), this.random());
    if (drop && batch) {
      this.journal.ack(batch);
      if (status === 200) {
        this.stats.samplesSent += rows;
        this.stats.lastUpload = this.clock.wallNow();
        this.stats.lastUploadMono = this.clock.monoNow();
      } else {
        this.stats.samplesRefused += rows;
        this.log(`telemetry: a sample refused three times on its own (HTTP ${status}); dropped`);
      }
    }
    // A sample taken while this request was out goes as promptly as the
    // policy allows.
    if (this.journal.count > 0) this.policy.sampleQueued(this.clock.monoNow());
    if (status === 200 && answer.body && typeof answer.body === 'object') {
      const { configVersion, refreshMetadata, rejected } = answer.body;
      if (typeof configVersion === 'number') this.policy.configVersionSeen(configVersion);
      if (refreshMetadata === true) this.policy.metadataWanted();
      if (Array.isArray(rejected) && rejected.length > 0) {
        this.stats.samplesRejected += rejected.length;
        const reasons = [...new Set(rejected.map((r) => r && r.reason).filter(Boolean))].join('; ');
        this.log(`telemetry: ${rejected.length} sample(s) rejected (${reasons})`);
      }
    } else if (status !== 200 && status !== 204) {
      this.log(`telemetry: ${describe(status)}, ${this.policy.link}`);
    }
  }

  _aisWanted() {
    const link = this.policy.link;
    return this.settings.current.sendAisTargets === true &&
      link !== LinkState.UNAUTHORIZED && link !== LinkState.UNKNOWN_COLLECTOR;
  }

  _aisDue(now) {
    return this._aisWanted() && now >= this._nextAis;
  }

  async _sendAis() {
    const intervalMs = Math.max(60, this.settings.current.intervals.aisSeconds) * 1000;
    if (this.clock.wallNow() === null) {
      this._nextAis = this.clock.monoNow() + AIS_NO_CLOCK_RETRY_MS; // no clock to stamp them with yet
      return;
    }
    const entries = this.ais.pending();
    let sent = 0;
    for (let i = 0; i < entries.length; i += AIS_CHUNK) {
      const chunk = entries.slice(i, i + AIS_CHUNK);
      const answer = await this.client.post('/ais', { targets: chunk.map((e) => e.target) });
      if (this._stopped) return;
      this._note(answer.status);
      if (answer.status !== 200) {
        // Nothing is marked sent: the same targets go next time.
        this.log(`AIS: ${describe(answer.status)} for ${chunk.length} target(s)`);
        break;
      }
      this.ais.sent(chunk);
      sent += chunk.length;
    }
    this.stats.aisSent += sent;
    this.stats.lastAisCount = sent;
    this._nextAis = this.clock.monoNow() + intervalMs;
  }
}

function describe(status) {
  return status ? `HTTP ${status}` : 'no answer';
}

module.exports = { Uplink, describe, AIS_WARMUP_MS };
