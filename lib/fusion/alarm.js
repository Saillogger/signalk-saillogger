/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * An alarm on a Fusion stereo. It plays a sound file on the stereo's UPnP
 * renderer and drives the stereo over NMEA 2000: power, mute and zone
 * volumes. The alarm counts as playing only once the stereo reports on
 * NMEA 2000 its UPnP source playing this attempt's title, unmuted, with
 * the progress advancing. Until stopped it plays the sound again whenever
 * it ends or something else takes the stereo, and once stopped it puts the
 * stereo back as it found it. What it found can be kept (onSnapshot), for
 * putBack() to set back after a restart.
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
const { FusionBus, deviceInfo, fusionPlayers, ZONES, MAX_VOLUME } = require('./stereo');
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

const TIMING = {
  findMs: 5000, // for a stereo to report on NMEA 2000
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
};

// One alarm at a time on each Signal K server.
const sounding = new WeakMap(); // app -> Alarm

/**
 * Whether a Signal K server takes NMEA 2000 output keyed by canboat field
 * ids: 2.15 and later. A version that cannot be read gives `unknown`.
 */
function takesFieldIds(app, unknown = true) {
  const version = app && app.config ? app.config.version : undefined;
  const m = typeof version === 'string' ? /^(\d+)\.(\d+)\./.exec(version.trim()) : null;
  if (!m) return unknown; // by default, assumed current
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
   * @param {object} app  the Signal K server
   * @param {string} udn  the renderer to play on, instead of pairing one
   * @param {number|string} stereo  the stereo's NMEA 2000 address (0 to 253) or unit name; else the one at the lowest address
   * @param {object} upnp  Upnp options: search targets and timeouts
   * @param {object} timing  any of TIMING
   * @param {object} timers  { setTimeout, clearTimeout }
   */
  constructor(app, { log = () => {}, clock = new Clock(), udn = null, stereo = null, upnp = {}, timing = {}, timers = null } = {}) {
    if (!takesFieldIds(app)) throw new Error(`Fusion alarms need Signal K 2.15 or later, not ${app.config.version}`);
    if (typeof stereo === 'number' && !(Number.isInteger(stereo) && stereo >= 0 && stereo <= 253)) {
      throw new Error(`stereo: ${stereo} is not an NMEA 2000 address from 0 to 253`);
    }
    this.app = app;
    this.log = log;
    this.clock = clock;
    this.udn = udn; // the renderer's: the one given, else the one an alarm was last confirmed on
    this.udnFor = null; // the address of the stereo that alarm played on; null for a renderer given
    this.stereo = stereo;
    this.timing = { ...TIMING, ...timing };
    this.timers = timers || { setTimeout, clearTimeout };
    this.bus = new FusionBus({ app, clock, log });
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
   * @param {function} onState  (status) on every change of state; by 'stopped', another alarm can sound
   * @param {function} onSnapshot  ({ address, before }) what the alarm found on the stereo, before
   *   it changes anything, and again once a stereo it turned on has reported the rest
   */
  sound({ file, title = null, artist = null, album = null, volume = DEFAULT_VOLUME, onState = null, onSnapshot = null } = {}) {
    if (sounding.has(this.app)) throw new Error('a Fusion alarm is already sounding');
    const sound = soundFile(file);
    const levels = alarmLevels(volume);
    return this._start({
      ...sound,
      title: cleanText(title) || sound.title || 'Alarm',
      artist: cleanText(artist, 128) || null,
      album: cleanText(album, 128) || null,
      levels,
      onState,
      onSnapshot,
    });
  }

  /**
   * Sets the stereo at NMEA 2000 `address` back to `before`, as an earlier
   * alarm's onSnapshot gave it: one attempt, as an alarm puts the stereo
   * back once stopped. The Alarm, already running. Throws while another
   * alarm sounds.
   */
  putBack({ address, before }, { onState = null } = {}) {
    if (sounding.has(this.app)) throw new Error('a Fusion alarm is already sounding');
    return this._start({ stereo: address, before, onState });
  }

  _start(options) {
    this.bus.attach();
    const alarm = new Alarm(this, {
      ...options,
      // Before it reports 'stopped', so that onState can sound another alarm.
      release: () => {
        if (sounding.get(this.app) === alarm) sounding.delete(this.app);
        if (this._alarm === alarm) {
          this._alarm = null;
          this.bus.detach();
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

  /** Stops any alarm: resolves once the stereo is restored and, unless another alarm sounds by then, nothing listens. */
  async close() {
    if (this._alarm) await this._alarm.stop();
    if (!this._alarm) this.bus.detach();
  }
}

class Alarm {
  constructor(fusion, { file, mime, title, artist, album, levels, onState, onSnapshot = null, stereo, before = null, release = () => {} }) {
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
    this._levels = levels;
    this._onState = typeof onState === 'function' ? onState : null;
    this._onSnapshot = typeof onSnapshot === 'function' ? onSnapshot : null;
    this._want = stereo === undefined ? fusion.stereo : stereo; // the stereo configured
    this._putsBack = before !== null; // only puts `before` back
    this._release = release;
    this._stopping = false;
    this._wakers = new Set();
    this._stereo = null;
    this._snapshot = null; // the stereo before the alarm: { power, mute, source, volumes }
    this._changed = { mute: false, volumes: new Set(), played: false, poweredOn: false };
    if (before) {
      // Whatever is known of it goes back.
      this._snapshot = { ...before, volumes: [...before.volumes] };
      this._changed = {
        mute: before.mute !== null,
        volumes: new Set(before.volumes.flatMap((v, zone) => (v === null ? [] : [zone]))),
        played: before.source !== null,
        poweredOn: before.power === false,
      };
    }
    this._played = new Map(); // udn -> the renderer last played on with it, until stopped
    this._server = null;
    this._number = 0; // of the latest title
    this._avoid = []; // a renderer location that just failed
    this._playAt = null; // monotonic ms of the latest Play
    this._asked = null; // { at, addresses }: the stereos asked for their status, to find one
    this._status = {
      state: before ? 'stopping' : 'starting', // playing (not yet confirmed), confirmed, retrying, stopping, stopped
      reason: null,
      attempts: 0,
      failures: 0, // attempts in a row that did not play
      title: null,
      renderer: null,
      restored: null,
      unrestored: [],
    };
    this.finished = this._run();
  }

  get state() {
    return this._status.state;
  }

  /**
   * { state, reason, attempts, failures, title, stereo: { address, name },
   * renderer: { udn, location }, restored, unrestored, muted }
   */
  status() {
    const stereo = this._stereo;
    return {
      ...this._status,
      stereo: stereo ? { address: stereo.address, name: stereo.name } : null,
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
      for (const wake of [...this._wakers]) wake();
    }
    return this.finished.then(() => this.status());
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
    try {
      if (this._putsBack) await this._findStereo();
      while (!this._putsBack && !this._stopping) {
        let result;
        try {
          result = await this._attempt();
        } catch (err) {
          result = { reason: err.message };
        }
        if (this._stopping) break;
        if (result.confirmed) {
          this._status.failures = 0;
          this._avoid = [];
          const lost = await this._guard(result);
          if (lost === null) break;
          this._log(`${lost}: playing it again`);
          this._setState('retrying', lost);
          continue;
        }
        if (result.location) this._avoid = [result.location];
        const delay = this._timing.retryMs[Math.min(this._status.failures, this._timing.retryMs.length - 1)];
        this._status.failures += 1;
        this._log(`${result.reason}; trying again in ${(delay / 1000).toFixed(1)} s`);
        this._setState('retrying', result.reason);
        await this._until(() => false, delay);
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

  /** One attempt: { confirmed, title, progress } once the stereo confirms it; otherwise { reason, location }. */
  async _attempt() {
    const stereo = await this._findStereo();
    if (!this._snapshot) {
      await this._takeSnapshot(stereo);
      this._keepSnapshot();
    }
    if (this._stopping) return {};
    if (stereo.power !== true) await this._powerOn(stereo);
    if (this._stopping) return {};

    const fusion = this._fusion;
    const info = deviceInfo(fusion.app, stereo.address, stereo.providerId) || {};
    // The renderer given, else the one confirmed with this stereo, else one paired again.
    const udn = fusion.udnFor === null || fusion.udnFor === stereo.address ? fusion.udn : null;
    const found = await this._upnp.find({
      udn,
      serial: info.modelSerialCode ?? null,
      name: stereo.name || info.installationDescription2 || null,
      avoid: this._avoid,
    });
    if (this._stopping) return {};
    if (found.error) return { reason: found.error, location: found.location || null };
    const renderer = found.renderer;
    await this._stopOthers(renderer);
    if (this._stopping) return {};
    this._status.renderer = { udn: renderer.udn, location: renderer.location };
    const url = await this._serve(renderer);
    if (this._stopping) return {};

    const title = this._nextTitle(stereo);
    // The alarm's levels: before the first Play, and after each later one;
    // and the zone levels again relevelMs after a Play switches the stereo
    // to its UPnP source, unless it has left it by then.
    const leveled = this._changed.mute; // by an earlier attempt
    const evidence = { titles: new Map(), samples: [] };
    let sincePlay = false;
    let before = null; // the stereo's source at Play
    let relevel = null; // the timer, once a Play has switched the stereo to UPnP
    const unwatch = this._bus.watch((s, kind, sourceId) => {
      if (s !== stereo) return;
      if (kind === 'source' && sincePlay && relevel === null && !this._stopping) {
        const upnp = s.upnpSource();
        if (upnp !== null && s.source === upnp && before !== upnp) {
          relevel = this._timers.setTimeout(() => {
            if (this._stopping || s.power === false || s.source !== upnp) return;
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
      if (this._stopping) return {};
      this._changed.played = true;
      this._played.set(renderer.udn, renderer);
      await this._upnp.setUri(renderer, url, didl({ title, artist: this._artist, album: this._album, url, mime: this._mime }));
      if (this._stopping) return {};
      if (!leveled) this._applyLevels(stereo);
      before = stereo.source;
      sincePlay = true;
      this._playAt = this._now();
      await this._upnp.play(renderer);
      if (this._stopping) return {};
      if (leveled) this._applyLevels(stereo);
      this._status.attempts += 1;
      this._status.title = title;
      this._log(`playing "${title}" on ${renderer.location}, renderer ${renderer.udn} (${found.by})`);
      this._setState('playing');
      const confirmed = await this._until(() => confirms(stereo, title, evidence, this._levels), this._timing.confirmMs);
      if (this._stopping) return {};
      if (!confirmed) return { reason: 'the stereo did not report the alarm playing', location: renderer.location };
      this._log(`"${title}" confirmed ${((this._now() - this._playAt) / 1000).toFixed(1)} s after Play`);
      if (udn === null) {
        fusion.udn = renderer.udn;
        fusion.udnFor = stereo.address;
        this._log(`paired with renderer ${renderer.udn} (${renderer.friendlyName || 'no name'}), by ${found.by}`);
      }
      this._setState('confirmed');
      const upnp = stereo.upnpSource();
      const own = evidence.samples.filter((p) => p.sourceId === upnp);
      return { confirmed: true, stereo, title, progress: own[own.length - 1].value };
    } catch (err) {
      return { reason: `UPnP ${err.message}`, location: renderer.location };
    } finally {
      this._timers.clearTimeout(relevel);
      unwatch();
    }
  }

  /**
   * The stereo to use, among those reporting since asked: the one configured
   * (by address, or by unit name as it reports it or Signal K lists it),
   * else the one at the lowest address. The players Signal K lists and those
   * heard before, or the one configured by address, are asked for their
   * status; unless one is configured by address, all of them get to answer
   * before one is taken, and with none to ask, the whole of findMs passes.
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
      if (want === null) return now.reduce((lowest, s) => (!lowest || s.address < lowest.address ? s : lowest), null);
      const hits = now.filter(named);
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
    if (found === 'several') throw new Error(`several Fusion stereos named ${want} on NMEA 2000`);
    if (!found) throw new Error(want === null ? 'no Fusion stereo on NMEA 2000' : `no Fusion stereo ${want} on NMEA 2000`);
    this._stereo = found;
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

  /** Leaves as they are the zones that the stereo's volumes, reported since a monotonic time, leave out. */
  _skipZonesLeftOut(stereo, since) {
    if (!stereo.reportedSince(since, 'volumes')) return;
    this._levels = this._levels.map((level, z) => {
      if (level === null || stereo.reportedSince(since, ZONE_VOLUMES[z])) return level;
      this._log(`zone ${z + 1}: not reported, left as it is`);
      return null;
    });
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
    this._skipZonesLeftOut(stereo, since);
    this._log(`before the alarm: ${JSON.stringify(this._snapshot)}`);
  }

  async _powerOn(stereo) {
    this._log('turning the stereo on');
    this._changed.poweredOn = true;
    stereo.setPower(true);
    const deadline = this._now() + this._timing.powerOnMs;
    while (!this._stopping && stereo.power !== true && this._now() < deadline) {
      stereo.requestStatus();
      await this._until(() => stereo.power === true, Math.min(this._timing.pollMs, deadline - this._now()));
    }
    if (this._stopping) return;
    if (stereo.power !== true) throw new Error('the stereo did not turn on');
    // The settings missing from the snapshot, as reported once on, until the alarm changes anything (levels or Play):
    // asked for every statusMs, and waited for up to wakeMs, so that they can be put back.
    const snapshot = this._snapshot;
    const untouched = !this._changed.mute && !this._changed.played;
    if (untouched && (snapshot.mute === null || snapshot.source === null || snapshot.volumes.includes(null))) {
      const since = this._now();
      const wakeBy = since + this._timing.wakeMs;
      while (!this._stopping && !this._complete(stereo, since) && this._now() < wakeBy) {
        stereo.requestStatus();
        await this._until(() => this._complete(stereo, since), Math.min(this._timing.statusMs, wakeBy - this._now()));
      }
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
      this._onSnapshot({ address: this._stereo.address, before });
    } catch (err) {
      this._log(`onSnapshot: ${err.message}`);
    }
  }

  /** Unmutes, and sets each zone's alarm level. */
  _applyLevels(stereo) {
    stereo.setMute(false);
    this._changed.mute = true;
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
   * While the alarm plays: resolves with why it stopped playing (another
   * source took over, it ended, it stalled, the stereo was turned off), or
   * with null once the alarm stops.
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
      const unwatch = this._bus.watch((s, kind, sourceId) => {
        if (s !== stereo) return;
        const reason = lost(kind, sourceId);
        if (reason) finish(reason);
      });
      const tick = () => {
        const idle = this._now() - advancedAt;
        if (idle >= this._timing.stallMs) finish('the alarm stopped playing');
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
   * sooner than afterPlayMs after the latest Play.
   */
  async _restore() {
    const unrestored = [];
    for (const renderer of this._played.values()) {
      if (!(await this._stopRenderer(renderer))) unrestored.push(`renderer ${renderer.udn} (may still be playing)`);
    }
    if (this._server) {
      await this._server.close();
      this._server = null;
    }
    if (this._snapshot) {
      if (this._stereo) unrestored.push(...(await this._restoreStereo(this._stereo, this._snapshot)));
      else unrestored.push('the stereo, not found');
    }
    this._status.restored = unrestored.length === 0;
    this._status.unrestored = unrestored;
    this._log(unrestored.length ? `not restored: ${unrestored.join(', ')}` : 'stereo restored');
  }

  /** Sets the stereo back as before: what is not back. */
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
    if (this._changed.poweredOn) {
      if (before.power === null) unknown.push('power');
      else if (before.power === false) settings.push({ what: 'power', kind: 'power', ok: () => stereo.power === false, send: () => stereo.setPower(false), always: true, last: true });
    }

    // The settings not back, by the stereo's answer to a status request.
    const check = async (list) => {
      if (list.length === 0) return [];
      const since = this._now();
      const back = (s) => stereo.reportedSince(since, s.kind) && s.ok();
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

module.exports = { FusionAlarm, Alarm, confirms, alarmLevels, soundFile, takesFieldIds, TIMING, BUILT_IN };
