/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The anchor watch's stereo: one for the plugin's run, whichever watch it
 * serves. While the watch's alarm is audible, it sounds it on the Fusion
 * stereo the watch's settings name; once it is not, it stops it and puts
 * the stereo back. What is left to put back is kept in fusion-restore.json,
 * one record for each stereo, and put back later, when no alarm is wanted.
 * At start, it takes only the records of stereos with a CAN NAME or serial
 * number.
 *
 *   const stereo = new StereoController({ app, dataDir, log });
 *   stereo.start(); // what an earlier run left
 *   stereo.attach(watch); stereo.setDemand({ audible: true });
 *   await stereo.stop(); // waits at most stopWaitMs for the put-back
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { Clock } = require('../clock');
const { FusionAlarm } = require('../fusion/alarm');
const { n2kDevices, fusionPlayers, findDevice, sameId, ZONES, MAX_VOLUME } = require('../fusion/stereo');
const { writeJsonAtomic } = require('../store/atomic-file');
const { DEFAULTS } = require('./settings');

const RESTORE_FILE = 'fusion-restore.json';
const RECORD_VERSION = 1;
const MAX_RECORDS = 8;
const STOP_WAIT_MS = 5 * 1000; // at plugin stop, how long the put-back is waited for at most
const RETRY_MS = 2 * 1000; // between attempts to start the alarm, and before putting back again the first time
const RETRY_MAX_MS = 5 * 60 * 1000; // before putting back again, at most

// The alarm's state, as the watch's state names it.
const PHASES = Object.freeze({
  starting: 'starting', playing: 'starting', confirmed: 'audible', retrying: 'retrying', stopping: 'stopping', stopped: 'stopping',
});

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const isLevel = (v) => v === null || (Number.isInteger(v) && v >= 0 && v <= MAX_VOLUME);
const isFlag = (v) => v === null || typeof v === 'boolean';
const isSource = (v) => v === null || (Number.isInteger(v) && v >= 0 && v <= 255);
const isText = (v) => v === undefined || v === null || (typeof v === 'string' && v.length <= 256);
const isState = (s) => isObject(s) && isFlag(s.power) && isFlag(s.mute) && isSource(s.source) &&
  Array.isArray(s.volumes) && s.volumes.length === ZONES && s.volumes.every(isLevel);
const copyState = (s) => ({ power: s.power, mute: s.mute, source: s.source, volumes: [...s.volumes] });

/** A record of what to put back, checked: the record, or null. */
function parseRecord(value) {
  if (!isObject(value) || value.v !== RECORD_VERSION) return null;
  const { stereo, before, changed, set, title } = value;
  if (!isObject(stereo) || !(Number.isInteger(stereo.address) && stereo.address >= 0 && stereo.address <= 253)) return null;
  if (![stereo.name, stereo.canName, stereo.serial].every(isText)) return null;
  if (!isState(before) || !isState(set) || typeof title !== 'string' || !isObject(changed)) return null;
  if (![changed.poweredOn, changed.played, changed.mute].every((f) => typeof f === 'boolean')) return null;
  if (!Array.isArray(changed.volumes) || !changed.volumes.every((z) => Number.isInteger(z) && z >= 0 && z < ZONES)) return null;
  const renderers = Array.isArray(value.renderers) ? value.renderers : [];
  return {
    v: RECORD_VERSION,
    stereo: { address: stereo.address, name: stereo.name ?? null, canName: stereo.canName || null, serial: stereo.serial || null },
    renderers: renderers.filter((r) => isObject(r) && typeof r.udn === 'string')
      .map((r) => ({ udn: r.udn, location: typeof r.location === 'string' ? r.location : null })),
    before: copyState(before),
    changed: {
      poweredOn: changed.poweredOn,
      played: changed.played,
      mute: changed.mute,
      volumes: [...new Set(changed.volumes)].sort((a, b) => a - b),
    },
    set: copyState(set),
    title,
    at: Number.isFinite(value.at) ? value.at : null,
  };
}

/**
 * The records in fusion-restore.json, { records, unusable }: those that can
 * be used and how many cannot; null for a file that cannot be used at all.
 */
function parseFile(value) {
  if (!isObject(value) || value.v !== RECORD_VERSION) return null;
  if (!Array.isArray(value.records)) {
    const record = parseRecord(value);
    return record ? { records: [record], unusable: 0 } : null;
  }
  const records = value.records.map(parseRecord);
  return { records: records.filter(Boolean), unusable: records.filter((r) => r === null).length };
}

/** Whether a record has nothing left to put back. */
function nothingLeft(record) {
  const c = record.changed;
  return !c.poweredOn && !c.played && !c.mute && c.volumes.length === 0;
}

/** The alarm's level for each zone: `high` on the zones chosen (every zone, with none chosen), 0 on the others. */
function levelsFor({ zones, high }) {
  if (!Array.isArray(zones)) return high;
  return Array.from({ length: ZONES }, (_, z) => (zones.includes(z + 1) ? high : 0));
}

/**
 * The stereo the settings name, as the alarm takes it: { stereo }, an
 * address (by CAN NAME or serial number, as findDevice() takes them from
 * what Signal K lists), a unit name or null for the only one; or { code }:
 * stereo_ambiguous when the CAN NAME, or with no device listed with it the
 * serial number, is listed at several addresses, else stereo_missing when
 * no device is found.
 */
function settingsStereo(app, identity) {
  if (!identity) return { stereo: null };
  if (identity.canName || identity.serial) {
    const devices = n2kDevices(app);
    const addresses = (matches) => new Set(matches.map((d) => d.address)).size;
    const named = identity.canName ? devices.filter(({ n2k }) => sameId(n2k.canName, identity.canName)) : [];
    const numbered = named.length || !identity.serial ? [] : devices.filter(({ n2k }) => sameId(n2k.modelSerialCode, identity.serial));
    if (addresses(named) > 1 || addresses(numbered) > 1) return { code: 'stereo_ambiguous' };
    const device = findDevice(devices, identity);
    return device ? { stereo: device.address } : { code: 'stereo_missing' };
  }
  return { stereo: identity.name };
}

/**
 * The address of the stereo a record is for: that of the device Signal K
 * lists now with the record's CAN NAME or serial number (as findDevice()
 * takes them) where the record has one, else the record's own; null when
 * that device is not listed.
 */
function recordStereo(app, record) {
  const { address, canName, serial } = record.stereo;
  if (canName === null && serial === null) return address;
  const device = findDevice(n2kDevices(app), { canName, serial });
  return device ? device.address : null;
}

class StereoController {
  /**
   * @param {object} app          the Signal K server
   * @param {string} dataDir      where fusion-restore.json is kept
   * @param {Clock} clock         for the stereo's times
   * @param {object} fusion       FusionAlarm options: upnp, timing, timers (tests)
   * @param {number} stopWaitMs   how long stop() waits for the put-back at most
   * @param {number} retryMs      between attempts to start the alarm, and before putting back again the first time
   * @param {number} retryMaxMs   before putting back again, at most
   * @param {object} timers       { setTimeout, clearTimeout }
   */
  constructor({
    app, dataDir, log = () => {}, clock = new Clock(), fusion = {}, stopWaitMs = STOP_WAIT_MS,
    retryMs = RETRY_MS, retryMaxMs = RETRY_MAX_MS, timers = null,
  }) {
    this.app = app;
    this.file = path.join(dataDir, RESTORE_FILE);
    this.log = log;
    this.clock = clock;
    this.fusionOptions = fusion;
    this.stopWaitMs = stopWaitMs;
    this.retryMs = retryMs;
    this.retryMaxMs = Math.max(retryMs, retryMaxMs);
    this.timers = timers || { setTimeout, clearTimeout };
    this._fusion = undefined; // the FusionAlarm, made when first needed; null when it cannot be
    this._watch = null;
    this._audible = false;
    this._alarm = null; // the Alarm sounding
    this._restoring = null; // { entry, alarm }: the Alarm putting an entry back
    this._sounding = null; // the entry of the alarm sounding, once it has one
    this._since = null; // wall ms of the alarm's start
    // What is left to put back, one entry for each stereo: { record, wait, delay, due }, where
    // wait is 'sounding' (its stereo's alarm sounds), 'identity' (not listed), 'power' (in standby),
    // 'retry' (not all put back) or null, and due is when it is put back next (monotonic ms).
    this._entries = [];
    this._unsaved = null; // why fusion-restore.json cannot be written
    this._soundCode = null; // why the alarm could not start
    this._soundDue = null; // when the alarm is tried again (monotonic ms)
    this._timer = null;
    this._unlisten = null;
    this._power = new Map(); // address -> the power each stereo last reported, while listening
    this._stopped = false;
  }

  /** Puts back what an earlier run left in fusion-restore.json. */
  start() {
    for (const record of this._load()) {
      this._entries.push({ record, wait: null, delay: 0, due: 0 });
      this.log(`the stereo at NMEA 2000 address ${record.stereo.address} is to be put back after an earlier alarm`);
    }
    this._next();
  }

  /** The watch whose alarm the stereo sounds, and whose settings it follows. */
  attach(watch) {
    this._watch = watch;
  }

  detach(watch) {
    if (this._watch === watch) this._watch = null;
  }

  /**
   * Whether the watch's alarm is audible, and whether it sounds again: the
   * stereo sounds it, with the settings as they are when it starts, or
   * stops and is put back.
   */
  setDemand({ audible = false, resound = false } = {}) {
    this._audible = Boolean(audible);
    if (this._stopped) return;
    if (this._alarm) {
      if (!this._audible) this._alarm.stop();
      else if (resound) this._alarm.resound();
      return;
    }
    if (this._restoring) {
      if (this._wanted()) this._restoring.alarm.stop();
      return;
    }
    this._next();
  }

  /** Stops the alarm and any put-back, and waits at most stopWaitMs for the stereos to be put back. */
  async stop() {
    if (this._stopped) return;
    this._stopped = true;
    this._audible = false;
    this._clearTimer();
    const running = [this._alarm, this._restoring && this._restoring.alarm].filter(Boolean);
    if (running.length) {
      let timer = null;
      await Promise.race([Promise.all(running.map((alarm) => alarm.stop())), new Promise((resolve) => {
        timer = setTimeout(resolve, this.stopWaitMs);
      })]);
      clearTimeout(timer);
    }
    this._clearTimer();
    this._stopListening();
  }

  /** The stereo in the watch's state. */
  status() {
    const settings = this._settings();
    const why = this._why(settings);
    const sounding = this._alarm ? this._alarm.status() : null;
    const waiting = this._wanted() && !this._stopped && !sounding && Boolean(this._fusion);
    const out = { canSound: why === null };
    if (why) out.why = why;
    if (sounding) out.phase = PHASES[sounding.state] || 'starting';
    else out.phase = waiting ? (this._restoring ? 'starting' : 'retrying') : 'idle';
    const code = (sounding && (sounding.code || (sounding.fallback ? 'zone_unverified' : null))) ||
      (waiting ? this._soundCode : null) ||
      (this._unsaved && this._entries.length ? 'storage_unavailable' : null) ||
      this._restoreCode();
    if (code) out.code = code;
    if (sounding && this._since !== null) out.soundingSince = this._since;
    if (sounding && sounding.muted !== null) out.muted = sounding.muted;
    if (sounding && sounding.stereo) out.stereo = { ...sounding.stereo };
    if (sounding) out.zones = sounding.zones.map((z) => z + 1);
    else out.zones = Array.isArray(settings.zones) ? [...settings.zones] : null;
    out.restore = { pending: this._entries.some((e) => e.wait !== 'sounding') };
    return out;
  }

  _restoreCode() {
    const left = this._entries.filter((e) => e.wait !== 'sounding');
    if (left.some((e) => e.wait === 'retry')) return 'restore_incomplete';
    return left.length ? 'restore_pending' : null;
  }

  _settings() {
    const settings = this._watch && this._watch.settings ? this._watch.settings.stereo : null;
    return settings || DEFAULTS.stereo;
  }

  _wanted() {
    return this._audible && this._settings().on === true;
  }

  _now() {
    return this.clock.monoNow();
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

  /** Why the stereo cannot sound the alarm, as the settings and Signal K's sources tell, or null. */
  _why(settings) {
    if (settings.on !== true) return 'alarm_off';
    const fusion = this._fusionAlarm();
    if (!fusion) return 'unsupported_server';
    const want = settingsStereo(this.app, settings.stereo);
    if (want.code) return want.code;
    const players = new Set([...fusionPlayers(this.app), ...fusion.bus.stereos.map((s) => s.address)]);
    if (players.size === 0) return 'stereo_missing';
    if (want.stereo === null && players.size > 1) return 'stereo_ambiguous';
    return null;
  }

  /**
   * Sounds the alarm if it is wanted and nothing runs; else, with no alarm
   * sounding, puts back what is due, one entry at a time; then waits for
   * what comes next.
   */
  _next() {
    if (this._stopped) return;
    this._clearTimer();
    this._soundDue = null;
    if (this._wanted()) {
      if (!this._alarm && !this._restoring && !this._sound() && this._fusion) this._soundDue = this._now() + this.retryMs;
    } else if (!this._alarm) {
      const now = this._now();
      for (const entry of [...this._entries]) {
        if (this._restoring) break;
        if (entry.wait !== 'sounding' && entry.due <= now) this._putBack(entry);
      }
    }
    this._wait();
  }

  /** Waits for the next thing due, and for the stereos' power reports while anything is left. */
  _wait() {
    const left = this._entries.filter((e) => e.wait !== 'sounding');
    const idle = !this._restoring && !this._alarm && !this._wanted();
    const times = idle ? left.map((e) => e.due) : [];
    if (this._soundDue !== null) times.push(this._soundDue);
    if (left.length === 0 && this._soundDue === null) {
      this._stopListening();
      return;
    }
    this._listen();
    if (times.length === 0) return;
    const delay = Math.max(0, Math.min(...times) - this._now());
    this._timer = this.timers.setTimeout(() => {
      this._timer = null;
      this._next();
    }, delay);
  }

  _clearTimer() {
    if (this._timer !== null) this.timers.clearTimeout(this._timer);
    this._timer = null;
  }

  /** Sounds the alarm on the stereo the settings name: whether it started. */
  _sound() {
    const fusion = this._fusionAlarm();
    if (!fusion) {
      this._soundCode = 'unsupported_server';
      return false;
    }
    const settings = this._settings();
    const want = settingsStereo(this.app, settings.stereo);
    if (want.code) {
      if (this._soundCode !== want.code) this.log(`the stereo cannot sound the alarm: ${want.code}`);
      this._soundCode = want.code;
      return false;
    }
    let alarm = null;
    try {
      alarm = fusion.sound({
        file: 'anchor',
        volume: levelsFor(settings),
        fallback: settings.high,
        stereo: want.stereo,
        holds: true,
        onStandby: () => this._onStandby(),
        onRecord: (record) => this._keepSounding(alarm, record),
        snapshots: this._entries.map((e) => e.record),
      });
    } catch (err) {
      const code = err.code || 'play_unconfirmed';
      if (this._soundCode !== code) this.log(`the stereo cannot sound the alarm: ${err.message}`);
      this._soundCode = code;
      return false;
    }
    this._soundCode = null;
    this._sounding = null;
    this._since = this.clock.wallNow();
    this._track(alarm, null);
    return true;
  }

  /** Puts back what an entry has left, on the stereo it is for, as it is now. */
  _putBack(entry) {
    const fusion = this._fusionAlarm();
    if (!fusion) {
      this._setWait(entry, 'retry');
      return;
    }
    const address = recordStereo(this.app, entry.record);
    if (address === null) {
      this._setWait(entry, 'identity');
      return;
    }
    let alarm;
    try {
      alarm = fusion.putBack(entry.record, { stereo: address });
    } catch (err) {
      this.log(`the stereo cannot be put back: ${err.message}`);
      this._setWait(entry, 'retry');
      return;
    }
    this._track(alarm, entry);
  }

  _track(alarm, entry) {
    if (entry) this._restoring = { entry, alarm };
    else this._alarm = alarm;
    this._clearTimer();
    alarm.finished.then(() => this._finished(alarm), (err) => {
      this.log(`the stereo: ${err && err.message}`);
      this._finished(alarm);
    });
  }

  /** An alarm or put-back over: what is left kept or let go, then what is wanted next. */
  _finished(alarm) {
    if (this._restoring && this._restoring.alarm === alarm) {
      const { entry } = this._restoring;
      this._restoring = null;
      this._putBackOver(entry, alarm, alarm.status());
    } else if (this._alarm === alarm) {
      this._alarm = null;
      this._since = null;
      const status = alarm.status();
      if (status.stereo) this._soundingOver(alarm, status);
    } else {
      return;
    }
    this._next();
  }

  /** A put-back over: the record dropped, kept with what is left, or tried again. */
  _putBackOver(entry, alarm, status) {
    if (!this._entries.includes(entry)) return;
    if (!status.stereo) {
      this._setWait(entry, 'retry');
      return;
    }
    const left = alarm.record();
    if (nothingLeft(left)) {
      this._drop(entry);
      return;
    }
    this._keep(entry, left);
    this._setWait(entry, status.pending.length ? 'power' : 'retry');
  }

  _soundingOver(alarm, status) {
    const left = alarm.record();
    const entry = this._sounding || this._entryOf(alarm.seededFrom);
    this._sounding = null;
    if (nothingLeft(left)) {
      if (entry) this._drop(entry);
      return;
    }
    const kept = this._keep(entry, left);
    kept.delay = 0;
    this._setWait(kept, status.pending.length ? 'power' : 'retry');
  }

  /** The sounding alarm's record, kept in its entry, else in place of the record it started from, else in a new one. */
  _keepSounding(alarm, record) {
    if (!record.stereo || !record.before || this._alarm !== alarm) return;
    const kept = this._keep(this._sounding || this._entryOf(alarm.seededFrom), record);
    kept.wait = 'sounding';
    kept.delay = 0;
    this._sounding = kept;
  }

  /** The entry of a record, or null. */
  _entryOf(record) {
    return (record && this._entries.find((e) => e.record === record)) || null;
  }

  /** Puts an entry back next after a wait that grows from retryMs to retryMaxMs. */
  _setWait(entry, wait) {
    entry.wait = wait;
    entry.delay = entry.delay ? Math.min(entry.delay * 2, this.retryMaxMs) : this.retryMs;
    entry.due = this._now() + entry.delay;
  }

  /** The stereo put in standby once the alarm played: the watch silenced, all that sounds, from the stereo. */
  _onStandby() {
    const watch = this._watch;
    if (!watch || typeof watch.execute !== 'function') return false;
    const sounding = this._alarm ? this._alarm.status() : null;
    const actor = { via: 'stereo' };
    if (sounding && sounding.stereo && sounding.stereo.name) actor.name = sounding.stereo.name;
    let result = null;
    try {
      result = watch.execute({ command: 'anchor.silence', all: true }, actor);
    } catch (err) {
      this.log(`the stereo's standby did not silence the alarm: ${err.message}`);
      return false;
    }
    const applied = Boolean(result) && result.status === 'applied';
    this.log(applied ? 'the stereo was put in standby: the alarm silenced' : `the stereo was put in standby; the alarm was not silenced (${result && result.reason})`);
    return applied;
  }

  /**
   * Watches the stereos' power reports: an entry is put back once its
   * stereo is listed and reports, or reports power on; and the alarm is
   * tried again on any of them.
   */
  _listen() {
    const fusion = this._fusionAlarm();
    if (!fusion || this._stopped) return;
    fusion.bus.attach();
    if (this._unlisten) return;
    this._power = new Map(fusion.bus.stereos.map((s) => [s.address, s.power]));
    this._unlisten = fusion.bus.watch((stereo, kind) => {
      if (kind !== 'power') return;
      const was = this._power.get(stereo.address);
      this._power.set(stereo.address, stereo.power);
      const on = stereo.power === true && was !== true;
      let due = this._soundDue !== null;
      for (const entry of this._entries) {
        if (entry.wait !== 'identity' && !(on && entry.wait === 'power')) continue;
        if (recordStereo(this.app, entry.record) === stereo.address) {
          entry.due = 0;
          due = true;
        }
      }
      if (due) this._next();
    });
  }

  _stopListening() {
    if (this._unlisten) this._unlisten();
    this._unlisten = null;
    if (this._fusion && !this._alarm && !this._restoring) this._fusion.bus.detach();
  }

  /** Keeps a record in an entry, or in a new one without; the oldest let go beyond MAX_RECORDS. */
  _keep(entry, record) {
    let kept = entry && this._entries.includes(entry) ? entry : null;
    if (!kept) {
      kept = { record: null, wait: null, delay: 0, due: 0 };
      this._entries.push(kept);
    }
    kept.record = { ...record, at: this.clock.wallNow() };
    while (this._entries.length > MAX_RECORDS) this._entries.splice(this._entries.findIndex((e) => e !== kept), 1);
    this._write();
    return kept;
  }

  _drop(entry) {
    const had = this._entries.length;
    this._entries = this._entries.filter((e) => e !== entry);
    if (this._entries.length !== had) this._write();
  }

  /** Writes what is left to put back to fusion-restore.json, or removes it when nothing is. */
  _write() {
    if (this._entries.length === 0) {
      this._unsaved = null;
      try {
        fs.rmSync(this.file, { force: true });
      } catch (err) {
        this.log(`${this.file} cannot be removed (${err.code || err.message})`);
      }
      return;
    }
    try {
      writeJsonAtomic(this.file, { v: RECORD_VERSION, records: this._entries.map((e) => e.record) }, { fsync: true, mode: 0o600 });
      if (this._unsaved) this.log(`${this.file} written again`);
      this._unsaved = null;
    } catch (err) {
      if (!this._unsaved) this.log(`${this.file} cannot be written (${err.code || err.message}): the stereo is put back only while the plugin runs`);
      this._unsaved = err.code || 'EIO';
    }
  }

  /**
   * The records fusion-restore.json has left from an earlier run, but for
   * those of stereos known by their address alone; one that cannot be used
   * is removed, a newer file left as it is.
   */
  _load() {
    let text;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') this.log(`${this.file} cannot be read (${err.code || err.message})`);
      return [];
    }
    let value = null;
    try {
      value = JSON.parse(text);
    } catch (err) {
      // not JSON: below
    }
    if (isObject(value) && Number.isInteger(value.v) && value.v > RECORD_VERSION) {
      this.log(`${this.file} is from a newer version of the plugin: left as it is`);
      return [];
    }
    const parsed = parseFile(value);
    if (!parsed || (parsed.records.length === 0 && parsed.unusable > 0)) {
      this.log(`${this.file} cannot be used: removed`);
    } else if (parsed.unusable > 0) {
      this.log(`${this.file}: ${parsed.unusable} record(s) that cannot be used, left out`);
    }
    const left = parsed ? parsed.records.filter((r) => !nothingLeft(r)) : [];
    const records = left.filter((r) => r.stereo.canName !== null || r.stereo.serial !== null);
    if (records.length < left.length) this.log(`${this.file}: ${left.length - records.length} record(s) of stereos known by their address alone, left out`);
    if (records.length === 0) {
      try {
        fs.rmSync(this.file, { force: true });
      } catch (err) {
        this.log(`${this.file} cannot be removed (${err.code || err.message})`);
      }
    }
    return records.slice(0, MAX_RECORDS);
  }
}

module.exports = {
  StereoController, parseRecord, parseFile, levelsFor, settingsStereo, recordStereo, RESTORE_FILE, STOP_WAIT_MS, RETRY_MS,
};
