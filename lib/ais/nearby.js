/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The boats nearby, for the map in Anchor Alarm by Saillogger: the AIS
 * targets the boat's receiver hears close to her, each with her name, size
 * and heading as her AIS gives them, and where she has lain since she
 * stopped, as Saillogger's dashboards draw them.
 *
 *   - Signal K's vessels tree is read every 30 s, around the boat's latest
 *     fix, however old. A boat counts while her latest report is at most an
 *     hour old, as one that turns her AIS off at anchor is usually still
 *     there. The boat herself, by her MMSI, never does.
 *   - For each boat heard within 1 km, a fix is kept when her report is at
 *     least 5 minutes after the last one kept, for 24 hours at most, so
 *     288 at most. Her fixes are forgotten once she is heard further than
 *     1 km, or not heard for an hour. Kept in memory only: a restart starts
 *     them over.
 *   - Those within 300 m are the boats sent, the nearest first, 30 at most.
 *   - Her line goes by distance, never speed: walking back from her newest
 *     kept fix, each fix within 250 m of it, until two in a row lie
 *     further; a single fix further, with the next older one back within,
 *     is a stray, and is left out. She has no line with fewer than two
 *     points, or once her latest report lies more than 250 m from the
 *     line's newest point: she has left that spot. The whole stop, thinned
 *     evenly to 150 points at most, the first and the last kept.
 *
 * Times are monotonic milliseconds. A report is dated when its timestamp
 * is first seen, by how old that is by the system clock, as replayed
 * values are (vessel/model.js): a step of the system clock moves no report
 * already seen. One dated more than 10 minutes ahead is not taken, nor one
 * no newer than hers already held: hers stays.
 */

'use strict';

const geo = require('../anchor/geo');
const { parseMmsi, MAX_AHEAD_MS } = require('./targets');

const READ_EVERY_MS = 30 * 1000; // the vessels tree is read this often, and the boats sent
const HEARD_MS = 60 * 60 * 1000; // a boat counts while her latest report is at most this old
const NEAR_M = 300; // the boats sent are this close to the boat
const MAX_BOATS = 30;
const KEEP_WITHIN_M = 1000; // a boat's fixes are kept while she is heard this close
const KEEP_EVERY_MS = 5 * 60 * 1000; // at most one fix kept this often
const KEEP_MS = 24 * 60 * 60 * 1000; // a fix is dropped once it is this old
const MAX_FIXES = 288; // a day of fixes, 5 minutes apart
const LINE_WITHIN_M = 250; // a line's fixes lie this close to its newest
const MAX_POINTS = 150; // a line has at most this many points

/** `points` thinned evenly to `max` at most, the first and the last kept. */
function thin(points, max) {
  if (points.length <= max) return points;
  const step = (points.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => points[Math.round(i * step)]);
}

/**
 * Her line, from her fixes kept, `fixes`, the oldest first, and her latest
 * report, `position`: the fixes where she has lain since she stopped, the
 * oldest first; [] when she has none.
 */
function lineOf(fixes, position) {
  if (fixes.length < 2) return [];
  const newest = fixes[fixes.length - 1];
  if (geo.distance(position, newest) > LINE_WITHIN_M) return [];
  const within = (fix) => geo.distance(fix, newest) <= LINE_WITHIN_M;
  const line = [newest];
  for (let i = fixes.length - 2; i >= 0; i -= 1) {
    if (within(fixes[i])) line.push(fixes[i]);
    else if (i === 0 || !within(fixes[i - 1])) break; // two in a row further: her stop starts after them
    // else a stray, left out
  }
  return line.length < 2 ? [] : thin(line.reverse(), MAX_POINTS);
}

/** A length or beam, metres, from Signal K's tree: a finite number above 0, else null. */
function size(value) {
  return geo.isFiniteNumber(value) && value > 0 ? value : null;
}

/** Drops the fixes, the oldest first, that are KEEP_MS old or older at `now`. */
function dropOld(fixes, now) {
  let old = 0;
  while (old < fixes.length && now - fixes[old].t >= KEEP_MS) old += 1;
  if (old > 0) fixes.splice(0, old);
}

class Nearby {
  /** @param {Clock} clock  its system clock reads the reports' timestamps, its monotonic one dates them */
  constructor({ clock }) {
    this.clock = clock;
    this._boats = new Map(); // mmsi -> { mmsi, stamp, name, length, beam, position, t, heading, distance, fixes }: those heard within 1 km
  }

  /**
   * Reads Signal K's vessels tree, `vessels`, around `own`, the position of
   * the boat's latest fix, or null before she has one, leaving out `ownMmsi`,
   * hers, if known.
   */
  read(vessels, own, ownMmsi) {
    if (!vessels || typeof vessels !== 'object') return;
    const now = this.clock.monoNow();
    const system = this.clock.systemNow();
    const heard = new Set();
    if (own) {
      for (const vessel of Object.values(vessels)) {
        const report = this._report(vessel, ownMmsi, now, system);
        if (!report || now - report.t > HEARD_MS) continue;
        const distance = geo.distance(own, report.position);
        if (distance > KEEP_WITHIN_M) continue;
        heard.add(report.mmsi);
        this._keep({ ...report, distance }, now);
      }
    }
    // The others, heard further than 1 km, not heard for an hour or gone from the tree, are forgotten.
    for (const mmsi of this._boats.keys()) {
      if (!heard.has(mmsi)) this._boats.delete(mmsi);
    }
  }

  /**
   * Her latest report, from `vessel`: { mmsi, stamp, name, length, beam,
   * position, t, heading }, or null. Her timestamp, `stamp`, is dated when
   * first seen; a report not dated, dated more than 10 minutes ahead, or no
   * newer than hers held, leaves hers.
   */
  _report(vessel, ownMmsi, now, system) {
    if (!vessel || typeof vessel !== 'object') return null;
    const mmsi = parseMmsi(vessel.mmsi);
    if (mmsi === null || mmsi === ownMmsi) return null;
    const report = vessel.navigation?.position;
    const position = geo.position(report?.value?.latitude, report?.value?.longitude);
    if (!position) return null;
    const stamp = report.timestamp;
    const held = this._boats.get(mmsi);
    let t = held && stamp === held.stamp ? held.t : null;
    if (t === null) {
      const ms = typeof stamp === 'string' ? Date.parse(stamp) : NaN;
      if (!Number.isFinite(ms) || ms - system > MAX_AHEAD_MS) return held || null;
      t = now - Math.max(0, system - ms);
      if (held && t <= held.t) return held; // as from a second receiver, or a slower source
    }
    const name = typeof vessel.name === 'string' ? vessel.name.trim() : '';
    const heading = vessel.navigation?.headingTrue?.value;
    return {
      mmsi,
      stamp,
      name: name || null,
      length: size(vessel.design?.length?.value?.overall),
      beam: size(vessel.design?.beam?.value),
      position,
      t,
      heading: geo.isFiniteNumber(heading) ? geo.wrapAngle(heading) : null,
    };
  }

  /** Her `report` taken, with its fix kept when it is KEEP_EVERY_MS after her last one kept, or more. */
  _keep(report, now) {
    let boat = this._boats.get(report.mmsi);
    if (!boat) {
      boat = { fixes: [] };
      this._boats.set(report.mmsi, boat);
    }
    Object.assign(boat, report);
    const { fixes } = boat;
    if (!fixes.length || report.t - fixes[fixes.length - 1].t >= KEEP_EVERY_MS) {
      fixes.push({ t: report.t, lat: report.position.lat, lon: report.position.lon });
    }
    dropOld(fixes, now);
    if (fixes.length > MAX_FIXES) fixes.splice(0, fixes.length - MAX_FIXES);
  }

  /**
   * The boats to send at `now`: those heard in the last hour, within 300 m
   * of the boat, the nearest first, 30 at most, each { mmsi, name, length,
   * beam, position, t, heading, line }, her line's fixes { t, lat, lon }, the
   * oldest first. Her name, length, beam and heading are null when not
   * known; her length overall and beam in metres, as her AIS gives them; the
   * heading in radians.
   */
  boats(now) {
    return [...this._boats.values()]
      .filter((boat) => boat.distance <= NEAR_M && now - boat.t <= HEARD_MS)
      .sort((a, b) => a.distance - b.distance || a.mmsi - b.mmsi)
      .slice(0, MAX_BOATS)
      .map(({ mmsi, name, length, beam, position, t, heading, fixes }) => {
        const line = lineOf(fixes.filter((fix) => now - fix.t < KEEP_MS), position);
        return { mmsi, name, length, beam, position, t, heading, line };
      });
  }
}

module.exports = { Nearby, lineOf, READ_EVERY_MS };
