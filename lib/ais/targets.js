/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The AIS targets the boat's receiver hears, for POST /ais.
 */

'use strict';

const STATIC_EVERY_MS = 30 * 60 * 1000;
const MAX_AGE_MS = 6 * 60 * 60 * 1000;
const MAX_AHEAD_MS = 10 * 60 * 1000;

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseMmsi(value) {
  const digits = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^\d{1,9}$/.test(digits)) return null;
  const mmsi = Number(digits);
  return mmsi > 0 ? mmsi : null;
}

function staticFields(vessel) {
  const fields = {};
  if (typeof vessel.name === 'string' && vessel.name.trim() !== '') fields.name = vessel.name.trim();
  const shipType = vessel.design?.aisShipType?.value?.id;
  if (Number.isInteger(shipType) && shipType >= 0 && shipType <= 99) fields.shipType = shipType;
  const aisClass = vessel.sensors?.ais?.class?.value;
  if (aisClass === 'A' || aisClass === 'B') fields.aisClass = aisClass;
  const destination = vessel.navigation?.destination?.commonName?.value;
  if (typeof destination === 'string' && destination.trim() !== '') fields.destination = destination.trim().slice(0, 255);
  const length = finite(vessel.design?.length?.value?.overall);
  if (length !== null && length > 0) fields.length = length;
  const beam = finite(vessel.design?.beam?.value);
  if (beam !== null && beam > 0) fields.beam = beam;
  return fields;
}

class AisTracker {
  constructor({ clock }) {
    this.clock = clock;
    this._sent = new Map(); // mmsi -> { t, fingerprint, staticAt (monotonic) }
  }

  /**
   * The targets to send now, oldest report first: [{ mmsi, target, withStatic }].
   * `vessels` is Signal K's vessels tree; `ownMmsi` the boat's own, if known.
   */
  pending(vessels, ownMmsi) {
    const now = this.clock.wallNow();
    const mono = this.clock.monoNow();
    const out = [];
    const present = new Set();
    if (!vessels || typeof vessels !== 'object' || now === null) return out;
    for (const vessel of Object.values(vessels)) {
      if (!vessel || typeof vessel !== 'object') continue;
      const mmsi = parseMmsi(vessel.mmsi);
      if (mmsi === null || mmsi === ownMmsi) continue;
      present.add(mmsi);
      const report = vessel.navigation?.position;
      const position = report?.value;
      const lat = finite(position?.latitude);
      const lon = finite(position?.longitude);
      if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
      const t = this.clock.toWall(Date.parse(report.timestamp));
      if (t === null || now - t > MAX_AGE_MS || t - now > MAX_AHEAD_MS) continue;
      const last = this._sent.get(mmsi);
      if (last && t <= last.t) continue; // nothing new

      const target = { mmsi, t, position: { lat, lon } };
      const sog = finite(vessel.navigation?.speedOverGround?.value);
      if (sog !== null && sog >= 0) target.sog = sog;
      const cog = finite(vessel.navigation?.courseOverGroundTrue?.value);
      if (cog !== null) target.cog = cog;
      const heading = finite(vessel.navigation?.headingTrue?.value);
      if (heading !== null) target.heading = heading;

      const fields = staticFields(vessel);
      const fingerprint = JSON.stringify(fields);
      const withStatic = Object.keys(fields).length > 0 &&
        (!last || last.fingerprint !== fingerprint || mono - last.staticAt >= STATIC_EVERY_MS);
      if (withStatic) Object.assign(target, fields);
      out.push({ mmsi, target, fingerprint, withStatic });
    }
    // Targets that left the receiver's range are forgotten.
    for (const mmsi of this._sent.keys()) {
      if (!present.has(mmsi)) this._sent.delete(mmsi);
    }
    out.sort((a, b) => a.target.t - b.target.t);
    return out;
  }

  /** Saillogger has these. */
  sent(entries) {
    const mono = this.clock.monoNow();
    for (const { mmsi, target, fingerprint, withStatic } of entries) {
      const last = this._sent.get(mmsi);
      this._sent.set(mmsi, {
        t: target.t,
        fingerprint: withStatic ? fingerprint : last ? last.fingerprint : null,
        staticAt: withStatic ? mono : last ? last.staticAt : -Infinity,
      });
    }
  }

  get tracked() {
    return this._sent.size;
  }
}

module.exports = { AisTracker, parseMmsi, STATIC_EVERY_MS, MAX_AHEAD_MS };
