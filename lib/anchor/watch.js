/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The anchor watch kept aboard: fixes from the input handler, a judgement
 * every second, the crew's commands, the watch and settings on disk, the
 * live track, and the stereo taken while an alarm sounds.
 *
 * Events, for whoever listens:
 *   'state'    the state (state.js), at most once a tick and after each command
 *   'alarm'    an alarm event: raised, silenced, resounded, cleared, ended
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
const { Results, plan, actorOf, commandId, commandLacks } = require('./executor');
const { StateStore } = require('./store');
const { defaults: defaultSettings } = require('./settings');
const { buildState } = require('./state');

const ANCHOR_DIR = 'anchor-watch';
const TICK_MS = 1000;
const LOG_EVERY_MS = 60 * 1000; // a recurring error is logged at most this often
const RECENT_SAMPLES = 60;
const TRACK_EVERY_MS = 10 * 1000;

function round(value, digits) {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

class Watch extends EventEmitter {
  /**
   * @param {object} app       the Signal K app
   * @param {Clock} clock      the session's clock: the watch's own follows it, but takes its GNSS time from the receiver followed
   * @param {string} dir       where the watch keeps its files (anchor-watch/)
   * @param {string} owner     the tag the directory is claimed for
   * @param {function} log
   * @param {object} stereo    { take(settings), putBack(), status(settings) }, or null
   * @param {boolean} autoTick tick every second by itself
   * @param {object} listeners { event: listener }, listening from the start
   */
  constructor({
    app, clock, dir, owner = null, log = () => {}, stereo = null, autoTick = true,
    newId = () => crypto.randomUUID(), runId = crypto.randomUUID(), listeners = {},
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
    const now = () => clock.monoNow();
    this.readings = new Readings({ now });
    this.fixes = new Fixes({
      now,
      app: this.app,
      onSwitch: () => this.judge.switched(),
      onDatetime: (value) => this.clock.noteGnss(value),
    });
    this.judge = new Judge({ newId });
    this.results = new Results();
    this.store = new StateStore(dir);
    this.record = null; // the watch, or null
    this.settings = defaultSettings();
    this.checkedMono = null;
    this.stateSince = null;
    this._state = null;
    this._unsubscribes = [];
    this._started = false;
    this._stopped = false;
    this._unsaved = false; // state.json could not be written
    this._unreadable = false; // the watch on disk could not be used at start: state.json set aside, or its directory unusable
    this._logged = new Map(); // what -> when it was last logged
    this._recent = []; // the latest samples: { position, at }
    this._trackSentAt = null;
    this._audible = false;
    this._statusKey = null;
  }

  get armed() {
    return this.record !== null;
  }

  /** A monotonic time as the time to report, or null. */
  toWall(mono) {
    if (mono === null || mono === undefined) return null;
    const wall = this.clock.wallNow();
    return wall === null ? null : Math.round(wall - (this.clock.monoNow() - mono));
  }

  /** Loads what is on disk and starts judging. */
  start() {
    const now = this.clock.monoNow();
    let claimed = true;
    try {
      if (this.owner) claimDir(this.dir, this.owner);
      else fs.mkdirSync(this.dir, { recursive: true });
    } catch (err) {
      claimed = false;
      this._unreadable = true;
      this.debug(`the anchor watch's directory cannot be used (${errorMessage(err)})`);
    }
    if (claimed) this._load();
    if (this.record) {
      const f = this.record.furthest;
      const furthest = f ? { distance: f.distance, t: null, at: f.at } : null;
      this.judge.resume(now, { anchor: this.record.anchor, radius: this.record.radius, furthest });
    }
    this.stateSince = now;
    this._state = this.judge.state();
    this._subscribe();
    this._started = true;
    if (this.autoTick) this._interval = setInterval(() => this.tick(), TICK_MS);
    this.debug(`anchor watch: ${this.record ? `armed, watch ${this.record.watchId.slice(0, 8)} resumed` : 'not armed'}`);
  }

  /** The watch and settings on disk. A state.json that cannot be used is set aside, and shown until the next drop. */
  _load() {
    let data;
    try {
      data = this.store.load();
    } catch (err) {
      this.debug(`the anchor watch on disk cannot be used (${errorMessage(err)}): kept as state.json.corrupt, not armed`);
      this._unreadable = true;
      try {
        this.store.setAside();
      } catch (setAsideErr) {
        this.debug(`state.json.corrupt: ${errorMessage(setAsideErr)}`);
      }
      return;
    }
    if (!data) return;
    this.record = data.watch;
    this.settings = data.settings;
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

  /** A delta from the input handler. */
  onDelta(delta) {
    if (this._stopped) return;
    try {
      this.fixes.onDelta(delta);
    } catch (err) {
      this._logRarely('handler', `anchor watch: a delta could not be read (${errorMessage(err)})`);
    }
  }

  _logRarely(what, message) {
    const now = this.clock.monoNow();
    const last = this._logged.get(what);
    if (last !== undefined && now - last < LOG_EVERY_MS) return;
    this._logged.set(what, now);
    this.debug(message);
  }

  /** One judgement. */
  tick() {
    if (!this._started || this._stopped) return;
    const now = this.clock.monoNow();
    try {
      this.fixes.maintain(now);
      const sample = this.fixes.takeSample(now);
      const events = this.judge.tick(now, sample);
      if (sample && this.record) {
        this._recent.push({ position: sample.position, at: sample.at });
        if (this._recent.length > RECENT_SAMPLES) this._recent.shift();
      }
      this._alarmEvents(events);
      this._tellStereo();
      this._noteState(now);
      this._sendTrackIfDue(now);
      this.checkedMono = now;
    } catch (err) {
      this._logRarely('tick', `anchor watch: judging failed (${errorMessage(err)})`);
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

  /** Announces alarm events of `watch`, and tells the stereo even when that fails. */
  _alarmEvents(events, watch = this.record) {
    if (!events.length) return;
    try {
      for (const event of events) this._emit('alarm', this._message(event, watch));
    } finally {
      this._tellStereo();
    }
  }

  /** The 'alarm' message for one of the judge's events, of `watch`. */
  _message(event, watch) {
    const message = { id: event.id, action: event.action, incident: { id: event.incident, kind: event.kind, sounding: event.sounding } };
    if (event.cleared) message.incident.cleared = { after: event.cleared.after };
    const at = this.toWall(event.at);
    if (at !== null) message.at = at;
    const distance = this.judge.distance();
    if (distance !== null) message.distance = round(distance, 2);
    if (watch) message.radius = watch.radius;
    if (event.silenced) message.silenceLeft = Math.max(0, Math.ceil((event.silenced.until - event.at) / 1000));
    if (event.by && Object.keys(event.by).length) message.by = event.by;
    if (event.reason) message.reason = event.reason;
    return message;
  }

  /**
   * The stereo taken when an alarm starts to sound, and put back once none
   * sounds; while one sounds, told the settings again when they change
   * (`newSettings`).
   */
  _tellStereo(newSettings = false) {
    const audible = this.judge.incidents(this.clock.monoNow()).some((i) => i.audible);
    const changed = audible !== this._audible;
    this._audible = audible;
    if (!this.stereo || !(changed || (audible && newSettings))) return;
    try {
      if (audible) this.stereo.take(this.settings.stereo);
      else this.stereo.putBack();
    } catch (err) {
      this._logRarely('stereo', `anchor watch stereo: ${errorMessage(err)}`);
    }
  }

  _sendTrackIfDue(now) {
    if (!this.listenerCount('track') || !this.record) return;
    if (this._trackSentAt !== null && now - this._trackSentAt < TRACK_EVERY_MS) return;
    const since = this._trackSentAt;
    this._trackSentAt = now;
    const samples = this._recent.filter((s) => since === null || s.at > since);
    if (samples.length) this._emit('track', samples.map((s) => ({ position: { lat: round(s.position.lat, 7), lon: round(s.position.lon, 7) }, at: this.toWall(s.at) })));
  }

  /** What is saved: the watch, with the furthest, and the settings. */
  _snapshot() {
    let watch = null;
    if (this.record) {
      const f = this.judge.furthest;
      const furthest = f ? { distance: round(f.distance, 2), at: f.t !== null && f.t !== undefined ? this.toWall(f.t) : f.at || null } : null;
      watch = { ...this.record, furthest };
    }
    return { watch, settings: this.settings };
  }

  /** Writes state.json; a failure is shown until a save works again, the watch judging on meanwhile. */
  _save() {
    try {
      this.store.save(this._snapshot());
      if (this._unsaved) this.debug('the anchor watch is saved again');
      this._unsaved = false;
    } catch (err) {
      if (!this._unsaved) this.debug(`the anchor watch could not be saved (${errorMessage(err)}): kept in memory, lost if Signal K restarts`);
      this._unsaved = true;
    }
  }

  /**
   * Runs a command for `actor` ({ via, member, phone, name }): its result,
   * { id, status: 'applied' | 'failed', reason?, detail?, watchId?, revision? }.
   * A command is answered once by its id; sent again, it gets the same
   * result. `deadline`: the monotonic time a drop expires at. A command
   * needs an id, and a drop sent for the first time a deadline.
   */
  execute(command, actor = {}, { deadline } = {}) {
    const id = commandId(command);
    if (!this._started || this._stopped) return { id, status: 'failed', reason: 'busy' };
    if (id !== null) {
      const known = this.results.get(id);
      if (known) return known;
    }
    const lacks = commandLacks(command, { deadline });
    if (lacks) return { id, status: 'failed', ...lacks };
    const now = this.clock.monoNow();
    const planned = plan(command, {
      now,
      deadline,
      watch: this.record,
      judge: this.judge,
      fixes: this.fixes,
      readings: this.readings,
      settings: this.settings,
    });
    let result;
    if (planned.reason) {
      result = this._result(id, 'failed', planned.reason);
      if (id !== null) this.results.add(id, result);
    } else {
      result = this._apply(planned, actorOf(actor), id, now);
    }
    this._noteState(now);
    this._announce();
    return { ...result };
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
    const wall = this.clock.wallNow();
    const watch = this.record; // the watch the alarm events are of, a weighed one too
    let events = [];
    let changed = true; // what is saved changed
    switch (p.type) {
      case 'drop':
        this.record = {
          watchId: this.newId(), revision: 1, anchor: p.anchor, placed: p.placed, radius: p.radius,
          droppedAt: wall, changedAt: null, by: who, furthest: null,
        };
        this.judge.drop(now, { anchor: p.anchor, radius: p.radius });
        this._recent = [];
        this._unreadable = false;
        break;
      case 'adjust': {
        if (!p.changed) {
          changed = false;
          break;
        }
        const r = this.record;
        this.record = {
          ...r,
          revision: r.revision + 1,
          ...(p.anchor ? { anchor: p.anchor, placed: p.placed, changedAt: wall, by: who } : {}),
          ...(p.radius !== null ? { radius: p.radius } : {}),
        };
        this.judge.adjust(now, { anchor: p.anchor, radius: p.radius });
        break;
      }
      case 'silence':
        events = this.judge.silence(now, p.targets, who);
        changed = false;
        break;
      case 'raise':
        if (!p.changed) {
          changed = false;
          break;
        }
        events = this.judge.weigh(now, who);
        this.record = null;
        this._recent = [];
        break;
      case 'settings':
        changed = p.changed.length > 0;
        if (changed) this.settings = p.settings;
        break;
      default:
        changed = false;
    }
    const result = this._result(id, 'applied');
    if (id !== null) this.results.add(id, result);
    if (changed) this._save();
    this._alarmEvents(events, watch);
    if (changed && p.type === 'settings') this._tellStereo(true);
    return result;
  }

  /** Stops judging: whatever sounds ends, for `reason`, and the watch is saved with its furthest. */
  stop({ reason = 'stopping' } = {}) {
    if (this._stopped) return;
    this._stopped = true;
    clearInterval(this._interval);
    for (const unsubscribe of this._unsubscribes.splice(0)) {
      try {
        unsubscribe();
      } catch (err) {
        // gone already
      }
    }
    if (this._started && this.record) {
      try {
        this._alarmEvents(this.judge.endAll(this.clock.monoNow(), reason));
        this._save();
      } catch (err) {
        this.debug(`anchor watch: stopping: ${errorMessage(err)}`);
      }
    }
    this._tellStereo();
    this._emit('stopping', { reason });
  }

  /** The faults the state and the status line show. */
  faults() {
    const out = [];
    if (this._unsaved) out.push('unsaved');
    if (this._unreadable) out.push('recovery_needed');
    return out;
  }

  stereoStatus() {
    if (!this.stereo) return { canSound: false, why: 'unavailable' };
    try {
      return this.stereo.status(this.settings.stereo);
    } catch (err) {
      return { canSound: false, why: 'unavailable' };
    }
  }

  /** The state now (state.js). */
  state() {
    return buildState(this);
  }

  /** What the status line needs. */
  statusSnapshot() {
    return { armed: this.armed, state: this.judge.state(), faults: this.faults() };
  }
}

module.exports = { Watch, ANCHOR_DIR, TICK_MS };
