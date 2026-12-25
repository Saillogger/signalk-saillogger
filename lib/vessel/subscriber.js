/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * Feeds the vessel model from Signal K: every value of the paths a sample
 * is made from, as it arrives (the 'instant' policy), plus the paths the
 * owner's configuration asks for. When the configuration changes, the
 * subscription is replaced.
 *
 * Values Signal K hands a new subscription from its cache arrive while
 * subscribe() runs; they are marked as such.
 *
 * Signal K before 2.30 reads a path as a regular expression, and fails the
 * whole subscription on one that is not. A path with signs that mean
 * something there is subscribed to with a * in their place; the model keeps
 * each value under its own path.
 */

'use strict';

const BASE_PATHS = Object.freeze([
  'navigation.position',
  'navigation.speedOverGround',
  'navigation.courseOverGroundTrue',
  'navigation.headingTrue',
  'navigation.headingMagnetic',
  'navigation.datetime',
  'environment.wind.speedApparent',
  'environment.wind.angleApparent',
  'propulsion.port.runTime',
  'propulsion.starboard.runTime',
  'propulsion.port.revolutions',
  'propulsion.starboard.revolutions',
  'navigation.anchor.position',
  'navigation.anchor.maxRadius',
  'navigation.anchor.currentRadius',
]);

// From the first such sign in a path to the last: Signal K's older versions take only one *.
const SIGNS = /[\\^$+?()[\]{}|](.*[\\^$+?()[\]{}|])?/;

class SignalKSubscriber {
  constructor({ app, model, log = () => {} }) {
    this.app = app;
    this.model = model;
    this.log = log;
    this._unsubscribes = [];
    this._paths = [];
  }

  /** Watches the base paths and `extra` ones; replaces any earlier subscription. */
  subscribe(extra = []) {
    const paths = [...new Set([...BASE_PATHS, ...extra])];
    if (paths.length === this._paths.length && paths.every((p, i) => p === this._paths[i])) return;
    this.close();
    this._paths = paths;
    const patterns = [...new Set(paths.map((path) => path.replace(SIGNS, '*')))];
    const command = { context: 'vessels.self', subscribe: patterns.map((path) => ({ path, policy: 'instant' })) };
    let replaying = true;
    this.app.subscriptionmanager.subscribe(
      command,
      this._unsubscribes,
      (err) => this.log(`subscription: ${err && err.message ? err.message : err}`),
      (delta) => this.model.handleDelta(delta, { replay: replaying }),
    );
    replaying = false;
  }

  close() {
    for (const unsubscribe of this._unsubscribes.splice(0)) {
      try {
        unsubscribe();
      } catch (err) {
        this.log(`unsubscribe: ${err.message}`);
      }
    }
    this._paths = [];
  }
}

module.exports = { SignalKSubscriber, BASE_PATHS };
