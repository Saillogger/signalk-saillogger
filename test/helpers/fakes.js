'use strict';

const { EventEmitter } = require('events');
const { Clock } = require('../../lib/clock');

const BASE = Date.UTC(2026, 10, 20, 14, 0, 0);

/** A Clock whose time the test moves: `time.mono` and `time.system`. */
function controlledClock(start = BASE) {
  const time = { mono: 1000, system: start };
  const clock = new Clock({ now: () => time.system, monotonic: () => time.mono });
  time.advance = (ms) => {
    time.mono += ms;
    time.system += ms;
  };
  return { clock, time };
}

/**
 * Enough of a Signal K server for the plugin: the self tree for
 * getSelfPath, a subscription manager that records rows and lets the test
 * push deltas, the events, and the status calls.
 */
class FakeApp extends EventEmitter {
  constructor({ dataDir, self = {}, vessels = {}, version = '2.37.0' } = {}) {
    super();
    this.dataDir = dataDir;
    this.selfTree = self;
    this.vessels = vessels;
    this.config = { version };
    this.statuses = [];
    this.errors = [];
    this.debugLines = [];
    this.subscriptions = [];
    this.replay = []; // deltas handed to each new subscription, as Signal K's cache does
    this.subscriptionmanager = {
      subscribe: (command, unsubscribes, errorCallback, callback) => {
        const sub = { command, callback, active: true };
        this.subscriptions.push(sub);
        unsubscribes.push(() => {
          sub.active = false;
        });
        for (const delta of this.replay) {
          if (command.subscribe.some((row) => delta.updates.some((u) => u.values.some((v) => v.path === row.path)))) {
            callback(delta);
          }
        }
      },
    };
  }

  getDataDirPath() {
    return this.dataDir;
  }

  getSelfPath(path) {
    return path.split('.').reduce((node, key) => (node == null ? undefined : node[key]), this.selfTree);
  }

  getPath(path) {
    if (path === 'vessels') return this.vessels;
    if (path === 'self') return 'vessels.self';
    if (path === 'vessels.self') return this.selfTree;
    return undefined;
  }

  setPluginStatus(message) {
    this.statuses.push(message);
  }

  setPluginError(message) {
    this.errors.push(message);
  }

  debug(...args) {
    this.debugLines.push(args.join(' '));
  }

  error(...args) {
    this.debugLines.push(`ERROR ${args.join(' ')}`);
  }

  /** Sends a delta to every live subscription that asked for one of its paths. */
  push(path, value, { source = 'test.3', timestamp } = {}) {
    const delta = {
      context: 'vessels.self',
      updates: [{ $source: source, timestamp: timestamp || new Date().toISOString(), values: [{ path, value }] }],
    };
    for (const sub of this.subscriptions) {
      if (sub.active && sub.command.subscribe.some((row) => row.path === path)) sub.callback(delta);
    }
  }

  get activeSubscriptions() {
    return this.subscriptions.filter((s) => s.active);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = { controlledClock, FakeApp, sleep, BASE };
