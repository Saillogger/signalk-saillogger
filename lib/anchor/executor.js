/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The anchor watch's commands: each checked against the watch as it is,
 * its placement worked out, and its result kept by id, the same command
 * again given the same result.
 *
 *   anchor.set       { radius, placement }                 a drop
 *   anchor.adjust    { watchId, revision, placement?, radius? }
 *   anchor.setRadius { radius, watchId?, expectedRadius? }   an adjust of the radius
 *   anchor.silence   { incidents: [{ id, sounding }] } or { all: true }
 *   anchor.raise     { watchId }                            the weigh
 *   boat.settings    { settings: { ... } }
 *
 * A placement: { type: 'here' } (the bow), { type: 'position', position:
 * { lat, lon }, kind: 'antenna' | 'chart' | 'coordinates' | 'back' }, or
 * { type: 'relative', from: 'bow' | 'anchor', distance, bearing? }.
 * Bearings are true, in radians.
 */

'use strict';

const geo = require('./geo');
const { applyPatch, RADIUS } = require('./settings');

const RESULTS_KEPT = 1024;
const RESULT_HOLD_MS = 60 * 60 * 1000;
const RELATIVE_MAX_M = 2000;
// A drop's deadline is this long after the tap.
const TAP_TO_DEADLINE_MS = 60 * 1000;
const ID_MAX = 128;
const TEXT_MAX = 64;
const KINDS = new Set(['antenna', 'chart', 'coordinates', 'back']);
const ACTOR_FIELDS = ['via', 'member', 'phone', 'name'];
const EXTERNAL = new Set(['app', 'saillogger']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Who sent a command, with only its known fields, each bounded. */
function actorOf(actor) {
  const out = {};
  if (!isObject(actor)) return out;
  for (const key of ACTOR_FIELDS) {
    if (typeof actor[key] === 'string' && actor[key]) out[key] = actor[key].slice(0, TEXT_MAX);
  }
  return out;
}

function commandId(command) {
  return isObject(command) && typeof command.id === 'string' && command.id && command.id.length <= ID_MAX ? command.id : null;
}

/** Whether `actor` is the app or Saillogger. */
function isExternal(actor) {
  return isObject(actor) && EXTERNAL.has(actor.via);
}

/**
 * What an external command lacks before it is planned: { reason, detail? },
 * or null. It needs an id, and a drop a deadline.
 */
function externalLacks(command, { deadline }) {
  if (commandId(command) === null) return { reason: 'unsupported' };
  if (command.command === 'anchor.set' && !geo.isFiniteNumber(deadline)) return { reason: 'busy', detail: 'clock_untrusted' };
  return null;
}

/**
 * The results of recent commands, by command id: each kept at least an hour
 * of uptime after it was made, or after it was loaded; at most RESULTS_KEPT.
 * Each keeps whether it was saved when it was made.
 */
class Results {
  constructor({ now }) {
    this._now = now;
    this._map = new Map(); // id -> { result, until, saved }, the oldest first
  }

  /** Loads [[id, result, saved?]]: saved unless the third is false. */
  load(list) {
    const until = this._now() + RESULT_HOLD_MS;
    for (const [id, result, saved] of list.slice(-RESULTS_KEPT)) this._map.set(id, { result, until, saved: saved !== false });
  }

  /** The result for `id`, with whether it was saved when it was made, or undefined. */
  get(id) {
    const entry = this._map.get(id);
    if (!entry) return undefined;
    return entry.saved === undefined ? { ...entry.result } : { ...entry.result, saved: entry.saved };
  }

  /** Keeps whether the result for `id` was saved when it was made. */
  noteSaved(id, saved) {
    const entry = this._map.get(id);
    if (entry && entry.saved === undefined) entry.saved = saved;
  }

  /** Whether a new result can be kept: room, or one past its hour to give way. */
  hasRoom() {
    if (this._map.size < RESULTS_KEPT) return true;
    const now = this._now();
    for (const entry of this._map.values()) if (entry.until <= now) return true;
    return false;
  }

  add(id, result) {
    const now = this._now();
    if (this._map.size >= RESULTS_KEPT) {
      for (const [key, entry] of this._map) {
        if (entry.until <= now) {
          this._map.delete(key);
          break;
        }
      }
    }
    this._map.set(id, { result, until: now + RESULT_HOLD_MS, saved: undefined });
  }

  /**
   * The results still within their hour, to be saved: [[id, result]], and
   * [id, result, false] for one not saved when it was made.
   */
  list() {
    const now = this._now();
    for (const [key, entry] of this._map) if (entry.until <= now) this._map.delete(key);
    return [...this._map].map(([id, entry]) => (entry.saved === false ? [id, entry.result, false] : [id, entry.result]));
  }

  get size() {
    return this._map.size;
  }
}

/**
 * The bow: where a drop at the bow would go now, { point, fix, heading,
 * offsets }, or { reason } (no_fix, no_heading, no_offset).
 */
function bowPoint({ fixes, readings, settings, now }) {
  const fix = fixes.hereFix(now);
  if (!fix) return { reason: 'no_fix' };
  const heading = readings.heading();
  if (!heading) return { reason: 'no_heading' };
  if (fix.reference !== 'antenna' || !fix.position) return { reason: 'no_offset' };
  const offsets = fixes.offsetsFor(fix.source, settings.antenna);
  if (!offsets.offsets) return { reason: 'no_offset' };
  return { point: geo.bowFrom(fix.position, heading.value, offsets.offsets), fix, heading, offsets };
}

function validRadius(value) {
  return geo.isFiniteNumber(value) && value >= RADIUS[0] && value <= RADIUS[1];
}

/** The placement's shape checked, before anything is worked out: a reason, or null. */
function placementShape(placement, { armed }) {
  if (!isObject(placement)) return 'invalid_position';
  switch (placement.type) {
    case 'here':
      return null;
    case 'position': {
      const p = placement.position;
      if (!isObject(p) || !geo.position(p.lat, p.lon) || !KINDS.has(placement.kind)) return 'invalid_position';
      return null;
    }
    case 'relative':
      if (placement.from !== 'bow' && placement.from !== 'anchor') return 'invalid_position';
      if (placement.from === 'anchor' && !armed) return 'invalid_position';
      if (!geo.isFiniteNumber(placement.distance)) return 'invalid_position';
      if (placement.bearing !== undefined && placement.bearing !== null && !geo.isFiniteNumber(placement.bearing)) return 'invalid_position';
      return null;
    default:
      return 'invalid_position';
  }
}

function placementRange(placement) {
  if (isObject(placement) && placement.type === 'relative' && geo.isFiniteNumber(placement.distance)) {
    if (placement.distance < 0 || placement.distance > RELATIVE_MAX_M) return 'out_of_range';
  }
  return null;
}

/** Where a checked placement puts the anchor: { anchor, placed } or { reason }. */
function place(placement, ctx) {
  if (placement.type === 'position') {
    const { lat, lon } = placement.position;
    return { anchor: { lat, lon }, placed: placement.kind };
  }
  if (placement.type === 'here') {
    const bow = bowPoint(ctx);
    return bow.reason ? bow : { anchor: bow.point, placed: 'bow' };
  }
  const hasBearing = geo.isFiniteNumber(placement.bearing);
  let origin;
  let heading = null;
  if (placement.from === 'bow') {
    const bow = bowPoint(ctx);
    if (bow.reason) return bow;
    origin = bow.point;
    heading = bow.heading;
  } else {
    origin = ctx.watch.anchor;
    if (!hasBearing) {
      heading = ctx.readings.heading();
      if (!heading) return { reason: 'no_heading' };
    }
  }
  const bearing = hasBearing ? geo.wrapAngle(placement.bearing) : heading.value;
  return { anchor: geo.destination(origin, bearing, placement.distance), placed: 'relative' };
}

function sameAnchor(a, b) {
  return a.lat === b.lat && a.lon === b.lon;
}

/**
 * What `command` would do to the watch now: a plan, or { reason } when it
 * is refused.
 *
 * `ctx`: { now, deadline, watch, judge, fixes, readings, settings,
 * peersArmed, recovery: { cutoff, runStart } | null, external }.
 */
function plan(command, ctx) {
  if (!isObject(command)) return { reason: 'unsupported' };
  switch (command.command) {
    case 'anchor.set': return planDrop(command, ctx);
    case 'anchor.adjust': return planAdjust(command, ctx);
    case 'anchor.setRadius': return planAdjust({
      watchId: command.watchId === undefined ? (ctx.watch ? ctx.watch.watchId : undefined) : command.watchId,
      revision: command.revision === undefined ? (ctx.watch ? ctx.watch.revision : undefined) : command.revision,
      radius: command.radius,
      expectedRadius: command.expectedRadius,
    }, ctx);
    case 'anchor.silence': return planSilence(command, ctx);
    case 'anchor.raise': return planRaise(command, ctx);
    case 'boat.settings': return planSettings(command, ctx);
    default: return { reason: 'unsupported' };
  }
}

function planDrop(command, ctx) {
  const deadline = ctx.deadline;
  if (geo.isFiniteNumber(deadline) && ctx.now >= deadline) return { reason: 'expired' };
  if (ctx.recovery && ctx.recovery.cutoff) {
    if (!geo.isFiniteNumber(deadline) || deadline - TAP_TO_DEADLINE_MS <= ctx.recovery.runStart) return { reason: 'expired' };
  }
  if (ctx.watch) return { reason: 'already_armed' };
  if (ctx.peersArmed) return { reason: 'other_watch' };
  if (!validRadius(command.radius)) return { reason: 'out_of_range' };
  const range = placementRange(command.placement);
  if (range) return { reason: range };
  const shape = placementShape(command.placement, { armed: false });
  if (shape) return { reason: shape };
  const placed = place(command.placement, ctx);
  if (placed.reason) return placed;
  return { type: 'drop', anchor: placed.anchor, placed: placed.placed, radius: command.radius };
}

function planAdjust(command, ctx) {
  const watch = ctx.watch;
  if (!watch) return { reason: 'no_watch' };
  if (command.watchId !== watch.watchId || command.revision !== watch.revision) return { reason: 'watch_changed' };
  if (command.expectedRadius !== undefined && command.expectedRadius !== watch.radius) return { reason: 'watch_changed' };
  const hasPlacement = command.placement !== undefined && command.placement !== null;
  const hasRadius = command.radius !== undefined && command.radius !== null;
  if (hasRadius && !validRadius(command.radius)) return { reason: 'out_of_range' };
  if (hasPlacement) {
    const range = placementRange(command.placement);
    if (range) return { reason: range };
  }
  if (!hasPlacement && !hasRadius) return { reason: 'invalid_position' };
  let anchor = null;
  let placed = null;
  if (hasPlacement) {
    const shape = placementShape(command.placement, { armed: true });
    if (shape) return { reason: shape };
    const where = place(command.placement, ctx);
    if (where.reason) return where;
    ({ anchor, placed } = where);
  }
  const move = anchor !== null && !sameAnchor(anchor, watch.anchor);
  const resize = hasRadius && command.radius !== watch.radius;
  return {
    type: 'adjust',
    anchor: move ? anchor : null,
    placed: move ? placed : null,
    radius: resize ? command.radius : null,
    changed: move || resize,
  };
}

function planSilence(command, ctx) {
  if (command.all === true) {
    if (ctx.external) return { reason: 'unsupported' };
    const check = ctx.judge.checkSilence('all');
    return check.ok ? { type: 'silence', targets: 'all' } : { reason: check.reason };
  }
  const list = command.incidents;
  if (!Array.isArray(list) || list.length === 0) return { reason: 'unsupported' };
  const targets = [];
  for (const target of list) {
    if (!isObject(target) || typeof target.id !== 'string' || !Number.isInteger(target.sounding)) return { reason: 'alarm_changed' };
    targets.push({ id: target.id, sounding: target.sounding });
  }
  const check = ctx.judge.checkSilence(targets);
  return check.ok ? { type: 'silence', targets } : { reason: check.reason };
}

function planRaise(command, ctx) {
  if (!ctx.watch) return { type: 'raise', changed: false };
  if (command.watchId !== ctx.watch.watchId) return { reason: 'watch_changed' };
  return { type: 'raise', changed: true };
}

function planSettings(command, ctx) {
  const patched = applyPatch(ctx.settings, command.settings, { currentSource: ctx.fixes.current });
  if (patched.reason) return { reason: patched.reason };
  return { type: 'settings', settings: patched.settings, changed: patched.changed };
}

module.exports = {
  Results,
  plan,
  bowPoint,
  actorOf,
  commandId,
  isExternal,
  externalLacks,
  RESULTS_KEPT,
  RESULT_HOLD_MS,
  RELATIVE_MAX_M,
  TAP_TO_DEADLINE_MS,
};
