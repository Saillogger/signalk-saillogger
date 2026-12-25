'use strict';

const http = require('http');
const { EventEmitter } = require('events');
const { Clock } = require('../../lib/clock');
const { FakeSocket } = require('./mdns');

const BASE = Date.UTC(2026, 10, 20, 14, 0, 0);
const SELF_CONTEXT = 'vessels.urn:mrn:signalk:uuid:00000000-0000-4000-8000-000000000001';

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

/** Whether a subscription to `pattern` is handed `path`: a * in it stands for any text, as in Signal K. */
function matches(pattern, path) {
  const [head, tail] = pattern.split('*');
  if (tail === undefined) return path === pattern;
  return path.length >= head.length + tail.length && path.startsWith(head) && path.endsWith(tail);
}

/**
 * Enough of a Signal K server for the plugin: the self tree for
 * getSelfPath, a subscription manager that records rows and lets the test
 * push deltas, the delta input handlers, the delta cache's source names,
 * the sources, the events, the status calls, and what the plugin would
 * put into Signal K's data. With `perPath`, a subscription is handed each
 * value of an update as a delta of its own, one after the other in one go,
 * as Signal K hands them; else each delta whole.
 */
class FakeApp extends EventEmitter {
  constructor({
    dataDir, self = {}, vessels = {}, version = '2.37.0', selfContext = SELF_CONTEXT, sources = null, perPath = false,
  } = {}) {
    super();
    this.perPath = perPath;
    this.dataDir = dataDir;
    this.selfTree = self;
    this.vessels = vessels;
    this.sourcesTree = sources; // what getPath('/sources') answers
    this.selfContext = selfContext;
    this.config = { version };
    this.inputHandlers = [];
    this.deltaCache = { canonicaliseSourceRef: (ref) => ref };
    this.statuses = [];
    this.errors = [];
    this.handled = []; // what the plugin put into Signal K's data: [id, delta]
    this.shown = []; // { status } or { error }, in the order the plugin set them
    this.debugLines = [];
    this.savedOptions = []; // what the plugin saved as its options
    this.saveError = null; // when set, saving the options fails with it
    this.heldSaves = null; // when an array, saves wait in it for the test to answer: { options, answer(err) }
    this.subscriptions = [];
    this.replay = []; // deltas handed to each new subscription, as Signal K's cache does
    this.heldBack = new Set(); // sources whose positions Signal K's priorities hold back, as from 2.28: heard by the input handlers only
    this.subscriptionmanager = {
      subscribe: (command, unsubscribes, errorCallback, callback) => {
        const sub = { command, callback, active: true };
        this.subscriptions.push(sub);
        unsubscribes.push(() => {
          sub.active = false;
        });
        for (const delta of this.replay.flatMap((d) => this._handed(d))) {
          if (command.subscribe.some((row) => delta.updates.some((u) => u.values.some((v) => matches(row.path, v.path))))) {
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
    if (path === '/sources') return this.sourcesTree || undefined;
    if (path === 'vessels') return this.vessels;
    if (path === 'self') return 'vessels.self';
    if (path === 'vessels.self') return this.selfTree;
    return undefined;
  }

  setPluginStatus(message) {
    this.statuses.push(message);
    this.shown.push({ status: message });
  }

  /** Answers at once, unless the test holds the saves; a save that fails is not recorded. */
  savePluginOptions(configuration, callback) {
    const options = JSON.parse(JSON.stringify(configuration));
    const answer = (err = this.saveError) => {
      if (!err) this.savedOptions.push(options);
      callback(err);
    };
    if (this.heldSaves) this.heldSaves.push({ options, answer });
    else answer();
  }

  setPluginError(message) {
    this.errors.push(message);
    this.shown.push({ error: message });
  }

  /** The line Signal K shows for the plugin now: { status } or { error }. */
  get line() {
    return this.shown.length ? this.shown[this.shown.length - 1] : {};
  }

  debug(...args) {
    this.debugLines.push(args.join(' '));
  }

  error(...args) {
    this.debugLines.push(`ERROR ${args.join(' ')}`);
  }

  registerDeltaInputHandler(handler) {
    this.inputHandlers.push(handler);
  }

  handleMessage(id, delta) {
    this.handled.push([id, delta]);
  }

  /**
   * Runs `delta` through the input handlers, then to every live
   * subscription that asked for one of its paths: what came out, or null
   * when a handler kept it. A handler that calls next twice throws.
   */
  pushDelta(delta) {
    let out = null;
    const step = (i, d) => {
      if (i === this.inputHandlers.length) {
        out = d;
        return;
      }
      let called = false;
      this.inputHandlers[i](d, (passed) => {
        if (called) throw new Error('next called twice');
        called = true;
        step(i + 1, passed);
      });
    };
    step(0, delta);
    if (!out) return null;
    for (const handed of this._handed(this._preferred(out))) {
      for (const sub of this.subscriptions) {
        const asked = (p) => sub.command.subscribe.some((row) => matches(row.path, p));
        if (sub.active && handed.updates.some((u) => (u.values || []).some((v) => asked(v.path)))) sub.callback(handed);
      }
    }
    return out;
  }

  /** `delta` after Signal K's source priorities. */
  _preferred(delta) {
    if (!this.heldBack.size) return delta;
    const passes = (u) => (v) => v.path !== 'navigation.position' || !this.heldBack.has(u.$source);
    return { ...delta, updates: delta.updates.map((u) => ({ ...u, values: (u.values || []).filter(passes(u)) })) };
  }

  /** `delta` as a subscription is handed it: whole, or with perPath each value of each update as a delta of its own. */
  _handed(delta) {
    if (!this.perPath) return [delta];
    return delta.updates.flatMap((u) => (u.values || []).map((v) => ({ ...delta, updates: [{ ...u, values: [v] }] })));
  }

  /** Sends a delta to every live subscription that asked for one of its paths. */
  push(path, value, { source = 'test.3', timestamp } = {}) {
    const delta = {
      context: 'vessels.self',
      updates: [{ $source: source, timestamp: timestamp || new Date().toISOString(), values: [{ path, value }] }],
    };
    for (const sub of this.subscriptions) {
      if (sub.active && sub.command.subscribe.some((row) => matches(row.path, path))) sub.callback(delta);
    }
  }

  get activeSubscriptions() {
    return this.subscriptions.filter((s) => s.active);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A LAN address on loopback, for the local API in tests.
const LOOPBACK = Object.freeze({ name: 'test0', address: '127.0.0.1', family: 'IPv4', prefix: 8 });

// The mDNS responder's probes and announcements, quicker than they are.
const MDNS_TIMING = Object.freeze({ probeWaitMs: 0, probeIntervalMs: 5, announceIntervalMs: 5, closeWaitMs: 100 });

// Where the stereo controller looks for stereos in a test that gives none: on loopback, where none answers, and
// at no interface's broadcast address.
const NO_STEREOS = Object.freeze({ bind: { address: '127.0.0.1', port: 0 }, target: { address: '127.0.0.1', port: 9 }, interfaces: () => [] });
// And for their UPnP players: from no address, so that a search sends nothing.
const NO_PLAYERS = Object.freeze({ addresses: () => [], target: { address: '127.0.0.1', port: 9 } });

/**
 * Runtime options for a test: the local API and the watch port on
 * loopback, each on a port of its own, the mDNS responder on a fake
 * socket, and the stereo looked for on loopback only.
 */
function testRuntime({ env = {}, localApi = {}, mdns = {}, watchPort = {}, stereo = {}, ...rest } = {}) {
  const fusion = stereo.fusion || {};
  return {
    env,
    localApi: { port: 0, addresses: () => [LOOPBACK], hostName: 'testhost', ...localApi },
    mdns: { createSocket: () => new FakeSocket(), addresses: () => [LOOPBACK], timing: MDNS_TIMING, ...mdns },
    watchPort: { port: 0, addresses: () => [LOOPBACK], ...watchPort },
    stereo: {
      ...stereo,
      fusion: { ...fusion, network: { ...NO_STEREOS, ...(fusion.network || {}) }, upnp: { ...NO_PLAYERS, ...(fusion.upnp || {}) } },
    },
    ...rest,
  };
}

/**
 * A request to the local API on loopback, as the app makes it (Host: an IP
 * literal, Saillogger-App: test/1.0), with `headers` added, or left out when
 * given as undefined: { status, headers, body }, status 0 when the
 * connection closed unanswered.
 */
function localGet(port, path, { method = 'GET', headers = {}, localAddress } = {}) {
  const sent = { Host: `127.0.0.1:${port}`, 'Saillogger-App': 'test/1.0', ...headers };
  for (const name of Object.keys(sent)) {
    if (sent[name] === undefined) delete sent[name];
  }
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port, path, method, localAddress, agent: false, headers: sent,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', (error) => resolve({ status: 0, error }));
    req.end();
  });
}

module.exports = { controlledClock, FakeApp, sleep, BASE, LOOPBACK, SELF_CONTEXT, testRuntime, localGet };
