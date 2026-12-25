/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The Collector ID option (`uuid`, as earlier versions named it). A valid
 * ID entered in it becomes a pairing, written to link.json:
 *
 *   - Unpaired, or paired from the options with another ID: the ID becomes
 *     the pairing, in place of the one there was.
 *   - Paired from the app: another ID is not used, and that is reported.
 *
 * So is something that is not a Collector ID. While the plugin is
 * paired, the option shows the pairing's ID, whatever was entered: the owner
 * can check it, and version 5 finds it if it is installed again. Unpairing
 * empties it, as an ID left in it would pair the plugin again at its next
 * start.
 */

'use strict';

const { normalizeCollectorId, isValidCollectorId, sameCollectorId, redactCollectorId } = require('../collector-id');
const { newLink } = require('./link-file');
const { saveOptions } = require('./unpair-option');

// The option in the plugin's settings schema.
const COLLECTOR_ID_OPTION = Object.freeze({
  type: 'string',
  title: 'Collector ID (optional)',
  description: 'From saillogger.com, Settings › Boat. If you pair the plugin from the Anchor Alarm App instead, this is filled in for you. '
    + 'To stop using it, tick Unpair from Saillogger: emptying this field does not unpair the plugin.',
});

// The status once something else is entered.
const INVALID_OPTION = 'The Collector ID entered does not look like one: copy it again from Settings › Boat on saillogger.com.';

// The status once another ID is entered on a plugin paired from the app.
const UNUSED_OPTION = 'The Collector ID entered is not used, as the plugin is paired from the Anchor Alarm App. '
  + 'To use it, tick Unpair from Saillogger and save, then reload the page and enter it again.';

/** The options with `collectorId` in the option, or nothing in it for null: saved if that changes them; a failure is logged. */
function showCollectorId(options, collectorId, app, log) {
  const { uuid, ...rest } = options;
  if (uuid === (collectorId || undefined)) return options;
  const shown = collectorId ? { ...rest, uuid: collectorId } : rest;
  saveOptions(app, shown, (err) => {
    if (err) log(`the Collector ID could not be ${collectorId ? 'shown in' : 'cleared from'} the settings (${err.message})`);
  });
  return shown;
}

/**
 * Applies the option to what link.json holds (`read`: { link } or { error }).
 * Returns the pairing in effect: { link, error, unsaved, optionError }, where
 * `unsaved` is why a new pairing is not on disk, and `optionError` the status
 * when what the option holds is not used: it is not a Collector ID, or the
 * plugin is paired from the app. `replacing(link)` is called before another
 * ID takes the place of `link`'s.
 */
function importCollectorIdOption({ options, read, linkFile, replacing = () => {}, log = () => {} }) {
  const current = { link: read.link || null, error: read.error || null, unsaved: null, optionError: null };
  const id = normalizeCollectorId(options && options.uuid);
  if (!id || current.error) return current;
  const paired = current.link;
  if (paired && sameCollectorId(paired.collectorId, id)) return current;
  if (!isValidCollectorId(id)) return { ...current, optionError: INVALID_OPTION };
  if (paired && paired.source === 'app') {
    log('the Collector ID in the settings is not used: the plugin is paired from the app');
    return { ...current, optionError: UNUSED_OPTION };
  }
  const link = newLink({ source: 'legacy', collectorId: id, anchorOnly: false, label: null });
  if (paired) {
    log(`the Collector ID ${redactCollectorId(id)} from the settings replaces ${redactCollectorId(paired.collectorId)}`);
    replacing(paired);
  }
  try {
    linkFile.write(link);
  } catch (err) {
    log(`the Collector ID ${redactCollectorId(id)} could not be stored (${err.code || err.message}); it stays in the settings`);
    return { ...current, link, unsaved: err };
  }
  if (!paired) log(`the Collector ID ${redactCollectorId(id)} from the settings is stored`);
  return { ...current, link };
}

module.exports = { importCollectorIdOption, showCollectorId, COLLECTOR_ID_OPTION, INVALID_OPTION, UNUSED_OPTION };
