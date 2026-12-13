/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The anchor watch's commands: each checked against the watch as it is,
 * its placement worked out, and its result kept by id, the same command
 * again given the same result.
 *
 *   anchor.set     { radius, placement }                 a drop
 *   anchor.adjust  { watchId, revision, placement?, radius? }
 *   anchor.silence { incidents: [{ id, sounding }] }
 *   anchor.raise   { watchId }                           the weigh
 *   boat.settings  { settings: { ... } }
 *
 * A placement: { type: 'here' }, at the bow when Signal K has a fresh
 * heading and the antenna's offset from the bow, else at the antenna; or
 * { type: 'position', kind: 'chart', position: { lat, lon } }.
 */

'use strict';

const geo = require('./geo');
const { applyPatch, RADIUS } = require('./settings');

const RESULTS_KEPT = 1024;
const ID_MAX = 128;
const TEXT_MAX = 64;
const ACTOR_FIELDS = ['via', 'member', 'phone', 'name'];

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

/**
 * What a command lacks before it is planned: { reason, detail? }, or null.
 * It needs an id, and a drop a deadline.
 */
function commandLacks(command, { deadline }) {
  if (commandId(command) === null) return { reason: 'unsupported' };
  if (command.command === 'anchor.set' && !geo.isFiniteNumber(deadline)) return { reason: 'busy', detail: 'clock_untrusted' };
  return null;
}

/** The results of the latest RESULTS_KEPT commands, by command id, in memory. */
class Results {
  constructor() {
    this._map = new Map(); // id -> result, the oldest first
  }

  /** The result for `id`, or undefined. */
  get(id) {
    const result = this._map.get(id);
    return result ? { ...result } : undefined;
  }

  add(id, result) {
    this._map.set(id, result);
    if (this._map.size > RESULTS_KEPT) this._map.delete(this._map.keys().next().value);
  }

  get size() {
    return this._map.size;
  }
}

/**
 * Where a drop here would put the anchor now: { point, placed: 'bow' } with
 * a fresh heading and the antenna's offsets, else { point, placed: 'antenna' };
 * { reason: 'no_fix' } without a fix.
 */
function herePoint({ fixes, readings, now }) {
  const fix = fixes.hereFix(now);
  if (!fix) return { reason: 'no_fix' };
  const heading = readings.heading();
  const offsets = fixes.view.gpsOffsets();
  if (heading && offsets) return { point: geo.bowFrom(fix.position, heading.value, offsets), placed: 'bow' };
  return { point: fix.position, placed: 'antenna' };
}

function validRadius(value) {
  return geo.isFiniteNumber(value) && value >= RADIUS[0] && value <= RADIUS[1];
}

/** Where `placement` puts the anchor: { anchor, placed }, or { reason }. */
function place(placement, ctx) {
  if (isObject(placement) && placement.type === 'here') {
    const here = herePoint(ctx);
    return here.reason ? here : { anchor: here.point, placed: here.placed };
  }
  if (isObject(placement) && placement.type === 'position' && placement.kind === 'chart' && isObject(placement.position)) {
    const anchor = geo.position(placement.position.lat, placement.position.lon);
    if (anchor) return { anchor, placed: 'chart' };
  }
  return { reason: 'invalid_position' };
}

function sameAnchor(a, b) {
  return a.lat === b.lat && a.lon === b.lon;
}

/**
 * What `command` would do to the watch now: a plan, or { reason } when it
 * is refused.
 *
 * `ctx`: { now, deadline, watch, judge, fixes, readings, settings }.
 */
function plan(command, ctx) {
  if (!isObject(command)) return { reason: 'unsupported' };
  switch (command.command) {
    case 'anchor.set': return planDrop(command, ctx);
    case 'anchor.adjust': return planAdjust(command, ctx);
    case 'anchor.silence': return planSilence(command, ctx);
    case 'anchor.raise': return planRaise(command, ctx);
    case 'boat.settings': return planSettings(command, ctx);
    default: return { reason: 'unsupported' };
  }
}

function planDrop(command, ctx) {
  if (geo.isFiniteNumber(ctx.deadline) && ctx.now >= ctx.deadline) return { reason: 'expired' };
  if (ctx.watch) return { reason: 'already_armed' };
  if (!validRadius(command.radius)) return { reason: 'out_of_range' };
  const placed = place(command.placement, ctx);
  if (placed.reason) return placed;
  return { type: 'drop', anchor: placed.anchor, placed: placed.placed, radius: command.radius };
}

function planAdjust(command, ctx) {
  const watch = ctx.watch;
  if (!watch) return { reason: 'no_watch' };
  if (command.watchId !== watch.watchId || command.revision !== watch.revision) return { reason: 'watch_changed' };
  const hasPlacement = command.placement !== undefined && command.placement !== null;
  const hasRadius = command.radius !== undefined && command.radius !== null;
  if (hasRadius && !validRadius(command.radius)) return { reason: 'out_of_range' };
  if (!hasPlacement && !hasRadius) return { reason: 'invalid_position' };
  let anchor = null;
  let placed = null;
  if (hasPlacement) {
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
  const patched = applyPatch(ctx.settings, command.settings);
  if (patched.reason) return { reason: patched.reason };
  return { type: 'settings', settings: patched.settings, changed: patched.changed };
}

module.exports = {
  Results,
  plan,
  herePoint,
  actorOf,
  commandId,
  commandLacks,
  RESULTS_KEPT,
};
