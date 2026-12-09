/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * One run of the plugin, from start() to stop(): builds every part and
 * wires them together.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const constants = require('./constants');
const { normalizeCollectorId, isValidCollectorId, redactCollectorId } = require('./collector-id');
const { Clock } = require('./clock');
const { CollectorClient } = require('./http/client');
const { Policy } = require('./uplink/policy');
const { Uplink } = require('./uplink/uplink');
const { EventUplink, eventQueue } = require('./uplink/events');
const { ConfigurationStore, defaultConfiguration, sampledKeys } = require('./uplink/config');
const { Journal } = require('./store/journal');
const { SampleStore } = require('./store/sample-store');
const { VesselModel } = require('./vessel/model');
const { SignalKSubscriber } = require('./vessel/subscriber');
const { Sampler } = require('./vessel/sampler');
const { AnchorWatch } = require('./vessel/anchor');
const { boatIdentity, detectPlatform, serialNumber } = require('./vessel/identity');
const { availableKeys, KeyTracker } = require('./vessel/available-keys');
const { AisTracker } = require('./ais/targets');
const { DscReceiver } = require('./dsc/calls');
const { importV1 } = require('./legacy/v1');
const { describeStatus } = require('./status');

const KEYS_REFRESH_MS = 60 * 1000;
const KEYS_FIRST_MS = 15 * 1000;
const STATUS_REFRESH_MS = 30 * 1000;

/** How much of the disk the journal may use: a tenth of what is free, 1 to 32 MB. */
function journalBudget(dir) {
  try {
    const s = fs.statfsSync(dir);
    const free = Number(s.bavail) * Number(s.bsize);
    return Math.max(1024 * 1024, Math.min(constants.JOURNAL_MAX_BYTES, Math.floor(free / 10)));
  } catch (err) {
    return constants.JOURNAL_MAX_BYTES;
  }
}

/** The boat's own MMSI, or null: to leave her out of the AIS targets, and to tell her own DSC calls. */
function ownMmsi(app) {
  const mmsi = app.getSelfPath('mmsi');
  const digits = typeof mmsi === 'number' ? String(mmsi) : typeof mmsi === 'string' ? mmsi.trim() : '';
  return /^\d{1,9}$/.test(digits) && Number(digits) > 0 ? Number(digits) : null;
}

class Runtime {
  constructor(app, options, { env = process.env } = {}) {
    this.app = app;
    this.options = options || {};
    this.env = env;
    this.parts = null;
    this._timers = [];
    this._shown = null;
  }

  /** Starts everything; false (with the reason shown) when it cannot. */
  start() {
    const app = this.app;
    const id = normalizeCollectorId(this.options.uuid);
    if (!id) {
      app.setPluginError('Enter the boat\'s Collector ID: on saillogger.com, Settings › Boat, in the Identity card.');
      return false;
    }
    if (!isValidCollectorId(id)) {
      app.setPluginError('The Collector ID entered does not look like one: copy it again from Settings › Boat on saillogger.com.');
      return false;
    }
    try {
      this._build(id);
    } catch (err) {
      this._teardown();
      app.setPluginError(`Saillogger could not start: ${err.message}`);
      return false;
    }
    return true;
  }

  _build(collectorId) {
    const app = this.app;
    const log = (message) => app.debug(message);
    const dataDir = app.getDataDirPath();
    // A data directory that cannot be written must not stop the plugin.
    try {
      fs.mkdirSync(dataDir, { recursive: true });
    } catch (err) {
      log(`data directory: ${err.message}`);
    }
    const clock = new Clock();
    const configStore = new ConfigurationStore(path.join(dataDir, 'configuration.json'));
    const journal = new SampleStore({
      openDisk: () => new Journal(path.join(dataDir, 'journal'), {
        maxBytes: journalBudget(dataDir),
        onError: (err) => log(`journal: ${err.message}`),
      }).open(),
      now: () => clock.monoNow(),
      log,
    });
    try {
      importV1({ dataDir, journal, configStore, log });
    } catch (err) {
      log(`upgrade from 5.x: ${err.message}`);
    }

    const apiUrl = (this.env[constants.API_URL_ENV] || '').trim() || constants.DEFAULT_API_URL;
    const testServer = apiUrl === constants.DEFAULT_API_URL ? null : new URL(apiUrl).host;
    const signalkVersion = app.config && app.config.version ? String(app.config.version) : null;

    const model = new VesselModel({ clock, gpsSource: typeof this.options.source === 'string' ? this.options.source.trim() : null });
    const subscriber = new SignalKSubscriber({ app, model, log });
    const client = new CollectorClient({
      baseUrl: apiUrl,
      collectorId,
      userAgent: `signalk-saillogger/${constants.VERSION}${signalkVersion ? ` (Signal K ${signalkVersion})` : ''}`,
    });
    const settings = { current: configStore.load() || defaultConfiguration() };
    const policy = new Policy(clock.monoNow());
    policy.configLoaded(settings.current.configVersion);
    policy.setIntervals(settings.current.intervals.telemetrySeconds, settings.current.intervals.metadataSeconds);

    const keys = new KeyTracker();
    const ais = new AisTracker({ clock });
    const anchor = new AnchorWatch();
    const platform = detectPlatform({ signalkVersion });
    const serial = serialNumber();

    const parts = {
      collectorId, dataDir, apiUrl, testServer, clock, model, subscriber, client, settings, policy,
      journal, keys, ais, anchor, platform, serial, availableKeys: null,
    };
    this.parts = parts;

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
      metadata: () => this._metadata(),
      keysVersion: () => keys.version,
      ais: {
        pending: () => ais.pending(app.getPath('vessels'), ownMmsi(app)),
        sent: (entries) => ais.sent(entries),
      },
      onChange: () => this._refreshStatus(),
    });

    parts.events = new EventUplink({
      client, clock, log,
      queue: eventQueue({ dir: path.join(dataDir, 'events'), now: () => clock.monoNow(), log }),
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
      subscriber.subscribe(sampledKeys(configuration));
      parts.sampler.start(configuration.intervals.telemetrySeconds * 1000);
    };

    subscriber.subscribe(sampledKeys(settings.current));
    parts.sampler.start(settings.current.intervals.telemetrySeconds * 1000);
    parts.uplink.start();
    parts.events.start();
    parts.dsc.start();
    this._timers.push(setTimeout(() => this._refreshKeys(), KEYS_FIRST_MS));
    this._timers.push(setInterval(() => this._refreshKeys(), KEYS_REFRESH_MS));
    this._timers.push(setInterval(() => this._refreshStatus(), STATUS_REFRESH_MS));
    const calls = parts.events.queue.count;
    log(`started: ${constants.VERSION}, Collector ID ${redactCollectorId(collectorId)}, ${journal.count} sample(s) waiting` +
      `${calls ? `, ${calls} DSC call(s) waiting` : ''}${testServer ? `, test server ${testServer}` : ''}`);
    this._refreshStatus();
  }

  /** Stops everything; resolves once the uplinks have let go. */
  async stop() {
    const loops = this.parts ? [this.parts.uplink, this.parts.events].filter(Boolean) : [];
    this._teardown();
    await Promise.all(loops.map((loop) => loop.stop()));
  }

  _teardown() {
    for (const timer of this._timers) {
      clearTimeout(timer);
      clearInterval(timer);
    }
    this._timers = [];
    const p = this.parts;
    if (!p) return;
    if (p.sampler) p.sampler.stop();
    if (p.subscriber) p.subscriber.close();
    if (p.dsc) p.dsc.stop();
    if (p.client) p.client.close(); // ends any request in flight
    if (p.uplink) p.uplink.stop();
    if (p.events) p.events.stop();
  }

  _refreshKeys() {
    const p = this.parts;
    if (!p) return;
    const selfPath = this.app.getPath('self');
    const tree = typeof selfPath === 'string' ? this.app.getPath(selfPath) : null;
    p.availableKeys = availableKeys(tree);
    if (p.keys.update(p.availableKeys)) p.uplink.wake();
  }

  _metadata() {
    const p = this.parts;
    if (!p.availableKeys) this._refreshKeys();
    return {
      integration: constants.INTEGRATION,
      ...boatIdentity(this.app),
      agentVersion: constants.VERSION,
      platform: p.platform,
      serialNumber: p.serial,
      availableKeys: p.availableKeys || [],
    };
  }

  _snapshotForStatus() {
    const p = this.parts;
    const now = p.clock.monoNow();
    const stats = p.uplink.stats;
    return {
      link: p.policy.link,
      lastStatus: p.policy.lastStatus,
      nextTelemetryInMs: Math.max(0, p.policy.nextTelemetryMs() - now),
      lastUploadAgoMs: stats.lastUploadMono === undefined || stats.lastUploadMono === null ? null : now - stats.lastUploadMono,
      waiting: p.journal.count,
      evicted: p.journal.evicted,
      positionAgoMs: p.model.position() ? 0 : null,
      clockSet: p.clock.wallNow() !== null,
      clockCorrectionMs: p.clock.correction(),
      testServer: p.testServer,
      storage: p.journal.stats(),
    };
  }

  _refreshStatus() {
    if (!this.parts || !this.parts.uplink) return;
    const { error, status } = describeStatus(this._snapshotForStatus());
    const shown = error ? `E:${error}` : `S:${status}`;
    if (shown === this._shown) return;
    this._shown = shown;
    if (error) this.app.setPluginError(error);
    else this.app.setPluginStatus(status);
  }

  /** Everything worth knowing, for GET /plugins/signalk-saillogger/status. Nothing secret. */
  snapshot() {
    const p = this.parts;
    if (!p) return { running: false };
    const s = this._snapshotForStatus();
    return {
      running: true,
      version: constants.VERSION,
      server: p.testServer || new URL(p.apiUrl).host,
      collectorId: redactCollectorId(p.collectorId),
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
      platform: p.platform,
      position: p.model.position(),
    };
  }
}

module.exports = { Runtime, journalBudget, ownMmsi };
