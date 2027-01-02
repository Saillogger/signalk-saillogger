/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The anchor watch's stereo: one for the plugin's run, whichever watch it
 * serves. While anything sounds, an alarm or a test of it, it plays the
 * alarm on the Fusion stereo, over the boat's network, which plays it
 * again whenever it ends, the stereo is turned off or another source takes
 * it; once nothing sounds, it puts the stereo back as it was. What it was
 * is kept in fusion-restore.json while the alarm sounds, with the stereo's
 * serial number and address, so that after a restart it is put back once.
 * A stereo that does not answer as it is put back is put back once it
 * answers again, and an alarm meanwhile puts it back as it was before the
 * first. While another alarm on the server holds the stereo, as one an
 * earlier run left putting it back, what is wanted waits for it to end.
 * Once the stereo plays the alarm, muting it or putting it in standby
 * can silence what sounds (take()'s silencer). While everything is
 * silenced, the stereo stays taken, with no sound: it shows when the
 * silence ends, in the phones' time zone. From start() to stop(), it looks
 * for the stereo on the network about once a minute, and checks that one
 * that does not answer is still at its address; with none answering, it
 * also searches for their UPnP players, as does an alarm that finds none.
 * None answering for about 3 minutes is stereo_unreachable when one was
 * found, else stereo_missing. The address of each stereo is kept in
 * fusion-stereos.json, as it changes, so that after a restart a stereo is
 * reached there even if it no longer answers on the network; and its zones,
 * which it tells only while on, to choose those the alarm sounds in
 * (zones()). The stereo's last confirmed play, of a test or an alarm, is its
 * proof (prove()), at the volume its alarm set for that play, in the zones
 * chosen: kept in fusion-proof.json with its serial number, the volume, as
 * set on each zone, and when, as a time of day, so that it lasts through a
 * restart; told only while an alarm would sound on that stereo, and be set
 * on each zone as it was then.
 *
 * The settings are the stereo's: { on, volume, zones }, the zones chosen,
 * without them every one (settings.js).
 *
 *   const stereo = new StereoController({ app, dataDir, log });
 *   stereo.start(); // looks for the stereo where it was, and puts back what an earlier run left
 *   stereo.take({ on: true, volume: 14 }, silencer, title); // something sounds
 *   stereo.quiet({ on: true, volume: 14 }, until); // everything is silenced
 *   stereo.putBack(); // nothing sounds or is silenced
 *   stereo.prove('test', { on: true, volume: 14 }); // the stereo confirmed a test
 *   await stereo.stop(); // waits at most stopWaitMs for the put-back
 */

'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { Clock, isValidTime } = require('../clock');
const { FusionAlarm, chosenLevels } = require('../fusion/alarm');
const { isSerial, ZONES, MAX_VOLUME, MAX_STEREOS } = require('../fusion/stereo');
const { writeJsonAtomic } = require('../store/atomic-file');
const { DEFAULTS, validVolume } = require('./settings');

const RESTORE_FILE = 'fusion-restore.json';
const VERSION = 2;
const STEREOS_FILE = 'fusion-stereos.json';
const STEREOS_VERSION = 1;
const PROOF_FILE = 'fusion-proof.json';
const PROOF_VERSION = 1;
const PROOF_KINDS = new Set(['test', 'alarm']);
const STOP_WAIT_MS = 5 * 1000; // at plugin stop, how long the put-back is waited for at most
const PUT_BACK_RETRIES = 3; // put-backs tried again, each once the stereo is heard, after one it did not answer
// What the network tells as it hears a stereo anew: an announcement, a check at its address, found through its UPnP player, or back.
const HEARD = new Set(['announcement', 'answered', 'found', 'back']);
const ZONE_MAX = 64; // characters of a time zone's name
// The alarm's states, as phases.
const PHASES = Object.freeze({
  starting: 'starting', playing: 'starting', confirmed: 'audible', retrying: 'retrying', quiet: 'quiet', stopping: 'stopping', stopped: 'stopping',
});

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Whether `zone` is the name of a time zone this server knows. */
function knownZone(zone) {
  if (typeof zone !== 'string' || zone === '' || zone.length > ZONE_MAX) return false;
  try {
    return Boolean(new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone);
  } catch (err) {
    return false;
  }
}

/**
 * "Silenced until 10:53pm", or "Silenced until 22:53": `until` (epoch ms)
 * in a time zone, else the server's, its seconds dropped, on a 12-hour
 * clock or not, else as the server's locale has it.
 */
function silencedTitle(until, { timeZone = null, hour12 = null } = {}) {
  try {
    const twelve = typeof hour12 === 'boolean' ? hour12 : new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12 === true;
    const parts = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric', minute: '2-digit', hourCycle: twelve ? 'h12' : 'h23', ...(timeZone ? { timeZone } : {}),
    }).formatToParts(new Date(until));
    const part = (type) => (parts.find((p) => p.type === type) || { value: '' }).value;
    const hour = Number(part('hour'));
    const minute = part('minute').padStart(2, '0');
    const time = twelve ? `${hour}:${minute}${part('dayPeriod').toLowerCase()}` : `${String(hour).padStart(2, '0')}:${minute}`;
    return `Silenced until ${time}`;
  } catch (err) {
    return 'Silenced';
  }
}

/** Whether these are the volumes of a stereo's zones, each 0 to 24, or null where it is not known or was left as it was. */
function areLevels(list) {
  return Array.isArray(list) && list.length === ZONES && list.every((v) => v === null || (Number.isInteger(v) && v >= 0 && v <= MAX_VOLUME));
}

/** fusion-restore.json's contents checked: { serial, ip, before }, or null. */
function parseRecord(data) {
  if (!isObject(data) || data.version !== VERSION || !isObject(data.before)) return null;
  const { serial, ip, before } = data;
  const flag = (v) => v === null || typeof v === 'boolean';
  const source = (v) => v === null || (Number.isInteger(v) && v >= 0 && v <= 255);
  if (!isSerial(serial) || !(ip === null || (typeof ip === 'string' && net.isIPv4(ip)))) return null;
  if (!flag(before.power) || !flag(before.mute) || !source(before.source)) return null;
  if (!areLevels(before.volumes)) return null;
  return { serial, ip, before: { power: before.power, mute: before.mute, source: before.source, volumes: [...before.volumes] } };
}

/** A stereo's zones as it told them (Stereo.zones()), checked: { zones }, or nothing when they are not, as with none kept. */
function parseZones(zones) {
  const number = (zone) => Number.isInteger(zone) && zone >= 1 && zone <= ZONES;
  const entry = (e) => isObject(e) && typeof e.name === 'string' && Array.isArray(e.zones) && e.zones.length > 0 && e.zones.every(number);
  if (!Array.isArray(zones) || zones.length > ZONES || !zones.every(entry)) return {};
  return { zones: zones.map((e) => ({ zones: [...e.zones], name: e.name })) };
}

/** fusion-stereos.json's contents checked: [{ serial, ip, zones? }], each serial number and address once at most; or null. */
function parseStereos(data) {
  if (!isObject(data) || data.version !== STEREOS_VERSION || !Array.isArray(data.stereos) || data.stereos.length > MAX_STEREOS) return null;
  const list = data.stereos.map((s) => (isObject(s) ? { serial: s.serial, ip: s.ip, ...parseZones(s.zones) } : {}));
  if (!list.every(({ serial, ip }) => isSerial(serial) && typeof ip === 'string' && net.isIPv4(ip))) return null;
  const once = (key) => new Set(list.map((s) => s[key])).size === list.length;
  return once('serial') && once('ip') ? list : null;
}

/**
 * fusion-proof.json's contents checked: { serial, kind, volume, levels, at },
 * `at` a time of day (epoch ms); or null. Without levels, as 6.1 and before
 * kept it, every zone played at the volume.
 */
function parseProof(data) {
  if (!isObject(data) || data.version !== PROOF_VERSION) return null;
  const { serial, kind, volume, levels = new Array(ZONES).fill(volume), at } = data;
  if (!isSerial(serial) || !PROOF_KINDS.has(kind) || !validVolume(volume) || !areLevels(levels) || !isValidTime(at)) return null;
  return { serial, kind, volume, levels, at };
}

/**
 * Whether an alarm's levels for each zone, as it set them for a play on
 * `stereo` (null: left as it is), are those of `settings`: some zone set,
 * and each zone set at its volume, or at 0 where it is not one chosen.
 */
function playedAt(levels, stereo, { volume, zones }) {
  if (!Array.isArray(levels) || !levels.some((level) => level !== null)) return false;
  const asked = chosenLevels(stereo, levels.map((level) => (level === null ? null : volume)), zones);
  return levels.every((level, zone) => level === asked[zone]);
}

class StereoController {
  /**
   * @param {object} app         the Signal K server
   * @param {string} dataDir     where fusion-restore.json, fusion-stereos.json and fusion-proof.json are kept
   * @param {Clock} clock        for the stereo's times
   * @param {object} fusion      FusionAlarm options: network, upnp, timing, timers (tests)
   * @param {number} stopWaitMs  how long stop() waits for the put-back at most
   */
  constructor({ app, dataDir, log = () => {}, clock = new Clock(), fusion = {}, stopWaitMs = STOP_WAIT_MS }) {
    this.app = app;
    this.file = path.join(dataDir, RESTORE_FILE);
    this.stereosFile = path.join(dataDir, STEREOS_FILE);
    this.proofFile = path.join(dataDir, PROOF_FILE);
    this.log = log;
    this.clock = clock;
    this.fusionOptions = fusion;
    this.stopWaitMs = stopWaitMs;
    this._fusion = undefined; // the FusionAlarm, made when first needed; null when it cannot be
    this._alarm = null; // the Alarm sounding, or putting the stereo back
    this._wanted = null; // the settings the stereo is taken with while something sounds or is silenced
    this._until = null; // while everything is silenced, when the first silence ends (epoch ms)
    this._silencer = null; // take()'s
    this._alarmTitle = null; // take()'s: what the stereo shows as the alarm sounds; null for the sound's own
    this._phoneClock = { timeZone: null, hour12: null }; // as the phones last told them
    this._stopped = false;
    this._record = null; // what fusion-restore.json keeps: { serial, ip, before }
    this._tries = 0; // put-backs in a row that the stereo did not answer, since the latest snapshot
    this._waiting = null; // while the stereo is waited for, to put it back: stops waiting
    this._other = null; // another alarm on the server, holding the stereo, that this waits for
    this._stereos = null; // what fusion-stereos.json keeps, as JSON, once read or written
    this._unwatchStereos = null; // stops keeping the stereos' addresses
    this._proof = null; // the stereo's last confirmed play: { serial, kind, volume, at }, `at` monotonic ms
    this._proofUnsaved = false; // fusion-proof.json could not be written, as logged
  }

  /**
   * Looks for the stereo on the network until stop(), first where an
   * earlier run last found it, and puts back, once, what an alarm of an
   * earlier run left on it. The stereo's proof is as an earlier run kept it.
   */
  start() {
    this._proof = this._loadProof();
    const fusion = this._fusionAlarm();
    if (fusion) {
      this._keepStereos(fusion.network);
      fusion.network.start();
    }
    const record = this._load();
    if (!record) return;
    if (!fusion) {
      this._remove();
      return;
    }
    this._record = record;
    this.log(`putting stereo ${record.serial} back as it was before an alarm of an earlier run`);
    this._run(() => fusion.putBack(record));
  }

  /**
   * Something sounds: the stereo is taken with `settings`; taken already,
   * the alarm takes the volume and the zones as it plays again, and plays
   * again at once if it was quiet. While it is being put back, it is taken
   * again once it is. With the stereo off in the settings, it is put back.
   * `silencer()` is asked, as the stereo is muted or put in standby once it
   * plays the alarm, to silence what sounds: whether it did. The stereo
   * shows `title` as the alarm plays, else the sound's own, numbered from
   * the second attempt; a quiet alarm that plays again with another title
   * numbers it afresh.
   */
  take(settings, silencer = null, title = null) {
    this._silencer = silencer;
    this._alarmTitle = title;
    this._want(settings, null);
  }

  /**
   * Everything that sounded is silenced, until `until` (epoch ms) at the
   * earliest: the stereo stays taken, or is taken, with no sound, and
   * shows "Silenced until …". With the stereo off in the settings, it is
   * put back.
   */
  quiet(settings, until) {
    this._want(settings, until);
  }

  /** Nothing sounds or is silenced: the stereo is put back, once. */
  putBack() {
    this._wanted = null;
    this._until = null;
    this._silencer = null;
    this._alarmTitle = null;
    if (this._alarm) this._alarm.stop();
  }

  /**
   * A phone's time zone, by its IANA name, and whether it shows a 12-hour
   * clock, either or both: the stereo shows times as the latest of each
   * from any phone has them. A zone this server does not know is ignored.
   */
  setPhoneClock({ timeZone, hour12 } = {}) {
    if (knownZone(timeZone)) this._phoneClock.timeZone = timeZone;
    if (typeof hour12 === 'boolean') this._phoneClock.hour12 = hour12;
    if (this._alarm && this._until !== null) this._alarm.quiet(this._title());
  }

  /** What the stereo shows while everything is silenced. */
  _title() {
    return silencedTitle(this._until, this._phoneClock);
  }

  /** The stereo taken with `settings`: sounding, or quiet until `until`. */
  _want(settings, until) {
    if (this._stopped) return;
    if (!settings || settings.on !== true) {
      this.putBack();
      return;
    }
    this._wanted = settings;
    this._until = until;
    if (this._alarm) {
      this._alarm.setVolume(settings.volume, settings.zones);
      if (until === null) this._alarm.resume(this._alarmTitle);
      else this._alarm.quiet(this._title());
      return;
    }
    const fusion = this._fusionAlarm();
    if (!fusion) return;
    // A stereo still to be put back is put back by this alarm, as it was before the earlier one.
    const earlier = this._record;
    const started = this._run(() => fusion.sound({
      file: 'anchor',
      title: this._alarmTitle,
      volume: settings.volume,
      zones: settings.zones,
      quiet: until === null ? null : this._title(),
      earlier,
      onSnapshot: (record) => this._save(record),
      onSilence: () => typeof this._silencer === 'function' && this._silencer() === true,
    }));
    if (started) this._stopWaiting();
  }

  /**
   * Stops the alarm, and waits at most stopWaitMs for the stereo to be put
   * back; then stops looking for the stereo. A put-back still running keeps
   * its connection until it is done.
   */
  async stop() {
    if (this._stopped) return;
    this._stopped = true;
    this._wanted = null;
    this._until = null;
    this._silencer = null;
    this._alarmTitle = null;
    this._stopWaiting(); // fusion-restore.json stays, for the next start
    if (this._unwatchStereos) this._unwatchStereos();
    this._unwatchStereos = null;
    if (this._alarm) {
      let timer = null;
      await Promise.race([this._alarm.stop(), new Promise((resolve) => {
        timer = setTimeout(resolve, this.stopWaitMs);
      })]);
      clearTimeout(timer);
    }
    if (this._fusion) this._fusion.network.stop();
  }

  /**
   * The stereo now: { canSound, why?, phase, code? }. `why` is off, or, with
   * no stereo heard for about 3 minutes, stereo_unreachable when one was
   * found, here or by an earlier run, else stereo_missing. `phase` is idle,
   * starting, audible (the stereo confirmed the alarm), retrying, quiet
   * (everything silenced), or stopping (putting the stereo back); `code`
   * says that an alarm has not played yet, once it has tried for about a
   * minute (unconfirmedMs), so a stereo still waking from standby is
   * starting: play_unconfirmed, or stereo_missing while no stereo was ever
   * found.
   */
  status(settings = DEFAULTS.stereo) {
    const why = this._why(settings);
    const out = { canSound: why === null };
    if (why) out.why = why;
    const alarm = this._alarm ? this._alarm.status() : null;
    out.phase = alarm ? PHASES[alarm.state] || 'starting' : 'idle';
    if (alarm && alarm.unconfirmed) {
      const fusion = this._fusionAlarm();
      out.code = alarm.stereo || (fusion && fusion.network.found()) ? 'play_unconfirmed' : 'stereo_missing';
    }
    return out;
  }

  /**
   * The stereo as Anchor Alarm by Saillogger is told it: sounding, starting,
   * ready (idle, quiet, or putting the stereo back), off, or why it cannot
   * sound: stereo_unreachable, stereo_missing or play_unconfirmed.
   */
  word(settings = DEFAULTS.stereo) {
    const { why, phase, code } = this.status(settings);
    if (why) return why;
    if (phase === 'audible') return 'sounding';
    if (phase === 'starting' || phase === 'retrying') return code || 'starting';
    return 'ready';
  }

  /**
   * How long ago the stereo an alarm would sound on (FusionAlarm's
   * soundsOn()) was last heard, by any route: an announcement, a check at
   * its address, or the connection of an alarm or of a test of it. In ms;
   * null until that stereo has been heard since start(), or with none.
   */
  heardAgo() {
    const fusion = this._fusionAlarm();
    const stereo = fusion ? fusion.soundsOn() : null;
    return stereo && stereo.seenAt !== null ? fusion.network.clock.monoNow() - stereo.seenAt : null;
  }

  /**
   * The zones to choose from of the stereo an alarm would sound on
   * (FusionAlarm's soundsOn()), as the state tells them: { serial, zones:
   * [{ zone, name, on }] }, each by its number, two that are linked as the
   * first of them, and whether the alarm sounds in it at `settings`. None in
   * them while the stereo has not told its zones yet. null with no stereo
   * found, or with no choice to make: fewer than two.
   */
  zones(settings = DEFAULTS.stereo) {
    const fusion = this._fusionAlarm();
    const stereo = fusion ? fusion.soundsOn() : null;
    const told = stereo ? stereo.zones() : [];
    if (told !== null && told.length < 2) return null;
    const chosen = stereo.chosenZones(settings.zones);
    const zones = (told || []).map(({ zones: [zone], name }) => ({ zone, name, on: chosen === null || chosen.has(zone) }));
    return { serial: stereo.serial, zones };
  }

  /**
   * The stereo's last confirmed play at `settings`, as the state tells it:
   * { kind, ago }, test or alarm, and ms since the stereo confirmed it.
   * null with none, with the stereo off in the settings, or while an alarm
   * would sound on another stereo, at another volume or in other zones.
   */
  proof(settings = DEFAULTS.stereo) {
    const proof = this._proof;
    if (!proof || settings.on !== true) return null;
    const fusion = this._fusionAlarm();
    const stereo = fusion ? fusion.soundsOn() : null;
    if (!stereo || stereo.serial !== proof.serial || !playedAt(proof.levels, stereo, settings)) return null;
    return { kind: proof.kind, ago: this.clock.monoNow() - proof.at };
  }

  /**
   * The stereo the alarm plays on has confirmed a play of `kind`, test or
   * alarm: its proof from now on, kept in fusion-proof.json with its serial
   * number, until the next or clearProof(), if the alarm set its levels
   * for that play at the volume of `settings`, in the zones they choose.
   * None while the alarm has no play confirmed, or one at another volume or
   * in other zones, as a change made as it plays counts from its next play;
   * never as the stereo reports its zones, as a zone's limit can hold one
   * lower.
   */
  prove(kind, settings) {
    const alarm = this._alarm ? this._alarm.status() : null;
    if (!alarm || alarm.state !== 'confirmed' || !alarm.stereo || !PROOF_KINDS.has(kind)) return;
    if (!settings || settings.on !== true || !validVolume(settings.volume)) return;
    if (!playedAt(alarm.played, this._fusionAlarm().network.stereo(alarm.stereo.serial), settings)) return;
    this._proof = { serial: alarm.stereo.serial, kind, volume: settings.volume, levels: alarm.played, at: this.clock.monoNow() };
    this._saveProof();
  }

  /** The stereo's proof no longer holds, as the settings changed or a play went unconfirmed: forgotten, and fusion-proof.json removed. */
  clearProof() {
    this._proof = null;
    this._remove(this.proofFile);
  }

  /** The time of day now, epoch ms: by the clock, else the system's. */
  _wallNow() {
    const wall = this.clock.wallNow();
    return wall === null ? this.clock.systemNow() : wall;
  }

  /** Writes the proof to fusion-proof.json, its time as a time of day; a failure is logged once, until a write works again. */
  _saveProof() {
    const time = Math.round(this._wallNow() + (this._proof.at - this.clock.monoNow()));
    try {
      writeJsonAtomic(this.proofFile, { version: PROOF_VERSION, ...this._proof, at: time }, { fsync: true, mode: 0o600 });
      this._proofUnsaved = false;
    } catch (err) {
      if (!this._proofUnsaved) {
        this.log(`${this.proofFile} cannot be written (${err.code || err.message}): after a restart, the stereo's last confirmed play would be forgotten`);
      }
      this._proofUnsaved = true;
    }
  }

  /**
   * The proof an earlier run kept, its time as a monotonic one, or null: a
   * file that cannot be used is removed; one that cannot be read, or whose
   * time is later than now, as a clock behind after a power cut has it, is
   * left as it is, unused by this run.
   */
  _loadProof() {
    let text;
    try {
      text = fs.readFileSync(this.proofFile, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') this.log(`${this.proofFile} cannot be read (${err.code || err.message}): no play of the stereo known as confirmed`);
      return null;
    }
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (err) {
      // Cannot be used.
    }
    const proof = parseProof(data);
    if (!proof) {
      this.log(`${this.proofFile} cannot be used: removed, no play of the stereo known as confirmed`);
      this._remove(this.proofFile);
      return null;
    }
    const now = this._wallNow();
    if (proof.at > now) {
      this.log(`${this.proofFile} is dated later than now, as by a clock behind: kept, unused until the plugin starts again`);
      return null;
    }
    return { ...proof, at: this.clock.monoNow() - (now - proof.at) };
  }

  /** Why the stereo cannot sound the alarm, as the settings and the network tell, or null. */
  _why(settings) {
    if (settings.on !== true) return 'off';
    const fusion = this._fusionAlarm();
    if (!fusion || fusion.network.missing()) return this._lost(fusion);
    return null;
  }

  /** No stereo answering: stereo_unreachable when one was found, here or by an earlier run, else stereo_missing. */
  _lost(fusion) {
    return fusion && fusion.network.found() ? 'stereo_unreachable' : 'stereo_missing';
  }

  _fusionAlarm() {
    if (this._fusion !== undefined) return this._fusion;
    try {
      this._fusion = new FusionAlarm(this.app, { log: this.log, clock: this.clock, ...this.fusionOptions });
    } catch (err) {
      this._fusion = null;
      this.log(`the stereo cannot sound alarms: ${err.message}`);
    }
    return this._fusion;
  }

  /**
   * Runs the Alarm `start` starts until it is over. fusion-restore.json then
   * goes once the stereo is put back, or with nothing to put back. A stereo
   * that did not answer as it was put back, or that an alarm finding none
   * left as an earlier one did, is put back once it answers again; with the
   * plugin stopping, after the next start. The stereo is taken again if
   * wanted. Whether the Alarm started.
   */
  _run(start) {
    let alarm;
    try {
      alarm = start();
    } catch (err) {
      this.log(`the stereo: ${err.message}`);
      this._afterOther();
      return false;
    }
    this._alarm = alarm;
    alarm.finished.then(() => {
      this._alarm = null;
      const { reached } = alarm.status();
      if (reached === true || !this._record) this._forget();
      else if (!this._stopped) this._waitForStereo(reached === false);
      if (this._wanted && !this._stopped) this._want(this._wanted, this._until);
    });
    return true;
  }

  /**
   * Puts the stereo back once it answers again, as after a restart: once
   * the network hears it anew (HEARD), on UDP, TCP or UPnP. After a
   * put-back it did not answer, tried again PUT_BACK_RETRIES times in a row
   * at most.
   */
  _waitForStereo(unanswered) {
    this._stopWaiting();
    const record = this._record;
    if (unanswered) {
      this._tries += 1;
      if (this._tries > PUT_BACK_RETRIES) {
        this.log(`stereo ${record.serial} did not answer as it was put back, tried again ${PUT_BACK_RETRIES} times: left as it is`);
        this._forget();
        return;
      }
      this.log(`stereo ${record.serial} did not answer as it was put back: it is put back once it answers again`);
    } else {
      this.log(`stereo ${record.serial} was not found to put it back: it is put back once it answers again`);
    }
    const fusion = this._fusion;
    this._waiting = fusion.network.watch((stereo, kind) => {
      if (!HEARD.has(kind) || !stereo || stereo.serial !== record.serial || this._alarm || this._stopped) return;
      this.log(`putting stereo ${record.serial} back as it was before the alarm`);
      if (this._run(() => fusion.putBack(record))) this._stopWaiting();
    });
  }

  _stopWaiting() {
    if (this._waiting) this._waiting();
    this._waiting = null;
  }

  /**
   * Another alarm holds the stereo on this server, as one that an earlier
   * run left putting it back: once it is over, the stereo is taken if
   * wanted, else what is still to be put back is. What that one put back
   * is not put back again.
   */
  _afterOther() {
    const other = this._fusion ? this._fusion.serverAlarm : null;
    if (!other || other === this._other) return;
    this._other = other;
    other.finished.then(() => {
      if (this._other === other) this._other = null;
      if (this._stopped || this._alarm) return;
      const { reached, stereo } = other.status();
      if (this._record && reached === true && stereo && stereo.serial === this._record.serial) this._forget();
      if (this._wanted) {
        this._want(this._wanted, this._until);
      } else if (this._record) {
        const record = this._record;
        this.log(`putting stereo ${record.serial} back as it was before the alarm`);
        this._run(() => this._fusion.putBack(record));
      }
    });
  }

  /** Nothing is left to put back: fusion-restore.json goes. */
  _forget() {
    this._stopWaiting();
    this._record = null;
    this._tries = 0;
    this._remove();
  }

  /** Keeps what the stereo was before the alarm, and where it was, for a restart to put back. */
  _save({ serial, ip, before }) {
    this._tries = 0; // a new alarm's put-back gets its own tries
    this._record = { serial, ip, before };
    try {
      writeJsonAtomic(this.file, { version: VERSION, serial, ip, before }, { fsync: true, mode: 0o600 });
    } catch (err) {
      this.log(`${this.file} cannot be written (${err.code || err.message}): after a restart, the stereo would be left as the alarm set it`);
    }
  }

  /** What an earlier run left to put back, or null; a file that cannot be used is removed. */
  _load() {
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
    }
    const record = parseRecord(data);
    if (!record) {
      const why = isObject(data) && data.version === 1 ? 'was kept by an earlier version, and ' : '';
      this.log(`${this.file} ${why}cannot be used: removed, the stereo left as it is`);
      this._remove();
    }
    return record;
  }

  /**
   * The stereos' addresses and zones as an earlier run kept them, remembered
   * on the network; from now on, kept in fusion-stereos.json, as the stereos
   * announce themselves, answer a check, are found through their UPnP
   * players or have told their zones, whenever they change.
   */
  _keepStereos(network) {
    if (this._unwatchStereos) return;
    const stereos = this._loadStereos();
    for (const { serial, ip, zones } of stereos) network.remember(serial, ip, zones);
    this._stereos = JSON.stringify(stereos);
    this._unwatchStereos = network.watch((stereo, kind) => {
      if (kind === 'announcement' || kind === 'answered' || kind === 'found' || kind === 'zones') this._saveStereos(network);
    });
  }

  /**
   * Writes the address of each stereo that has one to fusion-stereos.json,
   * with its zones once it has told them, unless the file has them already:
   * a stereo heard, or only remembered, and not one whose address another
   * has announced since. An address is kept for one stereo, the first, as
   * the file is read, and MAX_STEREOS at most, as many as it is read with.
   */
  _saveStereos(network) {
    const stereos = [];
    for (const stereo of network.known) {
      const { serial, ip } = stereo;
      const zones = stereo.zones();
      if (stereos.length < MAX_STEREOS && !stereos.some((s) => s.ip === ip)) stereos.push({ serial, ip, ...(zones ? { zones } : {}) });
    }
    const text = JSON.stringify(stereos);
    if (text === this._stereos) return;
    try {
      writeJsonAtomic(this.stereosFile, { version: STEREOS_VERSION, stereos }, { fsync: true, mode: 0o600 });
      this._stereos = text;
    } catch (err) {
      // Tried again as a stereo is next heard, at the next round while one answers; logged once until then.
      if (this._stereos !== null) {
        this.log(`${this.stereosFile} cannot be written (${err.code || err.message}): ` +
          'after a restart, the stereo would be found only if it answers on the network');
      }
      this._stereos = null;
    }
  }

  /**
   * The stereos' addresses and zones an earlier run kept, [{ serial, ip,
   * zones? }]: a file that cannot be used is removed, one that cannot be
   * read left as it is.
   */
  _loadStereos() {
    let text;
    try {
      text = fs.readFileSync(this.stereosFile, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') this.log(`${this.stereosFile} cannot be read (${err.code || err.message}): the stereos looked for on the network`);
      return [];
    }
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (err) {
      // Cannot be used.
    }
    const stereos = parseStereos(data);
    if (stereos) return stereos;
    this.log(`${this.stereosFile} cannot be used: removed, the stereos looked for on the network`);
    this._remove(this.stereosFile);
    return [];
  }

  _remove(file = this.file) {
    try {
      fs.rmSync(file, { force: true });
    } catch (err) {
      this.log(`${file} cannot be removed (${err.code || err.message})`);
    }
  }
}

module.exports = { StereoController, silencedTitle, knownZone, RESTORE_FILE, STEREOS_FILE, PROOF_FILE, STOP_WAIT_MS };
