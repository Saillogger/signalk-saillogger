/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * What goes over the watch port's sessions once they are open: the anchor
 * watch's state, its alarms, the boat's track, the boats nearby, the
 * commands of Anchor Alarm by Saillogger with their results, and the boat
 * check (boat-check.js).
 *
 *   - An app session gets the state after its welcome, then the boat's
 *     track over the last 24 hours, the only time it gets the track, then
 *     the boats nearby. Then the state every second while it gives the
 *     boat's position, changed or not, as the app ages the fix from the
 *     state's arrival, else whenever it changes, looked at every second;
 *     and at once after a command that is applied: the command's alarms
 *     first, then the state, then its result. The boats nearby again every
 *     30 s, as the watch reads them again, each time whole.
 *   - Its commands are each answered once with a result, on its session.
 *     An id sent again gets the same answer, and runs nothing; one that is
 *     not an id is answered with id null. A message of a type the plugin
 *     does not know is ignored. Commands from ashore (relay/commands.js),
 *     the same ones, run the same way, through command(), their results to
 *     the caller.
 *   - Its check is answered once the boat check ends, on its session: a
 *     result, applied, with the findings as `check`. It is never refused,
 *     and its answer is not kept by id: a check sent again is asked again.
 *   - An extension session, the phone's Local Push extension, gets no state,
 *     no track and no boats nearby, and sends no commands. After its
 *     welcome, it gets the latest alarm of each incident that sounds, the
 *     oldest first.
 *   - Every alarm goes on every session; a test alarm, only on the sessions
 *     of the phone that asked for it.
 */

'use strict';

const { COMMANDS, isId } = require('../anchor/executor');

// What a phone may send, aboard and ashore: the watch's commands, and a check.
const TAKEN = Object.freeze([...COMMANDS, 'check']);

class Messages {
  /**
   * @param {Watch} watch     the anchor watch (anchor/watch.js)
   * @param {WatchPort} port  the watch port (watch-port.js)
   * @param {BoatCheck} boatCheck  the boat check (boat-check.js)
   * @param {function} onApplied  a command was applied, from aboard or ashore: after the state on the app sessions
   */
  constructor({ watch, port, boatCheck, log = () => {}, onApplied = () => {} }) {
    this.watch = watch;
    this.port = port;
    this.boatCheck = boatCheck;
    this.log = log;
    this.onApplied = onApplied;
    this._sent = new WeakMap(); // app session -> the state last sent on it, as JSON
    this._latest = new Map(); // live incident id -> its latest alarm, the oldest incident first
    this._waiting = new Map(); // the id of a test of the stereo -> who sent it -> where its result goes
    watch.on('alarm', (alarm) => this._alarm(alarm));
    watch.on('tick', () => this._sendState());
    watch.on('nearby', () => this._sendNearby());
  }

  /** The commands `session` may send, for its welcome: none from an extension. */
  commands(session) {
    return session.kind === 'app' ? [...TAKEN] : [];
  }

  /** A session opened: an app session gets the state, the track, then the boats nearby; an extension, the alarms that sound. */
  welcome(session) {
    if (session.kind === 'app') {
      this._sendState({ to: [session], always: true });
      this.port.send(session, this.watch.trackMessage());
      this.port.send(session, this.watch.nearbyMessage());
      return;
    }
    for (const alarm of this._latest.values()) {
      if (!alarm.incident.silence) this.port.send(session, alarm);
    }
  }

  /** A message after welcome: from an app session, a command or a check; an extension's, and types it does not know, are not taken. */
  receive(session, message) {
    if (session.kind !== 'app' || !TAKEN.includes(message.type)) return;
    this.command(message, { member: session.member, name: session.phone }, (result) => this.port.send(session, result), {
      from: session,
      testPhone: () => this._testPhone(session),
    });
  }

  /**
   * Runs `message`, a command or a check, sent by `who` ({ member, name }),
   * from aboard or ashore: its result goes to `reply`, once, after the state
   * when a command was applied. A test of the stereo is answered once the
   * stereo confirms it, or fails to, to each `from` that sent its id, once;
   * a check, once it ends. `testPhone` sends a test alarm to the phone that
   * sent it (Watch.execute): none ashore, where it has no session. Returns
   * whether it is answered, now or later: not when it could not be run.
   */
  command(message, who, reply, { from = reply, testPhone = () => false } = {}) {
    const id = isId(message.id) ? message.id : null;
    if (message.type === 'check') {
      this.boatCheck.request((check) => reply({ type: 'result', id, status: 'applied', check }));
      return true;
    }
    let answer;
    try {
      answer = this.watch.execute(message, who, { testPhone, later: (late) => this._answerLater(id, late) });
    } catch (err) {
      this.log(`a command could not be run: ${err.message}`);
      return false;
    }
    if (answer) {
      this._answer([reply], id, answer);
      return true;
    }
    // a test of the stereo, answered once the stereo confirms it, or fails to
    if (!this._waiting.has(id)) this._waiting.set(id, new Map());
    this._waiting.get(id).set(from, reply);
    return true;
  }

  _answerLater(id, answer) {
    const replies = this._waiting.get(id);
    this._waiting.delete(id);
    this._answer(replies ? [...replies.values()] : [], id, answer);
  }

  /** The result to each of `replies`, after the state on every app session when the command was applied. */
  _answer(replies, id, { status, reason }) {
    if (status === 'applied') {
      this._sendState({ always: true });
      try {
        this.onApplied();
      } catch (err) {
        this.log(`a command's state could not be sent on: ${err.message}`);
      }
    }
    const result = { type: 'result', id, status };
    if (reason) result.reason = reason;
    for (const reply of replies) reply(result);
  }

  /** An incident changed: the alarm goes on every session, and is kept while the incident is live. */
  _alarm(alarm) {
    if (alarm.action === 'ended') this._latest.delete(alarm.incident.id);
    else this._latest.set(alarm.incident.id, alarm);
    this.port.broadcast(alarm);
  }

  /**
   * The state, on the app sessions `to`, or on all of them: on each while it
   * gives the boat's position, or `always`; else on those whose last state
   * differs.
   */
  _sendState({ to = null, always = false } = {}) {
    const sessions = to || this.port.sessions.filter((s) => s.kind === 'app');
    if (sessions.length === 0) return;
    const state = this.watch.state({ phones: this.phones() });
    const json = JSON.stringify(state);
    const each = always || Boolean(state.boat.position);
    for (const session of sessions) {
      if (!each && this._sent.get(session) === json) continue;
      if (this.port.send(session, state)) this._sent.set(session, json);
    }
  }

  /** The boats nearby, read again by the watch, on every app session. */
  _sendNearby() {
    const sessions = this.port.sessions.filter((s) => s.kind === 'app');
    if (sessions.length === 0) return;
    const nearby = this.watch.nearbyMessage();
    for (const session of sessions) this.port.send(session, nearby);
  }

  /** How many phones can sound: those whose extension has a session, with alerts on. The state tells it, aboard and in telemetry. */
  phones() {
    const phones = new Set();
    for (const s of this.port.sessions) {
      if (s.kind === 'extension' && s.alerts) phones.add(s.keyId);
    }
    return phones.size;
  }

  /** A test alarm on each session of the phone `session` is from; false, and nothing sent, without its extension's. */
  _testPhone(session) {
    const own = this.port.sessions.filter((s) => s.keyId === session.keyId);
    if (!own.some((s) => s.kind === 'extension')) return false;
    for (const s of own) this.port.send(s, { type: 'alarm', action: 'test' });
    return true;
  }
}

module.exports = { Messages, TAKEN };
