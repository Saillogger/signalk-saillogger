/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * An alarm on a Fusion stereo, all over the boat's network. It plays a
 * sound file on the stereo's UPnP renderer, and drives the stereo over its
 * own connection (stereo.js): power, mute and zone volumes. The alarm
 * counts as playing only once the stereo reports its UPnP source playing
 * this attempt's title, unmuted, with the progress advancing. Until
 * stopped it plays the sound again whenever it ends or something else
 * takes the stereo, and once stopped it puts the stereo back as it found
 * it. What it found can be kept (onSnapshot), for putBack() to set back
 * after a restart. Muting the stereo or putting it in standby, once it
 * plays the alarm's track on its UPnP source, can silence it
 * (onSilence), as a person hears it there before that is confirmed. While
 * silenced, the alarm is quiet: it keeps the stereo, and shows a title on
 * it, with no sound, until it sounds again or stops. That show counts
 * once the stereo reports it playing, with its picture, and is played
 * again whenever the stereo's player drops it; what a person does at the
 * stereo meanwhile is left as it is. A muted stereo shows its mute over
 * the title, so it is unmuted once it reports it, unless a person muted
 * it.
 *
 *   const fusion = new FusionAlarm(app, { log });
 *   const alarm = fusion.sound({ file: 'anchor', volume: 12, onState });
 *   ...
 *   alarm.quiet('Silenced until 10:53pm'); // silenced
 *   alarm.resume(); // sounding again
 *   await alarm.stop(); // resolves once the stereo is restored
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { Clock } = require('../clock');
const { FusionNetwork, ZONES, MAX_VOLUME } = require('./stereo');
const { Upnp, didl, sameUdn } = require('./upnp');
const { MediaServer, mimeType, localAddressFor, MAX_FILE_BYTES } = require('./media-server');
const { silentTrack } = require('./silent-track');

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
// A track advancing this much from its start is heard: a mute or standby then, before it is confirmed, can silence it.
const HEARD_S = 0.5;
const ZONE_VOLUMES = Array.from({ length: ZONES }, (_, z) => `volumes${z}`); // as Stereo.reportedSince() takes them

const TIMING = {
  findMs: 5000, // for a stereo to answer on the network
  probeMs: 1000, // between probes, while looking for it
  statusMs: 2000, // for a stereo's answer to a status request
  powerOnMs: 30000, // for it to report power on
  pollMs: 1000, // between status requests while it powers on
  wakeMs: 10000, // once on, for it to report the rest of its status (an MS-RA770 takes about 6 s)
  confirmMs: 10000, // from Play, for the stereo to report the alarm playing
  stallMs: 5000, // with the progress not advancing, once playing
  retryMs: [2000, 2000, 5000, 10000, 20000, 30000], // after each failed attempt in a row
  restoreMs: 2000, // for the stereo to report each restored setting
  afterPlayMs: 3000, // from the latest Play to putting the source back
  relevelMs: 300, // from a Play switching the stereo to UPnP to setting the zone levels again
  unconfirmedMs: 60000, // trying this long with an attempt failed, from its start or a confirmed play lost: unconfirmed
  holdMs: 3000, // before a silence's first show: a hold of the power button, which mutes the stereo, puts it in standby 1 to 2 s later
};

// One alarm at a time on each Signal K server.
const sounding = new WeakMap(); // app -> Alarm
let silent = null; // the silent track, once made: { file, data }, as MediaServer serves it

/** The stereo option: a serial number or a unit name, trimmed, or null for none; throws for anything else. */
function wantedStereo(value) {
  if (value === null || value === undefined) return null;
  if (Number.isInteger(value) && value >= 0) return String(value);
  if (typeof value !== 'string') throw new Error(`stereo: ${value} is not a serial number or a unit name`);
  return value.trim() || null;
}

/** Whether serial number `a` comes before `b`, the digits in them read as numbers. */
function lowerSerial(a, b) {
  return a.localeCompare(b, 'en', { numeric: true }) < 0;
}

function sameText(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.trim() !== '' && a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Of `stereos`, the one an alarm takes: the one configured, `want`, by
 * serial number, else by unit name, 'several' when more than one has that
 * name; else the one with the lowest serial number. null with none.
 */
function pickStereo(stereos, want) {
  if (want === null) return stereos.reduce((lowest, s) => (!lowest || lowerSerial(s.serial, lowest.serial) ? s : lowest), null);
  const exact = stereos.find((s) => s.serial === want);
  if (exact) return exact;
  const hits = stereos.filter((s) => sameText(s.name, want));
  return hits.length > 1 ? 'several' : hits[0] || null;
}

/** The text without control characters, at most `max` characters (code points) long. */
function cleanText(value, max = MAX_TITLE) {
  // eslint-disable-next-line no-control-regex
  const text = value === null || value === undefined ? '' : String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return Array.from(text).slice(0, max).join('').trim();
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

/** The silent track a quiet alarm plays, as MediaServer serves it: made once, with the anchor alarm's picture. */
function silentSound() {
  if (!silent) {
    silent = fs.promises.readFile(BUILT_IN.get('anchor').file).catch(() => Buffer.alloc(0))
      .then((bytes) => ({ file: 'silenced.mp3', data: silentTrack(bytes) }));
  }
  return silent;
}

/** A zone's alarm level within the zone's limit, or null for a zone left as it is. */
function zoneLevel(stereo, zone, level) {
  if (level === null || level === undefined) return null;
  const limit = stereo.limits[zone];
  return limit === null ? level : Math.min(level, limit);
}

/**
 * `levels`, an alarm's for each zone, with 0 for each zone that the choice
 * `zones` leaves out on `stereo` (Stereo.chosenZones()): a stereo plays one
 * source in all its zones, so one left as it is would sound the alarm too.
 * As they are if no zone would be left to sound, within its limit.
 */
function chosenLevels(stereo, levels, zones) {
  const chosen = stereo.chosenZones(zones);
  if (chosen === null) return [...levels];
  const out = levels.map((level, zone) => (level === null || chosen.has(zone + 1) ? level : 0));
  return out.some((level, zone) => zoneLevel(stereo, zone, level) > 0) ? out : [...levels];
}

/**
 * Whether the stereo's reports confirm an attempt: its current source is
 * its UPnP source, unmuted; if the alarm raises any zone above 0, one of
 * those zones reports above 0; that source's title, reported since the
 * attempt began, is the attempt's; and it plays the track from its start
 * (playsFromStart()).
 *
 * @param {object} evidence  { titles: Map(source id -> title), samples: [{ sourceId, value }] }
 * @param {Array} levels  the level the attempt set on each zone (null: left as it is)
 */
function confirms(stereo, title, evidence, levels = []) {
  const upnp = stereo.upnpSource();
  if (upnp === null || stereo.source !== upnp || stereo.mute !== false) return false;
  const raised = [];
  levels.forEach((level, zone) => {
    if (zoneLevel(stereo, zone, level) > 0) raised.push(zone);
  });
  if (raised.length && !raised.some((zone) => stereo.volumes[zone] > 0)) return false;
  if (!sameText(evidence.titles.get(upnp), title)) return false;
  return playsFromStart(evidence.samples, upnp);
}

/**
 * Whether the progress reported since Play, [{ sourceId, value }], shows
 * source `upnp` playing a track from its start: since it last went back,
 * it starts below START_S and has advanced by `advance` or more.
 */
function playsFromStart(samples, upnp, advance = ADVANCE_S) {
  const progress = samples.filter((s) => s.sourceId === upnp).map((s) => s.value);
  let start = 0;
  for (let i = 1; i < progress.length; i++) if (progress[i] < progress[i - 1]) start = i;
  return progress.length > start + 1 && progress[start] < START_S && progress[progress.length - 1] - progress[start] >= advance;
}

/** What a silence learns of the stereo, from quiet() until resume(): see Alarm._quietly(). */
function newSilence() {
  return {
    on: false, // a try found the stereo on, or turned it on
    mute: null, // since the silence's first Play: its mute, as last reported
    muted: false, // a person muted it since then: never unmuted
    upnp: false, // it was on its UPnP source since then
  };
}

/** What was done at the stereo to take it from the track titled `title` on its UPnP source: standby, another source or another track; else null. */
function takenFrom(stereo, title) {
  const upnp = stereo.upnpSource();
  if (stereo.power === false) return 'the stereo was turned off';
  if (stereo.source !== upnp) return 'another source took over';
  const shown = upnp === null ? null : stereo.track(upnp).title;
  return shown && !sameText(shown, title) ? 'another track took over' : null;
}

class FusionAlarm {
  /**
   * @param {object} app  the Signal K server: one alarm sounds at a time on each
   * @param {string} udn  the renderer to play on, instead of pairing one
   * @param {string} stereo  the stereo's serial number or unit name; else the only one, else the one with the lowest serial number
   * @param {object} network  FusionNetwork options: where it listens and probes, and its timing; it
   *   searches for the stereos' players with this Upnp
   * @param {object} upnp  Upnp options: search targets and timeouts
   * @param {object} timing  any of TIMING
   * @param {object} timers  { setTimeout, clearTimeout }
   */
  constructor(app, { log = () => {}, clock = new Clock(), udn = null, stereo = null, network = {}, upnp = {}, timing = {}, timers = null } = {}) {
    this.app = app;
    this.log = log;
    this.clock = clock;
    this.udn = udn; // the renderer's: the one given, else the one an alarm was last confirmed on
    this.udnFor = null; // the serial number of the stereo that alarm played on; null for a renderer given
    this.stereo = wantedStereo(stereo);
    this.timing = { ...TIMING, ...timing };
    this.timers = timers || { setTimeout, clearTimeout };
    this.upnp = upnp instanceof Upnp ? upnp : new Upnp({ log, ...upnp });
    this.network = network instanceof FusionNetwork ? network : new FusionNetwork({ clock, log, upnp: this.upnp, ...network });
    this._alarm = null;
  }

  /**
   * Starts sounding an alarm: the Alarm, already running. Throws for a file
   * that cannot be played, a bad volume, or while another alarm sounds.
   *
   * @param {string} file  'anchor', or the path of an .mp3, .wav, .m4a or .aac file; a sound
   *   plays for 5 s or more
   * @param {string} title  shown on the stereo (numbered from the second attempt)
   * @param {number|Array} volume  0 to 24 for every zone, or one per zone (null leaves a zone as it is)
   * @param {object} zones  the zones it sounds in, { serial, on }, the others silent: the stereo they were
   *   chosen on, and their numbers, 1 to 4 (Stereo.chosenZones()); null for every zone
   * @param {string} quiet  a title: the alarm starts quiet, showing it (Alarm.quiet())
   * @param {function} onState  (status) on every change of state; by 'stopped', another alarm can sound
   * @param {function} onSnapshot  ({ serial, ip, before }) the stereo, and what the alarm found on it
   *   before it changes anything, and again once a stereo it turned on has reported the rest
   * @param {function} onSilence  () => whether the alarm is silenced: asked, at once, as the stereo
   *   is muted or put in standby once it plays the alarm's track (Alarm._attempt(), _guard()); if so,
   *   quiet() is expected by its return
   * @param {object} earlier  { serial, before }, what an earlier alarm found on a stereo and could not
   *   put back: on that stereo, this alarm takes it as what it found, and puts it back
   */
  sound({
    file, title = null, artist = null, album = null, volume = DEFAULT_VOLUME, zones = null, quiet = null, onState = null, onSnapshot = null,
    onSilence = null, earlier = null,
  } = {}) {
    if (sounding.has(this.app)) throw new Error('a Fusion alarm is already sounding');
    const sound = soundFile(file);
    const levels = alarmLevels(volume);
    return this._start({
      ...sound,
      title: cleanText(title) || sound.title || 'Alarm',
      artist: cleanText(artist, 128) || null,
      album: cleanText(album, 128) || null,
      levels,
      zones,
      quiet: quiet === null || quiet === undefined ? null : cleanText(quiet),
      onState,
      onSnapshot,
      onSilence,
      earlier,
    });
  }

  /**
   * Sets the stereo with serial number `serial` back to `before`, as an
   * earlier alarm's onSnapshot gave them: one attempt, as an alarm puts the
   * stereo back once stopped. The stereo is looked for by its serial
   * number, and at its last address, `ip`. The Alarm, already running.
   * Throws while another alarm sounds.
   */
  putBack({ serial, ip = null, before }, { onState = null } = {}) {
    if (sounding.has(this.app)) throw new Error('a Fusion alarm is already sounding');
    if (ip) this.network.remember(serial, ip);
    return this._start({ stereo: serial, before, putsBack: true, onState });
  }

  _start(options) {
    this.network.attach();
    const alarm = new Alarm(this, {
      ...options,
      // Before it reports 'stopped', so that onState can sound another alarm.
      release: () => {
        if (sounding.get(this.app) === alarm) sounding.delete(this.app);
        if (this._alarm === alarm) {
          this._alarm = null;
          this.network.detach();
        }
      },
    });
    sounding.set(this.app, alarm);
    this._alarm = alarm;
    return alarm;
  }

  /** The alarm sounding, or null. */
  get alarm() {
    return this._alarm;
  }

  /** The alarm sounding on this server, this FusionAlarm's or another's, or null. */
  get serverAlarm() {
    return sounding.get(this.app) || null;
  }

  /**
   * The stereo an alarm sounds on, or would now as far as the network
   * tells: the one this FusionAlarm's alarm has found; else the one an
   * alarm takes (pickStereo()) of the stereos with an address that answer,
   * heard within missingMs; with none, of those heard since the network was
   * made; with none, of those only remembered. null with none, or with
   * several of the unit name configured.
   */
  soundsOn() {
    const found = this._alarm ? this._alarm.status().stereo : null;
    if (found) return this.network.stereo(found.serial);
    const now = this.network.clock.monoNow();
    const known = this.network.known;
    const heard = known.filter((s) => s.seenAt !== null);
    const answering = heard.filter((s) => now - s.seenAt < this.network.timing.missingMs);
    for (const stereos of [answering, heard, known]) {
      const stereo = pickStereo(stereos, this.stereo);
      if (stereo) return stereo === 'several' ? null : stereo;
    }
    return null;
  }

  /**
   * Stops any alarm, and the discovery: resolves once the stereo is
   * restored and, unless another alarm sounds by then, nothing listens.
   */
  async close() {
    if (this._alarm) await this._alarm.stop();
    this.network.stop();
    if (!this._alarm) this.network.detach();
  }
}

class Alarm {
  constructor(fusion, {
    file, mime, title, artist, album, levels, zones = null, quiet = null, onState, onSnapshot = null, onSilence = null, stereo, before = null,
    putsBack = false, earlier = null, release = () => {},
  }) {
    this._fusion = fusion;
    this._network = fusion.network;
    this._upnp = fusion.upnp;
    this._timing = fusion.timing;
    this._timers = fusion.timers;
    this._file = file;
    this._mime = mime;
    this._title = title;
    this._artist = artist;
    this._album = album;
    this._levels = levels; // each zone's, were every zone to sound
    this._zones = zones; // the zones it sounds in: { serial, on }, or null for every zone
    this._onState = typeof onState === 'function' ? onState : null;
    this._onSnapshot = typeof onSnapshot === 'function' ? onSnapshot : null;
    this._onSilence = typeof onSilence === 'function' ? onSilence : null;
    this._want = stereo === undefined ? fusion.stereo : stereo; // the stereo configured
    this._putsBack = putsBack; // only puts `before` back
    this._earlier = earlier; // { serial, before }: what an earlier alarm found on a stereo and could not put back
    this._release = release;
    this._stopping = false;
    this._wakers = new Set();
    this._quietTitle = putsBack ? null : quiet; // while quiet, the title shown; null while it sounds
    this._quiet = newSilence(); // what the silence learns of the stereo, from quiet() until resume()
    this._turn = 0; // turns once quiet, sounding again, or with another title to show
    this._wokeAt = null; // monotonic ms: when the stereo the alarm last woke reported power on
    this._stereo = null;
    this._snapshot = null; // the stereo before the alarm: { power, mute, source, volumes }
    this._adopted = false; // the snapshot given, not taken
    this._changed = { mute: false, volumes: new Set(), played: false, poweredOn: false };
    this._leveled = false; // the alarm's levels set, by an attempt (_applyLevels())
    this._set = null; // the levels _setLevels() last set, as asked, before any zone's limit (null: a zone left as it is)
    if (before) this._adopt(before);
    this._played = new Map(); // udn -> the renderer last played on with it, until stopped
    this._server = null;
    this._number = 0; // of the latest title
    this._avoid = []; // a renderer location that just failed
    this._playAt = null; // monotonic ms of the latest Play
    this._asked = null; // { at, serials }: the stereos connected, and so asked for their status, as it found one
    this._status = {
      state: before ? 'stopping' : 'starting', // playing (not yet confirmed), confirmed, retrying, quiet, stopping, stopped
      reason: null,
      attempts: 0,
      failures: 0, // attempts in a row that did not play
      since: fusion.clock.monoNow(), // monotonic ms: its start, or when it last lost a confirmed play
      title: null,
      renderer: null,
      restored: null,
      unrestored: [],
      reached: null, // whether the stereo answered while being put back; null with nothing to put back
      played: null, // the levels the latest confirmed attempt set, as _set has them; null before one
    };
    this.finished = this._run();
  }

  /** Takes `before` as what the alarm found: whatever is known of it goes back, and nothing more is learnt. */
  _adopt(before) {
    this._adopted = true;
    this._snapshot = { ...before, volumes: [...before.volumes] };
    this._changed = {
      mute: before.mute !== null,
      volumes: new Set(before.volumes.flatMap((v, zone) => (v === null ? [] : [zone]))),
      played: before.source !== null,
      poweredOn: before.power === false,
    };
  }

  get state() {
    return this._status.state;
  }

  /**
   * { state, reason, attempts, failures, since, unconfirmed, title, stereo:
   * { serial, name }, renderer: { udn, location }, restored, unrestored,
   * reached, muted, played }. `unconfirmed`: an attempt has failed, and it
   * has been trying for unconfirmedMs, longer than a stereo takes to wake
   * from standby (about 25 s). `played`: the level the latest confirmed
   * attempt set on each zone, as asked, before the zone's limit (0: not one
   * of the zones chosen; null: left as it is), its last levels set before it
   * was confirmed; a new volume, or other zones (setVolume()), count from
   * the next attempt that sets them.
   */
  status() {
    const stereo = this._stereo;
    const { failures, since } = this._status;
    return {
      ...this._status,
      unconfirmed: failures > 0 && this._now() - since >= this._timing.unconfirmedMs,
      stereo: stereo ? { serial: stereo.serial, name: stereo.name } : null,
      renderer: this._status.renderer ? { ...this._status.renderer } : null,
      unrestored: [...this._status.unrestored],
      muted: stereo ? stereo.mute : null,
      played: this._status.played ? [...this._status.played] : null,
    };
  }

  /**
   * Sets every zone's alarm level to `volume`, 0 to 24, and the zones it
   * sounds in to `zones`, as sound() takes them, for the next time the alarm
   * sets its levels, as it plays again. A zone left as it is stays so.
   */
  setVolume(volume, zones = null) {
    if (this._putsBack) return;
    const levels = alarmLevels(volume);
    this._levels = this._levels.map((level, zone) => (level === null ? null : levels[zone]));
    this._zones = zones;
  }

  /** Stops the alarm: resolves with the final status once the stereo is restored. */
  stop() {
    if (!this._stopping) {
      this._stopping = true;
      this._wake();
    }
    return this.finished.then(() => this.status());
  }

  /**
   * Everything sounding is silenced: the alarm stops playing at once, and
   * keeps the stereo, quiet. The stereo shows `title` as it plays a silent
   * track, played again whenever its player drops it (_quietly()). From
   * holdMs later (a hold of its power button puts it in standby by then),
   * a stereo in standby is woken, until it has been on; a muted one is
   * unmuted as it reports the title, as its mute would hide it (the track
   * is silent). Levels are left as they are, and so is what a person does
   * at the stereo during the silence, a mute or standby too.
   */
  quiet(title) {
    if (this._putsBack || this._stopping) return;
    const text = cleanText(title);
    if (text === this._quietTitle) return;
    this._quietTitle = text;
    this._turn += 1;
    this._setState('quiet');
    this._wake();
  }

  /**
   * After quiet(): the alarm plays again at once, as a new attempt, its
   * minute to be confirmed counted from now. Given a title other than its
   * own, it shows that one from now on, numbered afresh.
   */
  resume(title = null) {
    if (this._quietTitle === null || this._stopping) return;
    const text = cleanText(title);
    if (text && text !== this._title) {
      this._title = text;
      this._number = 0;
    }
    this._quietTitle = null;
    this._quiet = newSilence();
    this._status.failures = 0;
    this._status.since = this._now();
    this._turn += 1;
    this._setState('starting');
    this._wake();
  }

  /** Wakes every wait, to end those the stop or the new turn ends. */
  _wake() {
    for (const wake of [...this._wakers]) wake();
  }

  _log(message) {
    this._fusion.log(`Fusion: ${message}`);
  }

  _setState(state, reason = null) {
    if (this._status.state === state && this._status.reason === reason) return;
    this._status.state = state;
    this._status.reason = reason;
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

  /**
   * Resolves with predicate(stereo, kind)'s first truthy value, checked now,
   * with neither, and after each status message or other news the network
   * tells (FusionNetwork.watch()), or with null after ms, or as soon as the
   * alarm stops (unless the wait is part of stopping), or, given the `turn`
   * it started on, as soon as it turns.
   */
  _until(predicate, ms, { stoppable = true, turn = null } = {}) {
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
        resolve(value);
      };
      const wake = () => {
        if (this._stopping || (turn !== null && this._turn !== turn)) finish(null);
      };
      const check = (stereo = null, kind = null) => {
        let value = null;
        try {
          value = predicate(stereo, kind);
        } catch (err) {
          this._log(err.message);
        }
        if (value) finish(value);
      };
      if (stoppable) {
        wake();
        if (finished) return;
        this._wakers.add(wake);
      }
      unwatch = this._network.watch(check);
      timer = this._timers.setTimeout(() => finish(null), Math.max(0, ms));
      check();
    });
  }

  async _run() {
    try {
      if (this._putsBack) await this._findStereo();
      while (!this._putsBack && !this._stopping) {
        if (this._quietTitle !== null) {
          await this._quietly();
          continue;
        }
        let result;
        try {
          result = await this._attempt();
        } catch (err) {
          result = { reason: err.message };
        }
        if (this._stopping) break;
        if (this._quietTitle !== null) continue;
        if (result.confirmed) {
          this._status.failures = 0;
          this._avoid = [];
          const lost = await this._guard(result);
          if (lost === null) continue; // stopped, or quiet
          this._log(`${lost}: playing it again`);
          this._status.since = this._now();
          this._setState('retrying', lost);
          continue;
        }
        if (!result.reason) continue; // quiet, and sounding again, meanwhile
        if (result.location) this._avoid = [result.location];
        const delay = this._timing.retryMs[Math.min(this._status.failures, this._timing.retryMs.length - 1)];
        this._status.failures += 1;
        this._log(`${result.reason}; trying again in ${(delay / 1000).toFixed(1)} s`);
        this._setState('retrying', result.reason);
        // Sooner once a stereo is heard anew, as one back on the network.
        const anew = (s, kind) => (kind === 'announcement' || kind === 'found' || kind === 'back') && s;
        const heard = await this._until(anew, delay, { turn: this._turn });
        if (heard && !this._stopping) this._log(`stereo ${heard.serial} heard: trying again now`);
      }
    } catch (err) {
      this._log(err.message);
    }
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

  /**
   * The stereo, with what it was before the alarm, on, and its renderer,
   * those played on before stopped: { stereo, renderer, found, udn }; else
   * { reason, location }, or { standby: true } for a stereo in standby
   * that is not to be woken. Null once over().
   */
  async _setUp(over, { wake = true } = {}) {
    const stereo = await this._findStereo();
    if (!this._snapshot) {
      const earlier = this._earlier;
      const same = earlier !== null && earlier.serial === stereo.serial;
      if (earlier && !same) this._log(`stereo ${earlier.serial}, which an earlier alarm could not put back, is left as it is`);
      await this._takeSnapshot(stereo, same ? earlier.before : null);
      this._keepSnapshot();
    }
    if (over()) return null;
    if (stereo.power !== true) {
      if (!wake) return { standby: true };
      await this._powerOn(stereo);
      if (over()) return null;
    }

    const fusion = this._fusion;
    // The renderer given, else the one confirmed with this stereo, else one paired again:
    // a stereo's renderer has its serial number, and is at its address.
    const udn = fusion.udnFor === null || fusion.udnFor === stereo.serial ? fusion.udn : null;
    const found = await this._upnp.find({
      udn,
      serial: stereo.serial,
      name: stereo.name,
      address: stereo.ip,
      avoid: this._avoid,
    });
    if (over()) return null;
    if (found.error) return { reason: found.error, location: found.location || null };
    const renderer = found.renderer;
    await this._stopOthers(renderer);
    if (over()) return null;
    this._status.renderer = { udn: renderer.udn, location: renderer.location };
    return { stereo, renderer, found, udn };
  }

  /**
   * One attempt: { confirmed, stereo, title, progress, connection } once
   * the stereo confirms it; otherwise { reason, location }; {} once the
   * alarm stops or turns. From Play, before it is confirmed, the stereo
   * muted or put in standby asks onSilence(), as _guard() does once it is
   * confirmed, as a person hears the alarm before the stereo has reported
   * it long enough to confirm it: on the connection open at Play, a change
   * from unmuted, or on, as the stereo reported that on that connection,
   * awake, since the alarm woke it, made as it reports this attempt's
   * title on its UPnP source, counts once that track has advanced by
   * HEARD_S from its start, unless undone by then. A mute it reports on
   * waking, or as a new connection opens, changes nothing known.
   */
  async _attempt() {
    const turn = this._turn;
    const over = () => this._stopping || this._turn !== turn;
    const set = await this._setUp(over);
    if (!set || !set.renderer) return set || {};
    const { stereo, renderer, found, udn } = set;
    const fusion = this._fusion;
    const url = await this._serve(renderer);
    if (over()) return {};

    const title = this._nextTitle(stereo);
    // The alarm's levels: before the first Play, and after each later one;
    // and the zone levels again relevelMs after a Play switches the stereo
    // to its UPnP source, unless it has left it by then.
    const leveled = this._leveled; // by an earlier attempt
    const evidence = { titles: new Map(), samples: [] };
    let sincePlay = false;
    let before = null; // the stereo's source at Play
    let relevel = null; // the timer, once a Play has switched the stereo to UPnP
    // The connection open at Play: the alarm is confirmed only while it still is, and a mute or standby on it is done at the stereo.
    let connection = null;
    const current = () => connection !== null && stereo.connected && stereo.connection === connection;
    // Its mute and its standby, as it reported them on that connection, awake, since the alarm woke it: null while
    // unknown. A silence is a change from one known, to muted or to standby, as the stereo plays this attempt's title:
    // counted once its track is heard, unless undone by then.
    const known = (kind) => current() && !this._booting() && stereo.reportedSince(Math.max(stereo.connectedAt, this._wokeAt ?? -Infinity), kind);
    let muted = null;
    let standby = null;
    let change = null; // 'mute' or 'power', until heard or undone
    const plays = (s, upnp) => upnp !== null && s.source === upnp && sameText(evidence.titles.get(upnp), title);
    const unwatch = this._network.watch((s, kind, sourceId) => {
      if (s !== stereo) return;
      if (kind === 'source' && sincePlay && relevel === null && !over()) {
        const upnp = s.upnpSource();
        if (upnp !== null && s.source === upnp && before !== upnp) {
          relevel = this._timers.setTimeout(() => {
            if (over() || s.power === false || s.source !== upnp) return;
            try {
              this._log('setting the zone levels again');
              this._setLevels(s);
            } catch (err) {
              this._log(`setting the zone levels again: ${err.message}`);
            }
          }, this._timing.relevelMs);
        }
      }
      if (sourceId !== null) {
        if (kind === 'title') evidence.titles.set(sourceId, s.track(sourceId).title);
        else if (kind === 'progress' && sincePlay) evidence.samples.push({ sourceId, value: s.track(sourceId).progress });
      }
      if (!sincePlay) return;
      const upnp = s.upnpSource();
      if (kind === 'mute' || kind === 'power') {
        const was = kind === 'mute' ? muted : standby;
        const is = known(kind) ? (kind === 'mute' ? s.mute === true : s.power === false) : null;
        if (kind === 'mute') muted = is;
        else standby = is;
        if (was === false && is === true && plays(s, upnp)) change = kind;
        else if (change === kind && is !== true) change = null;
      }
      // Still unknown, as at Play on a stereo just woken: known once it is awake, from what it reported since.
      if (muted === null && known('mute')) muted = s.mute === true;
      if (standby === null && known('power')) standby = s.power === false;
      if (change !== null && current() && plays(s, upnp) && playsFromStart(evidence.samples, upnp, HEARD_S) && !over()) {
        const silenced = change;
        change = null;
        this._silence(silenced); // if that silences it, the alarm turns quiet
      }
    });
    try {
      await this._upnp.stop(renderer).catch((err) => this._log(`before playing: ${err.message}`));
      if (over()) return {};
      this._changed.played = true;
      this._played.set(renderer.udn, renderer);
      await this._upnp.setUri(renderer, url, didl({ title, artist: this._artist, album: this._album, url, mime: this._mime }));
      if (over()) return {};
      if (!leveled) this._applyLevels(stereo);
      before = stereo.source;
      connection = stereo.connected ? stereo.connection : null;
      muted = known('mute') ? stereo.mute === true : null;
      standby = known('power') ? stereo.power === false : null;
      sincePlay = true;
      this._playAt = this._now();
      await this._upnp.play(renderer);
      if (over()) return {};
      if (leveled) this._applyLevels(stereo);
      this._status.attempts += 1;
      this._status.title = title;
      this._log(`playing "${title}" on ${renderer.location}, renderer ${renderer.udn} (${found.by})`);
      this._setState('playing');
      const confirmed = await this._until(() => current() && confirms(stereo, title, evidence, this._set), this._timing.confirmMs, { turn });
      if (over()) return {};
      if (!confirmed) {
        // It plays, and none of the zones chosen has a volume: in every zone from now on, rather than unheard.
        if (this._zones && current() && confirms(stereo, title, evidence)) {
          this._zones = null;
          this._log('no volume in the zones chosen: every zone from now on');
        }
        return { reason: 'the stereo did not report the alarm playing', location: renderer.location };
      }
      this._log(`"${title}" confirmed ${((this._now() - this._playAt) / 1000).toFixed(1)} s after Play`);
      if (udn === null) {
        fusion.udn = renderer.udn;
        fusion.udnFor = stereo.serial;
        this._log(`paired with renderer ${renderer.udn} (${renderer.friendlyName || 'no name'}), by ${found.by}`);
      }
      this._status.played = this._set;
      this._setState('confirmed');
      const upnp = stereo.upnpSource();
      const own = evidence.samples.filter((p) => p.sourceId === upnp);
      return { confirmed: true, stereo, title, progress: own[own.length - 1].value, connection };
    } catch (err) {
      return { reason: `UPnP ${err.message}`, location: renderer.location };
    } finally {
      this._timers.clearTimeout(relevel);
      unwatch();
    }
  }

  /**
   * Quiet: the alarm's sound, refused from quiet() on (_serve()), is no
   * longer served at all, a download under way cut too, so that nothing
   * plays it (a stereo's player resumes its last track as it comes back
   * on). The stereo shows the title as it plays the silent track, the
   * show counted once the stereo reports it (_show()), then kept going
   * (_guard()): played again whenever the stereo's player drops it,
   * avoiding the port that failed, with the alarm's backoff. Until a try
   * finds the stereo on, or turns it on, holdMs pass first, as a hold of the
   * power button, which mutes the stereo, puts it in standby 1 to 2 s
   * later. What is done at the stereo after is left as it is (_left()),
   * until the next title, which does not undo it: that is shown on a stereo
   * a person muted, left muted, but not in standby or on another source.
   * As tracked here, from the silence's first Play, while the stereo is on
   * and not booting, a change to muted is a person's (this._quiet.muted),
   * and so is another source once it was on its UPnP source
   * (this._quiet.upnp). Resolves as the alarm stops, turns or sounds again.
   */
  async _quietly() {
    const turn = this._turn;
    const title = this._quietTitle;
    const quiet = this._quiet;
    const over = () => this._stopping || this._turn !== turn;
    const unwatch = this._network.watch((s, kind) => {
      if (s !== this._stereo || quiet.mute === null) return;
      const awake = s.power === true && !this._booting();
      if (kind === 'mute') {
        if (awake && s.mute === true && !quiet.mute) quiet.muted = true;
        quiet.mute = s.mute === true;
      }
      if (awake && s.source !== null && s.source === s.upnpSource()) quiet.upnp = true;
    });
    try {
      this._setState('quiet');
      if (this._server !== null && this._server.file === this._file) {
        await this._server.close();
        this._server = null;
      }
      await this._stopPlayed();
      if (!quiet.on) await this._until(() => false, this._timing.holdMs, { turn });
      let failures = 0; // shows in a row that did not count
      let misses = 0; // shows that would have counted but for their picture
      let first = true; // the title's first show
      while (!over()) {
        let result;
        try {
          result = await this._show(title, turn, over, { picture: misses < 2, first });
        } catch (err) {
          result = { reason: err.message };
        }
        first = false;
        if (over()) break;
        if (result.left) {
          this._log(`${result.left}: left as it is, until the next title`);
          break;
        }
        if (result.shown) {
          const after = `${((this._now() - this._playAt) / 1000).toFixed(1)} s after Play`;
          this._log(`"${title}" shown ${after}${result.pictured ? '' : ', with no picture in 3 tries'}`);
          this._avoid = [];
          failures = 0;
          const lost = await this._guard(result);
          if (lost === null) break; // stopped, turned, or left as it is
          this._avoid = [result.location];
          this._log(`${lost}: showing "${title}" again`);
          continue;
        }
        if (result.picture === false) misses += 1;
        if (result.location) this._avoid = [result.location];
        const delay = this._timing.retryMs[Math.min(failures, this._timing.retryMs.length - 1)];
        failures += 1;
        this._log(`${result.reason}; showing it again in ${(delay / 1000).toFixed(1)} s`);
        await this._until(() => false, delay, { turn });
      }
      await this._switch(turn);
    } finally {
      unwatch();
    }
  }

  /**
   * One show of `title`: the silent track played, with the levels as they
   * are, and counted once the stereo reports, on its UPnP source, still the
   * current one, on the connection open at Play: the title, from before the
   * track is stopped and set (the stereo can report it as it is set, and not
   * again); the track playing from its start (playsFromStart()); with
   * `picture`, its picture, whole, as last reported since then; and, once
   * this show unmuted it, its mute off. A stereo in standby is woken until a
   * try finds it on, or turns it on (this._quiet.on), and as it boots after.
   * As it reports the title, a muted stereo is unmuted, as its mute would
   * hide it (the track is silent), unless a person muted it, or its mute
   * before the alarm is unknown. What a person did at the stereo is left as
   * it is (_left()): checked as the show starts, before the player is
   * stopped, before the track is set and before Play, and once the stereo
   * shows the title.
   * The wait ends early once the stereo clears the title it showed.
   * { shown, stereo, title, progress, connection, location, pictured };
   * else { reason, location, picture: false when that alone was missing },
   * { left } with why it is left as it is, or {} once over().
   */
  async _show(title, turn, over, { picture, first }) {
    const quiet = this._quiet;
    const before = this._stereo === null ? null : this._left(this._stereo, { first });
    if (before) return { left: before };
    const set = await this._setUp(over, { wake: !quiet.on || this._booting() });
    if (!set) return {};
    if (set.standby) return { left: 'the stereo is in standby' };
    quiet.on = true;
    if (!set.renderer) return set;
    const { stereo, renderer } = set;
    const { location } = renderer;
    const titled = new Set(); // the sources that reported a title since before the track was stopped and set
    const pictures = new Map(); // source id -> whether its picture last reported since then came whole (it comes again with each status)
    const samples = []; // the progress reported since Play
    let sincePlay = false;
    const unwatch = this._network.watch((s, kind, sourceId) => {
      if (s !== stereo || sourceId === null) return;
      if (kind === 'title') titled.add(sourceId);
      else if (kind === 'picture') pictures.set(sourceId, s.track(sourceId).picture === true);
      else if (kind === 'progress' && sincePlay) samples.push({ sourceId, value: s.track(sourceId).progress });
    });
    try {
      const left = () => this._left(stereo, { first });
      if (!(await this._loadSilent(renderer, title, () => over() || left() !== null))) return over() ? {} : { left: left() };
      // The connection open at Play: on one opened since, the source can be stale until the stereo reports it.
      const connection = stereo.connected ? stereo.connection : null;
      const showing = () => {
        const upnp = stereo.upnpSource();
        return connection !== null && stereo.connected && stereo.connection === connection && upnp !== null && stereo.source === upnp &&
          titled.has(upnp) && sameText(stereo.track(upnp).title, title);
      };
      let unmuted = false; // by this show
      const playing = () => showing() && playsFromStart(samples, stereo.upnpSource());
      const heard = () => !unmuted || stereo.mute === false;
      const counted = () => playing() && heard() && (!picture || pictures.get(stereo.upnpSource()) === true);
      const cleared = () => stereo.upnpSource() !== null && !stereo.track(stereo.upnpSource()).title;
      const taken = () => this._left(stereo, { title });
      sincePlay = true;
      if (quiet.mute === null) quiet.mute = stereo.mute === true; // the silence's first Play
      this._playAt = this._now();
      await this._upnp.play(renderer);
      this._log(`showing "${title}" on ${location}`);
      if (await this._until(showing, this._timing.confirmMs, { turn })) {
        if (!over() && stereo.mute === true && !quiet.muted && showing() && this._snapshot !== null && this._snapshot.mute !== null) {
          stereo.setMute(false);
          this._changed.mute = true;
          unmuted = true;
          this._log(`the stereo reports "${title}": unmuted, as its mute would hide it`);
        }
        await this._until(() => counted() || taken() || cleared(), this._playAt + this._timing.confirmMs - this._now(), { turn });
        if (!over() && taken()) return { left: taken() };
      }
      if (over()) return {};
      if (counted()) {
        const upnp = stereo.upnpSource();
        const own = samples.filter((p) => p.sourceId === upnp);
        return { shown: true, stereo, title, progress: own[own.length - 1].value, connection, location, pictured: pictures.get(upnp) === true };
      }
      if (playing() && !heard()) return { reason: `the stereo stays muted over "${title}"`, location };
      if (playing()) return { reason: `the stereo shows "${title}" without its picture`, location, picture: false };
      return { reason: `the stereo does not show "${title}" playing`, location };
    } catch (err) {
      return { reason: `UPnP ${err.message}`, location };
    } finally {
      unwatch();
    }
  }

  /**
   * While quiet, what a person did at the stereo, to be left as it is; else
   * null. Before Play (no `title`): standby, once a try found the stereo on
   * or turned it on; a mute of theirs (this._quiet.muted) that holds, but
   * for a title's `first` show, as a new title is shown on it, muted; or
   * another source, once the stereo was on its UPnP source. Once it showed
   * `title`: standby, a mute of theirs, another source or another track
   * (takenFrom()). A stereo the alarm woke can report standby as it boots:
   * that is not a person's.
   */
  _left(stereo, { title = null, first = false } = {}) {
    const quiet = this._quiet;
    if (stereo.power === false) return quiet.on && !this._booting() ? 'the stereo is in standby' : null;
    if (quiet.muted && stereo.mute === true && !first) return 'the stereo was muted';
    if (title !== null) return takenFrom(stereo, title);
    return quiet.upnp && stereo.source !== stereo.upnpSource() ? 'another source took over' : null;
  }

  /**
   * Whether the stereo the alarm woke may still be starting, as it can
   * report standby meanwhile: from its report of power on until it reports
   * its mute, source and volumes (as _awaitRest() waits for), for wakeMs at
   * most.
   */
  _booting() {
    const at = this._wokeAt;
    return at !== null && this._now() - at < this._timing.wakeMs && !this._stereo.reportedSince(at, 'mute', 'source', 'volumes');
  }

  /**
   * Serves the silent track, and sets it on the renderer, titled `title`:
   * whether it got that far, false once halted(), as checked before the
   * renderer is stopped, before the track is set, and after.
   */
  async _loadSilent(renderer, title, halted) {
    const url = await this._serve(renderer, await silentSound());
    if (halted()) return false;
    await this._upnp.stop(renderer).catch((err) => this._log(`before showing: ${err.message}`));
    if (halted()) return false;
    this._changed.played = true;
    this._played.set(renderer.udn, renderer);
    await this._upnp.setUri(renderer, url, didl({ title, url, mime: 'audio/mpeg' }));
    return !halted();
  }

  /** Resolves once the alarm stops, or turns from `turn`. */
  _switch(turn) {
    return new Promise((resolve) => {
      const wake = () => {
        if (!this._stopping && this._turn === turn) return;
        this._wakers.delete(wake);
        resolve();
      };
      this._wakers.add(wake);
      wake();
    });
  }

  /**
   * The stereo to use, among those that answer once it starts to look: the
   * one configured (by serial number, or by unit name), else the only one,
   * else the one with the lowest serial number. It probes every probeMs,
   * and at once connects to each stereo with an address, which asks for its
   * status: those heard before, and those only remembered, at the address
   * an earlier run kept, as a stereo can stop answering probes and still
   * answer there. One configured by serial number is taken as soon as it
   * answers; otherwise those heard before all get to answer before one is
   * taken, or with none, one only remembered; with none of either, the
   * whole of findMs passes. A stereo counts only while it has an address:
   * one that another stereo announces is no longer its own (_moved()). As
   * the stereo that answers at an address can be another that has taken
   * it, one that has not announced itself counts only once probeMs have
   * passed, by when the probes have been answered. The one taken stays
   * connected, the others not. With none found, or the one taken not
   * connected, the stereos' UPnP players are searched for (at most once a
   * round: FusionNetwork.search()), as they give a stereo's address even if
   * it no longer answers probes.
   */
  async _findStereo() {
    const network = this._network;
    if (this._stereo) {
      if (!this._stereo.connected) network.search();
      return this._stereo;
    }
    const want = this._want;
    const since = this._now();
    let settled = false; // probeMs have passed
    const heard = (s) => s.ip !== null && s.seenAt !== null && s.seenAt >= since && (settled || s.announcedAt !== null);
    const asked = network.known;
    const waited = asked.filter((s) => s.seenAt !== null); // not those only remembered
    const pick = () => pickStereo(network.stereos.filter(heard), want);
    // The stereo picked, once those heard before have all answered, or with none, one asked, unless it is the one configured by serial number.
    const answered = () => {
      const p = pick();
      return p && (p === 'several' || p.serial === want || (waited.length > 0 ? waited.every(heard) : asked.some(heard))) ? p : null;
    };
    let probe = null;
    const probing = () => {
      network.probe();
      probe = this._timers.setTimeout(probing, this._timing.probeMs);
    };
    for (const s of asked) {
      if (s.announcedAt === null) this._log(`stereo ${s.serial} has not answered probes: trying its last address, ${s.ip}`);
      s.connect();
    }
    this._asked = { at: since, serials: new Set(asked.map((s) => s.serial)) };
    probing();
    let found;
    try {
      const first = Math.min(this._timing.probeMs, this._timing.findMs);
      found = await this._until(answered, first);
      settled = true;
      if (!found && !this._stopping) found = await this._until(answered, this._timing.findMs - first);
    } finally {
      this._timers.clearTimeout(probe);
    }
    if (!found && !this._stopping) found = pick();
    for (const s of asked) if (s !== found) s.disconnect();
    if (this._stopping) throw new Error('stopped');
    if (found === 'several') throw new Error(`several Fusion stereos named ${want} on the network`);
    if (!found) {
      network.search();
      throw new Error(want === null ? 'no Fusion stereo answered on the network' : `no Fusion stereo ${want} answered on the network`);
    }
    this._stereo = found;
    if (!this._asked.serials.has(found.serial)) this._asked = { at: this._now(), serials: new Set([found.serial]) };
    found.connect();
    const count = network.stereos.filter(heard).length;
    const lowest = want === null && count > 1 ? `, the lowest serial number of ${count} on the network` : '';
    this._log(`stereo ${found.serial} at ${found.ip}${found.name ? ` (${found.name})` : ''}${lowest}`);
    return found;
  }

  /**
   * Turns the stereo on: resolves once it reports on, after powerOnMs, or,
   * if `stoppable`, as soon as the alarm stops.
   */
  async _turnOn(stereo, { stoppable = true } = {}) {
    let sentAt = this._now();
    stereo.setPower(true);
    const deadline = sentAt + this._timing.powerOnMs;
    while (!(stoppable && this._stopping) && stereo.power !== true && this._now() < deadline) {
      // Standby, reported since it was sent: it was lost, as on a connection that dropped, and goes again once
      // a connection is open, so that none waits in the queue.
      if (stereo.power === false && stereo.reportedSince(sentAt, 'power') && stereo.connected) {
        sentAt = this._now();
        stereo.setPower(true);
      }
      stereo.requestStatus();
      await this._until(() => stereo.power === true, Math.min(this._timing.pollMs, deadline - this._now()), { stoppable });
    }
  }

  /**
   * Once the stereo is on, waits for it to report its mute, source and
   * volumes since `since` (an MS-RA770 takes about 6 s): asks for them
   * every statusMs, for up to wakeMs, or, if `stoppable`, until the alarm
   * stops. A report of standby meanwhile does not end the wait.
   */
  async _awaitRest(stereo, since, { stoppable = true } = {}) {
    const wakeBy = since + this._timing.wakeMs;
    const awake = () => stereo.reportedSince(since, 'mute', 'source', 'volumes');
    while (!(stoppable && this._stopping) && !awake() && this._now() < wakeBy) {
      stereo.requestStatus();
      await this._until(awake, Math.min(this._timing.statusMs, wakeBy - this._now()), { stoppable });
    }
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

  /** Leaves as they are the zones that the stereo's volumes, reported since a monotonic time, leave out. */
  _skipZonesLeftOut(stereo, since) {
    if (!stereo.reportedSince(since, 'volumes')) return;
    this._levels = this._levels.map((level, z) => {
      if (level === null || stereo.reportedSince(since, ZONE_VOLUMES[z])) return level;
      this._log(`zone ${z + 1}: not reported, left as it is`);
      return null;
    });
  }

  /**
   * What the alarm changes, as the stereo reports it before any change.
   * Given `before`, what an earlier alarm found on it and could not put
   * back, that goes back instead, as the stereo is still as that one left
   * it; the zones that alarm left as they were stay so.
   */
  async _takeSnapshot(stereo, before = null) {
    // The answer to the status request its connection made, if it was asked, will do.
    const asked = this._asked;
    let since = asked && asked.serials.has(stereo.serial) ? asked.at : null;
    for (let i = 0; i < 2 && !this._stopping; i++) {
      if (since === null || i > 0) {
        if (since === null) since = this._now();
        stereo.requestStatus();
      }
      if (await this._until(() => this._complete(stereo, since), this._timing.statusMs)) break;
    }
    if (before) {
      this._adopt(before);
      // A zone with no volume, while others have one, is one it left out.
      if (before.volumes.some((v) => v !== null)) this._levels = this._levels.map((level, z) => (before.volumes[z] === null ? null : level));
      this._log(`before the alarm, as an earlier one found it: ${JSON.stringify(this._snapshot)}`);
      return;
    }
    if (this._stopping) return;
    this._snapshot = this._reported(stereo, since);
    this._skipZonesLeftOut(stereo, since);
    this._log(`before the alarm: ${JSON.stringify(this._snapshot)}`);
  }

  async _powerOn(stereo) {
    this._log('turning the stereo on');
    this._changed.poweredOn = true;
    await this._turnOn(stereo);
    if (stereo.power === true) this._wokeAt = this._now(); // it starts as it reports power on
    if (this._stopping) return;
    if (stereo.power !== true) throw new Error('the stereo did not turn on');
    // The settings missing from the snapshot, as reported once on, until the alarm changes anything (levels or Play):
    // asked for every statusMs, and waited for up to wakeMs, so that they can be put back. A report of standby
    // meanwhile does not end the wait. A snapshot given is not completed: the stereo is no longer as it was then.
    const snapshot = this._snapshot;
    const untouched = !this._adopted && !this._changed.mute && !this._changed.played;
    if (untouched && (snapshot.mute === null || snapshot.source === null || snapshot.volumes.includes(null))) {
      const since = this._now();
      await this._awaitRest(stereo, since);
      if (this._stopping) return;
      const now = this._reported(stereo, since);
      if (snapshot.mute === null) snapshot.mute = now.mute;
      if (snapshot.source === null) snapshot.source = now.source;
      snapshot.volumes = snapshot.volumes.map((v, z) => (v === null ? now.volumes[z] : v));
      this._skipZonesLeftOut(stereo, since);
      this._log(`before the alarm, once on: ${JSON.stringify(snapshot)}`);
      this._keepSnapshot();
    }
  }

  /** Hands the snapshot to onSnapshot, if there is one. */
  _keepSnapshot() {
    if (!this._snapshot || !this._onSnapshot) return;
    const before = { ...this._snapshot, volumes: [...this._snapshot.volumes] };
    try {
      this._onSnapshot({ serial: this._stereo.serial, ip: this._stereo.ip, before });
    } catch (err) {
      this._log(`onSnapshot: ${err.message}`);
    }
  }

  /** Unmutes, and sets each zone's alarm level. */
  _applyLevels(stereo) {
    stereo.setMute(false);
    this._changed.mute = true;
    this._leveled = true;
    this._setLevels(stereo);
  }

  /**
   * Sets each zone's alarm level, within the zone's limit. The silent ones
   * go first: of two linked on the stereo, which has not said so, one chosen
   * then sounds in both, rather than in neither.
   */
  _setLevels(stereo) {
    const levels = chosenLevels(stereo, this._levels, this._zones);
    const zones = levels.flatMap((level, zone) => (level === null ? [] : [zone]));
    for (const zone of [...zones.filter((z) => levels[z] === 0), ...zones.filter((z) => levels[z] > 0)]) {
      stereo.setZoneVolume(zone, zoneLevel(stereo, zone, levels[zone]));
      this._changed.volumes.add(zone);
    }
    if (this._zones) this._log(`zone volumes: ${levels.map((level) => (level === null ? 'as it is' : level)).join(', ')}`);
    this._set = levels;
  }

  /**
   * The URL of the alarm's sound, or of `sound` ({ file, data }), served on
   * the local address that reaches the renderer. The alarm's sound is
   * refused while the alarm is quiet or stopping: a stereo's player can
   * fetch it by itself, as it resumes its last track, or for a Play sent
   * before.
   */
  async _serve(renderer, sound = { file: this._file }) {
    const host = await localAddressFor(renderer.address);
    const server = this._server;
    if (server && server.listening && server.host === host && server.file === sound.file) return server.url;
    if (server) await server.close();
    const allow = sound.file === this._file ? () => this._quietTitle === null && !this._stopping : undefined;
    this._server = new MediaServer({ ...sound, allow, log: this._fusion.log });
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
   * While the alarm plays, or quiet, the silent track: resolves with why it
   * stopped playing (it ended, it stalled, and while the alarm sounds,
   * what was done at the stereo: takenFrom()), or with null once the alarm
   * stops or turns. While it sounds, the stereo muted, or put in standby,
   * on the connection it confirmed the alarm on, asks onSilence() whether
   * that silences the alarm: if not, a mute is left so, and the alarm plays
   * again from standby. Quiet, what a person did at the stereo (_left()) is
   * left as it is: null, once logged.
   */
  _guard({ stereo, title, progress, connection }) {
    const turn = this._turn;
    const quiet = this._quietTitle !== null;
    const what = quiet ? 'the silent track' : 'the alarm';
    return new Promise((resolve) => {
      let last = progress;
      let advancedAt = this._now();
      let finished = false;
      let timer = null;
      // As last reported: a silence is a change to muted, or to standby.
      let muted = stereo.mute === true;
      let standby = stereo.power === false;
      const finish = (reason) => {
        if (finished) return;
        finished = true;
        this._timers.clearTimeout(timer);
        unwatch();
        this._wakers.delete(wake);
        resolve(reason);
      };
      const wake = () => {
        if (this._stopping || this._turn !== turn) finish(null);
      };
      const silenced = (kind) => {
        const changed = (kind === 'mute' && stereo.mute === true && !muted) || (kind === 'power' && stereo.power === false && !standby);
        muted = stereo.mute === true;
        standby = stereo.power === false;
        return changed && connection !== null && stereo.connected && stereo.connection === connection;
      };
      // Its own end: its title cleared, paused or stopped, or gone back.
      const ended = (kind, sourceId) => {
        if (sourceId !== stereo.upnpSource()) return null;
        const track = stereo.track(sourceId);
        if (kind === 'title' && !track.title) return `${what} ended`;
        if (kind === 'media' && (track.state === 'paused' || track.state === 'stopped')) return `${what} ended`;
        if (kind === 'progress' && track.progress !== null) {
          if (track.progress < last - 1) return `${what} ended`;
          if (track.progress > last) {
            last = track.progress;
            advancedAt = this._now();
          }
        }
        return null;
      };
      const unwatch = this._network.watch((s, kind, sourceId) => {
        if (s !== stereo) return;
        if (!quiet && silenced(kind)) this._silence(kind); // if that silences it, it turns quiet, ending this guard
        if (finished) return;
        const left = quiet ? this._left(stereo, { title }) : null;
        if (left) {
          this._log(`${left}: left as it is, until the next title`);
          finish(null);
          return;
        }
        const reason = (quiet ? null : takenFrom(stereo, title)) || ended(kind, sourceId);
        if (reason) finish(reason);
      });
      const tick = () => {
        const idle = this._now() - advancedAt;
        if (idle >= this._timing.stallMs) finish(`${what} stopped playing`);
        else timer = this._timers.setTimeout(tick, this._timing.stallMs - idle);
      };
      wake();
      if (finished) return;
      this._wakers.add(wake);
      timer = this._timers.setTimeout(tick, this._timing.stallMs);
    });
  }

  /** The stereo was muted, or put in standby, as it played the alarm: onSilence() says whether that silences it. */
  _silence(kind) {
    if (!this._onSilence) return;
    try {
      if (this._onSilence() === true) this._log(`silenced at the stereo, ${kind === 'mute' ? 'muted' : 'put in standby'}`);
    } catch (err) {
      this._log(`onSilence: ${err.message}`);
    }
  }

  /**
   * Stops the renderers played on, then sets back what the alarm changed
   * (zone volumes, source, mute, then power) and checks the stereo's
   * readback, sending again what it does not report. The source goes no
   * sooner than afterPlayMs after the latest Play. A stereo in standby
   * plays nothing: its renderers are left.
   */
  async _restore() {
    const unrestored = [];
    const standby = this._stereo !== null && this._stereo.power === false;
    for (const renderer of standby ? [] : this._played.values()) {
      if (!(await this._stopRenderer(renderer))) unrestored.push(`renderer ${renderer.udn} (may still be playing)`);
    }
    if (this._server) {
      await this._server.close();
      this._server = null;
    }
    if (this._snapshot) {
      if (this._stereo) {
        unrestored.push(...(await this._restoreStereo(this._stereo, this._snapshot)));
      } else {
        unrestored.push('the stereo, not found');
        this._status.reached = false;
      }
    }
    this._status.restored = unrestored.length === 0;
    this._status.unrestored = unrestored;
    this._log(unrestored.length ? `not restored: ${unrestored.join(', ')}` : 'stereo restored');
  }

  /**
   * Sets the stereo back as before: what is not back. A stereo in standby
   * takes nothing but its power: it is turned on, given the rest once it
   * reports it, then put in standby again, where it was left. One that
   * does not turn on within powerOnMs is not reached, and gets none of the
   * rest. One the alarm woke within wakeMs is given its settings once it
   * reports them too.
   */
  async _restoreStereo(stereo, before) {
    // Each setting, in the order sent: what the stereo reports it in, whether it is back, and the command.
    const settings = [];
    const unknown = []; // changed, with nothing known to set back
    for (const zone of this._changed.volumes) {
      if (before.volumes[zone] === null) {
        unknown.push(`zone ${zone + 1} volume`);
        continue;
      }
      settings.push({
        what: `zone ${zone + 1} volume`,
        kind: ZONE_VOLUMES[zone],
        ok: () => stereo.volumes[zone] === before.volumes[zone],
        send: () => stereo.setZoneVolume(zone, before.volumes[zone]),
        always: true,
      });
    }
    if (this._changed.played) {
      if (before.source === null) unknown.push('source');
      else settings.push({ what: 'source', kind: 'source', ok: () => stereo.source === before.source, send: () => stereo.setSource(before.source), always: false, afterPlay: true });
    }
    if (this._changed.mute) {
      if (before.mute === null) unknown.push('mute');
      else settings.push({ what: 'mute', kind: 'mute', ok: () => stereo.mute === before.mute, send: () => stereo.setMute(before.mute), always: true });
    }
    const standby = { what: 'power', kind: 'power', ok: () => stereo.power === false, send: () => stereo.setPower(false), always: true, last: true };
    if (this._changed.poweredOn) {
      if (before.power === null) unknown.push('power');
      else if (before.power === false) settings.push(standby);
    }

    // One found as its connection opened, as at an address an earlier run kept, may not have reported its power yet.
    if (stereo.power === null && settings.length > 0) {
      stereo.requestStatus();
      await this._until(() => stereo.power !== null, this._timing.statusMs, { stoppable: false });
    }

    // Whether it answers on its connection while being put back: with nothing to send, it need not.
    const since = this._now();
    this._status.reached = settings.length === 0;
    const reached = () => {
      if (stereo.answeredAt !== null && stereo.answeredAt >= since) this._status.reached = true;
    };

    if (stereo.power === false && settings.some((s) => !s.last)) {
      this._log('the stereo is in standby: turning it on to put it back, then in standby again');
      await this._turnOn(stereo, { stoppable: false });
      if (stereo.power !== true) return [...unknown, ...settings.filter((s) => !s.last || !s.ok()).map((s) => s.what)];
      // Just on, it neither reports nor takes its settings for a while.
      await this._awaitRest(stereo, this._now(), { stoppable: false });
      if (!settings.includes(standby)) settings.push(standby);
    } else if (stereo.power === true && this._wokeAt !== null && settings.length > 0) {
      // Woken by the alarm, it may still be starting, as when stopped just after.
      await this._awaitRest(stereo, this._wokeAt, { stoppable: false });
    }

    // The settings not back, by the stereo's answer to a status request.
    const check = async (list) => {
      if (list.length === 0) return [];
      const since = this._now();
      const back = (s) => stereo.reportedSince(since, s.kind) && s.ok();
      stereo.requestStatus();
      await this._until(() => list.every(back), this._timing.restoreMs, { stoppable: false });
      reached();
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
    // Power goes last, once the rest is back.
    return [
      ...unknown,
      ...[
        ...(await sendAndCheck(settings.filter((s) => !s.last))),
        ...(await sendAndCheck(settings.filter((s) => s.last))),
      ].map((s) => s.what),
    ];
  }

  /** Resolves once afterPlayMs have passed since the latest Play, if any. */
  _afterPlay() {
    const ms = this._playAt === null ? 0 : this._playAt + this._timing.afterPlayMs - this._now();
    return ms > 0 ? this._until(() => false, ms, { stoppable: false }) : Promise.resolve();
  }

  /**
   * Stops the renderers played on, so that the alarm's sound stops even if
   * none is found again; none, on a stereo in standby. A failure is logged,
   * and the renderer stopped again when restoring.
   */
  async _stopPlayed() {
    if (this._stereo && this._stereo.power === false) return;
    for (const [udn, renderer] of [...this._played]) {
      try {
        await this._upnp.stop(renderer);
        this._played.delete(udn);
      } catch (err) {
        this._log(`stopping renderer ${udn}: ${err.message}`);
      }
    }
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

module.exports = { FusionAlarm, Alarm, confirms, alarmLevels, chosenLevels, soundFile, TIMING, BUILT_IN };
