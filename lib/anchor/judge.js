/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The anchor watch's verdicts: whether the boat holds, drags or has lost
 * her position, and the incidents that sound until silenced or weighed.
 *
 * No I/O: it is given monotonic times and samples (fixes at the antenna),
 * once a tick, and the crew's changes between ticks. Each call returns the
 * alarm events it caused, in order.
 */

'use strict';

const crypto = require('crypto');
const geo = require('./geo');

const SPAN_MS = 60 * 1000; // three samples within this span make a median
const LOST_AFTER_MS = 60 * 1000;
const RAISE_AFTER_MS = 10 * 1000;
const CLEAR_AFTER_MS = 20 * 1000;
const SILENCE_MS = 5 * 60 * 1000;
const RESOUND_MIN_M = 20;
const RESOUND_SHARE = 0.25;
const INSIDE_MAX_M = 5;
const INSIDE_SHARE = 0.1;
const ENDED_KEPT = 64;

const State = Object.freeze({
  DISARMED: 'disarmed',
  ACQUIRING: 'acquiring',
  HOLDING: 'holding',
  DRAGGING: 'dragging',
  POSITION_LOST: 'position_lost',
});

const Kind = Object.freeze({ DRAG: 'drag', POSITION_LOST: 'position_lost' });

/** How far inside the radius a median must be for a drag to clear. */
function insideBy(radius) {
  return Math.min(INSIDE_MAX_M, INSIDE_SHARE * radius);
}

class Judge {
  /** @param {function} newId  a new incident id */
  constructor({ newId = () => crypto.randomUUID() } = {}) {
    this._newId = newId;
    this.armed = false;
    this._ended = []; // { id, sounding }, the latest last
    this._clear();
  }

  _clear() {
    this.anchor = null;
    this.radius = null;
    this._window = []; // the last samples: { source, lat, lon, at }
    this._evidenceAt = null; // the last median's time, or the drop's or resume's
    this._outsideSince = null;
    this._insideSince = null;
    this._lost = false;
    this._drag = false;
    this._acquiring = false;
    this._incidents = []; // open, in the order raised
    this.lastMedian = null; // { m, n, t, positions, at }
    this.tickMedian = null; // the median the last tick made, or null
    this.furthest = null; // { distance, t }; after a restart { distance, t: null, at }
  }

  /** A new watch at `anchor` with `radius`. */
  drop(T, { anchor, radius }) {
    this._clear();
    this.armed = true;
    this.anchor = { lat: anchor.lat, lon: anchor.lon };
    this.radius = radius;
    this._evidenceAt = T;
    this._acquiring = true;
    return [];
  }

  /** The watch again after a restart: the circle and the furthest, nothing else. */
  resume(T, { anchor, radius, furthest = null }) {
    this.drop(T, { anchor, radius });
    this.furthest = furthest;
    return [];
  }

  /** A move of the anchor, a new radius, or both. */
  adjust(T, { anchor = null, radius = null } = {}) {
    if (!this.armed) return [];
    if (anchor) {
      this.anchor = { lat: anchor.lat, lon: anchor.lon };
      this.furthest = null;
    }
    if (radius !== null) this.radius = radius;
    this._outsideSince = null;
    this._insideSince = null;
    return [];
  }

  /** The receiver followed changed: the window and the dwells start again, the loss time kept. */
  switched() {
    this._window = [];
    this._outsideSince = null;
    this._insideSince = null;
  }

  /**
   * One tick at `T`, with the newest sample since the last one, or null. A
   * sample LOST_AFTER_MS old or more is not taken.
   */
  tick(T, sample = null) {
    const events = [];
    this.tickMedian = null;
    if (!this.armed) return events;
    const median = sample && T - sample.at < LOST_AFTER_MS ? this._take(sample) : null;
    this.tickMedian = median;

    if (median) {
      if (median.t - this._evidenceAt >= LOST_AFTER_MS) {
        this._outsideSince = null;
        this._insideSince = null;
      }
      this._evidenceAt = median.t;
      this._acquiring = false;
      this.lastMedian = median;
      if (!this.furthest || median.m > this.furthest.distance) {
        this.furthest = { distance: median.m, t: median.t };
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

    for (const incident of [...this._incidents]) {
      const s = incident.silenced;
      if (!s) continue;
      if (T >= s.until) {
        this._resound(incident, T, events);
      } else if (incident.kind === Kind.DRAG && median && s.baseline) {
        const base = this._medianOf(s.baseline);
        if (median.m >= base + Math.max(RESOUND_MIN_M, RESOUND_SHARE * s.radius)) this._resound(incident, T, events);
      }
    }
    return events;
  }

  _take(sample) {
    const w = this._window;
    if (w.length && w[0].source !== sample.source) {
      w.length = 0;
      this._outsideSince = null;
      this._insideSince = null;
    }
    w.push({ source: sample.source, lat: sample.position.lat, lon: sample.position.lon, at: sample.at });
    if (w.length > 3) w.shift();
    if (w.length < 3 || w[2].at - w[0].at >= SPAN_MS) return null;
    const d = w.map((s) => geo.distance(s, this.anchor));
    const m = geo.median3(d[0], d[1], d[2]);
    const positions = w.map(({ lat, lon }) => ({ lat, lon }));
    return { m, n: d[2], t: w[2].at, positions, at: positions[d.indexOf(m)] };
  }

  _medianOf(positions) {
    const [a, b, c] = positions.map((p) => geo.distance(p, this.anchor));
    return geo.median3(a, b, c);
  }

  _raise(kind, T, events) {
    const incident = { id: this._newId(), kind, sounding: 1, k: 0, condition: true, raisedAt: T, cleared: null, silenced: null };
    this._incidents.push(incident);
    this._event(incident, 'raised', T, events);
  }

  _conditionEnded(kind, T, events) {
    const incident = this._incidents.find((i) => i.kind === kind && i.condition);
    if (!incident) return;
    incident.condition = false;
    incident.cleared = { at: T, after: T - incident.raisedAt };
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
    incident.k += 1;
    const event = {
      id: `${incident.id}.${incident.k}`,
      action,
      incident: incident.id,
      kind: incident.kind,
      sounding: incident.sounding,
      at: T,
      raisedAt: incident.raisedAt,
      ...extra,
    };
    if (incident.cleared) event.cleared = { ...incident.cleared };
    if (incident.silenced) event.silenced = { at: incident.silenced.at, until: incident.silenced.until, by: incident.silenced.by };
    events.push(event);
  }

  /**
   * Whether a silence of `targets` ([{ id, sounding }]) or of 'all' would
   * be taken: { ok: true }, or { ok: false, reason }. A named incident must
   * sound at that count, or be silenced or ended at it.
   */
  checkSilence(targets) {
    if (targets === 'all') return this._incidents.some((i) => !i.silenced) ? { ok: true } : { ok: false, reason: 'not_sounding' };
    for (const target of targets) {
      const open = this._incidents.find((i) => i.id === target.id);
      const ended = open ? null : this._ended.find((e) => e.id === target.id);
      const sounding = open ? open.sounding : ended ? ended.sounding : null;
      if (sounding === null || sounding !== target.sounding) return { ok: false, reason: 'alarm_changed' };
    }
    return { ok: true };
  }

  /** Silences `targets` ([{ id }], or 'all') that sound, `by` whom. */
  silence(T, targets, by = null) {
    const events = [];
    const ids = targets === 'all' ? null : new Set(targets.map((t) => t.id));
    const chosen = this._incidents.filter((i) => !i.silenced && (ids === null || ids.has(i.id)));
    for (const incident of chosen) {
      if (!incident.condition) {
        this._end(incident, T, 'silenced', events, by);
        continue;
      }
      incident.silenced = {
        at: T,
        until: T + SILENCE_MS,
        by,
        radius: this.radius,
        baseline: this.lastMedian ? this.lastMedian.positions : null,
      };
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

  /** The open incidents, in the order raised. */
  incidents(T) {
    return this._incidents.map((i) => ({
      id: i.id,
      kind: i.kind,
      sounding: i.sounding,
      condition: i.condition,
      audible: !i.silenced,
      raisedAt: i.raisedAt,
      cleared: i.cleared ? { ...i.cleared } : null,
      silenced: i.silenced
        ? { at: i.silenced.at, until: i.silenced.until, left: Math.max(0, Math.ceil((i.silenced.until - T) / 1000)), by: i.silenced.by }
        : null,
    }));
  }

  /** The last median, measured from the anchor where it is now, or null. */
  distance() {
    return this.armed && this.lastMedian ? this._medianOf(this.lastMedian.positions) : null;
  }

  /** The newest sample: { position, at, distance }, or null. */
  newest() {
    const s = this._window[this._window.length - 1];
    if (!this.armed || !s) return null;
    const position = { lat: s.lat, lon: s.lon };
    return { position, at: s.at, distance: geo.distance(position, this.anchor) };
  }
}

module.exports = { Judge, State, Kind, insideBy, SILENCE_MS, LOST_AFTER_MS, SPAN_MS };
