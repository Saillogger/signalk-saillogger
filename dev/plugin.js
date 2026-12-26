#!/usr/bin/env node
/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The plugin outside Signal K, to try Anchor Alarm by Saillogger against it
 * on a Mac: the real plugin, with the fake Signal K of the tests, handing
 * its subscriptions each value on its own as Signal K does, its local API
 * and watch port on 127.0.0.1, already paired with a made-up Collector ID.
 * Not part of the package.
 *
 *   node dev/plugin.js [--dir DIR] [--api-port PORT] [--watch-port PORT]
 *
 *   --dir         its data: link.json, with the device key made at the
 *                 first run and kept, and the rest (~/.saillogger-dev)
 *   --api-port    the local API's port (27853)
 *   --watch-port  the watch port's (3858)
 *
 * It prints the device key's id (the TXT record's fp) and the ports, then
 * takes a JSON object a line on stdin:
 *
 *   {"position": {"lat": 36.93, "lon": 24.69}}   a fix, now
 *   {"heading": 214}                              her heading, in degrees true
 *   {"headingMagnetic": 211}                      her heading, in degrees
 *                    magnetic, made true with the World Magnetic Model at
 *                    her latest fix, so none before her first
 *   {"wind": {"speed": 6.2, "angle": -30}}        the apparent wind, in m/s
 *                    and in degrees off her bow, positive to starboard
 *   {"depth": {"belowKeel": 4.74, "belowTransducer": 6.24}}
 *                    the depth, in metres: either or both
 *   {"phones": [{"keyId", "key", "role", "member"}]}
 *                    her phones list, in place of the one before; a session
 *                    whose key it no longer has is closed
 *   {"checks": false}, {"checks": true}
 *                    stops the watch's checks, its sessions staying up, or
 *                    runs them again
 *
 * A line may hold several, taken in the order above, so a heading comes
 * before the wind it turns true. The wind's speed and direction are the
 * means of its readings in the last 10 s: send it each second, as a wind
 * sensor would. A fix and the wind each second, from a shell:
 *
 *   while sleep 1; do echo '{"position":{"lat":36.93,"lon":24.69},"wind":{"speed":6.2,"angle":-30}}'; done | node dev/plugin.js
 *
 * Saillogger is SAILLOGGER_API_URL when set, for a fake of it; else an
 * address on this machine where nothing answers, so that the made-up
 * Collector ID never reaches Saillogger.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { Runtime } = require('../lib/runtime');
const { LinkFile, newLink, LINK_FILE } = require('../lib/pairing/link-file');
const { makeDeviceKey } = require('../lib/pairing/device-key');
const { phonesFrom } = require('../lib/local/phones');
const { LOCAL_API_PORT, WATCH_PORT } = require('../lib/constants');
const { FakeApp, testRuntime } = require('../test/helpers/fakes');

const COLLECTOR_ID = 'DEVBOAT00000000000'; // made up
const NOWHERE = 'http://127.0.0.1:9/api/v2/collector'; // nothing answers there
const GPS = 'dev.gps';
const COMPASS = 'dev.compass';
const WIND = 'dev.wind';
const SOUNDER = 'dev.sounder';

const log = (line) => process.stderr.write(`${line}\n`);

function parseArgs(argv) {
  const out = { dir: path.join(os.homedir(), '.saillogger-dev'), apiPort: LOCAL_API_PORT, watchPort: WATCH_PORT };
  const names = { '--dir': 'dir', '--api-port': 'apiPort', '--watch-port': 'watchPort' };
  for (let i = 0; i < argv.length; i += 2) {
    const name = names[argv[i]];
    if (!name || argv[i + 1] === undefined) throw new Error(`usage: node dev/plugin.js [--dir DIR] [--api-port PORT] [--watch-port PORT]`);
    out[name] = name === 'dir' ? path.resolve(argv[i + 1]) : Number(argv[i + 1]);
    if (name !== 'dir' && !(Number.isInteger(out[name]) && out[name] >= 0 && out[name] <= 65535)) throw new Error(`${argv[i]}: a port`);
  }
  return out;
}

/** Saillogger's address: SAILLOGGER_API_URL, never the real Saillogger, else nowhere. */
function apiUrl() {
  const url = (process.env.SAILLOGGER_API_URL || '').trim();
  if (!url) return NOWHERE;
  if (/(^|\.)saillogger\.com$/i.test(new URL(url).hostname)) throw new Error('SAILLOGGER_API_URL: a fake Saillogger, never the real one');
  return url;
}

/** Pairs `dir` with the made-up Collector ID and a new device key, unless it has a link.json. */
function pair(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = new LinkFile(path.join(dir, LINK_FILE));
  if (fs.existsSync(file.file)) return;
  file.write(newLink({ source: 'app', collectorId: COLLECTOR_ID, anchorOnly: true, label: 'Dev Boat', device: makeDeviceKey() }));
}

/** A delta from `source`, the receiver unless given, now. */
function delta(app, values, source = GPS) {
  return { context: app.selfContext, updates: [{ $source: source, timestamp: new Date().toISOString(), values }] };
}

/** Degrees as radians. */
function radians(degrees) {
  return (degrees * Math.PI) / 180;
}

/** One line from stdin. */
function take(runtime, app, message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('a JSON object a line');
  const parts = runtime.parts;
  if (!parts) throw new Error('not paired');
  const known = ['position', 'heading', 'headingMagnetic', 'wind', 'depth', 'phones', 'checks'].filter((key) => key in message);
  if (!known.length) throw new Error('position, heading, headingMagnetic, wind, depth, phones or checks');
  if ('position' in message) {
    const { lat, lon } = message.position || {};
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error('position: {"lat", "lon"}, in degrees');
    app.pushDelta(delta(app, [
      { path: 'navigation.position', value: { latitude: lat, longitude: lon } },
      { path: 'navigation.gnss.methodQuality', value: 'GNSS Fix' },
      { path: 'navigation.gnss.satellites', value: 10 },
      { path: 'navigation.gnss.horizontalDilution', value: 0.8 },
    ]));
  }
  if ('heading' in message) {
    if (!Number.isFinite(message.heading)) throw new Error('heading: in degrees true');
    app.pushDelta(delta(app, [{ path: 'navigation.headingTrue', value: radians(message.heading) }]));
  }
  if ('headingMagnetic' in message) {
    if (!Number.isFinite(message.headingMagnetic)) throw new Error('headingMagnetic: in degrees magnetic');
    app.pushDelta(delta(app, [{ path: 'navigation.headingMagnetic', value: radians(message.headingMagnetic) }], COMPASS));
  }
  if ('wind' in message) {
    const { speed, angle } = message.wind || {};
    if (!Number.isFinite(speed) || speed < 0 || !Number.isFinite(angle)) {
      throw new Error('wind: {"speed", "angle"}, in m/s and in degrees off her bow, positive to starboard');
    }
    app.pushDelta(delta(app, [
      { path: 'environment.wind.speedApparent', value: speed },
      { path: 'environment.wind.angleApparent', value: radians(angle) },
    ], WIND));
  }
  if ('depth' in message) {
    const { belowKeel, belowTransducer } = message.depth || {};
    const depths = Object.entries({ belowKeel, belowTransducer }).filter(([, value]) => value !== undefined);
    if (!depths.length || !depths.every(([, value]) => Number.isFinite(value))) {
      throw new Error('depth: {"belowKeel", "belowTransducer"}, either or both, in metres');
    }
    app.pushDelta(delta(app, depths.map(([name, value]) => ({ path: `environment.depth.${name}`, value })), SOUNDER));
  }
  if ('phones' in message) {
    if (!Array.isArray(message.phones)) throw new Error('phones: a list');
    const phones = phonesFrom({ phones: message.phones });
    parts.settings.apply({ ...parts.settings.current, anchorAlarm: { phones } });
    log(`her phones: ${phones.length} of ${message.phones.length} taken`);
  }
  if ('checks' in message) {
    if (typeof message.checks !== 'boolean' || !parts.watch) throw new Error('checks: true or false, with a watch');
    if (message.checks) delete parts.watch.tick;
    else parts.watch.tick = () => {};
    log(`the watch's checks ${message.checks ? 'run' : 'stopped'}`);
  }
}

async function listening(runtime) {
  for (let i = 0; i < 250; i++) {
    const api = runtime.localApi.status.listening[0];
    const watchPort = runtime.parts && runtime.parts.watchPort;
    if (api && watchPort && watchPort.port !== null) return { api: api.port, watch: watchPort.port };
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('the local API or the watch port did not open');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const url = apiUrl();
  pair(args.dir);
  const app = new FakeApp({ dataDir: args.dir, perPath: true });
  let shown = null;
  const show = (line) => {
    if (line !== shown) log(`status: ${line}`);
    shown = line;
  };
  app.debug = (...words) => log(words.join(' '));
  app.error = (...words) => log(`error: ${words.join(' ')}`);
  app.setPluginStatus = show;
  app.setPluginError = (line) => show(`error: ${line}`);
  const runtime = new Runtime(app, {}, testRuntime({
    env: { SAILLOGGER_API_URL: url },
    localApi: { port: args.apiPort, hostName: os.hostname() },
    watchPort: { port: args.watchPort },
  }));
  if (!runtime.start()) throw new Error(shown);
  const ports = await listening(runtime);
  process.stdout.write([
    `fp: ${runtime.deviceKey.id}`,
    `local API: http://127.0.0.1:${ports.api}/saillogger/v1/info`,
    `watch port: 127.0.0.1:${ports.watch}`,
    `data: ${args.dir}`,
    `Saillogger: ${url === NOWHERE ? 'none (SAILLOGGER_API_URL names a fake one)' : url}`,
    '',
  ].join('\n'));

  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    if (!line.trim()) return;
    try {
      take(runtime, app, JSON.parse(line));
    } catch (err) {
      log(`not taken: ${err.message}`);
    }
  });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await runtime.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err) => {
  log(err.message);
  process.exit(1);
});
