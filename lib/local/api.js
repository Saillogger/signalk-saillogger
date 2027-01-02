/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The plugin's API on the boat's network, for the Anchor Alarm App: plain
 * HTTP on one port (27853) of each LAN address, GET only, JSON answers that
 * are never cached.
 *
 *   - A connection from a source that is not on-link is closed unanswered.
 *   - Requests with an Origin or Fetch Metadata header (browsers), requests
 *     for another host, and requests without a Saillogger-App header are
 *     refused. No CORS headers are sent.
 *   - Each source address has a rate limit, and a request that takes 30 s to
 *     come is cut off: less, and one that came while Signal K was too busy to
 *     read it would be.
 *   - The LAN addresses are looked at again every minute, and listeners
 *     opened or closed to match. A port another program holds is reported,
 *     and tried again then.
 */

'use strict';

const http = require('http');
const os = require('os');
const { performance } = require('perf_hooks');
const { lanAddresses, isOnLink, isAllowedHost, bindAddress, plainAddress } = require('./lan');
const { LOCAL_API_PORT, SECOND, MINUTE } = require('../constants');

// Sent by the Anchor Alarm App with every request: its platform and version, such as ios/1.4.0.
const APP_HEADER = 'Saillogger-App';
const APP_HEADER_MAX = 64; // characters

const DEFAULTS = Object.freeze({
  recheckMs: MINUTE, // how often the LAN addresses are looked at
  burst: 30, // requests a source may make at once
  perSecond: 1, // and then, each second
  maxSources: 256, // sources the rate limit keeps track of
  headersTimeoutMs: 30 * SECOND,
  requestTimeoutMs: 30 * SECOND,
  idleTimeoutMs: 30 * SECOND,
  keepAliveTimeoutMs: 5 * SECOND,
  maxConnections: 32, // at once, on each address
  maxHeaderBytes: 8 * 1024,
});

/** Token buckets, one per source: `burst` at once, refilled at `perSecond`. */
class RateLimit {
  constructor({ burst, perSecond, maxSources, now }) {
    this.burst = burst;
    this.perSecond = perSecond;
    this.maxSources = maxSources;
    this.now = now;
    this._buckets = new Map(); // source -> { tokens, at }
  }

  /** 0 when `source` may make a request now, else the ms until it may. */
  take(source) {
    const now = this.now();
    let bucket = this._buckets.get(source);
    if (bucket) {
      this._buckets.delete(source); // to the end: the oldest are let go first
      bucket.tokens = Math.min(this.burst, bucket.tokens + ((now - bucket.at) / 1000) * this.perSecond);
      bucket.at = now;
    } else {
      bucket = { tokens: this.burst, at: now };
    }
    this._buckets.set(source, bucket);
    if (this._buckets.size > this.maxSources) this._buckets.delete(this._buckets.keys().next().value);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return 0;
    }
    return Math.ceil(((1 - bucket.tokens) / this.perSecond) * 1000);
  }
}

function isBrowser(headers) {
  return headers.origin !== undefined || Object.keys(headers).some((name) => name.startsWith('sec-fetch-'));
}

/** The Saillogger-App header's value, trimmed; null when it is missing, empty or too long. */
function appOf(headers) {
  const value = headers[APP_HEADER.toLowerCase()];
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text !== '' && text.length <= APP_HEADER_MAX ? text : null;
}

function send(res, status, body, headers = {}) {
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(data);
}

function keyOf(local) {
  return `${local.name}|${local.address}|${local.prefix}`;
}

class LocalApi {
  /**
   * @param {number} port         the port, on every address
   * @param {function} addresses  () => the LAN addresses to listen on, [{ name, address, family, prefix }]
   * @param {object} routes       path -> ({ source, local, app }) => { status, body, headers }
   * @param {function} onChange   the listeners or their trouble changed
   */
  constructor({
    port = LOCAL_API_PORT, addresses = () => lanAddresses(), hostName = os.hostname(), routes = {},
    log = () => {}, onChange = () => {}, now = () => performance.now(), timing = {},
  } = {}) {
    this.port = port;
    this.addresses = addresses;
    this.hostName = hostName;
    this.routes = routes;
    this.log = log;
    this.onChange = onChange;
    this.timing = { ...DEFAULTS, ...timing };
    this.limit = new RateLimit({ burst: this.timing.burst, perSecond: this.timing.perSecond, maxSources: this.timing.maxSources, now });
    this._listeners = new Map(); // key -> { local, server, sockets, listening, port }
    this._failed = new Map(); // key -> { local, code }
    this._timer = null;
    this._running = false;
    this.stats = { requests: 0, refused: 0, dropped: 0 };
  }

  start() {
    if (this._running) return;
    this._running = true;
    this.sync();
    this._timer = setInterval(() => this.sync(), this.timing.recheckMs);
  }

  stop() {
    this._running = false;
    clearInterval(this._timer);
    this._timer = null;
    for (const entry of this._listeners.values()) this._close(entry);
    this._listeners.clear();
    this._failed.clear();
  }

  /**
   * { port, listening: [{ address, port }], failed: [{ address, code }], error }:
   * error is 'EADDRINUSE' while another program holds the port on an address.
   */
  get status() {
    const failed = [...this._failed.values()].map((f) => ({ address: bindAddress(f.local), code: f.code }));
    return {
      port: this.port,
      listening: [...this._listeners.values()].filter((e) => e.listening)
        .map((e) => ({ address: bindAddress(e.local), port: e.port })),
      failed,
      error: failed.some((f) => f.code === 'EADDRINUSE') ? 'EADDRINUSE' : null,
    };
  }

  /** Opens and closes listeners to match the LAN addresses now. */
  sync() {
    if (!this._running) return;
    let wanted;
    try {
      wanted = new Map(this.addresses().map((local) => [keyOf(local), local]));
    } catch (err) {
      this.log(`local API: the network interfaces could not be read (${err.message})`);
      return;
    }
    let changed = false;
    for (const [key, entry] of this._listeners) {
      if (wanted.has(key)) continue;
      this._close(entry);
      this._listeners.delete(key);
      this.log(`local API: ${bindAddress(entry.local)} is gone`);
      changed = true;
    }
    for (const [key, failed] of this._failed) {
      if (wanted.has(key)) continue;
      this._failed.delete(key);
      if (failed.code === 'EADDRINUSE') changed = true;
    }
    for (const [key, local] of wanted) {
      if (!this._listeners.has(key)) this._listen(key, local);
    }
    if (changed) this.onChange();
  }

  _listen(key, local) {
    const server = http.createServer(
      { maxHeaderSize: this.timing.maxHeaderBytes, connectionsCheckingInterval: SECOND },
      (req, res) => this._handle(local, req, res),
    );
    const entry = { local, server, sockets: new Set(), listening: false };
    server.headersTimeout = this.timing.headersTimeoutMs;
    server.requestTimeout = this.timing.requestTimeoutMs;
    server.keepAliveTimeout = this.timing.keepAliveTimeoutMs;
    server.timeout = this.timing.idleTimeoutMs;
    server.maxConnections = this.timing.maxConnections;
    server.on('connection', (socket) => {
      if (!isOnLink(socket.remoteAddress, local)) {
        this.stats.dropped += 1;
        socket.destroy();
        return;
      }
      entry.sockets.add(socket);
      socket.on('close', () => entry.sockets.delete(socket));
    });
    server.on('clientError', (err, socket) => socket.destroy());
    server.on('error', (err) => {
      if (entry.listening) {
        this.log(`local API on ${bindAddress(local)}: ${err.message}`);
        return;
      }
      // Could not listen: tried again at the next look at the addresses.
      if (this._listeners.get(key) === entry) this._listeners.delete(key);
      if (!this._running) return;
      const before = this._failed.get(key);
      this._failed.set(key, { local, code: err.code || 'error' });
      if (!before || before.code !== err.code) {
        this.log(`local API: cannot listen on ${bindAddress(local)} port ${this.port} (${err.code || err.message})`);
        if (err.code === 'EADDRINUSE' || (before && before.code === 'EADDRINUSE')) this.onChange();
      }
    });
    this._listeners.set(key, entry);
    server.listen({ host: bindAddress(local), port: this.port }, () => {
      if (this._listeners.get(key) !== entry) {
        server.close(); // closed meanwhile: Node 18 listens anyway
        return;
      }
      entry.listening = true;
      entry.port = this.port || server.address().port; // kept: address() throws once the interface is gone
      const before = this._failed.get(key);
      this._failed.delete(key);
      this.log(`local API: listening on ${bindAddress(local)} port ${entry.port}`);
      if (before && before.code === 'EADDRINUSE') this.onChange();
    });
  }

  _close(entry) {
    entry.listening = false;
    entry.server.close();
    for (const socket of entry.sockets) socket.destroy();
    entry.sockets.clear();
  }

  _handle(local, req, res) {
    this.stats.requests += 1;
    const source = plainAddress(req.socket.remoteAddress);
    const wait = this.limit.take(source);
    if (wait > 0) {
      this.stats.refused += 1;
      send(res, 429, { error: 'rate-limited' }, { 'Retry-After': String(Math.max(1, Math.ceil(wait / 1000))) });
      return;
    }
    if (isBrowser(req.headers) || !isAllowedHost(req.headers.host, this.hostName)) {
      this.stats.refused += 1;
      send(res, 403, { error: 'forbidden' });
      return;
    }
    const app = appOf(req.headers);
    if (app === null) {
      this.stats.refused += 1;
      send(res, 403, { error: 'saillogger-app-required' });
      return;
    }
    if (typeof req.url !== 'string' || !req.url.startsWith('/')) {
      send(res, 400, { error: 'bad-request' });
      return;
    }
    const pathname = req.url.split('?')[0];
    const route = Object.prototype.hasOwnProperty.call(this.routes, pathname) ? this.routes[pathname] : null;
    if (!route) {
      send(res, 404, { error: 'not-found' });
      return;
    }
    if (req.method !== 'GET') {
      send(res, 405, { error: 'method-not-allowed' }, { Allow: 'GET' });
      return;
    }
    let answer;
    try {
      answer = route({ source, local, app });
    } catch (err) {
      this.log(`local API: ${pathname}: ${err.message}`);
      send(res, 500, { error: 'internal' });
      return;
    }
    send(res, answer.status, answer.body, answer.headers);
  }
}

module.exports = { LocalApi, RateLimit, isBrowser, appOf, APP_HEADER, APP_HEADER_MAX, DEFAULTS };
