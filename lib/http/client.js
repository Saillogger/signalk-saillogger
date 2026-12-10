/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * A small JSON client for Saillogger's device API, on Node's own http and
 * https modules.
 *
 *   - The Collector ID goes in the Authorization header, never in a URL, and
 *     never into an error or a log line.
 *   - The answer is { status, body }: status 0 when there was no answer at
 *     all (DNS, TCP, TLS, a deadline), body the parsed JSON or null.
 */

'use strict';

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { promisify } = require('util');
const constants = require('../constants');

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

// What a socket the server closed while idle looks like when it is reused.
const STALE_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED']);

function isStaleSocketError(err) {
  return Boolean(err) && (STALE_SOCKET_CODES.has(err.code) || /socket hang up/i.test(err.message || ''));
}

class CollectorClient {
  constructor({
    baseUrl,
    collectorId,
    userAgent,
    idleTimeoutMs = constants.HTTP_IDLE_TIMEOUT_MS,
    totalTimeoutMs = constants.HTTP_TOTAL_TIMEOUT_MS,
    gzipMinBytes = constants.GZIP_MIN_BYTES,
    maxResponseBytes = constants.MAX_RESPONSE_BYTES,
  }) {
    this.base = new URL(baseUrl.replace(/\/+$/, ''));
    this.collectorId = collectorId;
    this.userAgent = userAgent;
    this.idleTimeoutMs = idleTimeoutMs;
    this.totalTimeoutMs = totalTimeoutMs;
    this.gzipMinBytes = gzipMinBytes;
    this.maxResponseBytes = maxResponseBytes;
    this.transport = this.base.protocol === 'http:' ? http : https;
    this.agent = new this.transport.Agent({ keepAlive: true, maxSockets: 4, maxFreeSockets: 2, timeout: 50 * 1000 });
    this.closed = false;
  }

  get(path) {
    return this.request('GET', path);
  }

  post(path, payload) {
    return this.request('POST', path, payload);
  }

  async request(method, path, payload) {
    if (this.closed) return { status: 0, body: null, error: new Error('client closed') };
    const headers = {
      Authorization: `Bearer ${this.collectorId}`,
      'User-Agent': this.userAgent,
      Accept: 'application/json',
      'Accept-Encoding': 'gzip',
    };
    let data = null;
    if (payload !== undefined) {
      data = Buffer.from(JSON.stringify(payload), 'utf8');
      if (data.length >= this.gzipMinBytes) {
        data = await gzip(data);
        headers['Content-Encoding'] = 'gzip';
      }
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = data.length;
    }
    const url = new URL(`${this.base.pathname}${path}`, this.base);
    let result = await this._attempt(method, url, headers, data);
    if (result.status === 0 && result.reusedSocket && isStaleSocketError(result.error) && !this.closed) {
      result = await this._attempt(method, url, headers, data);
    }
    return { status: result.status, body: result.body, error: result.error };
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
        if (req) req.destroy(Object.assign(new Error('request deadline exceeded'), { code: 'ETIMEDOUT' }));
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
              decode(raw, res.headers['content-encoding'])
                .then((text) => finish({ status: res.statusCode, body: parseJson(text) }))
                .catch((err) => finish({ status: res.statusCode, body: null, error: err }));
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

async function decode(raw, encoding) {
  if (raw.length === 0) return '';
  if (typeof encoding === 'string' && encoding.toLowerCase() === 'gzip') {
    return (await gunzip(raw)).toString('utf8');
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

function parseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    return null;
  }
}

module.exports = { CollectorClient, isStaleSocketError, isBatchAnswer, isConfigurationAnswer };
