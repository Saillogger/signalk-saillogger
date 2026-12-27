/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * A small JSON client for Saillogger's device API, on Node's own http and
 * https modules.
 *
 *   - The token (the Collector ID, or the pairing secret) goes in the
 *     Authorization header, never in a URL, and never into an error or a
 *     log line.
 *   - Every request names the installation, when it has one.
 *   - The answer is { status, body, headers }: status 0 when there was no
 *     answer at all (DNS, TCP, TLS, a deadline), body the parsed JSON or
 *     null.
 *   - An answer that ends the pairing is also reported to `onUnlinked`,
 *     and the time an answer gives to `onServerTime`.
 */

'use strict';

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { promisify } = require('util');
const constants = require('../constants');
const { INSTALLATION_HEADER, isUnlinked } = require('../pairing/contract');

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

// The header line a gzipped body adds to its request.
const GZIP_HEADER_BYTES = Buffer.byteLength('Content-Encoding: gzip\r\n');

// What a socket the server closed while idle looks like when it is reused.
const STALE_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED']);

function isStaleSocketError(err) {
  return Boolean(err) && (STALE_SOCKET_CODES.has(err.code) || /socket hang up/i.test(err.message || ''));
}

class CollectorClient {
  constructor({
    baseUrl,
    token,
    installationId = null,
    userAgent,
    onUnlinked = () => {},
    onServerTime = () => {},
    idleTimeoutMs = constants.HTTP_IDLE_TIMEOUT_MS,
    totalTimeoutMs = constants.HTTP_TOTAL_TIMEOUT_MS,
    keepOpenMs = constants.HTTP_KEEP_OPEN_MS,
    gzipMinBytes = constants.GZIP_MIN_BYTES,
    maxResponseBytes = constants.MAX_RESPONSE_BYTES,
  }) {
    this.base = new URL(baseUrl.replace(/\/+$/, ''));
    this.token = token;
    this.installationId = installationId;
    this.userAgent = userAgent;
    this.onUnlinked = onUnlinked;
    this.onServerTime = onServerTime;
    this.idleTimeoutMs = idleTimeoutMs;
    this.totalTimeoutMs = totalTimeoutMs;
    this.gzipMinBytes = gzipMinBytes;
    this.maxResponseBytes = maxResponseBytes;
    this.transport = this.base.protocol === 'http:' ? http : https;
    // An unused connection stays open for keepOpenMs, then closes. TCP keep-alive
    // probes would start only after twice that without a packet, so none go out.
    this.agent = new this.transport.Agent({
      keepAlive: true,
      keepAliveMsecs: 2 * keepOpenMs,
      maxSockets: 4,
      maxFreeSockets: 2,
      timeout: keepOpenMs,
    });
    this.closed = false;
  }

  get(path) {
    return this.request('GET', path);
  }

  post(path, payload) {
    return this.request('POST', path, payload);
  }

  async request(method, path, payload) {
    if (this.closed) return closedAnswer();
    const headers = {
      Authorization: `Bearer ${this.token}`,
      'User-Agent': this.userAgent,
      Accept: 'application/json',
      'Accept-Encoding': 'gzip',
    };
    if (this.installationId) headers[INSTALLATION_HEADER] = this.installationId;
    let data = null;
    if (payload !== undefined) {
      data = Buffer.from(JSON.stringify(payload), 'utf8');
      if (data.length >= this.gzipMinBytes) {
        const packed = await gzip(data);
        // Gzipped only when that, its header line included, is smaller.
        if (packed.length + GZIP_HEADER_BYTES < data.length) {
          data = packed;
          headers['Content-Encoding'] = 'gzip';
        }
        if (this.closed) return closedAnswer();
      }
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = data.length;
    }
    const url = new URL(`${this.base.pathname}${path}`, this.base);
    let result = await this._attempt(method, url, headers, data);
    if (result.status === 0 && result.reusedSocket && isStaleSocketError(result.error) && !this.closed) {
      result = await this._attempt(method, url, headers, data);
    }
    if (result.status === 200 && hasNumbers(result.body, 'serverTime')) this.onServerTime(result.body.serverTime);
    if (isUnlinked(result.status, result.body)) this.onUnlinked();
    return { status: result.status, body: result.body, headers: result.headers || {}, error: result.error };
  }

  close() {
    this.closed = true;
    this.agent.destroy();
  }

  _attempt(method, url, headers, data) {
    return new Promise((resolve) => {
      let settled = false;
      let req = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        resolve({ ...result, reusedSocket: Boolean(req && req.reusedSocket) });
      };
      const deadline = setTimeout(() => {
        const error = Object.assign(new Error('request deadline exceeded'), { code: 'ETIMEDOUT' });
        if (req) req.destroy(error);
        // Not left to req's 'error': a connection closed partway through an answer gives none on Node.js 14.
        finish({ status: 0, body: null, error });
      }, this.totalTimeoutMs);

      try {
        req = this.transport.request(
          {
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port || undefined,
            path: `${url.pathname}${url.search}`,
            method,
            headers,
            agent: this.agent,
            // The idle deadline also covers the lookup and the connection.
            timeout: this.idleTimeoutMs,
          },
          (res) => {
            const chunks = [];
            let size = 0;
            res.on('data', (chunk) => {
              size += chunk.length;
              if (size > this.maxResponseBytes) {
                res.destroy(new Error('response too large'));
                return;
              }
              chunks.push(chunk);
            });
            res.on('error', (err) => finish({ status: 0, body: null, error: err }));
            res.on('end', () => {
              const raw = Buffer.concat(chunks);
              decode(raw, res.headers['content-encoding'], this.maxResponseBytes)
                .then((text) => finish({ status: res.statusCode, body: parseJson(text), headers: res.headers }))
                // One that inflates past the cap is no answer, as one too large on the wire is.
                .catch((err) => finish({ status: err.code === 'ERR_BUFFER_TOO_LARGE' ? 0 : res.statusCode, body: null, headers: res.headers, error: err }));
            });
          },
        );
      } catch (err) {
        finish({ status: 0, body: null, error: err });
        return;
      }
      req.setTimeout(this.idleTimeoutMs, () => {
        req.destroy(Object.assign(new Error('no data for too long'), { code: 'ETIMEDOUT' }));
      });
      req.on('error', (err) => finish({ status: 0, body: null, error: err }));
      req.end(data || undefined);
    });
  }
}

/** An answer's text: gzip inflated to `maxBytes` at most, as its bytes on the wire are, or it fails (ERR_BUFFER_TOO_LARGE). */
async function decode(raw, encoding, maxBytes) {
  if (raw.length === 0) return '';
  if (typeof encoding === 'string' && encoding.toLowerCase() === 'gzip') {
    return (await gunzip(raw, { maxOutputLength: maxBytes })).toString('utf8');
  }
  return raw.toString('utf8');
}

/** Whether a body is the service's answer: an object with every one of these numeric fields. */
function hasNumbers(body, ...fields) {
  return Boolean(body) && typeof body === 'object' && !Array.isArray(body) &&
    fields.every((field) => typeof body[field] === 'number' && Number.isFinite(body[field]));
}

/** The service's answer to a batch carries `accepted` and `serverTime`. */
const isBatchAnswer = (body) => hasNumbers(body, 'accepted', 'serverTime');

/** The service's configuration carries `configVersion`, `serverTime` and a `monitoring` object. */
const isConfigurationAnswer = (body) => hasNumbers(body, 'configVersion', 'serverTime') &&
  Boolean(body.monitoring) && typeof body.monitoring === 'object' && !Array.isArray(body.monitoring);

function closedAnswer() {
  return { status: 0, body: null, headers: {}, error: new Error('client closed') };
}

/** How long a Retry-After header asks to wait, in ms, or null when it does not say. */
function retryAfterMs(headers, now = Date.now()) {
  const value = headers ? headers['retry-after'] : undefined;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

function parseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    return null;
  }
}

module.exports = { CollectorClient, isStaleSocketError, isBatchAnswer, isConfigurationAnswer, retryAfterMs };
