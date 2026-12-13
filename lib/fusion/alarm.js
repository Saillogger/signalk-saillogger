/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * An alarm on a Fusion stereo: a sound file played on its UPnP renderer,
 * with its power, mute and zone volumes set over NMEA 2000. It counts as
 * playing once the stereo reports it playing (confirms()), plays again
 * until stopped, and then puts the stereo back as it found it. sound()'s
 * options add holds, a standby callback and records of what to put back,
 * for putBack().
 *
 *   const fusion = new FusionAlarm(app, { log });
 *   const alarm = fusion.sound({ file: 'anchor', volume: 12, onState });
 *   ...
 *   await alarm.stop(); // resolves once the stereo is restored
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { Clock } = require('../clock');
const { FusionBus, deviceInfo, deviceIds, findDevice, n2kDevices, stereoKey, fusionPlayers, ZONES, MAX_VOLUME } = require('./stereo');
const { Upnp, didl, sameUdn } = require('./upnp');
const { MediaServer, mimeType, localAddressFor, MAX_FILE_BYTES } = require('./media-server');

const SOUNDS = path.join(__dirname, '..', '..', 'sounds');
const BUILT_IN = new Map([
  ['anchor', { file: path.join(SOUNDS, 'anchor-alarm.mp3'), title: 'Anchor Alarm' }],
]);

const DEFAULT_VOLUME = 12;
const MAX_TITLE = 48;
// Playing: the progress reported since Play, since it last went back,
// starts below START_S and advances by ADVANCE_S or more.
const START_S = 3;
const ADVANCE_S = 1.5;
const ZONE_VOLUMES = Array.from({ length: ZONES }, (_, z) => `volumes${z}`); // as Stereo.reportedSince() takes them
const HOLD_MS = 60 * 1000; // with holds: how long a change at the stereo is held
const FLOOR = 1; // with holds: the lowest level for a zone the alarm raises
const STANDBY = 'standby';

const TIMING = {
  findMs: 5000, // for a stereo to report on NMEA 2000
  statusMs: 2000, // for a stereo's answer to a status request
  powerOnMs: 30000, // for it to report power on
  pollMs: 1000, // between status requests while it powers on
  confirmMs: 10000, // from Play, for the stereo to report the alarm playing
  stallMs: 5000, // with the progress not advancing, once playing
  retryMs: [2000, 2000, 5000, 10000, 20000, 30000], // after each failed attempt in a row
  restoreMs: 2000, // for the stereo to report each restored setting
  afterPlayMs: 3000, // from the latest Play to putting the source back
  relevelMs: 300, // from a Play switching the stereo to UPnP to setting the zone levels again
  holdMs: HOLD_MS,
  settleMs: 1500, // from the alarm's command, its power-on, Play or a switch to UPnP: how long a report may still be the stereo's answer
};

// Why the alarm was lost, once it played.
const ENDED = Object.freeze({ reason: 'the alarm ended', code: null });

// On each Signal K server, one alarm sounding at a time, and one put-back.
const sounding = new WeakMap(); // app -> Alarm
const puttingBack = new WeakMap(); // app -> Alarm

/** Whether a Signal K server takes NMEA 2000 output keyed by canboat field ids: 2.15 and later. */
function takesFieldIds(app) {
  const version = app && app.config ? app.config.version : undefined;
  const m = typeof version === 'string' ? /^(\d+)\.(\d+)\./.exec(version.trim()) : null;
  if (!m) return true; // not known: assumed current
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > 2 || (major === 2 && minor >= 15);
}

function sameText(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.trim() !== '' && a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** The text without control characters, at most `max` characters (code points) long. */
function cleanText(value, max = MAX_TITLE) {
  // eslint-disable-next-line no-control-regex
  const text = value === null || value === undefined ? '' : String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return Array.from(text).slice(0, max).join('').trim();
}

/** An Error with a code for the alarm's status. */
function failure(message, code) {
  return Object.assign(new Error(message), { code });
}

/** A stereo to use: an NMEA 2000 address (0 to 253), a unit name, or null; throws for a bad address. */
function checkStereo(stereo) {
  if (typeof stereo === 'number' && !(Number.isInteger(stereo) && stereo >= 0 && stereo <= 253)) {
    throw new Error(`stereo: ${stereo} is not an NMEA 2000 address from 0 to 253`);
  }
  return stereo;
}

/** The level for each zone (null: left as it is), from one level or one per zone. */
function alarmLevels(volume) {
  const list = Array.isArray(volume) ? volume : new Array(ZONES).fill(volume);
  if (list.length > ZONES) throw new Error(`volume: ${ZONES} zones at most`);
  const levels = [];
  for (let z = 0; z < ZONES; z++) {
    const v = list[z];
    if (v === null || v === undefined) {
      levels.push(null);
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      levels.push(Math.max(0, Math.min(MAX_VOLUME, Math.round(v))));
    } else {
      throw new Error(`volume: ${v} is not a level from 0 to ${MAX_VOLUME}`);
    }
  }
  return levels;
}

/** The sound file to play: a built-in name or a path; { file, mime, title }, or throws. */
function soundFile(file) {
  if (typeof file !== 'string' || !file.trim()) throw new Error('no sound file given');
  const builtIn = BUILT_IN.get(file);
  const resolved = builtIn ? builtIn.file : path.resolve(file);
  const mime = mimeType(resolved);
  if (!mime) throw new Error(`cannot play ${path.extname(resolved) || 'a file without an extension'}: .mp3, .wav, .m4a or .aac only`);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    throw new Error(`no sound file at ${resolved}`);
  }
  if (!stat.isFile()) throw new Error(`${resolved} is not a file`);
  if (stat.size > MAX_FILE_BYTES) throw new Error(`${resolved} is too large`);
  return { file: resolved, mime, title: builtIn ? builtIn.title : null };
}

/** A zone's alarm level within the zone's limit, or null for a zone left as it is. */
function zoneLevel(stereo, zone, level) {
  if (level === null || level === undefined) return null;
  const limit = stereo.limits[zone];
  return limit === null ? level : Math.min(level, limit);
}

/**
 * Whether the stereo's reports confirm an attempt: it is not reported off;
 * its current source is its UPnP source, unmuted (or muted, with `muted`);
 * if the alarm raises any zone above 0, one of those zones reports above 0
 * (with `raised`, there is such a zone, and its report is from since
 * evidence.levelsSince, else evidence.since); that source's title, reported
 * since the attempt began, is the attempt's; and its progress, reported
 * since Play, since it last went back, starts below START_S and has
 * advanced by ADVANCE_S or more.
 *
 * @param {object} evidence  { since, levelsSince, titles: Map(source id -> title), samples: [{ sourceId, value }] }
 * @param {Array} levels  the alarm's level for each zone (null: left as it is)
 */
function confirms(stereo, title, evidence, levels = [], { muted = false, raised: needRaised = false } = {}) {
  if (stereo.power === false) return false;
  const upnp = stereo.upnpSource();
  if (upnp === null || stereo.source !== upnp) return false;
  if (stereo.mute !== false && !(muted && stereo.mute === true)) return false;
  const raised = [];
  levels.forEach((level, zone) => {
    if (zoneLevel(stereo, zone, level) > 0) raised.push(zone);
  });
  if (needRaised) {
    const since = evidence.levelsSince ?? evidence.since ?? -Infinity;
    if (!raised.some((zone) => stereo.volumes[zone] > 0 && stereo.reportedSince(since, ZONE_VOLUMES[zone]))) return false;
  } else if (raised.length && !raised.some((zone) => stereo.volumes[zone] > 0)) {
    return false;
  }
  if (!sameText(evidence.titles.get(upnp), title)) return false;
  const progress = evidence.samples.filter((s) => s.sourceId === upnp).map((s) => s.value);
  let start = 0;
  for (let i = 1; i < progress.length; i++) if (progress[i] < progress[i - 1]) start = i;
  return progress.length > start + 1 && progress[start] < START_S && progress[progress.length - 1] - progress[start] >= ADVANCE_S;
}

/**
 * Whether a record is the one of the stereo at an address, as Signal K lists
 * it: the device findDevice() finds with the record's CAN NAME or serial
 * number, where the record has one; a record with neither, by its address,
 * for a stereo Signal K knows neither of.
 */
function recordIsFor(app, record, address, providerId = null) {
  if (record.stereo.canName || record.stereo.serial) {
    const device = findDevice(n2kDevices(app), record.stereo);
    return device !== null && device.address === address;
  }
  const ids = deviceIds(deviceInfo(app, address, providerId));
  return record.stereo.address === address && ids.canName === null && ids.serial === null;
}

class FusionAlarm {
  /**
   * @param {object} app  the Signal K server
   * @param {string} udn  the renderer to play on, instead of pairing one for each stereo
   * @param {number|string} stereo  the stereo's NMEA 2000 address (0 to 253) or unit name, needed with several
   * @param {object} upnp  Upnp options: search targets and timeouts
   * @param {object} timing  any of TIMING
   * @param {object} timers  { setTimeout, clearTimeout }
   */
  constructor(app, { log = () => {}, clock = new Clock(), udn = null, stereo = null, upnp = {}, timing = {}, timers = null } = {}) {
    if (!takesFieldIds(app)) throw new Error(`Fusion alarms need Signal K 2.15 or later, not ${app.config.version}`);
    this.app = app;
    this.log = log;
    this.clock = clock;
    this._udn = udn; // the renderer given
    this._udns = new Map(); // stereoKey() -> the renderer an alarm was confirmed on with that stereo
    this._learned = null; // the latest of those
    this.stereo = checkStereo(stereo);
    this.timing = { ...TIMING, ...timing };
    this.timers = timers || { setTimeout, clearTimeout };
    this.bus = new FusionBus({ app, clock, log });
    this.upnp = upnp instanceof Upnp ? upnp : new Upnp({ log, ...upnp });
    this._alarm = null; // the one running, sounding or putting back
  }

  /** The renderer given, else the one an alarm was last confirmed on. */
  get udn() {
    return this._udn || this._learned;
  }

  /** The renderer to play on with a stereo: the one given, else the one an alarm was confirmed on with it, else null. */
  udnFor(stereo) {
    return this._udn || this._udns.get(this._keyOf(stereo)) || null;
  }

  /** Keeps the renderer an alarm was confirmed on with a stereo, unless one is given or kept for it: whether it was kept. */
  learnUdn(stereo, udn) {
    const key = this._keyOf(stereo);
    if (this._udn || this._udns.has(key)) return false;
    this._udns.set(key, udn);
    this._learned = udn;
    return true;
  }

  /** stereoKey() of a stereo, with the unit name it reports, else the one Signal K lists. */
  _keyOf(stereo) {
    const info = deviceInfo(this.app, stereo.address, stereo.providerId) || {};
    return stereoKey(this.app, stereo.address, stereo.providerId, stereo.name || info.installationDescription2 || null);
  }

  /**
   * Starts sounding an alarm: the Alarm, already running. Throws for a file
   * that cannot be played, a bad volume, or while another alarm sounds or a
   * stereo is put back.
   *
   * @param {string} file  'anchor', or the path of an .mp3, .wav, .m4a or .aac file; a sound
   *   plays for 5 s or more
   * @param {string} title  shown on the stereo (numbered from the second attempt)
   * @param {number|Array} volume  0 to 24 for every zone, or one per zone (null leaves a zone as it is)
   * @param {number} fallback  a level for every zone the stereo reports, when none of the zones `volume`
   *   raises can sound; with it, a zone raised must report above 0 for the alarm to count as playing
   * @param {function} onState  (status) on every change of state; by 'stopped', another alarm can sound
   * @param {number|string} stereo  in place of the FusionAlarm's
   * @param {boolean} holds  a zone or the mute changed at the stereo is left as it was set for holdMs
   * @param {function} onStandby  () once the alarm played, the stereo put in standby: true when that
   *   silenced the alarm, which then leaves it in standby until stopped; else the stereo is woken
   * @param {function} onRecord  (record) before each change to what it set, and before a new renderer
   * @param {Array} snapshots  records of earlier alarms, not all put back: this one starts from the
   *   record of the stereo it finds
   */
  sound({
    file, title = null, artist = null, album = null, volume = DEFAULT_VOLUME, onState = null,
    stereo, holds = false, onStandby = null, onRecord = null, snapshots = [], fallback = null,
  } = {}) {
    if (sounding.has(this.app)) throw new Error('a Fusion alarm is already sounding');
    if (puttingBack.has(this.app)) throw new Error('a Fusion stereo is being put back');
    const sound = soundFile(file);
    const levels = alarmLevels(volume);
    const spare = fallback === null || fallback === undefined ? null : alarmLevels(fallback)[0];
    return this._start({
      ...sound,
      title: cleanText(title) || sound.title || 'Alarm',
      artist: cleanText(artist, 128) || null,
      album: cleanText(album, 128) || null,
      levels,
      onState,
      stereo: stereo === undefined ? this.stereo : checkStereo(stereo),
      holds,
      onStandby,
      onRecord,
      snapshots: Array.isArray(snapshots) ? snapshots.filter(Boolean) : [],
      fallback: spare,
    });
  }

  /**
   * Puts back, without sounding, what a record of an earlier alarm says it
   * changed, where the stereo still holds what that alarm set: an Alarm
   * whose final status says what is back and what waits for the stereo to
   * be on (`pending`). Throws while an alarm sounds or another stereo is put
   * back.
   */
  putBack(record, { stereo, onState = null } = {}) {
    if (sounding.has(this.app)) throw new Error('a Fusion alarm is already sounding');
    if (puttingBack.has(this.app)) throw new Error('a Fusion stereo is already being put back');
    return this._start({
      file: null,
      mime: null,
      title: cleanText(record.title) || 'Alarm',
      artist: null,
      album: null,
      levels: new Array(ZONES).fill(null),
      onState,
      stereo: stereo === undefined ? this.stereo : checkStereo(stereo),
      snapshot: record,
      putBack: true,
    });
  }

  _start(options) {
    this.bus.attach();
    const slot = options.putBack ? puttingBack : sounding;
    const alarm = new Alarm(this, {
      ...options,
      // called before 'stopped' is reported
      release: () => {
        if (slot.get(this.app) === alarm) slot.delete(this.app);
        if (this._alarm === alarm) {
          this._alarm = null;
          this.bus.detach();
        }
      },
    });
    slot.set(this.app, alarm);
    this._alarm = alarm;
    return alarm;
  }

  /** The alarm sounding or putting a stereo back, or null. */
  get alarm() {
    return this._alarm;
  }

  /** Stops the alarm: resolves once the stereo is restored and, unless another alarm runs by then, nothing listens. */
  async close() {
    if (this._alarm) await this._alarm.stop();
    if (!this._alarm) this.bus.detach();
  }
}

class Alarm {
  constructor(fusion, {
    file, mime, title, artist, album, levels, onState, release = () => {},
    stereo = null, holds = false, onStandby = null, onRecord = null, snapshot = null, snapshots = [], fallback = null, putBack = false,
  }) {
    this._fusion = fusion;
    this._bus = fusion.bus;
    this._upnp = fusion.upnp;
    this._timing = fusion.timing;
    this._timers = fusion.timers;
    this._file = file;
    this._mime = mime;
    this._title = title;
    this._artist = artist;
    this._album = album;
    this._chosen = levels; // the level asked for each zone
    this._levels = [...levels]; // the level for each zone in the latest attempt
    this._onState = typeof onState === 'function' ? onState : null;
    this._release = release;
    this._want = stereo; // the stereo to use: an address, a unit name, or null for the only one
    this._holds = Boolean(holds);
    this._onStandby = typeof onStandby === 'function' ? onStandby : null;
    this._onRecord = typeof onRecord === 'function' ? onRecord : null;
    this._snapshots = snapshots; // the records to start from
    this._fallback = fallback; // the level for every zone reported, when no zone raised can sound
    this.seededFrom = null; // the record, of those, it started from
    this._putBack = Boolean(putBack); // only putting a record back
    // The stereo's CAN NAME and serial number: the record's put back, else
    // those Signal K lists as the alarm finds the stereo (_findStereo()).
    this._ids = snapshot ? { canName: snapshot.stereo.canName, serial: snapshot.stereo.serial } : null;
    this._stopping = false;
    this._wakers = new Set();
    this._stereo = null;
    this._reportsFrom = -Infinity; // monotonic ms from which the stereo's reports are taken: since it was asked, to find it
    this._snapshot = null; // the stereo before the alarm: { power, mute, source, volumes }
    this._changed = { mute: false, volumes: new Set(), played: false, poweredOn: false };
    this._set = { power: null, mute: null, source: null, volumes: new Array(ZONES).fill(null) }; // the values the alarm set
    this._atStereo = { mute: undefined, volumes: new Map() }; // set at the stereo since the alarm's latest command of each, until it stops
    this._leftOutLogged = ''; // the zones last logged as left out
    this._played = new Map(); // udn -> the renderer last played on with it, until stopped
    this._server = null;
    this._number = 0; // of the latest title
    this._avoid = []; // a renderer location that just failed
    this._playAt = null; // monotonic ms of the latest Play
    this._asked = null; // { at, addresses }: the stereos asked for their status, to find one
    this._confirmedAt = null; // monotonic ms of the latest confirmation
    this._powerAt = null; // monotonic ms of the alarm's latest power command
    this._standbyAsked = false; // onStandby called since the latest confirmation
    this._resounded = false; // resound() called while waiting in standby
    this._zoneHolds = new Map(); // zone -> { level, timer }: left at the level set at the stereo
    this._muteHold = null; // { timer }: left muted
    this._sent = new Map(); // 'mute' or 'volumesN' -> { value, until, answered }: the alarm's latest command of each
    this._ownUntil = -Infinity; // monotonic ms until which a change reported may be the stereo's own, as it turns on or switches source
    this._relevel = null; // { at, levels: [[zone, level]] }: the zone levels set again after a switch to UPnP, until reported
    this._checks = new Set(); // the predicates waited for
    this._unwatchCrew = null;
    this._status = {
      state: 'starting', // playing (not yet confirmed), confirmed, retrying, stopping, stopped
      reason: null,
      code: null,
      attempts: 0,
      title: null,
      renderer: null,
      restored: null,
      unrestored: [],
      pending: [],
      fallback: false,
    };
    if (snapshot) this._seed(snapshot);
    this.finished = this._run();
  }

  get state() {
    return this._status.state;
  }

  /**
   * { state, reason, code, attempts, title, stereo: { address, name },
   * renderer: { udn, location }, restored, unrestored, pending, muted,
   * held: { mute, zones }, zones (raised, from 0), fallback }
   */
  status() {
    const stereo = this._stereo;
    const zones = [];
    this._levels.forEach((level, zone) => {
      if ((stereo ? zoneLevel(stereo, zone, level) : level) > 0) zones.push(zone);
    });
    return {
      ...this._status,
      stereo: stereo ? { address: stereo.address, name: stereo.name } : null,
      renderer: this._status.renderer ? { ...this._status.renderer } : null,
      unrestored: [...this._status.unrestored],
      pending: [...this._status.pending],
      muted: stereo ? stereo.mute : null,
      held: { mute: this._muteHold !== null, zones: [...this._zoneHolds.keys()].sort((a, b) => a - b) },
      zones,
    };
  }

  /**
   * What to put back, as onRecord is given it: the stereo (its address and
   * name as Signal K lists it, and its CAN NAME and serial number, _ids),
   * the renderers played on, the stereo before the alarm, what the alarm
   * changed and the values it set.
   */
  record() {
    const stereo = this._stereo;
    const info = stereo ? deviceInfo(this._fusion.app, stereo.address, stereo.providerId) || {} : {};
    const before = this._snapshot;
    return {
      v: 1,
      stereo: stereo ? {
        address: stereo.address,
        name: stereo.name || (typeof info.installationDescription2 === 'string' ? info.installationDescription2 : null),
        canName: this._ids.canName,
        serial: this._ids.serial,
      } : null,
      renderers: [...this._played.values()].map((r) => ({ udn: r.udn, location: r.location })),
      before: before ? { power: before.power, mute: before.mute, source: before.source, volumes: [...before.volumes] } : null,
      changed: {
        poweredOn: this._changed.poweredOn,
        played: this._changed.played,
        mute: this._changed.mute,
        volumes: [...this._changed.volumes].sort((a, b) => a - b),
      },
      set: { power: this._set.power, mute: this._set.mute, source: this._set.source, volumes: [...this._set.volumes] },
      title: this._title,
    };
  }

  /**
   * Sounds the alarm again: the holds over, and once it has played, its
   * levels set again, unmuted; a stereo left in standby is woken.
   */
  resound() {
    if (this._stopping || this._putBack) return;
    this._clearHolds();
    this._resounded = true;
    for (const check of [...this._checks]) check();
    const stereo = this._stereo;
    if (!stereo || this._confirmedAt === null || stereo.power !== true) return;
    this._guarded('setting the levels again', () => {
      this._log('sounding again: the levels set again');
      this._applyLevels(stereo);
    });
  }

  /** Stops the alarm: resolves with the final status once the stereo is restored. */
  stop() {
    if (!this._stopping) {
      this._stopping = true;
      for (const wake of [...this._wakers]) wake();
    }
    return this.finished.then(() => this.status());
  }

  _log(message) {
    this._fusion.log(`Fusion: ${message}`);
  }

  _setState(state, reason = null, code = null) {
    if (this._status.state === state && this._status.reason === reason && this._status.code === code) return;
    this._status.state = state;
    this._status.reason = reason;
    this._status.code = code;
    if (!this._onState) return;
    const failed = (err) => this._log(`onState: ${err && err.message ? err.message : err}`);
    try {
      const result = this._onState(this.status());
      if (result && typeof result.then === 'function') result.then(null, failed);
    } catch (err) {
      failed(err);
    }
  }

  _now() {
    return this._fusion.clock.monoNow();
  }

  /** Starts from a record of an earlier alarm: the stereo as it was before it, what it changed and set. */
  _seed(record) {
    const { before, changed, set } = record;
    this._snapshot = { power: before.power, mute: before.mute, source: before.source, volumes: [...before.volumes] };
    this._changed = {
      poweredOn: changed.poweredOn === true,
      played: changed.played === true,
      mute: changed.mute === true,
      volumes: new Set(changed.volumes),
    };
    this._set = { power: set.power, mute: set.mute, source: set.source, volumes: [...set.volumes] };
  }

  /** Starts from the record, of those given, of the stereo found, if there is one. */
  _seedFrom(stereo) {
    const match = this._snapshots.find((record) => recordIsFor(this._fusion.app, record, stereo.address, stereo.providerId));
    if (!match) return;
    this._seed(match);
    this.seededFrom = match;
    this._log(`before the alarm, as an earlier alarm left it: ${JSON.stringify(this._snapshot)}`);
  }

  /** Gives onRecord what to put back, before a change to what the alarm set or a new renderer. */
  _beforeChange() {
    if (!this._onRecord) return;
    try {
      this._onRecord(this.record());
    } catch (err) {
      this._log(`onRecord: ${err.message}`);
    }
  }

  /**
   * Resolves with predicate()'s first truthy value, checked now and after
   * each status message, or with null after ms, or as soon as the alarm
   * stops (unless the wait is part of stopping).
   */
  _until(predicate, ms, { stoppable = true } = {}) {
    return new Promise((resolve) => {
      let finished = false;
      let timer = null;
      let unwatch = () => {};
      const finish = (value) => {
        if (finished) return;
        finished = true;
        this._timers.clearTimeout(timer);
        unwatch();
        this._wakers.delete(wake);
        this._checks.delete(check);
        resolve(value);
      };
      const wake = () => finish(null);
      const check = () => {
        let value = null;
        try {
          value = predicate();
        } catch (err) {
          this._log(err.message);
        }
        if (value) finish(value);
      };
      this._checks.add(check);
      if (stoppable) {
        if (this._stopping) {
          finish(null);
          return;
        }
        this._wakers.add(wake);
      }
      unwatch = this._bus.watch(check);
      timer = this._timers.setTimeout(() => finish(null), Math.max(0, ms));
      check();
    });
  }

  async _run() {
    if (this._putBack) {
      await this._runPutBack();
      return;
    }
    try {
      let failures = 0;
      while (!this._stopping) {
        if (this._inStandby() && (await this._standby())) break;
        let result;
        try {
          result = await this._attempt();
        } catch (err) {
          result = { reason: err.message, code: err.code || null };
        }
        if (this._stopping) break;
        if (result.confirmed) {
          failures = 0;
          this._avoid = [];
          const lost = await this._guard(result);
          if (lost === null) break;
          if (this._inStandby()) continue;
          this._log(`${lost.reason}: playing it again`);
          this._setState('retrying', lost.reason, lost.code);
          continue;
        }
        if (result.standby || this._inStandby()) continue;
        if (result.location) this._avoid = [result.location];
        const delay = this._timing.retryMs[Math.min(failures, this._timing.retryMs.length - 1)];
        failures += 1;
        this._log(`${result.reason}; trying again in ${(delay / 1000).toFixed(1)} s`);
        this._setState('retrying', result.reason, result.code);
        await this._until(() => this._inStandby(), delay);
      }
    } catch (err) {
      this._log(err.message);
    }
    this._endHolds();
    this._setState('stopping');
    try {
      await this._restore();
    } catch (err) {
      this._status.restored = false;
      this._log(`restoring: ${err.message}`);
    }
    if (this._server) await this._server.close().catch(() => {});
    this._release();
    this._setState('stopped');
  }

  /** Whether the stereo is off, with the alarm confirmed (on) since its own latest power command. */
  _crewStandby() {
    const stereo = this._stereo;
    return stereo !== null && stereo.power === false && this._confirmedAt !== null &&
      (this._powerAt === null || this._confirmedAt > this._powerAt);
  }

  /** Whether the stereo off is for onStandby: not called since the latest confirmation. */
  _inStandby() {
    return this._onStandby !== null && !this._standbyAsked && this._crewStandby();
  }

  /**
   * The stereo put in standby once the alarm played: whether onStandby
   * silenced the alarm, which then leaves the stereo in standby until it
   * stops (true), the stereo is turned on again or the alarm sounds again.
   */
  async _standby() {
    const stereo = this._stereo;
    this._standbyAsked = true;
    this._resounded = false;
    this._log('the stereo was put in standby');
    this._setState('retrying', 'the stereo was put in standby', STANDBY);
    let silenced = false;
    try {
      silenced = this._onStandby() === true;
    } catch (err) {
      this._log(`onStandby: ${err.message}`);
    }
    if (!silenced) return false;
    while (!this._stopping && !this._resounded && stereo.power === false) {
      await this._until(() => stereo.power !== false || this._resounded, this._timing.holdMs);
    }
    return this._stopping;
  }

  /**
   * One attempt: { confirmed, title, progress } once the stereo confirms it;
   * { standby } once the stereo is off as _crewStandby() takes it; otherwise
   * { reason, code, location }.
   */
  async _attempt() {
    const stereo = await this._findStereo();
    if (!this._snapshot) this._seedFrom(stereo);
    if (!this._snapshot) await this._takeSnapshot(stereo);
    if (this._stopping) return {};
    this._watchCrew(stereo);
    if (this._inStandby()) return { standby: true };
    if (stereo.power !== true) await this._powerOn(stereo);
    if (this._stopping) return {};
    await this._chooseZones(stereo);
    if (this._stopping) return {};

    const info = deviceInfo(this._fusion.app, stereo.address, stereo.providerId) || {};
    const found = await this._upnp.find({
      udn: this._fusion.udnFor(stereo),
      serial: info.modelSerialCode ?? null,
      name: stereo.name || info.installationDescription2 || null,
      avoid: this._avoid,
    });
    if (this._stopping) return {};
    if (found.error) return { reason: found.error, code: found.code || 'renderer_missing', location: found.location || null };
    const renderer = found.renderer;
    await this._stopOthers(renderer);
    if (this._stopping) return {};
    this._status.renderer = { udn: renderer.udn, location: renderer.location };
    const url = await this._serve(renderer);
    if (this._stopping) return {};

    const title = this._nextTitle(stereo);
    // The alarm's levels: before the first Play, and after each later one;
    // and the zone levels again relevelMs after each switch to the UPnP
    // source since Play (_relevelAt()). A zone counts as raised by its
    // volume reported since Play and since the latest of those switches.
    const leveled = this._changed.mute; // by an earlier attempt
    const evidence = { since: this._now(), levelsSince: null, titles: new Map(), samples: [] };
    let sincePlay = false;
    let last = null; // the stereo's source as last reported, since Play
    let relevel = null; // the timer, after a switch to UPnP
    const unwatch = this._bus.watch((s, kind, sourceId) => {
      if (s !== stereo) return;
      if (kind === 'source' && sincePlay && !this._stopping) {
        const upnp = s.upnpSource();
        if (upnp !== null && s.source === upnp && last !== upnp) {
          evidence.levelsSince = this._now();
          this._expectOwn();
          this._timers.clearTimeout(relevel);
          relevel = this._timers.setTimeout(() => this._relevelAt(s, upnp), this._timing.relevelMs);
        }
        last = s.source;
      }
      if (sourceId === null) return;
      if (kind === 'title') evidence.titles.set(sourceId, s.track(sourceId).title);
      else if (kind === 'progress' && sincePlay) evidence.samples.push({ sourceId, value: s.track(sourceId).progress });
    });
    try {
      await this._upnp.stop(renderer).catch((err) => this._log(`before playing: ${err.message}`));
      if (this._stopping) return {};
      const fresh = !this._changed.played || !this._played.has(renderer.udn);
      this._changed.played = true;
      this._played.set(renderer.udn, renderer);
      if (this._set.source === null) this._set.source = stereo.upnpSource();
      if (fresh) this._beforeChange();
      await this._upnp.setUri(renderer, url, didl({ title, artist: this._artist, album: this._album, url, mime: this._mime }));
      if (this._stopping) return {};
      if (!leveled) this._applyLevels(stereo);
      last = stereo.source;
      sincePlay = true;
      this._playAt = this._now();
      evidence.levelsSince = this._playAt;
      this._expectOwn();
      await this._upnp.play(renderer);
      if (this._stopping) return {};
      if (leveled) this._applyLevels(stereo);
      stereo.requestStatus();
      this._status.attempts += 1;
      this._status.title = title;
      this._log(`playing "${title}" on ${renderer.location}, renderer ${renderer.udn} (${found.by})`);
      this._setState('playing');
      const confirmed = await this._until(
        () => (this._inStandby() ? STANDBY : confirms(stereo, title, evidence, this._levels, {
          muted: this._muteHold !== null,
          raised: this._fallback !== null,
        })),
        this._timing.confirmMs,
      );
      if (this._stopping) return {};
      if (confirmed === STANDBY) return { standby: true };
      if (!confirmed) return { reason: 'the stereo did not report the alarm playing', code: 'play_unconfirmed', location: renderer.location };
      this._log(`"${title}" confirmed ${((this._now() - this._playAt) / 1000).toFixed(1)} s after Play`);
      this._confirmedAt = this._now();
      this._standbyAsked = false;
      this._set.source = stereo.upnpSource();
      if (this._fusion.learnUdn(stereo, renderer.udn)) {
        this._log(`paired with renderer ${renderer.udn} (${renderer.friendlyName || 'no name'}), by ${found.by}`);
      }
      this._setState('confirmed');
      const upnp = stereo.upnpSource();
      const own = evidence.samples.filter((p) => p.sourceId === upnp);
      return { confirmed: true, stereo, title, progress: own[own.length - 1].value };
    } catch (err) {
      return { reason: `UPnP ${err.message}`, code: 'play_unconfirmed', location: renderer.location };
    } finally {
      this._timers.clearTimeout(relevel);
      unwatch();
    }
  }

  /**
   * relevelMs after a switch to UPnP, unless the stereo has left it: the
   * zone levels set again, and the stereo asked for its status.
   */
  _relevelAt(stereo, upnp) {
    if (this._stopping || stereo.power === false || stereo.source !== upnp) return;
    this._guarded('setting the zone levels again', () => {
      this._log('setting the zone levels again');
      const levels = this._setLevels(stereo);
      if (levels.length) this._relevel = { at: this._now(), levels };
      stereo.requestStatus();
    });
  }

  /**
   * The stereo to use, among those reporting since asked: the one wanted
   * (by address, or by unit name as it reports it or Signal K lists it),
   * else the only one. The players Signal K lists and those heard before, or
   * the one wanted by address, are asked for their status; unless one is
   * wanted by address, all of them get to answer before one is taken as
   * the one named or the only one, and with none to ask, the whole of findMs
   * passes.
   */
  async _findStereo() {
    if (this._stereo) return this._stereo;
    const app = this._fusion.app;
    const configured = this._want;
    const want = typeof configured === 'string' ? configured.trim() || null : configured;
    const addresses = typeof want === 'number' ? [want]
      : [...new Set([...fusionPlayers(app), ...this._bus.stereos.map((s) => s.address)])];
    const since = this._now();
    const heard = (s) => s.seenAt !== null && s.seenAt >= since;
    const named = (s) => sameText(s.name, want) || sameText((deviceInfo(app, s.address, s.providerId) || {}).installationDescription2, want);
    const pick = () => {
      const now = this._bus.stereos.filter(heard);
      if (typeof want === 'number') return now.find((s) => s.address === want) || null;
      const hits = typeof want === 'string' ? now.filter(named) : now;
      return hits.length > 1 ? 'several' : hits[0] || null;
    };
    this._asked = { at: since, addresses: new Set(addresses) };
    for (const address of addresses) this._bus.stereo(address).requestStatus();
    const answered = () => addresses.length > 0 && addresses.every((a) => heard(this._bus.stereo(a)));
    let found = await this._until(() => {
      const p = pick();
      return p && (typeof want === 'number' || p === 'several' || answered()) ? p : null;
    }, this._timing.findMs);
    if (!found && !this._stopping) found = pick();
    if (this._stopping) throw new Error('stopped');
    if (found === 'several') {
      throw failure(want === null ? 'several Fusion stereos on NMEA 2000, and none chosen' : `several Fusion stereos named ${want} on NMEA 2000`, 'stereo_ambiguous');
    }
    if (!found) throw failure(want === null ? 'no Fusion stereo on NMEA 2000' : `no Fusion stereo ${want} on NMEA 2000`, 'stereo_missing');
    this._stereo = found;
    if (!this._ids) this._ids = deviceIds(deviceInfo(app, found.address, found.providerId));
    this._reportsFrom = since;
    this._log(`stereo at NMEA 2000 address ${found.address}${found.name ? ` (${found.name})` : ''}`);
    return found;
  }

  /** Power, mute, source and zone volumes as reported since a monotonic time; null where not reported. */
  _reported(stereo, since) {
    const fresh = (kind, value) => (stereo.reportedSince(since, kind) ? value : null);
    return {
      power: fresh('power', stereo.power),
      mute: fresh('mute', stereo.mute),
      source: fresh('source', stereo.source),
      volumes: stereo.volumes.map((v, z) => fresh(ZONE_VOLUMES[z], v)),
    };
  }

  // A status answer that a snapshot can take: power and, once on, mute,
  // source and volumes, all reported since a monotonic time.
  _complete(stereo, since) {
    if (!stereo.reportedSince(since, 'power')) return false;
    return stereo.power === false || stereo.reportedSince(since, 'mute', 'source', 'volumes');
  }

  /** What the alarm changes, as the stereo reports it before any change. */
  async _takeSnapshot(stereo) {
    // The answer to the status request that found it, if it was asked, will do.
    const asked = this._asked;
    let since = asked && asked.addresses.has(stereo.address) ? asked.at : null;
    for (let i = 0; i < 2 && !this._stopping; i++) {
      if (since === null || i > 0) {
        if (since === null) since = this._now();
        stereo.requestStatus();
      }
      if (await this._until(() => this._complete(stereo, since), this._timing.statusMs)) break;
    }
    if (this._stopping) return;
    this._snapshot = this._reported(stereo, since);
    this._log(`before the alarm: ${JSON.stringify(this._snapshot)}`);
  }

  async _powerOn(stereo) {
    this._log('turning the stereo on');
    const first = !this._changed.poweredOn;
    this._changed.poweredOn = true;
    this._set.power = true;
    if (first) this._beforeChange();
    this._powerAt = this._now();
    this._expectOwn();
    stereo.setPower(true);
    const deadline = this._now() + this._timing.powerOnMs;
    while (!this._stopping && stereo.power !== true && this._now() < deadline) {
      stereo.requestStatus();
      await this._until(() => stereo.power === true, Math.min(this._timing.pollMs, deadline - this._now()));
    }
    if (this._stopping) return;
    if (stereo.power !== true) throw failure('the stereo did not turn on', 'power_timeout');
    this._expectOwn();
    // The settings missing from the snapshot, as reported once on, until the alarm changes anything (levels or Play).
    const snapshot = this._snapshot;
    const untouched = !this._changed.mute && !this._changed.played;
    if (untouched && (snapshot.mute === null || snapshot.source === null || snapshot.volumes.includes(null))) {
      const since = this._now();
      stereo.requestStatus();
      await this._until(() => this._complete(stereo, since), this._timing.statusMs);
      const now = this._reported(stereo, since);
      if (snapshot.mute === null) snapshot.mute = now.mute;
      if (snapshot.source === null) snapshot.source = now.source;
      snapshot.volumes = snapshot.volumes.map((v, z) => (v === null ? now.volumes[z] : v));
      this._log(`before the alarm, once on: ${JSON.stringify(snapshot)}`);
    }
  }

  /**
   * Each attempt's levels, from the stereo's reports since it was found:
   * the levels asked for, but for the zones the latest volumes reported
   * leave out that the alarm has not set (left as they are). With a
   * fallback level, when none of those zones can sound (not reported, or
   * limited to 0), the stereo is asked for its status first; then, if none
   * can still, every zone it reports is raised to the fallback level
   * instead. Throws when no zone can sound. The snapshot takes the volume,
   * as reported, of each zone set for the first time that it lacks.
   */
  async _chooseZones(stereo) {
    const fallback = this._fallback !== null;
    let levels = this._askedLevels(stereo);
    if (fallback && (!stereo.reportedSince(this._reportsFrom, 'volumes') || !this._sounds(stereo, levels))) {
      const since = this._now();
      stereo.requestStatus();
      await this._until(() => stereo.reportedSince(since, 'volumes', 'limits'), this._timing.statusMs);
      if (this._stopping) return;
      levels = this._askedLevels(stereo);
    }
    const leftOut = levels.flatMap((level, z) => (level === null && this._chosen[z] !== null ? [z + 1] : [])).join(', ');
    if (leftOut !== this._leftOutLogged && leftOut) this._log(`zones not reported, left as they are: ${leftOut}`);
    this._leftOutLogged = leftOut;
    let fell = false;
    if (fallback && !this._sounds(stereo, levels)) {
      levels = stereo.volumes.map((v, z) => (this._reports(stereo, z) ? this._fallback : null));
      if (!this._sounds(stereo, levels)) throw failure('no zone of the stereo can sound the alarm', 'zone_unverified');
      fell = true;
    }
    if (fell && !this._status.fallback) this._log(`no zone chosen can sound the alarm: every zone reported at ${this._fallback}`);
    else if (!fell && this._status.fallback) this._log('a zone chosen can sound the alarm: back to the zones chosen');
    this._status.fallback = fell;
    this._levels = levels;
    this._fillSnapshot(stereo);
  }

  /** The levels asked for, but for the zones the stereo's latest volumes leave out that the alarm has not set. */
  _askedLevels(stereo) {
    return this._chosen.map((level, z) => (level !== null && this._isLeftOut(stereo, z) && !this._changed.volumes.has(z) ? null : level));
  }

  /** Whether the stereo's latest volumes, reported since it was found, leave a zone out. */
  _isLeftOut(stereo, zone) {
    const at = stereo.reportedAt.get('volumes');
    return at !== undefined && at >= this._reportsFrom && !stereo.reportedSince(at, ZONE_VOLUMES[zone]);
  }

  /** Whether the stereo reports a zone's volume: since it was found, in its latest volumes. */
  _reports(stereo, zone) {
    return stereo.reportedSince(this._reportsFrom, ZONE_VOLUMES[zone]) && !this._isLeftOut(stereo, zone);
  }

  /** Whether any of these levels can sound: on a zone the stereo reports, above 0 within its limit. */
  _sounds(stereo, levels) {
    return levels.some((level, z) => level !== null && this._reports(stereo, z) && zoneLevel(stereo, z, level) > 0);
  }

  /** The snapshot's volume of each zone the alarm sets that it lacks, as the stereo reports it, while the alarm has not set the zone. */
  _fillSnapshot(stereo) {
    const volumes = this._snapshot.volumes;
    this._levels.forEach((level, z) => {
      if (level === null || volumes[z] !== null || this._changed.volumes.has(z) || !this._reports(stereo, z)) return;
      volumes[z] = stereo.volumes[z];
      this._log(`zone ${z + 1} before the alarm, as it reports it now: ${volumes[z]}`);
    });
  }

  /** Unmutes, and sets each zone's alarm level: the levels sent, as _sendLevels() gives them. */
  _applyLevels(stereo) {
    return this._sendLevels(stereo, { unmute: true });
  }

  /** Sets each zone's alarm level, within the zone's limit: the levels sent. */
  _setLevels(stereo) {
    return this._sendLevels(stereo, { unmute: false });
  }

  /**
   * Unmutes if asked, and sets each zone's level: the alarm's, within the
   * zone's limit, or the level a zone is held at, unless it is at it already.
   * Nothing while the mute is held. The levels sent: [[zone, level]].
   */
  _sendLevels(stereo, { unmute }) {
    if (this._muteHold) return [];
    const levels = [];
    this._levels.forEach((level, zone) => {
      if (level === null) return;
      const target = this._target(stereo, zone);
      if (!(this._zoneHolds.has(zone) && stereo.volumes[zone] === target)) levels.push([zone, target]);
    });
    this._noteSet(stereo, { mute: unmute ? false : undefined, volumes: levels });
    if (unmute) this._sendMute(stereo, false);
    for (const [zone, level] of levels) this._sendVolume(stereo, zone, level);
    return levels;
  }

  /** A zone's level as the alarm sets it: the level it is held at, else the alarm's within the zone's limit. */
  _target(stereo, zone) {
    const hold = this._zoneHolds.get(zone);
    return hold ? hold.level : zoneLevel(stereo, zone, this._levels[zone]);
  }

  /**
   * Keeps what the alarm sets during the alarm, as the record gives it:
   * onRecord is given the record before any of it changes.
   */
  _noteSet(stereo, { mute, volumes = [] }) {
    let changed = false;
    if (mute !== undefined) {
      changed = changed || !this._changed.mute || this._set.mute !== mute;
      this._changed.mute = true;
      this._set.mute = mute;
      this._atStereo.mute = undefined;
    }
    for (const [zone, level] of volumes) {
      changed = changed || !this._changed.volumes.has(zone) || this._set.volumes[zone] !== level;
      this._changed.volumes.add(zone);
      this._set.volumes[zone] = level;
      this._atStereo.volumes.delete(zone);
    }
    if (changed) this._beforeChange();
  }

  /** Keeps what was set at the stereo during the alarm, apart from what the alarm set, until it stops (_keepAtStereo()). */
  _noteCrew({ mute, volumes = [] }) {
    if (mute !== undefined) this._atStereo.mute = mute;
    for (const [zone, level] of volumes) this._atStereo.volumes.set(zone, level);
  }

  /** As the alarm ends: what was set at the stereo during it, kept as what the alarm set, and given to onRecord. */
  _keepAtStereo() {
    const { mute, volumes } = this._atStereo;
    this._atStereo = { mute: undefined, volumes: new Map() };
    if (mute === undefined && volumes.size === 0) return;
    if (mute !== undefined) this._set.mute = mute;
    for (const [zone, level] of volumes) this._set.volumes[zone] = level;
    this._beforeChange();
  }

  /** Sets one zone's level, kept as what the zone is set to. */
  _writeVolume(stereo, zone, level) {
    this._noteSet(stereo, { volumes: [[zone, level]] });
    this._sendVolume(stereo, zone, level);
  }

  _sendVolume(stereo, zone, level) {
    this._sent.set(ZONE_VOLUMES[zone], { value: level, until: this._now() + this._timing.settleMs, answered: false });
    stereo.setZoneVolume(zone, level);
  }

  _sendMute(stereo, on) {
    this._sent.set('mute', { value: on, until: this._now() + this._timing.settleMs, answered: false });
    stereo.setMute(on);
  }

  /**
   * From now until settleMs later, a change reported may be the stereo's
   * own: it turns on, or plays, or switches source; until then, once the
   * zone levels set again after a switch are all reported (_releveled()).
   */
  _expectOwn() {
    this._ownUntil = this._now() + this._timing.settleMs;
    this._relevel = null;
  }

  /** The zone levels set again after a switch to UPnP, each reported at its level since: no change is the stereo's own from now. */
  _releveled(stereo) {
    const relevel = this._relevel;
    if (!relevel || !relevel.levels.every(([zone, level]) => stereo.volumes[zone] === level && stereo.reportedSince(relevel.at, ZONE_VOLUMES[zone]))) return;
    this._relevel = null;
    this._ownUntil = Math.min(this._ownUntil, this._now());
  }

  /**
   * Whether a report is the stereo's answer to the alarm's latest command of
   * its kind: the value sent, first reported, or reported again within
   * settleMs of the command.
   */
  _isAnswer(kind, value) {
    const sent = this._sent.get(kind);
    if (!sent || value !== sent.value) return false;
    if (!sent.answered) {
      sent.answered = true;
      return true;
    }
    return this._now() < sent.until;
  }

  /** Calls fn, and logs what it throws. */
  _guarded(what, fn) {
    try {
      fn();
    } catch (err) {
      this._log(`${what}: ${err.message}`);
    }
  }

  /**
   * With holds: watches the stereo, from the first attempt that finds it,
   * for its mute and the levels of the zones the alarm sets changed other
   * than by the alarm's commands.
   */
  _watchCrew(stereo) {
    if (!this._holds || this._unwatchCrew) return;
    const last = { mute: stereo.mute, volumes: [...stereo.volumes] };
    this._unwatchCrew = this._bus.watch((s, kind) => {
      if (s !== stereo || this._stopping) return;
      if (kind === 'volumes') {
        for (let zone = 0; zone < ZONES; zone++) {
          const was = last.volumes[zone];
          const now = s.volumes[zone];
          last.volumes[zone] = now;
          if (now === null || now === was || this._levels[zone] === null || !this._changed.volumes.has(zone)) continue;
          this._zoneReported(s, zone, now);
        }
        this._releveled(s);
      } else if (kind === 'mute') {
        const was = last.mute;
        last.mute = s.mute;
        if (s.mute === null || s.mute === was || !this._changed.mute) return;
        this._muteReported(s, s.mute);
      }
    });
  }

  /**
   * A zone reported at another level: the alarm's command answered; or, as
   * the stereo turns on or switches source, the zone set again if it is one
   * the alarm raises at 0; or else turned at the stereo.
   */
  _zoneReported(stereo, zone, level) {
    if (this._isAnswer(ZONE_VOLUMES[zone], level)) return;
    if (this._now() < this._ownUntil) {
      if (level < FLOOR && zoneLevel(stereo, zone, this._levels[zone]) > 0 && !this._muteHold) {
        this._sendVolume(stereo, zone, this._target(stereo, zone));
      }
      return;
    }
    this._crewZone(stereo, zone, level);
  }

  /** The mute reported changed: the alarm's command answered, the stereo's own doing, or changed at the stereo. */
  _muteReported(stereo, muted) {
    if (this._isAnswer('mute', muted) || this._now() < this._ownUntil) return;
    if (muted) this._crewMute(stereo);
    else if (this._muteHold) this._endMuteHold(stereo, { unmute: false });
  }

  /** A zone turned at the stereo: held at that level, or at FLOOR for a zone the alarm raises turned below it. */
  _crewZone(stereo, zone, level) {
    const alarmLevel = zoneLevel(stereo, zone, this._levels[zone]);
    const floor = alarmLevel > 0 ? Math.min(FLOOR, alarmLevel) : 0;
    const held = Math.max(level, floor);
    const had = this._zoneHolds.get(zone);
    if (had) this._timers.clearTimeout(had.timer);
    const timer = this._timers.setTimeout(() => this._guarded(`zone ${zone + 1}`, () => this._endZoneHold(zone)), this._timing.holdMs);
    this._zoneHolds.set(zone, { level: held, timer });
    this._log(`zone ${zone + 1} turned to ${level} at the stereo: held at ${held}`);
    if (held !== level && !this._muteHold) this._writeVolume(stereo, zone, held);
    else this._noteCrew({ volumes: [[zone, level]] });
  }

  /** A zone's hold over: back to the alarm's level, unless the mute is held or the stereo is off. */
  _endZoneHold(zone) {
    if (!this._zoneHolds.delete(zone)) return;
    const stereo = this._stereo;
    if (this._stopping || !stereo || this._muteHold || stereo.power === false) return;
    const level = zoneLevel(stereo, zone, this._levels[zone]);
    this._log(`zone ${zone + 1} back to ${level}`);
    this._writeVolume(stereo, zone, level);
  }

  /** Muted at the stereo: left muted for holdMs from now, nor any level set until then. */
  _crewMute(stereo) {
    if (this._muteHold) this._timers.clearTimeout(this._muteHold.timer);
    const timer = this._timers.setTimeout(() => this._guarded('the mute', () => this._endMuteHold(stereo, { unmute: true })), this._timing.holdMs);
    this._muteHold = { timer };
    this._log('muted at the stereo: left muted');
    this._noteCrew({ mute: true });
  }

  /** The mute's hold over, or unmuted at the stereo: unmuted if asked, and the zone levels set. */
  _endMuteHold(stereo, { unmute = false } = {}) {
    if (!this._muteHold) return;
    this._timers.clearTimeout(this._muteHold.timer);
    this._muteHold = null;
    if (!unmute) this._noteCrew({ mute: false });
    if (this._stopping || stereo.power === false) return;
    if (unmute) this._log('unmuting');
    this._sendLevels(stereo, { unmute });
  }

  /** The zone and mute holds over, nothing set. */
  _clearHolds() {
    for (const hold of this._zoneHolds.values()) this._timers.clearTimeout(hold.timer);
    this._zoneHolds.clear();
    if (this._muteHold) this._timers.clearTimeout(this._muteHold.timer);
    this._muteHold = null;
  }

  _endHolds() {
    if (this._unwatchCrew) this._unwatchCrew();
    this._unwatchCrew = null;
    this._clearHolds();
  }

  /** The sound's URL, served on the local address that reaches the renderer. */
  async _serve(renderer) {
    const host = await localAddressFor(renderer.address);
    if (this._server && this._server.listening && this._server.host === host) return this._server.url;
    if (this._server) await this._server.close();
    this._server = new MediaServer({ file: this._file, log: this._fusion.log });
    return this._server.start(host);
  }

  /** A title the stereo is not showing, numbered from the second attempt. */
  _nextTitle(stereo) {
    const upnp = stereo.upnpSource();
    const shown = upnp === null ? null : stereo.track(upnp).title;
    let title;
    do {
      this._number += 1;
      title = this._number === 1 ? this._title : `${this._title} ${this._number}`;
    } while (sameText(title, shown));
    return title;
  }

  /**
   * While the alarm plays: resolves with why it stopped playing ({ reason,
   * code }: another source took over, it ended, it stalled, the stereo was
   * turned off), or with null once the alarm stops.
   */
  _guard({ stereo, title, progress }) {
    return new Promise((resolve) => {
      let last = progress;
      let advancedAt = this._now();
      let finished = false;
      let timer = null;
      const finish = (reason) => {
        if (finished) return;
        finished = true;
        this._timers.clearTimeout(timer);
        unwatch();
        this._wakers.delete(wake);
        resolve(reason);
      };
      const wake = () => finish(null);
      const lost = (kind, sourceId) => {
        const upnp = stereo.upnpSource();
        if (stereo.power === false) return { reason: 'the stereo was turned off', code: STANDBY };
        if (stereo.source !== upnp) return { reason: 'another source took over', code: 'source_taken' };
        if (sourceId !== upnp) return null;
        const track = stereo.track(upnp);
        if (kind === 'title' && !sameText(track.title, title)) {
          return track.title ? { reason: 'another track took over', code: 'source_taken' } : ENDED;
        }
        if (kind === 'media' && (track.state === 'paused' || track.state === 'stopped')) return ENDED;
        if (kind === 'progress' && track.progress !== null) {
          if (track.progress < last - 1) return ENDED;
          if (track.progress > last) {
            last = track.progress;
            advancedAt = this._now();
          }
        }
        return null;
      };
      const unwatch = this._bus.watch((s, kind, sourceId) => {
        if (s !== stereo) return;
        const reason = lost(kind, sourceId);
        if (reason) finish(reason);
      });
      const tick = () => {
        const idle = this._now() - advancedAt;
        if (idle >= this._timing.stallMs) finish({ reason: 'the alarm stopped playing', code: 'stalled' });
        else timer = this._timers.setTimeout(tick, this._timing.stallMs - idle);
      };
      if (this._stopping) {
        finish(null);
        return;
      }
      this._wakers.add(wake);
      timer = this._timers.setTimeout(tick, this._timing.stallMs);
    });
  }

  /**
   * Stops the renderers played on, then sets back what the alarm changed
   * (zone volumes, source, mute, then power) and checks the stereo's
   * readback, sending again what it does not report. The source goes no
   * sooner than afterPlayMs after the latest Play. A stereo off as
   * _crewStandby() takes it keeps its power, and the rest waits until it is
   * on (`pending`).
   */
  async _restore() {
    const stereo = this._stereo;
    const standby = this._crewStandby();
    this._keepAtStereo();
    const unrestored = [];
    if (standby) {
      this._played.clear(); // off with the stereo
    } else {
      for (const renderer of this._played.values()) {
        if (!(await this._stopRenderer(renderer))) unrestored.push(`renderer ${renderer.udn} (may still be playing)`);
      }
    }
    if (this._server) {
      await this._server.close();
      this._server = null;
    }
    let pending = [];
    if (stereo && this._snapshot) {
      if (standby) pending = this._waitForPowerOn(this._snapshot, unrestored);
      else unrestored.push(...(await this._restoreStereo(stereo, this._snapshot)));
    }
    this._status.restored = unrestored.length === 0 && pending.length === 0;
    this._status.unrestored = unrestored;
    this._status.pending = pending;
    if (pending.length) this._log(`in standby: ${pending.join(', ')} put back once it is on`);
    if (unrestored.length) this._log(`not restored: ${unrestored.join(', ')}`);
    else if (!pending.length) this._log('stereo restored');
  }

  /**
   * In standby: the power left as it is; what else the alarm changed is
   * left for when the stereo is on, by name, and what was never reported
   * before the alarm goes in `unrestored`.
   */
  _waitForPowerOn(before, unrestored) {
    const pending = [];
    const left = { poweredOn: false, played: false, mute: false, volumes: new Set() };
    for (const zone of this._changed.volumes) {
      if (before.volumes[zone] === null) {
        unrestored.push(`zone ${zone + 1} volume`);
      } else {
        pending.push(`zone ${zone + 1} volume`);
        left.volumes.add(zone);
      }
    }
    if (this._changed.played) {
      if (before.source === null) unrestored.push('source');
      else {
        pending.push('source');
        left.played = true;
      }
    }
    if (this._changed.mute) {
      if (before.mute === null) unrestored.push('mute');
      else {
        pending.push('mute');
        left.mute = true;
      }
    }
    this._changed = left;
    return pending;
  }

  /**
   * Sets the stereo back as before: what is not back. With `onlyUnchanged`,
   * only what still holds the value the alarm set; the rest is left as it
   * was set since, and a mute set at the stereo since is set again after
   * the volumes. What the alarm changed is left as what is not back.
   */
  async _restoreStereo(stereo, before, { onlyUnchanged = false } = {}) {
    const set = this._set;
    // Each setting, in the order sent: what the stereo reports it in, whether it is back, and the command.
    const settings = [];
    const unknown = []; // changed, with nothing known to set back
    const since = []; // changed at the stereo since the alarm set it
    const add = (setting, unchanged) => {
      if (onlyUnchanged && !unchanged) since.push(setting.what);
      else settings.push(setting);
    };
    for (const zone of this._changed.volumes) {
      if (before.volumes[zone] === null) {
        unknown.push(`zone ${zone + 1} volume`);
        continue;
      }
      add({
        what: `zone ${zone + 1} volume`,
        kind: ZONE_VOLUMES[zone],
        zone,
        ok: () => stereo.volumes[zone] === before.volumes[zone],
        send: () => stereo.setZoneVolume(zone, before.volumes[zone]),
        always: true,
      }, stereo.volumes[zone] === set.volumes[zone]);
    }
    if (this._changed.played) {
      const upnp = set.source ?? stereo.upnpSource();
      if (before.source === null) unknown.push('source');
      else add({ what: 'source', kind: 'source', key: 'played', ok: () => stereo.source === before.source, send: () => stereo.setSource(before.source), always: false, afterPlay: true }, upnp !== null && stereo.source === upnp);
    }
    if (this._changed.mute) {
      if (before.mute === null) unknown.push('mute');
      else add({ what: 'mute', kind: 'mute', key: 'mute', ok: () => stereo.mute === before.mute, send: () => stereo.setMute(before.mute), always: true }, stereo.mute === set.mute);
    }
    // Muted at the stereo since, with volumes to set back: muted again after them.
    if (onlyUnchanged && stereo.mute === true && !settings.some((s) => s.kind === 'mute') && settings.some((s) => s.zone !== undefined)) {
      settings.push({ what: 'mute (as set at the stereo)', kind: 'mute', ok: () => stereo.mute === true, send: () => stereo.setMute(true), always: true });
    }
    if (this._changed.poweredOn) {
      if (before.power === null) unknown.push('power');
      else if (before.power === false) add({ what: 'power', kind: 'power', key: 'poweredOn', ok: () => stereo.power === false, send: () => stereo.setPower(false), always: true, last: true }, stereo.power === true);
    }
    if (since.length) this._log(`changed at the stereo since the alarm, left as they are: ${since.join(', ')}`);

    // The settings not back, by the stereo's answer to a status request.
    const check = async (list) => {
      if (list.length === 0) return [];
      const from = this._now();
      const back = (s) => stereo.reportedSince(from, s.kind) && s.ok();
      stereo.requestStatus();
      await this._until(() => list.every(back), this._timing.restoreMs, { stoppable: false });
      return list.filter((s) => !back(s));
    };
    // What is not back goes again, the mute too after a volume; then all is checked again.
    const sendAndCheck = async (list) => {
      for (const s of list) {
        if (s.afterPlay) await this._afterPlay();
        if (s.always || !s.ok()) s.send();
      }
      let pending = await check(list);
      if (pending.length) {
        const volume = pending.some((s) => ZONE_VOLUMES.includes(s.kind));
        const again = list.filter((s) => pending.includes(s) || (volume && s.kind === 'mute'));
        this._log(`sending again: ${again.map((s) => s.what).join(', ')}`);
        for (const s of again) s.send();
        pending = await check(list);
      }
      return pending;
    };
    // Power goes last, after the rest.
    const notBack = [
      ...(await sendAndCheck(settings.filter((s) => !s.last))),
      ...(await sendAndCheck(settings.filter((s) => s.last))),
    ];
    const left = { poweredOn: false, played: false, mute: false, volumes: new Set() };
    for (const s of notBack) {
      if (s.zone !== undefined) left.volumes.add(s.zone);
      else if (s.key) left[s.key] = true;
    }
    this._changed = left;
    return [...unknown, ...notBack.map((s) => s.what)];
  }

  /**
   * Puts a record back without sounding: the stereo's state asked for, then
   * what still holds the value the alarm set put back, or, in standby, left
   * for when it is on.
   */
  async _runPutBack() {
    const unrestored = [];
    let pending = [];
    try {
      const stereo = await this._findStereo();
      const from = this._now();
      stereo.requestStatus();
      await this._until(() => this._complete(stereo, from), this._timing.statusMs, { stoppable: false });
      if (!stereo.reportedSince(from, 'power')) throw failure('the stereo did not answer', 'stereo_missing');
      if (stereo.power === false) {
        pending = this._waitForPowerOn(this._snapshot, unrestored);
        if (pending.length) this._log(`in standby: ${pending.join(', ')} put back once it is on`);
      } else {
        unrestored.push(...(await this._restoreStereo(stereo, this._snapshot, { onlyUnchanged: true })));
        this._log(unrestored.length ? `not put back: ${unrestored.join(', ')}` : 'stereo put back');
      }
      this._status.restored = unrestored.length === 0 && pending.length === 0;
    } catch (err) {
      this._status.restored = false;
      this._status.code = err.code || null;
      this._log(`putting back: ${err.message}`);
    }
    this._status.unrestored = unrestored;
    this._status.pending = pending;
    this._release();
    this._setState('stopped', null, this._status.code);
  }

  /** Resolves once afterPlayMs have passed since the latest Play, if any. */
  _afterPlay() {
    const ms = this._playAt === null ? 0 : this._playAt + this._timing.afterPlayMs - this._now();
    return ms > 0 ? this._until(() => false, ms, { stoppable: false }) : Promise.resolve();
  }

  /** Stops the renderers played on other than this one; any that fails is stopped again when restoring. */
  async _stopOthers(renderer) {
    for (const [udn, other] of this._played) {
      if (sameUdn(udn, renderer.udn)) continue;
      try {
        await this._upnp.stop(other);
        this._played.delete(udn);
        this._log(`stopped renderer ${udn}`);
      } catch (err) {
        this._log(`stopping renderer ${udn}: ${err.message}`);
      }
    }
  }

  /** Stops a renderer, found again once if that fails: whether it stopped. */
  async _stopRenderer(renderer) {
    try {
      await this._upnp.stop(renderer);
      return true;
    } catch (err) {
      this._log(`stopping renderer ${renderer.udn}: ${err.message}`);
    }
    const found = await this._upnp.find({ udn: renderer.udn, avoid: [renderer.location] });
    if (!found.renderer) return false;
    try {
      await this._upnp.stop(found.renderer);
      return true;
    } catch (err) {
      this._log(`stopping renderer ${renderer.udn}: ${err.message}`);
      return false;
    }
  }
}

module.exports = { FusionAlarm, Alarm, confirms, alarmLevels, soundFile, TIMING, BUILT_IN, HOLD_MS, FLOOR };
