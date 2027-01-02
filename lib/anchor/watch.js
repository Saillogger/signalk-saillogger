/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The anchor watch kept aboard: fixes from the input handler, a judgement
 * every second, the boat's track over the last 24 hours (track.js), the AIS
 * boats nearby, read every 30 s with or without a watch on
 * (ais/nearby.js), the true wind, its means over 10 s and its highest in
 * the last hour taken from each reading as it arrives (wind.js), the
 * commands of Anchor Alarm by Saillogger, the watch and settings on disk,
 * the stereo, taken while an alarm sounds or a test of it plays, and
 * quiet while everything is silenced, and the boat's NMEA 2000 displays,
 * sent what sounds, or a test, every second (nmea2000.js). Either can
 * silence what sounds, as a phone can. The stereo's last confirmed play at
 * her settings is its proof: a test it confirms, or an alarm, once its
 * word turns sounding, if the alarm played it at her volume (stereo.js);
 * cleared as her settings for it change, or as a test or an alarm comes
 * back play_unconfirmed. It reads Signal K, and never writes to its data.
 *
 * Events, for whoever listens:
 *   'alarm'    an alarm message (state.js): raised, silenced, resounded, cleared, ended
 *   'tick'     a tick is over: what the state shows may have changed
 *   'nearby'   the boats nearby were read again, after the tick's 'tick'
 *   'status'   what the status line shows changed (statusSnapshot)
 *   'stopping' the watch is stopping
 */

'use strict';

const fs = require('fs');
const { EventEmitter } = require('events');
const { claimDir } = require('../store/owner');
const { Fixes, Readings, POSITION, READING_PATHS } = require('./fixes');
const { Judge, Kind, randomId } = require('./judge');
const { Results, plan, isId, whoOf, CANNOT_PLAY } = require('./executor');
const { StateStore } = require('./store');
const { defaults: defaultSettings } = require('./settings');
const { buildState, buildTrack, buildNearby, alarmMessage, rangeOf, headingOf } = require('./state');
const { Nmea2000Alarm } = require('./nmea2000');
const { Track } = require('./track');
const { Wind, HEARD_PATHS } = require('./wind');
const { Nearby, READ_EVERY_MS: NEARBY_EVERY_MS } = require('../ais/nearby');

const ANCHOR_DIR = 'anchor-watch';
const TICK_MS = 1000;
const LOG_EVERY_MS = 60 * 1000; // a recurring error is logged at most this often
const SAVE_RETRY_MS = 60 * 1000; // a save that failed is tried again this often
const TEST_CONFIRM_MS = 60 * 1000; // for the stereo to confirm a test
const TEST_PLAY_MS = 10 * 1000; // how long a test plays once confirmed, and goes out to the NMEA 2000 displays
// A watch that has not judged for this long is not told (checkedAgo()): not in telemetry, nor over the relay.
const WATCH_STUCK_MS = 45 * 1000;
// What the stereo and the NMEA 2000 displays show as an alarm of each kind sounds, the gravest first: the stereo its own, once it answers again while that sounds.
const TITLES = Object.freeze({ [Kind.DRAG]: 'Anchor dragging', [Kind.POSITION_LOST]: 'GPS lost', [Kind.STEREO_UNREACHABLE]: 'Stereo lost' });
// What the NMEA 2000 displays show as they are tested.
const DISPLAYS_TEST = Object.freeze({ key: 'test', text: 'Anchor Alarm test' });
// Who silences what sounds at the stereo, muting it or putting it in standby, and who at an NMEA 2000 display.
const BY_STEREO = Object.freeze({ name: 'Stereo' });
const BY_DISPLAY = Object.freeze({ name: 'NMEA 2000' });

function round(value, digits) {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

/** Whether `delta` has a value of one of `paths`, a Set. */
function hasValueOf(delta, paths) {
  const updates = delta && Array.isArray(delta.updates) ? delta.updates : [];
  return updates.some((u) => u && Array.isArray(u.values) && u.values.some((pv) => pv && paths.has(pv.path)));
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const applied = () => ({ status: 'applied' });
const refused = (reason) => ({ status: 'refused', reason });

class Watch extends EventEmitter {
  /**
   * @param {object} app       the Signal K app
   * @param {Clock} clock      the session's clock: the watch's own follows it, but takes its GNSS time from the receiver followed
   * @param {string} dir       where the watch keeps its files (anchor-watch/)
   * @param {string} owner     the tag the directory is claimed for
   * @param {string} gpsSource the GPS source in the settings, or null (fixes.js)
   * @param {function} log
   * @param {object} stereo    { take(settings, silencer, title), quiet(settings, until), putBack(), word(settings), status(settings),
   *                           heardAgo(), proof(settings), prove(kind, settings), clearProof(), zones(settings) } (stereo.js), or null
   * @param {boolean} autoTick tick every second by itself
   * @param {function} newId   a new id, for a watch or an incident
   * @param {function} ownMmsi () => the boat's own MMSI, or null: left out of the boats nearby
   * @param {object} listeners { event: listener }, listening from the start
   */
  constructor({
    app, clock, dir, owner = null, gpsSource = null, log = () => {}, stereo = null, autoTick = true, newId = randomId, ownMmsi = () => null,
    listeners = {},
  }) {
    super();
    for (const [event, listener] of Object.entries(listeners)) this.on(event, listener);
    this.app = app || {};
    this.clock = clock.withOwnGnss();
    this.dir = dir;
    this.owner = owner;
    this.debug = log;
    this.stereo = stereo;
    this.nmea2000 = new Nmea2000Alarm({ app: this.app, onAnswer: (key) => this._answeredOnDisplay(key), log });
    this.autoTick = autoTick;
    this.newId = newId;
    const now = () => clock.monoNow();
    this.readings = new Readings({
      now,
      position: () => {
        const fix = this.fixes.latestUsable();
        return fix ? fix.position : null;
      },
      wallNow: () => this._wallTime(this.clock.monoNow()), // the GNSS time, when the receiver followed gives one
    });
    this.wind = new Wind({ readings: this.readings, heading: () => headingOf(this.readings) });
    this.fixes = new Fixes({
      now,
      app: this.app,
      gpsSource,
      onSwitch: () => this.judge.switched(),
      onDatetime: (value) => this.clock.noteGnss(value),
    });
    this.judge = new Judge({ newId });
    this.track = new Track();
    this.nearby = new Nearby({ clock: this.clock });
    this.ownMmsi = ownMmsi;
    this._nearbyAt = -Infinity; // when the boats nearby were last read
    this.results = new Results();
    this.store = new StateStore(dir);
    this.record = null; // the watch, or null
    this.settings = defaultSettings();
    this._gps = null; // the receiver that counted last, as logged
    this.checkedMono = null;
    this.startedMono = null; // when it started: checkedAgo() counts from it until the first judgement
    this._test = null; // a test of the stereo: { id, startedAt, confirmedAt, later }
    this._displaysTestAt = null; // when a test of the NMEA 2000 displays began, while it runs
    this._alarmWord = null; // the stereo's word at the last tick while an alarm sounded, else null
    this._told = { mode: null, until: null, wall: null }; // what the stereo was told: take or quiet, until when; null: put back
    this._unsubscribes = [];
    this._windPaths = new Set(); // the wind's paths of the update taken last, for it to hear together once its values are all in
    this._windDue = false; // whether it is due to hear them once this go is over
    this._started = false;
    this._stopped = false;
    this._unsaved = false; // state.json could not be written
    this._saveTriedAt = null; // when that was last tried
    this._unreadable = false; // the watch on disk could not be used at start: state.json set aside or not read, or its directory unusable
    this._logged = new Map(); // what -> when it was last logged
    this._statusKey = null;
  }

  get armed() {
    return this.record !== null;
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
      const { anchor, radius, furthest, furthestAt } = this.record;
      this.judge.resume(now, { anchor, radius, furthest, furthestAt: this._monoTime(furthestAt) });
    }
    this._subscribe();
    this._started = true;
    this.startedMono = now;
    if (this.autoTick) this._interval = setInterval(() => this.tick(), TICK_MS);
    this.debug(`anchor watch: ${this.record ? `armed, watch ${this.record.watchId.slice(0, 8)} resumed` : 'not armed'}`);
  }

  /**
   * The watch and settings on disk. A state.json that cannot be used is set
   * aside, and shown until the next drop; one the disk did not give (an
   * error with a code) is shown too, but stays, for the next start to read.
   */
  _load() {
    let data;
    try {
      data = this.store.load();
    } catch (err) {
      this._unreadable = true;
      if (err.code) {
        this.debug(`the anchor watch on disk cannot be read (${errorMessage(err)}): left as it is, not armed`);
        return;
      }
      this.debug(`the anchor watch on disk cannot be used (${errorMessage(err)}): kept as state.json.corrupt, not armed`);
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
    const command = { context: 'vessels.self', subscribe: [POSITION, ...READING_PATHS].map((p) => ({ path: p, policy: 'instant' })) };
    let replaying = true;
    try {
      manager.subscribe(
        command,
        this._unsubscribes,
        (err) => this.debug(`anchor watch subscription: ${errorMessage(err)}`),
        (delta) => this._reading(delta, replaying),
      );
    } catch (err) {
      this.debug(`anchor watch subscription: ${errorMessage(err)}`);
    }
    replaying = false;
  }

  /**
   * A delta from the subscription: a position passed on, or a reading,
   * taken. Signal K hands a subscription each value of an update as a delta
   * of its own, one after the other in one go, and a gateway's chunk of data
   * can bring several updates in one go. So the wind hears an update's paths
   * together once its values are all in: when a value of one of them comes
   * again, the next update begun, before that value is taken; else once the
   * go is over. One reading an update, its speed with its own angle,
   * whichever comes first.
   */
  _reading(delta, replay) {
    if (this._stopped) return;
    try {
      if (!replay) this.fixes.onPassed(delta);
      if (!replay && hasValueOf(delta, this._windPaths)) this._hearPending();
      const paths = this.readings.handleDelta(delta, { replay });
      if (replay) return;
      const wind = paths.filter((path) => HEARD_PATHS.has(path));
      if (!wind.length) return;
      for (const path of wind) this._windPaths.add(path);
      if (this._windDue) return;
      this._windDue = true;
      queueMicrotask(() => this._windHeard());
    } catch (err) {
      this._logRarely('readings', `anchor watch: a reading could not be taken (${errorMessage(err)})`);
    }
  }

  /** The go over: the wind hears the update still pending. */
  _windHeard() {
    this._windDue = false;
    if (this._stopped) this._windPaths.clear();
    else this._hearPending();
  }

  /** The wind hears the paths pending together, an update's, its values all in: kept toward its means and highest. */
  _hearPending() {
    const paths = [...this._windPaths];
    this._windPaths.clear();
    try {
      this.wind.heard(paths, this.clock.monoNow());
    } catch (err) {
      this._logRarely('readings', `anchor watch: a reading of the wind could not be taken (${errorMessage(err)})`);
    }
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

  /**
   * One judgement, of the boat and of the stereo, the track brought up to
   * date, and every 30 s the boats nearby; checkedMono moves only when the
   * judgement is made. A save that failed is tried again every minute.
   */
  tick() {
    if (!this._started || this._stopped) return;
    const now = this.clock.monoNow();
    try {
      this.fixes.maintain(now);
      const events = this.judge.tick(now, this.fixes.takeSample(now), this.fixes.heard());
      this._use(this.judge);
      this._alarmEvents([...events, ...this.judge.stereo(now, this._stereoWhy())]);
      this._tellStereo();
      this.checkedMono = now;
    } catch (err) {
      this._logRarely('tick', `anchor watch: judging failed (${errorMessage(err)})`);
    }
    try {
      this._tellDisplays(now);
    } catch (err) {
      this._logRarely('displays', `anchor watch: the NMEA 2000 displays could not be told (${errorMessage(err)})`);
    }
    try {
      this.track.add(now, this.fixes.latestUsable());
    } catch (err) {
      this._logRarely('track', `anchor watch: the track could not be kept (${errorMessage(err)})`);
    }
    const nearbyDue = now - this._nearbyAt >= NEARBY_EVERY_MS;
    if (nearbyDue) {
      this._nearbyAt = now;
      try {
        this._readNearby();
      } catch (err) {
        this._logRarely('nearby', `anchor watch: the boats nearby could not be read (${errorMessage(err)})`);
      }
    }
    try {
      this._checkAlarmPlay();
    } catch (err) {
      this._logRarely('proof', `anchor watch: the stereo's proof could not be kept (${errorMessage(err)})`);
    }
    try {
      this._checkTest(now);
    } catch (err) {
      this._logRarely('test', `anchor watch: the stereo's test failed (${errorMessage(err)})`);
    }
    if (this._unsaved && now - this._saveTriedAt >= SAVE_RETRY_MS) this._save();
    this._emit('tick');
    if (nearbyDue) this._emit('nearby');
    this._announce();
  }

  /** Tells the fixes which receiver stands in, or null, and logs each change of the one that counts. */
  _use({ standIn, source }) {
    this.fixes.standIn = standIn;
    if (source === this._gps) return;
    this.debug(`anchor watch: using the GPS ${source}${this._gps ? ` instead of ${this._gps}` : ''}`);
    this._gps = source;
  }

  /** The boats nearby, from Signal K's vessels tree, around the latest usable fix of the receiver in use. */
  _readNearby() {
    const vessels = typeof this.app.getPath === 'function' ? this.app.getPath('vessels') : null;
    const fix = this.fixes.latestUsable();
    this.nearby.read(vessels, fix ? fix.position : null, this.ownMmsi());
  }

  /** Emits 'status' when what the status line shows has changed. */
  _announce() {
    if (!this.listenerCount('status')) return;
    try {
      const key = JSON.stringify(this.statusSnapshot());
      if (key === this._statusKey) return;
      this._statusKey = key;
      this._emit('status');
    } catch (err) {
      this._logRarely('status', `anchor watch: the status could not be told (${errorMessage(err)})`);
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

  /**
   * Tells the judge's events as alarms, with `circle` (_circle) or the
   * watch's now, and tells the stereo even when that fails. Each is logged,
   * with whether the stereo, an NMEA 2000 display or a phone did it, and
   * nothing more of who.
   */
  _alarmEvents(events, circle = null) {
    if (!events.length) return;
    try {
      const told = circle || this._circle();
      for (const event of events) this._emit('alarm', alarmMessage(event, told));
      for (const event of events) {
        const who = event.by === BY_STEREO ? 'the stereo' : event.by === BY_DISPLAY ? 'an NMEA 2000 display' : 'a phone';
        const by = event.by ? `, from ${who}` : '';
        this.debug(`anchor watch: ${event.kind} alarm ${event.action}${event.reason ? ` (${event.reason})` : ''}, sounding ${event.sounding}${by}`);
      }
    } finally {
      this._tellStereo();
    }
  }

  /** What an alarm tells of the watch: its radius, and her distance from the anchor as the state has it. */
  _circle() {
    return { radius: this.record ? this.record.radius : null, range: rangeOf(this.judge) };
  }

  /**
   * The stereo, told when what it is for changes: taken while an alarm
   * sounds; quiet while everything that sounded is silenced, until the
   * first silence ends; else taken while a test of it plays; else put
   * back. A test that ends leaves the stereo to an alarm on it. Taken or
   * quiet, it is told the settings again when they change (`newSettings`).
   * Taken as an alarm sounds, it shows the kind of the first incident
   * sounding (TITLES); for a test, the sound's own title.
   */
  _tellStereo(newSettings = false) {
    const sounding = !this._stopped && this.judge.sounding();
    const until = this._stopped || sounding ? null : this.judge.silencedUntil();
    const mode = sounding ? 'take' : until !== null ? 'quiet' : this._test !== null ? 'take' : null;
    const told = this._told;
    // The time of day a silence ends, worked out once: told again, it is the same.
    const wall = until === null ? null : until === told.until ? told.wall : this._wallTime(until);
    const changed = mode !== told.mode || wall !== told.wall;
    this._told = { mode, until, wall };
    if (!this.stereo || !(changed || (mode && newSettings))) return;
    try {
      if (mode === 'take') this.stereo.take(this.settings.stereo, () => this._silenceAll(BY_STEREO), sounding ? this._stereoTitle() : null);
      else if (mode === 'quiet') this.stereo.quiet(this.settings.stereo, wall);
      else this.stereo.putBack();
    } catch (err) {
      this._logRarely('stereo', `anchor watch stereo: ${errorMessage(err)}`);
    }
  }

  /** What the stereo shows as the alarm sounds: the kind of the first incident sounding, in the order raised. */
  _stereoTitle() {
    const first = this.judge.incidents(this.clock.monoNow()).find((i) => i.audible);
    return (first && TITLES[first.kind]) || null;
  }

  /**
   * The NMEA 2000 displays, told every second: each incident that sounds,
   * the gravest first, else a test of them for TEST_PLAY_MS; nothing while
   * they are off in her settings. An alarm, silenced or not, or turning them
   * off, ends a test.
   */
  _tellDisplays(now) {
    const incidents = this.judge.incidents(now);
    const { on } = this.settings.nmea2000;
    if (incidents.length || !on || now - this._displaysTestAt >= TEST_PLAY_MS) this._displaysTestAt = null;
    const byGravity = Object.keys(TITLES);
    const alarms = incidents.filter((i) => i.audible)
      .sort((a, b) => byGravity.indexOf(a.kind) - byGravity.indexOf(b.kind))
      .map(({ id, sounding, kind }) => ({ key: `${id} ${sounding}`, text: TITLES[kind] }));
    this.nmea2000.send(!on ? [] : this._displaysTestAt !== null ? [DISPLAYS_TEST] : alarms);
  }

  /** An alert acknowledged on an NMEA 2000 display while it sounds: a test ends there and silences nothing; an alarm, as at the stereo. */
  _answeredOnDisplay(key) {
    if (key === DISPLAYS_TEST.key) this._displaysTestAt = null;
    else this._silenceAll(BY_DISPLAY);
  }

  /** A monotonic time as a time of day, epoch ms: by the watch's clock, else the system's. */
  _wallTime(mono) {
    const wall = this.clock.wallNow();
    return (wall === null ? this.clock.systemNow() : wall) + (mono - this.clock.monoNow());
  }

  /**
   * A monotonic time as a time of day by the system clock, epoch ms, not
   * the GNSS time: for what is saved across a restart, so that a system
   * clock off by as much at each end, as a GNSS time corrects, cancels out.
   */
  _systemTime(mono) {
    return this.clock.systemNow() + (mono - this.clock.monoNow());
  }

  /** A time of day by the system clock, epoch ms, as a monotonic time (_systemTime()); null for none, or for one later than now. */
  _monoTime(time) {
    if (time === null) return null;
    const now = this.clock.systemNow();
    return time > now ? null : this.clock.monoNow() - (now - time);
  }

  /**
   * The stereo muted or put in standby, once it plays the alarm, or an alarm
   * acknowledged on an NMEA 2000 display: every incident sounding is
   * silenced, `by` it, as Silence in Anchor Alarm by Saillogger does.
   * Whether anything was: not while nothing sounds, as in a test of the
   * stereo alone.
   */
  _silenceAll(by) {
    if (this._stopped || !this.judge.sounding()) return false;
    try {
      const now = this.clock.monoNow();
      const events = this.judge.silence(now, this.judge.incidents(now).filter((i) => i.audible), by);
      this._alarmEvents(events);
      return events.length > 0;
    } catch (err) {
      this._logRarely('silence', `anchor watch: a silence from ${by.name} failed (${errorMessage(err)})`);
      return false;
    }
  }

  /**
   * A test of the stereo, at each tick and after new settings: answered
   * once the stereo confirms it, then put back about TEST_PLAY_MS later.
   * Refused, and put back, at once when the settings turn the stereo off,
   * or an alarm raised meanwhile is silenced, else when it has not
   * confirmed within TEST_CONFIRM_MS: with the stereo's word for why it
   * cannot play, if it shows one, else busy for the silence, else
   * play_unconfirmed.
   */
  _checkTest(now) {
    const test = this._test;
    if (!test) return;
    if (test.confirmedAt !== null) {
      if (now - test.confirmedAt >= TEST_PLAY_MS) this._endTest();
      return;
    }
    const word = this.stereoWord();
    const silenced = this.judge.silencedUntil() !== null;
    if (word === 'sounding') {
      test.confirmedAt = now;
      this._stereoDoes('prove', 'test', this.settings.stereo);
      this._answerTest(test, applied());
    } else if (word === 'off' || silenced || now - test.startedAt >= TEST_CONFIRM_MS) {
      const reason = CANNOT_PLAY.has(word) ? word : silenced ? 'busy' : 'play_unconfirmed';
      if (reason === 'play_unconfirmed') this._stereoDoes('clearProof');
      this._endTest();
      this._answerTest(test, refused(reason));
    }
  }

  /**
   * An alarm on the stereo, at each tick: as the stereo's word turns
   * sounding while one sounds, the stereo has confirmed it, its proof if
   * the alarm played it at her volume (stereo.js); as it turns
   * play_unconfirmed, the stereo has not, and the proof is cleared.
   */
  _checkAlarmPlay() {
    const word = this.judge.sounding() ? this.stereoWord() : null;
    if (word === this._alarmWord) return;
    this._alarmWord = word;
    if (word === 'sounding') this._stereoDoes('prove', 'alarm', this.settings.stereo);
    else if (word === 'play_unconfirmed') this._stereoDoes('clearProof');
  }

  /** The test of the stereo is over: the stereo put back, unless an alarm sounds on it. */
  _endTest() {
    this._test = null;
    this._tellStereo();
  }

  _answerTest(test, answer) {
    this.results.add(test.id, answer);
    try {
      test.later({ ...answer });
    } catch (err) {
      this._logRarely('answer', `anchor watch: the stereo's test could not be answered (${errorMessage(err)})`);
    }
  }

  /** What is saved: the watch, with the furthest and when it last grew, as a time of day by the system clock, and the settings. */
  _snapshot() {
    const { furthest: f, furthestAt: at } = this.judge;
    const watch = this.record ? {
      ...this.record,
      furthest: f === null ? null : round(f, 2),
      furthestAt: f === null || at === null ? null : Math.round(this._systemTime(at)),
    } : null;
    return { watch, settings: this.settings };
  }

  /** Writes state.json. A failure is shown, and tried again every minute (tick()), until a save works; the watch judges on meanwhile. */
  _save() {
    this._saveTriedAt = this.clock.monoNow();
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
   * Runs a command of Anchor Alarm by Saillogger (executor.js), sent by
   * `who` ({ member, name }, its phone's): the answer, { status: 'applied'
   * or 'refused', reason? }. An answer is kept by the command's id: the
   * same id again gets it again, and runs nothing.
   *
   * `testPhone()` sends a test alarm on the sessions of the phone that sent
   * the command, and returns false, sending nothing, when its extension has
   * none. A test of the stereo is answered once the stereo confirms it, or
   * fails to, through `later(answer)`: until then execute returns null, for
   * its id sent again too.
   */
  execute(command, who = {}, { testPhone = () => false, later = () => {} } = {}) {
    if (!this._started || this._stopped) return refused('busy');
    const id = isObject(command) ? command.id : null;
    if (!isId(id)) return refused('invalid');
    const known = this.results.get(id);
    if (known) return known;
    if (this._test && this._test.id === id) return null;
    const now = this.clock.monoNow();
    const planned = plan(command, {
      now,
      watch: this.record,
      judge: this.judge,
      fixes: this.fixes,
      readings: this.readings,
      settings: this.settings,
      testing: this._test !== null,
      stereo: () => this.stereoWord(),
      zones: () => this.stereoZones(),
      nmea2000: () => this.nmea2000Word(),
    });
    const answer = planned.reason ? refused(planned.reason) : this._apply(planned, whoOf(who), id, now, { testPhone, later });
    if (answer) this.results.add(id, answer);
    this._announce();
    return answer && { ...answer };
  }

  /** Does what a plan says: its answer, or null for a test of the stereo, answered later. */
  _apply(p, who, id, now, { testPhone, later }) {
    let events = [];
    let circle = null; // what a weigh's alarms tell: the watch as it was
    let changed = false; // what is saved changed
    switch (p.type) {
      case 'drop':
        this.record = { watchId: this.newId(), revision: 1, anchor: p.anchor, radius: p.radius };
        this.judge.drop(now, { anchor: p.anchor, radius: p.radius });
        events = this.judge.stereo(now, this._stereoWhy()); // a stereo lost already sounds at once
        this._unreadable = false;
        changed = true;
        break;
      case 'adjust':
        if (!p.changed) break;
        this.record = {
          ...this.record,
          revision: this.record.revision + 1,
          ...(p.anchor ? { anchor: p.anchor } : {}),
          ...(p.radius !== null ? { radius: p.radius } : {}),
        };
        events = this.judge.adjust(now, { anchor: p.anchor, radius: p.radius });
        changed = true;
        break;
      case 'weigh':
        if (!p.changed) break;
        circle = this._circle();
        events = this.judge.weigh(now, who);
        this.record = null;
        changed = true;
        break;
      case 'silence':
        events = this.judge.silence(now, p.targets, who);
        break;
      case 'settings':
        if (!p.changed) break;
        this.settings = p.settings;
        if (p.stereoChanged) this._stereoDoes('clearProof'); // a play confirmed counts at the settings it was confirmed at
        events = this.judge.stereo(now, this._stereoWhy()); // turned off, a stereo lost ends at once
        changed = true;
        break;
      case 'test':
        if (p.channel === 'phone') return testPhone() ? applied() : refused('not_listening');
        if (p.channel === 'nmea2000') {
          this._displaysTestAt = now; // out at the next tick; no display confirms it
          return applied();
        }
        this._test = { id, startedAt: now, confirmedAt: null, later };
        this._tellStereo();
        return null;
      default:
    }
    if (changed) this._save();
    this._alarmEvents(events, circle);
    if (changed && p.stereoChanged) {
      this._checkTest(now);
      this._tellStereo(true);
    }
    return applied();
  }

  /**
   * Stops judging: whatever sounds ends, for `reason`, restart or unpaired;
   * the watch is saved with its furthest, as is one weighed whose save
   * failed, the stereo put back, and the NMEA 2000 displays told that it is
   * over. A test of the stereo still waiting is never answered.
   */
  stop({ reason = 'restart' } = {}) {
    if (this._stopped) return;
    this._stopped = true;
    this._test = null;
    clearInterval(this._interval);
    for (const unsubscribe of this._unsubscribes.splice(0)) {
      try {
        unsubscribe();
      } catch (err) {
        // gone already
      }
    }
    if (this._started && (this.record || this._unsaved)) {
      try {
        this._alarmEvents(this.judge.endAll(this.clock.monoNow(), reason));
        this._save();
      } catch (err) {
        this.debug(`anchor watch: stopping: ${errorMessage(err)}`);
      }
    }
    this._tellStereo();
    try {
      this.nmea2000.stop();
    } catch (err) {
      this.debug(`anchor watch: the NMEA 2000 displays could not be told it stops (${errorMessage(err)})`);
    }
    this._emit('stopping', { reason });
  }

  /** The faults the status line shows. */
  faults() {
    const out = [];
    if (this._unsaved) out.push('unsaved');
    if (this._unreadable) out.push('recovery_needed');
    return out;
  }

  /** The stereo as the state tells it (stereo.js's word); a watch without one, or whose stereo fails, has it missing. */
  stereoWord() {
    if (!this.stereo) return 'stereo_missing';
    try {
      return this.stereo.word(this.settings.stereo);
    } catch (err) {
      return 'stereo_missing';
    }
  }

  /** The NMEA 2000 displays as the state tells them: off in her settings, nmea2000_missing, sending or ready. */
  nmea2000Word() {
    if (!this.settings.nmea2000.on) return 'off';
    if (!this.nmea2000.connected) return 'nmea2000_missing';
    return this.judge.sounding() || this._displaysTestAt !== null ? 'sending' : 'ready';
  }

  /**
   * What the state tells of the stereo beside its word (stereo.js's
   * heardAgo() and proof()): { heardAgo, proof }, ms since it was last
   * heard, and its last confirmed play at her settings, { kind, ago }; each
   * null when not known, as for a watch without a stereo, or whose stereo
   * fails.
   */
  stereoHeard() {
    const out = { heardAgo: null, proof: null };
    if (!this.stereo) return out;
    try {
      if (typeof this.stereo.heardAgo === 'function') out.heardAgo = this.stereo.heardAgo();
      if (typeof this.stereo.proof === 'function') out.proof = this.stereo.proof(this.settings.stereo);
    } catch (err) {
      return { heardAgo: null, proof: null };
    }
    return out;
  }

  /** The stereo's zones to choose from at her settings (stereo.js's zones()), or null; null too for a watch without a stereo, or whose stereo fails. */
  stereoZones() {
    if (!this.stereo || typeof this.stereo.zones !== 'function') return null;
    try {
      return this.stereo.zones(this.settings.stereo);
    } catch (err) {
      return null;
    }
  }

  /** Calls the stereo's `method` (stereo.js) with `args`, if it has one; one that fails is logged, and the watch goes on. */
  _stereoDoes(method, ...args) {
    if (!this.stereo || typeof this.stereo[method] !== 'function') return;
    try {
      this.stereo[method](...args);
    } catch (err) {
      this._logRarely('stereo', `anchor watch stereo: ${errorMessage(err)}`);
    }
  }

  /**
   * Why the stereo cannot sound, as her settings and the network tell
   * (stereo.js's status().why), not an alarm's failure to play: off,
   * stereo_unreachable or stereo_missing, or null; null too for a watch
   * without a stereo, or whose stereo fails.
   */
  _stereoWhy() {
    if (!this.stereo || typeof this.stereo.status !== 'function') return null;
    try {
      return this.stereo.status(this.settings.stereo).why || null;
    } catch (err) {
      return null;
    }
  }

  /** The state message now (state.js), with `phones` the phones that can sound. */
  state({ phones = 0 } = {}) {
    return buildState(this, { phones });
  }

  /** The track message now (state.js): where the boat has been over the last 24 hours. */
  trackMessage() {
    return buildTrack(this);
  }

  /** The nearby message now (state.js): the AIS boats close by, each with where she has lain since she stopped. */
  nearbyMessage() {
    return buildNearby(this);
  }

  /**
   * The watch in brief, for telemetry (uplink/policy.js): null while none is
   * on, else { key, sounding }. The key changes as the watch does: dropped
   * again or adjusted, and as an alarm is raised, silenced, sounds again,
   * clears or ends. Sounding: whether an alarm sounds.
   */
  summary() {
    if (!this.record) return null;
    const incidents = this.judge.incidents(this.clock.monoNow());
    const key = JSON.stringify([
      this.record.watchId, this.record.revision, ...incidents.map((i) => [i.id, i.sounding, i.condition, i.audible]),
    ]);
    return { key, sounding: incidents.some((i) => i.audible) };
  }

  /** Ms since the watch last judged (checkedMono), or since it started, before its first judgement; Infinity before it starts. */
  checkedAgo() {
    const since = this.checkedMono !== null ? this.checkedMono : this.startedMono;
    return since === null ? Infinity : this.clock.monoNow() - since;
  }

  /** What the status line needs. */
  statusSnapshot() {
    return { armed: this.armed, state: this.judge.state(), faults: this.faults() };
  }
}

module.exports = { Watch, ANCHOR_DIR, TICK_MS, TEST_CONFIRM_MS, TEST_PLAY_MS, WATCH_STUCK_MS };
