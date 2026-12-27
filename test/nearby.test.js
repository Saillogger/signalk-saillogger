'use strict';

/*
 * The boats nearby (ais/nearby.js), and the message that tells them
 * (anchor/state.js): which boats, the fixes kept of each, and her line.
 * Signal K's vessels tree is made by the test, on a controlled clock.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { Nearby, lineOf, closestOf } = require('../lib/ais/nearby');
const { buildNearby, position: told } = require('../lib/anchor/state');
const { controlledClock, BASE } = require('./helpers/fakes');
const { EQUATOR, at } = require('./helpers/anchor');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const OWN_MMSI = 244000001;
const NORTH_EAST = Math.PI / 4;

/**
 * A vessel as Signal K's tree has an AIS target: her MMSI, as Signal K gives
 * it, a position reported at `t`, a name, a heading, and her design: a
 * length overall and a beam, or `design` whole.
 */
function vessel(mmsi, position, t, { name, heading, length, beam, design } = {}) {
  const v = {
    mmsi: String(mmsi),
    navigation: { position: { value: { latitude: position.lat, longitude: position.lon }, timestamp: new Date(t).toISOString() } },
  };
  if (heading !== undefined) v.navigation.headingTrue = { value: heading };
  if (name !== undefined) v.name = name;
  if (length !== undefined) v.design = { ...v.design, length: { value: { overall: length } } };
  if (beam !== undefined) v.design = { ...v.design, beam: { value: beam } };
  if (design !== undefined) v.design = design;
  return v;
}

/**
 * The boats nearby on a controlled clock, the boat at `own`, which a test
 * may move or set to null: `report(mmsi, position, { ago, name, heading })`
 * puts a report `ago` ms old by the system clock in the tree, `read()` reads
 * it, `message()` is the nearby message now, `boats()` its boats,
 * `kept(mmsi)` her fixes kept, `since(t)` minutes from the start to `t`.
 */
function nearbyAt(own = EQUATOR, start = BASE) {
  const { clock, time } = controlledClock(start);
  const nearby = new Nearby({ clock });
  const h = {
    clock,
    time,
    nearby,
    own,
    tree: {},
    report(mmsi, position, { ago = 0, ...options } = {}) {
      h.tree[`urn:mrn:imo:mmsi:${mmsi}`] = vessel(mmsi, position, time.system - ago, options);
    },
    read: () => nearby.read(h.tree, h.own, OWN_MMSI),
    message: () => buildNearby({ clock, nearby }),
    boats: () => h.message().boats,
    kept: (mmsi) => (nearby._boats.get(mmsi) || { fixes: [] }).fixes,
    since: (t) => (t - 1000) / MINUTE, // controlledClock's monotonic time starts at 1000
    /** `ms` on, reading the tree every 30 s, as the watch does, with `each(h)` before each read. */
    run(ms, each = () => {}) {
      for (let done = 0; done < ms; done += 30 * 1000) {
        time.advance(30 * 1000);
        each(h);
        h.read();
      }
    },
  };
  return h;
}

/** `n` pieces of her closest with no distance. */
const nulls = (n) => new Array(n).fill(null);
/** Her closest with one distance, `meters`, heard in the newest 10 minutes. */
const newest = (meters) => [...nulls(35), meters];

/** Fixes kept `meters` east of EQUATOR, 6 minutes apart, the oldest first. */
function fixesAt(...meters) {
  return meters.map((m, i) => ({ t: BASE + i * 6 * MINUTE, ...at(EQUATOR, m) }));
}

test('the line: walking back from her newest kept fix, each fix within 250 m of it, until two in a row lie further', () => {
  const fixes = fixesAt(30, 400, 380, 100, 240, 50, 0);
  assert.deepEqual(lineOf(fixes, EQUATOR), fixes.slice(3), 'the two further end it, the fix within before them left out');
  const stop = fixesAt(200, 120, 0);
  assert.deepEqual(lineOf(stop, at(EQUATOR, 60)), stop, 'her whole stop');
  assert.deepEqual(lineOf(stop, at(EQUATOR, 100, -Math.PI / 2)), stop, 'within 250 m of her newest kept fix, not of her report');
});

test('the line: a single fix further, with the next older one back within, is a stray, and is left out', () => {
  let fixes = fixesAt(30, 400, 20, 0);
  assert.deepEqual(lineOf(fixes, EQUATOR), [fixes[0], fixes[2], fixes[3]]);
  fixes = fixesAt(10, 300, 0);
  assert.deepEqual(lineOf(fixes, EQUATOR), [fixes[0], fixes[2]], 'right after her newest');
  fixes = fixesAt(10, 300, 20, 260, 0);
  assert.deepEqual(lineOf(fixes, EQUATOR), [fixes[0], fixes[2], fixes[4]], 'two strays apart');
  fixes = fixesAt(300, 10, 0);
  assert.deepEqual(lineOf(fixes, EQUATOR), [fixes[1], fixes[2]], 'the oldest further, with none before it: left out');
});

test('the line: none with fewer than two points, or once her latest report lies more than 250 m from its newest point', () => {
  assert.deepEqual(lineOf([], EQUATOR), []);
  assert.deepEqual(lineOf(fixesAt(0), EQUATOR), [], 'one fix');
  assert.deepEqual(lineOf(fixesAt(300, 0), EQUATOR), []);
  assert.deepEqual(lineOf(fixesAt(20, 300, 300, 0), EQUATOR), [], 'two further, and her newest alone after them');
  const fixes = fixesAt(20, 0);
  assert.deepEqual(lineOf(fixes, at(EQUATOR, 240)), fixes, 'her report 240 m on: still at that spot');
  assert.deepEqual(lineOf(fixes, at(EQUATOR, 260)), [], 'her report 260 m on: she has left that spot');
  assert.deepEqual(lineOf(fixes, at(EQUATOR, 260, 0)), [], 'whichever way');
});

test('the line: the whole stop, thinned evenly to 150 points at most, the first and the last kept', () => {
  const day = fixesAt(...Array.from({ length: 288 }, (_, i) => (i * 7) % 90));
  const line = lineOf(day, day.at(-1));
  assert.equal(line.length, 150);
  const picked = line.map((fix) => day.indexOf(fix));
  assert.deepEqual([picked[0], picked.at(-1)], [0, 287]);
  const gaps = picked.slice(1).map((index, i) => index - picked[i]);
  assert.deepEqual([Math.min(...gaps), Math.max(...gaps)], [1, 2], 'evenly: 287 steps in 149');
  assert.equal(gaps.filter((gap) => gap === 2).length, 138);
  const full = day.slice(0, 150);
  assert.deepEqual(lineOf(full, full.at(-1)), full, '150: all of them');
  const over = day.slice(0, 151);
  const thinned = lineOf(over, over.at(-1));
  assert.deepEqual([thinned.length, thinned[0], thinned.at(-1)], [150, over[0], over[150]], '151: one left out, not the first nor the last');
});

test('the boats: those heard in the last hour within 300 m of the boat\'s fix, the nearest first; never the boat herself', () => {
  const h = nearbyAt();
  h.report(239000001, at(EQUATOR, 100));
  h.report(239000002, at(EQUATOR, 301));
  h.report(239000003, at(EQUATOR, 299, 0));
  h.report(239000004, at(EQUATOR, 50, Math.PI), { ago: HOUR });
  h.report(239000005, at(EQUATOR, 50), { ago: HOUR + 1000 });
  h.report(OWN_MMSI, EQUATOR);
  h.tree['urn:mrn:signalk:uuid:00000000-0000-4000-8000-000000000001'] = { navigation: vessel(1, EQUATOR, h.time.system).navigation };
  h.tree.bad = vessel('1234567890', at(EQUATOR, 10), h.time.system);
  h.tree.zero = vessel('0', at(EQUATOR, 10), h.time.system);
  h.tree.nowhere = { mmsi: '239000006', navigation: { position: { value: null, timestamp: new Date(h.time.system).toISOString() } } };
  h.tree.notime = vessel(239000007, at(EQUATOR, 10), h.time.system);
  h.tree.notime.navigation.position.timestamp = 'yesterday';
  h.tree.off = vessel(239000008, { lat: 91, lon: -140 }, h.time.system);
  h.tree.empty = null;
  assert.deepEqual(h.boats(), [], 'not read yet');
  h.read();
  assert.deepEqual(h.boats().map((b) => [b.mmsi, b.age]), [[239000004, 3600], [239000001, 0], [239000003, 0]],
    'an hour old still counts; 301 m, an hour and a second, her own MMSI and reports that cannot be read do not');
  assert.equal(h.nearby._boats.has(239000007), false, 'a time that cannot be read: not kept either');
  h.own = null;
  h.read();
  assert.deepEqual(h.boats(), [], 'no fix of her own: none');
});

test('the boats: 30 at most, the nearest', () => {
  const h = nearbyAt();
  for (let i = 34; i >= 0; i--) h.report(239000100 + i, at(EQUATOR, 10 + 8 * i, i * NORTH_EAST));
  h.read();
  assert.deepEqual(h.boats().map((b) => b.mmsi), Array.from({ length: 30 }, (_, i) => 239000100 + i));
});

test('the boats: listed while the system clock has no time to trust, as their reports are dated by how old they are', () => {
  const h = nearbyAt(EQUATOR, Date.UTC(2020, 0, 1));
  h.report(239000001, at(EQUATOR, 100), { ago: 5000 });
  h.read();
  assert.deepEqual(h.boats().map((b) => [b.mmsi, b.age]), [[239000001, 5]]);
});

test('the message: exactly its members, the ages whole seconds and at least 0, positions to 7 decimals, the heading in degrees true, under 360', () => {
  const own = { lat: 12.3456, lon: -45.6789 };
  const h = nearbyAt(own);
  const deg = Math.PI / 180;
  h.report(239123456, { lat: 12.345678949, lon: -45.678912351 }, { ago: 41900, name: '  TEST TARGET ', heading: 208.04 * deg });
  h.report(237654321, { lat: 12.3446789, lon: -45.6799124 }, { ago: -5000, name: '   ' });
  h.report(237000001, at(own, 220), { heading: -90 * deg });
  h.report(237000002, at(own, 240), { heading: 2 * Math.PI - 1e-9 });
  h.report(237000003, at(own, 260), { heading: 4 * Math.PI + 10 * deg });
  h.report(237000004, at(own, 280), { heading: null, name: 7 });
  h.read();
  const message = h.message();
  assert.deepEqual(message.boats.slice(0, 2), [
    { mmsi: 239123456, name: 'TEST TARGET', position: { lat: 12.3456789, lon: -45.6789124 }, age: 41, heading: 208, line: [], closest: newest(9) },
    { mmsi: 237654321, position: { lat: 12.3446789, lon: -45.6799124 }, age: 0, line: [], closest: newest(150) },
  ], 'nothing unknown: a name of blanks left out, a report from the future of age 0; 8.9 m and 150.3 m off, in whole metres');
  assert.deepEqual(message.boats.slice(2).map((b) => [b.mmsi, b.heading]), [[237000001, 270], [237000002, 0], [237000003, 10], [237000004, undefined]]);
  assert.deepEqual(Object.keys(message.boats[5]), ['mmsi', 'position', 'age', 'line', 'closest']);
});

test('the message: her length overall and beam, metres to 1 decimal, as her AIS gives them, after her name; left out when not known, 0, or not a number above 0', () => {
  const h = nearbyAt();
  const deg = Math.PI / 180;
  h.report(239000001, at(EQUATOR, 10), { name: 'TEST TARGET', length: 14.04, beam: 4.26, heading: 208 * deg });
  h.report(239000002, at(EQUATOR, 20), { length: 12 });
  h.report(239000003, at(EQUATOR, 30), { beam: 3.5 });
  h.report(239000004, at(EQUATOR, 40), { length: 0, beam: 0 });
  h.report(239000005, at(EQUATOR, 50), { length: '14', beam: null });
  h.report(239000006, at(EQUATOR, 60), { length: -3, beam: NaN });
  h.report(239000007, at(EQUATOR, 70), { length: 0.04, beam: Infinity });
  h.report(239000008, at(EQUATOR, 80), { design: { length: { value: 14 }, beam: { value: { overall: 4 } } } });
  h.report(239000009, at(EQUATOR, 90), { design: 'big' });
  h.read();
  const boats = h.boats();
  assert.deepEqual(boats[0], {
    mmsi: 239000001, name: 'TEST TARGET', length: 14, beam: 4.3, position: told(at(EQUATOR, 10)), age: 0, heading: 208, line: [], closest: newest(10),
  });
  assert.deepEqual(Object.keys(boats[0]), ['mmsi', 'name', 'length', 'beam', 'position', 'age', 'heading', 'line', 'closest'], 'in the protocol\'s order');
  assert.deepEqual(boats.slice(1).map((b) => [b.mmsi, b.length, b.beam]), [
    [239000002, 12, undefined],
    [239000003, undefined, 3.5],
    [239000004, undefined, undefined],
    [239000005, undefined, undefined],
    [239000006, undefined, undefined],
    [239000007, undefined, undefined],
    [239000008, undefined, undefined],
    [239000009, undefined, undefined],
  ]);
  assert.deepEqual(Object.keys(boats[1]), ['mmsi', 'length', 'position', 'age', 'line', 'closest']);
  assert.deepEqual(Object.keys(boats[3]), ['mmsi', 'position', 'age', 'line', 'closest']);
});

test('her fixes: one each 5 minutes at most, so one each 6 minutes of AIS\'s 3-minute reports at anchor; her line ends at her newest kept fix, not her report', () => {
  const h = nearbyAt();
  const swing = (i) => at(at(EQUATOR, 150), 20, NORTH_EAST * i); // round her anchor, 150 m east
  let i = 0;
  let seconds = 0;
  h.report(239000001, swing(0));
  h.report(239000002, at(EQUATOR, 200));
  h.read();
  h.run(30 * MINUTE, () => {
    seconds += 30;
    if (seconds % 180 === 0) h.report(239000001, swing(++i));
    h.report(239000002, at(EQUATOR, 200)); // a new report at each read
  });
  assert.deepEqual(h.kept(239000001).map((fix) => h.since(fix.t)), [0, 6, 12, 18, 24, 30]);
  assert.deepEqual(h.kept(239000002).map((fix) => h.since(fix.t)), [0, 5, 10, 15, 20, 25, 30]);
  h.time.advance(4 * MINUTE + 1500);
  h.report(239000001, swing(++i), { ago: 1000 });
  h.read();
  const [boat] = h.message().boats;
  assert.deepEqual([boat.mmsi, boat.age], [239000001, 1]);
  assert.deepEqual(boat.line.map(([age]) => age), [2041, 1681, 1321, 961, 601, 241], 'her report, 4 minutes after: not kept, not on it');
  assert.notDeepEqual(boat.line.at(-1).slice(1), [boat.position.lat, boat.position.lon]);
});

test('her fixes: kept while she is heard within 1 km, so that a boat 600 m off has her line once she is within 300 m', () => {
  const h = nearbyAt();
  const spot = at(EQUATOR, 600);
  h.report(239000001, spot);
  h.read();
  h.run(20 * MINUTE, () => h.report(239000001, spot));
  assert.deepEqual(h.boats(), [], 'not sent from 600 m');
  assert.equal(h.kept(239000001).length, 5);
  h.own = at(spot, 200, Math.PI); // the boat anchors again, 200 m from her
  h.run(30 * 1000, () => h.report(239000001, spot));
  assert.deepEqual(h.boats().map((b) => [b.mmsi, b.line.length]), [[239000001, 5]]);
});

test('her fixes: forgotten once she is heard further than 1 km, and started over when she is back', () => {
  const h = nearbyAt();
  const spot = at(EQUATOR, 100);
  h.report(239000001, spot);
  h.read();
  h.run(30 * MINUTE, () => h.report(239000001, spot));
  assert.equal(h.boats()[0].line.length, 7);
  h.run(30 * 1000, () => h.report(239000001, at(EQUATOR, 1001)));
  assert.deepEqual([h.boats(), h.kept(239000001)], [[], []], '1,001 m off: forgotten');
  h.run(30 * 1000, () => h.report(239000001, spot));
  assert.deepEqual(h.boats().map((b) => b.line), [[]], 'back: one fix, no line');
  h.run(5 * MINUTE, () => h.report(239000001, spot));
  assert.equal(h.boats()[0].line.length, 2);
});

test('her fixes: forgotten once she has not been heard for an hour; listed with her line until then', () => {
  const h = nearbyAt();
  const spot = at(EQUATOR, 100);
  h.report(239000001, spot);
  h.read();
  h.run(30 * MINUTE, () => h.report(239000001, spot));
  h.run(HOUR); // her AIS off
  assert.deepEqual(h.boats().map((b) => [b.age, b.line.length, b.line.at(-1)[0]]), [[3600, 7, 3600]], 'an hour: still there');
  h.run(30 * 1000);
  assert.deepEqual([h.boats(), h.kept(239000001)], [[], []], 'an hour and 30 s: forgotten');
  h.report(239000001, spot);
  h.read();
  assert.deepEqual(h.boats().map((b) => b.line), [[]], 'heard again: her fixes start over');
});

test('her fixes: for 24 hours at most, so 288 at most', () => {
  const each = (minutes) => {
    const h = nearbyAt();
    for (let i = 0; i < 25 * 60 / minutes; i++) {
      if (i) h.time.advance(minutes * MINUTE);
      h.report(239000001, at(EQUATOR, 100 + (i % 9)));
      h.read();
    }
    const fixes = h.kept(239000001);
    const line = h.boats()[0].line;
    return [fixes.length, (h.time.mono - fixes[0].t) / 1000, line.length, line[0][0], line.at(-1)[0]];
  };
  assert.deepEqual(each(6), [240, 86040, 150, 86040, 0], 'a fix each 6 minutes: those under 24 hours old');
  assert.deepEqual(each(5), [288, 86100, 150, 86100, 0], 'a fix each 5 minutes: the newest 288');
});

test('a step of the system clock, as NTP after an offline boot, leaves her report, her line and their ages as they were, and her line goes on', () => {
  const h = nearbyAt();
  const spot = at(EQUATOR, 100);
  h.report(239000001, spot);
  h.read();
  h.run(30 * MINUTE, () => h.report(239000001, spot));
  const before = h.message();
  h.time.system += 2 * HOUR;
  h.read();
  assert.deepEqual(h.message(), before, '2 hours on: her report, seen before, as old as it was');
  h.run(5 * MINUTE, () => h.report(239000001, spot));
  assert.deepEqual(h.boats()[0].line.map(([age]) => age), [2100, 1800, 1500, 1200, 900, 600, 300, 0], 'her reports by the new clock');
  h.time.system -= 3 * HOUR;
  h.run(5 * MINUTE, () => h.report(239000001, spot));
  assert.deepEqual(h.boats().map((b) => [b.age, b.line.length, b.line[0][0]]), [[0, 9, 2400]], '3 hours back');
});

test('a report dated more than 10 minutes ahead is not taken, not even an hour on, and leaves hers; one dated less is, at age 0', () => {
  const h = nearbyAt();
  h.report(239000001, at(EQUATOR, 100), { ago: -2 * HOUR });
  h.report(239000002, at(EQUATOR, 120), { ago: -9 * MINUTE });
  h.read();
  assert.deepEqual(h.boats().map((b) => [b.mmsi, b.age]), [[239000002, 0]]);
  h.run(10 * MINUTE, () => h.report(239000002, at(EQUATOR, 120)));
  const before = h.message();
  h.report(239000002, at(EQUATOR, 400), { ago: -2 * HOUR });
  h.read();
  assert.deepEqual(h.message(), before, 'hers, not one 2 hours ahead');
  h.run(HOUR);
  assert.deepEqual(h.boats().map((b) => [b.mmsi, b.age, b.line.length]), [[239000002, 3600, 3]], 'neither taken an hour on');
});

test('a report no newer than hers held, as from a second receiver or a slower source, leaves hers, her age and her line', () => {
  const h = nearbyAt();
  const spot = at(EQUATOR, 100);
  h.report(239000001, spot);
  h.read();
  h.run(30 * MINUTE, () => h.report(239000001, spot));
  const before = h.message();
  h.report(239000001, at(EQUATOR, 400), { ago: 2 * MINUTE });
  h.read();
  assert.deepEqual(h.message(), before, 'her position 2 minutes before');
  h.tree['urn:mrn:imo:mmsi:239000001'].navigation.position.timestamp = new Date(h.time.system).toISOString().replace('.000Z', 'Z');
  h.read();
  assert.deepEqual(h.message(), before, 'one dated as hers, written otherwise: no newer');
  h.time.advance(30 * 1000);
  h.report(239000001, at(EQUATOR, 110));
  h.read();
  assert.deepEqual(h.boats().map((b) => [b.age, b.position, b.line.length]), [[0, told(at(EQUATOR, 110)), 7]], 'a newer one');
});

test('only the boats heard within 1 km are kept, however many the tree has', () => {
  const h = nearbyAt();
  for (let i = 0; i < 500; i++) h.report(239000000 + i, at(EQUATOR, 55 + 10 * i, i));
  h.read();
  assert.equal(h.nearby._boats.size, 95, 'those 55 m to 995 m off, of 500 up to 5 km off');
  assert.equal(h.boats().length, 25, 'those 55 m to 295 m off');
});

test('her closest: 36 pieces of 10 minutes, the oldest first, counted back from the send; each the smallest distance dated in it, in whole metres, else null', () => {
  const h = nearbyAt();
  const hear = (meters) => {
    h.report(239000001, at(EQUATOR, meters));
    h.read();
  };
  const closest = () => h.boats()[0].closest;
  hear(120.4);
  assert.deepEqual(closest(), newest(120));
  h.time.advance(4 * MINUTE);
  hear(80.6);
  h.time.advance(3 * MINUTE);
  hear(99.6);
  assert.deepEqual(closest(), newest(81), 'the smallest of the newest 10 minutes, rounded');
  h.time.advance(5 * MINUTE);
  hear(150.4);
  assert.deepEqual(closest(), [...nulls(34), 120, 81]);
  h.time.advance(5 * MINUTE);
  assert.deepEqual(closest(), [...nulls(34), 81, 150], '5 minutes on, nothing read: counted back from the send');
  h.report(239000002, at(EQUATOR, 210.6), { ago: 11 * MINUTE });
  h.read();
  assert.deepEqual(h.boats()[1].closest, [...nulls(34), 211, null], 'dated as her report is: 11 minutes old');
});

test('her closest\'s pieces: a distance exactly 10 minutes old in the one before the newest; one 6 hours old in none', () => {
  const now = 7 * HOUR;
  assert.deepEqual(closestOf([{ t: now - 10 * MINUTE, m: 8 }, { t: now - 10 * MINUTE + 1, m: 9 }], now), [...nulls(34), 8, 9]);
  assert.deepEqual(closestOf([{ t: now - 6 * HOUR, m: 5 }, { t: now - 6 * HOUR + 1, m: 7 }], now), [7, ...nulls(35)]);
  assert.deepEqual(closestOf([], now), nulls(36));
});

test('her closest: no distance without a fix of the boat\'s, nor at a read with no new report of hers, though the boat moves, so a piece with none is a gap, not her last distance again; a new one from the boat\'s latest fix', () => {
  const h = nearbyAt(null);
  const spot = at(EQUATOR, 120.4);
  h.report(239000001, spot);
  h.read();
  assert.equal(h.nearby._boats.size, 0, 'no fix of the boat\'s yet');
  h.own = EQUATOR;
  h.read();
  h.run(25 * MINUTE, () => {
    h.own = at(EQUATOR, 20);
  });
  assert.deepEqual(h.boats()[0].closest, [...nulls(33), 120, null, null]);
  assert.equal(h.nearby._boats.get(239000001).distances.length, 1, 'one distance, for her one report');
  h.run(30 * 1000, () => h.report(239000001, spot));
  assert.deepEqual(h.boats()[0].closest, [...nulls(33), 120, null, 100], 'from the boat\'s latest fix, 20 m on');
});

test('her closest: kept while she is heard within 1 km, so a boat 600 m off has it once within 300 m; forgotten with her fixes, once she is heard further than 1 km or not heard for an hour', () => {
  const h = nearbyAt();
  const spot = at(EQUATOR, 600);
  h.report(239000001, spot);
  h.read();
  h.run(20 * MINUTE, () => h.report(239000001, spot));
  h.own = at(EQUATOR, 400); // the boat anchors again, 200 m from her
  h.run(30 * 1000, () => h.report(239000001, spot));
  assert.deepEqual(h.boats()[0].closest, [...nulls(33), 600, 600, 200]);
  h.run(30 * 1000, () => h.report(239000001, at(EQUATOR, 1401)));
  assert.deepEqual([h.boats(), h.nearby._boats.has(239000001)], [[], false], '1,001 m off: forgotten');
  h.run(30 * 1000, () => h.report(239000001, spot));
  assert.deepEqual(h.boats()[0].closest, newest(200), 'back: started over');
  h.run(HOUR); // her AIS off
  assert.deepEqual(h.boats()[0].closest, [...nulls(29), 200, ...nulls(6)], 'an hour: still there');
  h.run(30 * 1000);
  assert.deepEqual([h.boats(), h.nearby._boats.has(239000001)], [[], false], 'an hour and 30 s: forgotten');
  h.report(239000001, spot);
  h.read();
  assert.deepEqual(h.boats()[0].closest, newest(200), 'heard again: started over');
});

test('her closest: kept 6 hours, a distance each read with a new report, so 720 at most; 120 for a boat reporting every 3 minutes at anchor', () => {
  const h = nearbyAt();
  h.report(239000001, at(EQUATOR, 100.4));
  h.report(239000002, at(EQUATOR, 200.4));
  h.read();
  let reads = 0;
  h.run(7 * HOUR, () => {
    reads += 1;
    h.report(239000001, at(EQUATOR, 100.4 + (reads % 10)));
    if (reads % 6 === 0) h.report(239000002, at(EQUATOR, 200.4));
  });
  const kept = (mmsi) => h.nearby._boats.get(mmsi).distances;
  assert.equal(kept(239000001).length, 720);
  assert.equal((h.time.mono - kept(239000001)[0].t) / MINUTE, 6 * 60 - 0.5, 'the oldest under 6 hours old');
  assert.equal(kept(239000002).length, 120);
  assert.deepEqual(h.boats().map((b) => b.closest), [new Array(36).fill(100), new Array(36).fill(200)]);
});
