/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * One paired run, from start() to stop(): everything that samples the boat
 * and reports her to Saillogger under her Collector ID, the anchor watch
 * kept aboard, and, with the device key, the watch port where Anchor Alarm
 * by Saillogger opens a session (local/watch-port.js).
 *
 *   - The data kept on disk (the configuration, the journal, the DSC calls)
 *     is tagged with the Collector ID. Data under another tag is removed
 *     before it is used; data without one is kept only by a pairing made
 *     from the plugin's options, as are 5.x's files. When another ID
 *     entered there replaces such a pairing, it gets the samples and the
 *     DSC calls not sent yet (releaseUnsent).
 *   - While the boat is anchor-only, no samples are taken: telemetry is the
 *     keepalive alone, and the metadata leaves out the readings the boat
 *     offers. AIS targets and DSC calls go as for any boat.
 *   - The phones that may open a session are the configuration's, the
 *     cached one's until one is fetched. A phone the list does not have has
 *     the configuration fetched again soon. Over a session go the watch's
 *     state and alarms, the phone's commands (local/messages.js), and the
 *     boat check (local/boat-check.js). Stopping, the anchor watch ends
 *     first, its alarms told, and a check running ends unanswered; then
 *     the watch port's sessions are told why, and closed.
 *   - Telemetry tells Saillogger the anchor watch (uplink/uplink.js): its
 *     state as the watch port's sessions get it, at least once a minute
 *     while a watch is on, and at once as it changes, looked at each tick.
 *     A watch that has not judged for 45 s, could not start, or could not
 *     use the watch it saved is left out, never told as none.
 *   - With the watch port's messages, while her configuration has a relay,
 *     the relay's socket is open, watch or not (relay/relay.js): Anchor
 *     Alarm by Saillogger sees the boat live over it from ashore. Commands
 *     from ashore come over it, and in telemetry's answers, and run as
 *     aboard, by one path (relay/commands.js), signed by any key on her
 *     list, a phone's or a browser's signed in to the Saillogger app: their
 *     answers are kept, as the session's other data are. Stopping, the
 *     relay's socket closes after the watch's last alarms.
 */

'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const constants = require('./constants');
const { redactCollectorId } = require('./collector-id');
const { Clock } = require('./clock');
const { CollectorClient } = require('./http/client');
const { Policy } = require('./uplink/policy');
const { Uplink } = require('./uplink/uplink');
const { EventUplink, eventQueue } = require('./uplink/events');
const { ConfigurationStore, defaultConfiguration, sampledKeys } = require('./uplink/config');
const { Journal } = require('./store/journal');
const { SampleStore } = require('./store/sample-store');
const { ownerTag, claimDir, releaseDir } = require('./store/owner');
const { VesselModel } = require('./vessel/model');
const { SignalKSubscriber } = require('./vessel/subscriber');
const { Sampler } = require('./vessel/sampler');
const { AnchorWatch } = require('./vessel/anchor');
const { boatIdentity, serialNumber } = require('./vessel/identity');
const { availableKeys, KeyTracker } = require('./vessel/available-keys');
const { AisTracker } = require('./ais/targets');
const { DscReceiver } = require('./dsc/calls');
const { importV1, discardV1 } = require('./legacy/v1');
const { Watch, ANCHOR_DIR, WATCH_STUCK_MS } = require('./anchor/watch');
const { SignalKView } = require('./anchor/fixes');
const { WatchPort } = require('./local/watch-port');
const { Messages } = require('./local/messages');
const { BoatCheck } = require('./local/boat-check');
const { Relay } = require('./relay/relay');
const { Commands, COMMANDS_DIR } = require('./relay/commands');

const KEYS_REFRESH_MS = 60 * 1000;
const KEYS_FIRST_MS = 15 * 1000;

// What the session keeps in the data directory.
const CONFIGURATION_FILE = 'configuration.json';
const JOURNAL_DIR = 'journal';
const EVENTS_DIR = 'events';

/** The bytes free on the disk `dir` is on. Node.js before 18.15 cannot tell: df does. Throws when neither can. */
function freeBytes(dir) {
  if (typeof fs.statfsSync === 'function') {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  }
  const out = childProcess.execFileSync('df', ['-Pk', dir], { timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  return Number(/\s(\d+)\s+\d+%/.exec(out)[1]) * 1024; // the available space, before the percentage in use
}

/**
 * How much of the disk the journal may use: a quarter of what is free, 1 to
 * 256 MB. The `own` bytes it has there count as free, or it would drop
 * samples after a restart. Where that cannot be told, 32 MB, or `own` if more.
 */
function journalBudget(dir, own) {
  let free;
  try {
    free = freeBytes(dir) + own;
  } catch (err) {
    return Math.max(constants.JOURNAL_UNMEASURED_BYTES, own);
  }
  return Math.max(1024 * 1024, Math.min(constants.JOURNAL_MAX_BYTES, Math.floor(free / 4)));
}

/** The boat's own MMSI, or null: to leave her out of the AIS targets and the boats nearby, and to tell her own DSC calls. */
function ownMmsi(app) {
  const mmsi = app.getSelfPath('mmsi');
  const digits = typeof mmsi === 'number' ? String(mmsi) : typeof mmsi === 'string' ? mmsi.trim() : '';
  return /^\d{1,9}$/.test(digits) && Number(digits) > 0 ? Number(digits) : null;
}

/**
 * Whether the boat is anchor-only after `configuration`: as it says; when it
 * does not say, as before for a pairing made in the app, and not for one
 * made from the options. The default configuration changes nothing.
 */
function anchorOnlyAfter(configuration, link, current) {
  if (typeof configuration.anchorOnly === 'boolean') return configuration.anchorOnly;
  if (!(configuration.configVersion >= 0)) return current;
  return link.source === 'app' ? current : false;
}

/** What a session keeps in its data directory. */
const SESSION_DATA = [CONFIGURATION_FILE, JOURNAL_DIR, EVENTS_DIR, ANCHOR_DIR, COMMANDS_DIR];

/** Removes what a session keeps in `dataDir`; returns what it could not remove, as [{ name, code }]. */
function removeSessionData(dataDir) {
  const failed = [];
  for (const name of SESSION_DATA) {
    try {
      fs.rmSync(path.join(dataDir, name), { recursive: true, force: true });
    } catch (err) {
      failed.push({ name, code: err.code || err.message });
    }
  }
  return failed;
}

/** Takes `collectorId`'s tag off the samples and DSC calls waiting in `dataDir`, for the ID that replaces it. Throws when it cannot. */
function releaseUnsent(dataDir, collectorId) {
  for (const name of [JOURNAL_DIR, EVENTS_DIR]) releaseDir(path.join(dataDir, name), ownerTag(collectorId));
}

class Session {
  /**
   * @param {object} link        the pairing (link-file.js)
   * @param {boolean} ownV1      what 5.x left is this pairing's, one from the app too
   * @param {object} deviceKey     the device key (pairing/device-key.js), for the watch port, or null
   * @param {function} onUnlinked    (session) Saillogger ended the pairing
   * @param {function} onLinkChange  (session, link) the pairing changed: to be saved
   * @param {function} onConfiguration  (configuration) a configuration was fetched
   * @param {function} onWatchPort   the watch port opened, closed or moved
   * @param {function} onChange      something the status shows changed
   * @param {object} stereo          the stereo the anchor watch sounds, or null
   * @param {object} gx              whether the plugin runs on a Victron GX, and its name: { gx, gxName } (vessel/identity.js)
   * @param {Clock} clock            in place of the system's (tests)
   * @param {object} anchor          options for the anchor watch (tests)
   * @param {object} watchPort       options for the watch port (tests)
   * @param {object} boatCheck       options for the boat check (tests)
   * @param {object} relay           options for the relay: connect, random (tests)
   */
  constructor({
    app, link, ownV1 = false, instanceId, dataDir, apiUrl, userAgent, platform, testServer = null, gpsSource = null, deviceKey = null,
    log = () => {}, onUnlinked = () => {}, onLinkChange = () => {}, onConfiguration = () => {}, onWatchPort = () => {},
    onChange = () => {}, stereo = null, gx, clock = null, anchor = {}, watchPort = {}, boatCheck = {}, relay = {},
  }) {
    this.app = app;
    this.link = link;
    this.ownV1 = ownV1;
    this.instanceId = instanceId;
    this.dataDir = dataDir;
    this.apiUrl = apiUrl;
    this.userAgent = userAgent;
    this.platform = platform;
    this.testServer = testServer;
    this.gpsSource = gpsSource;
    this.deviceKey = deviceKey;
    this.log = log;
    this.onUnlinked = onUnlinked;
    this.onLinkChange = onLinkChange;
    this.onConfiguration = onConfiguration;
    this.onWatchPort = onWatchPort;
    this.onChange = onChange;
    this.stereo = stereo;
    this.gx = gx;
    this.clock = clock;
    this.anchorOptions = anchor;
    this.watchPortOptions = watchPort;
    this.boatCheckOptions = boatCheck;
    this.relayOptions = relay;
    this.parts = null;
    this._timers = [];
    this._anchorOnly = link.anchorOnly;
    this._samplingPaused = false; // anchor-only stopped the sampler
  }

  get anchorOnly() {
    return this._anchorOnly;
  }

  start() {
    const { app, link, dataDir, log } = this;
    const owner = ownerTag(link.collectorId);
    const adopt = link.source === 'legacy';
    const claim = (dir, what) => {
      const result = claimDir(dir, owner, { adopt });
      if (result.removed) log(`${what}: removed what another pairing left`);
    };
    const clock = this.clock || new Clock();
    const configStore = new ConfigurationStore(path.join(dataDir, CONFIGURATION_FILE), { owner, adopt });
    const journal = new SampleStore({
      openDisk: () => {
        const dir = path.join(dataDir, JOURNAL_DIR);
        claim(dir, 'journal');
        const disk = new Journal(dir, { onError: (err) => log(`journal: ${err.message}`) }).open();
        disk.maxBytes = journalBudget(dataDir, disk.bytes);
        return disk;
      },
      now: () => clock.monoNow(),
      log,
    });
    try {
      if (adopt || this.ownV1) {
        importV1({ dataDir, journal, configStore, log });
      } else {
        const removed = discardV1(dataDir);
        if (removed.length) log(`removed what 5.x left: ${removed.join(', ')}`);
      }
    } catch (err) {
      log(`upgrade from 5.x: ${err.message}`);
    }

    const view = new SignalKView(app);
    const model = new VesselModel({ clock, gpsSource: this.gpsSource, receiver: (source) => view.receiver(source) });
    const subscriber = new SignalKSubscriber({ app, model, log });
    const client = new CollectorClient({
      baseUrl: this.apiUrl,
      token: link.collectorId,
      installationId: this.instanceId,
      userAgent: this.userAgent,
      onUnlinked: () => this.onUnlinked(this),
      onServerTime: (ms) => clock.noteServer(ms),
    });
    const settings = { current: configStore.load() || defaultConfiguration() };
    const policy = new Policy(clock.monoNow());
    policy.configLoaded(settings.current.configVersion);
    policy.setIntervals(settings.current.intervals.telemetrySeconds, settings.current.intervals.metadataSeconds);

    const keys = new KeyTracker();
    const ais = new AisTracker({ clock });
    const anchor = new AnchorWatch();
    const serial = serialNumber();

    const parts = {
      collectorId: link.collectorId, clock, model, subscriber, client, settings, policy,
      journal, keys, ais, anchor, serial, availableKeys: null, watch: null, watchPort: null, messages: null, relay: null,
    };
    this.parts = parts;
    parts.watch = this._startWatch(owner, clock);
    parts.boatCheck = new BoatCheck({ app, gx: this.gx, clock, log, ...this.boatCheckOptions });
    parts.commands = new Commands({
      dir: path.join(dataDir, COMMANDS_DIR),
      claim: (dir) => claim(dir, 'commands from ashore'),
      instanceId: this.instanceId,
      phones: () => settings.current.anchorAlarm.phones,
      run: (command, who, reply) => Boolean(parts.messages) && parts.messages.command(command, who, reply),
      clock,
      log,
      onResult: (phone, result) => parts.relay && parts.relay.sendTo(phone, result),
      onUnknownKey: () => this.configurationWanted(),
    });

    parts.sampler = new Sampler({
      model, clock, journal, anchor, log,
      keys: () => sampledKeys(settings.current),
      onSample: () => {
        policy.sampleQueued(clock.monoNow());
        parts.uplink.wake();
      },
    });
    parts.uplink = new Uplink({
      client, policy, journal, settings, clock, log,
      anchorOnly: () => this._anchorOnly,
      watchReport: () => this._watchReport(),
      onCommands: (commands) => parts.commands.receiveAll(commands, 'through Saillogger'),
      metadata: () => this._metadata(),
      keysVersion: () => (this._anchorOnly ? 0 : keys.version),
      ais: {
        pending: () => ais.pending(app.getPath('vessels'), ownMmsi(app)),
        sent: (entries) => ais.sent(entries),
      },
      onChange: () => this.onChange(),
    });
    if (parts.watch) parts.watch.on('tick', () => this._watchTicked());
    this._watchTicked();

    parts.events = new EventUplink({
      client, clock, log,
      queue: eventQueue({
        dir: path.join(dataDir, EVENTS_DIR),
        now: () => clock.monoNow(),
        log,
        claim: (dir) => claim(dir, 'DSC calls'),
      }),
    });
    parts.dsc = new DscReceiver({
      app, clock, log,
      position: () => model.position(),
      ownMmsi: () => ownMmsi(app),
      onCall: (event, receivedAt) => parts.events.add(event, receivedAt),
    });

    settings.apply = (configuration) => {
      settings.current = configuration;
      try {
        configStore.save(configuration);
      } catch (err) {
        log(`configuration not cached: ${err.message}`);
      }
      if (parts.watchPort) parts.watchPort.setPhones(configuration.anchorAlarm.phones);
      try {
        if (parts.relay) parts.relay.setRelay(configuration.anchorAlarm.relay || null);
      } catch (err) {
        log(`the relay: ${err.message}`);
      }
      this._setAnchorOnly(anchorOnlyAfter(configuration, this.link, this._anchorOnly));
      this._applySampling(configuration);
      this.onConfiguration(configuration);
    };

    this._setAnchorOnly(anchorOnlyAfter(settings.current, link, link.anchorOnly));
    this._applySampling(settings.current);
    parts.uplink.start();
    parts.events.start();
    parts.dsc.start();
    if (this.deviceKey) this._openWatchPort();
    this._timers.push(setTimeout(() => this._refreshKeys(), KEYS_FIRST_MS));
    this._timers.push(setInterval(() => this._refreshKeys(), KEYS_REFRESH_MS));
    const calls = parts.events.queue.count;
    log(`started: ${constants.VERSION}, Collector ID ${redactCollectorId(link.collectorId)}, ` +
      `${this._anchorOnly ? 'anchor-only' : `${journal.count} sample(s) waiting`}` +
      `${calls ? `, ${calls} DSC call(s) waiting` : ''}${this.testServer ? `, test server ${this.testServer}` : ''}`);
  }

  /** The anchor watch, started on its own: null when it cannot start. */
  _startWatch(owner, clock) {
    let watch = null;
    try {
      watch = new Watch({
        app: this.app, clock, dir: path.join(this.dataDir, ANCHOR_DIR), owner, gpsSource: this.gpsSource, log: this.log, stereo: this.stereo,
        ownMmsi: () => ownMmsi(this.app), ...this.anchorOptions,
      });
      watch.on('status', () => this.onChange());
      watch.start();
      return watch;
    } catch (err) {
      this.log(`the anchor watch could not start: ${err.message}`);
      if (watch) {
        try {
          watch.stop();
        } catch (stopErr) {
          // never started
        }
      }
      return null;
    }
  }

  /**
   * The watch port, with the device key and her phones: null when it cannot
   * open. A phone her list does not have has the configuration fetched
   * again, at most once a minute. Its sessions carry the anchor watch's
   * messages, when the watch could start, and so does the relay.
   */
  _openWatchPort() {
    const p = this.parts;
    let messages = null;
    try {
      p.watchPort = new WatchPort({
        key: this.deviceKey.key,
        cert: this.deviceKey.cert,
        keyId: this.deviceKey.id,
        phones: p.settings.current.anchorAlarm.phones,
        pingFields: () => this._pingFields(),
        commands: (session) => (messages ? messages.commands(session) : []),
        onWelcome: (session) => messages && messages.welcome(session),
        onMessage: (session, message) => messages && messages.receive(session, message),
        onClock: (clock) => this.stereo && this.stereo.setPhoneClock(clock),
        onUnknownKey: () => this.configurationWanted(),
        onChange: () => {
          this.onWatchPort();
          this.onChange();
        },
        log: this.log,
        ...this.watchPortOptions,
      });
      p.watchPort.start();
      if (p.watch) {
        messages = new Messages({
          watch: p.watch, port: p.watchPort, boatCheck: p.boatCheck, log: this.log, onApplied: () => p.relay && p.relay.sendState(),
        });
      }
      p.messages = messages;
    } catch (err) {
      p.watchPort = null;
      this.log(`the watch port could not open: ${err.message}`);
    }
    if (messages) this._openRelay(messages);
  }

  /**
   * The relay, with the watch port's messages: open while her configuration
   * has one, the cached one's until one is fetched. None when it cannot
   * start, logged.
   */
  _openRelay(messages) {
    const p = this.parts;
    let relay = null;
    try {
      relay = new Relay({
        watch: p.watch,
        phones: () => messages.phones(),
        commands: p.commands,
        clock: p.clock,
        onConfigurationWanted: () => this.configurationWanted(),
        userAgent: this.userAgent,
        log: this.log,
        ...this.relayOptions,
      });
      relay.setRelay(p.settings.current.anchorAlarm.relay || null, { fresh: false });
      p.relay = relay;
    } catch (err) {
      if (relay) relay.stop();
      this.log(`the relay could not start: ${err.message}`);
    }
  }

  /**
   * What a ping carries: the time, and while a watch is on, its last check,
   * counted back from that time, so the two agree even on a clock that is
   * not trusted.
   */
  _pingFields() {
    const watch = this.parts.watch;
    const clock = watch ? watch.clock : this.parts.clock;
    const wall = clock.wallNow();
    const t = wall === null ? Date.now() : wall;
    if (!watch || !watch.armed || watch.checkedMono === null) return { t };
    return { t, checkedAt: Math.round(t - (clock.monoNow() - watch.checkedMono)) };
  }

  /**
   * The anchor watch for telemetry (uplink/uplink.js): while one is on, its
   * state as the watch port's sessions get it, phones and all; null while
   * none is. Nothing (undefined), leaving Saillogger's copy as it is, while
   * the watch has not judged for WATCH_STUCK_MS, or when it could not start,
   * or could not use the watch it saved (recovery_needed, until a drop).
   */
  _watchReport() {
    const p = this.parts;
    const watch = p.watch;
    if (!watch || watch.faults().includes('recovery_needed') || watch.checkedAgo() >= WATCH_STUCK_MS) return undefined;
    if (!watch.armed) return null;
    return watch.state({ phones: p.messages ? p.messages.phones() : 0 });
  }

  /** At start and at each tick of the anchor watch: the policy told of it, and telemetry woken as it changes. */
  _watchTicked() {
    const p = this.parts;
    if (p.policy.watchSeen(p.clock.monoNow(), p.watch ? p.watch.summary() : null)) p.uplink.wake();
  }

  /** Her configuration is wanted at once: fetched a minute after the last at the soonest. */
  configurationWanted() {
    this.parts.policy.configWanted();
    this.parts.uplink.wake();
  }

  /** The device key, saved after the session started: the watch port opens with it. */
  setDeviceKey(deviceKey) {
    this.deviceKey = deviceKey;
    if (this.parts && !this.parts.watchPort) this._openWatchPort();
  }

  /**
   * Stops everything, the anchor watch at once, ending what sounds for
   * `reason`, then the relay's socket and the watch port, telling its
   * sessions the same: unpaired when Saillogger ended the pairing, else
   * restart, the plugin to be back. Resolves once the uplinks have let go,
   * and the sessions and the relay's socket have closed.
   */
  async stop({ reason = 'restart' } = {}) {
    const loops = this.parts ? [this.parts.uplink, this.parts.events].filter(Boolean) : [];
    const sessions = this._teardown(reason);
    await Promise.all([sessions, ...loops.map((loop) => loop.stop())]);
  }

  /** Stops everything: what it returns resolves once the watch port's sessions and the relay's socket have closed. */
  _teardown(reason = 'restart') {
    for (const timer of this._timers) {
      clearTimeout(timer);
      clearInterval(timer);
    }
    this._timers = [];
    const p = this.parts;
    if (!p) return;
    if (p.watch) {
      try {
        p.watch.stop({ reason });
      } catch (err) {
        this.log(`the anchor watch: ${err.message}`);
      }
    }
    if (p.boatCheck) p.boatCheck.stop();
    const closing = [];
    if (p.relay) {
      try {
        closing.push(p.relay.stop());
      } catch (err) {
        this.log(`the relay: ${err.message}`);
      }
    }
    if (p.watchPort) {
      try {
        closing.push(p.watchPort.stop(reason));
      } catch (err) {
        this.log(`the watch port: ${err.message}`);
      }
    }
    if (p.sampler) p.sampler.stop();
    if (p.subscriber) p.subscriber.close();
    if (p.dsc) p.dsc.stop();
    if (p.client) p.client.close(); // ends any request in flight
    if (p.uplink) p.uplink.stop();
    if (p.events) p.events.stop();
    return Promise.all(closing);
  }

  /**
   * Samples are taken unless the boat is anchor-only; the position is
   * followed either way, for the DSC calls. When sampling starts again, what
   * arrived while the boat was anchor-only is left out of the first sample.
   */
  _applySampling(configuration) {
    const p = this.parts;
    if (this._anchorOnly) {
      p.sampler.stop();
      p.subscriber.subscribe([]);
      this._samplingPaused = true;
      return;
    }
    p.subscriber.subscribe(sampledKeys(configuration));
    if (this._samplingPaused) p.model.takeWindow();
    this._samplingPaused = false;
    p.sampler.start(configuration.intervals.telemetrySeconds * 1000);
  }

  _setAnchorOnly(value) {
    if (value !== this._anchorOnly) {
      this._anchorOnly = value;
      this.log(value ? 'the boat is anchor-only: no more samples' : 'the boat logs: samples are taken');
      this.parts.policy.metadataWanted();
      if (!value) this._refreshKeys();
    }
    if (value !== this.link.anchorOnly) {
      this.link = { ...this.link, anchorOnly: value };
      this.onLinkChange(this, this.link);
    }
  }

  _refreshKeys() {
    const p = this.parts;
    if (!p || this._anchorOnly) return;
    const selfPath = this.app.getPath('self');
    const tree = typeof selfPath === 'string' ? this.app.getPath(selfPath) : null;
    p.availableKeys = availableKeys(tree);
    if (p.keys.update(p.availableKeys)) p.uplink.wake();
  }

  _metadata() {
    const p = this.parts;
    const body = {
      integration: constants.INTEGRATION,
      ...boatIdentity(this.app),
      agentVersion: constants.VERSION,
      platform: this.platform,
      serialNumber: p.serial,
    };
    if (this._anchorOnly) return body;
    if (!p.availableKeys) this._refreshKeys();
    body.availableKeys = p.availableKeys || [];
    return body;
  }

  /** What the status line is made from (describeStatus). */
  statusSnapshot() {
    const p = this.parts;
    const now = p.clock.monoNow();
    const stats = p.uplink.stats;
    // An anchor-only boat has a position too when only the watch hears it: Signal K's priorities can keep it from the log.
    const fix = this._anchorOnly && p.watch ? p.watch.fixes.latestUsable() : null;
    return {
      link: p.policy.link,
      lastStatus: p.policy.lastStatus,
      nextTelemetryInMs: Math.max(0, p.policy.nextTelemetryMs() - now),
      lastUploadAgoMs: stats.lastUploadMono === undefined || stats.lastUploadMono === null ? null : now - stats.lastUploadMono,
      waiting: p.journal.count,
      evicted: p.journal.evicted,
      positionAgoMs: p.model.position() ? 0 : fix ? now - fix.at : null,
      clockSet: p.clock.wallNow() !== null,
      clockCorrectionMs: p.clock.correction(),
      testServer: this.testServer,
      rejected: stats.samplesRejected,
      rejectedWhy: stats.rejectedWhy,
      storage: p.journal.stats(),
      anchorOnly: this._anchorOnly,
      anchor: p.watch ? p.watch.statusSnapshot() : null,
      gpsSource: this.gpsSource || null,
    };
  }

  /** The run in detail, for the status route. Nothing secret. */
  details() {
    const p = this.parts;
    const s = this.statusSnapshot();
    return {
      collectorId: redactCollectorId(p.collectorId),
      anchorOnly: this._anchorOnly,
      link: s.link,
      lastStatus: s.lastStatus,
      nextTelemetryInMs: s.nextTelemetryInMs,
      clock: { set: s.clockSet, correctionMs: s.clockCorrectionMs, wall: p.clock.wallNow() },
      configuration: {
        version: p.settings.current.configVersion,
        sendAisTargets: p.settings.current.sendAisTargets,
        keys: sampledKeys(p.settings.current).length,
      },
      journal: p.journal.stats(),
      sampler: p.sampler.stats,
      uplink: p.uplink.stats,
      ais: { tracked: p.ais.tracked },
      dsc: { ...p.dsc.stats, ...p.events.stats, waiting: p.events.queue.count, storage: p.events.queue.stats() },
      availableKeys: p.availableKeys ? p.availableKeys.length : null,
      position: p.model.position(),
      anchorWatch: s.anchor,
      watchPort: p.watchPort ? p.watchPort.status : null,
      relay: p.relay ? p.relay.status : null,
    };
  }
}

module.exports = {
  Session, anchorOnlyAfter, removeSessionData, releaseUnsent, journalBudget, ownMmsi, CONFIGURATION_FILE, JOURNAL_DIR, EVENTS_DIR, ANCHOR_DIR, COMMANDS_DIR,
};
