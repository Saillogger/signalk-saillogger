/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * When the uplink sends what, and what it does with each answer.
 *
 * Every retry, of whatever request, waits for its deadline: nothing sends a
 * request sooner, but a change of the anchor watch after a 403, which refuses
 * the boat's samples and not her watch. While a watch is on, telemetry goes at
 * least once a minute, after a 403 too, and at once as the watch changes; while
 * one of its alarms sounds, a telemetry retry's deadline is at most 30 s away.
 *
 * Pure logic: time (monotonic ms) and randomness ([0, 1)) are passed in.
 */

'use strict';

const MINUTE = 60 * 1000;
const BACKOFF_FIRST_MS = 30 * 1000;
const BACKOFF_MAX_MS = 5 * MINUTE;
const PROBE_MS = 5 * MINUTE; // after a 403: she logs again this soon once she is active again

const LinkState = Object.freeze({
  UNKNOWN: 'unknown', // nothing heard from Saillogger yet
  OK: 'ok', // the last request was answered
  RETRYING: 'retrying', // server or network trouble: backing off
  INACTIVE: 'inactive', // 403
  UNKNOWN_COLLECTOR: 'unknown_collector', // 404
  UNAUTHORIZED: 'unauthorized', // 401
});

function answered(status) {
  return status >= 200 && status < 500;
}

/**
 * The wait after `failures` in a row: `firstMs`, doubling up to `maxMs`,
 * +-20 % jitter.
 */
function backoffMs(failures, random, firstMs = BACKOFF_FIRST_MS, maxMs = BACKOFF_MAX_MS) {
  const shift = Math.min(failures > 0 ? failures - 1 : 0, 10);
  const base = Math.min(firstMs * 2 ** shift, maxMs);
  const spread = base / 5;
  const r = Number.isFinite(random) ? Math.min(Math.max(random, 0), 1) : 0.5;
  return Math.round(base - spread + r * 2 * spread);
}

class Policy {
  static MAX_BATCH = 60;
  static DRAIN_GAP_MS = 30 * 1000;
  static HALT_RETRY_MS = 60 * MINUTE;
  static KEYS_SETTLE_MS = 5 * MINUTE; // new keys: metadata at most this often
  // ...except the first time after start.
  static FIRST_KEYS_SETTLE_MS = MINUTE;
  static CONFIG_RECHECK_MS = 5 * MINUTE; // a configuration older than one seen
  static CONFIG_REFRESH_MS = 60 * MINUTE; // a configuration held this long is fetched again
  static CONFIG_WANTED_MS = MINUTE; // one asked for at once comes at most this often
  static POISON_ATTEMPTS = 3;
  static WATCH_MS = MINUTE; // while an anchor watch is on, telemetry at least this often
  static SOUNDING_RETRY_MS = 30 * 1000; // while its alarm sounds, a telemetry retry waits at most this long

  constructor(nowMs) {
    this._telemetryMs = MINUTE;
    this._metadataMs = 60 * MINUTE;
    this._watch = null; // the anchor watch as last seen (watchSeen): null while none is on
    this.restart(nowMs);
  }

  /** From the configuration: how often to sample and to send metadata. */
  setIntervals(telemetrySeconds, metadataSeconds) {
    // The server's numbers, within reason.
    const t = Number.isFinite(telemetrySeconds) && telemetrySeconds > 0 ? telemetrySeconds : 60;
    const m = Number.isFinite(metadataSeconds) && metadataSeconds > 0 ? metadataSeconds : 3600;
    this._telemetryMs = Math.max(30, Math.min(t, 3600)) * 1000;
    this._metadataMs = Math.max(300, Math.min(m, 86400)) * 1000;
  }

  get telemetryIntervalMs() {
    return this._telemetryMs;
  }

  /** A new Collector ID, or the uplink switched on: start over. */
  restart(nowMs) {
    this._link = LinkState.UNKNOWN;
    this._lastStatus = 0;
    this._failures = 0; // in a row, for the backoff
    this._poison = 0; // refusals in a row of the sample at the head
    this._batchLimit = Policy.MAX_BATCH;

    this._nextTelemetry = nowMs;
    this._telemetryHold = nowMs; // a retry's deadline: a new sample cannot bring it forward
    this._lastRows = nowMs - Policy.DRAIN_GAP_MS; // when a batch last went
    this._haltUntil = 0; // 401/404: the next check

    this._nextMetadata = nowMs;
    this._metadataHold = nowMs; // after a failure or a refusal, nothing before this
    this._metadataOk = nowMs - Policy.KEYS_SETTLE_MS;
    this._metadataKeys = 0;
    this._metadataSent = false;
    this._metadataSends = 0; // accepted since start
    this._metadataWanted = false;

    this._haveConfig = false; // fetched since start
    this._nextConfig = nowMs;
    this._configAt = -Infinity; // the last configuration fetched
    this._configFailures = 0; // configuration requests unanswered in a row, for their own backoff
    this._configAsked = -Infinity; // the last configuration request
    this._configWanted = false; // asked for at once (configWanted)
    this._configVersion = this._configVersion === undefined ? -1 : this._configVersion;
    this._configSeen = -1;
  }

  get link() {
    return this._link;
  }

  get lastStatus() {
    return this._lastStatus;
  }

  get batchLimit() {
    return this._batchLimit;
  }

  get configVersion() {
    return this._configVersion;
  }

  // ---- Telemetry ----

  telemetryDue(nowMs) {
    if (this._halted()) return false; // the hourly check is the configuration request
    return nowMs >= this._nextTelemetry;
  }

  rowsAllowed() {
    return this._link !== LinkState.INACTIVE;
  }

  /** A sample was stored: send it promptly, unless holding off. */
  sampleQueued(nowMs) {
    if (this._link === LinkState.OK || this._link === LinkState.UNKNOWN) {
      // Sooner, but never within the drain gap of the last batch, nor before
      // a retry's deadline (a 429 leaves the link OK).
      this._nextTelemetry = Math.max(
        this._telemetryHold,
        Math.min(this._nextTelemetry, Math.max(nowMs, this._lastRows + Policy.DRAIN_GAP_MS)),
      );
    }
  }

  /**
   * The anchor watch, at start and at each of its ticks (Watch.summary()):
   * null while none is on, else { key, sounding }. As it changes, comes on
   * or goes off, telemetry goes at once, within the drain gap too, though
   * never before a retry's deadline (_watchHold), but after a 403. Returns
   * whether it changed.
   */
  watchSeen(nowMs, watch) {
    const before = this.watchKey;
    this._watch = watch || null;
    if (this.watchKey === before) return false;
    this.watchChanged(nowMs);
    return true;
  }

  /** The anchor watch's key as last seen, null while none is on: a telemetry request notes it as it goes. */
  get watchKey() {
    return this._watch ? this._watch.key : null;
  }

  /** The watch changed, or did while a telemetry request was out: telemetry at once, as watchSeen() says. */
  watchChanged(nowMs) {
    const refused = this._link === LinkState.INACTIVE && this._failures === 0; // the last answer was a 403
    this._telemetryHold = refused ? nowMs : this._watchHold(this._telemetryHold, nowMs);
    this._nextTelemetry = Math.max(this._telemetryHold, nowMs);
  }

  /** How long after an answer the next telemetry goes: the interval, at most WATCH_MS while a watch is on. */
  _intervalMs() {
    return this._watch ? Math.min(this._telemetryMs, Policy.WATCH_MS) : this._telemetryMs;
  }

  /**
   * A retry's `deadline`, sooner for the anchor watch: at most
   * SOUNDING_RETRY_MS away while its alarm sounds, and an inactive link's
   * probe at most WATCH_MS while a watch is on, as Saillogger still takes the
   * watch of a boat whose samples it refuses.
   */
  _watchHold(deadline, nowMs) {
    if (!this._watch || this._halted()) return deadline;
    if (this._watch.sounding === true) return Math.min(deadline, nowMs + Policy.SOUNDING_RETRY_MS);
    return this._link === LinkState.INACTIVE ? Math.min(deadline, nowMs + Policy.WATCH_MS) : deadline;
  }

  /**
   * The answer to a telemetry request that carried `rows` samples (0: the
   * keepalive); `backlog` says whether more were waiting behind them.
   * Returns true when the batch must be dropped from the journal.
   */
  telemetryResult(status, rows, backlog, nowMs, random) {
    if (rows > 0 && status !== 429 && answered(status)) {
      this._lastRows = nowMs;
    }
    const refused = this._link === LinkState.INACTIVE || this._halted();
    const drop = this._telemetryAnswer(status, rows, backlog, refused, nowMs, random);
    // Anything but a 200 or 204 is a retry, whose deadline holds.
    const retry = status !== 200 && status !== 204;
    if (retry) this._nextTelemetry = this._watchHold(this._nextTelemetry, nowMs);
    this._telemetryHold = retry ? this._nextTelemetry : nowMs;
    return drop;
  }

  _telemetryAnswer(status, rows, backlog, refused, nowMs, random) {
    if (!this._note(status, nowMs)) {
      this._nextTelemetry = nowMs + this._backoffMs(random);
      return false;
    }
    switch (status) {
      case 200:
        this._poison = 0;
        this._batchLimit = Policy.MAX_BATCH;
        this._nextTelemetry = nowMs + (backlog ? Policy.DRAIN_GAP_MS : this._intervalMs());
        return true;
      case 204:
        this._nextTelemetry = refused ? nowMs : nowMs + this._intervalMs();
        return false;
      case 400:
      case 413:
        if (rows === 0) {
          this._failures += 1;
          this._nextTelemetry = nowMs + this._backoffMs(random);
          return false;
        }
        return this._refusedBatch(rows, nowMs);
      case 403:
        this._nextTelemetry = nowMs + PROBE_MS; // sooner while a watch is on (_watchHold)
        return false;
      case 429:
        this._nextTelemetry = nowMs + Policy.DRAIN_GAP_MS;
        return false;
      default: // 401, 404 (halted), or another 4xx
        this._nextTelemetry = nowMs + this._intervalMs();
        return false;
    }
  }

  _refusedBatch(rows, nowMs) {
    this._nextTelemetry = nowMs + Policy.DRAIN_GAP_MS;
    if (rows > 1) {
      this._batchLimit = Math.max(1, Math.floor(Math.min(this._batchLimit, rows) / 2));
      this._poison = 0;
      return false;
    }
    this._poison += 1;
    if (this._poison >= Policy.POISON_ATTEMPTS) {
      this._poison = 0;
      return true;
    }
    this._nextTelemetry = nowMs + this._intervalMs();
    return false;
  }

  /** When the next telemetry request may go (for the status line). */
  nextTelemetryMs() {
    return this._halted() ? Math.max(this._haltUntil, this._nextConfig) : this._nextTelemetry;
  }

  // ---- Metadata ----

  metadataDue(nowMs, keysVersion) {
    if (this._halted() || this._link === LinkState.INACTIVE || !this._haveConfig) {
      return false; // the configuration goes first
    }
    if (nowMs < this._metadataHold) return false; // a retry waits for its deadline
    if (this._metadataWanted || nowMs >= this._nextMetadata) return true;
    // New readings to offer: tell the site, but not every time one appears.
    return this._metadataSent && keysVersion !== this._metadataKeys &&
      nowMs - this._metadataOk >= this._keysSettleMs();
  }

  _keysSettleMs() {
    return this._metadataSends < 2 ? Policy.FIRST_KEYS_SETTLE_MS : Policy.KEYS_SETTLE_MS;
  }

  /** The server asked for the metadata (refreshMetadata). */
  metadataWanted() {
    this._metadataWanted = true;
  }

  metadataResult(status, keysVersion, nowMs, random) {
    if (!this._note(status, nowMs)) {
      this._nextMetadata = this._metadataHold = nowMs + this._backoffMs(random);
      return;
    }
    this._metadataWanted = false;
    if (status === 200) {
      this._metadataOk = nowMs;
      this._metadataKeys = keysVersion;
      this._metadataSent = true;
      this._metadataSends += 1;
      this._nextMetadata = nowMs + this._metadataMs;
      this._metadataHold = nowMs;
    } else if (status === 429) {
      this._nextMetadata = this._metadataHold = nowMs + MINUTE;
    } else {
      // Refused with the boat (401, 403, 404), it goes again soon after she is
      // taken again, though not at once: were telemetry taken meanwhile, each
      // would set off the other without end.
      this._nextMetadata = this._metadataHold = nowMs + (this._link === LinkState.OK ? this._metadataMs : PROBE_MS);
    }
  }

  // ---- Configuration ----

  configDue(nowMs) {
    if (this._halted()) {
      // The hourly check, and its own backoff when it gets no answer.
      return nowMs >= this._haltUntil && nowMs >= this._nextConfig;
    }
    if (!this._haveConfig || this._configSeen > this._configVersion) {
      return nowMs >= this._nextConfig;
    }
    return nowMs >= this._configRefreshAt();
  }

  configResult(status, version, nowMs, random) {
    this._configAsked = nowMs;
    if (!this._note(status, nowMs, { configuration: true })) {
      this._configFailures += 1;
      this._nextConfig = nowMs + backoffMs(this._configFailures, random);
      return;
    }
    this._configFailures = 0;
    if (status === 200) {
      this._configWanted = false;
      this._haveConfig = true;
      this._configVersion = version;
      this._configAt = nowMs;
      if (this._configSeen > version) {
        // Still older than one a telemetry answer named: ask again in a
        // while, not at once.
        this._nextConfig = nowMs + Policy.CONFIG_RECHECK_MS;
      }
      return;
    }
    // A refusal is the link's to report; anything else, try again later and
    // use the cached configuration meanwhile.
    this._nextConfig = nowMs + (this._halted() ? Policy.HALT_RETRY_MS : 5 * MINUTE);
    this._haveConfig = this._haveConfig || this._configVersion >= 0;
  }

  /**
   * The configuration is wanted at once, as when a phone the plugin does not
   * know tries to open a session: it is fetched a minute after the last at
   * the soonest, and never before a retry's deadline, until one arrives.
   */
  configWanted() {
    this._configWanted = true;
  }

  /** A telemetry response echoed this configuration version. */
  configVersionSeen(version) {
    if (Number.isFinite(version)) this._configSeen = Math.max(this._configSeen, version);
  }

  /** The configuration in use, from the server or the cache. */
  configLoaded(version) {
    this._configVersion = Number.isFinite(version) ? version : -1;
  }

  /**
   * The earliest time anything this policy schedules could become due; the
   * uplink sleeps until then unless woken (a new sample, new readings).
   */
  nextWakeMs(nowMs, keysVersion) {
    const times = [];
    if (this._halted()) {
      times.push(Math.max(this._haltUntil, this._nextConfig));
      return Math.min(...times);
    }
    if (!this._haveConfig || this._configSeen > this._configVersion) times.push(this._nextConfig);
    else times.push(this._configRefreshAt());
    times.push(this._nextTelemetry);
    if (this._link !== LinkState.INACTIVE && this._haveConfig) {
      if (this._metadataWanted) times.push(this._metadataHold);
      times.push(Math.max(this._metadataHold, this._nextMetadata));
      if (this._metadataSent && keysVersion !== this._metadataKeys) {
        times.push(Math.max(this._metadataHold, this._metadataOk + this._keysSettleMs()));
      }
    }
    return Math.max(nowMs, Math.min(...times));
  }

  // ---- internals ----

  /** When a configuration in hand is fetched again: hourly, or sooner when wanted, after any retry's wait. */
  _configRefreshAt() {
    const hourly = this._configAt + Policy.CONFIG_REFRESH_MS;
    const wanted = this._configWanted ? this._configAsked + Policy.CONFIG_WANTED_MS : Infinity;
    return Math.max(this._nextConfig, Math.min(hourly, wanted));
  }

  _halted() {
    return this._link === LinkState.UNAUTHORIZED || this._link === LinkState.UNKNOWN_COLLECTOR;
  }

  _backoffMs(random) {
    return backoffMs(this._failures, random);
  }

  /** What every answer says about the link; false when it was no answer. */
  _note(status, nowMs, { configuration = false } = {}) {
    this._lastStatus = status;
    if (!answered(status)) {
      this._failures += 1;
      if (!this._halted() && this._link !== LinkState.INACTIVE) this._link = LinkState.RETRYING;
      return false;
    }
    // Only telemetry tells whether an inactive link is active again: a
    // configuration answer leaves it, its probes, their backoff and their
    // deadlines as they are.
    if (configuration && this._link === LinkState.INACTIVE && status !== 401 && status !== 404) return true;
    this._failures = 0;
    const before = this._link;
    if (status === 401 || status === 404) {
      this._link = status === 401 ? LinkState.UNAUTHORIZED : LinkState.UNKNOWN_COLLECTOR;
      this._haltUntil = nowMs + Policy.HALT_RETRY_MS;
    } else if (status === 403) {
      this._link = LinkState.INACTIVE;
    } else {
      this._link = LinkState.OK;
      if (before === LinkState.INACTIVE || before === LinkState.UNKNOWN_COLLECTOR ||
          before === LinkState.UNAUTHORIZED) {
        this._nextMetadata = nowMs;
        this._nextTelemetry = nowMs;
        this._telemetryHold = nowMs;
      }
    }
    return true;
  }
}

module.exports = { Policy, LinkState, answered, backoffMs };
