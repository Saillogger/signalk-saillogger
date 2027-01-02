/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 */

'use strict';

const pkg = require('../package.json');

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

module.exports = Object.freeze({
  PLUGIN_ID: 'signalk-saillogger',
  PLUGIN_NAME: 'Saillogger',
  VERSION: pkg.version,

  // The collector type this plugin reports as (metadata `integration`).
  INTEGRATION: 'Signal K',

  // Saillogger's device API, and the environment variable that overrides it.
  DEFAULT_API_URL: 'https://saillogger.com/api/v2/collector',
  API_URL_ENV: 'SAILLOGGER_API_URL',

  // The plugin's own API on the boat's network, for the Anchor Alarm App.
  LOCAL_API_PORT: 27853,
  // Where Anchor Alarm by Saillogger opens a session with the plugin, unless
  // another program holds it; and the kind of device the plugin is to it.
  WATCH_PORT: 3858,
  DEVICE_KIND: 'plugin',

  SECOND,
  MINUTE,
  HOUR,

  // Request deadlines: no byte either way for this long, or this long in all.
  HTTP_IDLE_TIMEOUT_MS: 20 * SECOND,
  HTTP_TOTAL_TIMEOUT_MS: 2 * MINUTE,
  // An unused connection stays open this long, for the next request.
  HTTP_KEEP_OPEN_MS: 2 * MINUTE,
  // Bodies at least this big go gzipped, when that makes the request smaller.
  GZIP_MIN_BYTES: 128,
  // The most of an answer that is read.
  MAX_RESPONSE_BYTES: 1024 * 1024,

  // Telemetry batches: at most this many samples a request.
  MAX_BATCH: 60,
  // AIS targets per request.
  AIS_CHUNK: 500,
  // DSC calls per request, and how much of the disk their queue may use.
  EVENTS_PER_REQUEST: 100,
  EVENT_QUEUE_BYTES: 1024 * 1024,
  EVENT_SEGMENT_BYTES: 32 * 1024,

  // Timestamps outside these bounds are not a time to log anything at.
  CLOCK_FLOOR_MS: Date.UTC(2024, 0, 1),
  CLOCK_CEILING_MS: Date.UTC(2100, 0, 1),

  // The sample journal: how much of the disk it may use at most, and where
  // the free space cannot be told.
  JOURNAL_MAX_BYTES: 256 * 1024 * 1024,
  JOURNAL_UNMEASURED_BYTES: 32 * 1024 * 1024,
  JOURNAL_SEGMENT_BYTES: 256 * 1024,
});
