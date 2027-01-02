/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The anchor watch as Anchor Alarm by Saillogger is told it: the state, a
 * whole picture of the watch, what can sound, the boat, the true wind
 * (wind.js), depth and settings; the alarm sent when an incident changes; the
 * boat's track over the last 24 hours (track.js); and the AIS boats nearby,
 * each with where she has lain since she stopped, and how close she came
 * to the boat in each 10 minutes of the last 6 hours (ais/nearby.js). What
 * is not known is left out. Positions in degrees, rounded to 7 decimals;
 * metres, and the wind's speeds in m/s, rounded to 1; the depth in metres,
 * below the keel and below the transducer, rounded to 2; a boat nearby's
 * closest in whole metres; headings and where the wind comes from in
 * degrees true; seconds of a silence whole, 1 to 300; the age of the boat's
 * fix, with its position, of the furthest, of the stereo's last answer and
 * of its proof, of the wind's latest value, of each point of the track,
 * and of each report and point of a boat nearby, in whole seconds.
 *
 *   state  { type, anchor: { position, radius, state, range?, maxRange?, maxRangeAge?,
 *            silenced, silenceLeft?, watchId, revision, incidents? } or null,
 *            channels: { stereo, phones, nmea2000, stereoAge?, stereoProof?: { kind, age } },
 *            boat: { position?, fixAge?, heading? }, wind?: { speed?, direction?, max, age },
 *            depth?: { belowKeel?, belowTransducer? },
 *            settings: { stereo: { on, volume, zones?: [{ zone, name, on }, ...] }, nmea2000: { on } } }
 *   alarm  { type, action, incident: { id, kind, sounding, silence? },
 *            reason?, member?, name?, range?, radius? }
 *   track  { type, points: [[age, lat, lon], ...] }: the oldest first, []
 *            when there are none
 *   nearby { type, boats: [{ mmsi, name?, length?, beam?, position, age,
 *            heading?, line: [[age, lat, lon], ...], closest: [metres or
 *            null, ...] }, ...] }: the nearest first, [] when none is close;
 *            each line the oldest first, [] when she has none; each closest
 *            36 entries, the oldest first
 *
 * The stereo's words: sounding, starting, ready, off, or why it cannot
 * sound (stereo.js). The NMEA 2000 displays' (nmea2000.js): sending while an
 * alarm or a test goes out to them, ready, off, or nmea2000_missing when
 * Signal K has no NMEA 2000 connection it can send on.
 *
 * The stereo's zones are told while there is a choice to make, two or more,
 * each with whether the alarm sounds in it: [] while it has not told them
 * yet, as it does only while on, and left out with no choice to make.
 */

'use strict';

const { SILENCE_MS } = require('./judge');

// A fix, a heading or a depth older than this is left out; such a heading turns no wind true either.
const BOAT_MAX_AGE_MS = 60 * 1000;
const SILENCE_S = SILENCE_MS / 1000;

function round(value, digits) {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

/** A position as it is told: 7 decimals. */
function position(p) {
  return { lat: round(p.lat, 7), lon: round(p.lon, 7) };
}

function meters(value) {
  return round(value, 1);
}

/** A boat's length or beam, metres, as it is told: to 1 decimal, and above 0; else null. */
function size(value) {
  const told = value === null ? 0 : meters(value);
  return told > 0 ? told : null;
}

/** Radians as degrees, at least 0 and under 360. */
function degrees(radians) {
  const d = round((radians * 180) / Math.PI, 1);
  return d >= 360 ? d - 360 : d;
}

/** Whole seconds of `ms`, at least 0. */
function secondsOf(ms) {
  return Math.max(0, Math.floor(ms / 1000));
}

/** Whole seconds from `at` to `now`, at least 0. */
function ageOf(now, at) {
  return secondsOf(now - at);
}

/** Seconds of a silence left, whole, 1 to 300. */
function secondsLeft(seconds) {
  return Math.min(SILENCE_S, Math.max(1, Math.ceil(seconds)));
}

/** Her distance from the anchor, the latest median, while there is one to tell: holding or dragging. Else null. */
function rangeOf(judge) {
  const state = judge.state();
  return state === 'holding' || state === 'dragging' ? judge.distance() : null;
}

/** A silence as it is told: { left, member?, name? }. */
function silenceOf(left, by) {
  return { left: secondsLeft(left), ...(by || {}) };
}

function anchorBlock(w, now) {
  const record = w.record;
  if (!record) return null;
  const block = { position: position(record.anchor), radius: record.radius, state: w.judge.state() };
  const range = rangeOf(w.judge);
  if (range !== null) block.range = meters(range);
  if (w.judge.furthest !== null) {
    block.maxRange = meters(w.judge.furthest);
    if (w.judge.furthestAt !== null) block.maxRangeAge = ageOf(now, w.judge.furthestAt);
  }
  const incidents = w.judge.incidents(now);
  const silences = incidents.filter((i) => i.silenced).map((i) => secondsLeft(i.silenced.left));
  block.silenced = silences.length > 0 && silences.length === incidents.length;
  if (block.silenced) block.silenceLeft = Math.min(...silences);
  block.watchId = record.watchId;
  block.revision = record.revision;
  if (incidents.length) {
    block.incidents = incidents.map((i) => ({
      id: i.id,
      kind: i.kind,
      sounding: i.sounding,
      ...(i.silenced ? { silence: silenceOf(i.silenced.left, i.silenced.by) } : {}),
    }));
  }
  return block;
}

/**
 * Her heading as the state tells it, radians true, from a reading of
 * `readings` (fixes.js) under a minute old; or null. It turns the apparent
 * wind true too (wind.js).
 */
function headingOf(readings) {
  const heading = readings.heading(BOAT_MAX_AGE_MS);
  return heading ? heading.value : null;
}

/** Where the boat is, from its latest usable fix while it is under a minute old, with that fix's age, and her heading. */
function boatBlock(w, now) {
  const boat = {};
  const fix = w.fixes.latestUsable();
  if (fix && now - fix.at <= BOAT_MAX_AGE_MS) {
    boat.position = position(fix.position);
    boat.fixAge = ageOf(now, fix.at);
  }
  const heading = headingOf(w.readings);
  if (heading !== null) boat.heading = degrees(heading);
  return boat;
}

/**
 * What can sound: the stereo's word, the phones that can, and the NMEA 2000
 * displays' word; with how long ago the stereo was last heard, once it has
 * been since the plugin started, and its last confirmed play at her
 * settings, while it has one.
 */
function channelsBlock(w, phones) {
  const channels = { stereo: w.stereoWord(), phones, nmea2000: w.nmea2000Word() };
  const { heardAgo, proof } = w.stereoHeard();
  if (heardAgo !== null) channels.stereoAge = secondsOf(heardAgo);
  if (proof) channels.stereoProof = { kind: proof.kind, age: secondsOf(proof.ago) };
  return channels;
}

/**
 * The true wind (wind.js), while there has been a reading of its speed in
 * the last hour, else null: its highest in the hour; its speed, with a
 * reading in the last 10 s; where it comes from, with that speed above 0
 * as it is told and a reading of it in the last 10 s, unless they cancel;
 * and its age, since the latest value of the true or apparent wind.
 */
function windBlock(w, now) {
  const max = w.wind.max(now);
  if (max === null) return null;
  const block = {};
  const speed = w.wind.speed(now);
  if (speed !== null) {
    block.speed = round(speed, 1);
    const direction = block.speed > 0 ? w.wind.direction(now) : null;
    if (direction !== null) block.direction = degrees(direction);
  }
  block.max = round(max, 1);
  block.age = ageOf(now, w.wind.heardAt);
  return block;
}

/**
 * Her depth below the keel and below the transducer, for the app to choose
 * from: each while its reading is at most a minute old; null with neither.
 */
function depthBlock(w) {
  const block = {};
  for (const name of ['belowKeel', 'belowTransducer']) {
    const depth = w.readings.depth(name, BOAT_MAX_AGE_MS);
    if (depth !== null) block[name] = round(depth, 2);
  }
  return Object.keys(block).length ? block : null;
}

/** The boat's settings: the stereo's, with its zones while there are some to choose from, and the NMEA 2000 displays'. */
function settingsBlock(w) {
  const { on, volume } = w.settings.stereo;
  const known = w.stereoZones();
  return { stereo: { on, volume, ...(known ? { zones: known.zones } : {}) }, nmea2000: { on: w.settings.nmea2000.on } };
}

/** The state of watch `w` (watch.js) now, with `phones` the phones that can sound. */
function buildState(w, { phones = 0 } = {}) {
  const now = w.clock.monoNow();
  const wind = windBlock(w, now);
  const depth = depthBlock(w);
  return {
    type: 'state',
    anchor: anchorBlock(w, now),
    channels: channelsBlock(w, phones),
    boat: boatBlock(w, now),
    ...(wind ? { wind } : {}),
    ...(depth ? { depth } : {}),
    settings: settingsBlock(w),
  };
}

/** The track of watch `w` (watch.js) now: each point with its age and position. */
function buildTrack(w) {
  const now = w.clock.monoNow();
  const points = w.track.points(now).map((point) => {
    const { lat, lon } = position(point);
    return [ageOf(now, point.at), lat, lon];
  });
  return { type: 'track', points };
}

/** The boats nearby of watch `w` (watch.js) now: each with her size, her report's age, her line, and her closest. */
function buildNearby(w) {
  const now = w.clock.monoNow();
  const boats = w.nearby.boats(now).map((b) => {
    const boat = { mmsi: b.mmsi };
    if (b.name !== null) boat.name = b.name;
    const length = size(b.length);
    if (length !== null) boat.length = length;
    const beam = size(b.beam);
    if (beam !== null) boat.beam = beam;
    boat.position = position(b.position);
    boat.age = ageOf(now, b.t);
    if (b.heading !== null) boat.heading = degrees(b.heading);
    boat.line = b.line.map((fix) => {
      const { lat, lon } = position(fix);
      return [ageOf(now, fix.t), lat, lon];
    });
    boat.closest = b.closest;
    return boat;
  });
  return { type: 'nearby', boats };
}

/**
 * The alarm for one of the judge's events: the incident after it, or as it
 * was when it ended; who silenced it or weighed anchor, on `ended`; and
 * `circle`, { radius, range }, the watch as the event left it, or as it was
 * before a weigh.
 */
function alarmMessage(event, { radius, range }) {
  const incident = { id: event.incident, kind: event.kind, sounding: event.sounding };
  if (event.silenced) incident.silence = silenceOf((event.silenced.until - event.at) / 1000, event.silenced.by);
  const message = { type: 'alarm', action: event.action, incident };
  if (event.reason) message.reason = event.reason;
  if (event.action === 'ended' && event.by) Object.assign(message, event.by);
  if (range !== null) message.range = meters(range);
  if (radius !== null) message.radius = radius;
  return message;
}

module.exports = { buildState, buildTrack, buildNearby, alarmMessage, rangeOf, position, headingOf };
