/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * Positions on the Earth: distances, bearings, a point at a distance and
 * bearing, and points on the hull from an antenna's offsets.
 *
 * Positions are { lat, lon } in degrees; bearings and headings are true,
 * in radians, clockwise from north; distances are in metres. Offsets on the
 * hull: fromBow is aft of the bow, fromCenter is to starboard of the centre
 * line.
 */

'use strict';

const EARTH_RADIUS_M = 6371008.8;
// The radius Signal K's position corrector moves positions with.
const CORRECTOR_RADIUS_M = 6378137;

const RAD = Math.PI / 180;
const TWO_PI = 2 * Math.PI;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** A longitude in [-180, 180). */
function wrapLongitude(lon) {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/** An angle in [0, 2π). */
function wrapAngle(rad) {
  const a = rad % TWO_PI;
  return a < 0 ? a + TWO_PI : a;
}

/** { lat, lon } when `lat` and `lon` make a position (0,0 does not), else null. */
function position(lat, lon) {
  if (!isFiniteNumber(lat) || !isFiniteNumber(lon)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  if (Math.abs(lat) < 1e-7 && Math.abs(lon) < 1e-7) return null;
  return { lat, lon };
}

/** The great-circle distance from `a` to `b` (haversine). */
function distance(a, b) {
  const p1 = a.lat * RAD;
  const p2 = b.lat * RAD;
  const dp = p2 - p1;
  const dl = (b.lon - a.lon) * RAD;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The initial bearing from `a` to `b`. */
function bearing(a, b) {
  const p1 = a.lat * RAD;
  const p2 = b.lat * RAD;
  const dl = (b.lon - a.lon) * RAD;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return wrapAngle(Math.atan2(y, x));
}

/** The point `meters` from `from` along `bearingRad`, on the sphere. */
function destination(from, bearingRad, meters) {
  const d = meters / EARTH_RADIUS_M;
  const p1 = from.lat * RAD;
  const l1 = from.lon * RAD;
  const sinP2 = Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(bearingRad);
  const p2 = Math.asin(Math.max(-1, Math.min(1, sinP2)));
  const l2 = l1 + Math.atan2(Math.sin(bearingRad) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * sinP2);
  return { lat: p2 / RAD, lon: wrapLongitude(l2 / RAD) };
}

/** North and east metres for `forward` along `heading` and `starboard` to its right. */
function northEast(heading, forward, starboard) {
  const c = Math.cos(heading);
  const s = Math.sin(heading);
  return { north: forward * c - starboard * s, east: forward * s + starboard * c };
}

/** `p` moved `forward` along `heading` and `starboard` to its right, on a plane tangent at `p`. */
function offset(p, heading, forward, starboard, radius = EARTH_RADIUS_M) {
  const { north, east } = northEast(heading, forward, starboard);
  return {
    lat: p.lat + north / radius / RAD,
    lon: wrapLongitude(p.lon + east / (radius * Math.cos(p.lat * RAD)) / RAD),
  };
}

/** The bow, from an antenna at `antenna` with offsets { fromBow, fromCenter }. */
function bowFrom(antenna, heading, { fromBow, fromCenter }) {
  return offset(antenna, heading, fromBow, -fromCenter);
}

/**
 * Where Signal K's corrector puts a fix from an antenna with offsets
 * { fromBow, fromCenter }: the middle of a hull `length` long, on its centre line.
 */
function toCentre(antenna, heading, { fromBow, fromCenter }, length) {
  return offset(antenna, heading, fromBow - length / 2, -fromCenter, CORRECTOR_RADIUS_M);
}

/** The antenna position a fix moved by toCentre() came from. */
function fromCentre(centre, heading, { fromBow, fromCenter }, length) {
  const { north, east } = northEast(heading, fromBow - length / 2, -fromCenter);
  const lat = centre.lat - north / CORRECTOR_RADIUS_M / RAD;
  return {
    lat,
    lon: wrapLongitude(centre.lon - east / (CORRECTOR_RADIUS_M * Math.cos(lat * RAD)) / RAD),
  };
}

/** The middle one of three numbers. */
function median3(a, b, c) {
  return Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
}

module.exports = {
  EARTH_RADIUS_M,
  CORRECTOR_RADIUS_M,
  isFiniteNumber,
  wrapLongitude,
  wrapAngle,
  position,
  distance,
  bearing,
  destination,
  offset,
  bowFrom,
  toCentre,
  fromCentre,
  median3,
};
