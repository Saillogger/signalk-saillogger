'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const geo = require('../lib/anchor/geo');

const DEGREE_M = (geo.EARTH_RADIUS_M * Math.PI) / 180;
const EQUATOR = { lat: 0, lon: -140 };
const NORTH = { lat: 70, lon: 25 };
const ANTIMERIDIAN = { lat: -17, lon: 179.9997 };

function angleBetween(a, b) {
  const d = Math.abs(geo.wrapAngle(a) - geo.wrapAngle(b));
  return Math.min(d, 2 * Math.PI - d);
}

function near(actual, expected, tolerance, message) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message || ''} ${actual} is not within ${tolerance} of ${expected}`);
}

test('distances along the equator are the arc on a sphere of 6371.0088 km', () => {
  near(geo.distance(EQUATOR, { lat: 0, lon: -139 }), DEGREE_M, 1e-6);
  near(geo.distance(EQUATOR, { lat: 0, lon: -140 + 30 / DEGREE_M }), 30, 1e-6);
  near(geo.distance(EQUATOR, { lat: 25 / DEGREE_M, lon: -140 }), 25, 1e-6);
  assert.equal(geo.distance(EQUATOR, EQUATOR), 0);
});

test('bearings: east, north, south-west, and across the antimeridian', () => {
  near(geo.bearing(EQUATOR, { lat: 0, lon: -139.999 }), Math.PI / 2, 1e-9);
  near(geo.bearing(EQUATOR, { lat: 0.001, lon: -140 }), 0, 1e-9);
  near(geo.bearing(EQUATOR, { lat: -0.001, lon: -140.001 }), (5 * Math.PI) / 4, 1e-6);
  near(geo.bearing(ANTIMERIDIAN, { lat: -17, lon: -179.9997 }), Math.PI / 2, 1e-4);
});

test('a destination point is at the distance and bearing asked, at 70° N and across the antimeridian', () => {
  for (const from of [EQUATOR, NORTH, ANTIMERIDIAN]) {
    for (const bearing of [0, 0.7854, 2, Math.PI, 4.5, 6]) {
      for (const meters of [0.5, 30, 1000, 2000]) {
        const to = geo.destination(from, bearing, meters);
        assert.ok(to.lon >= -180 && to.lon < 180);
        near(geo.distance(from, to), meters, 1e-6, `distance from ${from.lat},${from.lon}`);
        if (meters > 1) near(angleBetween(geo.bearing(from, to), bearing), 0, 1e-5, 'bearing');
      }
    }
  }
  const across = geo.destination(ANTIMERIDIAN, Math.PI / 2, 100);
  assert.ok(across.lon < -179.99, 'wrapped to the western hemisphere');
});

test('the bow is ahead of the antenna along the heading, and to port of a starboard antenna', () => {
  const east = geo.bowFrom(EQUATOR, Math.PI / 2, { fromBow: 10, fromCenter: 1 });
  near((east.lon - EQUATOR.lon) * DEGREE_M, 10, 0.001, 'east');
  near(east.lat * DEGREE_M, 1, 0.001, 'north, to port');
  const north = geo.bowFrom(NORTH, 0, { fromBow: 9.5, fromCenter: -0.6 });
  near(geo.distance(NORTH, north), Math.hypot(9.5, 0.6), 0.001);
  near(geo.bearing(NORTH, north), Math.atan2(0.6, 9.5), 1e-4, 'to starboard of a port antenna');
});

test('a fix moved to the middle of the hull goes back to the antenna within a centimetre', () => {
  const offsets = [{ fromBow: 9.5, fromCenter: -1.2 }, { fromBow: 2, fromCenter: 0.8 }, { fromBow: 14, fromCenter: 0 }];
  for (const antenna of [EQUATOR, NORTH, ANTIMERIDIAN, { lat: 69.9999, lon: -179.99999 }]) {
    for (const heading of [0, 1, 2.5, Math.PI, 4, 6.2]) {
      for (const offset of offsets) {
        const centre = geo.toCentre(antenna, heading, offset, 12);
        const back = geo.fromCentre(centre, heading, offset, 12);
        assert.ok(geo.distance(antenna, back) < 0.01);
        near(geo.distance(antenna, centre), Math.hypot(offset.fromBow - 6, offset.fromCenter), 0.02, 'lever arm');
      }
    }
  }
});

test('the move to the middle of the hull, worked by hand', () => {
  // Heading north, antenna 2 m from the bow of a 12 m hull: the middle is 4 m aft.
  const centre = geo.toCentre(EQUATOR, 0, { fromBow: 2, fromCenter: 0 }, 12);
  near(centre.lat, (-4 / geo.CORRECTOR_RADIUS_M) * (180 / Math.PI), 1e-12);
  near(centre.lon, EQUATOR.lon, 1e-12);
  // Heading east, antenna 1 m to starboard on the middle: the middle is 1 m north.
  const beam = geo.toCentre(EQUATOR, Math.PI / 2, { fromBow: 6, fromCenter: 1 }, 12);
  near(beam.lat, (1 / geo.CORRECTOR_RADIUS_M) * (180 / Math.PI), 1e-12);
});

test('positions: 0,0 and out of range are none', () => {
  assert.deepEqual(geo.position(0.5, -140), { lat: 0.5, lon: -140 });
  assert.equal(geo.position(0, 0), null);
  assert.equal(geo.position(91, 0), null);
  assert.equal(geo.position(10, -181), null);
  assert.equal(geo.position(NaN, 1), null);
  assert.equal(geo.position('10', 1), null);
  assert.deepEqual(geo.position(0, 1e-6), { lat: 0, lon: 1e-6 });
});

test('the median of three, and angles and longitudes wrapped', () => {
  assert.equal(geo.median3(3, 1, 2), 2);
  assert.equal(geo.median3(1, 1, 5), 1);
  assert.equal(geo.median3(9, 4, 9), 9);
  near(geo.wrapAngle(-0.5), 2 * Math.PI - 0.5, 1e-12);
  near(geo.wrapAngle(7), 7 - 2 * Math.PI, 1e-12);
  assert.equal(geo.wrapLongitude(181), -179);
  assert.equal(geo.wrapLongitude(-180.5), 179.5);
});
