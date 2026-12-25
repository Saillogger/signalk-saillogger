/*
 * Copyright 2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * The "Unpair from Saillogger" option (`unpair`). Ticked, it unpairs the
 * plugin when it starts: the options are saved first without it and without
 * a Collector ID, and once they are, the data the plugin kept and the pairing
 * are removed. A Collector ID saved with the box ticked is never used: it is
 * the one being unpaired, or an old page that still shows it was saved again.
 */

'use strict';

// The option in the plugin's settings schema.
const UNPAIR_OPTION = Object.freeze({
  type: 'boolean',
  title: 'Unpair from Saillogger',
  description: 'Forgets the pairing with Saillogger, the Collector ID and the data not sent yet, so the plugin can be paired again. '
    + 'The plugin clears this box once done; if it still shows ticked, reload the page before you save again.',
});

/** Whether the options ask to unpair: only `unpair: true` does. */
function asksToUnpair(options) {
  return Boolean(options) && options.unpair === true;
}

/** The options once unpaired: without it, and without a Collector ID. */
function unpairedOptions(options) {
  const { unpair, uuid, ...rest } = options;
  return rest;
}

/**
 * Saves `options` as the plugin's, and calls `done(err)` once, when Signal K
 * has answered: before returning when it answers at once. A throw, whatever
 * is thrown, or a Signal K without savePluginOptions, is a failure.
 */
function saveOptions(app, options, done) {
  let answer = null;
  let later = false;
  const answered = (err) => {
    if (answer) return;
    answer = { err: err || null };
    if (later) done(answer.err);
  };
  try {
    if (typeof app.savePluginOptions !== 'function') throw new Error('not supported by this Signal K');
    app.savePluginOptions(options, answered);
  } catch (err) {
    answered(err || new Error('savePluginOptions failed'));
  }
  if (answer) done(answer.err);
  else later = true;
}

// The status while the options cannot be saved without it, for `code`.
const unsavedUnpair = (code) => `Could not unpair from Saillogger: the plugin's settings could not be saved (${code}). `
  + 'It tries again when the plugin restarts.';

// After a removal fails, the box is already cleared.
const RETRY = 'Tick Unpair from Saillogger again to retry.';

// The status while the data the plugin kept cannot all be removed, for `code`.
const undeletedData = (code) => `Could not unpair from Saillogger: the data the plugin kept for the boat could not all be removed (${code}). ${RETRY}`;

// The status while the pairing cannot be removed from `file`, for `code`.
const unremovedPairing = (file, code) => `Could not unpair from Saillogger: ${file} could not be removed (${code}). ${RETRY}`;

module.exports = { UNPAIR_OPTION, asksToUnpair, unpairedOptions, saveOptions, unsavedUnpair, undeletedData, unremovedPairing };
