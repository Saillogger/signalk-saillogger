/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The anchor watch's verdicts: whether the boat holds, drags or has lost
 * her position, and the incidents that sound until silenced or weighed:
 * those, and her Fusion stereo lost.
 *
 * The medians of the receiver followed (fixes.js) count. Once it has made
 * none for a minute, those of another that works count instead, until it
 * makes one again: it stands in, so the position is lost only with no
 * receiver left that works.
 *
 * No I/O: it is given monotonic times and samples (fixes at the antenna),
 * once a tick, what the stereo can do, and the crew's changes between
 * ticks. Each call returns the alarm events it caused, in order.
 */

'use strict';

const crypto = require('crypto');
const geo = require('./geo');

const SPAN_MS = 60 * 1000; // three samples within this span make a median
const LOST_AFTER_MS = 60 * 1000;
const RAISE_AFTER_MS = 10 * 1000;
const CLEAR_AFTER_MS = 20 * 1000;
const SILENCE_MS = 5 * 60 * 1000;
const INSIDE_MAX_M = 5;
const INSIDE_SHARE = 0.1;
const FROZEN_AFTER_MS = 10 * 60 * 1000; // a receiver that has not moved for this long may be stuck
const ENDED_KEPT = 64;

/** A new id, for an incident or a watch: 16 random bytes, in base64url, which Node.js before 14.18 cannot make itself. */
function randomId() {
  return crypto.randomBytes(16).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const State = Object.freeze({
  DISARMED: 'disarmed',
  ACQUIRING: 'acquiring',
  HOLDING: 'holding',
  DRAGGING: 'dragging',
  POSITION_LOST: 'position_lost',
});

const Kind = Object.freeze({ DRAG: 'drag', POSITION_LOST: 'position_lost', STEREO_UNREACHABLE: 'stereo_unreachable' });

/** Whether `fixes`, a receiver's last ones, make a median. */
function makeMedian(fixes) {
  return fixes.length === 3 && fixes[2].at - fixes[0].at < SPAN_MS;
}

/** How far inside the radius a median must be for a drag to clear. */
function insideBy(radius) {
  return Math.min(INSIDE_MAX_M, INSIDE_SHARE * radius);
}

class Judge {
  /** @param {function} newId  a new incident id */
  constructor({ newId = randomId } = {}) {
    this._newId = newId;
    this.armed = false;
    this._ended = []; // { id, sounding }, the latest last
    // Kept from one watch to the next, and with none:
    this._followedAt = null; // when the receiver followed last made a median, or its minute to make one began
    this.source = null; // the receiver whose median counted last
    this._tracks = new Map(); // receiver -> what its own fixes say, followed or not (_hear)
    this._standIn = null; // the track of the receiver that stands in for the one followed, or null
    this._clear();
  }

  _clear() {
    this.anchor = null;
    this.radius = null;
    this._window = []; // the last samples of the receiver followed
    for (const track of this._tracks.values()) {
      track.window = [];
      track.outsideSince = null;
    }
    this._evidenceAt = null; // the last median's time, or the drop's or resume's
    this._outsideSince = null;
    this._insideSince = null;
    this._lost = false;
    this._drag = false;
    this._unreachable = false; // the stereo, as last told (stereo())
    this._acquiring = false;
    this._incidents = []; // open, in the order raised
    this.lastMedian = null; // { m, n, t, positions, at }
    this.tickMedian = null; // the median the last tick made, or null
    this.furthest = null; // the largest median since the anchor's latest move, in metres
    this.furthestAt = null; // when it last grew: that median's time, or null when not known, as after a restart that did not keep it
  }

  /** A new watch at `anchor` with `radius`. */
  drop(T, { anchor, radius }) {
    this._clear();
    this.armed = true;
    this.anchor = { lat: anchor.lat, lon: anchor.lon };
    this.radius = radius;
    this._evidenceAt = T;
    if (!this._standIn) this._followedAt = T; // a minute to make a median, as before the position is lost
    this._acquiring = true;
    return [];
  }

  /** The watch again after a restart: the circle and the furthest, with when it last grew if known, nothing else. */
  resume(T, { anchor, radius, furthest = null, furthestAt = null }) {
    this.drop(T, { anchor, radius });
    this.furthest = furthest;
    this.furthestAt = furthest === null ? null : furthestAt;
    return [];
  }

  /**
   * A move of the anchor, a new radius, or both: the dwells start again. Being
   * the crew's own change, it ends a drag at once when the last median, from
   * the anchor where it is now, is within the new circle, unless the position
   * is lost or that median is LOST_AFTER_MS old.
   */
  adjust(T, { anchor = null, radius = null } = {}) {
    const events = [];
    if (!this.armed) return events;
    if (anchor) {
      this.anchor = { lat: anchor.lat, lon: anchor.lon };
      this.furthest = null;
      this.furthestAt = null;
    }
    if (radius !== null) this.radius = radius;
    this._outsideSince = null;
    this._insideSince = null;
    for (const track of this._tracks.values()) track.outsideSince = null;
    const m = this._lost || T - this._evidenceAt >= LOST_AFTER_MS ? null : this.distance();
    if (this._drag && m !== null && m <= this.radius) {
      this._drag = false;
      this._conditionEnded(Kind.DRAG, T, events);
    }
    return events;
  }

  /**
   * The receiver followed changed: the window starts again, and so does the
   * dwell that clears a drag. How long she has been outside is kept, as the
   * loss time is: one that keeps dropping out would hide a drag otherwise.
   */
  switched() {
    this._window = [];
    this._insideSince = null;
  }

  /** The id of the receiver that stands in for the one followed, or null. */
  get standIn() {
    return this._standIn && this._standIn.id;
  }

  /**
   * One tick at `T`, with the newest sample since the last one from the
   * receiver followed, or null, and the newest good fix since then of every
   * receiver, `heard`. A sample LOST_AFTER_MS old or more is not taken.
   */
  tick(T, sample = null, heard = []) {
    const events = [];
    this.tickMedian = null;
    for (const fix of heard) this._hear(fix);
    const fixes = this._counted(T, sample);
    if (fixes) this.source = fixes[2].source;
    if (!this.armed) return events;
    const median = fixes && this._median(fixes);
    this.tickMedian = median;

    if (median) {
      this._evidenceAt = median.t;
      this._acquiring = false;
      this.lastMedian = median;
      if (this.furthest === null || median.m > this.furthest) {
        this.furthest = median.m;
        this.furthestAt = median.t;
      }
      if (this._lost) {
        this._lost = false;
        this._conditionEnded(Kind.POSITION_LOST, T, events);
      }
    } else if (!this._lost && T - this._evidenceAt >= LOST_AFTER_MS) {
      this._lost = true;
      this._outsideSince = null;
      this._insideSince = null;
      this._raise(Kind.POSITION_LOST, T, events);
    }

    if (median) {
      const R = this.radius;
      if (!this._drag) {
        this._outsideSince = median.m > R ? (this._outsideSince ?? median.t) : null;
        if (this._outsideSince !== null && median.t - this._outsideSince >= RAISE_AFTER_MS && median.n > R) {
          this._drag = true;
          this._outsideSince = null;
          this._insideSince = null;
          this._raise(Kind.DRAG, T, events);
        }
      } else {
        this._insideSince = median.m <= R - insideBy(R) ? (this._insideSince ?? median.t) : null;
        if (this._insideSince !== null && median.t - this._insideSince >= CLEAR_AFTER_MS) {
          this._drag = false;
          this._outsideSince = null;
          this._insideSince = null;
          this._conditionEnded(Kind.DRAG, T, events);
        }
      }
    }

    // A silence lasts its five minutes, however far the boat goes, unless its condition clears first.
    for (const incident of [...this._incidents]) {
      if (incident.silenced && T >= incident.silenced.until) this._resound(incident, T, events);
    }
    return events;
  }

  /**
   * Why the stereo cannot sound, as it stands at `T` (stereo.js's
   * status().why), told at each tick and as the watch or her settings
   * change: as it turns stereo_unreachable, a stereo found before that no
   * longer answers, an incident of that kind is raised (or carried on, as
   * _raise says), whose condition clears once it is anything else, as a
   * position found again does; off, the stereo turned off in her settings,
   * ends that incident at once, sounding or silenced.
   */
  stereo(T, why) {
    const events = [];
    if (!this.armed) return events;
    const unreachable = why === 'stereo_unreachable';
    if (why === 'off') {
      for (const incident of this._incidents.filter((i) => i.kind === Kind.STEREO_UNREACHABLE)) this._end(incident, T, 'off', events);
    } else if (unreachable && !this._unreachable) {
      this._raise(Kind.STEREO_UNREACHABLE, T, events);
    } else if (!unreachable && this._unreachable) {
      this._conditionEnded(Kind.STEREO_UNREACHABLE, T, events);
    }
    this._unreachable = unreachable;
    return events;
  }

  /** The three fixes whose median counts at this tick, or null. */
  _counted(T, sample) {
    if (this._followedAt === null) this._followedAt = T;
    if (sample && T - sample.at < LOST_AFTER_MS) {
      if (this._window.length && this._window[0].source !== sample.source) this.switched();
      this._window = [...this._window, sample].slice(-3);
      if (makeMedian(this._window)) {
        this._followedAt = sample.at;
        if (this._standIn) this._insideSince = null;
        this._standIn = null;
        return this._window;
      }
    }
    if (T - this._followedAt < LOST_AFTER_MS) return null;
    this._findStandIn(T);
    return this._standIn && this._standIn.median[2].at > this._evidenceAt ? this._standIn.median : null;
  }

  /**
   * Has a receiver that works stand in, if there is one. The one that does
   * is kept while it works; else the one of the others that moved last
   * takes its place, and how long she has been outside is then as that one
   * has had it. The dwell that clears a drag starts again, as at any change
   * of receiver. One that stands still for long does not work: it may be
   * stuck, and would hide a drag.
   */
  _findStandIn(T) {
    const works = ({ median, movedAt }) => median !== null && T - median[2].at < LOST_AFTER_MS && T - movedAt < FROZEN_AFTER_MS;
    if (this._standIn && works(this._standIn)) return;
    this._standIn = null;
    for (const track of this._tracks.values()) {
      if (works(track) && (!this._standIn || track.movedAt > this._standIn.movedAt)) this._standIn = track;
    }
    if (this._standIn) this._outsideSince = this._standIn.outsideSince;
    this._insideSince = null;
  }

  /** A receiver's good fix, into its own track: its last three, those that last made a median, and since when its medians have had her outside. */
  _hear(fix) {
    let track = this._tracks.get(fix.source);
    if (!track) {
      track = { id: fix.source, window: [], median: null, movedAt: null, outsideSince: null };
      this._tracks.set(fix.source, track);
    }
    track.movedAt = fix.movedAt;
    track.window = [...track.window, fix].slice(-3);
    if (!makeMedian(track.window)) return;
    if (track.median && fix.at - track.median[2].at >= LOST_AFTER_MS) track.outsideSince = null;
    track.median = track.window;
    if (this.armed) track.outsideSince = this._median(track.window).m > this.radius ? (track.outsideSince ?? fix.at) : null;
  }

  /** The median of three fixes, from the anchor. */
  _median(fixes) {
    const positions = fixes.map(({ position }) => position);
    const d = positions.map((p) => geo.distance(p, this.anchor));
    const m = geo.median3(d[0], d[1], d[2]);
    return { m, n: d[2], t: fixes[2].at, positions, at: positions[d.indexOf(m)] };
  }

  _medianOf(positions) {
    const [a, b, c] = positions.map((p) => geo.distance(p, this.anchor));
    return geo.median3(a, b, c);
  }

  /**
   * A condition of `kind` begins: a new incident, unless one of that kind
   * still sounds with its condition cleared. That one is carried on, in its
   * place in the list, sounding one higher, so a kind has one live incident
   * at most. It has no silence: a cleared incident ends when silenced.
   */
  _raise(kind, T, events) {
    const cleared = this._incidents.find((i) => i.kind === kind && !i.condition);
    if (cleared) {
      cleared.condition = true;
      this._resound(cleared, T, events);
      return;
    }
    const incident = { id: this._newId(), kind, sounding: 1, condition: true, silenced: null };
    this._incidents.push(incident);
    this._event(incident, 'raised', T, events);
  }

  _conditionEnded(kind, T, events) {
    const incident = this._incidents.find((i) => i.kind === kind && i.condition);
    if (!incident) return;
    incident.condition = false;
    if (incident.silenced) this._end(incident, T, 'cleared', events);
    else this._event(incident, 'cleared', T, events);
  }

  _resound(incident, T, events) {
    incident.silenced = null;
    incident.sounding += 1;
    this._event(incident, 'resounded', T, events);
  }

  _end(incident, T, reason, events, by = null) {
    this._incidents.splice(this._incidents.indexOf(incident), 1);
    this._ended.push({ id: incident.id, sounding: incident.sounding });
    if (this._ended.length > ENDED_KEPT) this._ended.shift();
    this._event(incident, 'ended', T, events, by ? { reason, by } : { reason });
  }

  _event(incident, action, T, events, extra = {}) {
    const event = { action, incident: incident.id, kind: incident.kind, sounding: incident.sounding, at: T, ...extra };
    if (incident.silenced) event.silenced = { until: incident.silenced.until, by: incident.silenced.by };
    events.push(event);
  }

  /**
   * Whether a silence of `targets` ([{ id, sounding }]) would be taken:
   * { ok: true }, or { ok: false, reason }. A named incident must sound at
   * that count, or be silenced or ended at it.
   */
  checkSilence(targets) {
    for (const target of targets) {
      const open = this._incidents.find((i) => i.id === target.id);
      const ended = open ? null : this._ended.find((e) => e.id === target.id);
      const sounding = open ? open.sounding : ended ? ended.sounding : null;
      if (sounding === null || sounding !== target.sounding) return { ok: false, reason: 'alarm_changed' };
    }
    return { ok: true };
  }

  /** Silences `targets` ([{ id }]) that sound, `by` whom. */
  silence(T, targets, by = null) {
    const events = [];
    const ids = new Set(targets.map((t) => t.id));
    const chosen = this._incidents.filter((i) => !i.silenced && ids.has(i.id));
    for (const incident of chosen) {
      if (!incident.condition) {
        this._end(incident, T, 'silenced', events, by);
        continue;
      }
      incident.silenced = { until: T + SILENCE_MS, by };
      this._event(incident, 'silenced', T, events, by ? { by } : {});
    }
    return events;
  }

  /** Ends every incident for `reason`; the watch stays as it is. */
  endAll(T, reason, by = null) {
    const events = [];
    for (const incident of [...this._incidents]) this._end(incident, T, reason, events, by);
    return events;
  }

  /** The watch ends: every incident with it. */
  weigh(T, by = null) {
    const events = this.endAll(T, 'weighed', by);
    this.armed = false;
    this._clear();
    return events;
  }

  /** disarmed, position_lost, dragging, acquiring or holding. */
  state() {
    if (!this.armed) return State.DISARMED;
    if (this._lost) return State.POSITION_LOST;
    if (this._drag) return State.DRAGGING;
    if (this._acquiring) return State.ACQUIRING;
    return State.HOLDING;
  }

  /** Whether an alarm sounds: a live incident without a silence. */
  sounding() {
    return this._incidents.some((i) => !i.silenced);
  }

  /** When the first silence of a live incident runs out, as T is told; null with none. */
  silencedUntil() {
    const ends = this._incidents.filter((i) => i.silenced).map((i) => i.silenced.until);
    return ends.length ? Math.min(...ends) : null;
  }

  /** The open incidents, in the order raised. */
  incidents(T) {
    return this._incidents.map((i) => ({
      id: i.id,
      kind: i.kind,
      sounding: i.sounding,
      condition: i.condition,
      audible: !i.silenced,
      silenced: i.silenced ? { left: Math.max(0, Math.ceil((i.silenced.until - T) / 1000)), by: i.silenced.by } : null,
    }));
  }

  /** The last median, measured from the anchor where it is now, or null. */
  distance() {
    return this.armed && this.lastMedian ? this._medianOf(this.lastMedian.positions) : null;
  }
}

module.exports = { Judge, State, Kind, insideBy, randomId, SILENCE_MS, LOST_AFTER_MS, SPAN_MS };
