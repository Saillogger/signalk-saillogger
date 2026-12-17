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
 * confirmed the alarm, can silence it (onSilence). While silenced, the
 * alarm is quiet: it keeps the stereo, and shows a title on it, with no
 * sound, until it sounds again or stops. A muted stereo shows its mute
 * over the title, so it is unmuted once it reports the first one.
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
  playerMs: 40000, // once the alarm woke the stereo, how long a quiet show looks for its player (an MS-RA770's took about 13 s)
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
 * Whether the stereo's reports confirm an attempt: its current source is
 * its UPnP source, unmuted; if the alarm raises any zone above 0, one of
 * those zones reports above 0; that source's title, reported since the
 * attempt began, is the attempt's; and its progress, reported since Play,
 * since it last went back, starts below START_S and has advanced by
 * ADVANCE_S or more.
 *
 * @param {object} evidence  { titles: Map(source id -> title), samples: [{ sourceId, value }] }
 * @param {Array} levels  the alarm's level for each zone (null: left as it is)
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
  const progress = evidence.samples.filter((s) => s.sourceId === upnp).map((s) => s.value);
  let start = 0;
  for (let i = 1; i < progress.length; i++) if (progress[i] < progress[i - 1]) start = i;
  return progress.length > start + 1 && progress[start] < START_S && progress[progress.length - 1] - progress[start] >= ADVANCE_S;
}

class FusionAlarm {
  /**
   * @param {object} app  the Signal K server: one alarm sounds at a time on each
   * @param {string} udn  the renderer to play on, instead of pairing one
   * @param {string} stereo  the stereo's serial number or unit name; else the only one, else the one with the lowest serial number
   * @param {object} network  FusionNetwork options: where it listens and probes, and its timing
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
    this.network = network instanceof FusionNetwork ? network : new FusionNetwork({ clock, log, ...network });
    this.upnp = upnp instanceof Upnp ? upnp : new Upnp({ log, ...upnp });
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
   * @param {string} quiet  a title: the alarm starts quiet, showing it (Alarm.quiet())
   * @param {function} onState  (status) on every change of state; by 'stopped', another alarm can sound
   * @param {function} onSnapshot  ({ serial, ip, before }) the stereo, and what the alarm found on it
   *   before it changes anything, and again once a stereo it turned on has reported the rest
   * @param {function} onSilence  () => whether the alarm is silenced: asked, at once, as the stereo
   *   is muted or put in standby once it confirmed the alarm; if so, quiet() is expected by its return
   * @param {object} earlier  { serial, before }, what an earlier alarm found on a stereo and could not
   *   put back: on that stereo, this alarm takes it as what it found, and puts it back
   */
  sound({
    file, title = null, artist = null, album = null, volume = DEFAULT_VOLUME, quiet = null, onState = null, onSnapshot = null, onSilence = null,
    earlier = null,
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
    file, mime, title, artist, album, levels, quiet = null, onState, onSnapshot = null, onSilence = null, stereo, before = null, putsBack = false,
    earlier = null, release = () => {},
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
    this._levels = levels;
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
    this._shown = null; // the title shown while quiet, once shown; null until then
    this._turn = 0; // turns once quiet, sounding again, or with another title to show
    this._wokeAt = null; // monotonic ms: when the alarm last woke the stereo (once it was on)
    this._stereo = null;
    this._snapshot = null; // the stereo before the alarm: { power, mute, source, volumes }
    this._adopted = false; // the snapshot given, not taken
    this._changed = { mute: false, volumes: new Set(), played: false, poweredOn: false };
    this._leveled = false; // the alarm's levels set, by an attempt (_applyLevels())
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
   * reached, muted }. `unconfirmed`: an attempt has failed, and it has been
   * trying for unconfirmedMs, longer than a stereo takes to wake from
   * standby (about 25 s).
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
    };
  }

  /**
   * Sets every zone's alarm level to `volume`, 0 to 24, for the next time
   * the alarm sets its levels, as it plays again. A zone left as it is
   * stays so.
   */
  setVolume(volume) {
    if (this._putsBack) return;
    const levels = alarmLevels(volume);
    this._levels = this._levels.map((level, zone) => (level === null ? null : levels[zone]));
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
   * track, from holdMs later (a hold of its power button puts it in
   * standby by then): woken from standby, and played again until it
   * reports the title, woken again if need be, for up to about playerMs;
   * what is done at it after is left so. Another title is shown the same
   * way until one is reported; after that, at once and once, unless the
   * stereo is in standby. Levels are left as they are, and so is mute, but
   * that a stereo muted as it plays the first title reported is unmuted,
   * as its mute would hide it (the track is silent).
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

  /** After quiet(): the alarm plays again at once, as a new attempt, its minute to be confirmed counted from now. */
  resume() {
    if (this._quietTitle === null || this._stopping) return;
    this._quietTitle = null;
    this._shown = null;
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
   * Resolves with predicate()'s first truthy value, checked now and after
   * each status message, or with null after ms, or as soon as the alarm
   * stops (unless the wait is part of stopping), or, given the `turn` it
   * started on, as soon as it turns.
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
      const check = () => {
        let value = null;
        try {
          value = predicate();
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
        await this._until(() => false, delay, { turn: this._turn });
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
      this._wokeAt = this._now();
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
   * alarm stops or turns.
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
      if (sourceId === null) return;
      if (kind === 'title') evidence.titles.set(sourceId, s.track(sourceId).title);
      else if (kind === 'progress' && sincePlay) evidence.samples.push({ sourceId, value: s.track(sourceId).progress });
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
      sincePlay = true;
      this._playAt = this._now();
      // The connection open at Play: the alarm is confirmed only while it still is, and a mute or standby on it, once confirmed, is done at the stereo.
      const connection = stereo.connected ? stereo.connection : null;
      const current = () => connection !== null && stereo.connected && stereo.connection === connection;
      await this._upnp.play(renderer);
      if (over()) return {};
      if (leveled) this._applyLevels(stereo);
      this._status.attempts += 1;
      this._status.title = title;
      this._log(`playing "${title}" on ${renderer.location}, renderer ${renderer.udn} (${found.by})`);
      this._setState('playing');
      const confirmed = await this._until(() => current() && confirms(stereo, title, evidence, this._levels), this._timing.confirmMs, { turn });
      if (over()) return {};
      if (!confirmed) return { reason: 'the stereo did not report the alarm playing', location: renderer.location };
      this._log(`"${title}" confirmed ${((this._now() - this._playAt) / 1000).toFixed(1)} s after Play`);
      if (udn === null) {
        fusion.udn = renderer.udn;
        fusion.udnFor = stereo.serial;
        this._log(`paired with renderer ${renderer.udn} (${renderer.friendlyName || 'no name'}), by ${found.by}`);
      }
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
   * Quiet: the stereo shows the title as it plays the silent track, once,
   * and again once the title changes. Resolves as the alarm stops, turns
   * or sounds again.
   */
  async _quietly() {
    const turn = this._turn;
    const title = this._quietTitle;
    this._setState('quiet');
    if (title !== this._shown) {
      let done = true;
      try {
        done = await this._show(title, turn, { wake: this._shown === null });
      } catch (err) {
        if (!this._stopping) this._log(`showing "${title}": ${err.message}`);
      }
      if (done && this._turn === turn) this._shown = title;
    }
    await this._switch(turn);
  }

  /**
   * Shows `title` on the stereo as its renderer plays the silent track,
   * with its levels as they are. The first title (`wake`) is shown holdMs
   * after the alarm stops playing, and done only once the stereo reports it
   * (_showFirst()). A later one is played at once, once, with no
   * confirmation, and a stereo in standby is left so; once the alarm
   * has woken it, its player can be slow to answer: it is looked for again,
   * about every 2 s, until playerMs after the wake. Whether it got through:
   * false once the alarm stops or turns. Throws when it cannot.
   */
  async _show(title, turn, { wake }) {
    const over = () => this._stopping || this._turn !== turn;
    await this._stopPlayed();
    if (over()) return false;
    if (wake) return this._showFirst(title, turn, over);
    let set = await this._setUp(over, { wake: false });
    while (set && set.reason && this._wokeAt !== null && this._now() - this._wokeAt < this._timing.playerMs) {
      const delay = this._timing.retryMs[0];
      this._log(`${set.reason}; looking again in ${(delay / 1000).toFixed(1)} s, as the stereo wakes`);
      await this._until(() => false, delay, { turn });
      if (over()) return false;
      set = await this._setUp(over, { wake: false });
    }
    if (!set) return false;
    if (set.standby) {
      this._log(`the stereo is in standby: "${title}" not shown`);
      return true;
    }
    if (!set.renderer) throw new Error(set.reason);
    const { renderer } = set;
    if (!(await this._loadSilent(renderer, title, over))) return false;
    this._playAt = this._now();
    await this._upnp.play(renderer);
    this._log(`showing "${title}" on ${renderer.location}`);
    return true;
  }

  /**
   * The first title. A hold of the stereo's power button starts as a
   * press, which mutes it, and so silences the alarm, then puts it in
   * standby 1 to 2 s later: so nothing is done for holdMs. Then the stereo
   * is woken from standby, plays the silent track, and is waited for to
   * report the title (_playFirst()). A player just woken can be slow to
   * answer, or play its first track untitled on a port that lingers. So
   * whatever fails, or with no report, it all goes again retryMs[0] later:
   * a stereo in standby woken again, and the renderer location that failed
   * avoided. It gives up, and throws, playerMs after the later of the end
   * of the wait and its first wake of the stereo.
   */
  async _showFirst(title, turn, over) {
    await this._until(() => false, this._timing.holdMs, { turn });
    if (over()) return false;
    const start = this._now();
    let wokeAt = null; // its first wake of the stereo
    for (;;) {
      let reason;
      let location = null; // of the renderer, as it failed
      try {
        const set = await this._setUp(over, { wake: true });
        if (!set) return false;
        if (set.reason) {
          reason = set.reason;
          location = set.location;
        } else {
          location = set.renderer.location;
          if (await this._playFirst(set, title, turn, over)) {
            this._avoid = [];
            return true;
          }
          if (over()) return false;
          reason = `the stereo did not report "${title}"`;
        }
      } catch (err) {
        if (over()) return false;
        reason = err.message;
      }
      if (location) this._avoid = [location];
      if (wokeAt === null && this._wokeAt !== null && this._wokeAt >= start) wokeAt = this._wokeAt;
      if (this._now() - (wokeAt === null ? start : wokeAt) >= this._timing.playerMs) throw new Error(reason);
      const delay = this._timing.retryMs[0];
      const waking = this._wokeAt !== null && this._now() - this._wokeAt < this._timing.playerMs;
      this._log(`${reason}; looking again in ${(delay / 1000).toFixed(1)} s${waking ? ', as the stereo wakes' : ''}`);
      await this._until(() => false, delay, { turn });
      if (over()) return false;
    }
  }

  /**
   * Plays the silent track titled `title`, and waits up to confirmMs for
   * the stereo to report that title on its UPnP source, still the current
   * one, on the connection open at Play: whether it did. A title counts
   * from before the track is stopped and set, as the stereo can report it
   * as it is set, and not again as it plays. A muted stereo shows its mute
   * over the title, so it is then unmuted, the track being silent: only if
   * it was muted as Play was sent, if it still shows the title (what came
   * with the report can have changed that), and if its mute before the
   * alarm is known, to be put back. A mute made since Play is left so.
   */
  async _playFirst({ stereo, renderer }, title, turn, over) {
    const titled = new Set(); // the sources that reported a title since before the track was stopped and set
    const unwatch = this._network.watch((s, kind, sourceId) => {
      if (s === stereo && kind === 'title') titled.add(sourceId);
    });
    try {
      if (!(await this._loadSilent(renderer, title, over))) return false;
      const muted = stereo.mute === true;
      // The connection open at Play: on one opened since, the source can be stale until the stereo reports it.
      const connection = stereo.connected ? stereo.connection : null;
      const current = () => connection !== null && stereo.connected && stereo.connection === connection;
      const showing = () => {
        const upnp = stereo.upnpSource();
        return current() && upnp !== null && titled.has(upnp) && stereo.source === upnp && sameText(stereo.track(upnp).title, title);
      };
      this._playAt = this._now();
      await this._upnp.play(renderer);
      this._log(`showing "${title}" on ${renderer.location}`);
      if (!(await this._until(showing, this._timing.confirmMs, { turn }))) return false;
      if (!over() && muted && stereo.mute === true && showing() && this._snapshot !== null && this._snapshot.mute !== null) {
        stereo.setMute(false);
        this._changed.mute = true;
        this._log(`the stereo reports "${title}": unmuted, as its mute would hide it`);
      }
      return true;
    } finally {
      unwatch();
    }
  }

  /** Serves the silent track, and sets it on the renderer, titled `title`: whether it got that far (false once over()). */
  async _loadSilent(renderer, title, over) {
    const url = await this._serve(renderer, await silentSound());
    if (over()) return false;
    await this._upnp.stop(renderer).catch((err) => this._log(`before showing: ${err.message}`));
    if (over()) return false;
    this._changed.played = true;
    this._played.set(renderer.udn, renderer);
    await this._upnp.setUri(renderer, url, didl({ title, url, mime: 'audio/mpeg' }));
    return !over();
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
   * and connects to each stereo heard before, which asks for its status.
   * One configured by serial number is taken as soon as it answers;
   * otherwise all of those heard before get to answer before one is taken,
   * and with none, the whole of findMs passes. A stereo only remembered,
   * at the address an earlier run kept, is connected to there once findMs
   * pass without an answer from it, unless another stereo has announced
   * that address meanwhile. The one taken stays connected, the others not.
   */
  async _findStereo() {
    if (this._stereo) return this._stereo;
    const network = this._network;
    const want = this._want;
    const since = this._now();
    const heard = (s) => s.seenAt !== null && s.seenAt >= since;
    const known = network.known.filter((s) => s.seenAt !== null);
    let remembered = network.known.filter((s) => s.seenAt === null);
    const pick = () => {
      const now = network.stereos.filter(heard);
      if (want === null) return now.reduce((lowest, s) => (!lowest || lowerSerial(s.serial, lowest.serial) ? s : lowest), null);
      const exact = now.find((s) => s.serial === want);
      if (exact) return exact;
      const hits = now.filter((s) => sameText(s.name, want));
      return hits.length > 1 ? 'several' : hits[0] || null;
    };
    // The stereo picked, once those asked have all answered, unless it is the one configured by serial number.
    const answered = (asked) => () => {
      const p = pick();
      return p && (p === 'several' || p.serial === want || (asked.length > 0 && asked.every(heard))) ? p : null;
    };
    let probe = null;
    const probing = () => {
      network.probe();
      probe = this._timers.setTimeout(probing, this._timing.probeMs);
    };
    for (const s of known) s.connect();
    this._asked = { at: since, serials: new Set(known.map((s) => s.serial)) };
    probing();
    let found;
    try {
      found = await this._until(answered(known), this._timing.findMs);
      // Not heard, its address not another's: tried at its last address.
      remembered = remembered.filter((s) => s.seenAt === null && s.ip !== null);
      if (!found && !this._stopping && remembered.length) {
        for (const s of remembered) this._log(`stereo ${s.serial} did not answer on the network: trying its last address, ${s.ip}`);
        this._asked = { at: this._now(), serials: new Set(remembered.map((s) => s.serial)) };
        for (const s of remembered) s.connect();
        found = await this._until(answered(remembered), this._timing.findMs);
      }
    } finally {
      this._timers.clearTimeout(probe);
    }
    if (!found && !this._stopping) found = pick();
    for (const s of [...known, ...remembered]) if (s !== found) s.disconnect();
    if (this._stopping) throw new Error('stopped');
    if (found === 'several') throw new Error(`several Fusion stereos named ${want} on the network`);
    if (!found) throw new Error(want === null ? 'no Fusion stereo answered on the network' : `no Fusion stereo ${want} answered on the network`);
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

  /** Sets each zone's alarm level, within the zone's limit. */
  _setLevels(stereo) {
    this._levels.forEach((level, zone) => {
      if (level === null) return;
      stereo.setZoneVolume(zone, zoneLevel(stereo, zone, level));
      this._changed.volumes.add(zone);
    });
  }

  /** The URL of the alarm's sound, or of `sound` ({ file, data }), served on the local address that reaches the renderer. */
  async _serve(renderer, sound = { file: this._file }) {
    const host = await localAddressFor(renderer.address);
    const server = this._server;
    if (server && server.listening && server.host === host && server.file === sound.file) return server.url;
    if (server) await server.close();
    this._server = new MediaServer({ ...sound, log: this._fusion.log });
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
   * While the alarm plays: resolves with why it stopped playing (another
   * source took over, it ended, it stalled, the stereo was turned off), or
   * with null once the alarm stops or turns. The stereo muted, or put in
   * standby, on the connection it confirmed the alarm on, asks onSilence()
   * whether that silences the alarm: if not, a mute is left so, and the
   * alarm plays again from standby.
   */
  _guard({ stereo, title, progress, connection }) {
    const turn = this._turn;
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
      const lost = (kind, sourceId) => {
        const upnp = stereo.upnpSource();
        if (stereo.power === false) return 'the stereo was turned off';
        if (stereo.source !== upnp) return 'another source took over';
        if (sourceId !== upnp) return null;
        const track = stereo.track(upnp);
        if (kind === 'title' && !sameText(track.title, title)) return track.title ? 'another track took over' : 'the alarm ended';
        if (kind === 'media' && (track.state === 'paused' || track.state === 'stopped')) return 'the alarm ended';
        if (kind === 'progress' && track.progress !== null) {
          if (track.progress < last - 1) return 'the alarm ended';
          if (track.progress > last) {
            last = track.progress;
            advancedAt = this._now();
          }
        }
        return null;
      };
      const unwatch = this._network.watch((s, kind, sourceId) => {
        if (s !== stereo) return;
        if (silenced(kind)) this._silence(kind); // quiet, it ends this guard
        if (finished) return;
        const reason = lost(kind, sourceId);
        if (reason) finish(reason);
      });
      const tick = () => {
        const idle = this._now() - advancedAt;
        if (idle >= this._timing.stallMs) finish('the alarm stopped playing');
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

module.exports = { FusionAlarm, Alarm, confirms, alarmLevels, soundFile, TIMING, BUILT_IN };
