/*
 * Copyright 2024-2026 Saillogger LLC <info@saillogger.com>
 * Licensed under the Apache License, Version 2.0 (see LICENSE).
 *
 * DSC (VHF Digital Selective Calling) parsers. The NMEA 0183 ($--DSC / $--DSE)
 * and NMEA 2000 (PGN 129808) decoding is adapted from signalk-dsc
 * (https://github.com/sailingnaturali/signalk-dsc), under its licence:
 *
 *   MIT License
 *
 *   Copyright (c) 2026 Bryan Clark
 *
 *   Permission is hereby granted, free of charge, to any person obtaining a copy
 *   of this software and associated documentation files (the "Software"), to deal
 *   in the Software without restriction, including without limitation the rights
 *   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 *   copies of the Software, and to permit persons to whom the Software is
 *   furnished to do so, subject to the following conditions:
 *
 *   The above copyright notice and this permission notice shall be included in all
 *   copies or substantial portions of the Software.
 *
 *   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 *   SOFTWARE.
 *
 * Each parser returns a call, whatever the transport:
 *   { format, category, mmsi?, deviceBeacon?, natureOfDistress?, relay?,
 *     distressedMmsi?, position?: {latitude, longitude}, utcTime?,
 *     workingChannel?, acknowledgement?, expansion? }
 * Anything that cannot be interpreted stays undefined.
 */

'use strict';

const FORMATS = {
  '02': 'area',
  '12': 'distressAlert',
  '14': 'group',
  '16': 'allShips',
  '20': 'individual',
  '23': 'autoService',
};

const CATEGORIES = {
  '00': 'routine',
  '08': 'safety',
  '10': 'urgency',
  '12': 'distress',
};

const NATURES = {
  '00': 'fire',
  '01': 'flooding',
  '02': 'collision',
  '03': 'grounding',
  '04': 'listing',
  '05': 'sinking',
  '06': 'adrift',
  '07': 'undesignated',
  '08': 'abandon',
  '09': 'piracy',
  '10': 'mob',
  '12': 'epirb',
};

// Telecommand 21 on a non-distress call ("ship position"): field 5 is a position.
const TELECOMMAND_SHIP_POSITION = '21';
// The first telecommand of a distress acknowledgement (110); a relay's is 112.
const TELECOMMAND_ACKNOWLEDGEMENT = '10';

// AIS device beacons (ITU 97x): a SART, MOB or EPIRB beacon can send a DSC
// distress alert itself.
const DEVICE_BEACONS = { '970': 'sart', '972': 'mob', '974': 'epirb' };

function deviceBeaconFor(mmsi) {
  if (typeof mmsi !== 'string') return undefined;
  return DEVICE_BEACONS[mmsi.substring(0, 3)];
}

function parseNature(raw) {
  return /^\d{1,2}$/.test(raw) ? NATURES[raw] || `code-${raw}` : 'undesignated';
}

function field(parts, i) {
  const v = parts[i];
  return typeof v === 'string' ? v.trim() : '';
}

// DSC addresses carry the MMSI with a trailing zero (MMSI * 10); all zeros is none.
function parseMmsi(raw) {
  if (typeof raw !== 'string') return undefined;
  const digits = raw.trim();
  if (!/^\d{9,10}$/.test(digits)) return undefined;
  const mmsi = digits.substring(0, 9);
  return /^0+$/.test(mmsi) ? undefined : mmsi;
}

function parsePosition(raw) {
  if (typeof raw !== 'string' || !/^\d{10}$/.test(raw)) return undefined;
  if (raw === '9999999999') return undefined; // "position not available"
  const quadrant = Number(raw[0]); // 0 NE, 1 NW, 2 SE, 3 SW
  if (quadrant > 3) return undefined;
  const latMin = Number(raw.substring(3, 5));
  const lonMin = Number(raw.substring(8, 10));
  if (latMin >= 60 || lonMin >= 60) return undefined; // a garbled minute field
  let latitude = Number(raw.substring(1, 3)) + latMin / 60;
  let longitude = Number(raw.substring(5, 8)) + lonMin / 60;
  if (latitude > 90 || longitude > 180) return undefined;
  if (quadrant === 1 || quadrant === 3) longitude = -longitude;
  if (quadrant === 2 || quadrant === 3) latitude = -latitude;
  return { latitude, longitude };
}

// HHMM; anything else, such as 8888 ("time not available"), is no time.
function parseUtcTime(raw) {
  const m = typeof raw === 'string' ? /^(\d{2})(\d{2})$/.exec(raw.trim()) : null;
  return m ? hoursMinutes(Number(m[1]), Number(m[2])) : undefined;
}

function hoursMinutes(h, min) {
  if (h > 23 || min > 59) return undefined;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

// A VHF channel: 1 to 99 (international) or the four-digit simplex forms.
// Twelve digits are a pair, receive and transmit: the first channel is read.
function parseChannel(raw) {
  if (typeof raw !== 'string') return undefined;
  const t = raw.trim();
  if (/^\d{12}$/.test(t)) return parseChannel(t.slice(0, 6)) || parseChannel(t.slice(6));
  if (!/^\d{1,6}$/.test(t)) return undefined;
  // A leading 9 on a six-digit value marks a channel number (900072 = 72).
  const digits = /^9\d{5}$/.test(t) ? t.slice(1) : t;
  const n = Number(digits);
  if (!Number.isInteger(n)) return undefined;
  if ((n >= 1 && n <= 99) || (n >= 1001 && n <= 1099) || (n >= 2001 && n <= 2099)) {
    return String(n);
  }
  return undefined;
}

/**
 * The sentence id ('DSC' or 'DSE'), the sentence without a tag block, and its
 * fields after the header, for a $--DSC or $--DSE sentence with a valid
 * checksum; null for anything else.
 */
function dscSentence(line) {
  if (typeof line !== 'string') return null;
  let sentence = line.trim();
  if (sentence.charAt(0) === '\\') sentence = sentence.split('\\')[2] || '';
  if (sentence.charAt(0) !== '$' || sentence.charAt(6) !== ',') return null;
  const id = sentence.substring(3, 6).toUpperCase();
  if (id !== 'DSC' && id !== 'DSE') return null;
  const star = sentence.length - 3;
  if (sentence.charAt(star) !== '*' || !/^[0-9A-Fa-f]{2}$/.test(sentence.slice(star + 1))) return null;
  let sum = 0;
  for (let i = 1; i < star; i++) sum ^= sentence.charCodeAt(i);
  if (sum !== parseInt(sentence.slice(star + 1), 16)) return null;
  return { id, sentence, parts: sentence.slice(7, star).split(',') };
}

/**
 * Parses the fields of a $--DSC sentence after its header. Returns null only
 * when there is nothing usable at all.
 *
 *        0  1          2  3  4  5          6    7          8  9 10
 * $--DSC,XX,XXXXXXXXXX,XX,XX,XX,XXXXXXXXXX,XXXX,XXXXXXXXXX,XX,A,C*hh
 */
function parseDsc(parts) {
  if (!Array.isArray(parts) || parts.length < 2) return null;

  const formatCode = field(parts, 0);
  let categoryCode = field(parts, 2);
  // Some radios leave out the category of a distress alert: format 112 implies it.
  if (!categoryCode && formatCode === '12') categoryCode = '12';

  const call = {
    format: FORMATS[formatCode] || 'unknown',
    category: CATEGORIES[categoryCode] || 'unknown',
    // In a call received, the calling station, whatever the format.
    mmsi: parseMmsi(parts[1]),
  };

  const beacon = deviceBeaconFor(call.mmsi);
  if (beacon) call.deviceBeacon = beacon;

  const distress = call.category === 'distress';
  if (distress) {
    // A relay or an acknowledgement (all-ships, area or individual format)
    // names the vessel in distress in field 7 and the nature in field 8; its
    // first telecommand, field 3, tells which it is. A vessel's own alert has
    // the nature in field 3, and field 7 means nothing.
    if (call.format !== 'distressAlert') {
      if (field(parts, 3) !== TELECOMMAND_ACKNOWLEDGEMENT) call.relay = true;
      call.natureOfDistress = parseNature(field(parts, 8));
      call.distressedMmsi = parseMmsi(parts[7]);
    } else {
      call.natureOfDistress = parseNature(field(parts, 3));
    }
  }

  if (distress || field(parts, 3) === TELECOMMAND_SHIP_POSITION) {
    call.position = parsePosition(field(parts, 5));
    call.utcTime = parseUtcTime(field(parts, 6));
  } else {
    const channel = parseChannel(field(parts, 5));
    if (channel) call.workingChannel = channel;
  }

  const ack = field(parts, 9);
  if (ack) call.acknowledgement = ack;
  call.expansion = field(parts, 10) === 'E';

  return call;
}

const DSE_CODE_ENHANCED_POSITION = '00';

/**
 * Parses the fields of a $--DSE sentence, the expansion that can follow a
 * $--DSC and refines its position from whole minutes to ten-thousandths of a
 * minute. Returns { mmsi, latMinuteFraction, lonMinuteFraction }, or null for
 * anything but a single-sentence position expansion.
 *
 *        0 1 2 3          4  5
 * $--DSE,t,n,A,XXXXXXXXXX,00,llllyyyy*hh
 */
function parseDse(parts) {
  if (!Array.isArray(parts) || parts.length < 6) return null;
  // Only an expansion in a single sentence is read.
  if (field(parts, 0) !== '1' || field(parts, 1) !== '1') return null;

  const mmsi = parseMmsi(parts[3]);
  if (!mmsi) return null;

  for (let i = 4; i + 1 < parts.length; i += 2) {
    const code = field(parts, i);
    const data = field(parts, i + 1);
    if (code === DSE_CODE_ENHANCED_POSITION && /^\d{8}$/.test(data)) {
      return {
        mmsi,
        latMinuteFraction: Number(data.substring(0, 4)) / 10000,
        lonMinuteFraction: Number(data.substring(4, 8)) / 10000,
      };
    }
  }
  return null;
}

/**
 * A DSC position refined by a $--DSE. DSC truncates coordinates toward zero,
 * so the fraction always extends the magnitude.
 */
function refinePosition(position, ext) {
  const extend = (value, minuteFraction) => {
    // 0° in a western or southern quadrant parses as -0, which `< 0` misses.
    const sign = value < 0 || Object.is(value, -0) ? -1 : 1;
    return sign * (Math.abs(value) + minuteFraction / 60);
  };
  return {
    latitude: extend(position.latitude, ext.latMinuteFraction),
    longitude: extend(position.longitude, ext.lonMinuteFraction),
  };
}

/*
 * NMEA 2000 PGN 129808, DSC Call Information. canboatjs gives a lookup's name
 * (in the wording of its canboat version), or the ITU symbol (1xx) when it
 * cannot resolve it. The distress variant names its fields dscFormat,
 * dscCategory and natureOfDistress; the general one dscFormatSymbol,
 * dscCategorySymbol and 1stTelecommand, though canboatjs 3 gives its format
 * as dscFormat and leaves its category out.
 */
const N2K_FORMATS = new Map([
  ['geographical area', 'area'],
  ['distress', 'distressAlert'],
  ['common interest', 'group'],
  ['group call', 'group'],
  ['all ships', 'allShips'],
  ['individual stations', 'individual'],
  ['individual station automatic', 'autoService'],
  [102, 'area'], [112, 'distressAlert'], [114, 'group'],
  [116, 'allShips'], [120, 'individual'], [123, 'autoService'],
]);

const N2K_CATEGORIES = new Map([
  ['routine', 'routine'], ['safety', 'safety'],
  ['urgency', 'urgency'], ['distress', 'distress'],
  [100, 'routine'], [108, 'safety'], [110, 'urgency'], [112, 'distress'],
]);

const N2K_NATURES = new Map([
  ['fire', 'fire'], ['fire, explosion', 'fire'],
  ['flooding', 'flooding'],
  ['collision', 'collision'],
  ['grounding', 'grounding'],
  ['listing', 'listing'], ['listing, in danger of capsizing', 'listing'],
  ['sinking', 'sinking'],
  ['disabled and adrift', 'adrift'],
  ['undesignated', 'undesignated'], ['undesignated distress', 'undesignated'],
  ['abandoning ship', 'abandon'],
  ['piracy', 'piracy'], ['piracy/armed robbery attack', 'piracy'],
  ['man overboard', 'mob'],
  ['epirb emission', 'epirb'],
  ...Object.entries(NATURES).map(([code, name]) => [100 + Number(code), name]),
]);

// In a relay or an acknowledgement the nature's place holds the first
// telecommand, which canboatjs names as a nature where the symbols meet:
// 112 (relay) as "EPIRB emission", 110 (acknowledgement) as "Man overboard".
const N2K_RELAY_TELECOMMANDS = new Map([
  ['distress relay', 'relay'], ['epirb emission', 'relay'], [112, 'relay'],
  ['distress acknowledgement', 'acknowledgement'], ['man overboard', 'acknowledgement'], [110, 'acknowledgement'],
]);

// canboatjs 3 decodes a distress alert that leaves out its category in the
// general layout, which reads the nature as a first telecommand: the names
// it gives the nature symbols there.
const N2K_NATURES_AS_TELECOMMANDS = new Map([
  ['f3e/g3e all modes tp', 100], ['f3e/g3e duplex tp', 101], ['polling', 103], ['unable to comply', 104],
  ['end of call', 105], ['data', 106], ['j3e tp', 109], ['distress acknowledgement', 110], ['distress relay', 112],
]);

// canboatjs 3 gives the nature of a relay or an acknowledgement where a
// second telecommand goes: the names it gives the nature symbols there.
const N2K_NATURES_AS_SECOND_TELECOMMANDS = new Map([
  ['no reason given', 100], ['congestion at msc', 101], ['busy', 102], ['queue indication', 103],
  ['station barred', 104], ['no operator available', 105], ['operator temporarily unavailable', 106],
  ['equipment disabled', 107], ['unable to use proposed channel', 108], ['unable to use proposed mode', 109],
  ['ships and aircraft of states not parties to an armed conflict', 110], ['pay phone/public call office', 112],
]);

function n2kLookup(map, value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const hit = map.get(value.trim().toLowerCase());
    if (hit) return hit;
    const asNumber = Number(value);
    return Number.isNaN(asNumber) ? undefined : map.get(asNumber);
  }
  return map.get(value);
}

// A symbol with no name of its own is kept as its code, as in NMEA 0183.
function n2kNature(value) {
  const name = n2kLookup(N2K_NATURES, value);
  if (name) return name;
  const symbol = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (Number.isInteger(symbol) && symbol >= 100 && symbol <= 199) return `code-${String(symbol - 100).padStart(2, '0')}`;
  return 'undesignated';
}

// A DSC address is ten digits, an MMSI followed by a zero. canboatjs 4 gives
// an MMSI as its nine digits (its first betas as all ten); canboatjs 3 gives
// a number that is not the address.
function n2kMmsi(value) {
  return typeof value === 'string' && /^\d{9}0?$/.test(value.trim()) ? parseMmsi(value.trim()) : undefined;
}

function n2kTime(value) {
  if (typeof value === 'string') {
    const m = /^(\d{2}):(\d{2})/.exec(value);
    return m ? hoursMinutes(Number(m[1]), Number(m[2])) : undefined;
  }
  if (typeof value === 'number' && value >= 0 && value < 86400) {
    return hoursMinutes(Math.floor(value / 3600), Math.floor((value % 3600) / 60));
  }
  return undefined;
}

// canboatjs keys the fields in camelCase (dscFormat) or in canboat's own
// words (DSC Format), depending on its version and options: both are read.
function canonicalFields(fields) {
  const map = {};
  for (const key in fields) {
    if (!Object.prototype.hasOwnProperty.call(fields, key)) continue;
    const canon = key.replace(/[^A-Za-z0-9]+/g, '').toLowerCase();
    if (!(canon in map)) map[canon] = fields[key];
  }
  return map;
}

/** A PGN 129808 as canboatjs parses it, as a call. */
function normalizePgn129808(pgnData) {
  const f = canonicalFields((pgnData && pgnData.fields) || {});
  const get = (...names) => {
    for (const n of names) {
      if (f[n] !== undefined && f[n] !== null) return f[n];
    }
    return undefined;
  };

  const format = n2kLookup(N2K_FORMATS, get('dscformat', 'dscformatsymbol')) || 'unknown';
  const call = {
    format,
    // A distress alert may leave out its category: its format implies it.
    category: n2kLookup(N2K_CATEGORIES, get('dsccategory', 'dsccategorysymbol')) ||
      (format === 'distressAlert' ? 'distress' : 'unknown'),
    // A geographical area call gives an area where the address goes.
    mmsi: format === 'area' ? undefined : n2kMmsi(get('dscmessageaddress')),
  };

  const beacon = deviceBeaconFor(call.mmsi);
  if (beacon) call.deviceBeacon = beacon;

  if (call.category === 'distress') {
    if (call.format !== 'distressAlert') {
      // A relay or an acknowledgement, as in NMEA 0183. canboatjs 4 gives its
      // first telecommand and the nature of the distress apart; canboatjs 3
      // gives the telecommand in the nature's place.
      const apart = get('1sttelecommand') !== undefined;
      const first = apart ? get('1sttelecommand') : get('natureofdistress');
      const telecommand = n2kLookup(N2K_RELAY_TELECOMMANDS, first);
      if (telecommand !== 'acknowledgement') call.relay = true;
      if (apart) {
        call.natureOfDistress = n2kNature(get('natureofdistress'));
      } else if (telecommand) {
        const second = get('subsequentcommunicationmodeor2ndtelecommand');
        call.natureOfDistress = n2kNature(n2kLookup(N2K_NATURES_AS_SECOND_TELECOMMANDS, second) ?? second);
      } else {
        call.natureOfDistress = n2kNature(first);
      }
      const distressed = n2kMmsi(get('mmsiofshipindistress'));
      if (distressed) call.distressedMmsi = distressed;
    } else {
      const nature = get('natureofdistress');
      const first = get('1sttelecommand');
      call.natureOfDistress = n2kNature(nature !== undefined ? nature : n2kLookup(N2K_NATURES_AS_TELECOMMANDS, first) ?? first);
    }
  }

  const channel = parseChannel(get('proposedrxfrequencychannel')) || parseChannel(get('proposedtxfrequencychannel'));
  if (channel) call.workingChannel = channel;

  const lat = get('latitudeofvesselreported');
  const lon = get('longitudeofvesselreported');
  // Out of range, as in NMEA 0183: a garbled or "not available" value.
  if (typeof lat === 'number' && typeof lon === 'number' &&
      Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
    call.position = { latitude: lat, longitude: lon };
  }

  const time = n2kTime(get('timeofposition'));
  if (time) call.utcTime = time;

  return call;
}

module.exports = { dscSentence, parseDsc, parseDse, refinePosition, normalizePgn129808 };
