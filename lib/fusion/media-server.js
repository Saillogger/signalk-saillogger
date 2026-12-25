/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * One sound over HTTP for a renderer to fetch, from a file or from memory:
 * HEAD and GET of a path no one can guess, on one local address and a port
 * of the system's choosing; 404 for anything else, and 403 for every
 * request while it is not allowed.
 */

'use strict';

const crypto = require('crypto');
const dgram = require('dgram');
const fs = require('fs');
const http = require('http');
const path = require('path');

const TYPES = new Map([
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.m4a', 'audio/mp4'],
  ['.aac', 'audio/mp4'],
]);
const MAX_FILE_BYTES = 16 * 1024 * 1024;

/** The Content-Type a sound file is served with, or null for a type not served. */
function mimeType(file) {
  return TYPES.get(path.extname(String(file)).toLowerCase()) || null;
}

/** The local address that reaches an IPv4 address; a connected UDP socket sends nothing. */
function localAddressFor(ip, { createSocket = dgram.createSocket } = {}) {
  return new Promise((resolve, reject) => {
    const socket = createSocket({ type: 'udp4' });
    const done = (err, address) => {
      try {
        socket.close();
      } catch (closeErr) {
        // Closed already.
      }
      if (err) reject(err);
      else resolve(address);
    };
    socket.once('error', (err) => done(err));
    try {
      socket.connect(9, ip, () => done(null, socket.address().address));
    } catch (err) {
      done(err);
    }
  });
}

class MediaServer {
  /**
   * @param {string} file  the sound file: .mp3, .wav, .m4a or .aac; with `data`, only its name
   * @param {Buffer} data  the sound, when it is not read from `file`
   * @param {function} allow  whether it is served, asked at each request: if not, the request is refused
   */
  constructor({ file, data = null, allow = () => true, log = () => {} }) {
    this.file = file;
    this.data = data;
    this.allow = allow;
    this.type = mimeType(file);
    if (!this.type) throw new Error(`cannot serve ${path.extname(String(file)) || 'a file without an extension'}`);
    this.log = log;
    this.host = null;
    this.url = null;
    this.requests = []; // { method, path, from }
    this._server = null;
    this._sockets = new Set(); // to close with it: Node before 18.2 has no closeAllConnections()
  }

  /** Reads the file, unless it has the data, and listens on host: the sound's URL. */
  async start(host) {
    if (this._server) throw new Error('already started');
    const data = this.data || await fs.promises.readFile(this.file);
    if (data.length > MAX_FILE_BYTES) throw new Error(`${path.basename(this.file)} is too large`);
    const route = `/${crypto.randomBytes(16).toString('hex')}${path.extname(this.file).toLowerCase()}`;
    const server = http.createServer((req, res) => {
      this.requests.push({ method: req.method, path: req.url, from: req.socket.remoteAddress });
      if (this.requests.length > 50) this.requests.shift();
      if (!this.allow()) {
        this.log(`Fusion: ${req.method} of the sound from ${req.socket.remoteAddress} refused`);
        res.writeHead(403, { 'Content-Length': 0 });
        res.end();
        return;
      }
      if (req.url !== route) {
        res.writeHead(404, { 'Content-Length': 0 });
        res.end();
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Length': 0 });
        res.end();
        return;
      }
      const range = req.headers.range ? `, Range: ${String(req.headers.range).slice(0, 64)}` : ''; // asked for, though the whole file is sent
      this.log(`Fusion: ${req.method} of the sound from ${req.socket.remoteAddress}${range}`);
      res.writeHead(200, { 'Content-Type': this.type, 'Content-Length': data.length });
      res.end(req.method === 'GET' ? data : undefined);
    });
    server.on('connection', (socket) => {
      this._sockets.add(socket);
      socket.once('close', () => this._sockets.delete(socket));
    });
    this._server = server;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    }).catch((err) => {
      this._server = null;
      throw err;
    });
    server.on('error', (err) => this.log(`Fusion: sound server: ${err.message}`));
    this.host = host;
    this.url = `http://${host}:${server.address().port}${route}`;
    return this.url;
  }

  get listening() {
    return Boolean(this._server && this._server.listening);
  }

  /** The address and port it listens on, or null. */
  address() {
    return this.listening ? this._server.address() : null;
  }

  async close() {
    const server = this._server;
    this._server = null;
    if (!server) return;
    await new Promise((resolve) => {
      server.close(() => resolve());
      for (const socket of this._sockets) socket.destroy();
    });
  }
}

module.exports = { MediaServer, mimeType, localAddressFor, MAX_FILE_BYTES };
