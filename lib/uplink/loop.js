/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * A sender's loop: step() does the one thing due, or says when something
 * will be ({ idleUntil }); the loop sleeps until then or until woken.
 */

'use strict';

const MAX_SLEEP_MS = 60 * 1000;
const ERROR_PAUSE_MS = 5 * 1000;

class Loop {
  constructor({ clock, log = () => {}, name }) {
    this.clock = clock;
    this.log = log;
    this._name = name;
    this._running = false;
    this._stopped = false; // for good: nothing it does after an answer counts
    this._wake = null;
    this._woken = false;
    this._sleepTimer = null;
    this._loopDone = null;
  }

  start() {
    if (this._running) return;
    this._running = true;
    this._loopDone = this._loop();
  }

  async stop() {
    this._running = false;
    this._stopped = true;
    this.wake();
    if (this._loopDone) await this._loopDone;
  }

  /** Something new to send: look again now (or as soon as the current request ends). */
  wake() {
    this._woken = true;
    if (this._wake) {
      const resolve = this._wake;
      this._wake = null;
      clearTimeout(this._sleepTimer);
      resolve();
    }
  }

  get running() {
    return this._running;
  }

  async _loop() {
    while (this._running) {
      let idleUntil = null;
      this._woken = false;
      try {
        ({ idleUntil } = await this.step());
      } catch (err) {
        this.log(`${this._name}: ${err.message}`);
        idleUntil = this.clock.monoNow() + ERROR_PAUSE_MS;
      }
      if (idleUntil !== null && this._running) {
        await this._sleep(Math.min(Math.max(0, idleUntil - this.clock.monoNow()), MAX_SLEEP_MS));
      } else {
        // Between two requests, the rest of the server always gets its turn.
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  }

  _sleep(ms) {
    if (this._woken) {
      // Woken while busy: something new is waiting, so look again at once.
      this._woken = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this._wake = resolve;
      this._sleepTimer = setTimeout(() => {
        this._wake = null;
        resolve();
      }, Math.max(ms, 10));
    });
  }
}

module.exports = { Loop, MAX_SLEEP_MS, ERROR_PAUSE_MS };
