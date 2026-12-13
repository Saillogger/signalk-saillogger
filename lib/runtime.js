/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * One run of the plugin, from start() to stop(): the installation, its
 * pairing with Saillogger, the local API the Saillogger app pairs it
 * through, the mDNS responder that announces the local API, and, while it
 * is paired, the session that reports the boat.
 *
 * Unpaired, the plugin collects nothing and sends nothing to Saillogger,
 * except while a pairing window is open. A 410 {"error":"unlinked"} from
 * Saillogger unpairs it: the pairing, the session's data and what 5.x left
 * are removed. So does "Unpair from Saillogger" in the plugin's settings,
 * once the settings are saved without it.
 *
 * Each start registers one delta input handler, which passes every delta
 * on, unchanged, after handing it to the paired session's anchor watch.
 * The stereo the watch sounds is the Runtime's, whatever the pairing: at
 * start it puts back what an earlier run left, paired or not.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const constants = require('./constants');
const { redactCollectorId } = require('./collector-id');
const { CollectorClient } = require('./http/client');
const { Session, removeSessionData, SESSION_DATA, ANCHOR_DIR } = require('./session');
const { armedOnDisk } = require('./anchor/store');
const { StereoController } = require('./anchor/stereo');
const { LinkFile, newLink, LINK_FILE } = require('./pairing/link-file');
const { loadInstance } = require('./pairing/instance');
const { PairingWindow, PairingAck } = require('./pairing/window');
const { boatLabel, ackBody } = require('./pairing/contract');
const { importCollectorIdOption, holdsOption, clearOption } = require('./pairing/option-import');
const {
  asksToUnpair, withoutUnpair, saveOptions, unsavedUnpair, undeletedData, unremovedPairing,
} = require('./pairing/unpair-option');
const { discardV1 } = require('./legacy/v1');
const { LocalApi } = require('./local/api');
const { MdnsResponder } = require('./local/mdns');
const { boatIdentity, detectPlatform } = require('./vessel/identity');
const { describePlugin, PairingState } = require('./status');

const STATUS_REFRESH_MS = 30 * 1000;
const LINK_RETRY_MS = 60 * 1000; // an unreadable link.json is read again this often
const HANDLER_LOG_MS = 60 * 1000; // a failing input handler is logged at most this often
const WITHOUT_WATCH = SESSION_DATA.filter((name) => name !== ANCHOR_DIR);

// The local API's endpoints.
const INFO_PATH = '/saillogger/v1/info';
const PAIRING_REQUEST_PATH = '/saillogger/v1/pairing';

function errorCode(err) {
  return (err && (err.code || err.message)) || 'error';
}

class Runtime {
  /**
   * @param {object} localApi     the local API's port, addresses, hostName and timing (local/api.js)
   * @param {object} mdns         the mDNS responder's socket factory, addresses, clock, platform and timing (local/mdns.js)
   * @param {object} pairing      the pairing's timing (pairing/window.js)
   * @param {number} linkRetryMs  how often an unreadable link.json is read again
   * @param {Clock} clock         the sessions' clock, in place of the system's (tests)
   * @param {object} anchor       options for the anchor watch (tests)
   * @param {object} stereo       options for the stereo controller (tests)
   */
  constructor(app, options, {
    env = process.env, localApi = {}, mdns = {}, pairing = {}, linkRetryMs = LINK_RETRY_MS, random = Math.random,
    clock = null, anchor = {}, stereo = {},
  } = {}) {
    this.app = app;
    this.options = options || {};
    this.env = env;
    this.localApiOptions = localApi;
    this.mdnsOptions = mdns;
    this.pairingTiming = pairing.timing || {};
    this.linkRetryMs = linkRetryMs;
    this.random = random;
    this.sessionClock = clock;
    this.anchorOptions = anchor;
    this.stereoOptions = stereo;
    this.log = (message) => app.debug(message);
    this.session = null;
    this.stereo = null; // the stereo the anchor watch sounds
    this.watchEnded = false; // an armed anchor watch ended with the pairing
    this._sink = null; // where the input handler hands deltas: the anchor watch's, or null
    this._handlerErrors = 0;
    this._handlerLoggedAt = null;
    this.link = null; // the pairing in effect
    this.linkError = null; // why link.json cannot be read
    this.unsaved = null; // why the pairing in effect is not on disk
    this.unsavedClaim = null; // why the last claim could not be written to disk, until a window opens
    this.optionError = null;
    this.unpairError = null; // why "Unpair from Saillogger" could not be done: then the Collector ID option waits, and pairing requests are refused
    this.failure = null; // why the session could not start
    this.window = null;
    this.ack = null;
    this.localApi = null;
    this.mdns = null;
    this._timers = [];
    this._linkTimer = null;
    this._unpairing = null;
    this._saving = false; // the options are being saved without "Unpair from Saillogger"
    this._mdnsStopping = null;
    this._shown = null;
    this._started = false;
    this._stopped = false;
  }

  /** The paired session's parts, or null. */
  get parts() {
    return this.session ? this.session.parts : null;
  }

  /** Starts everything; false (with the reason shown) when it cannot. */
  start() {
    try {
      this._start();
    } catch (err) {
      this._teardown();
      if (this.session) this.session.stop();
      if (this.stereo) this.stereo.stop();
      this.session = null;
      this._started = false;
      this.app.setPluginError(`Saillogger could not start: ${err.message}`);
      return false;
    }
    return true;
  }

  _start() {
    const app = this.app;
    const log = this.log;
    this.dataDir = app.getDataDirPath();
    // A data directory that cannot be written must not stop the plugin.
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
    } catch (err) {
      log(`data directory: ${err.message}`);
    }
    this.apiUrl = (this.env[constants.API_URL_ENV] || '').trim() || constants.DEFAULT_API_URL;
    this.testServer = this.apiUrl === constants.DEFAULT_API_URL ? null : new URL(this.apiUrl).host;
    const signalkVersion = app.config && app.config.version ? String(app.config.version) : null;
    this.userAgent = `signalk-saillogger/${constants.VERSION}${signalkVersion ? ` (Signal K ${signalkVersion})` : ''}`;
    this.platform = detectPlatform({ signalkVersion });

    const instance = loadInstance(this.dataDir);
    this.instanceId = instance.instanceId;
    if (instance.readError) {
      log(`instance.json could not be read (${errorCode(instance.readError)}); a new installation id lasts until a restart, and the file is left as it is`);
    }
    if (instance.writeError) log(`instance.json could not be written (${errorCode(instance.writeError)}); this installation id lasts until a restart`);

    this.linkFile = new LinkFile(path.join(this.dataDir, LINK_FILE));
    this.window = new PairingWindow({
      request: { instanceId: this.instanceId, agentVersion: constants.VERSION, platform: this.platform },
      createClient: (secret) => this._client(secret),
      onClaimed: (claim, secret) => this._claimed(claim, secret),
      onChange: () => this._windowChanged(),
      random: this.random,
      timing: this.pairingTiming,
      log,
    });
    this.localApi = new LocalApi({
      ...this.localApiOptions,
      routes: {
        [INFO_PATH]: () => ({ status: 200, body: this._info() }),
        [PAIRING_REQUEST_PATH]: ({ app }) => this._pairingRequest(app),
      },
      onChange: () => this._refreshStatus(),
      log,
    });
    this.mdns = new MdnsResponder({
      random: this.random,
      ...this.mdnsOptions,
      instanceId: this.instanceId,
      vesselName: boatIdentity(app).name || null,
      port: this.localApi.port,
      onChange: () => this._refreshStatus(),
      log,
    });
    this._started = true;
    this._registerInputHandler();
    this.stereo = new StereoController({ app, dataDir: this.dataDir, log, ...this.stereoOptions });
    this.stereo.start();
    if (asksToUnpair(this.options)) this._unpairFromSettings();
    else this._readLink();
    this.localApi.start();
    this.mdns.start();
    this._timers.push(setInterval(() => this._refreshStatus(), STATUS_REFRESH_MS));
    if (!this.link) {
      const state = this._saving ? 'unpairing' : this.linkError ? 'pairing unreadable' : 'not paired';
      log(`started: ${constants.VERSION}, ${state}${this.testServer ? `, test server ${this.testServer}` : ''}`);
    }
    this._refreshStatus();
  }

  /** One handler for this start: Signal K removes it when the plugin stops. */
  _registerInputHandler() {
    if (typeof this.app.registerDeltaInputHandler !== 'function') return;
    this.app.registerDeltaInputHandler((delta, next) => {
      try {
        if (this._sink) this._sink(delta);
      } catch (err) {
        this._handlerFailed(err);
      } finally {
        next(delta);
      }
    });
  }

  _handlerFailed(err) {
    this._handlerErrors += 1;
    const now = performance.now();
    if (this._handlerLoggedAt !== null && now - this._handlerLoggedAt < HANDLER_LOG_MS) return;
    this._handlerLoggedAt = now;
    this.log(`the anchor watch could not take a delta (${errorCode(err)}), ${this._handlerErrors} so far`);
  }

  /**
   * "Unpair from Saillogger" is ticked: saves the options without it, and
   * goes on when Signal K answers. Until then no session starts, the
   * Collector ID option waits, and no pairing window opens.
   */
  _unpairFromSettings() {
    this.options = withoutUnpair(this.options);
    this._saving = true;
    saveOptions(this.app, this.options, (err) => this._settingsSaved(err));
  }

  /** Signal K saved the options without "Unpair from Saillogger", or could not (`err`): the plugin goes on, unpaired or as it was. */
  _settingsSaved(err) {
    this._saving = false;
    if (this._stopped || !this._started) return;
    if (err) {
      this.unpairError = unsavedUnpair(errorCode(err));
      this.log(`could not unpair: the settings could not be saved (${errorCode(err)}); it is tried again when the plugin restarts`);
    } else {
      this._removePairing();
    }
    this._readLink();
    this._refreshStatus();
  }

  /**
   * Unpairs, paired or not: the session's data but the anchor watch's files
   * and what 5.x left go, then link.json, then the anchor watch's files.
   * When something cannot be removed, what follows stays, and unpairError
   * says why.
   */
  _removePairing() {
    const read = this.linkFile.read();
    const paired = Boolean(read.link || read.error);
    const failed = this._removeData(paired ? 'the ended pairing' : 'earlier pairings', { watch: false });
    if (failed) {
      this.unpairError = undeletedData(failed);
      this.log(`could not unpair: the data could not all be removed (${failed})`);
      return;
    }
    try {
      this.linkFile.remove();
    } catch (err) {
      const file = err.path || this.linkFile.file;
      this.unpairError = unremovedPairing(file, errorCode(err));
      this.log(`could not unpair: ${file} could not be removed (${errorCode(err)})`);
      return;
    }
    if (!paired) this.log('"Unpair from Saillogger" is cleared from the settings: the plugin is not paired');
    else this.log(`unpaired from the settings: ${read.link ? `Collector ID ${redactCollectorId(read.link.collectorId)}` : 'the pairing could not be read'}`);
    const watchFailed = this._removeWatch();
    if (watchFailed) this.unpairError = undeletedData(watchFailed);
  }

  /** Reads link.json, applies the Collector ID option unless unpairing failed, and starts the session if paired. */
  _readLink() {
    const read = this.linkFile.read();
    const pairing = this.unpairError
      ? { link: read.link || null, error: read.error || null, unsaved: null, optionError: null }
      : importCollectorIdOption({
        options: this.options,
        read,
        linkFile: this.linkFile,
        app: this.app,
        removeData: () => this._removeData('the pairing being replaced'),
        log: this.log,
      });
    this.link = pairing.link;
    this.linkError = pairing.error;
    this.unsaved = pairing.unsaved;
    this.optionError = pairing.optionError;
    clearInterval(this._linkTimer);
    this._linkTimer = null;
    if (this.linkError) {
      this.log(`${this.linkFile.file} cannot be read (${errorCode(this.linkError)}): nothing is sent`);
      this._linkTimer = setInterval(() => this._retryLink(), this.linkRetryMs);
      return;
    }
    if (this.link) this._startSession();
    this._announcePairing();
  }

  /** Has the mDNS responder say whether the plugin is paired. */
  _announcePairing() {
    if (this.mdns) this.mdns.setPaired(this.link !== null);
  }

  /**
   * Removes the data a session keeps, the anchor watch's files too unless
   * `watch` is false, and what 5.x left. Returns the code of the first
   * failure, or null; failures are logged. An anchor watch that was armed
   * (`armed`, or on disk) ends with its files.
   */
  _removeData(whose, { armed = false, watch = true } = {}) {
    if (watch) this._endWatch(armed);
    const failed = removeSessionData(this.dataDir, watch ? SESSION_DATA : WITHOUT_WATCH);
    try {
      discardV1(this.dataDir);
    } catch (err) {
      failed.push({ name: '5.x files', code: errorCode(err) });
    }
    if (failed.length === 0) {
      this.log(`removed the data of ${whose}`);
      return null;
    }
    this.log(`could not remove all the data of ${whose}: ${failed.map((f) => `${f.name} (${f.code})`).join(', ')}`);
    return failed[0].code;
  }

  /** Removes the anchor watch's files, an armed watch ending with them: the code of a failure, or null. */
  _removeWatch() {
    this._endWatch(false);
    const [failed] = removeSessionData(this.dataDir, [ANCHOR_DIR]);
    if (!failed) return null;
    this.log(`could not remove the anchor watch's files (${failed.code})`);
    return failed.code;
  }

  /** An anchor watch armed (`armed`, or on disk) ends with the pairing: noted, for the status line. */
  _endWatch(armed) {
    if (!armed && !armedOnDisk(path.join(this.dataDir, ANCHOR_DIR))) return;
    this.watchEnded = true;
    this.log('the anchor watch ended with the pairing');
  }

  _retryLink() {
    if (this._stopped || !this.linkError) return;
    const read = this.linkFile.read();
    if (read.error) return;
    this.log(`${this.linkFile.file} can be read again`);
    this._readLink();
    this._refreshStatus();
  }

  /** A client for Saillogger's collector API, presenting `token`. */
  _client(token, { onUnlinked } = {}) {
    return new CollectorClient({
      baseUrl: this.apiUrl,
      token,
      installationId: this.instanceId,
      userAgent: this.userAgent,
      onUnlinked,
    });
  }

  _startSession() {
    const session = new Session({
      app: this.app,
      link: this.link,
      instanceId: this.instanceId,
      dataDir: this.dataDir,
      apiUrl: this.apiUrl,
      userAgent: this.userAgent,
      platform: this.platform,
      testServer: this.testServer,
      gpsSource: typeof this.options.source === 'string' ? this.options.source.trim() : null,
      log: this.log,
      onUnlinked: (s) => this._unlink(s),
      onLinkChange: (s, link) => this._linkChanged(s, link),
      onChange: () => this._refreshStatus(),
      stereo: this.stereo,
      clock: this.sessionClock,
      anchor: this.anchorOptions,
    });
    this.session = session;
    this.failure = null;
    this.watchEnded = false;
    try {
      session.start();
    } catch (err) {
      this.session = null;
      this._sink = null;
      this.failure = err.message;
      this.log(`the session could not start: ${err.message}`);
      session.stop();
      return;
    }
    const watch = session.parts.watch;
    this._sink = watch ? (delta) => watch.onDelta(delta) : null;
  }

  /** A pairing window opened or ended. */
  _windowChanged() {
    if (this.window.isOpen) this.unsavedClaim = null;
    this._refreshStatus();
  }

  /**
   * A claim of the pairing request arrived: once it is on disk, the plugin
   * is paired. A claim that cannot be written leaves it unpaired, with no
   * session and no ack.
   */
  _claimed(claim, secret) {
    if (this._stopped || this.link || this.linkError) return;
    const link = newLink({ source: 'app', collectorId: claim.collectorId, anchorOnly: claim.anchorOnly, label: claim.label });
    try {
      this.linkFile.write(link);
    } catch (err) {
      this.unsavedClaim = err;
      this.log(`the pairing from the app could not be written to disk (${errorCode(err)}): not paired`);
      this._refreshStatus();
      return;
    }
    this.unsaved = null;
    this.unsavedClaim = null;
    this.link = link;
    this.optionError = null;
    if (holdsOption(this.options)) {
      this.log('the Collector ID in the settings is cleared: the plugin is paired from the app');
      this.options = clearOption(this.options, this.app, this.log);
    }
    this._announcePairing();
    this.log(`paired with Saillogger${link.boat.label ? `: ${link.boat.label}` : ''}, ${link.anchorOnly ? 'anchor-only' : 'logging'}, Collector ID ${redactCollectorId(link.collectorId)}`);
    this._startSession();
    this.ack = new PairingAck({
      client: this._client(secret, { onUnlinked: () => this._unlink(this.session) }),
      body: ackBody({ instanceId: this.instanceId, agentVersion: constants.VERSION }),
      random: this.random,
      timing: this.pairingTiming,
      log: this.log,
    });
    this.ack.start();
    this._refreshStatus();
  }

  /** The session changed the pairing (its anchor-only flag): saved. */
  _linkChanged(session, link) {
    if (session !== this.session) return;
    this.link = link;
    try {
      this.linkFile.write(link);
      this.unsaved = null;
    } catch (err) {
      this.unsaved = err;
      this.log(`the pairing could not be written to disk (${errorCode(err)})`);
    }
    this._refreshStatus();
  }

  /** Saillogger ended the pairing: link.json, the session's data and what 5.x left go, and the plugin can be paired again. */
  _unlink(session) {
    if (this._stopped || !this.link || session !== this.session) return;
    this.log('Saillogger ended the pairing (HTTP 410): unpaired');
    this._sink = null;
    this.link = null;
    this.unsaved = null;
    this.session = null;
    this._announcePairing();
    if (this.ack) {
      this.ack.stop();
      this.ack = null;
    }
    const armed = Boolean(session && session.parts && session.parts.watch && session.parts.watch.armed);
    // Stopping lets go of the files at once: nothing writes them after this.
    this._unpairing = session ? session.stop({ reason: 'unpaired' }) : null;
    try {
      this.linkFile.remove();
    } catch (err) {
      this.log(`${this.linkFile.file} could not be removed (${errorCode(err)})`);
    }
    this._removeData('the ended pairing', { armed });
    this._refreshStatus();
  }

  _state() {
    if (this.linkError) return PairingState.UNREADABLE;
    if (this.link) return PairingState.PAIRED;
    if (this.window && this.window.isOpen) return PairingState.PAIRING;
    return PairingState.UNPAIRED;
  }

  _anchorOnly() {
    if (this.session) return this.session.anchorOnly;
    return Boolean(this.link && this.link.anchorOnly);
  }

  _label() {
    return this.link ? boatLabel(this.link.boat.label, this.link.collectorId) : null;
  }

  /** GET /saillogger/v1/info. */
  _info() {
    const paired = this.link !== null;
    const body = { v: 1, instanceId: this.instanceId, paired };
    if (paired) {
      body.anchorOnly = this._anchorOnly();
      body.boat = { label: this._label() };
    }
    const { name } = boatIdentity(this.app);
    if (name) body.name = name;
    body.agentVersion = constants.VERSION;
    body.platform = this.platform;
    return body;
  }

  /** GET /saillogger/v1/pairing, from `app`: the request, opening a window if none is open. */
  _pairingRequest(app) {
    if (this.linkError || this._saving || this.unpairError) return { status: 503, body: { error: 'unavailable' } };
    if (this.link) return { status: 409, body: { error: 'paired' } };
    const read = this.window.read({ by: app });
    if (read.retryAfterMs !== undefined) {
      return { status: 429, body: { error: 'rate-limited' }, headers: { 'Retry-After': String(Math.ceil(read.retryAfterMs / 1000)) } };
    }
    return { status: 200, body: { request: read.request, expiresIn: Math.ceil(read.expiresInMs / 1000) } };
  }

  /** Stops everything; resolves once the uplinks have let go. */
  async stop() {
    this._stopped = true;
    this._sink = null;
    this._teardown();
    // The session first: its watch, stopping, has the stereo put back.
    const session = this.session ? this.session.stop() : null;
    await Promise.all([session, this._unpairing, this._mdnsStopping, this.stereo ? this.stereo.stop() : null]);
  }

  _teardown() {
    for (const timer of this._timers) clearInterval(timer);
    this._timers = [];
    clearInterval(this._linkTimer);
    this._linkTimer = null;
    if (this.localApi) this.localApi.stop();
    if (this.mdns) this._mdnsStopping = this.mdns.stop();
    if (this.window) this.window.stop();
    if (this.ack) {
      this.ack.stop();
      this.ack = null;
    }
  }

  _statusInput() {
    const local = this.localApi ? this.localApi.status : null;
    return {
      pairing: this._state(),
      label: this._label(),
      anchorOnly: this._anchorOnly(),
      session: this.session ? this.session.statusSnapshot() : {},
      linkFile: this.linkFile ? this.linkFile.file : LINK_FILE,
      linkError: this.linkError ? errorCode(this.linkError) : null,
      unsaved: this.unsaved ? errorCode(this.unsaved) : null,
      unsavedClaim: this.unsavedClaim ? errorCode(this.unsavedClaim) : null,
      optionError: this.optionError,
      unpairError: this.unpairError,
      failure: this.failure,
      portInUse: local && local.error === 'EADDRINUSE' ? local.port : null,
      unannounced: Boolean(this.mdns && this.mdns.status.error),
      testServer: this.testServer,
      watchEnded: this.watchEnded,
    };
  }

  _refreshStatus() {
    if (!this._started || this._stopped || this._saving) return;
    const { error, status } = describePlugin(this._statusInput());
    const shown = error ? `E:${error}` : `S:${status}`;
    if (shown === this._shown) return;
    this._shown = shown;
    if (error) this.app.setPluginError(error);
    else this.app.setPluginStatus(status);
  }

  /** Everything worth knowing, for GET /plugins/signalk-saillogger/status. Nothing secret. */
  snapshot() {
    if (!this._started || this._stopped) return { running: false };
    const state = this._state();
    const pairing = { state };
    if (this.link) {
      Object.assign(pairing, {
        source: this.link.source,
        anchorOnly: this._anchorOnly(),
        boat: { label: this._label() },
        pairedAt: this.link.pairedAt,
        saved: !this.unsaved,
      });
    }
    if (state === PairingState.PAIRING) pairing.windowExpiresInMs = this.window.expiresInMs;
    pairing.windows = { ...this.window.stats };
    return {
      running: true,
      version: constants.VERSION,
      server: this.testServer || new URL(this.apiUrl).host,
      instanceId: this.instanceId,
      pairing,
      localApi: this.localApi.status,
      mdns: this.mdns.status,
      platform: this.platform,
      ...(this.session ? this.session.details() : {}),
    };
  }
}

module.exports = { Runtime, INFO_PATH, PAIRING_REQUEST_PATH };
