/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The anchor watch's state, as one plain object: the watch, its incidents,
 * the boat, what can sound, where the positions are on the hull, other
 * anchor plugins, the settings and the faults. What is not known is left
 * out. SI units; times are epoch ms; bearings and headings are radians.
 */

'use strict';

const geo = require('./geo');
const { bowPoint } = require('./executor');
const { bowHeight } = require('./settings');

// A reading older than this is left out.
const READING_MAX_AGE_MS = 60 * 1000;

function round(value, digits) {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function position(p) {
  return { lat: round(p.lat, 7), lon: round(p.lon, 7) };
}

function meters(value) {
  return round(value, 2);
}

/** A reading's value when it is live and recent, else null. */
function recent(readings, path) {
  const r = readings.get(path);
  return r && r.age !== null && r.age <= READING_MAX_AGE_MS ? r.value : null;
}

function watchBlock(w, now) {
  const record = w.record;
  if (!record) return { state: 'disarmed' };
  const block = { watchId: record.watchId, revision: record.revision, state: w.judge.state() };
  const since = w.toWall(w.stateSince);
  if (since !== null) block.since = since;
  const anchor = { position: position(record.anchor), placed: record.placed };
  const placedAt = record.changedAt !== null ? record.changedAt : record.droppedAt;
  if (placedAt !== null) anchor.at = placedAt;
  if (record.by && Object.keys(record.by).length) anchor.by = record.by;
  block.anchor = anchor;
  block.radius = record.radius;
  const distance = w.judge.distance();
  if (distance !== null) block.distance = meters(distance);
  const newest = w.judge.newest();
  if (newest) {
    block.latest = meters(newest.distance);
    block.bearing = round(geo.bearing(newest.position, record.anchor), 4);
  }
  const furthest = w.judge.furthest;
  if (furthest) {
    const at = furthest.t !== null && furthest.t !== undefined ? w.toWall(furthest.t) : furthest.at;
    block.furthest = { distance: meters(furthest.distance), ...(at !== null && at !== undefined ? { at } : {}) };
  }
  return block;
}

function incidentBlock(w, incident) {
  const block = { id: incident.id, kind: incident.kind, sounding: incident.sounding };
  const raisedAt = w.toWall(incident.raisedAt);
  if (raisedAt !== null) block.raisedAt = raisedAt;
  if (incident.cleared) {
    const at = w.toWall(incident.cleared.at);
    block.cleared = { ...(at !== null ? { at } : {}), after: incident.cleared.after };
  }
  if (incident.silenced) {
    const at = w.toWall(incident.silenced.at);
    block.silenced = { ...(at !== null ? { at } : {}), left: incident.silenced.left };
    if (incident.silenced.by && Object.keys(incident.silenced.by).length) block.silenced.by = incident.silenced.by;
  }
  return block;
}

function boatBlock(w, now) {
  const boat = {};
  const fix = w.fixes.latest();
  if (fix) {
    const p = fix.position || fix.received;
    if (p) boat.position = position(p);
    boat.age = Math.max(0, Math.round(now - fix.at));
    boat.source = fix.source;
    boat.reference = fix.reference;
    const quality = {};
    if (fix.method) quality.method = fix.method;
    if (fix.satellites !== null) quality.satellites = fix.satellites;
    if (fix.hdop !== null) quality.hdop = fix.hdop;
    if (Object.keys(quality).length) boat.fix = quality;
  }
  const heading = w.readings.latestHeading();
  if (heading) {
    boat.heading = { value: round(heading.value, 4), type: heading.type };
    if (heading.age !== null) boat.heading.age = Math.round(heading.age);
  }
  const bow = bowPoint({ fixes: w.fixes, readings: w.readings, settings: w.settings, now });
  boat.bowDrop = bow.reason ? { possible: false, reason: bow.reason } : { possible: true };
  const speed = recent(w.readings, 'navigation.speedOverGround');
  if (speed !== null) boat.speed = round(speed, 2);
  for (const [path, below] of [['environment.depth.belowSurface', 'surface'], ['environment.depth.belowTransducer', 'transducer'], ['environment.depth.belowKeel', 'keel']]) {
    const depth = recent(w.readings, path);
    if (depth !== null) {
      boat.depth = { value: round(depth, 2), below };
      break;
    }
  }
  const wind = windNow(w.readings);
  if (wind) boat.wind = wind;
  return boat;
}

/** The wind: true when Signal K has it, else apparent, or null. */
function windNow(readings) {
  const trueSpeed = recent(readings, 'environment.wind.speedTrue');
  if (trueSpeed !== null) {
    const direction = recent(readings, 'environment.wind.directionTrue');
    return { speed: round(trueSpeed, 2), ...(direction !== null ? { direction: round(direction, 4) } : {}), kind: 'true' };
  }
  const apparent = recent(readings, 'environment.wind.speedApparent');
  if (apparent !== null) {
    const angle = recent(readings, 'environment.wind.angleApparent');
    return { speed: round(apparent, 2), ...(angle !== null ? { angle: round(angle, 4) } : {}), kind: 'apparent' };
  }
  return null;
}

function antennaBlock(w) {
  const fix = w.fixes.latest();
  const source = w.fixes.current !== null ? w.fixes.current : fix ? fix.source : null;
  const offsets = w.fixes.offsetsFor(source, w.settings.antenna);
  return {
    ...(source !== null ? { source } : {}),
    row: offsets.row,
    signalk: offsets.signalk,
    settings: w.settings.antenna,
    applied: offsets.applied,
  };
}

function settingsBlock(w) {
  const height = bowHeight(w.settings, (p) => w.fixes.view.selfValue(p));
  return { ...w.settings, effective: { bowHeight: height } };
}

/** The state of watch `w` (watch.js) now. */
function buildState(w) {
  const now = w.clock.monoNow();
  const state = {};
  const t = w.clock.wallNow();
  if (t !== null) state.t = t;
  if (w.checkedMono !== null) {
    const checkedAt = w.toWall(w.checkedMono);
    if (checkedAt !== null) state.checkedAt = checkedAt;
    state.checkedAgo = Math.max(0, Math.round(now - w.checkedMono));
  }
  state.runId = w.runId;
  state.watch = watchBlock(w, now);
  state.incidents = w.judge.incidents(now).map((i) => incidentBlock(w, i));
  state.boat = boatBlock(w, now);
  state.channels = {
    stereo: w.stereoStatus(),
    plotters: { canSound: false, why: 'unavailable' },
    phones: { canSound: false, why: 'unavailable' },
  };
  state.antenna = antennaBlock(w);
  state.others = { enabled: w.peers.enabled, armed: w.peers.armed, conflict: w.conflict };
  state.settings = settingsBlock(w);
  state.log = { full: Boolean(w.log && w.log.full) };
  state.faults = w.faults();
  return state;
}

module.exports = { buildState, windNow, READING_MAX_AGE_MS };
