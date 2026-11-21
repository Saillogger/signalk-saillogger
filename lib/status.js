/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The line the Signal K admin shows for the plugin: what it is doing, and
 * what the owner can do about it when something is wrong.
 */

'use strict';

const { LinkState } = require('./uplink/policy');

function ago(ms) {
  if (ms < 45 * 1000) return 'just now';
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

function inTime(ms) {
  if (ms < 60 * 1000) return 'in under a minute';
  const minutes = Math.round(ms / 60000);
  return minutes < 90 ? `in ${minutes} min` : `in ${Math.round(minutes / 60)} h`;
}

function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * { error, status }: exactly one is set.
 *
 * @param {object} s  a snapshot: link, lastStatus, nextTelemetryInMs,
 *   lastUploadAgoMs, waiting, evicted, positionAgoMs, clockSet,
 *   clockCorrectionMs, testServer, storage ({ degraded, inMemory, error })
 */
function describeStatus(s) {
  const waiting = s.waiting > 0 ? `${plural(s.waiting, 'sample')} waiting on this device` : '';
  const extras = [];
  if (!s.clockSet) extras.push('The system clock is not set, so nothing is logged until it is (a GPS time sets it).');
  else if (s.clockCorrectionMs) extras.push(`The system clock is ${Math.round(Math.abs(s.clockCorrectionMs) / 60000)} min off; using GPS time.`);
  if (s.storage && s.storage.degraded) {
    const held = s.storage.inMemory > 0 ? `${plural(s.storage.inMemory, 'sample')} kept in memory until sent` : 'samples are kept in memory until sent';
    extras.push(`Samples cannot be written to disk (${s.storage.error}): ${held}, and lost if Signal K restarts.`);
  }
  if (s.evicted > 0) extras.push(`${plural(s.evicted, 'old sample')} dropped for room.`);
  if (s.testServer) extras.push(`Test server: ${s.testServer}.`);
  const tail = extras.length ? ` ${extras.join(' ')}` : '';

  switch (s.link) {
    case LinkState.UNAUTHORIZED:
      return { error: `Saillogger did not accept the Collector ID (HTTP 401). Check it under Settings › Boat on saillogger.com.${tail}` };
    case LinkState.UNKNOWN_COLLECTOR:
      return { error: `Saillogger does not know this Collector ID (HTTP 404). Copy it again from Settings › Boat on saillogger.com.${tail}` };
    case LinkState.INACTIVE:
      return {
        status: `The boat's Saillogger subscription is paused or has ended (HTTP 403): ${waiting || 'nothing waiting'}, checking again ${inTime(s.nextTelemetryInMs)}.${tail}`,
      };
    case LinkState.RETRYING:
      return {
        status: `Cannot reach Saillogger (${s.lastStatus ? `HTTP ${s.lastStatus}` : 'no answer'}): ${waiting || 'nothing waiting'}, trying again ${inTime(s.nextTelemetryInMs)}.${tail}`,
      };
    case LinkState.OK: {
      const parts = ['Connected to Saillogger.'];
      if (s.lastUploadAgoMs !== null) parts.push(`Last upload ${ago(s.lastUploadAgoMs)}.`);
      if (waiting) parts.push(`${waiting[0].toUpperCase()}${waiting.slice(1)}.`);
      if (s.positionAgoMs === null || s.positionAgoMs > 3 * 60 * 1000) parts.push('No GPS position: keeping the boat online without logging.');
      return { status: `${parts.join(' ')}${tail}` };
    }
    default:
      return { status: `Connecting to Saillogger…${waiting ? ` ${waiting[0].toUpperCase()}${waiting.slice(1)}.` : ''}${tail}` };
  }
}

module.exports = { describeStatus, ago, inTime };
