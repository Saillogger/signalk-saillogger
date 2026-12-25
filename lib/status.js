/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The line the Signal K admin shows for the plugin: whether it is paired
 * with Saillogger, what it is doing, and what the owner can do about it when
 * something is wrong. It never shows the Collector ID.
 */

'use strict';

const { LinkState } = require('./uplink/policy');

const PairingState = Object.freeze({
  UNPAIRED: 'unpaired',
  PAIRING: 'pairing', // a pairing window is open
  PAIRED: 'paired',
  UNREADABLE: 'unreadable', // link.json cannot be read
});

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

function capitalized(text) {
  return `${text[0].toUpperCase()}${text.slice(1)}`;
}

// The anchor watch's faults, as the line tells them; the first makes it an error.
const ANCHOR_FAULTS = Object.freeze({
  recovery_needed: 'The anchor watch saved on this device could not be read, so no anchor is being watched.',
  unsaved: 'The anchor watch cannot be saved to disk, so a restart of Signal K would lose it.',
});
const ANCHOR_ERRORS = new Set(['recovery_needed']);
const ANCHOR_STATES = Object.freeze({
  acquiring: 'acquiring the boat\'s position',
  holding: 'holding',
  dragging: 'dragging',
  position_lost: 'no position from the GPS',
});

// Saillogger takes no samples: the Collector ID is refused or unknown, or the subscription paused or ended.
const REFUSED = new Set([LinkState.UNAUTHORIZED, LinkState.UNKNOWN_COLLECTOR, LinkState.INACTIVE]);

/** The anchor watch's part of the line: { text, error }. */
function describeAnchor(a, gpsSource) {
  if (!a) return { text: '', error: false };
  const parts = [];
  const only = gpsSource && a.state === 'position_lost' ? ` source in the settings, ${gpsSource}` : '';
  if (a.armed) parts.push(`Anchor watch: ${ANCHOR_STATES[a.state] || a.state}${only}.`);
  const faults = Array.isArray(a.faults) ? a.faults : [];
  for (const fault of faults) if (ANCHOR_FAULTS[fault]) parts.push(ANCHOR_FAULTS[fault]);
  return { text: parts.join(' '), error: faults.some((f) => ANCHOR_ERRORS.has(f)) };
}

/**
 * A paired plugin's line, after `head`: { error, status }, exactly one set.
 *
 * @param {object} s  a snapshot: link, lastStatus, nextTelemetryInMs,
 *   lastUploadAgoMs, waiting, evicted, rejected, rejectedWhy, positionAgoMs, clockSet,
 *   clockCorrectionMs, testServer, storage ({ degraded, inMemory, error }),
 *   anchorOnly, anchor ({ armed, state, faults }, or null), gpsSource (the
 *   one in the settings, or null)
 * @param {string} head  the pairing, first
 */
function describeStatus(s, head) {
  const line = describeUplink(s, head);
  const anchor = describeAnchor(s.anchor, s.gpsSource);
  if (!anchor.text) return line;
  const text = `${line.error || line.status} ${anchor.text}`;
  return line.error || anchor.error ? { error: text } : { status: text };
}

function describeUplink(s, head) {
  const logging = !s.anchorOnly;
  const waiting = logging && s.waiting > 0 ? `${plural(s.waiting, 'sample')} waiting on this device` : '';
  const extras = [];
  if (!s.clockSet) extras.push('The system clock is not set, so nothing is logged until it is (a GPS time sets it).');
  else if (s.clockCorrectionMs) extras.push(`The system clock is ${Math.round(Math.abs(s.clockCorrectionMs) / 60000)} min off the GPS's or Saillogger's time, which is used instead.`);
  if (logging && s.storage && s.storage.degraded) {
    const held = s.storage.inMemory > 0 ? `${plural(s.storage.inMemory, 'sample')} kept in memory until sent` : 'samples are kept in memory until sent';
    extras.push(`Samples cannot be written to disk (${s.storage.error}): ${held}, and lost if Signal K restarts.`);
  }
  if (logging && s.evicted > 0) extras.push(`${plural(s.evicted, 'old sample')} dropped for room.`);
  if (logging && s.rejected > 0) extras.push(`${plural(s.rejected, 'sample')} refused by Saillogger${s.rejectedWhy ? ` (${s.rejectedWhy})` : ''}.`);
  if (s.testServer) extras.push(`Test server: ${s.testServer}.`);
  const tail = extras.length ? ` ${extras.join(' ')}` : '';

  switch (s.link) {
    case LinkState.UNAUTHORIZED:
      return { error: `${head}. Saillogger did not accept the Collector ID (HTTP 401): checking again ${inTime(s.nextTelemetryInMs)}.${tail}` };
    case LinkState.UNKNOWN_COLLECTOR:
      return { error: `${head}. Saillogger does not know the Collector ID (HTTP 404): checking again ${inTime(s.nextTelemetryInMs)}.${tail}` };
    case LinkState.INACTIVE:
      return {
        status: `${head}. The boat's Saillogger subscription is paused or has ended (HTTP 403): ${waiting || 'nothing waiting'}, checking again ${inTime(s.nextTelemetryInMs)}.${tail}`,
      };
    case LinkState.RETRYING:
      return {
        status: `${head}. Cannot reach Saillogger (${s.lastStatus ? `HTTP ${s.lastStatus}` : 'no answer'}): ${waiting || 'nothing waiting'}, trying again ${inTime(s.nextTelemetryInMs)}.${tail}`,
      };
    case LinkState.OK: {
      const parts = [`${head}.`];
      if (logging && s.lastUploadAgoMs !== null && s.lastUploadAgoMs !== undefined) parts.push(`Last upload ${ago(s.lastUploadAgoMs)}.`);
      if (waiting) parts.push(`${capitalized(waiting)}.`);
      if (s.positionAgoMs === null || s.positionAgoMs > 3 * 60 * 1000) {
        const from = s.gpsSource ? ` from the GPS source in the settings, ${s.gpsSource}` : '';
        if (logging) parts.push(`No GPS position${from}: keeping the boat online without logging.`);
        else if (from) parts.push(`No GPS position${from}.`);
      }
      return { status: `${parts.join(' ')}${tail}` };
    }
    default:
      return { status: `${head}. Connecting to Saillogger…${waiting ? ` ${capitalized(waiting)}.` : ''}${tail}` };
  }
}

/**
 * The plugin's line: { error, status }, exactly one set.
 *
 * @param {object} p
 *   pairing      a PairingState
 *   label        the boat's label, when paired, or null
 *   anchorOnly   when paired
 *   session      the paired run's snapshot (describeStatus)
 *   linkFile, linkError   where link.json is, and why it cannot be read
 *   unsaved      why the pairing is not on disk, or null
 *   unsavedClaim why a claim from the app could not be written to
 *                disk, so the plugin is not paired, or null: an error while
 *                unpaired, a note while paired (paired again)
 *   keyError     why the device key could not be saved, or null: a note
 *                while paired
 *   appNeeds     what the Anchor Alarm App needs that this device lacks, or
 *                null: said while unpaired
 *   optionError  what is wrong with the plugin's options, or null: an error
 *                while unpaired, a note while paired
 *   unpairError  why "Unpair from Saillogger" could not be done, or null:
 *                an error while unpaired, a note on any other line
 *   failure      why the paired run could not start, or null
 *   portInUse    the local API's port, when another program holds it: an
 *                error while unpaired, a note while paired
 *   unannounced  whether the plugin cannot announce itself on the network
 *                (mDNS): a note while unpaired or pairing
 *   testServer   the API's host when it is not Saillogger's
 *   watchEnded   whether an armed anchor watch ended with the pairing: an
 *                error until the plugin is paired again, and while paired, as
 *                with another Collector ID, until an anchor is watched
 */
function describePlugin(p) {
  const line = describePairing(p);
  const paired = p.pairing === PairingState.PAIRED;
  if (!p.watchEnded || (paired && p.session && p.session.anchor && p.session.anchor.armed)) return line;
  const ended = paired ? 'The anchor watch ended, so no anchor is being watched.' : 'The anchor watch ended with the pairing.';
  return { error: `${ended} ${line.error || line.status}` };
}

function describePairing(p) {
  const test = p.testServer ? ` Test server: ${p.testServer}.` : '';
  const unpair = p.unpairError ? ` ${p.unpairError}` : '';
  if (p.pairing === PairingState.UNREADABLE) {
    return { error: `The pairing with Saillogger could not be read from ${p.linkFile} (${p.linkError}), so nothing is sent.${unpair}${test}` };
  }
  if (p.pairing === PairingState.PAIRED && p.failure) return { error: `Saillogger could not start: ${p.failure}${unpair ? `.${unpair}` : ''}` };
  if (p.pairing === PairingState.PAIRED) {
    const logging = p.anchorOnly ? 'anchor-only, not logging' : REFUSED.has(p.session && p.session.link) ? 'not logging' : 'logging';
    const head = `Paired with Saillogger${p.label ? `: ${p.label}` : ''} · ${logging}`;
    const line = describeStatus({ ...p.session, anchorOnly: p.anchorOnly }, head);
    const after = `${p.unsaved ? ` The pairing could not be written to disk (${p.unsaved}).` : ''}` +
      `${p.unsavedClaim ? ` The pairing again from the Anchor Alarm App could not be written to disk (${p.unsavedClaim}).` : ''}` +
      `${p.keyError ? ` The device key could not be saved (${p.keyError}), so the Anchor Alarm App cannot connect to this device.` : ''}` +
      `${p.optionError ? ` ${p.optionError}` : ''}${unpair}${p.portInUse ? ` Port ${p.portInUse} is in use by another program.` : ''}`;
    return line.error ? { error: `${line.error}${after}` } : { status: `${line.status}${after}` };
  }
  const port = p.portInUse ? ` Port ${p.portInUse} is in use by another program, so the Anchor Alarm App cannot reach this device.` : '';
  const unannounced = p.unannounced && !p.portInUse
    ? ' The plugin cannot announce itself on the network, so the Anchor Alarm App cannot find it.'
    : '';
  const options = [p.optionError, p.unpairError].filter(Boolean).join(' ');
  if (p.unsavedClaim) {
    const option = options ? ` ${options}` : '';
    return { error: `The pairing from the Anchor Alarm App could not be written to disk (${p.unsavedClaim}), so the plugin is not paired.${option}${port}${unannounced}${test}` };
  }
  if (options) return { error: `${options}${port}${unannounced}${test}` };
  const text = p.pairing === PairingState.PAIRING
    ? 'Pairing with Saillogger…'
    : `Not paired with Saillogger. Enter your boat's Collector ID in the plugin's settings${p.appNeeds
      ? `. The Anchor Alarm App needs ${p.appNeeds} on this device.`
      : ', or pair it from the Anchor Alarm App on the boat\'s network.'}`;
  return port ? { error: `${text}${port}${test}` } : { status: `${text}${unannounced}${test}` };
}

module.exports = { describeStatus, describePlugin, PairingState, ago, inTime };
