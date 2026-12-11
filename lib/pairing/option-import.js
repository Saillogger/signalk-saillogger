/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The Collector ID option (`uuid`, as earlier versions named it). A valid
 * ID in the plugin's options becomes a pairing: it is written to link.json,
 * and once it is on disk, removed from the saved options.
 *
 *   - Unpaired, or paired from the options with another ID: the ID becomes
 *     the pairing, replacing the one there was, whose data is removed first.
 *     A replacement whose old data cannot all be removed, or that cannot be
 *     stored, leaves the plugin unpaired, and the ID in the option. Something
 *     that is not a Collector ID stays in the option, and is reported.
 *   - Paired from the options with the same ID: the option is cleared.
 *   - Paired from the Saillogger app: the option is not used, and cleared.
 */

'use strict';

const { normalizeCollectorId, isValidCollectorId, redactCollectorId } = require('../collector-id');
const { newLink } = require('./link-file');

// The option in the plugin's settings schema.
const COLLECTOR_ID_OPTION = Object.freeze({
  type: 'string',
  title: 'Collector ID (optional)',
  description: 'From saillogger.com, Settings › Boat. The plugin stores it, then clears this field.',
});

// The status while the option holds something else.
const INVALID_OPTION = 'The Collector ID entered does not look like one: copy it again from Settings › Boat on saillogger.com.';

// The status while a Collector ID that replaces a pairing cannot be stored.
const unstoredOption = (code) => `The Collector ID entered could not be stored (${code}), so nothing is sent: `
  + 'it stays in the settings, and is tried again when the plugin restarts.';

/** Whether the option holds anything, whitespace included. */
function holdsOption(options) {
  const value = options ? options.uuid : undefined;
  return value !== undefined && value !== null && value !== '';
}

/** The options without the Collector ID, saved; failures are logged. Returns them. */
function clearOption(options, app, log) {
  const { uuid, ...rest } = options;
  if (typeof app.savePluginOptions !== 'function') return rest;
  try {
    app.savePluginOptions(rest, (err) => {
      if (err) log(`the Collector ID could not be cleared from the settings (${err.message})`);
    });
  } catch (err) {
    log(`the Collector ID could not be cleared from the settings (${err.message})`);
  }
  return rest;
}

/** The pairing in effect when a replacement cannot be stored, for `code`: none; the option stays. */
function unstored(current, code) {
  return { ...current, link: null, optionError: unstoredOption(code) };
}

/** Whether two Collector IDs are the same one. */
function sameId(a, b) {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Applies the option to what link.json holds (`read`: { link } or { error }).
 * Returns the pairing in effect: { link, error, unsaved, optionError }, where
 * `unsaved` is why a new pairing is not on disk, and `optionError` the status
 * while the option holds something that is not a Collector ID, or one that
 * could not be stored in place of the pairing there was. `removeData`
 * removes the data of the pairing being replaced, and returns the code of
 * what could not be removed, or null.
 */
function importCollectorIdOption({ options, read, linkFile, app, removeData = () => null, log = () => {} }) {
  const current = { link: read.link || null, error: read.error || null, unsaved: null, optionError: null };
  const id = normalizeCollectorId(options && options.uuid);
  if (!id || current.error) return current;
  const paired = current.link;
  if (paired && (paired.source === 'app' || sameId(paired.collectorId, id))) {
    if (paired.source === 'app') log('the Collector ID in the settings is not used: the plugin is paired from the Saillogger app');
    clearOption(options, app, log);
    return current;
  }
  if (!isValidCollectorId(id)) return { ...current, optionError: INVALID_OPTION };
  const link = newLink({ source: 'legacy', collectorId: id, anchorOnly: false, label: null });
  if (paired) {
    log(`the Collector ID ${redactCollectorId(id)} from the settings replaces ${redactCollectorId(paired.collectorId)}`);
    const failed = removeData();
    if (failed) {
      log(`the Collector ID ${redactCollectorId(id)} is not stored: the old pairing's data could not all be removed (${failed}); it stays in the settings`);
      return unstored(current, failed);
    }
  }
  try {
    linkFile.write(link);
  } catch (err) {
    const code = err.code || err.message;
    log(`the Collector ID ${redactCollectorId(id)} could not be stored (${code}); it stays in the settings`);
    if (paired) return unstored(current, code);
    return { ...current, link, unsaved: err };
  }
  if (!paired) log(`the Collector ID ${redactCollectorId(id)} from the settings is stored`);
  clearOption(options, app, log);
  return { ...current, link };
}

module.exports = { importCollectorIdOption, holdsOption, clearOption, COLLECTOR_ID_OPTION, INVALID_OPTION };
