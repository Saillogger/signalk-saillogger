'use strict';

/*
 * The line the Signal K admin shows for the plugin.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { describePlugin, PairingState } = require('../lib/status');
const { LinkState } = require('../lib/uplink/policy');

const OK = {
  link: LinkState.OK, lastStatus: 204, nextTelemetryInMs: 60000, lastUploadAgoMs: 1000, waiting: 0, evicted: 0,
  positionAgoMs: 0, clockSet: true, clockCorrectionMs: 0, testServer: null, storage: { degraded: false },
};

function line(fields) {
  return describePlugin({
    pairing: PairingState.PAIRED, label: 'Test Boat', anchorOnly: false, session: OK, linkFile: '/data/link.json',
    linkError: null, unsaved: null, optionError: null, failure: null, portInUse: null, testServer: null, ...fields,
  });
}

test('unpaired, and while a window is open', () => {
  assert.deepEqual(line({ pairing: PairingState.UNPAIRED, label: null }),
    { status: 'Not paired with Saillogger. Enter your boat\'s Collector ID in the plugin\'s settings, or pair it from the Anchor Alarm App on the boat\'s network.' });
  assert.deepEqual(line({ pairing: PairingState.PAIRING, label: null }), { status: 'Pairing with Saillogger…' });
  assert.deepEqual(line({ pairing: PairingState.UNPAIRED, label: null, testServer: '127.0.0.1:8080' }),
    { status: 'Not paired with Saillogger. Enter your boat\'s Collector ID in the plugin\'s settings, or pair it from the Anchor Alarm App on the boat\'s network. Test server: 127.0.0.1:8080.' });
});

test('paired: the boat\'s label, and whether it logs', () => {
  assert.deepEqual(line({}), { status: 'Paired with Saillogger: Test Boat · logging. Last upload just now.' });
  assert.deepEqual(line({ label: null }), { status: 'Paired with Saillogger · logging. Last upload just now.' });
  assert.deepEqual(line({ anchorOnly: true }), { status: 'Paired with Saillogger: Test Boat · anchor-only, not logging.' });
});

test('a system clock that is off is said, either way, and which time is used instead', () => {
  for (const hours of [3, -3]) {
    assert.deepEqual(line({ session: { ...OK, clockCorrectionMs: hours * 3600 * 1000 } }),
      { status: 'Paired with Saillogger: Test Boat · logging. Last upload just now. The system clock is 180 min off the GPS\'s or Saillogger\'s time, which is used instead.' });
  }
});

test('anchor-only, the line says nothing of uploads, samples or the GPS', () => {
  const session = { ...OK, waiting: 3, evicted: 2, positionAgoMs: null, storage: { degraded: true, inMemory: 3, error: 'EACCES' } };
  assert.match(line({ session }).status, /Last upload just now.*3 samples waiting.*No GPS position.*cannot be written to disk.*2 old samples dropped/);
  assert.deepEqual(line({ session, anchorOnly: true }), { status: 'Paired with Saillogger: Test Boat · anchor-only, not logging.' });
  assert.deepEqual(line({ session: { ...session, lastUploadAgoMs: 3 * 3600 * 1000 }, anchorOnly: true }),
    { status: 'Paired with Saillogger: Test Boat · anchor-only, not logging.' });
  const retrying = { ...session, link: LinkState.RETRYING, lastStatus: 503 };
  assert.deepEqual(line({ session: retrying, anchorOnly: true }), {
    status: 'Paired with Saillogger: Test Boat · anchor-only, not logging. Cannot reach Saillogger (HTTP 503): nothing waiting, trying again in 1 min.',
  });
});

test('without a position, the line names the GPS source in the settings, if there is one', () => {
  const session = { ...OK, positionAgoMs: null, anchor: { armed: true, state: 'position_lost', faults: [] } };
  assert.match(line({ session }).status, /No GPS position: keeping.*Anchor watch: no position from the GPS\.$/);
  assert.match(line({ session: { ...session, gpsSource: 'can0.3' } }).status,
    /No GPS position from the GPS source in the settings, can0\.3: keeping.*Anchor watch: no position from the GPS source in the settings, can0\.3\.$/);
  const only = { ...OK, positionAgoMs: null, gpsSource: 'can0.3' };
  assert.deepEqual(line({ session: only, anchorOnly: true }), {
    status: 'Paired with Saillogger: Test Boat · anchor-only, not logging. No GPS position from the GPS source in the settings, can0.3.',
  });
  const holding = { ...OK, gpsSource: 'can0.3', anchor: { armed: true, state: 'holding', faults: [] } };
  assert.deepEqual(line({ session: holding }),
    { status: 'Paired with Saillogger: Test Boat · logging. Last upload just now. Anchor watch: holding.' });
});

test('Saillogger refusing the Collector ID is an error, after the pairing', () => {
  assert.deepEqual(line({ session: { ...OK, link: LinkState.UNAUTHORIZED } }),
    { error: 'Paired with Saillogger: Test Boat · not logging. Saillogger did not accept the Collector ID (HTTP 401): checking again in 1 min.' });
  assert.deepEqual(line({ session: { ...OK, link: LinkState.UNKNOWN_COLLECTOR } }),
    { error: 'Paired with Saillogger: Test Boat · not logging. Saillogger does not know the Collector ID (HTTP 404): checking again in 1 min.' });
});

test('a subscription paused or ended: not logging, and what waits', () => {
  assert.deepEqual(line({ session: { ...OK, link: LinkState.INACTIVE, waiting: 12, nextTelemetryInMs: 300000 } }), {
    status: 'Paired with Saillogger: Test Boat · not logging. The boat\'s Saillogger subscription is paused or has ended (HTTP 403): '
      + '12 samples waiting on this device, checking again in 5 min.',
  });
});

test('samples Saillogger refused are said, with its reason when it gives one', () => {
  const session = { ...OK, rejected: 12, rejectedWhy: 'timestamp in the future' };
  const said = 'Paired with Saillogger: Test Boat · logging. Last upload just now. 12 samples refused by Saillogger';
  assert.deepEqual(line({ session }), { status: `${said} (timestamp in the future).` });
  assert.deepEqual(line({ session: { ...session, rejectedWhy: '' } }), { status: `${said}.` });
  assert.deepEqual(line({ session, anchorOnly: true }), { status: 'Paired with Saillogger: Test Boat · anchor-only, not logging.' });
});

test('a claim from the app that could not be written to disk is an error while unpaired', () => {
  const unpaired = { pairing: PairingState.UNPAIRED, label: null, unsavedClaim: 'EACCES' };
  assert.deepEqual(line(unpaired), { error: 'The pairing from the Anchor Alarm App could not be written to disk (EACCES), so the plugin is not paired.' });
  assert.deepEqual(line({ ...unpaired, optionError: 'Not an ID.', portInUse: 27853, testServer: '127.0.0.1:8080' }), {
    error: 'The pairing from the Anchor Alarm App could not be written to disk (EACCES), so the plugin is not paired. Not an ID. '
      + 'Port 27853 is in use by another program, so the Anchor Alarm App cannot reach this device. Test server: 127.0.0.1:8080.',
  });
});

test('a link.json that cannot be read, or a run that could not start, is an error', () => {
  assert.deepEqual(line({ pairing: PairingState.UNREADABLE, label: null, linkError: 'EINVAL' }),
    { error: 'The pairing with Saillogger could not be read from /data/link.json (EINVAL), so nothing is sent.' });
  assert.deepEqual(line({ failure: 'no disk' }), { error: 'Saillogger could not start: no disk' });
});

test('a pairing not on disk is said; a port held by another program is a note while paired, an error while not', () => {
  assert.deepEqual(line({ unsaved: 'EACCES' }),
    { status: 'Paired with Saillogger: Test Boat · logging. Last upload just now. The pairing could not be written to disk (EACCES).' });
  assert.deepEqual(line({ portInUse: 27853 }),
    { status: 'Paired with Saillogger: Test Boat · logging. Last upload just now. Port 27853 is in use by another program.' });
  assert.deepEqual(line({ portInUse: 27853, session: { ...OK, link: LinkState.UNAUTHORIZED } }), {
    error: 'Paired with Saillogger: Test Boat · not logging. Saillogger did not accept the Collector ID (HTTP 401): checking again in 1 min. ' +
      'Port 27853 is in use by another program.',
  });
  const held = ' Port 27853 is in use by another program, so the Anchor Alarm App cannot reach this device.';
  assert.deepEqual(line({ pairing: PairingState.UNPAIRED, label: null, portInUse: 27853 }),
    { error: `Not paired with Saillogger. Enter your boat's Collector ID in the plugin's settings, or pair it from the Anchor Alarm App on the boat's network.${held}` });
  assert.deepEqual(line({ pairing: PairingState.PAIRING, label: null, portInUse: 27853 }), { error: `Pairing with Saillogger…${held}` });
});

test('unpaired where the app cannot connect, on an old Node.js, only the Collector ID is named', () => {
  assert.deepEqual(line({ pairing: PairingState.UNPAIRED, label: null, appNeeds: 'Node.js 16 or later' }),
    { status: 'Not paired with Saillogger. Enter your boat\'s Collector ID in the plugin\'s settings. The Anchor Alarm App needs Node.js 16 or later on this device.' });
});

test('a Collector ID option that is not one is an error while unpaired, and a note while paired', () => {
  assert.deepEqual(line({ pairing: PairingState.UNPAIRED, label: null, optionError: 'Not an ID.' }), { error: 'Not an ID.' });
  assert.deepEqual(line({ label: null, optionError: 'Not an ID.' }), { status: 'Paired with Saillogger · logging. Last upload just now. Not an ID.' });
});

test('"Unpair from Saillogger" not done is an error while unpaired, and a note while paired or while link.json cannot be read', () => {
  const note = 'Could not unpair from Saillogger: the plugin\'s settings could not be saved (EROFS). It tries again when the plugin restarts.';
  assert.deepEqual(line({ pairing: PairingState.UNPAIRED, label: null, unpairError: note }), { error: note });
  assert.deepEqual(line({ pairing: PairingState.PAIRING, label: null, unpairError: note }), { error: note });
  assert.deepEqual(line({ unpairError: note }), { status: `Paired with Saillogger: Test Boat · logging. Last upload just now. ${note}` });
  assert.deepEqual(line({ unpairError: note, session: { ...OK, link: LinkState.UNAUTHORIZED } }), {
    error: `Paired with Saillogger: Test Boat · not logging. Saillogger did not accept the Collector ID (HTTP 401): checking again in 1 min. ${note}`,
  });
  assert.deepEqual(line({ pairing: PairingState.UNREADABLE, label: null, linkError: 'EINVAL', unpairError: note }),
    { error: `The pairing with Saillogger could not be read from /data/link.json (EINVAL), so nothing is sent. ${note}` });
  assert.deepEqual(line({ pairing: PairingState.UNPAIRED, label: null, optionError: 'Not an ID.', unpairError: note, portInUse: 27853 }),
    { error: `Not an ID. ${note} Port 27853 is in use by another program, so the Anchor Alarm App cannot reach this device.` });
  assert.deepEqual(line({ pairing: PairingState.UNPAIRED, label: null, unsavedClaim: 'EACCES', unpairError: note }),
    { error: `The pairing from the Anchor Alarm App could not be written to disk (EACCES), so the plugin is not paired. ${note}` });
  assert.deepEqual(line({ failure: 'no disk', unpairError: note }), { error: `Saillogger could not start: no disk. ${note}` });
  assert.deepEqual(line({ failure: 'no disk' }), { error: 'Saillogger could not start: no disk' });
});

test('a plugin that cannot announce itself on the network says so while unpaired or pairing, and not once paired', () => {
  const note = ' The plugin cannot announce itself on the network, so the Anchor Alarm App cannot find it.';
  assert.deepEqual(line({ pairing: PairingState.UNPAIRED, label: null, unannounced: true }),
    { status: `Not paired with Saillogger. Enter your boat's Collector ID in the plugin's settings, or pair it from the Anchor Alarm App on the boat's network.${note}` });
  assert.deepEqual(line({ pairing: PairingState.PAIRING, label: null, unannounced: true, testServer: '127.0.0.1:8080' }),
    { status: `Pairing with Saillogger…${note} Test server: 127.0.0.1:8080.` });
  assert.deepEqual(line({ pairing: PairingState.UNPAIRED, label: null, unannounced: true, optionError: 'Not an ID.' }),
    { error: `Not an ID.${note}` });
  assert.deepEqual(line({ unannounced: true }), line({}));
  assert.deepEqual(line({ pairing: PairingState.UNREADABLE, label: null, linkError: 'EINVAL', unannounced: true }),
    line({ pairing: PairingState.UNREADABLE, label: null, linkError: 'EINVAL' }));
  // A held port says the app cannot reach the device at all.
  assert.deepEqual(line({ pairing: PairingState.UNPAIRED, label: null, unannounced: true, portInUse: 27853 }),
    line({ pairing: PairingState.UNPAIRED, label: null, portInUse: 27853 }));
});

test('the anchor watch: its state while armed, and its faults; the one that leaves no anchor watched is an error', () => {
  const anchor = (fields) => ({ ...OK, anchor: { armed: false, state: 'disarmed', faults: [], ...fields } });
  assert.deepEqual(line({ session: anchor({}) }), line({}), 'not armed: nothing');
  assert.deepEqual(line({ session: anchor({ armed: true, state: 'dragging' }) }),
    { status: 'Paired with Saillogger: Test Boat · logging. Last upload just now. Anchor watch: dragging.' });
  assert.deepEqual(line({ anchorOnly: true, session: anchor({ armed: true, state: 'holding' }) }),
    { status: 'Paired with Saillogger: Test Boat · anchor-only, not logging. Anchor watch: holding.' });
  assert.deepEqual(line({ session: anchor({ armed: true, state: 'position_lost', faults: ['unsaved'] }) }), {
    status: 'Paired with Saillogger: Test Boat · logging. Last upload just now. Anchor watch: no position from the GPS. '
      + 'The anchor watch cannot be saved to disk, so a restart of Signal K would lose it.',
  });
  assert.deepEqual(line({ session: anchor({ faults: ['recovery_needed'] }) }), {
    error: 'Paired with Saillogger: Test Boat · logging. Last upload just now. The anchor watch saved on this device could not be read, so no anchor is being watched.',
  });
  const refused = line({ session: { ...anchor({ armed: true, state: 'holding' }), link: LinkState.UNAUTHORIZED } });
  assert.match(refused.error, /HTTP 401.*Anchor watch: holding\.$/);
});

test('an anchor watch that ended with the pairing is an error until the plugin is paired again', () => {
  assert.deepEqual(line({ pairing: PairingState.UNPAIRED, label: null, watchEnded: true }), {
    error: 'The anchor watch ended with the pairing. Not paired with Saillogger. Enter your boat\'s Collector ID in the plugin\'s settings, or pair it from the Anchor Alarm App on the boat\'s network.',
  });
  assert.deepEqual(line({ pairing: PairingState.PAIRING, label: null, watchEnded: true }),
    { error: 'The anchor watch ended with the pairing. Pairing with Saillogger…' });
  // Another Collector ID in the old one's place: paired.
  assert.deepEqual(line({ watchEnded: true }),
    { error: 'The anchor watch ended, so no anchor is being watched. Paired with Saillogger: Test Boat · logging. Last upload just now.' });
  const session = { ...OK, anchor: { armed: true, state: 'holding', faults: [] } };
  assert.deepEqual(line({ watchEnded: true, session }), line({ session }));
});
