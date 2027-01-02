/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The anchor watch's commands, as Anchor Alarm by Saillogger sends them,
 * each a message of its own type with an id: checked against the watch as
 * it is, and their answers kept by id, the same command again given the
 * same answer.
 *
 *   drop      { radius, position? }          at a chart point, else here
 *   adjust    { watchId, revision, position?, radius? }   one or both
 *   weigh     { watchId }
 *   silence   { incidents: [{ id, sounding }] }
 *   settings  { stereo?: { on?, volume?, zones? }, nmea2000?: { on } }   one or both
 *   test      { channel: 'stereo' | 'nmea2000' | 'phone' }
 *
 * A drop here is at the bow when Signal K has a fresh heading and the
 * antenna's offset from the bow, else at the antenna. The zones in settings
 * are those of the stereo to turn on or off, [{ zone, on }], of the ones
 * the state tells: the others stay as they are.
 */

'use strict';

const geo = require('./geo');
const { applyStereo, applyNmea2000, RADIUS } = require('./settings');
const { position: asTold } = require('./state');

const COMMANDS = Object.freeze(['drop', 'adjust', 'weigh', 'silence', 'settings', 'test']);
const RESULTS_KEPT = 1024;
const TEXT_MAX = 64; // characters of a name
// eslint-disable-next-line no-control-regex
const ID = /^[\x00-\x7f]{1,64}$/;
// The stereo's words for why it cannot play a test.
const CANNOT_PLAY = new Set(['off', 'stereo_unreachable', 'stereo_missing']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Whether `value` is an Id: a string of 1 to 64 ASCII characters. */
function isId(value) {
  return typeof value === 'string' && ID.test(value);
}

/**
 * Who sent a command, as a silence or a weigh keeps it: { member, name },
 * each only when it is one: the member's id, an Id, and the phone's name,
 * at most 64 characters.
 */
function whoOf(who) {
  const out = {};
  if (!isObject(who)) return out;
  if (isId(who.member)) out.member = who.member;
  const name = typeof who.name === 'string' ? Array.from(who.name).slice(0, TEXT_MAX).join('') : '';
  if (name) out.name = name;
  return out;
}

/** The answers of the latest RESULTS_KEPT commands, by command id, in memory. */
class Results {
  constructor() {
    this._map = new Map(); // id -> answer, the oldest first
  }

  /** The answer for `id`, or undefined. */
  get(id) {
    const answer = this._map.get(id);
    return answer ? { ...answer } : undefined;
  }

  add(id, answer) {
    this._map.set(id, answer);
    if (this._map.size > RESULTS_KEPT) this._map.delete(this._map.keys().next().value);
  }

  get size() {
    return this._map.size;
  }
}

/**
 * Where a drop here puts the anchor now: at the bow with a fresh heading
 * and the antenna's offsets, else at the antenna; null without a fix a few
 * seconds old.
 */
function herePoint({ fixes, readings, now }) {
  const fix = fixes.hereFix(now);
  if (!fix) return null;
  const heading = readings.heading();
  const offsets = fixes.view.gpsOffsets();
  return heading && offsets ? geo.bowFrom(fix.position, heading.value, offsets) : fix.position;
}

/** A command's radius: { radius }, or { reason } (invalid, out_of_range). */
function radiusOf(value) {
  if (!geo.isFiniteNumber(value)) return { reason: 'invalid' };
  return value >= RADIUS[0] && value <= RADIUS[1] ? { radius: value } : { reason: 'out_of_range' };
}

/** A chart point, { lat, lon } in range, or null. */
function chartPoint(value) {
  return isObject(value) ? geo.position(value.lat, value.lon) : null;
}

function given(value) {
  return value !== undefined && value !== null;
}

/** Whether two anchors are the same as the state tells them, so a point sent back as told moves nothing. */
function sameAnchor(a, b) {
  const p = asTold(a);
  const q = asTold(b);
  return p.lat === q.lat && p.lon === q.lon;
}

/**
 * What `command` would do to the watch now: a plan, or { reason } when it
 * is refused. A malformed command is refused before the watch is looked at.
 *
 * `ctx`: { now, watch, judge, fixes, readings, settings, testing (a test
 * of the stereo runs), stereo () => its word (state.js), zones () => its
 * zones to choose from (stereo.js), nmea2000 () => the NMEA 2000 displays'
 * word }.
 */
function plan(command, ctx) {
  switch (command.type) {
    case 'drop': return planDrop(command, ctx);
    case 'adjust': return planAdjust(command, ctx);
    case 'weigh': return planWeigh(command, ctx);
    case 'silence': return planSilence(command, ctx);
    case 'settings': return planSettings(command, ctx);
    case 'test': return planTest(command, ctx);
    default: return { reason: 'unsupported' };
  }
}

function planDrop(command, ctx) {
  const radius = radiusOf(command.radius);
  if (radius.reason) return radius;
  let anchor = null;
  if (given(command.position)) {
    anchor = chartPoint(command.position);
    if (!anchor) return { reason: 'invalid' };
  }
  if (ctx.watch) return { reason: 'already_armed' };
  if (!anchor) anchor = herePoint(ctx);
  if (!anchor) return { reason: 'no_fix' };
  return { type: 'drop', anchor, radius: radius.radius };
}

function planAdjust(command, ctx) {
  if (!isId(command.watchId) || !Number.isInteger(command.revision) || command.revision < 1) return { reason: 'invalid' };
  const hasPosition = given(command.position);
  const hasRadius = given(command.radius);
  if (!hasPosition && !hasRadius) return { reason: 'invalid' };
  const anchor = hasPosition ? chartPoint(command.position) : null;
  if (hasPosition && !anchor) return { reason: 'invalid' };
  const radius = hasRadius ? radiusOf(command.radius) : { radius: null };
  if (radius.reason) return radius;
  const watch = ctx.watch;
  if (!watch) return { reason: 'no_watch' };
  if (command.watchId !== watch.watchId || command.revision !== watch.revision) return { reason: 'watch_changed' };
  const move = anchor !== null && !sameAnchor(anchor, watch.anchor);
  const resize = radius.radius !== null && radius.radius !== watch.radius;
  return { type: 'adjust', anchor: move ? anchor : null, radius: resize ? radius.radius : null, changed: move || resize };
}

function planWeigh(command, ctx) {
  if (!isId(command.watchId)) return { reason: 'invalid' };
  if (!ctx.watch) return { type: 'weigh', changed: false };
  if (command.watchId !== ctx.watch.watchId) return { reason: 'watch_changed' };
  return { type: 'weigh', changed: true };
}

function planSilence(command, ctx) {
  const list = command.incidents;
  if (!Array.isArray(list) || list.length === 0) return { reason: 'invalid' };
  const targets = [];
  for (const target of list) {
    if (!isObject(target) || !isId(target.id) || !Number.isInteger(target.sounding) || target.sounding < 1) return { reason: 'invalid' };
    targets.push({ id: target.id, sounding: target.sounding });
  }
  const check = ctx.judge.checkSilence(targets);
  return check.ok ? { type: 'silence', targets } : { reason: check.reason };
}

/** Changes to the stereo's settings, the NMEA 2000 displays' or both: refused whole when either is. */
function planSettings({ stereo, nmea2000 }, { settings, zones }) {
  if (!given(stereo) && !given(nmea2000)) return { reason: 'invalid' };
  const first = given(stereo) ? applyStereo(settings, stereo, zones()) : { settings, changed: false };
  if (first.reason) return first;
  const second = given(nmea2000) ? applyNmea2000(first.settings, nmea2000) : { settings: first.settings, changed: false };
  if (second.reason) return second;
  return { type: 'settings', settings: second.settings, changed: first.changed || second.changed, stereoChanged: first.changed };
}

/**
 * A test, of any channel, waits while an alarm sounds; one of the stereo or
 * of the NMEA 2000 displays also while another of its kind runs, or while an
 * alarm is silenced, as the stereo shows that; and it needs a stereo that
 * can play, or displays Signal K can send to.
 */
function planTest(command, ctx) {
  const { channel } = command;
  if (channel !== 'stereo' && channel !== 'nmea2000' && channel !== 'phone') return { reason: 'invalid' };
  if (ctx.judge.sounding()) return { reason: 'busy' };
  if (channel === 'phone') return { type: 'test', channel };
  if (ctx.judge.silencedUntil() !== null) return { reason: 'busy' };
  if (channel === 'stereo') {
    if (ctx.testing) return { reason: 'busy' };
    const word = ctx.stereo();
    if (CANNOT_PLAY.has(word)) return { reason: word };
  } else {
    const word = ctx.nmea2000();
    if (word !== 'ready') return { reason: word === 'sending' ? 'busy' : word };
  }
  return { type: 'test', channel };
}

module.exports = {
  Results,
  plan,
  isId,
  whoOf,
  COMMANDS,
  RESULTS_KEPT,
  CANNOT_PLAY,
};
