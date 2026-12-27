/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The magnetic declination, or variation, by the World Magnetic Model
 * WMM2025 of NOAA's National Centers for Environmental Information (NCEI)
 * and the British Geological Survey, valid from 2025.0 to 2030.0: what
 * makes a magnetic heading true where Signal K has no magnetic variation.
 *
 * Its coefficients are NOAA NCEI's own, WMM2025's WMM.COF (epoch 2025.0,
 * dated 11/13/2024), as published. The WMM is a work of the US government,
 * in the public domain.
 *
 * The field is worked out as the WMM's technical report has it: the
 * position, geodetic on the WGS84 ellipsoid, made geocentric; the Schmidt
 * semi-normalised associated Legendre functions to degree and order 12;
 * the main field with its secular variation from 2025.0; and the field
 * turned back to the ellipsoid's north, east and down. A date before 2025.0
 * or after 2030.0 is taken as the nearer edge: a wrong clock, or a plugin
 * still running after 2030, gets the model's value at its edge, not a wild
 * extrapolation.
 *
 * Latitudes and longitudes in degrees, geodetic (WGS84); altitudes in km
 * above the ellipsoid; dates as decimal years; the field in nanotesla; the
 * declination in radians, east positive.
 */

'use strict';

const RAD = Math.PI / 180;
const EPOCH = 2025.0; // the model's epoch: valid from it
const VALID_UNTIL = 2030.0;
const DEGREE = 12;
// WGS84 as the WMM takes it, in km: its semi-major and semi-minor axes; and the model's reference radius.
const SEMI_MAJOR = 6378.137;
const SEMI_MINOR = 6356.7523142;
const E2 = 1 - (SEMI_MINOR * SEMI_MINOR) / (SEMI_MAJOR * SEMI_MAJOR); // the first eccentricity, squared
const REFERENCE_RADIUS = 6371.2;

/*
 * WMM2025's WMM.COF, as NOAA NCEI publishes it: n, m, the main field's g
 * and h at 2025.0 (nT), and their secular variation (nT a year).
 */
/* eslint-disable array-bracket-spacing, no-multi-spaces */
const WMM2025 = Object.freeze([
  [ 1,  0, -29351.8,     0.0,  12.0,   0.0],
  [ 1,  1,  -1410.8,  4545.4,   9.7, -21.5],
  [ 2,  0,  -2556.6,     0.0, -11.6,   0.0],
  [ 2,  1,   2951.1, -3133.6,  -5.2, -27.7],
  [ 2,  2,   1649.3,  -815.1,  -8.0, -12.1],
  [ 3,  0,   1361.0,     0.0,  -1.3,   0.0],
  [ 3,  1,  -2404.1,   -56.6,  -4.2,   4.0],
  [ 3,  2,   1243.8,   237.5,   0.4,  -0.3],
  [ 3,  3,    453.6,  -549.5, -15.6,  -4.1],
  [ 4,  0,    895.0,     0.0,  -1.6,   0.0],
  [ 4,  1,    799.5,   278.6,  -2.4,  -1.1],
  [ 4,  2,     55.7,  -133.9,  -6.0,   4.1],
  [ 4,  3,   -281.1,   212.0,   5.6,   1.6],
  [ 4,  4,     12.1,  -375.6,  -7.0,  -4.4],
  [ 5,  0,   -233.2,     0.0,   0.6,   0.0],
  [ 5,  1,    368.9,    45.4,   1.4,  -0.5],
  [ 5,  2,    187.2,   220.2,   0.0,   2.2],
  [ 5,  3,   -138.7,  -122.9,   0.6,   0.4],
  [ 5,  4,   -142.0,    43.0,   2.2,   1.7],
  [ 5,  5,     20.9,   106.1,   0.9,   1.9],
  [ 6,  0,     64.4,     0.0,  -0.2,   0.0],
  [ 6,  1,     63.8,   -18.4,  -0.4,   0.3],
  [ 6,  2,     76.9,    16.8,   0.9,  -1.6],
  [ 6,  3,   -115.7,    48.8,   1.2,  -0.4],
  [ 6,  4,    -40.9,   -59.8,  -0.9,   0.9],
  [ 6,  5,     14.9,    10.9,   0.3,   0.7],
  [ 6,  6,    -60.7,    72.7,   0.9,   0.9],
  [ 7,  0,     79.5,     0.0,  -0.0,   0.0],
  [ 7,  1,    -77.0,   -48.9,  -0.1,   0.6],
  [ 7,  2,     -8.8,   -14.4,  -0.1,   0.5],
  [ 7,  3,     59.3,    -1.0,   0.5,  -0.8],
  [ 7,  4,     15.8,    23.4,  -0.1,   0.0],
  [ 7,  5,      2.5,    -7.4,  -0.8,  -1.0],
  [ 7,  6,    -11.1,   -25.1,  -0.8,   0.6],
  [ 7,  7,     14.2,    -2.3,   0.8,  -0.2],
  [ 8,  0,     23.2,     0.0,  -0.1,   0.0],
  [ 8,  1,     10.8,     7.1,   0.2,  -0.2],
  [ 8,  2,    -17.5,   -12.6,   0.0,   0.5],
  [ 8,  3,      2.0,    11.4,   0.5,  -0.4],
  [ 8,  4,    -21.7,    -9.7,  -0.1,   0.4],
  [ 8,  5,     16.9,    12.7,   0.3,  -0.5],
  [ 8,  6,     15.0,     0.7,   0.2,  -0.6],
  [ 8,  7,    -16.8,    -5.2,  -0.0,   0.3],
  [ 8,  8,      0.9,     3.9,   0.2,   0.2],
  [ 9,  0,      4.6,     0.0,  -0.0,   0.0],
  [ 9,  1,      7.8,   -24.8,  -0.1,  -0.3],
  [ 9,  2,      3.0,    12.2,   0.1,   0.3],
  [ 9,  3,     -0.2,     8.3,   0.3,  -0.3],
  [ 9,  4,     -2.5,    -3.3,  -0.3,   0.3],
  [ 9,  5,    -13.1,    -5.2,   0.0,   0.2],
  [ 9,  6,      2.4,     7.2,   0.3,  -0.1],
  [ 9,  7,      8.6,    -0.6,  -0.1,  -0.2],
  [ 9,  8,     -8.7,     0.8,   0.1,   0.4],
  [ 9,  9,    -12.9,    10.0,  -0.1,   0.1],
  [10,  0,     -1.3,     0.0,   0.1,   0.0],
  [10,  1,     -6.4,     3.3,   0.0,   0.0],
  [10,  2,      0.2,     0.0,   0.1,  -0.0],
  [10,  3,      2.0,     2.4,   0.1,  -0.2],
  [10,  4,     -1.0,     5.3,  -0.0,   0.1],
  [10,  5,     -0.6,    -9.1,  -0.3,  -0.1],
  [10,  6,     -0.9,     0.4,   0.0,   0.1],
  [10,  7,      1.5,    -4.2,  -0.1,   0.0],
  [10,  8,      0.9,    -3.8,  -0.1,  -0.1],
  [10,  9,     -2.7,     0.9,  -0.0,   0.2],
  [10, 10,     -3.9,    -9.1,  -0.0,  -0.0],
  [11,  0,      2.9,     0.0,   0.0,   0.0],
  [11,  1,     -1.5,     0.0,  -0.0,  -0.0],
  [11,  2,     -2.5,     2.9,   0.0,   0.1],
  [11,  3,      2.4,    -0.6,   0.0,  -0.0],
  [11,  4,     -0.6,     0.2,   0.0,   0.1],
  [11,  5,     -0.1,     0.5,  -0.1,  -0.0],
  [11,  6,     -0.6,    -0.3,   0.0,  -0.0],
  [11,  7,     -0.1,    -1.2,  -0.0,   0.1],
  [11,  8,      1.1,    -1.7,  -0.1,  -0.0],
  [11,  9,     -1.0,    -2.9,  -0.1,   0.0],
  [11, 10,     -0.2,    -1.8,  -0.1,   0.0],
  [11, 11,      2.6,    -2.3,  -0.1,   0.0],
  [12,  0,     -2.0,     0.0,   0.0,   0.0],
  [12,  1,     -0.2,    -1.3,   0.0,  -0.0],
  [12,  2,      0.3,     0.7,  -0.0,   0.0],
  [12,  3,      1.2,     1.0,  -0.0,  -0.1],
  [12,  4,     -1.3,    -1.4,  -0.0,   0.1],
  [12,  5,      0.6,    -0.0,  -0.0,  -0.0],
  [12,  6,      0.6,     0.6,   0.1,  -0.0],
  [12,  7,      0.5,    -0.1,  -0.0,  -0.0],
  [12,  8,     -0.1,     0.8,   0.0,   0.0],
  [12,  9,     -0.4,     0.1,   0.0,  -0.0],
  [12, 10,     -0.2,    -1.0,  -0.1,  -0.0],
  [12, 11,     -1.3,     0.1,  -0.0,   0.0],
  [12, 12,     -0.7,     0.2,  -0.1,  -0.1],
]);
/* eslint-enable array-bracket-spacing, no-multi-spaces */

/** A table by degree and order, 0 to DEGREE: row n has n + 1 zeros. */
function triangle() {
  return Array.from({ length: DEGREE + 1 }, (_, n) => new Array(n + 1).fill(0));
}

// The coefficients by degree and order: g and h, and how much each changes a year.
const G = triangle();
const H = triangle();
const G_YEAR = triangle();
const H_YEAR = triangle();
for (const [n, m, g, h, gYear, hYear] of WMM2025) {
  G[n][m] = g;
  H[n][m] = h;
  G_YEAR[n][m] = gYear;
  H_YEAR[n][m] = hYear;
}

// The ratio of each Schmidt semi-normalised associated Legendre function to the Gauss-normalised one.
const SCHMIDT = triangle();
SCHMIDT[0][0] = 1;
for (let n = 1; n <= DEGREE; n++) {
  SCHMIDT[n][0] = (SCHMIDT[n - 1][0] * (2 * n - 1)) / n;
  for (let m = 1; m <= n; m++) SCHMIDT[n][m] = SCHMIDT[n][m - 1] * Math.sqrt(((n - m + 1) * (m === 1 ? 2 : 1)) / (n + m));
}

/**
 * The Schmidt semi-normalised associated Legendre functions of the sine of
 * a geocentric latitude, given by its sine and cosine, to degree and order
 * 12, and their derivatives with respect to that latitude: { p, dp }, each
 * by degree and order. Worked out Gauss-normalised first, by recursion.
 */
function legendre(sin, cos) {
  const p = triangle();
  const dp = triangle(); // with respect to the colatitude, until the end
  p[0][0] = 1;
  for (let n = 1; n <= DEGREE; n++) {
    for (let m = 0; m <= n; m++) {
      if (m === n) {
        p[n][m] = cos * p[n - 1][m - 1];
        dp[n][m] = cos * dp[n - 1][m - 1] + sin * p[n - 1][m - 1];
      } else if (m === n - 1) {
        p[n][m] = sin * p[n - 1][m];
        dp[n][m] = sin * dp[n - 1][m] - cos * p[n - 1][m];
      } else {
        const k = ((n - 1) * (n - 1) - m * m) / ((2 * n - 1) * (2 * n - 3));
        p[n][m] = sin * p[n - 1][m] - k * p[n - 2][m];
        dp[n][m] = sin * dp[n - 1][m] - cos * p[n - 1][m] - k * dp[n - 2][m];
      }
    }
  }
  for (let n = 1; n <= DEGREE; n++) {
    for (let m = 0; m <= n; m++) {
      p[n][m] *= SCHMIDT[n][m];
      dp[n][m] *= -SCHMIDT[n][m]; // the latitude grows as the colatitude shrinks
    }
  }
  return { p, dp };
}

/** A decimal year as the model takes it: 2025.0 to 2030.0, the nearer edge outside them. */
function modelYear(year) {
  return Math.min(Math.max(year, EPOCH), VALID_UNTIL);
}

/**
 * The geomagnetic field at geodetic `lat` and `lon`, `altitude` km above
 * the ellipsoid, at `year`, a decimal year, taken within 2025.0 to 2030.0:
 * { x, y, z }, its north, east and down components, in nT.
 */
function field(lat, lon, year, altitude = 0) {
  const years = modelYear(year) - EPOCH;
  // Geodetic to geocentric, through the point's distances from the Earth's axis and from the equator's plane.
  const phi = lat * RAD;
  const sinPhi = Math.sin(phi);
  const cosPhi = Math.cos(phi);
  const rc = SEMI_MAJOR / Math.sqrt(1 - E2 * sinPhi * sinPhi); // the ellipsoid's radius of curvature in the prime vertical
  const xp = (rc + altitude) * cosPhi;
  const zp = (rc * (1 - E2) + altitude) * sinPhi;
  const r = Math.hypot(xp, zp);
  // The geocentric latitude's cosine: not 0 even at a pole, where cos(π/2) is not 0 in floating point, so the east
  // component's division by it below holds there too.
  const cosCentric = xp / r;
  const { p, dp } = legendre(zp / r, cosCentric);
  const lambda = lon * RAD;
  let north = 0;
  let east = 0;
  let down = 0;
  for (let n = 1; n <= DEGREE; n++) {
    const radius = (REFERENCE_RADIUS / r) ** (n + 2);
    for (let m = 0; m <= n; m++) {
      const g = G[n][m] + years * G_YEAR[n][m];
      const h = H[n][m] + years * H_YEAR[n][m];
      const cosM = Math.cos(m * lambda);
      const sinM = Math.sin(m * lambda);
      north -= radius * (g * cosM + h * sinM) * dp[n][m];
      east += radius * m * (g * sinM - h * cosM) * p[n][m];
      down -= radius * (n + 1) * (g * cosM + h * sinM) * p[n][m];
    }
  }
  east /= cosCentric;
  // Turned from the geocentric frame to the ellipsoid's, by the difference of the two latitudes.
  const psi = Math.atan2(zp, xp) - phi;
  return {
    x: north * Math.cos(psi) - down * Math.sin(psi),
    y: east,
    z: north * Math.sin(psi) + down * Math.cos(psi),
  };
}

/**
 * The magnetic declination at geodetic `lat` and `lon`, `altitude` km above
 * the ellipsoid (0 for a boat), at `year`, a decimal year, taken within
 * 2025.0 to 2030.0: the angle from true north to magnetic north, radians,
 * east positive. A true bearing is a magnetic one plus it.
 */
function declination(lat, lon, year, altitude = 0) {
  const { x, y } = field(lat, lon, year, altitude);
  return Math.atan2(y, x);
}

/** A time, epoch milliseconds, as a decimal year, by UTC. */
function decimalYear(ms) {
  const year = new Date(ms).getUTCFullYear();
  const start = Date.UTC(year, 0, 1);
  return year + (ms - start) / (Date.UTC(year + 1, 0, 1) - start);
}

module.exports = { declination, field, decimalYear };
