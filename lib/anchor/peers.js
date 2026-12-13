/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * Other Signal K anchor alarm plugins (PEER_IDS): which are enabled, from
 * Signal K's plugin list read once a minute, and whether one keeps a watch,
 * from what it publishes on PATHS under its own id.
 */

'use strict';

const ANCHORALARM = 'anchoralarm';
const HOEKEN = 'hoekens-anchor-alarm';
const PEER_IDS = Object.freeze([ANCHORALARM, HOEKEN]);
const FEATURES_EVERY_MS = 60 * 1000;
const PATHS = Object.freeze(['navigation.anchor.position', 'navigation.anchor.state']);

class Peers {
  /**
   * @param {object} app     the Signal K app
   * @param {function} now   monotonic ms
   * @param {function} log
   */
  constructor({ app, now, log = () => {} }) {
    this.app = app || {};
    this._now = now;
    this.log = log;
    this._enabled = null; // Set of enabled peer ids, or null while unknown
    this._watching = new Map(); // id -> { position: bool, state: string | null, n }
    this._n = 0; // counts the values heard and the lists asked for, in order
    this._listedN = 0; // the count when the latest list read was asked for
    this._featuresAt = -Infinity;
    this._asking = false;
    this._stopped = false;
  }

  /** Reads what the peers have published so far, and asks which are enabled. */
  start() {
    this._seed();
    this.maintain(this._now(), { force: true });
  }

  stop() {
    this._stopped = true;
  }

  /** Asks Signal K again which plugins are enabled, once a minute. */
  maintain(now = this._now(), { force = false } = {}) {
    if (this._asking || this._stopped || (!force && now - this._featuresAt < FEATURES_EVERY_MS)) return;
    if (typeof this.app.getFeatures !== 'function') return;
    this._featuresAt = now;
    const asked = ++this._n;
    let answer;
    try {
      answer = this.app.getFeatures(true);
    } catch (err) {
      this.log(`plugin list: ${err.message}`);
      return;
    }
    if (answer && typeof answer.then === 'function') {
      this._asking = true;
      answer.then((features) => this._features(features, asked), (err) => this.log(`plugin list: ${err && err.message}`))
        .finally(() => {
          this._asking = false;
        });
    } else {
      this._features(answer, asked);
    }
  }

  /** The plugin list asked for at count `asked`. */
  _features(features, asked) {
    if (this._stopped || !features || !Array.isArray(features.plugins)) return;
    const enabled = new Set();
    for (const plugin of features.plugins) {
      if (plugin && PEER_IDS.includes(plugin.id) && plugin.enabled !== false) enabled.add(plugin.id);
    }
    this._enabled = enabled;
    this._listedN = asked;
  }

  /**
   * What Signal K holds now for the peers' paths: from the all-source cache,
   * and from the model for each source the cache has nothing from.
   */
  _seed() {
    const cache = this.app.deltaCache;
    const self = typeof this.app.selfContext === 'string' ? this.app.selfContext : null;
    for (const path of PATHS) {
      let deltas = null;
      if (cache && typeof cache.getCachedDeltas === 'function' && self) {
        try {
          deltas = cache.getCachedDeltas((d) => d.context === self, null, path, 'all', true);
        } catch (err) {
          deltas = null;
        }
      }
      const heard = new Set();
      if (Array.isArray(deltas)) {
        for (const delta of deltas) this._fromDelta(delta, path, heard);
      }
      this._fromModel(path, heard);
    }
  }

  _fromDelta(delta, path, heard) {
    if (!delta || !Array.isArray(delta.updates)) return;
    for (const update of delta.updates) {
      if (!update || !Array.isArray(update.values)) continue;
      for (const pv of update.values) {
        if (!pv || pv.path !== path) continue;
        heard.add(update.$source);
        this.onValue(update.$source, path, pv.value);
      }
    }
  }

  _fromModel(path, heard) {
    if (typeof this.app.getSelfPath !== 'function') return;
    let node;
    try {
      node = this.app.getSelfPath(path);
    } catch (err) {
      return;
    }
    if (!node || typeof node !== 'object') return;
    const take = (source, value) => {
      if (heard.has(source)) return;
      heard.add(source);
      this.onValue(source, path, value);
    };
    if (node.values && typeof node.values === 'object') {
      for (const [source, entry] of Object.entries(node.values)) {
        if (entry && typeof entry === 'object' && 'value' in entry) take(source, entry.value);
      }
    }
    if ('value' in node && typeof node.$source === 'string') take(node.$source, node.value);
  }

  /** A value of one of the peers' paths, from `source`. */
  onValue(source, path, value) {
    if (!PEER_IDS.includes(source)) return;
    const entry = this._watching.get(source) || { position: false, state: null, n: 0 };
    if (path === PATHS[0]) entry.position = value !== null && value !== undefined && typeof value === 'object';
    else if (path === PATHS[1]) entry.state = typeof value === 'string' ? value : null;
    entry.n = ++this._n;
    this._watching.set(source, entry);
  }

  /** The enabled peers' ids, or [] while unknown. */
  get enabled() {
    return this._enabled ? PEER_IDS.filter((id) => this._enabled.has(id)) : [];
  }

  /** Whether a peer keeps a watch: one enabled, or one heard since the latest list read was asked for. */
  get armed() {
    for (const [id, entry] of this._watching) {
      if (this._enabled && !this._enabled.has(id) && entry.n < this._listedN) continue;
      if (entry.position || (id === HOEKEN && entry.state === 'on')) return true;
    }
    return false;
  }
}

module.exports = { Peers, PEER_IDS, ANCHORALARM, HOEKEN, FEATURES_EVERY_MS };
