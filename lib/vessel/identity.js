/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * Who the boat is, and what the plugin runs on, for the metadata and the
 * boat check (local/boat-check.js).
 */

'use strict';

const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');

/** The boat's identity from Signal K; a field it does not know is left out. */
function boatIdentity(app) {
  const identity = {};
  const name = app.getSelfPath('name');
  if (typeof name === 'string' && name.trim() !== '') identity.name = name.trim().slice(0, 100);

  const mmsi = app.getSelfPath('mmsi');
  const digits = typeof mmsi === 'number' ? String(mmsi) : typeof mmsi === 'string' ? mmsi.trim() : '';
  // Nine digits; 123456789 is a placeholder some installers enter.
  if (/^[1-9]\d{8}$/.test(digits) && digits !== '123456789') identity.mmsi = Number(digits);

  const dimension = (path) => {
    const value = app.getSelfPath(path);
    return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1000
      ? Math.round(value)
      : undefined;
  };
  const length = dimension('design.length.value.overall');
  const beam = dimension('design.beam.value');
  const height = dimension('design.airHeight.value');
  if (length !== undefined) identity.length = length;
  if (beam !== undefined) identity.beam = beam;
  if (height !== undefined) identity.height = height;

  const shipType = app.getSelfPath('design.aisShipType.value.id');
  if (Number.isInteger(shipType) && shipType >= 0 && shipType <= 99) identity.shipType = shipType;
  return identity;
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return null;
  }
}

/**
 * Whether the plugin runs on a Victron GX, and the GX's product name
 * ("Cerbo GX"), or null: { gx, gxName }. Read once, at start: running
 * product-name blocks.
 */
function detectGx({ run = runQuiet, exists = fs.existsSync } = {}) {
  if (!exists('/etc/venus')) return { gx: false, gxName: null };
  return { gx: true, gxName: (run('/usr/bin/product-name') || '').trim() || null };
}

/**
 * The hardware and system the plugin runs on, with `gx` as detectGx()
 * gives it. On a Victron GX it names the device ("Victron Cerbo GX").
 */
function detectPlatform({ signalkVersion, readFile = readText, run = runQuiet, exists = fs.existsSync, gx = detectGx({ run, exists }) } = {}) {
  let hardware = '';
  let system = '';
  if (gx.gx) {
    hardware = `Victron ${gx.gxName || 'GX device'}`;
    const version = (readFile('/opt/victronenergy/version') || '').split('\n')[0].trim();
    if (version) system = `Venus OS ${version}`;
  } else {
    const model = (readFile('/sys/firmware/devicetree/base/model') || '').replace(/\0/g, '').trim();
    if (model) {
      hardware = model;
    } else {
      const cpuinfo = readFile('/proc/cpuinfo') || '';
      const found = /^Model\s*:\s*(.+)$/im.exec(cpuinfo) || /^model name\s*:\s*(.+)$/im.exec(cpuinfo);
      hardware = found ? found[1].trim() : `${os.type()} ${os.arch()}`;
    }
  }
  const details = [system, signalkVersion ? `Signal K ${signalkVersion}` : ''].filter(Boolean).join(', ');
  return (details ? `${hardware} (${details})` : hardware).slice(0, 120);
}

function runQuiet(command) {
  try {
    return childProcess.execFileSync(command, [], { timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  } catch (err) {
    return null;
  }
}

/**
 * The device's serial number. It must stay what earlier versions of this
 * plugin sent for the same device.
 */
function serialNumber({ readFile = readText, hostname = os.hostname, platform = process.platform } = {}) {
  let id;
  if (platform === 'linux') {
    let text = '';
    let failed = false;
    for (const file of ['/var/lib/dbus/machine-id', '/etc/machine-id']) {
      const content = readFile(file);
      if (content === null) failed = true;
      else text += content;
    }
    if (failed) text += `${hostname()}\n`;
    id = text.split('\n')[0].replace(/\s+/g, '').toLowerCase();
  } else {
    id = hostname().toLowerCase();
  }
  return crypto.createHash('sha256').update(id).digest('hex');
}

module.exports = { boatIdentity, detectGx, detectPlatform, serialNumber };
