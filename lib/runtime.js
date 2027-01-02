/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * One run of the plugin, from start() to stop(): the installation, its
 * pairing with Saillogger, the local API the Anchor Alarm App pairs it
 * through, the mDNS responder that announces the local API, and, while it
 * is paired, the session that reports the boat.
 *
 * Unpaired, the plugin collects nothing and sends nothing to Saillogger,
 * except while a pairing window is open. A 410 {"error":"unlinked"} from
 * Saillogger unpairs it: the pairing, the session's data and what 5.x left
 * are removed. So does "Unpair from Saillogger" in the plugin's settings,
 * once the settings are saved without it. While the plugin is paired, the
 * settings show the pairing's Collector ID; unpaired, they no longer do.
 *
 * Paired, the plugin has a device key, kept with the pairing in link.json:
 * the watch port's (pairing/device-key.js). It is made with the pairing,
 * or once for a pairing that has none, and registered with Saillogger: by
 * the ack of the pairing from the app, which is kept in link.json until it
 * is answered, or for an hour, so a restart resumes it; else by the
 * Collector ID, also whenever the configuration names no key of the
 * plugin's, unless Saillogger refused this key. A paired plugin can be
 * paired again from the app, for its own Collector ID: it keeps its key,
 * and the ack registers it again.
 *
 * Each start registers one delta input handler, which passes every delta
 * on, unchanged, after handing it to the paired session's anchor watch.
 * The stereo the watch sounds is the Runtime's, whatever the pairing: at
 * start it puts back what an earlier run left, paired or not.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const constants = require('./constants');
const { normalizeCollectorId, redactCollectorId, sameCollectorId } = require('./collector-id');
const { CollectorClient } = require('./http/client');
const { Session, removeSessionData, releaseUnsent, ANCHOR_DIR } = require('./session');
const { armedOnDisk } = require('./anchor/store');
const { StereoController } = require('./anchor/stereo');
const { LinkFile, newLink, LINK_FILE } = require('./pairing/link-file');
const { loadInstance } = require('./pairing/instance');
const { makeDeviceKey, loadDeviceKey, KEY_NEEDS } = require('./pairing/device-key');
const { PairingWindow, PairingAck, KeyRegistration, TIMING: PAIRING_TIMING } = require('./pairing/window');
const { boatLabel, deviceKeyBody } = require('./pairing/contract');
const { importCollectorIdOption, showCollectorId } = require('./pairing/option-import');
const {
  asksToUnpair, unpairedOptions, saveOptions, unsavedUnpair, undeletedData, unremovedPairing,
} = require('./pairing/unpair-option');
const { discardV1 } = require('./legacy/v1');
const { LocalApi } = require('./local/api');
const { MdnsResponder } = require('./local/mdns');
const { PROTOCOLS } = require('./local/watch-port');
const { boatIdentity, detectGx, detectPlatform } = require('./vessel/identity');
const { describePlugin, PairingState } = require('./status');

const STATUS_REFRESH_MS = 30 * 1000;
const LINK_RETRY_MS = 60 * 1000; // an unreadable link.json is read again this often
const HANDLER_LOG_MS = 60 * 1000; // a failing input handler is logged at most this often

// The local API's endpoints.
const INFO_PATH = '/saillogger/v1/info';
const PAIRING_REQUEST_PATH = '/saillogger/v1/pairing';

function errorCode(err) {
  return (err && (err.code || err.message)) || 'error';
}

/** Why a file could not be saved, as /info says it. */
function saveErrorCode(err) {
  const code = err && err.code;
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'storage_full';
  if (code === 'EROFS') return 'read_only';
  if (code === 'EACCES' || code === 'EPERM') return 'no_permission';
  return 'save_failed';
}

class Runtime {
  /**
   * @param {object} localApi     the local API's port, addresses, hostName and timing (local/api.js)
   * @param {object} mdns         the mDNS responder's socket factory, addresses, clock, platform and timing (local/mdns.js)
   * @param {object} watchPort    the watch port's port, addresses and timing (local/watch-port.js)
   * @param {object} pairing      the pairing's timing (pairing/window.js)
   * @param {number} linkRetryMs  how often an unreadable link.json is read again
   * @param {Clock} clock         the sessions' clock, in place of the system's (tests)
   * @param {object} anchor       options for the anchor watch (tests)
   * @param {object} stereo       options for the stereo controller (tests)
   * @param {object} boatCheck    options for the boat check (tests)
   * @param {object} relay        options for the relay: connect, random (tests)
   * @param {function} makeKey    makes a device key, in place of makeDeviceKey (tests)
   */
  constructor(app, options, {
    env = process.env, localApi = {}, mdns = {}, watchPort = {}, pairing = {}, linkRetryMs = LINK_RETRY_MS, random = Math.random,
    clock = null, anchor = {}, stereo = {}, boatCheck = {}, relay = {}, makeKey = makeDeviceKey,
  } = {}) {
    this.app = app;
    this.options = options || {};
    this.env = env;
    this.localApiOptions = localApi;
    this.mdnsOptions = mdns;
    this.watchPortOptions = watchPort;
    this.pairingTiming = pairing.timing || {};
    this.ackForMs = { ...PAIRING_TIMING, ...this.pairingTiming }.ackForMs;
    this.linkRetryMs = linkRetryMs;
    this.random = random;
    this.sessionClock = clock;
    this.anchorOptions = anchor;
    this.stereoOptions = stereo;
    this.boatCheckOptions = boatCheck;
    this.relayOptions = relay;
    this.makeKey = makeKey;
    this.log = (message) => app.debug(message);
    this.session = null;
    this.stereo = null; // the stereo the anchor watch sounds
    this.watchEnded = false; // an armed anchor watch ended with the pairing
    this._sink = null; // where the input handler hands deltas: the anchor watch's, or null
    this._handlerErrors = 0;
    this._handlerLoggedAt = null;
    this.link = null; // the pairing in effect
    this.knownCollectorId = null; // the pairing's Collector ID, kept once it ends, so her name is never shown with it
    this.deviceKey = null; // the pairing's device key (pairing/device-key.js), or null
    this.keyError = null; // why the device key could not be saved
    this.linkError = null; // why link.json cannot be read
    this.unsaved = null; // why the pairing in effect is not on disk
    this.unsavedClaim = null; // why the last claim could not be written to disk, until a window opens
    this.optionError = null; // why what the Collector ID option held is not used
    this.unpairError = null; // why "Unpair from Saillogger" could not be done: then the Collector ID option is left alone, and pairing requests are refused
    this.failure = null; // why the session could not start
    this.window = null;
    this.ack = null; // the ack owed for a pairing from the app
    this.registration = null; // the device key's registration by Collector ID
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
    this.gx = detectGx();
    this.platform = detectPlatform({ signalkVersion, gx: this.gx });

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
      vesselName: this._vesselName(),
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
   * "Unpair from Saillogger" is ticked: saves the options without it and
   * without a Collector ID, and goes on when Signal K answers. Until then no
   * session starts, and no pairing window opens.
   */
  _unpairFromSettings() {
    this.options = unpairedOptions(this.options);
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
   * Unpairs, paired or not: the session's data and what 5.x left go, then
   * link.json. When something cannot be removed, the rest stays, and
   * unpairError says why.
   */
  _removePairing() {
    const read = this.linkFile.read();
    const paired = Boolean(read.link || read.error);
    if (read.link) this.knownCollectorId = read.link.collectorId;
    const failed = this._removeData(paired ? 'the ended pairing' : 'earlier pairings');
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
  }

  /**
   * Reads link.json, applies the Collector ID option unless unpairing
   * failed, and if paired, shows the pairing's ID there, keeps the device
   * key, starts the session, and resumes the ack owed.
   */
  _readLink() {
    const read = this.linkFile.read();
    const pairing = this.unpairError
      ? { link: read.link || null, error: read.error || null, unsaved: null, optionError: null }
      : importCollectorIdOption({
        options: this.options,
        read,
        linkFile: this.linkFile,
        replacing: (link) => this._replacing(link),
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
    if (this.link) {
      this.knownCollectorId = this.link.collectorId;
      // 5.x logged under the ID in the settings: what it left is the pairing's when that is its own.
      const ownV1 = sameCollectorId(normalizeCollectorId(this.options.uuid), this.link.collectorId);
      if (!this.unpairError) this._showCollectorId();
      this._keepDeviceKey();
      this._startSession({ ownV1 });
      this._resumeAck();
    }
    this._announce();
  }

  /**
   * Another Collector ID entered in the settings is about to replace
   * `link`'s: it gets the samples and DSC calls not sent yet, and an armed
   * anchor watch ends with the old one.
   */
  _replacing(link) {
    this._endWatch(false);
    try {
      releaseUnsent(this.dataDir, link.collectorId);
    } catch (err) {
      this.log(`what was not sent yet could not be kept for it (${errorCode(err)})`);
    }
  }

  /** The Collector ID option shows the pairing's ID; without a pairing, nothing, or the next start would pair with it again. */
  _showCollectorId() {
    this.options = showCollectorId(this.options, this.link ? this.link.collectorId : null, this.app, this.log);
  }

  /**
   * The device key kept with the pairing, or a new one saved with it, then
   * registered by Collector ID. One that cannot be made or saved is not
   * used: keyError says why, and it is made again at the next start or
   * pairing.
   */
  _keepDeviceKey() {
    this.keyError = null;
    this.deviceKey = loadDeviceKey(this.link.device);
    if (this.deviceKey) return;
    if (this.link.device) this.log('the device key kept with the pairing cannot be used: a new one is made');
    let link;
    try {
      link = { ...this.link, device: this.makeKey() };
      this.linkFile.write(link);
    } catch (err) {
      this.keyError = err;
      this.log(`the device key could not be saved (${errorCode(err)}): no watch port until it can be`);
      return;
    }
    this.link = link;
    this.unsaved = null;
    this.deviceKey = loadDeviceKey(link.device);
    this.log(`device key: made, ${this.deviceKey.id}`);
    this._registerKey();
  }

  /** The ack owed for a pairing from the app goes on, within its hour; past it, the key is registered by Collector ID. */
  _resumeAck() {
    const ack = this.link.ack;
    if (!ack) return;
    if (this.deviceKey && ack.until > Date.now()) this._startAck(ack);
    else this._acknowledged(ack, false);
  }

  /** Acknowledges the pairing's claim with the device key, until `ack.until` at the latest. */
  _startAck(ack) {
    this._stopAck();
    this._stopRegistration();
    this.ack = new PairingAck({
      client: this._client(ack.secret, { onUnlinked: () => this._unlink(this.session) }),
      body: deviceKeyBody(this.deviceKey),
      until: Math.min(ack.until, Date.now() + this.ackForMs),
      onDone: (registered) => this._acknowledged(ack, registered),
      random: this.random,
      timing: this.pairingTiming,
      log: this.log,
    });
    this.ack.start();
  }

  _stopAck() {
    if (!this.ack) return;
    this.ack.stop();
    this.ack = null;
  }

  /** The ack owed was answered, or its hour is over: its secret goes, and a key it did not register is registered by Collector ID. */
  _acknowledged(ack, registered) {
    if (this._stopped || !this.link || this.link.ack !== ack) return;
    this.ack = null;
    const { ack: answered, ...link } = this.link;
    this._saveLink(link);
    if (!registered) this._registerKey();
  }

  /**
   * Registers the device key by Collector ID, unless an ack owed will, it is
   * under way, or Saillogger refused this key: then never again.
   */
  _registerKey() {
    if (this._stopped || !this.link || !this.deviceKey || this.link.device.refused || this.ack || this.registration) return;
    this.registration = new KeyRegistration({
      client: this._client(this.link.collectorId, { onUnlinked: () => this._unlink(this.session) }),
      body: deviceKeyBody(this.deviceKey),
      onDone: (outcome) => this._registered(outcome),
      random: this.random,
      timing: this.pairingTiming,
      log: this.log,
    });
    this.registration.start();
  }

  _stopRegistration() {
    if (!this.registration) return;
    this.registration.stop();
    this.registration = null;
  }

  /** Saillogger registered the device key, or refused it for good: noted with the pairing, so it is not offered again. */
  _registered(outcome) {
    this.registration = null;
    if (outcome !== 'refused' || this._stopped || !this.link || !this.link.device) return;
    this._saveLink({ ...this.link, device: { ...this.link.device, refused: true } });
  }

  /** A configuration that names no device key of the plugin's has it registered. */
  _configured(configuration) {
    if (configuration.deviceKeys && !configuration.deviceKeys[constants.DEVICE_KIND]) this._registerKey();
  }

  /** Has the mDNS responder announce her name, whether the plugin is paired, and its watch port. */
  _announce() {
    if (!this.mdns) return;
    this.mdns.setVesselName(this._vesselName());
    this.mdns.setPairing({ paired: this.link !== null, watch: this._watch() });
  }

  /** Her name in Signal K, or null: none is shown that holds her Collector ID. */
  _vesselName() {
    const { name } = boatIdentity(this.app);
    if (!name) return null;
    const id = this.knownCollectorId;
    return id && name.toLowerCase().includes(id.toLowerCase()) ? null : name;
  }

  /** The watch port while it is open: { port, protocols, fp }, or null. */
  _watch() {
    const port = this.link && this.deviceKey && this.parts && this.parts.watchPort ? this.parts.watchPort.port : null;
    return port === null ? null : { port, protocols: [...PROTOCOLS], fp: this.deviceKey.id };
  }

  /**
   * Removes the data a session keeps, the anchor watch's files with it, and
   * what 5.x left. Returns the code of the first failure, or null; failures
   * are logged. An anchor watch that was armed (`armed`, or on disk) ends
   * with its files.
   */
  _removeData(whose, { armed = false } = {}) {
    this._endWatch(armed);
    const failed = removeSessionData(this.dataDir);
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

  _startSession({ ownV1 = false } = {}) {
    const session = new Session({
      app: this.app,
      link: this.link,
      ownV1,
      instanceId: this.instanceId,
      dataDir: this.dataDir,
      apiUrl: this.apiUrl,
      userAgent: this.userAgent,
      platform: this.platform,
      testServer: this.testServer,
      gpsSource: typeof this.options.source === 'string' ? this.options.source.trim() : null,
      deviceKey: this.deviceKey,
      log: this.log,
      onUnlinked: (s) => this._unlink(s),
      onLinkChange: (s, link) => this._linkChanged(s, link),
      onConfiguration: (configuration) => this._configured(configuration),
      onWatchPort: () => this._announce(),
      onChange: () => this._refreshStatus(),
      stereo: this.stereo,
      gx: this.gx,
      clock: this.sessionClock,
      anchor: this.anchorOptions,
      watchPort: this.watchPortOptions,
      boatCheck: this.boatCheckOptions,
      relay: this.relayOptions,
    });
    this.session = session;
    this.failure = null;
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
   * A claim of the pairing request arrived: once it is on disk with the
   * device key and the ack owed, the plugin is paired, and acknowledges it.
   * Paired already, it keeps a claim only for its own Collector ID, with the
   * boat's name the claim gives; it keeps its device key, but no longer
   * holds a refusal of it, as a new pairing starts afresh; and it fetches
   * her configuration at once, for the boat's mode. A claim whose device
   * key cannot be made, or that cannot be written, changes nothing, and is
   * not acknowledged.
   */
  _claimed(claim, secret) {
    if (this._stopped || this.linkError) return;
    const paired = this.link;
    if (paired && !sameCollectorId(paired.collectorId, claim.collectorId)) {
      this.log(`a pairing for Collector ID ${redactCollectorId(claim.collectorId)} is not kept: the plugin is paired with ${redactCollectorId(paired.collectorId)}, and is unpaired first to pair with another boat`);
      return;
    }
    const ack = { secret, until: Date.now() + this.ackForMs };
    let link;
    try {
      const device = this.deviceKey ? { key: paired.device.key, cert: paired.device.cert } : this.makeKey();
      link = paired
        ? { ...paired, boat: { ...paired.boat, label: claim.label }, device, ack }
        : newLink({ source: 'app', collectorId: claim.collectorId, anchorOnly: claim.anchorOnly, label: claim.label, device, ack });
      this.linkFile.write(link);
    } catch (err) {
      this.unsavedClaim = err;
      this.log(`the pairing from the app could not be written to disk (${errorCode(err)}): ${paired ? 'paired as before' : 'not paired'}`);
      this._refreshStatus();
      return;
    }
    this.unsaved = null;
    this.unsavedClaim = null;
    this.link = link;
    this.knownCollectorId = link.collectorId;
    this.optionError = null;
    this.watchEnded = false;
    this._showCollectorId();
    if (!this.deviceKey) {
      this.deviceKey = loadDeviceKey(link.device);
      this.keyError = null;
      this.log(`device key: made, ${this.deviceKey.id}`);
      if (this.session) this.session.setDeviceKey(this.deviceKey);
    }
    if (paired) {
      this.log(`paired again with Saillogger: Collector ID ${redactCollectorId(link.collectorId)}, with the same device key`);
      if (this.session) this.session.configurationWanted(); // the boat's mode now, as her configuration says it
    } else {
      this.log(`paired with Saillogger${link.boat.label ? `: ${link.boat.label}` : ''}, ${link.anchorOnly ? 'anchor-only' : 'logging'}, Collector ID ${redactCollectorId(link.collectorId)}`);
      this._startSession();
    }
    this._announce();
    this._startAck(ack);
    this._refreshStatus();
  }

  /** The session changed the pairing (its anchor-only flag): saved. */
  _linkChanged(session, link) {
    if (session !== this.session) return;
    this._saveLink({ ...this.link, anchorOnly: link.anchorOnly });
  }

  /** `link` is the pairing now: saved, or `unsaved` says why it is not. */
  _saveLink(link) {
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

  /**
   * Saillogger ended the pairing: the anchor watch ends, the watch port's
   * sessions are told, and closed; the Collector ID in the settings goes,
   * first, as the next start would pair with it again, then link.json, with
   * the device key, the session's data and what 5.x left; and the plugin is
   * announced unpaired, ready to be paired again.
   */
  _unlink(session) {
    if (this._stopped || !this.link || session !== this.session) return;
    this.log('Saillogger ended the pairing (HTTP 410): unpaired');
    this._sink = null;
    this.link = null;
    this.unsaved = null;
    this.session = null;
    this.deviceKey = null;
    this.keyError = null;
    this._stopAck();
    this._stopRegistration();
    const armed = Boolean(session && session.parts && session.parts.watch && session.parts.watch.armed);
    // Stopping lets go of the files at once: nothing writes them after this.
    this._unpairing = session ? session.stop({ reason: 'unpaired' }) : null;
    this.optionError = null;
    this._showCollectorId();
    try {
      this.linkFile.remove();
    } catch (err) {
      this.log(`${this.linkFile.file} could not be removed (${errorCode(err)})`);
    }
    this._removeData('the ended pairing', { armed });
    this._announce();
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

  /**
   * GET /saillogger/v1/info: as the TXT record, with her name, the plugin's
   * host and how many seconds its Signal K server has run, why the watch port
   * is closed while paired, and why the last claim could not be saved.
   */
  _info() {
    const paired = this.link !== null;
    const body = { v: 1, instanceId: this.instanceId, dev: constants.DEVICE_KIND, paired };
    if (paired) {
      body.anchorOnly = this._anchorOnly();
      body.boat = { label: this._label() };
    }
    const name = this._vesselName();
    if (name) body.name = name;
    body.agentVersion = constants.VERSION;
    body.platform = this.platform;
    body.uptime = Math.round(process.uptime());
    const watch = this._watch();
    if (watch) body.watch = watch;
    else if (paired) body.watchError = this.keyError ? saveErrorCode(this.keyError) : 'listen_failed';
    if (this.unsavedClaim) body.saveError = saveErrorCode(this.unsavedClaim);
    return body;
  }

  /** GET /saillogger/v1/pairing, from `app`: the request, opening a window if none is open, paired or not. */
  _pairingRequest(app) {
    if (this.linkError || this._saving || this.unpairError) return { status: 503, body: { error: 'unavailable' } };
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
    this._stopAck();
    this._stopRegistration();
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
      keyError: this.link && this.keyError ? errorCode(this.keyError) : null,
      appNeeds: KEY_NEEDS,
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
        deviceKey: this.deviceKey
          ? { id: this.deviceKey.id, refused: Boolean(this.link.device.refused), acknowledging: Boolean(this.ack), registering: Boolean(this.registration) }
          : { error: this.keyError ? errorCode(this.keyError) : null },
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

module.exports = { Runtime, saveErrorCode, INFO_PATH, PAIRING_REQUEST_PATH };
