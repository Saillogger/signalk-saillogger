/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * Commands from ashore: Anchor Alarm by Saillogger's commands from a phone
 * that is not aboard, and the Saillogger app's from a browser, one path for
 * both roads they come by: over the relay (relay.js), or in Saillogger's
 * answer to a telemetry post (uplink/uplink.js). Each is { phone, command,
 * sig }: the phone's key id, the command's JSON as text, and the phone's
 * signature of that text. Any key on her list may command her from ashore:
 * a phone's, or a browser's signed in to the Saillogger app, which her list
 * has as a phone's, and which never comes aboard.
 *
 *   - The signature is checked first, with the key her phones list has for
 *     the phone (local/phones.js): ES256, r‖s in base64url, over
 *     "saillogger-relay-command/1", a zero byte, and the text's UTF-8
 *     bytes, exactly as sent: a text that UTF-8 cannot carry exactly is
 *     not taken. Only then is the text read. A key her list does not have
 *     asks for her configuration again (onUnknownKey), as aboard: Saillogger
 *     may have listed it since.
 *   - The text is the command as aboard, its type and id, with
 *     `installation`, `expires` (Unix ms by the phone's clock) and an
 *     optional `name`. It runs as a command aboard does
 *     (local/messages.js), from { member, name }: the member her list has
 *     for the phone, and the name the command gives. It runs only when the
 *     command names this installation, expires in the future and at most
 *     10 minutes ahead by the boat's clock, its id has not run, and it is
 *     of a type a phone may send aboard. Else it is refused, as
 *     unauthorized or expired; one whose text gives no id is dropped.
 *   - A phone may send a command by both roads, and Saillogger hands it
 *     over again in each answer until it expires. An id runs once,
 *     whichever copy comes first: once a copy has passed every check, what
 *     it ran to, applied or refused, is kept by id until the command
 *     expires, 1,000 at most, on disk too, and any other copy gets it
 *     again, after a restart too. A copy that fails a check is refused,
 *     and nothing is kept: the next copy is checked anew. So a copy forged,
 *     or held back, stands in no other's way; and one refused as it expired
 *     too far ahead by the boat's clock may run once that has changed: the
 *     phone is told refused, then applied, for the one id.
 *   - A test of the stereo and a boat check are answered later, as aboard:
 *     a copy that comes meanwhile is dropped, as the answer is on its way.
 *   - What runs is logged; a copy refused, or answered again, at most once
 *     a minute alike, so that copies sent again and again cannot fill the
 *     log.
 *   - Each answer goes to the phone, as a result over the relay while its
 *     socket is open, whichever road brought the command; else nowhere,
 *     as the boat's next report tells what it changed (not what a check
 *     found).
 *   - The answers are kept in commands/, owner-only, claimed for the
 *     Collector ID as the session's other data.
 */

'use strict';

const path = require('path');
const { readJson, writeJsonAtomic } = require('../store/atomic-file');
const { verifyProof } = require('../local/phones');
const { TAKEN } = require('../local/messages');
const { isId } = require('../anchor/executor');
const { MINUTE } = require('../constants');

const COMMANDS_DIR = 'commands';
const ANSWERS_FILE = 'answers.json'; // { v, answers: [[id, { expires, status, reason?, check? }], ...] }, the oldest first
const VERSION = 1;

const LABEL = Buffer.from('saillogger-relay-command/1\0', 'ascii');
const AHEAD_MS = 10 * MINUTE; // a command expiring further ahead than this is refused
const MAX_ANSWERS = 1000; // kept by id
const MAX_PER_ANSWER = 100; // commands taken from one telemetry answer
const LOG_EVERY_MS = MINUTE;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The bytes a phone signs for a command: the label, a zero byte, then the text's UTF-8 bytes. */
function signedBytes(text) {
  return Buffer.concat([LABEL, Buffer.from(text, 'utf8')]);
}

/** Whether UTF-8 carries `text` exactly: not so with a lone surrogate, which it carries as U+FFFD. */
function isWellFormed(text) {
  return Buffer.from(text, 'utf8').toString('utf8') === text;
}

/** The command's object in `text`, or null. */
function parseCommand(text) {
  try {
    const value = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch (err) {
    return null;
  }
}

/** A command's type for the log: one the plugin knows, else just command. */
function kindOf(command) {
  return TAKEN.includes(command.type) ? command.type : 'command';
}

/** An answer as it is kept and sent: its status, with why it was refused, or what a check found. */
function answerOf({ status, reason, check }) {
  return { status, ...(reason ? { reason } : {}), ...(check ? { check } : {}) };
}

/** An answer read back: { expires, status, reason?, check? }, or null. */
function answerFrom(value) {
  if (!isObject(value) || !Number.isFinite(value.expires) || (value.status !== 'applied' && value.status !== 'refused')) return null;
  if (value.reason !== undefined && typeof value.reason !== 'string') return null;
  if (value.check !== undefined && !isObject(value.check)) return null;
  return { expires: value.expires, ...answerOf(value) };
}

class Commands {
  /**
   * @param {string} dir         where its files go (commands/)
   * @param {function} claim     (dir) claims it for the Collector ID (store/owner.js); throws when it cannot
   * @param {string} instanceId  this installation's id, as a command must name it
   * @param {function} phones    () => her phones list (local/phones.js)
   * @param {function} run       (command, who, reply) runs a command as aboard (local/messages.js), its result to reply,
   *                             now or later; false when it could not
   * @param {Clock} clock        the boat's clock
   * @param {function} onResult  (phone, result) a result for the phone whose key id is `phone`
   * @param {function} onUnknownKey  () a command named a key her list does not have
   */
  constructor({ dir, claim = () => {}, instanceId, phones, run, clock, log = () => {}, onResult = () => {}, onUnknownKey = () => {} }) {
    this.instanceId = instanceId;
    this.phones = phones;
    this.run = run;
    this.clock = clock;
    this.log = (message) => log(`commands from ashore: ${message}`);
    this.onResult = onResult;
    this.onUnknownKey = onUnknownKey;
    this._dir = null; // null while it cannot be used: kept in memory only
    this._answers = new Map(); // id -> { expires, status, reason?, check? }, the oldest first
    this._running = new Set(); // the ids of commands that run, their answer still to come
    this._logged = new Map(); // what -> when it was last logged
    try {
      claim(dir);
      this._dir = dir;
      this._load();
    } catch (err) {
      this.log(`${COMMANDS_DIR}/ cannot be used (${err.code || err.message}): what is kept is lost with a restart`);
    }
  }

  /**
   * A command from ashore, { phone, command, sig }, by `road` (for the
   * log): run, refused, answered again, or dropped.
   */
  receive(item, road) {
    if (!isObject(item) || typeof item.command !== 'string') {
      this._logRarely('malformed', `one ${road} dropped: not a command`);
      return;
    }
    const text = item.command;
    const phone = typeof item.phone === 'string' ? this.phones().find((p) => p.keyId === item.phone) : undefined;
    if (typeof item.phone === 'string' && !phone) this.onUnknownKey(); // her list may be older than Saillogger's
    if (!phone || !isWellFormed(text) || !verifyProof(phone, signedBytes(text), item.sig)) {
      // Not kept: a copy that is signed still runs.
      const command = parseCommand(text);
      const why = `${road}, from ${phone ? `member ${phone.member}'s phone, its signature wrong` : 'a phone not on the boat\'s list'}`;
      if (!command || !isId(command.id)) this._logRarely('malformed', `one ${why}, dropped: no id`);
      else this._answer(item.phone, command.id, { status: 'refused', reason: 'unauthorized' }, why, { rarely: true });
      return;
    }
    const command = parseCommand(text);
    if (!command || !isId(command.id)) {
      this._logRarely('malformed', `one ${road} from member ${phone.member}'s phone dropped: no id`);
      return;
    }
    const what = `member ${phone.member}'s ${kindOf(command)} ${road}`;
    const known = this._answers.get(command.id);
    if (known) {
      this._answer(phone.keyId, command.id, known, `${what}, answered before`, { rarely: true });
      return;
    }
    if (this._running.has(command.id)) return; // the answer is on its way
    const refusal = this._refusal(command);
    if (refusal) {
      // Not kept: another copy is checked anew.
      this._answer(phone.keyId, command.id, { status: 'refused', reason: refusal.reason }, `${what}, ${refusal.why}`, { rarely: true });
      return;
    }
    let answered = false;
    const ran = this.run(command, { member: phone.member, name: command.name }, (result) => {
      answered = true;
      this._running.delete(command.id);
      this._keep(command.id, command.expires, answerOf(result));
      this._answer(phone.keyId, command.id, result, what);
    });
    if (answered) return;
    if (ran) this._running.add(command.id); // a test of the stereo, or a check
    else this._logRarely('run', `${what} could not be run`);
  }

  /** The commands of a telemetry answer, in order, by `road`: one that fails is logged, and the rest still taken. */
  receiveAll(list, road) {
    for (const item of list.slice(0, MAX_PER_ANSWER)) {
      try {
        this.receive(item, road);
      } catch (err) {
        this._logRarely('failed', `one ${road} could not be taken (${err.message})`);
      }
    }
  }

  /** Why `command` is refused: { reason, why }, or null when it may run. */
  _refusal(command) {
    if (command.installation !== this.instanceId) return { reason: 'unauthorized', why: 'for another installation' };
    if (!TAKEN.includes(command.type)) return { reason: 'unauthorized', why: 'of a type it does not know' };
    const now = this.clock.wallNow();
    const { expires } = command;
    if (now === null) return { reason: 'expired', why: 'no time to judge it by' };
    if (typeof expires !== 'number' || !(expires > now)) return { reason: 'expired', why: 'expired' };
    if (expires > now + AHEAD_MS) return { reason: 'expired', why: 'expiring too far ahead' };
    return null;
  }

  /**
   * The answer to command `id`, logged with `what`, `rarely` at most once a
   * minute as each line reads, as a result to the phone `phone`.
   */
  _answer(phone, id, answer, what, { rarely = false } = {}) {
    const line = `${what}: ${answer.status}${answer.reason ? ` (${answer.reason})` : ''}`;
    if (rarely) this._logRarely(line, line);
    else this.log(line);
    if (typeof phone === 'string') this.onResult(phone, { type: 'result', id, ...answerOf(answer) });
  }

  /** Keeps `answer` for `id` until `expires`, on disk too; not one whose expiry is not a time, or has come. */
  _keep(id, expires, answer) {
    const now = this.clock.wallNow();
    if (!Number.isFinite(expires) || now === null || expires <= now) return; // any copy is refused as expired
    this._prune();
    this._answers.set(id, { expires, ...answer });
    while (this._answers.size > MAX_ANSWERS) this._answers.delete(this._answers.keys().next().value);
    this._save(ANSWERS_FILE, { v: VERSION, answers: [...this._answers] }, 'the answers to commands');
  }

  /** Forgets the answers to commands that have expired, by the boat's clock. */
  _prune() {
    const now = this.clock.wallNow();
    if (now === null) return;
    for (const [id, answer] of this._answers) {
      if (answer.expires <= now) this._answers.delete(id);
    }
  }

  _load() {
    const answers = readJson(path.join(this._dir, ANSWERS_FILE));
    if (isObject(answers) && answers.v === VERSION && Array.isArray(answers.answers)) {
      for (const entry of answers.answers.slice(-MAX_ANSWERS)) {
        const answer = Array.isArray(entry) && entry.length === 2 && isId(entry[0]) ? answerFrom(entry[1]) : null;
        if (answer) this._answers.set(entry[0], answer);
      }
    }
    this._prune();
  }

  /** Writes `file` whole, owner-only; a failure is logged at most once a minute, and what it holds kept in memory. */
  _save(file, data, what) {
    if (!this._dir) return;
    try {
      writeJsonAtomic(path.join(this._dir, file), data, { fsync: true, mode: 0o600 });
    } catch (err) {
      this._logRarely(`save ${file}`, `${what} could not be saved (${err.code || err.message}): kept in memory, lost with a restart`);
    }
  }

  /** Logs `message`, unless `what` was logged within a minute: what was logged longer ago is forgotten. */
  _logRarely(what, message) {
    const now = this.clock.monoNow();
    // A key is set only when it is not there, so the Map is in the order logged: the first logged within the minute ends the sweep.
    for (const [key, at] of this._logged) {
      if (now - at < LOG_EVERY_MS) break;
      this._logged.delete(key);
    }
    if (this._logged.has(what)) return;
    this._logged.set(what, now);
    this.log(message);
  }
}

module.exports = { Commands, signedBytes, COMMANDS_DIR, ANSWERS_FILE, AHEAD_MS, MAX_ANSWERS };
