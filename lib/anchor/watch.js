/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The anchor watch kept aboard: fixes from the input handler, a judgement
 * every second, the crew's commands, the watch and settings on disk, the
 * log and track, and the stereo told when an alarm sounds.
 *
 * Events, for whoever listens:
 *   'state'    the state (state.js), at most once a tick and after each command
 *   'alarm'    an alarm event: raised, silenced, resounded, cleared, ended
 *   'event'    each new line of the log
 *   'track'    the samples of the last few seconds
 *   'status'   what the status line shows changed (statusSnapshot)
 *   'stopping' the watch is stopping
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const { EventEmitter } = require('events');
const { claimDir } = require('../store/owner');
const { Fixes, Readings, READING_PATHS } = require('./fixes');
const { Judge } = require('./judge');
const { Results, plan, actorOf, commandId, isExternal, externalLacks } = require('./executor');
const { StateStore, MemoryStateStore } = require('./store');
const { WatchLog, MemoryLog, POINT_MS } = require('./log');
const { defaults: defaultSettings } = require('./settings');
const { Peers } = require('./peers');
const geo = require('./geo');
const { buildState } = require('./state');

const ANCHOR_DIR = 'anchor-watch';
const TICK_MS = 1000;
const WATCHDOG_MS = 5000;
const LATE_TICK_MS = 3000;
const JUDGE_ERRORS = 5;
const LOG_EVERY_MS = 60 * 1000; // a recurring error is logged at most this often
const FAULT_SHOWN_MS = 10 * 60 * 1000;
const RECOVERY_CUTOFF_MS = 60 * 1000;
const FURTHEST_SAVE_M = 1;
const FURTHEST_SAVE_MS = 60 * 1000;
const FURTHEST_EVERY_MS = 10 * 1000; // the furthest is written at most this often
const RECENT_SAMPLES = 60;
const TRACK_EVERY_MS = 10 * 1000;
const SOURCE_EVERY_MS = 10 * 60 * 1000; // at most one `source` line this often

function round(value, digits) {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function pair(p) {
  return [round(p.lat, 7), round(p.lon, 7)];
}

function errorMessage(err) {
  return (err && (err.code || err.message)) || String(err);
}

class Watch extends EventEmitter {
  /**
   * @param {object} app       the Signal K app
   * @param {Clock} clock      the session's clock: the watch's own follows it, but takes its GNSS time from the receiver followed
   * @param {string} dir       where the watch keeps its files (anchor-watch/)
   * @param {string} owner     the tag the directory is claimed for
   * @param {function} log
   * @param {object} stereo    { setDemand({ audible, resound }), status(), attach(watch)?, detach(watch)? }, or null
   * @param {boolean} autoTick tick every second by itself
   * @param {object} store     a state store in place of state.json (tests)
   * @param {object} watchLog  a log in place of the files (tests)
   * @param {object} listeners { event: listener }, listening from the start
   */
  constructor({
    app, clock, dir, owner = null, log = () => {}, stereo = null, autoTick = true,
    newId = () => crypto.randomUUID(), runId = crypto.randomUUID(), store = null, watchLog = null, listeners = {},
  }) {
    super();
    for (const [event, listener] of Object.entries(listeners)) this.on(event, listener);
    this.app = app || {};
    this.clock = clock.withOwnGnss();
    this.dir = dir;
    this.owner = owner;
    this.debug = log;
    this.stereo = stereo;
    this.autoTick = autoTick;
    this.newId = newId;
    this.runId = runId;
    this._storeOption = store;
    this._logOption = watchLog;
    const now = () => clock.monoNow();
    this.readings = new Readings({ now });
    this.peers = new Peers({ app: this.app, now, log });
    this.fixes = new Fixes({
      now,
      app: this.app,
      readings: this.readings,
      onSwitch: (from, to) => this._switched(from, to),
      onPeerValue: (source, p, value) => this.peers.onValue(source, p, value),
      onDatetime: (value) => this.clock.noteGnss(value),
    });
    this.judge = new Judge({ newId });
    this.results = new Results({ now });
    this.store = null;
    this.log = null;
    this.record = null; // the watch on disk, or null
    this.settings = defaultSettings();
    this.lastWatchId = null;
    this.recovery = null; // { since, notice, cutoff }
    this.checkedMono = null;
    this.stateSince = null;
    this._state = null;
    this._lines = null; // the latest change's log lines: { watchId, entries }
    this._timers = [];
    this._unsubscribes = [];
    this._started = false;
    this._stopping = false;
    this._stopped = false;
    this._runStart = null;
    this._lastTick = null;
    this._tickErrors = 0;
    this._unsaved = false;
    this._volatile = false; // kept in memory only, in place of files that cannot be used
    this._newer = false;
    this._storageUnavailable = false;
    this._stalledAt = null;
    this._handlerErrorAt = null;
    this._handlerErrors = 0;
    this._logged = new Map(); // what -> when it was last logged
    this._savedFurthest = null; // the furthest last written: { distance, at (mono) }
    this._furthestTriedAt = null; // when the furthest was last written, or tried (mono)
    this._minute = null;
    this._minuteGrid = null; // where the next minute's boundaries are counted from (mono), or null
    this._recent = []; // the latest samples: { position, at }
    this._trackSentAt = null;
    this._audible = false;
    this._pendingSwitch = null; // the switches not logged yet: { from, to, switches }
    this._sourceAt = null; // when the last `source` line was logged (mono)
    this._statusKey = null;
  }

  get armed() {
    return this.record !== null;
  }

  /** Whether another anchor plugin keeps a watch while this one is armed. */
  get conflict() {
    return this.armed && this.peers.armed;
  }

  /** A monotonic time as the time to report, or null. */
  toWall(mono) {
    if (mono === null || mono === undefined) return null;
    const wall = this.clock.wallNow();
    return wall === null ? null : Math.round(wall - (this.clock.monoNow() - mono));
  }

  _wall() {
    return this.clock.wallNow();
  }

  /** Loads what is on disk and starts judging. */
  start() {
    const now = this.clock.monoNow();
    this._runStart = now;
    this._openStorage();
    const data = this._load(now);
    this.record = data.watch;
    this.settings = data.settings;
    this.lastWatchId = data.lastWatchId || (data.watch ? data.watch.watchId : null);
    this.recovery = data.recovery;
    this._lines = data.lines;
    this.results.load(data.results);
    if (this.record) this._resume(now, data);
    else if (this.lastWatchId) this._openLog(this.lastWatchId, data.lines);
    this.stateSince = now;
    this._state = this.judge.state();
    this._subscribe();
    this.peers.start();
    this._started = true;
    if (this.stereo && typeof this.stereo.attach === 'function') this.stereo.attach(this);
    if (this.autoTick) this._startTimers();
    this.debug(`anchor watch: ${this.record ? `armed, watch ${this.record.watchId.slice(0, 8)} resumed` : 'not armed'}`);
  }

  _openStorage() {
    if (this._storeOption || this._logOption) {
      this.store = this._storeOption || new MemoryStateStore();
      this.log = this._logOption || new MemoryLog({ wall: () => this._wall() });
      return;
    }
    try {
      if (this.owner) claimDir(this.dir, this.owner);
      else fs.mkdirSync(this.dir, { recursive: true });
      this.store = new StateStore(this.dir);
      this.log = new WatchLog({ dir: this.dir, now: () => this.clock.monoNow(), wall: () => this._wall(), onError: (code) => this._logError(code) });
    } catch (err) {
      this._inMemory(`the anchor watch's files cannot be used (${errorMessage(err)}): kept in memory only`);
      this._storageUnavailable = true;
    }
  }

  _inMemory(message) {
    this.debug(message);
    this.store = new MemoryStateStore();
    this.log = new MemoryLog({ wall: () => this._wall() });
    this._volatile = true;
  }

  _empty() {
    return { watch: null, lastWatchId: null, settings: defaultSettings(), results: [], lines: null, recovery: null };
  }

  _load() {
    let loaded;
    try {
      loaded = this.store.load();
    } catch (err) {
      this._inMemory(`the anchor watch cannot be read (${errorMessage(err)}): kept in memory only`);
      this._storageUnavailable = true;
      return this._empty();
    }
    if (loaded.status === 'ok') return loaded.data;
    if (loaded.status === 'missing') {
      if (!this._setAsideKept()) return this._empty();
      this.debug('the anchor watch is in state.json.corrupt only: not armed');
      return this._recover();
    }
    if (loaded.status === 'newer') {
      this._newer = true;
      this._inMemory(`the anchor watch was saved by a newer version (v${loaded.v}): left as it is, the watch kept in memory`);
      return this._empty();
    }
    this.debug('the anchor watch could not be read back: kept as state.json.corrupt, not armed');
    try {
      this.store.setAside();
    } catch (err) {
      this.debug(`state.json.corrupt: ${errorMessage(err)}`);
    }
    return this._recover();
  }

  _setAsideKept() {
    try {
      return typeof this.store.setAsideKept === 'function' && this.store.setAsideKept();
    } catch (err) {
      return false;
    }
  }

  /** A start with no watch, the recovery shown and drops tapped before this run refused. */
  _recover() {
    const data = this._empty();
    data.recovery = { since: this._wall(), notice: true, cutoff: true };
    this.recovery = data.recovery;
    this.settings = data.settings;
    this._save();
    return data;
  }

  /**
   * The watch on disk, again: the circle kept, and the furthest, the larger
   * of the one saved and the track's since the watch last changed.
   */
  _resume(now, data) {
    const r = this.record;
    const found = this._openLog(r.watchId, data.lines);
    let furthest = r.furthest ? { distance: r.furthest.distance, t: null, position: r.furthest.position, at: r.furthest.at } : null;
    this._savedFurthest = furthest ? { distance: furthest.distance, at: now } : null;
    const tracked = this._trackFurthest(r.revision);
    if (tracked && (!furthest || tracked.distance > furthest.distance)) furthest = tracked;
    this.judge.resume(now, { anchor: r.anchor, radius: r.radius, furthest });
    const lines = [];
    for (const open of found.open) {
      lines.push(this.log.stage({
        k: 'alarm', id: `${open.incident}.${open.events + 1}`, event: 'ended', incident: open.incident,
        kind: open.kind, sounding: open.sounding, radius: r.radius, reason: 'restart',
      }));
    }
    lines.push(this.log.stage({ k: 'start', ...(found.lastT !== null ? { gapFrom: found.lastT } : {}) }));
    this.log.flush();
    for (const line of lines.filter(Boolean)) {
      this._emit('event', line);
      if (line.k === 'alarm') this._emit('alarm', this._message(line));
    }
  }

  /** The furthest in the track's points at `revision`, or null. */
  _trackFurthest(revision) {
    let best = null;
    for (const point of this.log.readTrack()) {
      const f = point.f;
      if (point.r !== revision || !f || typeof f !== 'object' || !Number.isFinite(f.d) || f.d < 0) continue;
      if (best && f.d <= best.distance) continue;
      const position = Array.isArray(f.p) ? geo.position(f.p[0], f.p[1]) : null;
      best = { distance: f.d, t: null, position, at: Number.isFinite(f.t) ? f.t : null };
    }
    return best;
  }

  /** Opens a watch's log, with the latest change's lines put back if they were lost: what it holds. */
  _openLog(watchId, lines) {
    const found = this.log.open(watchId);
    if (!lines || lines.watchId !== watchId) return found;
    const missing = lines.entries.filter((e) => e.seq > found.lastSeq);
    this.log.restore(lines.entries);
    const open = new Map(found.open.map((o) => [o.incident, o]));
    for (const e of missing) {
      if (e.k !== 'alarm' || typeof e.incident !== 'string') continue;
      if (e.event === 'ended') open.delete(e.incident);
      else open.set(e.incident, { incident: e.incident, kind: e.kind, sounding: e.sounding, events: Number(String(e.id).split('.').pop()) || 0 });
    }
    return { ...found, open: [...open.values()] };
  }

  _subscribe() {
    const manager = this.app.subscriptionmanager;
    if (!manager || typeof manager.subscribe !== 'function') return;
    const command = { context: 'vessels.self', subscribe: READING_PATHS.map((p) => ({ path: p, policy: 'instant' })) };
    let replaying = true;
    try {
      manager.subscribe(
        command,
        this._unsubscribes,
        (err) => this.debug(`anchor watch subscription: ${errorMessage(err)}`),
        (delta) => this.readings.handleDelta(delta, { replay: replaying }),
      );
    } catch (err) {
      this.debug(`anchor watch subscription: ${errorMessage(err)}`);
    }
    replaying = false;
  }

  _startTimers() {
    this._interval = setInterval(() => this.tick(), TICK_MS);
    this._watchdog = setInterval(() => this._checkTicks(), WATCHDOG_MS);
  }

  /** Starts the tick again when it has stopped coming. */
  _checkTicks() {
    const now = this.clock.monoNow();
    const last = this._lastTick !== null ? this._lastTick : this._runStart;
    if (this._stopped || now - last <= LATE_TICK_MS) return;
    clearInterval(this._interval);
    this._interval = setInterval(() => this.tick(), TICK_MS);
    this._stalledAt = now;
    this.debug(`anchor watch: stalled for ${Math.round((now - last) / 1000)} s, started again`);
  }

  /** A delta from the input handler. */
  onDelta(delta) {
    if (this._stopped) return;
    try {
      this.fixes.onDelta(delta);
    } catch (err) {
      this._handlerError(err);
    }
  }

  _handlerError(err) {
    this._handlerErrors += 1;
    this._handlerErrorAt = this.clock.monoNow();
    this._logRarely('handler', `anchor watch: a delta could not be read (${errorMessage(err)}), ${this._handlerErrors} so far`);
  }

  _logRarely(what, message) {
    const now = this.clock.monoNow();
    const last = this._logged.get(what);
    if (last !== undefined && now - last < LOG_EVERY_MS) return;
    this._logged.set(what, now);
    this.debug(message);
  }

  _logError(code) {
    this._logRarely('log', `anchor watch log: ${code}`);
  }

  _switched(from, to) {
    this.judge.switched();
    const held = this._pendingSwitch;
    this._pendingSwitch = { from: held ? held.from : from, to, switches: (held ? held.switches : 0) + 1 };
  }

  /**
   * The `source` line for the switches not logged yet, or null: at most one
   * every SOURCE_EVERY_MS unless `force`. Switches with no watch are dropped.
   */
  _switchLine(now, { force = false } = {}) {
    const held = this._pendingSwitch;
    if (!held) return null;
    if (!this.record) {
      this._pendingSwitch = null;
      return null;
    }
    if (!force && this._sourceAt !== null && now - this._sourceAt < SOURCE_EVERY_MS) return null;
    this._pendingSwitch = null;
    this._sourceAt = now;
    const entry = { k: 'source', from: held.from, to: held.to };
    if (held.switches > 1) entry.switches = held.switches;
    return entry;
  }

  /** One judgement. */
  tick() {
    if (!this._started || this._stopped) return;
    const now = this.clock.monoNow();
    this._lastTick = now;
    try {
      this.fixes.maintain(now);
      this.peers.maintain(now);
      const sample = this.fixes.takeSample(now);
      const switched = this._switchLine(now);
      if (switched) this._appendLine(switched);
      const events = this.judge.tick(now, sample);
      this._closeMinuteIfDue(now);
      if (sample && this.record) this._sampled(sample, now);
      this._alarmEvents(events);
      this._tellStereo(false);
      this._noteState(now);
      this._saveFurthestIfDue(now);
      this._liftCutoffIfDue(now);
      this._sendTrackIfDue(now);
      if (this.log) this.log.flush({ force: false });
      this.checkedMono = now;
      this._tickErrors = 0;
    } catch (err) {
      this._tickErrors += 1;
      this._logRarely('tick', `anchor watch: judging failed (${errorMessage(err)}), ${this._tickErrors} time(s) running`);
    }
    this._announce();
  }

  /** Emits the state, and 'status' when what the status line shows has changed. */
  _announce() {
    try {
      if (this.listenerCount('state')) this._emit('state', this.state());
      if (!this.listenerCount('status')) return;
      const key = JSON.stringify(this.statusSnapshot());
      if (key === this._statusKey) return;
      this._statusKey = key;
      this._emit('status');
    } catch (err) {
      this._logRarely('state', `anchor watch: the state could not be announced (${errorMessage(err)})`);
    }
  }

  /** Calls each listener of `event` in turn: one that throws is logged, and the others still called. */
  _emit(event, ...args) {
    for (const listener of this.rawListeners(event)) {
      try {
        listener.apply(this, args);
      } catch (err) {
        this._logRarely(`listener ${event}`, `anchor watch: a '${event}' listener failed (${errorMessage(err)})`);
      }
    }
  }

  _noteState(now) {
    const state = this.judge.state();
    if (state !== this._state) {
      this._state = state;
      this.stateSince = now;
    }
  }

  /** Logs and announces alarm events, and tells the stereo even when those fail. */
  _alarmEvents(events) {
    if (!events.length) return [];
    let lines = [];
    try {
      lines = events.map((event) => this._alarmLine(event));
      this._emitLines(lines);
    } finally {
      this._tellStereo(events.some((e) => e.action === 'resounded' || e.action === 'raised'));
    }
    return lines;
  }

  _alarmLine(event) {
    const entry = { k: 'alarm', id: event.id, event: event.action, incident: event.incident, kind: event.kind, sounding: event.sounding };
    const distance = this.judge.distance();
    if (distance !== null) entry.distance = round(distance, 2);
    if (this.judge.radius !== null) entry.radius = this.judge.radius;
    else if (this.record) entry.radius = this.record.radius;
    if (event.silenced) entry.silenceLeft = Math.max(0, Math.ceil((event.silenced.until - event.at) / 1000));
    if (event.cleared) entry.cleared = { after: event.cleared.after };
    if (event.by && Object.keys(event.by).length) entry.by = event.by;
    if (event.reason) entry.reason = event.reason;
    return this.log ? this.log.stage(entry) || { ...entry, seq: null, t: this._wall() } : entry;
  }

  _emitLines(lines) {
    if (this.log) this.log.flush();
    for (const line of lines) {
      this._emit('event', line);
      if (line.k === 'alarm') this._emit('alarm', this._message(line));
    }
  }

  /** An alarm message from its log line. */
  _message(line) {
    const message = {
      id: line.id,
      action: line.event,
      incident: { id: line.incident, kind: line.kind, sounding: line.sounding },
      sounds: { stereo: Boolean(this.stereo && this._audible), plotters: false },
    };
    if (line.cleared) message.incident.cleared = line.cleared;
    if (line.t !== null && line.t !== undefined) message.at = line.t;
    for (const key of ['distance', 'radius', 'silenceLeft', 'by', 'reason']) {
      if (line[key] !== undefined) message[key] = line[key];
    }
    return message;
  }

  _appendLine(entry) {
    if (!this.log) return null;
    const line = this.log.append(entry);
    if (line) this._emit('event', line);
    return line;
  }

  /** Tells the stereo whether an alarm sounds, and when one sounds again. */
  _tellStereo(resound = false) {
    const audible = this.judge.incidents(this.clock.monoNow()).some((i) => i.audible);
    const changed = audible !== this._audible;
    this._audible = audible;
    if (!this.stereo || typeof this.stereo.setDemand !== 'function' || (!changed && !resound)) return;
    try {
      this.stereo.setDemand({ audible, resound: audible && resound });
    } catch (err) {
      this._logRarely('stereo', `anchor watch stereo: ${errorMessage(err)}`);
    }
  }

  _sampled(sample, now) {
    this._recent.push({ position: sample.position, at: sample.at });
    if (this._recent.length > RECENT_SAMPLES) this._recent.shift();
    const median = this.judge.tickMedian;
    let minute = this._minute;
    if (!minute) {
      minute = { start: this._minuteStart(now), last: null, furthest: null, n: 0, wind: null };
      this._minute = minute;
    }
    minute.n += 1;
    minute.last = { position: sample.position, median: median ? median.m : null, at: sample.at };
    if (median && (!minute.furthest || median.m > minute.furthest.distance)) {
      minute.furthest = { distance: median.m, position: median.at, t: median.t };
    }
    // The minute's wind: a true reading in place of an apparent one, else the strongest of its kind.
    const wind = this._wind();
    if (wind && (!minute.wind || (wind.k === minute.wind.k ? wind.s > minute.wind.s : wind.k === 'true'))) minute.wind = wind;
  }

  _wind() {
    const t = this.readings.get('environment.wind.speedTrue');
    if (t && t.age !== null && t.age <= 10000) return { s: round(t.value, 1), k: 'true' };
    const a = this.readings.get('environment.wind.speedApparent');
    if (a && a.age !== null && a.age <= 10000) return { s: round(a.value, 1), k: 'apparent' };
    return null;
  }

  /** Where the minute holding `now` starts: on the minutes counted from the last one, else at `now`. */
  _minuteStart(now) {
    const grid = this._minuteGrid;
    if (grid === null || now < grid) return now;
    return grid + Math.floor((now - grid) / POINT_MS) * POINT_MS;
  }

  _closeMinuteIfDue(now) {
    if (this._minute && now - this._minute.start >= POINT_MS) this._closeMinute({ next: true });
  }

  /**
   * Writes the minute's track point, when it has samples, timed at its last
   * one. With `next`, the minutes after it start on its boundaries.
   */
  _closeMinute({ next = false } = {}) {
    const minute = this._minute;
    this._minute = null;
    this._minuteGrid = next && minute ? minute.start + POINT_MS : null;
    if (!minute || !minute.n || !this.record || !this.log) return;
    const point = { p: pair(minute.last.position), n: minute.n, r: this.record.revision, t: this.toWall(minute.last.at) };
    if (minute.last.median !== null) point.m = round(minute.last.median, 2);
    if (minute.furthest) {
      point.f = { d: round(minute.furthest.distance, 2), p: pair(minute.furthest.position) };
      const at = this.toWall(minute.furthest.t);
      if (at !== null) point.f.t = at;
    }
    if (minute.wind) point.w = minute.wind;
    this.log.point(point);
  }

  _sendTrackIfDue(now) {
    if (!this.listenerCount('track') || !this.record) return;
    if (this._trackSentAt !== null && now - this._trackSentAt < TRACK_EVERY_MS) return;
    const since = this._trackSentAt;
    this._trackSentAt = now;
    const samples = this._recent.filter((s) => since === null || s.at > since);
    if (samples.length) this._emit('track', samples.map((s) => ({ position: { lat: round(s.position.lat, 7), lon: round(s.position.lon, 7) }, at: this.toWall(s.at) })));
  }

  /**
   * Saves the furthest when it has grown a metre, else a minute after the
   * last save, and never within FURTHEST_EVERY_MS of the last try.
   */
  _saveFurthestIfDue(now) {
    const furthest = this.judge.furthest;
    if (!this.record || !furthest) return;
    const saved = this._savedFurthest;
    if (saved && furthest.distance <= saved.distance) return;
    if (this._furthestTriedAt !== null && now - this._furthestTriedAt < FURTHEST_EVERY_MS) return;
    if (saved && furthest.distance < saved.distance + FURTHEST_SAVE_M && now - saved.at < FURTHEST_SAVE_MS) return;
    this._furthestTriedAt = now;
    this._save();
  }

  _liftCutoffIfDue(now) {
    if (!this.recovery || !this.recovery.cutoff || now - this._runStart < RECOVERY_CUTOFF_MS) return;
    this.recovery = this.recovery.notice ? { ...this.recovery, cutoff: false } : null;
    this._save();
  }

  /** What is saved: the watch, settings, results and the latest change's lines. */
  _snapshot() {
    let watch = null;
    if (this.record) {
      const f = this.judge.furthest;
      const furthest = f
        ? { distance: round(f.distance, 2), position: f.position ? { lat: f.position.lat, lon: f.position.lon } : null, at: f.t !== null && f.t !== undefined ? this.toWall(f.t) : f.at || null }
        : null;
      watch = { ...this.record, furthest };
    }
    const data = {
      watch,
      lastWatchId: this.lastWatchId,
      settings: this.settings,
      results: this.results.list(),
      lines: this._lines,
    };
    if (this.recovery) data.recovery = this.recovery;
    return data;
  }

  /** Whatever the watch holds is on disk. */
  get saved() {
    return !this._unsaved && !this._volatile;
  }

  /** Writes state.json: true when it is on disk. */
  _save() {
    try {
      this.store.save(this._snapshot());
      const f = this.record && this.judge.furthest;
      this._savedFurthest = f ? { distance: f.distance, at: this.clock.monoNow() } : null;
      if (this._unsaved) this.debug('the anchor watch is saved again');
      this._unsaved = false;
      return !this._volatile;
    } catch (err) {
      if (!this._unsaved) this.debug(`the anchor watch could not be saved (${errorMessage(err)}): kept in memory, lost if Signal K restarts`);
      this._unsaved = true;
      return false;
    }
  }

  /**
   * Runs a command for `actor` ({ via, member, phone, name }): its result,
   * { id, status: 'applied' | 'failed', reason?, detail?, watchId?, revision?, saved? }.
   * A command with an id is answered once; sent again, it gets the same
   * result. `deadline`: the monotonic time a drop expires at. From the app
   * or Saillogger, a command needs an id, and a drop sent for the first time
   * a deadline.
   */
  execute(command, actor = {}, { deadline } = {}) {
    const id = commandId(command);
    if (!this._started || this._stopping || this._stopped) return { id, status: 'failed', reason: 'busy' };
    if (id !== null) {
      const known = this.results.get(id);
      if (known) return 'saved' in known ? known : { ...known, saved: this.saved };
    }
    const external = isExternal(actor);
    if (external) {
      const lacks = externalLacks(command, { deadline });
      if (lacks) return { id, status: 'failed', ...lacks };
    }
    if (id !== null && !this.results.hasRoom()) return { id, status: 'failed', reason: 'busy' };
    const now = this.clock.monoNow();
    const who = actorOf(actor);
    const planned = plan(command, {
      now,
      deadline,
      watch: this.record,
      judge: this.judge,
      fixes: this.fixes,
      readings: this.readings,
      settings: this.settings,
      peersArmed: this.peers.armed,
      recovery: this.recovery && this.recovery.cutoff ? { cutoff: true, runStart: this._runStart } : null,
      external,
    });
    let result;
    if (planned.reason) {
      result = this._result(id, 'failed', planned.reason);
      if (id !== null) {
        this.results.add(id, result);
        result = { ...result, saved: this._save() };
        this.results.noteSaved(id, result.saved);
      }
    } else {
      result = this._apply(planned, who, id, now);
    }
    this._noteState(now);
    this._announce();
    return result;
  }

  _result(id, status, reason) {
    const result = { id, status };
    if (reason) result.reason = reason;
    if (this.record) {
      result.watchId = this.record.watchId;
      result.revision = this.record.revision;
    }
    return result;
  }

  _apply(p, who, id, now) {
    const wall = this._wall();
    let lines = [];
    let events = [];
    let changed = true;
    let pruneTo; // after a drop, the log kept with its own
    switch (p.type) {
      case 'drop': {
        const watchId = this.newId();
        const keep = this.lastWatchId;
        this.record = {
          watchId, revision: 1, anchor: p.anchor, placed: p.placed, radius: p.radius,
          droppedAt: wall, changedAt: null, by: who, furthest: null,
        };
        this.lastWatchId = watchId;
        this.settings = { ...this.settings, lastRadius: p.radius };
        if (this.recovery) this.recovery = this.recovery.cutoff ? { ...this.recovery, notice: false } : null;
        this.log.open(watchId);
        pruneTo = keep;
        this.judge.drop(now, { anchor: p.anchor, radius: p.radius });
        this._minute = null;
        this._minuteGrid = null;
        this._recent = [];
        this._savedFurthest = null;
        this._sourceAt = null;
        lines.push(this.log.stage({ k: 'drop', anchor: pair(p.anchor), placed: p.placed, radius: p.radius, by: who }));
        break;
      }
      case 'adjust': {
        if (!p.changed) {
          changed = false;
          break;
        }
        const r = this.record;
        if (p.anchor) this._closeMinute();
        this.record = {
          ...r,
          revision: r.revision + 1,
          ...(p.anchor ? { anchor: p.anchor, placed: p.placed, changedAt: wall, by: who } : {}),
          ...(p.radius !== null ? { radius: p.radius } : {}),
        };
        if (p.radius !== null) this.settings = { ...this.settings, lastRadius: p.radius };
        this.judge.adjust(now, { anchor: p.anchor, radius: p.radius });
        if (p.anchor) this._savedFurthest = null;
        const entry = { k: 'adjust', revision: this.record.revision, by: who };
        if (p.anchor) Object.assign(entry, { anchor: pair(p.anchor), placed: p.placed });
        if (p.radius !== null) entry.radius = p.radius;
        lines.push(this.log.stage(entry));
        break;
      }
      case 'silence':
        events = this.judge.silence(now, p.targets, who);
        changed = events.length > 0;
        lines = events.map((e) => this._alarmLine(e));
        break;
      case 'raise': {
        if (!p.changed) {
          changed = false;
          break;
        }
        this._closeMinute();
        const switched = this._switchLine(now, { force: true });
        if (switched) lines.push(this.log.stage(switched));
        lines.push(this.log.stage({ k: 'weigh', by: who }));
        events = this.judge.weigh(now, who);
        lines.push(...events.map((e) => this._alarmLine(e)));
        this.record = null;
        this._savedFurthest = null;
        this._minute = null;
        this._recent = [];
        break;
      }
      case 'settings': {
        if (!p.changed.length) {
          changed = false;
          break;
        }
        this.settings = p.settings;
        const values = {};
        for (const key of p.changed) values[key] = p.settings[key];
        if (this.log && this.log.watchId) lines.push(this.log.stage({ k: 'settings', changed: values, by: who }));
        break;
      }
      default:
        changed = false;
    }
    lines = lines.filter(Boolean);
    const result = this._result(id, 'applied');
    if (id !== null) this.results.add(id, result);
    if (changed && lines.some((l) => l.seq !== null && l.seq !== undefined)) {
      this._lines = { watchId: this.log.watchId, entries: lines.filter((l) => l.seq !== null && l.seq !== undefined) };
    }
    let saved;
    if (id !== null || (changed && p.type !== 'silence')) saved = this._save();
    if (id !== null) this.results.noteSaved(id, saved);
    if (pruneTo !== undefined && (saved || this._volatile)) this.log.prune(pruneTo);
    this._emitLines(lines);
    if (events.length) this._tellStereo(false);
    return saved === undefined ? { ...result } : { ...result, saved };
  }

  /** Stops judging and lets go of the files: whatever sounds ends, for `reason`. */
  stop({ reason = 'stopping' } = {}) {
    if (this._stopped) return;
    this._stopping = true;
    clearInterval(this._interval);
    clearInterval(this._watchdog);
    for (const unsubscribe of this._unsubscribes.splice(0)) {
      try {
        unsubscribe();
      } catch (err) {
        // gone already
      }
    }
    this.peers.stop();
    if (this._started) {
      const now = this.clock.monoNow();
      try {
        if (this.record) {
          this._closeMinute();
          const events = this.judge.endAll(now, reason);
          this._alarmEvents(events);
          const switched = this._switchLine(now, { force: true });
          if (switched) this._appendLine(switched);
          this._appendLine({ k: 'stop' });
          const f = this.judge.furthest;
          if (f && (!this._savedFurthest || f.distance > this._savedFurthest.distance)) this._save();
        }
      } catch (err) {
        this.debug(`anchor watch: stopping: ${errorMessage(err)}`);
      }
      if (this.log) {
        this.log.sync();
        this.log.close();
      }
    }
    this._stopped = true;
    this._audible = false;
    if (this.stereo && typeof this.stereo.setDemand === 'function') {
      try {
        this.stereo.setDemand({ audible: false, resound: false });
      } catch (err) {
        // the stereo's own concern
      }
    }
    if (this.stereo && typeof this.stereo.detach === 'function') this.stereo.detach(this);
    this._emit('stopping', { reason });
  }

  /** The faults the state and the status line show. */
  faults() {
    const now = this.clock.monoNow();
    const out = [];
    if (this._unsaved) out.push('unsaved');
    if (this.recovery && this.recovery.notice) out.push('recovery_needed');
    if (this._newer) out.push('newer_files');
    if (this._tickErrors >= JUDGE_ERRORS) out.push('judge_error');
    if (this._stalledAt !== null && now - this._stalledAt < FAULT_SHOWN_MS) out.push('stalled');
    if (this._handlerErrorAt !== null && now - this._handlerErrorAt < FAULT_SHOWN_MS) out.push('handler_error');
    if (this._storageUnavailable || (this.log && this.log.failing)) out.push('storage_unavailable');
    return out;
  }

  stereoStatus() {
    if (this.stereo && typeof this.stereo.status === 'function') {
      try {
        return this.stereo.status();
      } catch (err) {
        return { canSound: false, why: 'unavailable' };
      }
    }
    return { canSound: false, why: 'unavailable' };
  }

  /** The state now (state.js). */
  state() {
    return buildState(this);
  }

  /** What the status line needs. */
  statusSnapshot() {
    return { armed: this.armed, state: this.judge.state(), faults: this.faults(), conflict: this.conflict };
  }

  /** The anchor block for Saillogger while this watch is armed, or null. */
  block() {
    if (!this.record) return null;
    const block = { position: { lat: round(this.record.anchor.lat, 7), lon: round(this.record.anchor.lon, 7) }, radius: this.record.radius };
    const distance = this.judge.distance();
    if (distance !== null) block.range = round(distance, 2);
    if (this.judge.furthest) block.maxRange = round(this.judge.furthest.distance, 2);
    return block;
  }
}

module.exports = { Watch, ANCHOR_DIR, TICK_MS, JUDGE_ERRORS, RECOVERY_CUTOFF_MS, FURTHEST_SAVE_MS, SOURCE_EVERY_MS };
