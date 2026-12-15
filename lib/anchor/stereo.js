/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The anchor watch's stereo: one for the plugin's run, whichever watch it
 * serves. While anything sounds, an alarm or a test of it, it plays the
 * alarm on the Fusion stereo, which plays it again whenever it ends, the
 * stereo is turned off or another source takes it; once nothing sounds, it
 * puts the stereo back as it was. What it was is kept in
 * fusion-restore.json while the alarm sounds, so that after a restart it
 * is put back once. Nothing done at the stereo silences anything.
 *
 *   const stereo = new StereoController({ app, dataDir, log });
 *   stereo.start(); // puts back what an earlier run left
 *   stereo.take({ on: true, volume: 14 }); // something sounds
 *   stereo.putBack(); // nothing does
 *   await stereo.stop(); // waits at most stopWaitMs for the put-back
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { Clock } = require('../clock');
const { FusionAlarm } = require('../fusion/alarm');
const { fusionPlayers, ZONES, MAX_VOLUME } = require('../fusion/stereo');
const { writeJsonAtomic } = require('../store/atomic-file');
const { DEFAULTS } = require('./settings');

const RESTORE_FILE = 'fusion-restore.json';
const VERSION = 1;
const STOP_WAIT_MS = 5 * 1000; // at plugin stop, how long the put-back is waited for at most
// The alarm's states, as phases.
const PHASES = Object.freeze({
  starting: 'starting', playing: 'starting', confirmed: 'audible', retrying: 'retrying', stopping: 'stopping', stopped: 'stopping',
});

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** fusion-restore.json's contents checked: { address, before }, or null. */
function parseRecord(data) {
  if (!isObject(data) || data.version !== VERSION || !isObject(data.before)) return null;
  const { address, before } = data;
  const flag = (v) => v === null || typeof v === 'boolean';
  const volume = (v) => v === null || (Number.isInteger(v) && v >= 0 && v <= MAX_VOLUME);
  if (!Number.isInteger(address) || address < 0 || address > 253) return null;
  if (!flag(before.power) || !flag(before.mute) || !(before.source === null || Number.isInteger(before.source))) return null;
  if (!Array.isArray(before.volumes) || before.volumes.length !== ZONES || !before.volumes.every(volume)) return null;
  return { address, before: { power: before.power, mute: before.mute, source: before.source, volumes: [...before.volumes] } };
}

class StereoController {
  /**
   * @param {object} app         the Signal K server
   * @param {string} dataDir     where fusion-restore.json is kept
   * @param {Clock} clock        for the stereo's times
   * @param {object} fusion      FusionAlarm options: upnp, timing, timers (tests)
   * @param {number} stopWaitMs  how long stop() waits for the put-back at most
   */
  constructor({ app, dataDir, log = () => {}, clock = new Clock(), fusion = {}, stopWaitMs = STOP_WAIT_MS }) {
    this.app = app;
    this.file = path.join(dataDir, RESTORE_FILE);
    this.log = log;
    this.clock = clock;
    this.fusionOptions = fusion;
    this.stopWaitMs = stopWaitMs;
    this._fusion = undefined; // the FusionAlarm, made when first needed; null when it cannot be
    this._alarm = null; // the Alarm sounding, or putting the stereo back
    this._wanted = null; // the settings the stereo is taken with while something sounds
    this._stopped = false;
  }

  /** Puts back, once, what an alarm of an earlier run left on the stereo. */
  start() {
    const record = this._load();
    if (!record) return;
    const fusion = this._fusionAlarm();
    if (!fusion) {
      this._remove();
      return;
    }
    this.log(`putting the stereo at NMEA 2000 address ${record.address} back as it was before an alarm of an earlier run`);
    this._run(() => fusion.putBack(record));
  }

  /**
   * Something sounds: the stereo is taken with `settings` ({ on, volume });
   * taken already, the alarm takes the volume as it plays again. While it
   * is being put back, it is taken again once it is. With the stereo off
   * in the settings, it is put back.
   */
  take(settings) {
    if (this._stopped) return;
    if (!settings || settings.on !== true) {
      this.putBack();
      return;
    }
    this._wanted = settings;
    if (this._alarm) {
      this._alarm.setVolume(settings.volume);
      return;
    }
    const fusion = this._fusionAlarm();
    if (!fusion) return;
    this._run(() => fusion.sound({ file: 'anchor', volume: settings.volume, onSnapshot: (record) => this._save(record) }));
  }

  /** Nothing sounds: the stereo is put back, once. */
  putBack() {
    this._wanted = null;
    if (this._alarm) this._alarm.stop();
  }

  /** Stops the alarm, and waits at most stopWaitMs for the stereo to be put back. */
  async stop() {
    if (this._stopped) return;
    this._stopped = true;
    this._wanted = null;
    if (!this._alarm) return;
    let timer = null;
    await Promise.race([this._alarm.stop(), new Promise((resolve) => {
      timer = setTimeout(resolve, this.stopWaitMs);
    })]);
    clearTimeout(timer);
  }

  /**
   * The stereo now: { canSound, why?, phase, code? }. `phase` is idle,
   * starting, audible (the stereo confirmed the alarm), retrying, or
   * stopping (putting the stereo back); `code` says why an alarm has not
   * played yet.
   */
  status(settings = DEFAULTS.stereo) {
    const why = this._why(settings);
    const out = { canSound: why === null };
    if (why) out.why = why;
    const alarm = this._alarm ? this._alarm.status() : null;
    out.phase = alarm ? PHASES[alarm.state] || 'starting' : 'idle';
    if (alarm && alarm.failures > 0) out.code = alarm.stereo ? 'play_unconfirmed' : 'stereo_missing';
    return out;
  }

  /**
   * The stereo as Anchor Alarm by Saillogger is told it: sounding, starting,
   * ready (idle, or putting the stereo back), off, or why it cannot sound:
   * stereo_missing, play_unconfirmed or unsupported_server.
   */
  word(settings = DEFAULTS.stereo) {
    const { why, phase, code } = this.status(settings);
    if (why) return why;
    if (phase === 'audible') return 'sounding';
    if (phase === 'starting' || phase === 'retrying') return code || 'starting';
    return 'ready';
  }

  /** Why the stereo cannot sound the alarm, as the settings and Signal K's sources tell, or null. */
  _why(settings) {
    if (settings.on !== true) return 'off';
    const fusion = this._fusionAlarm();
    if (!fusion) return 'unsupported_server';
    if (fusionPlayers(this.app).length === 0 && fusion.bus.stereos.length === 0) return 'stereo_missing';
    return null;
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

  /** Runs the Alarm `start` starts until it is over: fusion-restore.json then goes, and the stereo is taken again if wanted. */
  _run(start) {
    let alarm;
    try {
      alarm = start();
    } catch (err) {
      this.log(`the stereo: ${err.message}`);
      return;
    }
    this._alarm = alarm;
    alarm.finished.then(() => {
      this._alarm = null;
      this._remove();
      if (this._wanted && !this._stopped) this.take(this._wanted);
    });
  }

  /** Keeps what the stereo was before the alarm, for a restart to put back. */
  _save({ address, before }) {
    try {
      writeJsonAtomic(this.file, { version: VERSION, address, before }, { fsync: true, mode: 0o600 });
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
      this.log(`${this.file} cannot be used: removed, the stereo left as it is`);
      this._remove();
    }
    return record;
  }

  _remove() {
    try {
      fs.rmSync(this.file, { force: true });
    } catch (err) {
      this.log(`${this.file} cannot be removed (${err.code || err.message})`);
    }
  }
}

module.exports = { StereoController, RESTORE_FILE, STOP_WAIT_MS };
