'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { dscSentence, parseDsc, parseDse, refinePosition, normalizePgn129808 } = require('../lib/dsc/parsers');
const { DscReceiver, dscEvent, nineDigits, DSE_PAIRING_MS } = require('../lib/dsc/calls');
const { EventEmitter } = require('events');
const { controlledClock, FakeApp, BASE } = require('./helpers/fakes');
const { nmea } = require('./helpers/nmea');

const near = (a, b, tolerance = 1e-6) => Math.abs(a - b) < tolerance;

// ---- NMEA 0183 ----
// The fields as dscSentence() gives them: the header and checksum are gone,
// so parts[0] is the format specifier.

test('parseDsc: a distress alert with its position', () => {
  const c = parseDsc(['12', '2223334440', '12', '02', '00', '1301504030', '1423', '', '', '', 'E']);
  assert.equal(c.format, 'distressAlert');
  assert.equal(c.category, 'distress');
  assert.equal(c.mmsi, '222333444', 'the trailing zero (MMSI * 10) stripped');
  assert.equal(c.natureOfDistress, 'collision');
  assert.ok(near(c.position.latitude, 30.25));
  assert.ok(near(c.position.longitude, -40.5));
  assert.equal(c.utcTime, '14:23');
  assert.equal(c.expansion, true);
  assert.equal(c.relay, undefined);
});

test('parseDsc: a distress relay names the vessel in distress in fields 7 and 8', () => {
  const c = parseDsc(['16', '0022233300', '12', '12', '', '1301504030', '1423', '3334445550', '05', '', '']);
  assert.equal(c.format, 'allShips');
  assert.equal(c.category, 'distress');
  assert.equal(c.relay, true);
  assert.equal(c.natureOfDistress, 'sinking');
  assert.equal(c.distressedMmsi, '333444555');
  assert.equal(c.mmsi, '002223330', 'the relaying coast station, its leading zeros kept');
  assert.equal(parseDsc(['16', '0022233300', '12', '', '', '', '', '3334445550', '05', '', '']).relay, true, 'no telecommand: a relay still');
});

test('parseDsc: a distress acknowledgement (first telecommand 110) is no relay', () => {
  const c = parseDsc(['16', '0022233300', '12', '10', '', '1301504030', '1423', '3334445550', '05', '', '']);
  assert.equal(c.format, 'allShips');
  assert.equal(c.category, 'distress');
  assert.equal(c.relay, undefined);
  assert.equal(c.distressedMmsi, '333444555', 'the vessel whose alert it acknowledges');
  assert.equal(c.natureOfDistress, 'sinking');
});

test('parseDsc: a routine individual call proposes a working channel, and has no position', () => {
  const c = parseDsc(['20', '2223334440', '00', '06', '00', '000016', '', '', '', '', '']);
  assert.equal(c.format, 'individual');
  assert.equal(c.category, 'routine');
  assert.equal(c.workingChannel, '16');
  assert.equal(c.position, undefined);
  assert.equal(c.expansion, false);
  assert.equal(parseDsc(['20', '2223334440', '00', '06', '00', '900072', '', '', '', '', '']).workingChannel, '72');
  const pair = (value) => parseDsc(['20', '2223334440', '00', '06', '00', value, '', '', '', '', '']).workingChannel;
  assert.deepEqual(['900072900016', '262626900016', '000000900016', '262626262626'].map(pair), ['72', '16', '16', undefined], 'a pair: the first channel in it');
});

test('parseDsc: a call received names its caller, whatever the format', () => {
  const area = parseDsc(['02', '0022233300', '08', '00', '00', '000016', '', '', '', '', '']);
  assert.deepEqual([area.format, area.category, area.mmsi], ['area', 'safety', '002223330']);
});

test('parseDsc: "position not available" gives no position', () => {
  const c = parseDsc(['12', '2223334440', '12', '07', '00', '9999999999', '8888', '', '', '', '']);
  assert.equal(c.position, undefined);
  assert.equal(c.utcTime, undefined, '8888: time not available');
  assert.equal(c.natureOfDistress, 'undesignated');
});

test('parseDsc: a time that is not one is left out', () => {
  const time = (raw) => parseDsc(['12', '2223334440', '12', '07', '00', '1301504030', raw, '', '', '', '']).utcTime;
  assert.deepEqual(['0000', '2359', '2400', '1260', '123', 'ab12'].map(time), ['00:00', '23:59', undefined, undefined, undefined, undefined]);
});

test('parseDsc and parseDse: an address of all zeros is no MMSI', () => {
  assert.equal(parseDsc(['12', '0000000000', '12', '07', '00', '1301504030', '1423', '', '', '', '']).mmsi, undefined);
  assert.equal(parseDse(['1', '1', 'A', '0000000000', '00', '12345678']), null);
});

test('parseDsc: a nature code cannot reach a prototype key', () => {
  const c = parseDsc(['12', '2223334440', '12', '__proto__', '00', '1301504030', '1423', '', '', '', '']);
  assert.equal(c.natureOfDistress, 'undesignated');
  assert.equal(parseDsc(['12', '2223334440', '12', '11', '00', '', '', '', '', '', '']).natureOfDistress, 'code-11');
});

test('parseDsc: impossible coordinates from a garbled call are left out, the rest is kept', () => {
  const c = parseDsc(['12', '2223334440', '12', '07', '00', '0997800000', '1423', '', '', '', '']);
  assert.equal(c.position, undefined);
  assert.equal(c.category, 'distress');
});

test('parseDsc: a vessel\'s own alert does not read field 7 as the vessel in distress', () => {
  const c = parseDsc(['12', '2223334440', '12', '02', '00', '1301504030', '1423', '3334445550', '', '', '']);
  assert.equal(c.format, 'distressAlert');
  assert.equal(c.relay, undefined);
  assert.equal(c.distressedMmsi, undefined);
});

test('parseDsc: a distress alert without its category, and a call from a beacon', () => {
  const c = parseDsc(['12', '9721112220', '', '10', '00', '1301504030', '1423', '', '', '', '']);
  assert.equal(c.category, 'distress', 'format 112 implies it');
  assert.equal(c.natureOfDistress, 'mob');
  assert.equal(c.deviceBeacon, 'mob');
  assert.equal(parseDsc(['1']), null, 'nothing usable');
});

test('parseDse and refinePosition: a whole-minute position refined', () => {
  const ext = parseDse(['1', '1', 'A', '2223334440', '00', '12345678']);
  assert.equal(ext.mmsi, '222333444');
  assert.ok(near(ext.latMinuteFraction, 0.1234, 1e-9));
  assert.ok(near(ext.lonMinuteFraction, 0.5678, 1e-9));
  const refined = refinePosition({ latitude: 30.25, longitude: -40.5 }, ext);
  assert.ok(near(refined.latitude, 30.25 + 0.1234 / 60));
  assert.ok(near(refined.longitude, -(40.5 + 0.5678 / 60)), 'westward, as the call');
});

test('parseDse: groups of several sentences are left alone', () => {
  assert.equal(parseDse(['1', '2', 'A', '2223334440', '00', '12345678']), null);
  assert.equal(parseDse(['1', '1', 'A', '2223334440', '01', '12345678']), null, 'no enhanced position in it');
});

test('refinePosition keeps a coordinate of -0 in its hemisphere', () => {
  // 0°00' W parses as -0: refined westward, it must stay west.
  const refined = refinePosition({ latitude: 50, longitude: -0 }, { latMinuteFraction: 0, lonMinuteFraction: 0.5 });
  assert.ok(refined.longitude < 0);
  assert.ok(near(refined.longitude, -0.5 / 60, 1e-9));
});

test('dscSentence: a DSC or DSE sentence with a valid checksum, a tag block allowed', () => {
  const sentence = nmea('CDDSC,12,2223334440,12,05,00,1301504030,1423,,,S,E');
  const s = dscSentence(`${sentence}\r\n`);
  assert.equal(s.id, 'DSC');
  assert.equal(s.sentence, sentence);
  assert.deepEqual(s.parts, ['12', '2223334440', '12', '05', '00', '1301504030', '1423', '', '', 'S', 'E']);
  assert.equal(dscSentence(`\\s:radio,c:1700000000*0A\\${sentence}`).sentence, sentence);
  assert.equal(dscSentence(nmea('CDDSE,1,1,A,2223334440,00,12345678')).id, 'DSE');
  assert.equal(dscSentence(sentence.replace(/..$/, (h) => (h === '00' ? '01' : '00'))), null, 'a bad checksum');
  assert.equal(dscSentence(sentence.replace(/\*..$/, '')), null, 'no checksum');
  assert.equal(dscSentence(nmea('GPRMC,140000,A,3015.000,N,04030.000,W,5.0,90.0,201126,,')), null);
  assert.equal(dscSentence(nmea('IIMTW,20.5,C')), null);
  assert.equal(dscSentence(null), null);
});

// ---- NMEA 2000 ----
// The fields as canboatjs 3.20 (in Signal K 2) decodes PGN 129808, with
// Signal K's options. It reads each ten-digit address as a binary number,
// which is not the address: 222333444 comes out as 740366142.
const V3 = {
  // A distress alert from 222333444: sinking.
  alert: {
    dscFormat: 'Distress', dscCategory: 'Distress', dscMessageAddress: 740366142, natureOfDistress: 'Sinking',
    latitudeOfVesselReported: 30.25, longitudeOfVesselReported: -40.5, timeOfPosition: '14:23:00', mmsiOfShipInDistress: 4294967295, list: [],
  },
  // A routine call from coast station 002223330 to an individual station, proposing channel 72.
  routine: {
    dscFormat: 'Individual stations', dscMessageAddress: 555161088, '1stTelecommand': 'F3E/G3E All modes TP',
    proposedRxFrequencyChannel: '900072', proposedTxFrequencyChannel: '900072', mmsiOfShipInDistress: 4294967295, list: [],
  },
  // Coast station 002223330 relays (first telecommand 112) the alert of 333444555: sinking.
  relay: {
    dscFormat: 'All ships', dscCategory: 'Distress', dscMessageAddress: 555161088, natureOfDistress: 'EPIRB emission',
    subsequentCommunicationModeOr2ndTelecommand: 'No operator available',
    latitudeOfVesselReported: 30.25, longitudeOfVesselReported: -40.5, timeOfPosition: '14:23:00', mmsiOfShipInDistress: 925639219, list: [],
  },
  // Coast station 002223330 acknowledges (first telecommand 110) the alert of 333444555: sinking.
  acknowledgement: {
    dscFormat: 'All ships', dscCategory: 'Distress', dscMessageAddress: 555161088, natureOfDistress: 'Man overboard',
    subsequentCommunicationModeOr2ndTelecommand: 'No operator available',
    latitudeOfVesselReported: 30.25, longitudeOfVesselReported: -40.5, timeOfPosition: '14:23:00', mmsiOfShipInDistress: 925639219, list: [],
  },
  // An alert from an AIS MOB beacon, 972111222.
  beacon: {
    dscFormat: 'Distress', dscCategory: 'Distress', dscMessageAddress: 369825141, natureOfDistress: 'Man overboard',
    latitudeOfVesselReported: 30.25, longitudeOfVesselReported: -40.5, mmsiOfShipInDistress: 4294967295, list: [],
  },
};

// canboatjs 4 decodes an MMSI as its nine digits and leaves out an address
// that is not available. A distress alert's category is left out when the
// radio leaves it unset, and a relay or an acknowledgement has a layout of
// its own, with the first telecommand and the nature of the distress apart.
const V4 = {
  alert: {
    dscFormat: 'Distress', dscMessageAddress: '222333444', natureOfDistress: 'Sinking',
    latitudeOfVesselReported: 30.25, longitudeOfVesselReported: -40.5, timeOfPosition: '14:23:00',
  },
  routine: {
    dscFormatSymbol: 'Individual stations', dscCategorySymbol: 'Routine', dscMessageAddress: '002223330',
    '1stTelecommand': 'F3E/G3E All modes TP', proposedRxFrequencyChannel: '900072', proposedTxFrequencyChannel: '900072',
  },
  relay: {
    dscFormatSymbol: 'All ships', dscCategorySymbol: 'Distress', dscMessageAddress: '002223330',
    '1stTelecommand': 'Distress relay', natureOfDistress: 'Man overboard',
    latitudeOfVesselReported: 30.25, longitudeOfVesselReported: -40.5, timeOfPosition: '14:23:00', mmsiOfShipInDistress: '333444555',
  },
  beacon: {
    dscFormat: 'Distress', dscMessageAddress: '972111222', natureOfDistress: 'Man overboard',
    latitudeOfVesselReported: 30.25, longitudeOfVesselReported: -40.5,
  },
};
V4.acknowledgement = { ...V4.relay, '1stTelecommand': 'Distress acknowledgement', natureOfDistress: 'Sinking' };

const n2k = (fields) => normalizePgn129808({ pgn: 129808, fields });

test('normalizePgn129808: the calls as canboatjs 3 decodes them, without their MMSIs', () => {
  const alert = n2k(V3.alert);
  assert.deepEqual([alert.format, alert.category, alert.natureOfDistress, alert.utcTime], ['distressAlert', 'distress', 'sinking', '14:23']);
  assert.deepEqual(alert.position, { latitude: 30.25, longitude: -40.5 });
  const routine = n2k(V3.routine);
  assert.deepEqual([routine.format, routine.category, routine.workingChannel], ['individual', 'unknown', '72']);
  for (const [name, fields] of Object.entries(V3)) {
    const c = n2k(fields);
    assert.deepEqual([c.mmsi, c.distressedMmsi, c.deviceBeacon], [undefined, undefined, undefined], name);
  }
});

test('normalizePgn129808: the calls as canboatjs 4 decodes them, their MMSIs in nine digits', () => {
  assert.equal(n2k(V4.alert).mmsi, '222333444');
  assert.equal(n2k(V4.routine).mmsi, '002223330', 'a coast station, its leading zeros kept');
  assert.deepEqual([n2k(V4.relay).mmsi, n2k(V4.relay).distressedMmsi], ['002223330', '333444555']);
  assert.deepEqual([n2k(V4.beacon).mmsi, n2k(V4.beacon).deviceBeacon], ['972111222', 'mob']);
  const address = (value) => n2k({ ...V4.alert, dscMessageAddress: value }).mmsi;
  assert.deepEqual(['2223334440', '0022233300'].map(address), ['222333444', '002223330'], 'ten digits, as its first betas gave them');
  assert.deepEqual(['2223334441', '000000000', '0000000000', '22233344400', '22233344', 222333444].map(address),
    [undefined, undefined, undefined, undefined, undefined, undefined]);
});

test('normalizePgn129808: a distress alert without its category is a distress call', () => {
  const alert = n2k(V4.alert);
  assert.deepEqual([alert.format, alert.category, alert.natureOfDistress, alert.mmsi], ['distressAlert', 'distress', 'sinking', '222333444']);
  const v3 = n2k({ ...V3.alert, dscCategory: undefined, natureOfDistress: 'Piracy' });
  assert.deepEqual([v3.category, v3.natureOfDistress], ['distress', 'piracy']);
  assert.equal(n2k({ ...V4.routine, dscCategorySymbol: undefined }).category, 'unknown', 'only a distress alert');
  // canboatjs 3 decodes such an alert in the general layout, its nature as a first telecommand.
  const general = (first) => n2k({ dscFormat: 'Distress', dscMessageAddress: 740366142, '1stTelecommand': first, mmsiOfShipInDistress: 4294967295, list: [] });
  assert.deepEqual([general('End of call').category, general('End of call').mmsi], ['distress', undefined]);
  assert.deepEqual(['F3E/G3E All modes TP', 'End of call', 102, 'Distress acknowledgement', 'Distress relay', 'Something else'].map((v) => general(v).natureOfDistress),
    ['fire', 'sinking', 'collision', 'mob', 'epirb', 'undesignated']);
});

test('normalizePgn129808: a geographical area call has no MMSI', () => {
  const area = n2k({ dscFormatSymbol: 'Geographical area', dscCategorySymbol: 'Safety', dscMessageAddress: '1520040510' });
  assert.deepEqual([area.format, area.category, area.mmsi], ['area', 'safety', undefined]);
});

test('normalizePgn129808: a relay and an acknowledgement, told apart by the first telecommand', () => {
  const relay = n2k(V3.relay);
  assert.deepEqual([relay.format, relay.category, relay.relay, relay.natureOfDistress], ['allShips', 'distress', true, 'sinking']);
  const acknowledgement = n2k(V3.acknowledgement);
  assert.deepEqual([acknowledgement.relay, acknowledgement.natureOfDistress], [undefined, 'sinking']);
  const second = (value) => n2k({ ...V3.relay, subsequentCommunicationModeOr2ndTelecommand: value }).natureOfDistress;
  assert.deepEqual(['No reason given', 'Ships and aircraft of States not parties to an armed conflict', 'Pay phone/public call office', 114, 'No information', undefined].map(second),
    ['fire', 'mob', 'epirb', 'code-14', 'undesignated', 'undesignated'], 'canboatjs 3: the nature named as a second telecommand');
  const relay4 = n2k(V4.relay);
  assert.deepEqual([relay4.format, relay4.category, relay4.relay, relay4.natureOfDistress], ['allShips', 'distress', true, 'mob'], 'canboatjs 4: the nature apart');
  const acknowledgement4 = n2k(V4.acknowledgement);
  assert.deepEqual([acknowledgement4.relay, acknowledgement4.natureOfDistress], [undefined, 'sinking']);
  assert.deepEqual([n2k({ ...V4.relay, natureOfDistress: 'EPIRB emission' }).relay, n2k({ ...V4.relay, natureOfDistress: 'EPIRB emission' }).natureOfDistress], [true, 'epirb']);
  const first = (value) => n2k({ ...V3.relay, natureOfDistress: value });
  assert.deepEqual([112, 'Distress relay', 110, 'Distress acknowledgement'].map((v) => first(v).relay), [true, true, undefined, undefined]);
  assert.deepEqual([first('Sinking').relay, first('Sinking').natureOfDistress], [true, 'sinking'], 'a nature in its place: a relay still');
});

test('normalizePgn129808: the vessel in distress only in a relay or an acknowledgement', () => {
  assert.equal(n2k({ ...V4.alert, mmsiOfShipInDistress: '2223334440' }).distressedMmsi, undefined);
  assert.equal(n2k({ ...V4.routine, mmsiOfShipInDistress: '3334445550' }).distressedMmsi, undefined);
  assert.equal(n2k(V4.acknowledgement).distressedMmsi, '333444555');
});

test('normalizePgn129808: the working channel proposed', () => {
  assert.equal(n2k(V3.routine).workingChannel, '72');
  assert.equal(n2k({ ...V3.routine, proposedRxFrequencyChannel: undefined, proposedTxFrequencyChannel: '900016' }).workingChannel, '16');
  assert.equal(n2k({ ...V3.routine, proposedRxFrequencyChannel: '156800', proposedTxFrequencyChannel: undefined }).workingChannel, undefined);
});

test('normalizePgn129808: canboat\'s own field names too', () => {
  const c = normalizePgn129808({
    pgn: 129808,
    fields: {
      'DSC Format': 'All ships',
      'DSC Category': 'Distress',
      'DSC Message Address': '0022233300',
      'Nature of Distress': 'Distress relay',
      'Latitude of Vessel Reported': 30.25,
      'Longitude of Vessel Reported': -40.5,
      'Time of Position': '14:23:00',
      'MMSI of Ship In Distress': '3334445550',
      'Subsequent Communication Mode or 2nd Telecommand': 'Busy',
      'Proposed Rx Frequency/Channel': '900016',
    },
  });
  assert.deepEqual([c.format, c.mmsi, c.relay, c.distressedMmsi, c.natureOfDistress, c.workingChannel], ['allShips', '002223330', true, '333444555', 'collision', '16']);
  assert.deepEqual(c.position, { latitude: 30.25, longitude: -40.5 });
});

test('normalizePgn129808: an out-of-range position is left out, the rest is kept', () => {
  const c = n2k({ ...V3.alert, latitudeOfVesselReported: 991.2 });
  assert.equal(c.position, undefined);
  assert.equal(c.category, 'distress');
  assert.equal(c.natureOfDistress, 'sinking');
});

test('normalizePgn129808: ITU symbols canboatjs could not name, and a time in seconds', () => {
  const c = n2k({ dscFormatSymbol: 112, dscCategorySymbol: 112, '1stTelecommand': 101, timeOfPosition: 51780 });
  assert.equal(c.format, 'distressAlert');
  assert.equal(c.category, 'distress');
  assert.equal(c.natureOfDistress, 'flooding');
  assert.equal(c.utcTime, '14:23');
});

test('normalizePgn129808: a time that is not one is left out', () => {
  const time = (value) => n2k({ ...V3.alert, timeOfPosition: value }).utcTime;
  assert.deepEqual(['23:59:59', 86399, '24:00:00', '12:60:00', 86400, -1, 'noon'].map(time), ['23:59', '23:59', undefined, undefined, undefined, undefined, undefined]);
});

test('normalizePgn129808: the natures in the words of every canboat version', () => {
  const nature = (value) => n2k({ dscFormat: 'Distress', dscCategory: 'Distress', natureOfDistress: value }).natureOfDistress;
  assert.deepEqual(
    ['Fire', 'Fire, explosion', 'Listing', 'Listing, in danger of capsizing', 'Undesignated', 'Undesignated distress',
      'Piracy', 'Piracy/armed robbery attack', 'Disabled and adrift', 'Abandoning ship', 'Man overboard', 'EPIRB emission'].map(nature),
    ['fire', 'fire', 'listing', 'listing', 'undesignated', 'undesignated', 'piracy', 'piracy', 'adrift', 'abandon', 'mob', 'epirb'],
  );
  assert.deepEqual([100, 105, 112, '110'].map(nature), ['fire', 'sinking', 'epirb', 'mob']);
  assert.deepEqual([111, '113'].map(nature), ['code-11', 'code-13'], 'a symbol with no name, as in NMEA 0183');
  assert.equal(nature(0), 'undesignated', 'not a nature symbol');
  assert.equal(nature('Something else'), 'undesignated');
  assert.equal(nature('__proto__'), 'undesignated');
});

// ---- Events ----

const OWN = { lat: 30.2, lon: -40.4 };
const DISTRESS = nmea('CDDSC,12,2223334440,12,05,00,1301504030,1423,,,S,E');
const DSE = nmea('CDDSE,1,1,A,2223334440,00,12345678');
const RELAY = nmea('CDDSC,16,0022233300,12,12,00,1301504030,1423,3334445550,05,,');
const PGN = { pgn: 129808, src: 7, dst: 255, prio: 3, fields: V4.alert };

function receiver({ app = new FakeApp(), ownMmsi = null, position = OWN, start } = {}) {
  const { clock, time } = controlledClock(start);
  const calls = [];
  let n = 0;
  const r = new DscReceiver({
    app, clock,
    position: () => position,
    ownMmsi: () => ownMmsi,
    onCall: (event, receivedAt) => calls.push({ event, receivedAt }),
    newId: () => `id-${++n}`,
  });
  return { r, app, clock, time, calls, events: () => calls.map((c) => c.event) };
}

test('a distress alert: every field of its event', () => {
  const { r, calls } = receiver();
  const event = r.sentence(DISTRESS);
  assert.deepEqual(event, {
    type: 'dsc',
    id: 'id-1',
    t: BASE,
    source: 'nmea0183',
    format: 'distressAlert',
    category: 'distress',
    mmsi: '222333444',
    natureOfDistress: 'sinking',
    utcTime: '14:23',
    positionResolution: 'minute',
    expansion: true,
    acknowledgement: 'S',
    position: { lat: 30.25, lon: -40.5 },
    ownPosition: { lat: 30.2, lon: -40.4 },
    raw: DISTRESS,
  });
  assert.deepEqual(calls.map((c) => c.receivedAt), [1000], 'handed on with the monotonic time it arrived');
});

test('a relay: the caller and the vessel in distress as nine-digit strings', () => {
  const { r } = receiver();
  const event = r.sentence(RELAY);
  assert.equal(event.format, 'allShips');
  assert.equal(event.relay, true);
  assert.equal(event.mmsi, '002223330');
  assert.equal(event.distressedMmsi, '333444555');
  assert.equal(event.natureOfDistress, 'sinking');
  assert.equal(JSON.parse(JSON.stringify(event)).mmsi, '002223330', 'a string on the wire');
});

test('a $--DSE: the call again, in an event of its own, with the refined position', () => {
  const { r, time, events } = receiver();
  r.sentence(DISTRESS);
  time.advance(800);
  const refined = r.sentence(DSE);
  assert.equal(events().length, 2, 'each message is its own event');
  assert.equal(refined.id, 'id-2');
  assert.equal(refined.t, BASE + 800);
  assert.equal(refined.raw, DSE);
  assert.equal(refined.source, 'nmea0183');
  assert.equal(refined.positionResolution, 'enhanced');
  assert.equal(refined.positionRefined, true);
  assert.deepEqual(refined.position, { lat: 30.2520567, lon: -40.5094633 });
  for (const key of ['format', 'category', 'mmsi', 'natureOfDistress', 'utcTime', 'expansion']) {
    assert.deepEqual(refined[key], events()[0][key], key);
  }
  assert.equal(events()[0].positionRefined, undefined, 'the call itself stays as it was');
});

test('a $--DSE refines its station\'s call, whatever the call\'s format', () => {
  const { r } = receiver();
  r.sentence(nmea('CDDSC,02,0022233300,12,12,00,1301504030,1423,3334445550,05,,E'));
  const refined = r.sentence(nmea('CDDSE,1,1,A,0022233300,00,12345678'));
  assert.deepEqual([refined.format, refined.mmsi, refined.relay, refined.distressedMmsi, refined.positionRefined],
    ['area', '002223330', true, '333444555', true]);
});

test('a $--DSE refines nothing without a recent call from its station that gave a position', () => {
  const unpaired = receiver();
  assert.equal(unpaired.r.sentence(DSE), null);

  const late = receiver();
  late.r.sentence(DISTRESS);
  late.time.advance(DSE_PAIRING_MS + 1);
  assert.equal(late.r.sentence(DSE), null);

  const noPosition = receiver();
  noPosition.r.sentence(DISTRESS);
  noPosition.r.sentence(nmea('CDDSC,20,2223334440,00,06,00,000016,,,,,'));
  assert.equal(noPosition.r.sentence(DSE), null, 'its latest call gave none');
  assert.equal(noPosition.events().length, 2);
});

test('self: the boat\'s own MMSI, compared as nine digits', () => {
  const own = receiver({ ownMmsi: 222333444 });
  assert.equal(own.r.sentence(DISTRESS).self, true);
  const coast = receiver({ ownMmsi: 2223330 });
  assert.equal(coast.r.sentence(RELAY).self, true, '002223330');
  const other = receiver({ ownMmsi: 111222333 });
  assert.equal('self' in other.r.sentence(DISTRESS), false);
  assert.equal(nineDigits('002223330'), '002223330');
  assert.equal(nineDigits(0), null);
  assert.equal(nineDigits('1234567890'), null);
});

test('no time to stamp a call with: it goes without one, and without the boat\'s position if she has none', () => {
  const { r, calls } = receiver({ start: Date.UTC(1970, 0, 1), position: null });
  const event = r.sentence(DISTRESS);
  assert.equal('t' in event, false);
  assert.equal('ownPosition' in event, false);
  assert.equal(calls[0].receivedAt, 1000);
});

test('a PGN 129808: source n2k, and its fields as received', () => {
  const { r } = receiver();
  const event = r.pgn(PGN);
  assert.equal(event.source, 'n2k');
  assert.equal(event.format, 'distressAlert');
  assert.equal(event.natureOfDistress, 'sinking');
  assert.equal(event.mmsi, '222333444');
  assert.deepEqual(event.position, { lat: 30.25, lon: -40.5 });
  assert.equal(event.positionResolution, undefined);
  assert.deepEqual(event.raw, JSON.parse(JSON.stringify(PGN.fields)));
  assert.notEqual(event.raw, PGN.fields, 'a copy, whatever else the server does with its object');
  assert.equal(r.pgn({ pgn: 129025, fields: { latitude: 1 } }), null);
  assert.equal(r.pgn(null), null);
});

test('a PGN 129808 goes whenever anything in it could be read, and only then', () => {
  const { r } = receiver();
  const routine = r.pgn({ pgn: 129808, fields: V3.routine });
  assert.deepEqual([routine.format, routine.category, routine.workingChannel, 'mmsi' in routine], ['individual', 'unknown', '72', false]);
  assert.ok(r.pgn({ pgn: 129808, fields: { dscFormat: 'All ships' } }), 'a format');
  assert.ok(r.pgn({ pgn: 129808, fields: { dscCategory: 'Urgency' } }), 'a category');
  assert.ok(r.pgn({ pgn: 129808, fields: { proposedTxFrequencyChannel: '900016' } }), 'a channel');
  assert.ok(r.pgn({ pgn: 129808, fields: { latitudeOfVesselReported: 30.25, longitudeOfVesselReported: -40.5 } }), 'a position');
  assert.ok(r.pgn({ pgn: 129808, fields: { dscMessageAddress: '2223334440' } }), 'an MMSI');
  assert.ok(r.pgn({ pgn: 129808, fields: { timeOfPosition: '14:23:00' } }), 'a time');
  assert.equal(r.pgn({ pgn: 129808, fields: { dscMessageAddress: 740366142, mmsiOfShipInDistress: 4294967295, list: [] } }), null, 'only numbers for addresses');
  assert.equal(r.pgn({ pgn: 129808, fields: { reserved: 1 } }), null, 'nothing');
});

test('a PGN 129808 from canboatjs 3: no MMSI, so neither self nor a beacon', () => {
  for (const ownMmsi of [222333444, 740366142]) {
    const { r } = receiver({ ownMmsi });
    const event = r.pgn({ pgn: 129808, fields: V3.alert });
    assert.deepEqual(['mmsi' in event, 'self' in event], [false, false], String(ownMmsi));
  }
  const beacon = receiver().r.pgn({ pgn: 129808, fields: V3.beacon });
  assert.equal('deviceBeacon' in beacon, false);
  const own = receiver({ ownMmsi: 972111222 }).r.pgn({ pgn: 129808, fields: V4.beacon });
  assert.deepEqual([own.mmsi, own.deviceBeacon, own.self], ['972111222', 'mob', true], 'from canboatjs 4');
});

test('dscEvent leaves out what the call does not have', () => {
  const event = dscEvent({ format: 'unknown', category: 'unknown', mmsi: undefined, expansion: false }, { id: 'x', t: null, source: 'nmea0183', raw: '$x' });
  assert.deepEqual(event, { type: 'dsc', id: 'x', source: 'nmea0183', format: 'unknown', category: 'unknown', expansion: false, raw: '$x' });
});

test('the receiver passes on Signal K\'s messages only while started, and only listens', (t) => {
  const app = new FakeApp();
  const written = [];
  app.handleMessage = () => written.push('handleMessage');
  app.emitPropertyValue = () => written.push('emitPropertyValue');
  const { r, events } = receiver({ app });
  r.start();
  r.start();
  app.emit('nmea0183', DISTRESS);
  app.emit('N2KAnalyzerOut', PGN);
  assert.equal(events().length, 2, 'once each, started twice or not');
  r.stop();
  app.emit('nmea0183', DISTRESS);
  assert.equal(events().length, 2);
  r.start();
  app.emit('nmea0183', DISTRESS);
  assert.equal(events().length, 3, 'stopped and started again: still once');
  assert.deepEqual([app.listenerCount('nmea0183'), app.listenerCount('N2KAnalyzerOut')], [1, 1]);
  assert.deepEqual(written, [], 'nothing written to Signal K');
});

// A plugin's app, made as Signal K 2 makes it.
function signalK() {
  const server = {};
  for (const key of Object.getOwnPropertyNames(EventEmitter.prototype)) {
    if (key !== 'constructor') server[key] = EventEmitter.prototype[key];
  }
  EventEmitter.call(server);
  server.on('serverevent', () => {});
  server.on('delta', () => {});
  const pluginApp = () => {
    const copy = {};
    for (const key of Object.keys(server)) copy[key] = server[key];
    const on = (name, listener) => server.addListener(name, listener);
    return Object.assign(copy, { on, addListener: on });
  };
  return { server, pluginApp };
}

test('a plugin app as Signal K makes it: restarted again and again, each message goes once, to the receiver running', () => {
  const { server, pluginApp } = signalK();
  const app = pluginApp();
  const other = pluginApp(); // another plugin, listening to the same messages
  const runs = [];
  for (let run = 0; run < 4; run++) {
    const listener = () => {};
    other.on('nmea0183', listener);
    const current = receiver({ app });
    runs.push(current);
    current.r.start();
    other.removeListener('nmea0183', listener);
    server.emit('nmea0183', DISTRESS);
    server.emit('N2KAnalyzerOut', PGN);
    current.r.stop();
    server.emit('nmea0183', DISTRESS);
  }
  assert.deepEqual(runs.map((run) => run.events().length), [2, 2, 2, 2], 'two messages a run, none once stopped');
  assert.deepEqual([server.listenerCount('nmea0183'), server.listenerCount('N2KAnalyzerOut')], [1, 1]);
});

test('nothing a stream passes on makes the receiver throw', () => {
  const app = new FakeApp();
  const logs = [];
  const { clock } = controlledClock();
  const r = new DscReceiver({
    app, clock, log: (line) => logs.push(line),
    onCall: () => {
      throw new Error('queue full');
    },
  });
  r.start();
  for (const junk of [undefined, null, 42, {}, '', '$', '$CDDSC', nmea('CDDSC'), nmea('CDDSC,'), nmea('CDDSE,1,1,A'), DISTRESS]) {
    assert.doesNotThrow(() => app.emit('nmea0183', junk));
  }
  for (const junk of [undefined, null, {}, { pgn: 129808 }, { pgn: 129808, fields: null }, PGN]) {
    assert.doesNotThrow(() => app.emit('N2KAnalyzerOut', junk));
  }
  assert.ok(logs.some((line) => /queue full/.test(line)), 'a failure is logged');
  r.stop();
});
