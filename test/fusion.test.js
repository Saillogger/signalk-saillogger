'use strict';

/*
 * The Fusion stereo alarm against stand-ins for the stereo (its network
 * protocol), its renderer and SSDP, all on loopback: nothing here reaches
 * beyond 127.0.0.1. The documentation addresses below (192.0.2.x,
 * 198.51.100.x, 203.0.113.x) are never reached: they go only to stand-in
 * UDP sockets, or to functions that send nothing.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const {
  loopbackOnly, isLoopback, FakeLan, FakeStereo, FakeSsdp, FakeRenderer, messages, BT, AUX, UPNP, PLAYING_STATE, PAUSED_STATE,
} = require('./helpers/fusion');

loopbackOnly();

const { FusionAlarm, confirms, alarmLevels, chosenLevels, BUILT_IN, TIMING: ALARM_TIMING } = require('../lib/fusion/alarm');
const {
  FusionNetwork, Deframer, frame, parseAnnouncement, directedBroadcast, localInterfaces, PROBE, TIMING, MAX_PAYLOAD, MAX_ANNOUNCEMENT,
  MAX_STEREOS,
} = require('../lib/fusion/stereo');
const { Upnp, pairRenderer, parseDescription, parseAnswer, parseFault, parseXml, didl } = require('../lib/fusion/upnp');
const { MediaServer, mimeType, localAddressFor } = require('../lib/fusion/media-server');
const { silentTrack, pictureFrame, FRAMES, FRAME_BYTES } = require('../lib/fusion/silent-track');
const { controlledClock, sleep } = require('./helpers/fakes');
const { tmpdir } = require('./helpers/tmp');

const FAST = {
  findMs: 400, probeMs: 60, statusMs: 300, powerOnMs: 1500, pollMs: 60, wakeMs: 1500, confirmMs: 700, stallMs: 400, retryMs: [40, 40, 80],
  restoreMs: 300, afterPlayMs: 100, relevelMs: 20, holdMs: 100,
};
const SOUND = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(4093, 0x55)]);
// UPnP that finds nothing: for the tests that never get as far as playing.
const NO_UPNP = { addresses: () => [], target: { address: '127.0.0.1', port: 9 } };
// The host's one interface on the boat's network, where a network's searches for UPnP players go from: loopback, with no broadcast address.
const LOOPBACK_LAN = () => [{ address: '127.0.0.1', netmask: '255.255.255.255' }];

const near = (a, b) => Math.abs(a - b) < 1e-9;

async function until(predicate, what, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

function soundIn(t, name = 'alarm.mp3') {
  const file = path.join(tmpdir(t), name);
  fs.writeFileSync(file, SOUND);
  return file;
}

/** A loopback port where nothing listens. */
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * A stereo on the network, its renderer, SSDP, and a FusionAlarm that
 * listens, probes and searches only there. `network` adds to the
 * FusionNetwork's options.
 */
async function rig(t, { stereo = {}, renderer = {}, alarm = {}, network = {} } = {}) {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, ...stereo }).start();
  const ssdp = await new FakeSsdp().start();
  const rend = await new FakeRenderer({ stereo: fake, ssdp, ...renderer }).start();
  const lines = [];
  const app = {};
  const options = lan.networkOptions;
  const fusion = new FusionAlarm(app, {
    log: (line) => lines.push(line),
    network: { ...options, controlPort: fake.port, ...network, timing: { ...options.timing, ...network.timing } },
    upnp: ssdp.upnpOptions,
    timing: FAST,
    ...alarm,
  });
  const sound = soundIn(t);
  t.after(async () => {
    await fusion.close();
    await fake.close();
    await rend.close();
    await ssdp.close();
    await lan.close();
  });
  return { app, lan, stereo: fake, ssdp, renderer: rend, fusion, sound, lines };
}

function get(url, method = 'GET', headers = {}) {
  return new Promise((resolve, reject) => {
    const req = require('http').request(url, { method, agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

const levelCommands = (commands) => commands.filter(([name]) => name === 'setMute' || name === 'setZoneVolume');

/** An alarm that the stereo, muted or put in standby, silences: quiet, showing `title`. */
function silenceable(fusion, sound, title = 'Silenced until 14:05') {
  const alarm = fusion.sound({
    file: sound,
    onSilence: () => {
      alarm.quiet(title);
      return true;
    },
  });
  return alarm;
}

/**
 * A UDP socket that neither binds nor sends: what it is given to send is
 * kept in `sent`, and hear() hands it a datagram as from an address. Its
 * bind fails with `fails`, an error code, if given.
 */
class FakeUdp extends EventEmitter {
  constructor(options, fails = null) {
    super();
    this.options = options;
    this.fails = fails;
    this.bound = null;
    this.broadcast = false;
    this.closed = false;
    this.sent = []; // { data, port, address }
    this.sendFails = null; // (address) -> the error code a send there fails with, or null
  }

  bind(options, done) {
    this.bound = options;
    setImmediate(() => (this.fails ? this.emit('error', Object.assign(new Error('taken'), { code: this.fails })) : done()));
  }

  setBroadcast(on) {
    this.broadcast = on;
  }

  unref() {}

  send(data, port, address, done) {
    this.sent.push({ data: Buffer.from(data), port, address });
    const code = this.sendFails ? this.sendFails(address) : null;
    if (done) setImmediate(done, code ? Object.assign(new Error(code), { code }) : null);
  }

  close() {
    this.closed = true;
  }

  hear(data, address) {
    this.emit('message', Buffer.from(data), { address, family: 'IPv4', port: 9630, size: data.length });
  }
}

/** A createSocket for FusionNetwork that makes FakeUdps, kept in `sockets`; fails(n) is the nth's bind error code, or null. */
function fakeUdp({ fails = () => null } = {}) {
  const sockets = [];
  return {
    sockets,
    createSocket: (options) => {
      const socket = new FakeUdp(options, fails(sockets.length));
      sockets.push(socket);
      return socket;
    },
  };
}

/** An announcement as a stereo sends it, with made-up values. */
function announcement({ name = 'Saloon', esn = '1234567890', power = 'on', ip = '192.0.2.10', port = '7931', services = null } = {}) {
  const service = services ?? `\t<service name="fusion.audio.server" ip_address="${ip}" port="${port}" version="1.0" />\n`;
  return Buffer.from('<?xml version="1.0" encoding="utf-8"?>\n<server\n' +
    `\tname="${name}"\n\tesn="${esn}"\n\tmodel="Test Model"\n\tservice_count="1"\n\tpower_state="${power}"\n\tnetwork="Wi-Fi"\n>\n` +
    `${service}</server>\n`);
}

// ---- The stereo's protocol ----

const PLAYING = [
  messages.power(true),
  messages.mute(false),
  messages.volumes([9, 9, 9, 9]),
  messages.limits([24, 18, 24, 24]),
  messages.name('Test Stereo'),
  messages.sourceCount(2),
  messages.source({ id: AUX, type: 2, name: 'Aux' }, UPNP),
  messages.source({ id: UPNP, type: 18, name: 'UPnP' }, UPNP),
  messages.media(UPNP, PLAYING_STATE, 30000, 1250),
  messages.title(UPNP, 'Test alarm'),
  messages.progress(UPNP, 1250),
];

const ENDED = [messages.progress(UPNP, 0), messages.media(UPNP, PAUSED_STATE), messages.title(UPNP, '')];

/** A stereo, from what it sent; nothing is connected. */
function heard(...frames) {
  const { clock, time } = controlledClock();
  const network = new FusionNetwork({ clock });
  const stereo = network.stereo('1234567890');
  for (const bytes of frames) stereo.receive(bytes);
  return { network, stereo, time };
}

const read = (list) => list.map((m) => [m.id, m.kind, m.body.toString('hex')]);

test('frame and Deframer: FF, the length, the payload and its XOR; frames split across reads, or several in one, read as sent', () => {
  assert.deepEqual([...frame(Buffer.from([0x20, 0x80, 0x01]))], [0xff, 0x03, 0x00, 0x20, 0x80, 0x01, 0xa1]);
  const stream = Buffer.concat([messages.power(true), messages.name('Saloon'), messages.volumes([1, 2, 3, 4])]);
  const expected = [[0x20, 0x80, '01'], [0x21, 0x80, '0653616c6f6f6e00'], [0x1d, 0x80, '01020304']];
  for (let cut = 0; cut <= stream.length; cut++) {
    const d = new Deframer();
    assert.deepEqual(read([...d.push(stream.subarray(0, cut)), ...d.push(stream.subarray(cut))]), expected, `cut at ${cut}`);
    assert.equal(d.bad, 0);
  }
  const d = new Deframer();
  const bytewise = [];
  for (const byte of stream) bytewise.push(...d.push(Buffer.from([byte])));
  assert.deepEqual(read(bytewise), expected, 'a byte at a time');
});

test('Deframer: bytes before an FF, a frame whose check fails, and a length no frame has dropped and counted, reading going on at the next FF', () => {
  const good = messages.power(true);
  const badCheck = Buffer.from(good);
  badCheck[badCheck.length - 1] ^= 0x55;
  const d = new Deframer();
  assert.deepEqual(read(d.push(Buffer.concat([Buffer.from('noise'), good, badCheck, Buffer.from([0x00, 0x12]), good]))), [[0x20, 0x80, '01'], [0x20, 0x80, '01']]);
  assert.equal(d.bad, 3);

  // Lengths no frame has: under 2, and over MAX_PAYLOAD.
  const short = new Deframer();
  assert.equal(short.push(Buffer.concat([Buffer.from([0xff, 0x01, 0x00]), good])).length, 1);
  assert.equal(short.bad, 2);
  const long = new Deframer();
  const length = MAX_PAYLOAD + 1;
  assert.equal(long.push(Buffer.concat([Buffer.from([0xff, length & 0xff, length >> 8]), good])).length, 1);
  assert.equal(long.bad, 2);

  // The longest frame, waited for: no more than one frame held, then 100 KB of noise dropped, and the next frame read.
  const big = new Deframer();
  assert.deepEqual(big.push(Buffer.concat([Buffer.from([0xff, MAX_PAYLOAD & 0xff, MAX_PAYLOAD >> 8]), Buffer.alloc(MAX_PAYLOAD, 0x41)])), []);
  assert.ok(big._buf.length <= MAX_PAYLOAD + 3, `${big._buf.length} bytes held`);
  assert.deepEqual(big.push(Buffer.alloc(100 * 1024, 0x41)), []);
  assert.equal(big._buf.length, 0);
  assert.equal(big.push(good).length, 1);
});

test('Stereo: its state from its status, the track\'s too, its picture whole once its last piece comes', () => {
  const { network, stereo } = heard(...PLAYING);
  assert.equal(stereo.serial, '1234567890');
  assert.equal(stereo.power, true);
  assert.equal(stereo.mute, false);
  assert.deepEqual(stereo.volumes, [9, 9, 9, 9]);
  assert.deepEqual(stereo.limits, [24, 18, 24, 24]);
  assert.equal(stereo.name, 'Test Stereo');
  assert.equal(stereo.source, UPNP);
  assert.equal(stereo.upnpSource(), UPNP);
  const track = stereo.track(UPNP);
  assert.equal(track.title, 'Test alarm');
  assert.ok(near(track.progress, 1.25));
  assert.equal(track.state, 'playing');

  for (const bytes of ENDED) stereo.receive(bytes);
  assert.deepEqual(stereo.track(UPNP), { title: '', progress: 0, state: 'paused', picture: null }, 'the track ended');

  const seen = [];
  network.watch((s, kind, sourceId) => seen.push(sourceId));
  const [first, last] = messages.picture(UPNP, Buffer.alloc(1500, 0x5a));
  stereo.receive(first);
  assert.equal(stereo.track(UPNP).picture, false, 'not yet whole');
  stereo.receive(last);
  assert.equal(stereo.track(UPNP).picture, true, 'whole');
  stereo.receive(messages.picture(UPNP)[0]);
  assert.equal(stereo.track(UPNP).picture, false, 'none');
  assert.deepEqual(seen, [null, UPNP, UPNP], 'told once whole, or none');
});

test('Stereo: a progress without a position concerns no source; commands, network status and messages it does not read change nothing', () => {
  const { network, stereo, time } = heard(...PLAYING);
  const seen = [];
  network.watch((s, kind, sourceId) => seen.push([kind, sourceId]));
  stereo.receive(frame(Buffer.from([0x09, 0x80, UPNP])));
  stereo.receive(frame(Buffer.from([0x09, 0x80, UPNP, 0x10, 0x27])));
  const later = messages.progress(UPNP, 2500);
  stereo.receive(later.subarray(0, 4));
  stereo.receive(later.subarray(4));
  assert.deepEqual(seen, [['progress', null], ['progress', null], ['progress', UPNP]]);
  assert.ok(near(stereo.track(UPNP).progress, 2.5));

  seen.length = 0;
  time.advance(1000);
  const before = { power: stereo.power, mute: stereo.mute, source: stereo.source, volumes: [...stereo.volumes], sources: stereo.sources.size };
  stereo.receive(Buffer.concat([
    frame(Buffer.from([0x20, 0x00, 0x02])), // a command
    frame(Buffer.from([0x20, 0x40, 0x02])), // a network status
    frame(Buffer.from([0x5b, 0x80, 0x01])), // a status not read
    frame(Buffer.from([0x02, 0x80, AUX, AUX])), // a source too short
  ]));
  assert.equal(stereo.seenAt, time.mono, 'heard all the same');
  stereo.receive(frame(Buffer.from([0x20, 0x80, 0x03]))); // a power state it does not know
  stereo.receive(messages.volumes([5, null, null, null]));
  assert.deepEqual(seen, [['source', null], ['power', null], ['volumes', null]]);
  assert.deepEqual({ power: stereo.power, mute: stereo.mute, source: stereo.source, volumes: [...stereo.volumes], sources: stereo.sources.size },
    { ...before, volumes: [5, 9, 9, 9] }, 'the zones left out (FF) as they were');
  assert.equal(stereo.reportedSince(time.mono, 'volumes', 'volumes0'), true);
  assert.equal(stereo.reportedSince(time.mono, 'volumes1'), false);

  stereo.receive(messages.name(`Sa\u0001loon\t${'y'.repeat(100)}`));
  assert.equal(stereo.name, `Sa loon ${'y'.repeat(56)}`, 'without control characters, 64 characters at most');
});

test('Stereo.upnpSource: by type 18, else by name', () => {
  assert.equal(heard(messages.source({ id: 7, type: 18, name: 'Net' }, 3)).stereo.upnpSource(), 7);
  assert.equal(heard(messages.source({ id: 4, type: 2, name: 'UPnP' }, 3)).stereo.upnpSource(), 4);
  assert.equal(heard(messages.source({ id: 2, type: 2, name: 'Aux' }, 3)).stereo.upnpSource(), null);
});

test('confirms: the UPnP source, unmuted, a raised zone above 0, this attempt\'s title, and progress since it last went back from below 3 s rising 1.5 s or more', () => {
  const { stereo } = heard(...PLAYING);
  const title = 'Anchor alarm 2';
  const evidence = (values, titles = new Map([[UPNP, title]]), sourceId = UPNP) => ({ titles, samples: values.map((value) => ({ sourceId, value })) });
  assert.equal(confirms(stereo, title, evidence([0.5, 1.5, 2.5])), true);
  assert.equal(confirms(stereo, title, evidence([0.5, 1.5])), false, 'risen by 1 s');
  assert.equal(confirms(stereo, title, evidence([3.5, 4.5, 5.5])), false, 'from 3 s or more');
  assert.equal(confirms(stereo, title, evidence([21, 22, 0.25, 1.25, 2.25])), true, 'after a progress from before Play');
  assert.equal(confirms(stereo, title, evidence([2.75, 0.25, 1.25, 2.25])), true, 'from a later value below 3 s');
  assert.equal(confirms(stereo, title, evidence([0, 1, 0.75, 1.75])), false, 'gone back in between');
  assert.equal(confirms(stereo, title, evidence([0, 2, 0])), false, 'gone back since');
  assert.equal(confirms(stereo, title, evidence([0, 2, 0, 1.5])), true, 'risen again since');
  assert.equal(confirms(stereo, title, evidence([0.5, 1.5, 2.5], new Map())), false, 'progress without a title');
  assert.equal(confirms(stereo, title, evidence([0.5, 1.5, 2.5], new Map([[UPNP, 'Anchor alarm']]))), false, 'an earlier attempt\'s title');
  assert.equal(confirms(stereo, title, evidence([0.5, 2.5], new Map([[UPNP, 'ANCHOR ALARM 2']]))), true, 'whatever the case');
  assert.equal(confirms(stereo, title, evidence([0.5, 1.5, 2.5], new Map([[UPNP, title]]), BT)), false, 'another source\'s progress');

  stereo.volumes = [0, 0, 0, 0];
  assert.equal(confirms(stereo, title, evidence([0.5, 2.5]), [12, 12, null, null]), false, 'the zones raised still at 0');
  assert.equal(confirms(stereo, title, evidence([0.5, 2.5]), [0, 0, 0, 0]), true, 'no zone raised');
  stereo.volumes = [0, 0, 7, 0];
  assert.equal(confirms(stereo, title, evidence([0.5, 2.5]), [12, 12, 12, null]), true, 'one zone raised above 0');
  stereo.limits = [0, 0, 24, 24];
  stereo.volumes = [0, 0, 0, 0];
  assert.equal(confirms(stereo, title, evidence([0.5, 2.5]), [12, 12, null, null]), true, 'raised to its limit, 0');

  stereo.mute = true;
  assert.equal(confirms(stereo, title, evidence([0.5, 1.5, 2.5])), false, 'muted');
  stereo.mute = false;
  stereo.source = BT;
  assert.equal(confirms(stereo, title, evidence([0.5, 1.5, 2.5])), false, 'another source playing');
});

test('alarmLevels: one level for every zone, or one per zone (null: left as it is), from 0 to 24', () => {
  assert.deepEqual(alarmLevels(12), [12, 12, 12, 12]);
  assert.deepEqual(alarmLevels([14, null, 30, -2]), [14, null, 24, 0]);
  assert.deepEqual(alarmLevels([10.4]), [10, null, null, null]);
  assert.deepEqual(alarmLevels(null), [null, null, null, null]);
  assert.throws(() => alarmLevels([1, 2, 3, 4, 5]), /4 zones at most/);
  assert.throws(() => alarmLevels('loud'), /not a level/);
});

const NAMES = ['Saloon', 'Cockpit', 'Lounge', 'Bow'].map((name, zone) => messages.zoneName(zone, name));
/** The zones of a stereo on a choice of them: those of stereo 1234567890 numbered `on`. */
const only = (...on) => ({ serial: '1234567890', on });

test('Stereo.zones: by number and name, as it last told them; two linked, one entry; left out, one with no volume, one disabled, and one limited to 0; unknown until it has told them', () => {
  const zones = (...frames) => heard(...frames).stereo.zones();
  const volumes = messages.volumes([9, 0, 9, 9]);
  const named = (...names) => names.map((name) => ({ zones: [['Saloon', 'Cockpit', 'Lounge', 'Bow'].indexOf(name) + 1], name }));
  assert.equal(zones(messages.power(false)), null, 'in standby');
  assert.equal(zones(messages.power(true), volumes, messages.mute(false), messages.settings({ 2: 1 }), messages.limits([24, 24, 24, 24])), null, 'their names yet to come');
  assert.deepEqual(zones(volumes, ...NAMES), named('Saloon', 'Cockpit', 'Lounge', 'Bow'), 'one at 0 too');
  assert.deepEqual(zones(volumes, NAMES[1], messages.zoneName(7, 'No such zone')).map((z) => z.name), ['Zone 1', 'Cockpit', 'Zone 3', 'Zone 4'], 'without names');
  assert.deepEqual(zones(messages.volumes([9, null, 9, null]), ...NAMES), named('Saloon', 'Lounge'));
  assert.deepEqual(zones(messages.limits([24, 24, 0, 24]), volumes, ...NAMES), named('Saloon', 'Cockpit', 'Bow'));
  assert.deepEqual(zones(messages.settings({ 6: 0, 2: 0, 3: 0, 4: 1, 5: 1 }), messages.settings({ 66: 3 }), volumes, ...NAMES), named('Saloon', 'Lounge', 'Bow'));
  assert.deepEqual(zones(messages.settings({ 5: 1 }), volumes, ...NAMES, messages.setting(5, 0)), named('Saloon', 'Cockpit', 'Lounge'), 'a setting changed since');
  const linked = { zones: [1, 2], name: 'Saloon + Cockpit' };
  assert.deepEqual(zones(messages.settings({ 2: 1, 3: 1 }), volumes, ...NAMES), [linked, ...named('Lounge', 'Bow')]);
  assert.deepEqual(zones(messages.settings({ 2: 1, 3: 0 }), volumes, ...NAMES), named('Saloon', 'Lounge', 'Bow'), 'linked to one disabled');
  assert.deepEqual(zones(volumes, NAMES[0], messages.zoneName(0, 'Salon')).map((z) => z.name)[0], 'Salon', 'renamed');
  const long = zones(messages.settings({ 2: 1 }), volumes, messages.zoneName(0, `a\u0001${'x'.repeat(60)}`), messages.zoneName(1, 'y'.repeat(60)))[0].name;
  assert.equal(long, `a ${'x'.repeat(60)} +`, 'without control characters, 64 characters at most');
  // Cut short, or counting more than it has: what came whole is read.
  const cut = [[0x15, 0x80, 2, 0, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0, 5, 0], [0x15, 0x80, 1], [0x14, 0x80, 5, 0, 0, 0], [0x2d, 0x80]].map((bytes) => frame(Buffer.from(bytes)));
  assert.deepEqual(zones(...cut, volumes, ...NAMES), named('Saloon', 'Cockpit', 'Bow'));
});

test('Stereo.zones: as an earlier run kept them until it tells them, with none to choose from too', () => {
  const network = new FusionNetwork({ clock: controlledClock().clock });
  const kept = [{ zones: [1], name: 'Saloon' }, { zones: [2], name: 'Cockpit' }];
  const stereo = network.remember('1234567890', '192.0.2.10', kept);
  assert.deepEqual(stereo.zones(), kept);
  stereo.receive(messages.power(false));
  assert.deepEqual(stereo.zones(), kept, 'in standby');
  stereo.receive(Buffer.concat([messages.volumes([9, 9, 9, null]), ...NAMES]));
  assert.deepEqual(stereo.zones().map((z) => z.name), ['Saloon', 'Cockpit', 'Lounge']);
  stereo.receive(messages.power(false));
  assert.equal(stereo.zones().length, 3, 'in standby again: as it last told them');
  assert.deepEqual(network.remember('2222222222', '192.0.2.11', []).zones(), []);
  assert.equal(network.remember('3333333333', '192.0.2.12').zones(), null);
});

test('Stereo.chosenZones and chosenLevels: silent in each zone not chosen, one linked to a zone chosen with it; every zone with none chosen, with another stereo\'s, or once none of those chosen can sound', () => {
  const { stereo } = heard(messages.volumes([9, 9, 9, 9]), ...NAMES);
  const zones = (choice) => {
    const chosen = stereo.chosenZones(choice);
    return chosen && [...chosen];
  };
  const all = [12, 12, 12, 12];
  assert.deepEqual([zones(only(2, 4)), chosenLevels(stereo, all, only(2, 4))], [[2, 4], [0, 12, 0, 12]]);
  for (const choice of [null, undefined, { serial: '2222222222', on: [2] }]) {
    assert.deepEqual([zones(choice), chosenLevels(stereo, all, choice)], [null, all], JSON.stringify(choice));
  }
  assert.deepEqual(chosenLevels(stereo, [12, null, 12, null], only(1)), [12, null, 0, null], 'zones left as they are');
  assert.deepEqual(chosenLevels(stereo, [12, null, 12, null], only(2)), [12, null, 12, null], 'the one chosen left as it is');
  stereo.receive(messages.setting(3, 0)); // zone 2 disabled since
  assert.deepEqual(chosenLevels(stereo, all, only(2, 4)), [0, 0, 0, 12]);
  assert.deepEqual([zones(only(2)), chosenLevels(stereo, all, only(2))], [null, all], 'none of them left');
  stereo.receive(messages.settings({ 2: 1, 3: 1 }));
  assert.deepEqual([zones(only(2)), zones(only(1, 3)), zones(only(4))], [[1, 2], [1, 2, 3], [4]], 'zones 1 and 2 linked');
  assert.deepEqual(chosenLevels(heard().stereo, all, only(3)), [0, 0, 12, 0], 'a stereo that has not told its zones: as chosen');
});

// ---- Finding stereos on the network ----

test('parseAnnouncement: a stereo\'s serial number, name, model, power and control address, from that address only', () => {
  const saloon = { serial: '1234567890', name: 'Saloon', model: 'Test Model', power: true, ip: '192.0.2.10', port: 7931 };
  assert.deepEqual(parseAnnouncement(announcement(), '192.0.2.10'), saloon);
  assert.deepEqual(parseAnnouncement(announcement(), '::ffff:192.0.2.10'), saloon, 'an IPv4 address as IPv6 gives it');
  assert.deepEqual(parseAnnouncement(announcement({ power: 'off' }), '192.0.2.10'), { ...saloon, power: false }, 'in standby');
  assert.equal(parseAnnouncement(announcement({ power: 'asleep' }), '192.0.2.10').power, null);
  assert.equal(parseAnnouncement(announcement({ name: 'Saloon &amp; Deck' }), '192.0.2.10').name, 'Saloon & Deck');
  const others = '\t<service name="fusion.audio.multiroom" ip_address="192.0.2.10" port="7932" />\n\t<service name="fusion.audio.server" ip_address="192.0.2.10" />\n';
  assert.deepEqual(parseAnnouncement(announcement({ services: others }), '192.0.2.10'), saloon, 'among other services, on port 7931 when it gives none');

  // Another address than the sender's: nothing can point the plugin at another host.
  assert.equal(parseAnnouncement(announcement(), '192.0.2.99'), null);
  assert.equal(parseAnnouncement(announcement({ ip: '127.0.0.1' }), '192.0.2.10'), null);
  assert.equal(parseAnnouncement(announcement(), undefined), null);
  assert.equal(parseAnnouncement(announcement({ ip: '2001:db8::10' }), '2001:db8::10'), null, 'IPv4 only');

  // What is not a stereo's announcement.
  for (const bad of [
    announcement({ services: '\t<service name="fusion.audio.multiroom" ip_address="192.0.2.10" port="7932" />\n' }),
    announcement({ services: '' }),
    announcement({ esn: '' }),
    announcement({ esn: '12 34' }),
    announcement({ esn: 'x'.repeat(65) }),
    announcement({ port: '0' }),
    announcement({ port: '65536' }),
    announcement({ port: '7931.5' }),
    announcement({ port: 'seven' }),
    PROBE,
    Buffer.from([0xff, 0x00, 0x13, 0x37]),
    Buffer.from('<serve esn="1234567890"/>'),
  ]) {
    assert.equal(parseAnnouncement(bad, '192.0.2.10'), null, bad.toString().slice(0, 80));
  }
  assert.equal(parseAnnouncement('<server/>', '192.0.2.10'), null, 'not a datagram');
});

test('parseAnnouncement: no entity expanded, nothing over 4 KB, and hostile text read in linear time', () => {
  const laughs = '<?xml version="1.0"?><!DOCTYPE server [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">]>' +
    '<server name="&lol2;" esn="1234567890" power_state="on"><service name="fusion.audio.server" ip_address="192.0.2.10" port="7931"/></server>';
  assert.equal(parseAnnouncement(Buffer.from(laughs), '192.0.2.10').name, '&lol2;');
  const huge = announcement({ name: 'x'.repeat(MAX_ANNOUNCEMENT) });
  assert.ok(huge.length > MAX_ANNOUNCEMENT);
  assert.equal(parseAnnouncement(huge, '192.0.2.10'), null);
  assert.equal(parseAnnouncement(announcement({ name: `Sa&#1;loon\t${'y'.repeat(100)}` }), '192.0.2.10').name, `Sa loon ${'y'.repeat(56)}`);

  const fill = (unit) => unit.repeat(Math.ceil(MAX_ANNOUNCEMENT / unit.length)).slice(0, MAX_ANNOUNCEMENT - 20);
  for (const body of [`<server ${fill('a')}>`, `<server ${fill('a="')}>`, `<server ${fill('a=')}`, fill('<server '), `<server esn="1"><service ${fill('b')}`]) {
    const start = process.hrtime.bigint();
    assert.equal(parseAnnouncement(Buffer.from(body), '192.0.2.10'), null);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.ok(ms < 100, `${JSON.stringify(body.slice(0, 12))}...: ${ms.toFixed(0)} ms`);
  }
});

test('FusionNetwork: one UDP socket on port 9630, probing 255.255.255.255 port 9631 as it starts and then every minute, and each stereo found at its address', async () => {
  const udp = fakeUdp();
  const { clock, time } = controlledClock();
  assert.equal(TIMING.probeEveryMs, 60 * 1000);
  const network = new FusionNetwork({ clock, createSocket: udp.createSocket, interfaces: () => [], timing: { probeEveryMs: 50 } });
  network.start();
  await until(() => udp.sockets.length === 1 && udp.sockets[0].sent.length > 0, 'the first probe');
  const [socket] = udp.sockets;
  assert.deepEqual(socket.options, { type: 'udp4', reuseAddr: true });
  assert.deepEqual(socket.bound, { address: '0.0.0.0', port: 9630 });
  assert.equal(socket.broadcast, true);
  assert.deepEqual(socket.sent.slice(0, 1).map((s) => [s.data.toString('latin1'), s.address, s.port]), [['fusion.client.probe', '255.255.255.255', 9631]]);
  assert.equal(PROBE.length, 19);

  socket.hear(announcement(), '192.0.2.10');
  assert.equal(network.stereos.length, 1);
  const stereo = network.stereo('1234567890');
  assert.deepEqual([stereo.name, stereo.model, stereo.power, stereo.ip, stereo.port, stereo.seenAt], ['Saloon', 'Test Model', true, '192.0.2.10', 7931, time.mono]);
  assert.equal(stereo.connected, false, 'not connected until an alarm wants it');
  socket.sent.length = 0;
  await until(() => socket.sent.length >= 2, 'the next probe');
  assert.deepEqual(socket.sent.slice(0, 2).map((s) => [s.address, s.port]), [['255.255.255.255', 9631], ['192.0.2.10', 9631]]);

  network.attach();
  network.stop();
  assert.equal(socket.closed, false, 'listening while an alarm is attached');
  socket.sent.length = 0;
  await sleep(120);
  assert.equal(socket.sent.length, 0, 'no more probes once stopped');
  network.detach();
  assert.equal(socket.closed, true);
  assert.equal(udp.sockets.length, 1, 'one socket all along');
});

test('FusionNetwork: each probe also goes to the broadcast address of each of the host\'s networks, none for one without host bits; a failure logged once for each address', async () => {
  assert.equal(directedBroadcast({ address: '192.0.2.10', netmask: '255.255.255.0' }), '192.0.2.255');
  assert.equal(directedBroadcast({ address: '198.51.100.70', netmask: '255.255.255.192' }), '198.51.100.127');
  assert.equal(directedBroadcast({ address: '192.0.2.200', netmask: '255.255.0.0' }), '192.0.255.255');
  assert.equal(directedBroadcast({ address: '203.0.113.5', netmask: '255.255.255.255' }), null, 'no host bits');
  for (const bad of [null, {}, { address: '192.0.2.10' }, { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::' }, { address: '192.0.2.10', netmask: 'x' }]) {
    assert.equal(directedBroadcast(bad), null);
  }

  const udp = fakeUdp();
  const lines = [];
  let listFails = false;
  const network = new FusionNetwork({
    log: (line) => lines.push(line),
    createSocket: udp.createSocket,
    interfaces: () => {
      if (listFails) throw new Error('not now');
      return [
        { address: '192.0.2.10', netmask: '255.255.255.0' }, // Wi-Fi
        { address: '198.51.100.70', netmask: '255.255.255.192' }, // a cable
        { address: '203.0.113.5', netmask: '255.255.255.255' }, // no host bits
        { address: '192.0.2.11', netmask: '255.255.255.0' }, // a second address on the Wi-Fi
      ];
    },
  });
  network.start();
  await until(() => udp.sockets.length === 1 && udp.sockets[0].sent.length === 3, 'the first probe');
  const [socket] = udp.sockets;
  const sent = () => socket.sent.map((s) => [s.data.toString('latin1'), s.address, s.port]);
  assert.deepEqual(sent(), [
    ['fusion.client.probe', '255.255.255.255', 9631],
    ['fusion.client.probe', '192.0.2.255', 9631],
    ['fusion.client.probe', '198.51.100.127', 9631],
  ]);

  // 255.255.255.255 unreachable, as on a host without a default route: logged once, the others probed all the same.
  socket.sendFails = (address) => (address === '255.255.255.255' ? 'ENETUNREACH' : null);
  socket.sent.length = 0;
  network.probe();
  network.probe();
  await sleep(20);
  assert.equal(socket.sent.length, 6);
  assert.deepEqual(lines, ['Fusion: cannot send a probe to 255.255.255.255 (ENETUNREACH)']);

  // Interfaces that cannot be listed: logged once, probing 255.255.255.255 all the same.
  socket.sendFails = null;
  listFails = true;
  socket.sent.length = 0;
  network.probe();
  network.probe();
  assert.deepEqual(sent(), [['fusion.client.probe', '255.255.255.255', 9631], ['fusion.client.probe', '255.255.255.255', 9631]]);
  assert.deepEqual(lines.slice(1), ['Fusion: cannot list the network interfaces (not now): probing 255.255.255.255 only']);
  network.stop();
});

test('localInterfaces: the host\'s IPv4 addresses on the boat\'s network only, as lan.js counts it', () => {
  const v4 = (address, netmask, internal = false) => ({ address, netmask, family: 'IPv4', internal });
  assert.deepEqual(localInterfaces({
    wlan0: [v4('10.10.0.7', '255.255.255.0'), { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false }],
    eth0: [{ ...v4('172.20.1.1', '255.255.0.0'), family: 4 }, v4('203.0.113.5', '255.255.255.0')], // a public address too
    ap0: [v4('169.254.10.20', '255.255.0.0')],
    lo: [v4('127.0.0.1', '255.0.0.0', true)],
    wg0: [v4('10.8.0.2', '255.255.255.0')],
    docker0: [v4('172.17.0.1', '255.255.0.0')],
    tailscale0: [v4('10.64.0.2', '255.255.255.255')],
  }), [
    { address: '10.10.0.7', netmask: '255.255.255.0' },
    { address: '172.20.1.1', netmask: '255.255.0.0' },
    { address: '169.254.10.20', netmask: '255.255.0.0' },
  ]);
  assert.deepEqual(localInterfaces({}), []);
  assert.deepEqual(localInterfaces(null), []);
  assert.ok(Array.isArray(localInterfaces()), 'the host\'s own');
});

test('FusionNetwork: a stereo\'s new address taken, the one that had it no longer there; what is not an announcement, or comes from elsewhere, ignored', async () => {
  const udp = fakeUdp();
  const lines = [];
  const network = new FusionNetwork({ clock: controlledClock().clock, log: (line) => lines.push(line), createSocket: udp.createSocket, interfaces: () => [] });
  network.start();
  await until(() => udp.sockets.length === 1 && udp.sockets[0].sent.length === 1, 'listening');
  const [socket] = udp.sockets;
  const seen = [];
  network.watch((s, kind, sourceId) => seen.push([s.serial, kind, sourceId]));
  network.watch(() => {
    throw new Error('a watcher that fails');
  });
  socket.hear(announcement(), '192.0.2.10');
  socket.hear(announcement({ esn: '2222222222', name: 'Flybridge', ip: '192.0.2.11' }), '192.0.2.11');
  socket.hear(announcement({ ip: '192.0.2.12' }), '192.0.2.12'); // the saloon stereo has moved
  socket.hear(announcement({ ip: '192.0.2.12', power: 'off' }), '192.0.2.12'); // and gone to standby
  socket.hear(announcement({ esn: '3333333333', name: 'Galley', ip: '192.0.2.11' }), '192.0.2.11'); // another has the flybridge's
  assert.deepEqual(Object.fromEntries(network.known.map((s) => [s.serial, s.ip])), { 1234567890: '192.0.2.12', 3333333333: '192.0.2.11' });
  assert.deepEqual(network.stereos.map((s) => s.serial).sort(), ['1234567890', '2222222222', '3333333333']);
  assert.equal(network.stereo('1234567890').power, false);
  assert.deepEqual(seen.map(([serial]) => serial), ['1234567890', '2222222222', '1234567890', '1234567890', '3333333333']);
  assert.ok(seen.every(([, kind, sourceId]) => kind === 'announcement' && sourceId === null));
  assert.deepEqual(lines.filter((line) => !line.endsWith('a watcher that fails')), [
    'Fusion: stereo 1234567890 (Saloon, Test Model) at 192.0.2.10',
    'Fusion: stereo 2222222222 (Flybridge, Test Model) at 192.0.2.11',
    'Fusion: stereo 1234567890 (Saloon, Test Model) at 192.0.2.12',
    'Fusion: stereo 3333333333 (Galley, Test Model) at 192.0.2.11',
  ]);
  assert.equal(lines.filter((line) => line === 'Fusion: a watcher that fails').length, 5);

  seen.length = 0;
  socket.hear(announcement({ esn: '4444444444' }), '192.0.2.99'); // claims 192.0.2.10
  socket.hear(Buffer.alloc(5000, 0x3c), '192.0.2.10');
  socket.hear(PROBE, '192.0.2.20'); // another client looking for stereos
  socket.hear(Buffer.alloc(0), '192.0.2.10');
  assert.deepEqual(seen, []);
  assert.equal(network.stereos.length, 3);

  // A flood of stereos: no more than MAX_STEREOS kept, those kept still heard.
  for (let i = 0; i < 40; i++) socket.hear(announcement({ esn: `S${i}`, ip: `192.0.2.${100 + i}` }), `192.0.2.${100 + i}`);
  assert.equal(network.stereos.length, MAX_STEREOS);
  socket.hear(announcement({ ip: '192.0.2.13' }), '192.0.2.13');
  assert.equal(network.stereo('1234567890').ip, '192.0.2.13');
  network.stop();
});

test('FusionNetwork: UDP port 9630 taken: logged once, tried again at each probe, and logged once it listens', async () => {
  let taken = true;
  const udp = fakeUdp({ fails: () => (taken ? 'EADDRINUSE' : null) });
  const lines = [];
  const network = new FusionNetwork({
    clock: controlledClock().clock, log: (line) => lines.push(line), createSocket: udp.createSocket, interfaces: () => [], timing: { probeEveryMs: 30 },
  });
  network.start();
  await until(() => udp.sockets.length >= 3, 'tried again');
  assert.deepEqual(lines, [
    'Fusion: cannot listen on UDP port 9630 (EADDRINUSE): stereos are not found on the network, and one found before is reached at its last address',
  ]);
  assert.ok(udp.sockets.slice(0, 2).every((s) => s.closed && s.sent.length === 0), 'each closed, nothing sent');
  taken = false;
  await until(() => udp.sockets.some((s) => s.sent.length > 0), 'probing');
  assert.deepEqual(lines.slice(1), ['Fusion: listening for stereos on UDP port 9630']);
  network.stop();
});

test('FusionNetwork.missing: no stereo heard for missingMs, three probes\' time, counted from start()', async () => {
  const udp = fakeUdp();
  const { clock, time } = controlledClock();
  const network = new FusionNetwork({ clock, createSocket: udp.createSocket, interfaces: () => [] });
  assert.equal(network.missing(), true, 'not started, nothing heard');
  network.start();
  assert.ok(TIMING.missingMs > 3 * TIMING.probeEveryMs);
  assert.equal(network.missing(), false, 'just started');
  time.advance(TIMING.missingMs - 1);
  assert.equal(network.missing(), false);
  time.advance(1);
  assert.equal(network.missing(), true);
  await until(() => udp.sockets[0].bound, 'listening');
  udp.sockets[0].hear(announcement({ power: 'off' }), '192.0.2.10');
  assert.equal(network.missing(), false, 'heard, in standby');
  time.advance(TIMING.missingMs);
  assert.equal(network.missing(), true);
  network.stop();
});

test('FusionNetwork: a stereo that stops answering probes, checked at its address once a round: heard while its control port answers, its zones read once, and nothing else sent, logged once; missing once neither answers, and back as it answers again, each told and logged once', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, hidden: true }).start();
  const { clock, time } = controlledClock();
  const lines = [];
  const options = lan.networkOptions;
  const network = new FusionNetwork({
    ...options, clock, log: (line) => lines.push(line), controlPort: fake.port, timing: { ...options.timing, probeEveryMs: 30 },
  });
  t.after(async () => {
    network.stop();
    await fake.close();
    await lan.close();
  });
  const told = [];
  network.watch((s, kind) => {
    if (kind === 'missing' || kind === 'back') told.push([kind, s && s.serial]);
  });
  const stereo = network.remember('1234567890', '127.0.0.1');
  network.start();
  await until(() => stereo.seenAt !== null, 'its control port answering');
  for (let minutes = 0; minutes < 4; minutes++) {
    time.advance(60 * 1000);
    await until(() => stereo.seenAt === time.mono, 'checked again');
  }
  assert.equal(network.missing(), false, 'four minutes on, heard by its checks alone');
  assert.equal(stereo.connected, false);
  assert.deepEqual(fake.frames, ['0100'], 'its status asked for once');
  assert.equal(stereo.zones().length, 4);
  assert.deepEqual(lines, ['Fusion: stereo 1234567890 at 127.0.0.1 answers on its control port, not to probes']);

  await fake.move({ announce: false }); // its control port gone too
  await sleep(100); // the checks under way over
  time.advance(TIMING.missingMs);
  await until(() => told.length === 1, 'missing');
  await sleep(100);
  assert.deepEqual(told, [['missing', null]], 'told once');
  assert.equal(network.missing(), true);

  fake.hidden = false;
  await until(() => told.length === 2, 'back');
  await sleep(100);
  assert.deepEqual(told, [['missing', null], ['back', '1234567890']]);
  assert.equal(network.missing(), false);
  assert.deepEqual(lines.slice(1), [
    'Fusion: no stereo heard for 185 s: missing',
    'Fusion: stereo 1234567890 (Test Stereo, Test Model) at 127.0.0.1',
    'Fusion: stereo 1234567890 at 127.0.0.1: heard again, no longer missing',
  ]);
});

test('FusionNetwork: no check while an alarm is attached, so its connection to the stereo is left alone; checked again once it detaches', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, hidden: true }).start();
  const options = lan.networkOptions;
  const network = new FusionNetwork({ ...options, controlPort: fake.port, timing: { ...options.timing, probeEveryMs: 30 } });
  t.after(async () => {
    network.stop();
    network.detach();
    await fake.close();
    await lan.close();
  });
  const stereo = network.remember('1234567890', '127.0.0.1');
  network.start();
  await until(() => stereo.zonesRead && fake.connections >= 4, 'its zones read, and checked since');
  network.attach();
  const from = fake.received.length;
  stereo.connect();
  await until(() => stereo.connected && fake.commands(from).length > 0, 'the alarm\'s connection open'); // and a check's just before it counted
  const connections = fake.connections;
  const probes = lan.probes.length;
  await until(() => lan.probes.length >= probes + 4, 'rounds');
  assert.equal(fake.connections, connections, 'no check meanwhile');
  assert.equal(fake.clients.size, 1);
  assert.equal(stereo.connected, true);
  assert.deepEqual(fake.commands(from).map(([name]) => name), ['requestStatus'], 'only the alarm\'s');
  network.detach();
  await until(() => fake.connections >= connections + 2, 'checked again');
});

/** A FusionNetwork that looks for stereos on `lan` only, a round every 30 ms; stopped, and the stereos on it closed, as the test ends. */
function searching(t, lan, timing = {}) {
  const options = lan.networkOptions;
  const network = new FusionNetwork({ ...options, timing: { ...options.timing, probeEveryMs: 30, ...timing } });
  t.after(async () => {
    network.stop();
    network.detach();
    for (const stereo of lan.stereos) await stereo.close();
    await lan.close();
  });
  /** Once `n` more rounds are over. */
  network.rounds = async (n) => {
    const probes = lan.probes.length;
    await until(() => lan.probes.length > probes + n, 'rounds');
  };
  return network;
}

test('FusionNetwork: the zones of a stereo that is on read once, on a connection of its own that asks for its status and nothing else; not in standby, and again once it has been', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, power: false }).start();
  const network = searching(t, lan, { probeEveryMs: 150 }); // an answer later than the next probe has it checked, and asked
  const stereo = network.stereo('1234567890');
  const before = { mute: fake.mute, source: fake.source, volumes: [...fake.volumes] };
  network.start();
  await until(() => stereo.power === false, 'heard in standby');
  await network.rounds(3);
  assert.deepEqual(fake.frames, [], 'not asked in standby');
  assert.equal(stereo.zones(), null);

  fake.setPower(true);
  await until(() => stereo.zones() && stereo.zones()[3].name === 'Bow', 'its zones, with their names');
  await until(() => fake.clients.size === 0, 'its connection closed');
  await network.rounds(3);
  assert.deepEqual(fake.frames, ['0100'], 'asked once');
  assert.deepEqual(stereo.zones().map((z) => z.name), ['Saloon', 'Cockpit', 'Lounge', 'Bow']);
  assert.deepEqual(fake.state, { power: true, ...before }, 'as it was');
  assert.equal(stereo.connected, false);

  fake.setPower(false);
  await until(() => stereo.power === false, 'in standby again');
  fake.zoneNames[0] = 'Salon';
  fake.setPower(true);
  await until(() => stereo.zones()[0].name === 'Salon', 'read again');
  await until(() => fake.clients.size === 0, 'closed again');
  await network.rounds(3);
  assert.deepEqual(fake.frames, ['0100', '0100']);
});

test('FusionNetwork: the zones of a stereo just turned on, which tells them a while later, unasked: its connection kept until then; closed at once if it is put in standby first', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, power: false, bootMs: 300 }).start();
  const network = searching(t, lan);
  const stereo = network.stereo('1234567890');
  network.start();
  await until(() => stereo.power === false, 'heard in standby');
  fake.setPower(true);
  await until(() => fake.commands().length === 1, 'asked');
  assert.equal(fake.booting, true, 'starting: its power alone told');
  await network.rounds(2);
  assert.deepEqual([fake.clients.size, stereo.zones()], [1, null], 'waited for');
  fake.setPower(false);
  await until(() => fake.clients.size === 0, 'closed in standby');
  await sleep(300); // over its start
  const asked = fake.commands().length;
  fake.setPower(true);
  await until(() => stereo.zones() !== null, 'its zones');
  assert.equal(fake.commands().length, asked + 1, 'asked once');
  await until(() => fake.clients.size === 0, 'closed');
});

test('FusionNetwork: the zones of a stereo whose names come after their volumes: waited for', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, silent: ['zoneNames'] }).start();
  const network = searching(t, lan);
  const stereo = network.stereo('1234567890');
  network.start();
  await until(() => stereo.reportedAt.has('volumes'), 'its volumes');
  await sleep(300);
  assert.equal(stereo.zones(), null, 'not told yet');
  fake.silent.clear();
  fake.report('zoneNames');
  await until(() => stereo.zones() !== null, 'their names');
  assert.deepEqual([stereo.zones()[3].name, fake.commands().length], ['Bow', 1]);
});

test('FusionNetwork: the zones of a stereo that tells them no names: by number, once zonesMs are over', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, silent: ['zoneNames'] }).start();
  const network = searching(t, lan);
  const stereo = network.stereo('1234567890');
  network.start();
  await until(() => stereo.zones() !== null, 'its zones');
  assert.deepEqual(stereo.zones().map((z) => z.name), ['Zone 1', 'Zone 2', 'Zone 3', 'Zone 4']);
  await network.rounds(3);
  assert.equal(fake.commands().length, 1, 'asked once');
});

test('FusionNetwork: a stereo whose connection is lost before zonesMs: its zones read again as it is next heard', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, silent: ['zoneNames'] }).start();
  const network = searching(t, lan);
  const stereo = network.stereo('1234567890');
  network.start();
  await until(() => stereo.reportedAt.has('volumes'), 'its volumes');
  fake.silent.clear();
  fake.disconnectAll();
  await until(() => stereo.zones() !== null, 'read again');
  assert.deepEqual([stereo.zones()[3].name, fake.commands().length], ['Bow', 2]);
});

test('FusionNetwork: a stereo that is on and tells no zones within zonesMs has none to choose from, until it tells them; one whose zones an earlier run kept has those', async (t) => {
  const lan = await new FakeLan().start();
  const silent = ['volumes', 'zoneNames'];
  const fake = await new FakeStereo({ lan, silent }).start();
  const other = await new FakeStereo({ lan, serial: '2222222222', silent }).start();
  const network = searching(t, lan);
  const stereo = network.stereo('1234567890');
  const kept = [{ zones: [1], name: 'Saloon' }, { zones: [2], name: 'Cockpit' }];
  network.remember('2222222222', '127.0.0.1', kept);
  const told = new Set();
  network.watch((s, kind) => kind === 'zones' && told.add(s.serial));
  network.start();
  await until(() => told.size === 2, 'both asked for zonesMs');
  assert.deepEqual([stereo.zones(), network.stereo('2222222222').zones()], [[], kept]);
  for (const s of [fake, other]) s.silent.clear();
  await until(() => stereo.zones().length === 4 && network.stereo('2222222222').zones().length === 4, 'asked again, and told');
});

test('FusionNetwork: the zones of a stereo last heard in standby, on since and no longer announcing itself: read as it is next checked, whatever it tells before its power', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, power: false }).start();
  const network = searching(t, lan);
  const stereo = network.stereo('1234567890');
  network.start();
  await until(() => stereo.power === false, 'heard in standby');
  fake.hidden = true;
  fake.server.on('connection', (socket) => socket.write(messages.name('Test Stereo'))); // before it answers, as an MS-RA770 tells something first
  fake.setPower(true);
  await until(() => stereo.zones() !== null && stereo.power === true, 'its zones, and its power');
});

test('FusionNetwork: the zones of a stereo that tells nothing: its connection closed after zonesMs, and opened again as it is next heard; ended at once as an alarm attaches, and none while it is', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan }).start();
  fake.stalled = true;
  const network = searching(t, lan, { zonesMs: 100 });
  const stereo = network.stereo('1234567890');
  network.start();
  await until(() => fake.connections >= 3, 'asked again');
  assert.ok(fake.clients.size <= 1, 'one at a time');
  await until(() => fake.clients.size === 1, 'asked once more');
  network.attach();
  await until(() => fake.clients.size === 0, 'ended');
  const { connections } = fake;
  await network.rounds(3);
  assert.equal(fake.connections, connections, 'none while an alarm is attached');
  assert.equal(stereo.zones(), null);
  fake.stalled = false;
  network.detach();
  await until(() => stereo.zones() !== null, 'read once it detaches');
});

test('FusionNetwork: the zones of a stereo whose address another takes as they are read: what answers there not taken for its own', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan }).start();
  const network = searching(t, lan, { probeEveryMs: 60 * 1000 });
  fake.stalled = true;
  const stereo = network.stereo('1234567890');
  network.start();
  await until(() => fake.commands().length === 1, 'asked');
  fake.hidden = true;
  lan.send(fake.announcement().replace('esn="1234567890"', 'esn="2222222222"'));
  await until(() => stereo.ip === null, 'its address another\'s');
  fake.stalled = false;
  fake.report('volumes');
  await until(() => fake.clients.size <= 1 && network.stereo('2222222222').zones() !== null, 'read for the other');
  assert.equal(stereo.zones(), null);
});

test('FusionNetwork: with no stereo heard over a round, by probe or check, the stereos\' players searched for, from the interfaces on the boat\'s network: at that round, then each searchEveryMs while none is; never while one answers probes, nor at a round while an alarm is attached; for an alarm, at most once each probeEveryMs', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan }).start();
  const { clock, time } = controlledClock();
  let searches = 0;
  const from = new Set();
  const upnp = {
    search: async ({ addresses }) => {
      searches += 1;
      from.add(JSON.stringify(addresses()));
      return [];
    },
    describe: async () => [],
  };
  const options = lan.networkOptions;
  const network = new FusionNetwork({
    ...options, clock, upnp, interfaces: LOOPBACK_LAN, controlPort: fake.port, timing: { ...options.timing, probeEveryMs: 30 },
  });
  t.after(async () => {
    network.stop();
    network.detach();
    await fake.close();
    await lan.close();
  });
  const rounds = async (n) => {
    const from = lan.probes.length;
    await until(() => lan.probes.length >= from + n, `${n} rounds`);
  };
  const stereo = network.stereo('1234567890');
  network.start();
  for (let i = 0; i < 4; i++) {
    const at = time.mono;
    await until(() => stereo.seenAt === at, 'its answer to the round\'s probe');
    time.advance(60 * 1000);
    await rounds(1);
  }
  assert.equal(searches, 0, 'none while it answers probes');

  // It answers neither probes nor checks: searched for at the round after a whole one without it.
  fake.hidden = true;
  await fake.move({ announce: false });
  await rounds(2);
  time.advance(60 * 1000);
  await until(() => searches === 1, 'the first search');
  await rounds(3);
  time.advance(TIMING.searchEveryMs - 1);
  await rounds(3);
  assert.equal(searches, 1, 'not again before searchEveryMs');
  time.advance(1);
  await until(() => searches === 2, 'again after searchEveryMs');

  network.attach();
  time.advance(TIMING.searchEveryMs);
  await rounds(3);
  assert.equal(searches, 2, 'none at a round while an alarm is attached');
  network.search();
  await until(() => searches === 3, 'searched for the alarm');
  time.advance(29);
  network.search();
  await sleep(50);
  assert.equal(searches, 3, 'not again for it within probeEveryMs');
  time.advance(1);
  network.search();
  await until(() => searches === 4, 'again for it once probeEveryMs have passed');
  network.detach();
  time.advance(TIMING.searchEveryMs);
  await until(() => searches === 5, 'searched once it detaches');
  assert.deepEqual([...from], ['["127.0.0.1"]'], 'from the interfaces on the boat\'s network');

  // Heard again, then not: searched for at once, not after searchEveryMs.
  fake.hidden = false;
  fake.announce();
  await until(() => stereo.ip === '127.0.0.1' && stereo.seenAt === time.mono, 'heard again');
  await rounds(2);
  fake.hidden = true;
  await fake.move({ announce: false });
  time.advance(60 * 1000);
  await rounds(2);
  time.advance(60 * 1000);
  await until(() => searches === 6, 'searched again at once');
});

test('FusionNetwork: a stereo found through its UPnP player at the address it gives, once its control port answers there, told as found and logged once; players of other makers, or without a serial number, not taken', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, hidden: true }).start();
  const ssdp = await new FakeSsdp().start();
  const player = await new FakeRenderer({ stereo: fake, ssdp }).start();
  const tv = await new FakeRenderer({ ssdp, udn: 'uuid:00000000-0000-4000-8000-0000000000aa', name: 'Television', manufacturer: 'Other Maker', serial: 'TV1' }).start();
  const unnamed = await new FakeRenderer({ ssdp, udn: 'uuid:00000000-0000-4000-8000-0000000000bb', name: 'Other Stereo', serial: '' }).start();
  const lines = [];
  const options = lan.networkOptions;
  // None of the Upnp's own addresses: the search goes from the network's interfaces.
  const upnp = new Upnp({ ...ssdp.upnpOptions, addresses: () => [] });
  const network = new FusionNetwork({
    ...options, log: (line) => lines.push(line), upnp, interfaces: LOOPBACK_LAN, controlPort: fake.port,
    timing: { ...options.timing, probeEveryMs: 60 },
  });
  t.after(async () => {
    network.stop();
    for (const r of [player, tv, unnamed]) await r.close();
    await ssdp.close();
    await fake.close();
    await lan.close();
  });
  const found = [];
  network.watch((s, kind) => kind === 'found' && found.push([s.serial, s.ip]));
  network.start();
  await until(() => found.length === 1, 'found');
  await until(() => network.stereo('1234567890').zonesRead, 'checked there, and its zones read');
  await sleep(300); // rounds that check it there
  assert.deepEqual(found, [['1234567890', '127.0.0.1']]);
  assert.deepEqual(network.known.map((s) => s.serial), ['1234567890']);
  assert.notEqual(network.stereo('1234567890').seenAt, null);
  assert.deepEqual(fake.frames, ['0100'], 'its status asked for once');
  assert.deepEqual(lines, ['Fusion: stereo 1234567890 found through its UPnP player at 127.0.0.1: it does not answer probes']);
  assert.equal(ssdp.searches.length > 0, true);
});

test('FusionNetwork: a stereo back, announcing a new address: logged and told there', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, hidden: true }).start();
  const { clock, time } = controlledClock();
  const lines = [];
  const options = lan.networkOptions;
  const network = new FusionNetwork({
    ...options, clock, log: (line) => lines.push(line), controlPort: fake.port, timing: { ...options.timing, probeEveryMs: 30 },
  });
  t.after(async () => {
    network.stop();
    await fake.close();
    await lan.close();
  });
  const told = [];
  network.watch((s, kind) => kind === 'back' && told.push(s.ip));
  network.remember('1234567890', '127.0.0.2'); // its old address, where nothing answers on loopback
  network.start();
  time.advance(TIMING.missingMs);
  await until(() => lines.includes('Fusion: no stereo heard for 185 s: missing'), 'missing');
  fake.hidden = false;
  fake.announce();
  await until(() => told.length === 1, 'back');
  assert.deepEqual(told, ['127.0.0.1']);
  assert.ok(lines.includes('Fusion: stereo 1234567890 at 127.0.0.1: heard again, no longer missing'));
});

test('FusionNetwork: nothing described of a search that ends once discovery has stopped; with an alarm attached, what it finds is described', async (t) => {
  const lan = await new FakeLan().start();
  const answers = [];
  const described = [];
  const upnp = {
    search: () => new Promise((resolve) => answers.push(resolve)),
    describe: async (location) => {
      described.push(location);
      return [];
    },
  };
  const network = new FusionNetwork({ ...lan.networkOptions, upnp });
  t.after(async () => {
    network.stop();
    network.detach();
    await lan.close();
  });
  const location = 'http://127.0.0.1:9/description.xml';
  network.start();
  network.search();
  network.stop();
  answers[0]([{ location }]);
  await sleep(20);
  assert.deepEqual(described, []);
  network.attach();
  network.search();
  answers[1]([{ location }]);
  await until(() => described.length === 1, 'described');
});

test('Stereo: commands sent as frames once its connection opens, after a status request; none kept once disconnected; values that are not bytes refused', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan }).start();
  const network = new FusionNetwork({ ...lan.networkOptions, controlPort: fake.port });
  t.after(async () => {
    network.detach();
    network.stop();
    await fake.close();
    await lan.close();
  });
  network.attach();
  const stereo = network.remember('1234567890', '127.0.0.1');
  assert.equal(network.remember('1234567890', '192.0.2.10').ip, '127.0.0.1', 'an address it has kept');
  stereo.setMute(true); // not connected: dropped
  stereo.connect();
  stereo.setZoneVolume(1, 9); // sent once it opens
  stereo.setSource(AUX);
  await until(() => fake.received.length === 3, 'three commands');
  assert.deepEqual(fake.frames, ['0100', '18000109', '020006']);
  assert.equal(fake.bad, 0);
  await until(() => stereo.reportedSince(0, 'power', 'mute', 'source', 'volumes') && stereo.source === AUX && stereo.volumes[1] === 9, 'its status');
  assert.equal(stereo.connected, true);
  assert.throws(() => stereo.setZoneVolume(0, 256), /volume: 256 is not a byte/);
  assert.throws(() => stereo.setSource(-1), /source: -1 is not a byte/);
  assert.throws(() => stereo.setZoneVolume(1.5, 3), /zone: 1.5 is not a byte/);

  stereo.disconnect();
  stereo.setPower(false);
  await until(() => fake.clients.size === 0, 'closed');
  await sleep(100);
  assert.equal(fake.received.length, 3, 'nothing sent once disconnected');
  assert.equal(fake.connections, 1, 'not opened again');
  assert.equal(stereo.connected, false);
});

test('Stereo: while its connection is open, its power as the connection reports it, not as an older announcement has it', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, heartbeatMs: 0 }).start();
  const network = new FusionNetwork({ ...lan.networkOptions, controlPort: fake.port });
  t.after(async () => {
    network.detach();
    network.stop();
    await fake.close();
    await lan.close();
  });
  const announced = [];
  network.watch((s, kind) => {
    if (kind === 'announcement') announced.push(s.power);
  });
  network.attach();
  network.probe();
  await until(() => announced.length === 1, 'the stereo heard');
  const stereo = network.stereo(fake.serial);
  stereo.connect();
  await until(() => stereo.connected && stereo.reportedSince(0, 'mute'), 'its status, on its connection');

  lan.send(fake.announcement({ power: false })); // sent before it woke, heard after
  await until(() => announced.length === 2, 'the older announcement heard');
  assert.equal(stereo.power, true, 'as its connection reports');

  stereo.disconnect();
  lan.send(fake.announcement({ power: false }));
  await until(() => announced.length === 3, 'heard again, no connection open');
  assert.equal(stereo.power, false, 'as announced');
});

test('Stereo: a connection that cannot open, or goes silent, logged once and opened again until the stereo is heard, probing meanwhile', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, heartbeatMs: 50, hidden: true }).start();
  const lines = [];
  const network = new FusionNetwork({
    ...lan.networkOptions,
    controlPort: await freePort(),
    log: (line) => lines.push(line),
    timing: { connectMs: 1000, reconnectMs: 30, deadMs: 200 },
  });
  t.after(async () => {
    network.detach();
    await fake.close();
    await lan.close();
  });
  network.attach();
  const stereo = network.remember('1234567890', '127.0.0.1');
  stereo.connect();
  await sleep(200);
  assert.deepEqual(lines, ['Fusion: stereo 1234567890 at 127.0.0.1: ECONNREFUSED; connecting again']);
  assert.ok(lan.probes.length >= 2, 'probing while it fails, for where it is now');

  fake.hidden = false; // it answers the next probe, with its port
  await until(() => lines.includes('Fusion: stereo 1234567890 at 127.0.0.1: connected again'), 'connected at the port it announced');
  assert.equal(stereo.port, fake.port);
  assert.equal(stereo.connected, true);

  fake.stalled = true;
  await until(() => lines.includes('Fusion: stereo 1234567890 at 127.0.0.1: nothing heard for 0.2 s; connecting again'), 'the silent connection ended');
  const connections = fake.connections;
  await until(() => fake.connections >= connections + 2, 'opened again, and again');
  assert.equal(lines.filter((line) => line.includes('connecting again')).length, 2, 'each failure logged once');
  fake.stalled = false;
  await until(() => lines.filter((line) => line.endsWith('connected again')).length === 2, 'heard again');
});

test('Stereo: after disconnect(), the next connect() logs its own first failure', async (t) => {
  const lan = await new FakeLan().start();
  const lines = [];
  const network = new FusionNetwork({
    ...lan.networkOptions,
    controlPort: await freePort(),
    log: (line) => lines.push(line),
    timing: { connectMs: 1000, reconnectMs: 30 },
  });
  t.after(async () => {
    network.detach();
    await lan.close();
  });
  network.attach();
  const stereo = network.remember('1234567890', '127.0.0.1');
  const refused = () => lines.filter((line) => line === 'Fusion: stereo 1234567890 at 127.0.0.1: ECONNREFUSED; connecting again').length;
  stereo.connect();
  await until(() => refused() === 1, 'the first failure logged');
  await sleep(150);
  assert.equal(refused(), 1, 'logged once while it keeps failing');
  stereo.disconnect();
  stereo.connect();
  await until(() => refused() === 2, 'the next connection\'s failure logged');
  await sleep(150);
  assert.equal(refused(), 2, 'and once only');
  assert.equal(lines.some((line) => line.endsWith('connected again')), false, 'never connected');
});

test('Stereo: a connection whose bytes cannot be read, after the start of a frame that never ends: dropped once deadMs pass, and opened again', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, heartbeatMs: 20 }).start();
  const lines = [];
  const network = new FusionNetwork({
    ...lan.networkOptions,
    controlPort: fake.port,
    log: (line) => lines.push(line),
    timing: { connectMs: 1000, reconnectMs: 30, deadMs: 200 },
  });
  t.after(async () => {
    network.detach();
    await fake.close();
    await lan.close();
  });
  network.attach();
  const stereo = network.remember('1234567890', '127.0.0.1');
  stereo.connect();
  await until(() => stereo.connected && stereo.power === true, 'connected');
  // A frame of 8000 bytes begins: the heartbeats after it are read as its payload, for minutes.
  for (const client of fake.clients) client.write(Buffer.from([0xff, 0x40, 0x1f]));
  await until(() => lines.includes('Fusion: stereo 1234567890 at 127.0.0.1: nothing heard for 0.2 s; connecting again'), 'dropped');
  await until(() => lines.includes('Fusion: stereo 1234567890 at 127.0.0.1: connected again'), 'opened again, and read');
  assert.equal(fake.connections, 2);
});

test('Stereo: wanted, its address taken by another stereo: probing until it is found where it is now, and connected there', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan }).start();
  const network = new FusionNetwork(lan.networkOptions);
  t.after(async () => {
    network.detach();
    await fake.close();
    await lan.close();
  });
  network.attach();
  network.probe();
  await until(() => network.stereos.length === 1, 'heard');
  const stereo = network.stereo(fake.serial);
  stereo.connect();
  await until(() => stereo.connected && fake.clients.size === 1, 'connected');

  // It moves without a word, and another stereo announces the address it had.
  fake.hidden = true;
  const old = fake.port;
  await fake.move({ announce: false });
  lan.send(new FakeStereo({ serial: '2222222222', name: 'Other' }).announcement({ port: old }));
  await until(() => stereo.ip === null, 'its address taken');
  const probes = lan.probes.length;
  await sleep(150);
  assert.ok(lan.probes.length >= probes + 2, 'probing for it');
  assert.equal(stereo.connected, false);

  fake.hidden = false; // it answers the next probe, from where it is now
  await until(() => stereo.connected && stereo.port === fake.port && fake.clients.size === 1, 'connected where it is now');
  assert.deepEqual([network.stereo('2222222222').ip, network.stereo('2222222222').port], ['127.0.0.1', old]);
});

// ---- UPnP ----

const DESCRIPTION = '<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0"><URLBase>http://10.1.1.5:4000/base/</URLBase><device>' +
  '<deviceType>urn:schemas-upnp-org:device:MediaServer:1</deviceType><friendlyName>Box</friendlyName><UDN>uuid:box</UDN>' +
  '<deviceList><device><deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType><friendlyName>Cabin &amp; Deck</friendlyName>' +
  '<manufacturer>Fusion Entertainment</manufacturer><serialNumber> 42 </serialNumber><UDN>uuid:cabin</UDN><serviceList>' +
  '<service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><controlURL>ctl/avt</controlURL></service>' +
  '</serviceList></device><device><deviceType>urn:schemas-upnp-org:device:MediaRenderer:2</deviceType><UDN>uuid:elsewhere</UDN><serviceList>' +
  '<service><serviceType>urn:schemas-upnp-org:service:AVTransport:2</serviceType><controlURL>http://10.9.9.9/avt</controlURL></service>' +
  '</serviceList></device></deviceList></device></root>';

test('parseDescription: renderers with an AVTransport, embedded ones too, their control URL on the describing host only', () => {
  const renderers = parseDescription(DESCRIPTION, 'http://10.1.1.5:4000/desc.xml');
  assert.equal(renderers.length, 1);
  assert.deepEqual(renderers[0], {
    udn: 'uuid:cabin',
    friendlyName: 'Cabin & Deck',
    manufacturer: 'Fusion Entertainment',
    modelName: null,
    serialNumber: '42',
    location: 'http://10.1.1.5:4000/desc.xml',
    address: '10.1.1.5',
    controlURL: 'http://10.1.1.5:4000/base/ctl/avt',
    serviceType: 'urn:schemas-upnp-org:service:AVTransport:1',
  });
  assert.deepEqual(parseDescription('<html>not a description', 'http://10.1.1.5/'), []);
});

test('parseXml: elements read 32 deep, the content of deeper ones kept by the deepest read', () => {
  const tree = parseXml(`<root>${'<a>'.repeat(100)}deep${'</a>'.repeat(100)}<b>after</b></root>`);
  let el = tree.children[0];
  for (let depth = 1; depth < 32; depth++) el = el.children[0];
  assert.equal(el.name, 'a');
  assert.equal(el.text, 'deep');
  assert.ok(el.children.every((c) => c.children.length === 0), 'nothing read deeper');
  assert.equal(tree.children[0].children.find((c) => c.name === 'b').text, 'after');
});

test('parseXml: 256 KB of unclosed tags, comments or CDATA read in linear time; documents as before', () => {
  const size = 256 * 1024;
  const fill = (unit) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  for (const body of [`<${'a'.repeat(size - 1)}`, fill('<!--'), fill('<a b'), fill('<![CDATA['), fill('<?')]) {
    const start = process.hrtime.bigint();
    parseXml(body);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.ok(ms < 500, `${JSON.stringify(body.slice(0, 10))}...: ${ms.toFixed(0)} ms`);
  }
  assert.equal(parseXml('<a>x</a><!-- <b>y</b>').children.length, 1, 'an unclosed comment runs to the end');
  assert.equal(parseXml('<a><![CDATA[<b>y</b>').children[0].text, '<b>y</b>', 'so does CDATA');
  const doc = parseXml('<?xml version="1.0"?><!DOCTYPE r><r a="1/2"><b/><c x="y" /><!-- <e/> --><d>t&amp;u</d></r>').children[0];
  assert.deepEqual(doc.children.map((c) => [c.name, c.text, c.children.length]), [['b', '', 0], ['c', '', 0], ['d', 't&u', 0]]);
});

test('parseAnswer: an SSDP answer, its headers in any case, its description on the host that answered', () => {
  const answer = 'HTTP/1.1 200 OK\r\nLocation: http://10.1.1.5:52001/d.xml\r\nUSN: uuid:abc::urn:schemas-upnp-org:device:MediaRenderer:1\r\nst: urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n';
  assert.deepEqual(parseAnswer(answer, '10.1.1.5'), { location: 'http://10.1.1.5:52001/d.xml', udn: 'uuid:abc', st: 'urn:schemas-upnp-org:device:MediaRenderer:1', from: '10.1.1.5' });
  assert.equal(parseAnswer(answer, '10.1.1.6'), null, 'a description elsewhere');
  assert.equal(parseAnswer(answer.replace('200 OK', '404 Not Found'), '10.1.1.5'), null);
  assert.equal(parseAnswer('NOTIFY * HTTP/1.1\r\nLocation: http://10.1.1.5/d.xml\r\n\r\n', '10.1.1.5'), null);
});

test('parseFault and didl: a UPnP error, and metadata escaped for the renderer', () => {
  assert.deepEqual(parseFault('<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>402</errorCode><errorDescription>Invalid Args</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>'),
    { code: 402, description: 'Invalid Args' });
  assert.equal(parseFault('<html>500</html>'), null);
  const metadata = didl({ title: 'Drag & <drop>', artist: 'Boat', url: 'http://10.1.1.2:5000/a.mp3?x=1&y=2', mime: 'audio/mpeg' });
  assert.match(metadata, /<dc:title>Drag &amp; &lt;drop&gt;<\/dc:title>/);
  assert.match(metadata, /<upnp:artist>Boat<\/upnp:artist>/);
  assert.doesNotMatch(metadata, /upnp:album/);
  assert.match(metadata, /<upnp:class>object\.item\.audioItem\.musicTrack<\/upnp:class>/);
  assert.match(metadata, /<res protocolInfo="http-get:\*:audio\/mpeg:\*">http:\/\/10\.1\.1\.2:5000\/a\.mp3\?x=1&amp;y=2<\/res>/);
});

const R = (o) => ({ udn: 'uuid:a', friendlyName: 'Test Stereo', manufacturer: 'Fusion Entertainment', serialNumber: '111', ...o });

test('pairRenderer: the UDN given, else the serial number, else the address, else the name, else the only Fusion renderer; never one with another serial number', () => {
  const a = R({ udn: 'uuid:a', serialNumber: '111', friendlyName: 'Test Stereo' });
  const b = R({ udn: 'uuid:b', serialNumber: '222', friendlyName: 'Flybridge' });
  const tv = R({ udn: 'uuid:tv', manufacturer: 'Other Maker', serialNumber: '333', friendlyName: 'Television' });
  assert.deepEqual(pairRenderer([a, b, tv], { udn: 'UUID:B' }), { renderer: b, by: 'udn' });
  assert.match(pairRenderer([a, tv], { udn: 'uuid:b', serial: '111' }).error, /uuid:b not found/, 'a UDN given and not found: no other');
  assert.deepEqual(pairRenderer([a, b, tv], { serial: '222', name: 'Test Stereo' }), { renderer: b, by: 'serial' });
  assert.deepEqual(pairRenderer([a, b, tv], { name: 'test stereo' }), { renderer: a, by: 'name' });
  assert.deepEqual(pairRenderer([a, tv], {}), { renderer: a, by: 'only' });
  assert.deepEqual(pairRenderer([a, tv], { name: 'Nowhere' }), { renderer: a, by: 'only' });
  const namesake = R({ udn: 'uuid:tv2', manufacturer: 'Other Maker', serialNumber: '444', friendlyName: 'Flybridge' });
  assert.deepEqual(pairRenderer([a, namesake], { name: 'Flybridge' }), { renderer: a, by: 'only' }, 'a name only among Fusion renderers');
  assert.deepEqual(pairRenderer([namesake, b], { serial: '444' }), { renderer: namesake, by: 'serial' });
  assert.match(pairRenderer([a, b, tv], { name: 'Nowhere' }).error, /2 Fusion renderers/);
  assert.match(pairRenderer([tv], {}).error, /no Fusion renderer/);
  assert.match(pairRenderer([], {}).error, /no Fusion renderer/);

  // A renderer with another serial number than the stereo's is another stereo's.
  assert.match(pairRenderer([b], { serial: '999' }).error, /no Fusion renderer/);
  assert.match(pairRenderer([b], { serial: '999', name: 'Flybridge' }).error, /no Fusion renderer/);
  const unnumbered = R({ udn: 'uuid:c', serialNumber: null, friendlyName: 'Helm' });
  assert.deepEqual(pairRenderer([b, unnumbered], { serial: '999' }), { renderer: unnumbered, by: 'only' });

  // At the stereo's address: the only Fusion renderer there without another serial number.
  const here = R({ udn: 'uuid:h', serialNumber: null, friendlyName: 'Helm', address: '192.0.2.10' });
  const there = R({ udn: 'uuid:t', serialNumber: null, friendlyName: 'Test Stereo', address: '192.0.2.11' });
  assert.deepEqual(pairRenderer([here, there], { serial: '999', name: 'Test Stereo', address: '192.0.2.10' }), { renderer: here, by: 'address' });
  assert.deepEqual(pairRenderer([here, there], { serial: '999', name: 'Test Stereo', address: '192.0.2.12' }), { renderer: there, by: 'name' }, 'none there');
  const twin = R({ udn: 'uuid:w', serialNumber: null, friendlyName: 'Test Stereo', address: '192.0.2.10' });
  assert.deepEqual(pairRenderer([here, twin], { name: 'Test Stereo', address: '192.0.2.10' }), { renderer: twin, by: 'name' }, 'two there');
  const numbered = R({ udn: 'uuid:n', serialNumber: '222', address: '192.0.2.10' });
  assert.match(pairRenderer([numbered], { serial: '999', address: '192.0.2.10' }).error, /no Fusion renderer/, 'another serial number there');
  assert.deepEqual(pairRenderer([a, numbered], { serial: '222', address: '192.0.2.99' }), { renderer: numbered, by: 'serial' }, 'the serial number first');
  const tvHere = R({ udn: 'uuid:tv3', manufacturer: 'Other Maker', serialNumber: null, address: '192.0.2.10' });
  assert.deepEqual(pairRenderer([tvHere, there], { address: '192.0.2.10' }), { renderer: there, by: 'only' }, 'Fusion renderers only');
});

test('Upnp.find: renderers found by SSDP on the target given, paired; with a UDN, found again wherever it moved', async (t) => {
  const ssdp = await new FakeSsdp().start();
  const fusion = await new FakeRenderer({ ssdp }).start();
  const tv = await new FakeRenderer({ ssdp, udn: 'uuid:00000000-0000-4000-8000-0000000000aa', name: 'Television', manufacturer: 'Other Maker', serial: 'TV1' }).start();
  t.after(async () => {
    await fusion.close();
    await tv.close();
    await ssdp.close();
  });
  const upnp = new Upnp(ssdp.upnpOptions);
  const found = await upnp.find({ serial: '1234567890' });
  assert.equal(found.by, 'serial');
  assert.equal(found.renderer.udn, fusion.udn);
  assert.equal(found.renderer.controlURL, `http://127.0.0.1:${fusion.listeners[0].port}/control/transport`);
  assert.deepEqual(ssdp.searches.slice(0, 1), ['urn:schemas-upnp-org:device:MediaRenderer:1']);

  await fusion.restart();
  const again = await upnp.find({ udn: fusion.udn });
  assert.equal(again.renderer.location, fusion.location, 'the new port');
  assert.match((await upnp.find({ udn: 'uuid:gone' })).error, /not found/);

  // Answering on two ports: the one not to avoid, with or without a UDN.
  const old = fusion.location;
  await fusion.restart({ lingerMs: 5000 });
  assert.equal((await upnp.find({ serial: '1234567890', avoid: [old] })).renderer.location, fusion.location);
  assert.equal((await upnp.find({ serial: '1234567890', avoid: [fusion.location] })).renderer.location, old);
  assert.equal((await upnp.find({ udn: fusion.udn, avoid: [old] })).renderer.location, fusion.location);

  // A description that cannot be read: its location given back.
  fusion.broken = true;
  const failed = await upnp.find({ udn: fusion.udn, avoid: [old] });
  assert.match(failed.error, /HTTP 500/);
  assert.equal(failed.location, fusion.location);
});

test('Upnp.search: 32 answers kept, the latest for each location and UDN, and those for a UDN wanted besides; as many descriptions read', async (t) => {
  const ssdp = await new FakeSsdp().start();
  t.after(() => ssdp.close());
  const at = (i) => ({ udn: `uuid:${i}`, locations: [`http://127.0.0.1:${20000 + i}/d.xml`] });
  // 40 renderers, one of them answering twice early on, and another UDN at the first location.
  ssdp.renderers.push(...Array.from({ length: 40 }, (_, i) => at(i)));
  ssdp.renderers.splice(10, 0, at(5));
  ssdp.renderers.push({ udn: 'uuid:0b', locations: at(0).locations });
  const upnp = new Upnp(ssdp.upnpOptions);
  const answers = await upnp.search();
  assert.deepEqual(answers.map((a) => a.udn).sort(), Array.from({ length: 32 }, (_, i) => `uuid:${i}`).sort());
  const wanted = await upnp.search({ keep: (a) => a.udn === 'uuid:0b' || a.udn === 'uuid:39' });
  assert.equal(wanted.length, 34);
  assert.ok(['uuid:0b', 'uuid:39'].every((udn) => wanted.some((a) => a.udn === udn)));

  const read = [];
  upnp.describe = async (location) => {
    read.push(location);
    return [];
  };
  assert.match((await upnp.find({})).error, /no Fusion renderer/);
  assert.equal(read.length, 32);
});

test('Upnp.find: the location that failed given back, for a UDN its description does not list, or the only one found', async (t) => {
  const ssdp = await new FakeSsdp().start();
  const fusion = await new FakeRenderer({ ssdp }).start();
  t.after(async () => {
    await fusion.close();
    await ssdp.close();
  });
  const upnp = new Upnp(ssdp.upnpOptions);
  ssdp.renderers.push({ udn: 'uuid:moved', locations: [fusion.location] });
  const moved = await upnp.find({ udn: 'uuid:moved' });
  assert.match(moved.error, /uuid:moved not found/);
  assert.equal(moved.location, fusion.location);
  ssdp.renderers.pop();

  fusion.broken = true;
  const unread = await upnp.find({ serial: '1234567890' });
  assert.match(unread.error, /no Fusion renderer/);
  assert.equal(unread.location, fusion.location);
});

test('Upnp.search: one search from each local address, nothing when there is none', async (t) => {
  const ssdp = await new FakeSsdp().start();
  t.after(() => ssdp.close());
  const none = new Upnp({ ...ssdp.upnpOptions, addresses: () => [] });
  assert.deepEqual(await none.search(), []);
  assert.equal(ssdp.searches.length, 0);
  const failing = new Upnp({ ...ssdp.upnpOptions, addresses: () => { throw new Error('no interfaces'); } });
  assert.deepEqual(await failing.search(), []);
});

// ---- The sound file's server ----

test('MediaServer: HEAD and GET of its one path with the exact Content-Type and length, 404 elsewhere, then closed', async (t) => {
  const dir = tmpdir(t);
  for (const [ext, type] of [['.mp3', 'audio/mpeg'], ['.wav', 'audio/wav'], ['.m4a', 'audio/mp4'], ['.aac', 'audio/mp4'], ['.MP3', 'audio/mpeg']]) {
    const file = path.join(dir, `alarm${ext}`);
    fs.writeFileSync(file, SOUND);
    const server = new MediaServer({ file });
    const url = await server.start('127.0.0.1');
    assert.match(url, new RegExp(`^http://127\\.0\\.0\\.1:\\d+/[0-9a-f]{32}\\${ext.toLowerCase()}$`));
    assert.equal(server.address().address, '127.0.0.1');

    const head = await get(url, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-type'], type);
    assert.equal(head.headers['content-length'], String(SOUND.length));
    assert.equal(head.body.length, 0);
    const body = await get(url);
    assert.equal(body.status, 200);
    assert.equal(body.headers['content-type'], type);
    assert.ok(body.body.equals(SOUND));

    const origin = new URL(url).origin;
    assert.equal((await get(`${origin}/`)).status, 404);
    assert.equal((await get(`${origin}/alarm${ext}`)).status, 404);
    assert.equal((await get(`${url}?x=1`)).status, 404);
    assert.equal((await get(url, 'POST')).status, 405);

    await server.close();
    assert.equal(server.listening, false);
    await assert.rejects(get(url), /ECONNREFUSED/);
  }
});

test('MediaServer: only the address it was given', async (t) => {
  const server = new MediaServer({ file: soundIn(t) });
  const url = await server.start('127.0.0.1');
  t.after(() => server.close());
  const { port } = new URL(url);
  // Another loopback address, on the same port, finds nothing listening.
  await assert.rejects(new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.2', port: Number(port) }, () => {
      socket.destroy();
      resolve();
    });
    socket.on('error', reject);
  }));
  assert.equal(await localAddressFor('127.0.0.1'), '127.0.0.1', 'the local address that reaches loopback');
});

test('MediaServer: closes at once while a stereo still holds the sound half read', async (t) => {
  const { closeAllConnections, closeIdleConnections } = http.Server.prototype;
  Object.assign(http.Server.prototype, { closeAllConnections() {}, closeIdleConnections() {} }); // Node.js before 18.2 has neither
  t.after(() => Object.assign(http.Server.prototype, { closeAllConnections, closeIdleConnections }));
  const server = new MediaServer({ file: 'alarm.mp3', data: Buffer.alloc(8 * 1024 * 1024) });
  const url = new URL(await server.start('127.0.0.1'));
  const stereo = net.connect(Number(url.port), url.hostname);
  t.after(() => stereo.destroy());
  stereo.write(`GET ${url.pathname} HTTP/1.1\r\nHost: ${url.host}\r\n\r\n`);
  await new Promise((resolve) => { stereo.once('readable', resolve); }); // and never read
  assert.equal(await Promise.race([server.close().then(() => 'closed'), sleep(2000)]), 'closed');
});

test('MediaServer: a sound from memory, with the Content-Type of the name it is given; each request logged, with the range asked for, the whole sent', async (t) => {
  const data = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(100, 0x11)]);
  const lines = [];
  const server = new MediaServer({ file: 'silenced.mp3', data, log: (line) => lines.push(line) });
  const url = await server.start('127.0.0.1');
  t.after(() => server.close());
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\.mp3$/);
  const body = await get(url);
  assert.equal(body.headers['content-type'], 'audio/mpeg');
  assert.ok(body.body.equals(data));
  const part = await get(url, 'GET', { Range: 'bytes=0-9' });
  assert.deepEqual([part.status, part.body.length], [200, data.length]);
  assert.deepEqual(lines, ['Fusion: GET of the sound from 127.0.0.1', 'Fusion: GET of the sound from 127.0.0.1, Range: bytes=0-9']);
});

test('the silent track: six minutes of MPEG frames with nothing to play, tagged with the album and the alarm sound\'s picture, as it is', () => {
  const source = fs.readFileSync(BUILT_IN.get('anchor').file);
  const track = silentTrack(source);
  const picture = pictureFrame(source);
  assert.equal(picture.toString('latin1', 0, 4), 'APIC');
  assert.ok(picture.length > 40000);
  assert.equal(track.toString('latin1', 0, 6), 'ID3\u0003\u0000\u0000', 'ID3v2.3, no flags');
  const audio = 10 + ((track[6] << 21) | (track[7] << 14) | (track[8] << 7) | track[9]);
  const album = Buffer.concat([Buffer.from('TALB'), Buffer.from([0, 0, 0, 13, 0, 0, 0]), Buffer.from('Anchor Alarm', 'latin1')]);
  assert.ok(track.subarray(10, 10 + album.length).equals(album));
  assert.ok(track.subarray(10 + album.length, audio).equals(picture), 'the picture as the alarm sound has it');
  assert.equal(FRAME_BYTES, 208);
  assert.ok(FRAMES * 1152 / 44100 >= 360 && (FRAMES - 1) * 1152 / 44100 < 360, 'six minutes');
  assert.equal(track.length - audio, FRAMES * FRAME_BYTES);
  for (let at = audio; at < track.length; at += FRAME_BYTES) {
    assert.equal(track.readUInt32BE(at), 0xfffb50c4);
    assert.ok(track.subarray(at + 4, at + FRAME_BYTES).every((b) => b === 0));
  }
  const v24 = Buffer.from(source);
  v24[3] = 4;
  for (const other of [Buffer.from('no tag'), v24]) {
    assert.equal(pictureFrame(other), null);
    assert.equal(silentTrack(other).length, 10 + album.length + FRAMES * FRAME_BYTES, 'no picture');
  }
});

test('mimeType and MediaServer: the types served, and no other', () => {
  assert.deepEqual(['a.mp3', 'a.wav', 'a.m4a', 'a.aac', 'a.ogg', 'a.flac', 'a', 'a.mp3.txt'].map(mimeType),
    ['audio/mpeg', 'audio/wav', 'audio/mp4', 'audio/mp4', null, null, null, null]);
  assert.throws(() => new MediaServer({ file: 'alarm.ogg' }), /cannot serve \.ogg/);
});

test('the loopback guard of these tests', () => {
  assert.deepEqual(['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]', '239.255.255.250', '192.0.2.10', '10.0.0.1', '0.0.0.0'].map(isLoopback),
    [true, true, true, true, true, false, false, false, false]);
});

// ---- The alarm ----

test('FusionAlarm: nothing listens and nothing is sent before an alarm sounds; a file, a volume or a stereo it cannot use is refused', async (t) => {
  const lan = await new FakeLan().start();
  t.after(() => lan.close());
  const app = {};
  const fusion = new FusionAlarm(app, { network: lan.networkOptions, upnp: NO_UPNP, timing: FAST });
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, 'alarm.ogg'), SOUND);
  assert.throws(() => fusion.sound({ file: path.join(dir, 'alarm.ogg') }), /cannot play \.ogg/);
  assert.throws(() => fusion.sound({ file: path.join(dir, 'missing.mp3') }), /no sound file/);
  fs.mkdirSync(path.join(dir, 'folder.mp3'));
  assert.throws(() => fusion.sound({ file: path.join(dir, 'folder.mp3') }), /is not a file/);
  assert.throws(() => fusion.sound({}), /no sound file given/);
  assert.throws(() => fusion.sound({ file: soundIn(t), volume: 'loud' }), /volume/);
  for (const stereo of [-1, 1.5, NaN, true, {}, ['1234567890']]) {
    assert.throws(() => new FusionAlarm(app, { stereo }), /is not a serial number or a unit name/);
  }
  assert.equal(new FusionAlarm(app, { stereo: 1234567890 }).stereo, '1234567890');
  assert.equal(new FusionAlarm(app, { stereo: ' Saloon ' }).stereo, 'Saloon');
  assert.equal(new FusionAlarm(app, { stereo: ' ' }).stereo, null);
  // Whatever the Signal K server's version: the stereo is not reached through it.
  for (const version of ['1.46.3', '2.14.3', '2.38.0', undefined]) {
    assert.ok(new FusionAlarm({ config: { version } }));
  }
  await sleep(50);
  assert.equal(lan.probes.length, 0, 'no probe');
  assert.equal(fusion.network.attached, false);
  assert.equal(fusion.alarm, null);
  assert.ok(BUILT_IN.get('anchor').file.endsWith(path.join('sounds', 'anchor-alarm.mp3')));
  await fusion.close();
});

test('a stereo that is on: the alarm confirmed from its status, then everything put back', async (t) => {
  const { lan, stereo, renderer, fusion, sound } = await rig(t, { stereo: { mute: true, volumes: [6, 3, 0, 1], source: BT } });
  const before = stereo.state;
  const states = [];
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', artist: 'Boat & Co', album: 'Anchor dragging', volume: 12, onState: (s) => states.push(s) });
  assert.equal(fusion.network.attached, true);
  assert.equal(fusion.alarm, alarm);
  assert.throws(() => fusion.sound({ file: sound }), /already sounding/);

  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.deepEqual(stereo.state, { power: true, mute: false, source: UPNP, volumes: [12, 12, 12, 12] });
  assert.ok(lan.probes.length >= 1, 'looked for on the network');
  assert.equal(stereo.connections, 1, 'one connection');
  assert.equal(stereo.bad, 0, 'every frame read');
  assert.deepEqual(stereo.commands().slice(0, 6), [
    ['requestStatus', {}],
    ['setMute', { on: false }],
    ['setZoneVolume', { zone: 0, volume: 12 }],
    ['setZoneVolume', { zone: 1, volume: 12 }],
    ['setZoneVolume', { zone: 2, volume: 12 }],
    ['setZoneVolume', { zone: 3, volume: 12 }],
  ]);
  assert.deepEqual(stereo.frames.slice(0, 6), ['0100', '110002', '1800000c', '1800010c', '1800020c', '1800030c']);

  assert.deepEqual(renderer.actions.map((a) => a.action), ['Stop', 'SetAVTransportURI', 'Play']);
  const [, set, play] = renderer.actions;
  const levels = stereo.received.filter((c) => c.name !== 'requestStatus');
  assert.ok(levels.slice(0, 5).every((c) => c.seq > set.seq && c.seq < play.seq), 'levels set once the renderer has the sound, before Play');
  assert.deepEqual(levels.slice(5).map((c) => c.seq > play.seq && [c.name, c.zone, c.volume]), [0, 1, 2, 3].map((z) => ['setZoneVolume', z, 12]), 'the zone levels again once on UPnP');
  assert.equal(set.title, 'Anchor alarm');
  assert.match(set.metadata, /<upnp:artist>Boat &amp; Co<\/upnp:artist>/);
  assert.match(set.metadata, /<upnp:album>Anchor dragging<\/upnp:album>/);
  assert.match(set.metadata, /protocolInfo="http-get:\*:audio\/mpeg:\*"/);
  assert.match(set.uri, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\.mp3$/);
  assert.deepEqual(renderer.fetches.map((f) => [f.method, f.status, f.type, f.length]), [
    ['HEAD', 200, 'audio/mpeg', SOUND.length],
    ['GET', 200, 'audio/mpeg', SOUND.length],
  ]);
  const status = alarm.status();
  assert.equal(status.attempts, 1);
  assert.equal(status.title, 'Anchor alarm');
  assert.deepEqual(status.stereo, { serial: '1234567890', name: 'Test Stereo' });
  assert.equal(status.renderer.udn, renderer.udn);
  assert.equal(status.muted, false);
  assert.equal(status.reached, null, 'nothing put back yet');
  assert.equal(fusion.udn, renderer.udn, 'paired');

  const mark = stereo.received.length;
  const final = await alarm.stop();
  assert.equal(final.state, 'stopped');
  assert.equal(final.restored, true);
  assert.deepEqual(final.unrestored, []);
  assert.equal(final.reached, true, 'it answered as it was put back');
  assert.deepEqual(stereo.state, before);
  assert.equal(renderer.actions[renderer.actions.length - 1].action, 'Stop');
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name !== 'requestStatus'), [
    ['setZoneVolume', { zone: 0, volume: 6 }],
    ['setZoneVolume', { zone: 1, volume: 3 }],
    ['setZoneVolume', { zone: 2, volume: 0 }],
    ['setZoneVolume', { zone: 3, volume: 1 }],
    ['setSource', { source: BT }],
    ['setMute', { on: true }],
  ]);
  await assert.rejects(get(set.uri), /ECONNREFUSED/, 'the sound no longer served');
  assert.equal(fusion.network.attached, false, 'no longer listening');
  await until(() => stereo.clients.size === 0, 'its connection closed');
  assert.deepEqual(states.map((s) => s.state).slice(-2), ['stopping', 'stopped']);
  assert.ok(states.some((s) => s.state === 'playing' && s.title === 'Anchor alarm'));
  assert.ok(states.some((s) => s.state === 'confirmed'));
  assert.equal(fusion.alarm, null);
});

test('a stereo that is off: turned on, played again until it reports the attempt\'s title, then turned off', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t, { stereo: { power: false }, renderer: { on: false, coldMs: 400, lingerMs: 900 } });
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm' });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed', 8000);
  assert.deepEqual(stereo.commands().slice(0, 2), [['requestStatus', {}], ['setPower', { on: true }]]);
  const plays = renderer.plays();
  assert.equal(plays.length, 2);
  assert.deepEqual(plays.map((p) => p.title), ['Anchor alarm', 'Anchor alarm 2']);
  assert.notEqual(plays[0].port, plays[1].port, 'played on the second port');
  assert.deepEqual(stereo.played, [{ title: 'Anchor alarm', titled: false, picture: false }, { title: 'Anchor alarm 2', titled: true, picture: true }]);
  assert.equal(alarm.status().attempts, 2);
  assert.equal(alarm.status().title, 'Anchor alarm 2');

  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.state, { power: false, mute: false, source: BT, volumes: [6, 3, 0, 1] });
  assert.deepEqual(stereo.commands().filter(([name]) => name === 'setPower'), [['setPower', { on: true }], ['setPower', { on: false }]]);
});

test('a stereo that is off and reports the rest only a while after it turns on: asked again until it does, and all of it put back', async (t) => {
  // Longer than statusMs, shorter than wakeMs: as an MS-RA770, which takes about 6 s.
  const { stereo, fusion, sound } = await rig(t, { stereo: { power: false, bootMs: 600 }, renderer: { on: false } });
  const alarm = fusion.sound({ file: sound });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed', 8000);
  assert.ok(levelCommands(stereo.commands()).length > 0);
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(final.unrestored, []);
  assert.deepEqual(stereo.state, { power: false, mute: false, source: BT, volumes: [6, 3, 0, 1] });
});

test('an announcement of standby older than the power-on, heard while the connection is down as the stereo wakes: the rest still waited for, and all of it put back', async (t) => {
  const { lan, stereo, fusion, sound } = await rig(t, {
    stereo: { power: false, bootMs: 600 }, renderer: { on: false }, network: { timing: { reconnectMs: 300 } },
  });
  const alarm = fusion.sound({ file: sound });
  const heard = fusion.network.stereo(stereo.serial);
  await until(() => heard.power === true, 'on, as its connection reports');
  stereo.disconnectAll();
  await until(() => !heard.connected, 'its connection down');
  lan.send(stereo.announcement({ power: false }));
  await until(() => heard.power === false, 'standby, as the older announcement has it');
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed', 8000);
  const final = await alarm.stop();
  assert.deepEqual([final.restored, final.unrestored], [true, []]);
  assert.deepEqual(stereo.state, { power: false, mute: false, source: BT, volumes: [6, 3, 0, 1] });
});

test('a power-on lost with the connection that carried it: sent again once the stereo reports standby on the next, and turned on at the first attempt', async (t) => {
  const { stereo, fusion, sound, lines } = await rig(t, { stereo: { power: false }, renderer: { on: false } });
  let powerOns = 0;
  stereo.drop = (command) => {
    if (command.name !== 'setPower' || !command.on || powerOns++ > 0) return false;
    stereo.disconnectAll();
    return true;
  };
  const alarm = fusion.sound({ file: sound });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed', 8000);
  assert.equal(powerOns, 2, 'sent again');
  assert.ok(!lines.some((line) => line.includes('did not turn on')), lines.join('\n'));
  await alarm.stop();
  assert.equal(stereo.power, false);
});

test('a stereo it turned on that reports nothing more within wakeMs: the alarm plays all the same, and the stereo is turned off after', async (t) => {
  const { stereo, fusion, sound } = await rig(t, { stereo: { power: false, bootMs: 60000 }, renderer: { on: false } });
  const alarm = fusion.sound({ file: sound });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed', 8000);
  const final = await alarm.stop();
  assert.equal(stereo.power, false);
  assert.ok(final.unrestored.includes('source'), 'what it never reported, named');
});

test('stopped while a stereo it turned on has yet to report the rest: turned off again, nothing played', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t, { stereo: { power: false, bootMs: 60000 }, renderer: { on: false } });
  const alarm = fusion.sound({ file: sound });
  const sinceOn = () => stereo.received.slice(stereo.received.findIndex((c) => c.name === 'setPower'));
  await until(() => stereo.power && sinceOn().filter((c) => c.name === 'requestStatus').length >= 3, 'asked again while it boots');
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.equal(stereo.power, false);
  assert.equal(renderer.plays().length, 0);
  assert.deepEqual(stereo.received.filter((c) => c.name === 'setPower').map((c) => c.on), [true, false]);
});

test('a FusionAlarm sounding again on a stereo changed and in standby since: what this alarm found put back, and standby again', async (t) => {
  const { stereo, fusion, sound } = await rig(t);
  const first = fusion.sound({ file: sound });
  await until(() => first.state === 'confirmed', 'the first alarm confirmed');
  await first.stop();
  // Changed while the alarm is not connected, then put in standby.
  Object.assign(stereo, { source: AUX, mute: true, volumes: [3, 4, 0, 2] });
  stereo.setPower(false);
  const before = stereo.state;

  const second = fusion.sound({ file: sound });
  await until(() => second.state === 'confirmed', 'the second alarm confirmed', 8000);
  const final = await second.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.state, before);
});

test('a stereo put in standby as the alarm plays, the alarm stopped before it plays again: turned on to put it back as it was, then in standby again', async (t) => {
  const { stereo, fusion, sound, lines } = await rig(t);
  const before = stereo.state;
  let standby = false;
  let alarm = null;
  alarm = fusion.sound({ file: sound, onState: (s) => {
    if (standby && s.state === 'retrying') alarm.stop();
  } });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const mark = stereo.received.length;
  standby = true;
  stereo.setPower(false);
  await until(() => alarm.state === 'stopped', 'stopped and put back', 10000);
  const final = alarm.status();
  assert.deepEqual([final.restored, final.reached, final.unrestored], [true, true, []], 'no renderer stopped in standby');
  assert.deepEqual(stereo.state, { ...before, power: false }, 'as it was, in standby');
  const sent = stereo.commands(mark).filter(([name]) => name !== 'requestStatus');
  assert.deepEqual([sent[0], sent.at(-1)], [['setPower', { on: true }], ['setPower', { on: false }]], 'woken, then in standby again');
  const names = sent.map(([name]) => name);
  assert.ok(names.lastIndexOf('setZoneVolume') < names.indexOf('setSource') && names.indexOf('setSource') < names.indexOf('setMute'), 'volumes, source, then mute');
  assert.ok(lines.includes('Fusion: the stereo is in standby: turning it on to put it back, then in standby again'));
  assert.ok(!lines.some((line) => line.startsWith('Fusion: stopping renderer')));
});

test('a stereo put in standby as the alarm plays, slow to take its settings once on again: put back once it reports them, then in standby again', async (t) => {
  // Longer than two restoreMs, shorter than wakeMs: an MS-RA770 reports the rest about 6 s after it turns on.
  const { stereo, fusion, sound } = await rig(t, { stereo: { bootMs: 900, dropsWhileBooting: true } });
  assert.ok(stereo.bootMs > 2 * FAST.restoreMs && stereo.bootMs < FAST.wakeMs);
  const before = stereo.state;
  let standby = false;
  let alarm = null;
  alarm = fusion.sound({ file: sound, onState: (s) => {
    if (standby && s.state === 'retrying') alarm.stop();
  } });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  standby = true;
  stereo.setPower(false);
  await until(() => alarm.state === 'stopped', 'stopped and put back', 10000);
  const final = alarm.status();
  assert.deepEqual(stereo.state, { ...before, power: false }, 'as it was, in standby');
  assert.deepEqual([final.restored, final.reached, final.unrestored], [true, true, []]);
});

test('standby silencing the alarm, the stereo woken to show it, and the alarm stopped as it starts: its settings put back once it reports them', async (t) => {
  // Longer than two restoreMs, shorter than wakeMs.
  const { stereo, fusion, sound, lines } = await rig(t, { stereo: { bootMs: 1200, dropsWhileBooting: true } });
  assert.ok(stereo.bootMs > 2 * FAST.restoreMs && stereo.bootMs < FAST.wakeMs);
  const before = stereo.state;
  const heard = fusion.network.stereo(stereo.serial);
  let alarm = null;
  alarm = fusion.sound({
    file: sound,
    onSilence: () => {
      alarm.quiet('Silenced until 14:05');
      return true;
    },
  });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  stereo.setPower(false);
  await until(() => alarm.state === 'quiet', 'silenced by standby');
  assert.ok(lines.includes('Fusion: silenced at the stereo, put in standby'));
  // In standby for a moment only: the alarm wakes it at once to show the silence.
  await until(() => heard.power === true, 'woken to show the silence');
  assert.equal(stereo.booting, true, 'still starting');
  const final = await alarm.stop();
  assert.deepEqual(stereo.state, before, 'as it was');
  assert.deepEqual([final.restored, final.reached, final.unrestored], [true, true, []]);
});

test('a stereo named in the configuration, in standby: found by its unit name, and turned on', async (t) => {
  const { stereo, fusion, sound } = await rig(t, {
    stereo: { name: 'Galley', power: false },
    renderer: { on: false, name: 'Galley' },
    alarm: { stereo: 'galley' },
  });
  const alarm = fusion.sound({ file: sound });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed', 8000);
  assert.deepEqual(stereo.commands().slice(0, 2), [['requestStatus', {}], ['setPower', { on: true }]]);
  assert.deepEqual(alarm.status().stereo, { serial: '1234567890', name: 'Galley' });
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.equal(stereo.power, false);
});

test('an alarm unconfirmed only once it has tried for a minute: a stereo waking from standby takes about 25 s', async (t) => {
  // A renderer whose plays the stereo never reports.
  const { clock, time } = controlledClock();
  const { fusion, sound } = await rig(t, { renderer: { stereo: null }, alarm: { clock } });
  const alarm = fusion.sound({ file: sound, volume: 12 });
  await until(() => alarm.status().failures >= 1, 'a failed attempt');
  assert.equal(ALARM_TIMING.unconfirmedMs, 60 * 1000);
  assert.equal(alarm.status().unconfirmed, false, 'still to be confirmed');
  time.advance(ALARM_TIMING.unconfirmedMs - 1);
  assert.equal(alarm.status().unconfirmed, false);
  time.advance(1);
  assert.equal(alarm.status().unconfirmed, true);
  await alarm.stop();
});

test('an alarm that loses a confirmed play counts its minute again from then', async (t) => {
  const { clock, time } = controlledClock();
  const { stereo, renderer, fusion, sound } = await rig(t, { alarm: { clock } });
  const alarm = fusion.sound({ file: sound, volume: 12 });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const started = alarm.status().since;
  time.advance(2 * ALARM_TIMING.unconfirmedMs);
  renderer.stereo = null; // its plays from now on never reported
  stereo.takeOver(AUX, { zone1: 3 });
  await until(() => alarm.status().failures >= 1, 'a failed attempt after the loss');
  assert.equal(alarm.status().since, started + 2 * ALARM_TIMING.unconfirmedMs, 'from the loss');
  assert.equal(alarm.status().unconfirmed, false);
  time.advance(ALARM_TIMING.unconfirmedMs - 1);
  assert.equal(alarm.status().unconfirmed, false);
  time.advance(1);
  assert.equal(alarm.status().unconfirmed, true);
  await alarm.stop();
});

test('an alarm that sounds again after a silence counts its minute again from then', async (t) => {
  // A renderer whose plays the stereo never reports.
  const { clock, time } = controlledClock();
  const { fusion, sound } = await rig(t, { renderer: { stereo: null }, alarm: { clock } });
  const alarm = fusion.sound({ file: sound, volume: 12 });
  await until(() => alarm.status().failures >= 1, 'a failed attempt');
  time.advance(2 * ALARM_TIMING.unconfirmedMs);
  assert.equal(alarm.status().unconfirmed, true);
  alarm.quiet('Silenced until 14:05');
  alarm.resume();
  assert.deepEqual([alarm.status().failures, alarm.status().since, alarm.status().unconfirmed], [0, clock.monoNow(), false], 'from now');
  await until(() => alarm.status().failures >= 1, 'a failed attempt as it sounds again');
  assert.equal(alarm.status().unconfirmed, false);
  time.advance(ALARM_TIMING.unconfirmedMs - 1);
  assert.equal(alarm.status().unconfirmed, false);
  time.advance(1);
  assert.equal(alarm.status().unconfirmed, true);
  await alarm.stop();
});

test('another source taking the stereo: the alarm taken back with a new title and its volumes set again', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t);
  const states = [];
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', volume: 12, onState: (s) => states.push(s) });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const mark = stereo.received.length;
  const played = renderer.plays().length;
  stereo.takeOver(AUX, { zone1: 3 });
  await until(() => renderer.plays().length > played && alarm.state === 'confirmed', 'the alarm taken back');
  assert.ok(states.some((s) => s.state === 'retrying' && s.reason === 'another source took over'));
  const retake = renderer.plays()[played];
  assert.equal(retake.title, 'Anchor alarm 2');
  assert.equal(stereo.source, UPNP);
  assert.deepEqual(stereo.volumes, [12, 12, 12, 12]);
  assert.deepEqual(stereo.commands(mark).slice(0, 5), [
    ['setMute', { on: false }],
    ['setZoneVolume', { zone: 0, volume: 12 }],
    ['setZoneVolume', { zone: 1, volume: 12 }],
    ['setZoneVolume', { zone: 2, volume: 12 }],
    ['setZoneVolume', { zone: 3, volume: 12 }],
  ]);
  assert.ok(stereo.received.slice(mark, mark + 5).every((c) => c.seq > retake.seq), 'set again once played');
  await alarm.stop();
  assert.deepEqual(stereo.state, { power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] }, 'the source before the alarm, not the one that took over');
});

test('a Play that switches the stereo to UPnP: its zone levels set again relevelMs later, once; not after a Play already on UPnP', async (t) => {
  let switches = 0;
  const onUpnp = (s) => {
    switches += 1;
    setTimeout(() => {
      s.volumes[0] = 5;
      s.report('volumes');
    }, 5);
  };
  const { stereo, renderer, fusion, sound } = await rig(t, { stereo: { onUpnp } });
  const zone0 = (from, to = Infinity) => stereo.received.filter((c) => c.name === 'setZoneVolume' && c.zone === 0 && c.seq > from && c.seq < to).map((c) => c.volume);
  const alarm = fusion.sound({ file: sound, volume: [12, null, 12, null] });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  let [play] = renderer.plays();
  assert.equal(switches, 1);
  assert.deepEqual(zone0(0, play.seq), [12], 'before Play');
  assert.deepEqual(zone0(play.seq), [12], 'again once on UPnP');
  assert.deepEqual(stereo.volumes, [12, 3, 12, 1]);

  stereo.freeze();
  await until(() => renderer.plays().length === 2 && alarm.state === 'confirmed', 'played again on UPnP');
  play = renderer.plays()[1];
  assert.equal(switches, 1);
  assert.deepEqual(zone0(play.seq), [12], 'after Play only');

  stereo.takeOver(AUX);
  await until(() => renderer.plays().length === 3 && alarm.state === 'confirmed', 'taken back from another source');
  play = renderer.plays()[2];
  assert.equal(switches, 2);
  assert.deepEqual(zone0(play.seq), [12, 12], 'after Play, then again once on UPnP');
  assert.deepEqual(stereo.volumes, [12, 3, 12, 1]);
  await alarm.stop();
  assert.deepEqual(stereo.state, { power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] });
});

test('played: the level the confirmed attempt set on each zone, as asked, before the zone\'s limit; a new volume counted from the next attempt that sets them', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t, { stereo: { limits: [24, 10, 24, 24] } });
  const alarm = fusion.sound({ file: sound, volume: [12, 12, null, 12] });
  assert.equal(alarm.status().played, null, 'none confirmed yet');
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.deepEqual(alarm.status().played, [12, 12, null, 12]);
  assert.deepEqual(stereo.volumes, [12, 10, 0, 12], 'its second zone held at its limit, its third left as it is');
  alarm.setVolume(20);
  assert.deepEqual(alarm.status().played, [12, 12, null, 12], 'not yet set');
  stereo.freeze();
  await until(() => renderer.plays().length === 2 && alarm.state === 'confirmed', 'played again');
  assert.deepEqual(alarm.status().played, [20, 20, null, 20]);
  assert.deepEqual(stereo.volumes, [20, 10, 0, 20]);
  await alarm.stop();
});

test('the sound ending, or its progress stalling: played again with a new title until stopped', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t, { stereo: { trackSeconds: 5 } });
  const states = [];
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', onState: (s) => states.push(s) });
  await until(() => renderer.plays().length >= 3 && alarm.state === 'confirmed', 'three plays');
  assert.deepEqual(renderer.plays().slice(0, 3).map((p) => p.title), ['Anchor alarm', 'Anchor alarm 2', 'Anchor alarm 3']);
  assert.ok(states.filter((s) => s.state === 'retrying' && s.reason === 'the alarm ended').length >= 2);

  stereo.trackSeconds = 600;
  await until(() => alarm.state === 'confirmed' && stereo.track.playing && stereo.track.title === alarm.status().title, 'a long play');
  const played = renderer.plays().length;
  stereo.freeze();
  await until(() => renderer.plays().length > played && alarm.state === 'confirmed', 'played again after stalling');
  assert.ok(states.some((s) => s.state === 'retrying' && s.reason === 'the alarm stopped playing'));
  const titles = renderer.plays().map((p) => p.title);
  assert.equal(new Set(titles).size, titles.length, 'a new title each time');
  await alarm.stop();
});

test('the renderer on a new port between attempts: found again, nothing sent to the old one', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t);
  const states = [];
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', onState: (s) => states.push(s) });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const first = renderer.plays()[0].port;
  await renderer.restart();
  stereo.takeOver(BT);
  await until(() => renderer.plays().length === 2 && alarm.state === 'confirmed', 'the alarm on the new port');
  assert.notEqual(renderer.plays()[1].port, first);
  assert.equal(alarm.status().renderer.location, renderer.location);
  assert.ok(states.every((s) => !/UPnP/.test(s.reason || '')), 'no failed UPnP call');
  await alarm.stop();
});

for (const stops of [true, false]) {
  test(`a renderer paired by default: kept only once the stereo confirms an alarm on it, the one played on before ${stops ? 'stopped' : 'reported if it does not stop'}`, async (t) => {
    // At first, the only renderer found is another one at the stereo's address, which tells no serial number.
    const { ssdp, renderer, fusion, sound } = await rig(t, { renderer: { on: false } });
    const other = await new FakeRenderer({ ssdp, udn: 'uuid:00000000-0000-4000-8000-0000000000bb', name: 'Other Stereo', serial: '' }).start();
    t.after(() => other.close());
    const alarm = fusion.sound({ file: sound });
    await until(() => other.plays().length >= 1 && alarm.state === 'retrying', 'an attempt on the only renderer found');
    assert.equal(alarm.status().reason, 'the stereo did not report the alarm playing');
    assert.equal(fusion.udn, null, 'not kept');
    if (!stops) other.faults.add('Stop');

    await renderer.restart();
    await until(() => alarm.state === 'confirmed', 'the alarm confirmed on the stereo\'s renderer');
    assert.equal(fusion.udn, renderer.udn);
    assert.equal(alarm.status().renderer.udn, renderer.udn);
    const lastPlay = other.plays()[other.plays().length - 1];
    assert.ok(other.actions.some((a) => a.action === 'Stop' && a.seq > lastPlay.seq), 'told to stop once left');
    assert.equal(other.playing, !stops);
    const final = await alarm.stop();
    assert.equal(final.restored, stops);
    assert.deepEqual(final.unrestored, stops ? [] : [`renderer ${other.udn} (may still be playing)`]);
  });
}

test('an alarm never confirmed: what it changed put back; zone limits kept; zones left out untouched', async (t) => {
  // A renderer whose plays the stereo never reports.
  const { stereo, renderer, fusion, sound } = await rig(t, { stereo: { mute: true, limits: [24, 10, 24, 24] }, renderer: { stereo: null } });
  const before = stereo.state;
  const alarm = fusion.sound({ file: sound, volume: [14, 14, null, 6] });
  await until(() => alarm.state === 'retrying', 'a failed attempt');
  assert.equal(alarm.status().reason, 'the stereo did not report the alarm playing');
  assert.deepEqual(stereo.volumes, [14, 10, 0, 6]);
  assert.equal(stereo.mute, false);
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.ok(final.attempts >= 1);
  assert.deepEqual(stereo.state, before);
  assert.equal(renderer.actions[renderer.actions.length - 1].action, 'Stop');
  assert.equal(stereo.commands().filter(([name]) => name === 'setSource').length, 0, 'the source was never changed');
  assert.equal(stereo.commands().filter(([name, f]) => name === 'setZoneVolume' && f.zone === 2).length, 0);
});

test('stopping while the renderer is given the sound or told to play: no alarm level sent after the stop', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t, { stereo: { mute: true }, renderer: { delays: { SetAVTransportURI: 150 } } });
  const before = stereo.state;
  const first = fusion.sound({ file: sound });
  await until(() => renderer.actions.some((a) => a.action === 'SetAVTransportURI'), 'the renderer given the sound');
  const final = await first.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(levelCommands(stereo.commands()), [], 'no level set');
  assert.equal(renderer.plays().length, 0);
  assert.deepEqual(stereo.state, before);

  // A play after another source took the stereo: its levels come after Play.
  renderer.delays = {};
  const second = fusion.sound({ file: sound, volume: 12 });
  await until(() => second.state === 'confirmed', 'the second alarm confirmed');
  renderer.delays = { Play: 150 };
  const played = renderer.plays().length;
  stereo.takeOver(AUX);
  await until(() => renderer.plays().length > played, 'played again');
  const mark = stereo.received.length;
  await second.stop();
  const after = stereo.commands(mark);
  assert.ok(!after.some(([name, f]) => (name === 'setMute' && f.on === false) || (name === 'setZoneVolume' && f.volume === 12)), 'no alarm level after the stop');
  assert.deepEqual(stereo.state, before);
});

test('a volume not back at first when restoring: sent again, the mute after it', async (t) => {
  const { stereo, fusion, sound } = await rig(t, { stereo: { mute: true } });
  const alarm = fusion.sound({ file: sound });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  let dropped = false;
  stereo.drop = (command) => {
    if (dropped || command.name !== 'setZoneVolume' || command.zone !== 1 || command.volume !== 3) return false;
    dropped = true;
    return true;
  };
  const mark = stereo.received.length;
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.state, { power: true, mute: true, source: BT, volumes: [6, 3, 0, 1] });
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name !== 'requestStatus'), [
    ['setZoneVolume', { zone: 0, volume: 6 }],
    ['setZoneVolume', { zone: 1, volume: 3 }],
    ['setZoneVolume', { zone: 2, volume: 0 }],
    ['setZoneVolume', { zone: 3, volume: 1 }],
    ['setSource', { source: BT }],
    ['setMute', { on: true }],
    ['setZoneVolume', { zone: 1, volume: 3 }],
    ['setMute', { on: true }],
  ]);
});

test('stopped right after a Play: the source put back no sooner than afterPlayMs after it', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t, {
    stereo: { switchMs: 150 },
    renderer: { delays: { Stop: 50 } },
    alarm: { timing: { ...FAST, afterPlayMs: 400 } },
  });
  const alarm = fusion.sound({ file: sound });
  await until(() => renderer.plays().length === 1, 'Play sent');
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  await sleep(300);
  assert.equal(stereo.source, BT);
});

test('a stereo turned off during the alarm and on again: what it never reported before stays unknown', async (t) => {
  const { stereo, fusion, sound, lines } = await rig(t, { stereo: { silent: ['volumes'] } });
  const alarm = fusion.sound({ file: sound, volume: 12 });
  await until(() => lines.some((line) => line.startsWith('Fusion: before the alarm')), 'the stereo as found');
  stereo.silent.delete('volumes');
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const attempts = alarm.status().attempts;
  stereo.setPower(false);
  await until(() => alarm.status().attempts > attempts && alarm.state === 'confirmed', 'turned on and confirmed again', 8000);
  const final = await alarm.stop();
  assert.equal(final.restored, false);
  assert.deepEqual(final.unrestored, ['zone 1 volume', 'zone 2 volume', 'zone 3 volume', 'zone 4 volume']);
});

test('a renderer that does not stop: reported as not restored', async (t) => {
  const { renderer, fusion, sound } = await rig(t);
  const alarm = fusion.sound({ file: sound });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  renderer.faults.add('Stop');
  const final = await alarm.stop();
  assert.equal(final.restored, false);
  assert.deepEqual(final.unrestored, [`renderer ${renderer.udn} (may still be playing)`]);
  assert.equal(renderer.actions.filter((a) => a.action === 'Stop').length, 3, 'once before playing, twice when stopping');
});

test('a setting the stereo never reported before the alarm: changed, then reported as not restored', async (t) => {
  const { stereo, fusion, sound, lines } = await rig(t, { stereo: { silent: ['volumes'] } });
  const alarm = fusion.sound({ file: sound, volume: [12, null, null, 9] });
  await until(() => lines.some((line) => line.startsWith('Fusion: before the alarm')), 'the stereo as found');
  stereo.silent.delete('volumes');
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.deepEqual(stereo.volumes, [12, 3, 0, 9]);
  const final = await alarm.stop();
  assert.equal(final.restored, false);
  assert.deepEqual(final.unrestored, ['zone 1 volume', 'zone 4 volume']);
  assert.deepEqual(stereo.state, { power: true, mute: false, source: BT, volumes: [12, 3, 0, 9] });
});

test('a zone left out of the stereo\'s volumes for a later alarm: left as it is, its cached volume never sent', async (t) => {
  const { stereo, fusion, sound } = await rig(t);
  const first = fusion.sound({ file: sound });
  await until(() => first.state === 'confirmed', 'the first alarm confirmed');
  assert.equal((await first.stop()).restored, true);
  // Changed while the alarm is not connected; zone 2 left out of its answers from now on.
  stereo.volumes = [2, 7, 0, 1];
  stereo.omit.add(1);

  const second = fusion.sound({ file: sound, volume: 12 });
  await until(() => second.state === 'confirmed', 'the second alarm confirmed');
  assert.deepEqual(stereo.volumes, [12, 7, 12, 12]);
  const mark = stereo.received.length;
  const final = await second.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name === 'setZoneVolume'), [
    ['setZoneVolume', { zone: 0, volume: 2 }],
    ['setZoneVolume', { zone: 2, volume: 0 }],
    ['setZoneVolume', { zone: 3, volume: 1 }],
  ]);
  assert.deepEqual(stereo.volumes, [2, 7, 0, 1]);
});

test('zones the stereo leaves out of its volumes: left as they are, the stereo asked once', async (t) => {
  const { stereo, fusion, sound } = await rig(t);
  stereo.omit.add(2).add(3);
  const alarm = fusion.sound({ file: sound, volume: 12 });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.deepEqual(stereo.commands().slice(0, 4), [
    ['requestStatus', {}],
    ['setMute', { on: false }],
    ['setZoneVolume', { zone: 0, volume: 12 }],
    ['setZoneVolume', { zone: 1, volume: 12 }],
  ]);
  assert.equal(stereo.commands().filter(([name, f]) => name === 'setZoneVolume' && f.zone > 1).length, 0);
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.volumes, [6, 3, 0, 1]);
});

/** The zone volumes sent, as [zone, volume], zones 1 to 4. */
const zoneVolumes = (commands) => commands.filter(([name]) => name === 'setZoneVolume').map(([, { zone, volume }]) => [zone + 1, volume]);

test('zones chosen: those left out silenced first, then those chosen set to the volume, before Play and again once on UPnP; the alarm confirmed in them, then every zone put back', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t, { stereo: { mute: true } });
  const before = stereo.state;
  const alarm = fusion.sound({ file: sound, volume: 12, zones: only(2, 4) });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.deepEqual([stereo.volumes, alarm.status().played], [[0, 12, 0, 12], [0, 12, 0, 12]]);
  const set = [[1, 0], [3, 0], [2, 12], [4, 12]];
  assert.deepEqual(zoneVolumes(stereo.commands()), [...set, ...set]);
  const [play] = renderer.plays();
  assert.equal(stereo.received.filter((c) => c.name === 'setZoneVolume' && c.seq < play.seq).length, 4);
  assert.ok(lines.includes('Fusion: zone volumes: 0, 12, 0, 12'));

  const mark = stereo.received.length;
  const final = await alarm.stop();
  assert.deepEqual([final.restored, final.unrestored], [true, []]);
  assert.deepEqual(stereo.state, before);
  assert.deepEqual(zoneVolumes(stereo.commands(mark)).sort(), [[1, 6], [2, 3], [3, 0], [4, 1]], 'each once');
});

test('zones chosen that stay at 0 as the alarm plays: not confirmed, and in every zone from the next attempt on', async (t) => {
  const { stereo, fusion, sound, lines } = await rig(t, { stereo: { volumes: [9, 0, 9, 9] } });
  stereo.drop = ({ name }) => name === 'setZoneVolume';
  const alarm = fusion.sound({ file: sound, volume: 12, zones: only(2) });
  await until(() => alarm.status().reason === 'the stereo did not report the alarm playing', 'not confirmed');
  assert.deepEqual(stereo.volumes, [9, 0, 9, 9], 'whatever the others are at');
  stereo.drop = ({ name, zone }) => name === 'setZoneVolume' && zone === 1; // zone 2 alone takes none from now on
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.deepEqual([stereo.volumes, alarm.status().played], [[12, 0, 12, 12], [12, 12, 12, 12]]);
  assert.ok(lines.includes('Fusion: no volume in the zones chosen: every zone from now on'));
  await alarm.stop();
  assert.deepEqual(stereo.volumes, [9, 0, 9, 9]);
});

test('zones chosen on another stereo, or none of them left to sound in: every zone sounds', async (t) => {
  const { stereo, fusion, sound } = await rig(t, { stereo: { settings: { 3: 0 } } }); // zone 2 disabled
  for (const zones of [{ serial: '2222222222', on: [1] }, only(2)]) {
    const alarm = fusion.sound({ file: sound, volume: 12, zones });
    await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
    assert.deepEqual(stereo.volumes, [12, 12, 12, 12], JSON.stringify(zones));
    await alarm.stop();
  }
});

test('the only zone chosen limited to 0 on the stereo since, which has not told its zones yet: every zone sounds', async (t) => {
  const { stereo, fusion, sound } = await rig(t, { stereo: { limits: [24, 0, 24, 24], silent: ['zoneNames'] } });
  fusion.network.remember('1234567890', '127.0.0.1', [{ zones: [1], name: 'Saloon' }, { zones: [2], name: 'Cockpit' }]);
  const alarm = fusion.sound({ file: sound, volume: 12, zones: only(2) });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.deepEqual(stereo.volumes, [12, 0, 12, 12]);
});

test('other zones chosen while the alarm plays: taken as it plays again, the others silent, and every zone again once all are; put back as they were before the alarm', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t);
  const before = stereo.state;
  const alarm = fusion.sound({ file: sound, volume: 12 });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const next = async (plays) => {
    stereo.freeze();
    await until(() => renderer.plays().length === plays && alarm.state === 'confirmed', 'played again');
    return [stereo.volumes, alarm.status().played];
  };
  alarm.setVolume(20, only(3));
  await sleep(50);
  assert.deepEqual([stereo.volumes, alarm.status().played], [[12, 12, 12, 12], [12, 12, 12, 12]], 'not as it plays');
  assert.deepEqual(await next(2), [[0, 0, 20, 0], [0, 0, 20, 0]]);
  alarm.setVolume(20);
  assert.deepEqual(await next(3), [[20, 20, 20, 20], [20, 20, 20, 20]]);
  await alarm.stop();
  assert.deepEqual(stereo.state, before);
});

test('zones 1 and 2 linked on the stereo: either one chosen, the alarm sounds in both, whether or not the stereo tells that they are', async (t) => {
  for (const silent of [[], ['settings']]) {
    const { stereo, fusion, sound } = await rig(t, { stereo: { settings: { 2: 1 }, volumes: [5, 5, 0, 1], silent } });
    for (const zone of [1, 2]) {
      const alarm = fusion.sound({ file: sound, volume: 12, zones: only(zone) });
      await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
      assert.deepEqual(stereo.volumes, [12, 12, 0, 0], `zone ${zone}${silent.length ? ', not told' : ''}`);
      await alarm.stop();
      assert.deepEqual(stereo.volumes, [5, 5, 0, 1]);
    }
  }
});

test('zones chosen, on a stereo in standby that has not told its zones: woken, the alarm in those chosen alone; in standby again, every volume as it was', async (t) => {
  const { stereo, fusion, sound } = await rig(t, { stereo: { power: false, bootMs: 300 }, renderer: { on: false } });
  const before = stereo.state;
  const alarm = fusion.sound({ file: sound, volume: 12, zones: only(1) });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed', 8000);
  assert.deepEqual([stereo.volumes, alarm.status().played], [[12, 0, 0, 0], [12, 0, 0, 0]]);
  const final = await alarm.stop();
  assert.deepEqual([final.restored, final.unrestored], [true, []]);
  assert.deepEqual(stereo.state, before);
});

test('several stereos: the one with the lowest serial number unless one is named, by unit name or serial number; the one named played on, its renderer paired by serial number', async (t) => {
  const lan = await new FakeLan().start();
  const galley = await new FakeStereo({ lan, serial: '1111111111', name: 'Galley' }).start();
  const flybridge = await new FakeStereo({ lan, serial: '2222222222', name: 'Flybridge' }).start();
  const ssdp = await new FakeSsdp().start();
  const galleyRenderer = await new FakeRenderer({ stereo: galley, ssdp, udn: 'uuid:00000000-0000-4000-8000-000000000011', name: 'Galley', serial: '1111111111' }).start();
  // A name that does not match: paired by serial number.
  const flybridgeRenderer = await new FakeRenderer({ stereo: flybridge, ssdp, udn: 'uuid:00000000-0000-4000-8000-000000000022', name: 'Upper deck', serial: '2222222222' }).start();
  const sound = soundIn(t);
  const app = {};
  const lines = [];
  const fusionFor = (stereo) => new FusionAlarm(app, { log: (line) => lines.push([Date.now(), line]), network: lan.networkOptions, upnp: ssdp.upnpOptions, timing: FAST, stereo });
  const either = fusionFor(null);
  const byName = fusionFor('flybridge');
  const bySerial = fusionFor(2222222222);
  t.after(async () => {
    for (const fusion of [either, byName, bySerial]) await fusion.close();
    await galley.close();
    await flybridge.close();
    await galleyRenderer.close();
    await flybridgeRenderer.close();
    await ssdp.close();
    await lan.close();
  });

  const first = either.sound({ file: sound });
  await until(() => first.state === 'confirmed', 'the first alarm confirmed');
  assert.deepEqual(first.status().stereo, { serial: '1111111111', name: 'Galley' });
  assert.ok(lines.some(([, line]) => line === 'Fusion: stereo 1111111111 at 127.0.0.1 (Galley), the lowest serial number of 2 on the network'));
  assert.equal(either.udn, galleyRenderer.udn);
  assert.equal(flybridgeRenderer.actions.length, 0);
  assert.equal(flybridge.connections, 0, 'the other not even connected');
  await first.stop();
  await either.close();
  assert.deepEqual(galley.state, { power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] });

  const galleyReceived = galley.received.length;
  const galleyActions = galleyRenderer.actions.length;
  const second = byName.sound({ file: sound });
  await until(() => second.state === 'confirmed', 'the alarm confirmed');
  assert.deepEqual(second.status().stereo, { serial: '2222222222', name: 'Flybridge' });
  assert.equal(byName.udn, flybridgeRenderer.udn);
  assert.equal(galleyRenderer.actions.length, galleyActions);
  assert.equal(galley.received.length, galleyReceived, 'nothing sent to the other');
  await second.stop();
  await byName.close();
  assert.deepEqual(flybridge.state, { power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] });

  // By serial number: taken as soon as it answers.
  const start = Date.now();
  const third = bySerial.sound({ file: sound });
  await until(() => third.state === 'confirmed', 'the third alarm confirmed');
  const [at] = lines.find(([when, line]) => when >= start && line.startsWith('Fusion: stereo 2222222222 at 127.0.0.1 (Flybridge)'));
  assert.ok(at - start < FAST.findMs, `found in ${at - start} ms`);
  assert.equal(galley.received.length, galleyReceived);
  await third.stop();
});

test('a renderer paired with one stereo: not played on for another, with a lower serial number, found later', async (t) => {
  const lan = await new FakeLan().start();
  const galley = await new FakeStereo({ lan, serial: '5555555555', name: 'Galley' }).start();
  const ssdp = await new FakeSsdp().start();
  const galleyRenderer = await new FakeRenderer({ stereo: galley, ssdp, udn: 'uuid:00000000-0000-4000-8000-000000000055', name: 'Galley', serial: '5555555555' }).start();
  const fusion = new FusionAlarm({}, { network: lan.networkOptions, upnp: ssdp.upnpOptions, timing: FAST });
  const sound = soundIn(t);
  let saloon = null;
  let saloonRenderer = null;
  t.after(async () => {
    await fusion.close();
    await galley.close();
    if (saloon) await saloon.close();
    await galleyRenderer.close();
    if (saloonRenderer) await saloonRenderer.close();
    await ssdp.close();
    await lan.close();
  });
  const first = fusion.sound({ file: sound });
  await until(() => first.state === 'confirmed', 'the first alarm confirmed');
  assert.deepEqual([fusion.udn, fusion.udnFor], [galleyRenderer.udn, '5555555555']);
  await first.stop();

  saloon = await new FakeStereo({ lan, serial: '4444444444', name: 'Saloon' }).start();
  saloonRenderer = await new FakeRenderer({ stereo: saloon, ssdp, udn: 'uuid:00000000-0000-4000-8000-000000000044', name: 'Saloon', serial: '4444444444' }).start();
  // Found as the discovery between alarms probes.
  fusion.network.start();
  await until(() => fusion.network.stereos.length === 2, 'the other stereo found');
  const galleyActions = galleyRenderer.actions.length;
  const galleyReceived = galley.received.length;
  const second = fusion.sound({ file: sound });
  await until(() => second.state === 'confirmed', 'the second alarm confirmed');
  assert.deepEqual(second.status().stereo, { serial: '4444444444', name: 'Saloon' });
  assert.equal(saloonRenderer.plays().length, 1);
  assert.equal(galleyRenderer.actions.length, galleyActions, 'nothing sent to the galley stereo\'s renderer');
  assert.deepEqual([fusion.udn, fusion.udnFor], [saloonRenderer.udn, '4444444444']);
  assert.deepEqual(galley.commands(galleyReceived), [['requestStatus', {}]], 'the other asked for its status, then left');
  await second.stop();
});

test('two stereos in standby with the name configured, one answering later: neither chosen nor turned on', async (t) => {
  const lan = await new FakeLan().start();
  const one = await new FakeStereo({ lan, serial: '1111111111', name: 'Deck', power: false }).start();
  const two = await new FakeStereo({ lan, serial: '2222222222', name: 'Deck', power: false, hidden: true }).start();
  const fusion = new FusionAlarm({}, { network: lan.networkOptions, upnp: NO_UPNP, timing: FAST, stereo: 'deck' });
  t.after(async () => {
    await fusion.close();
    await one.close();
    await two.close();
    await lan.close();
  });
  const later = setTimeout(() => {
    two.hidden = false;
  }, 150);
  t.after(() => clearTimeout(later));
  const alarm = fusion.sound({ file: soundIn(t) });
  await until(() => alarm.state === 'retrying', 'a failed attempt');
  assert.equal(alarm.status().reason, 'several Fusion stereos named deck on the network');
  await alarm.stop();
  assert.ok([...one.commands(), ...two.commands()].every(([name]) => name === 'requestStatus'), 'only asked for their status');
  assert.deepEqual([one.power, two.power], [false, false]);
});

test('no stereo heard before: all those answering within findMs counted, the one with the lowest serial number taken', async (t) => {
  const lan = await new FakeLan().start();
  const one = await new FakeStereo({ lan, serial: '1000000000' }).start();
  const two = await new FakeStereo({ lan, serial: '900000001', hidden: true }).start();
  const fusion = new FusionAlarm({}, { network: lan.networkOptions, upnp: NO_UPNP, timing: FAST });
  t.after(async () => {
    await fusion.close();
    await one.close();
    await two.close();
    await lan.close();
  });
  const later = setTimeout(() => {
    two.hidden = false;
  }, 200);
  t.after(() => clearTimeout(later));
  const alarm = fusion.sound({ file: soundIn(t) });
  await until(() => alarm.state === 'retrying', 'a failed attempt');
  assert.equal(alarm.status().stereo.serial, '900000001', 'the lowest, its digits read as a number');
  await alarm.stop();
});

test('the stereo an alarm sounds on, or would: the one its alarm found; else the one it takes of those answering, then of those heard, then of those only remembered', () => {
  const { clock, time } = controlledClock();
  const fusion = new FusionAlarm({}, { clock, upnp: NO_UPNP });
  const { network } = fusion;
  assert.equal(fusion.soundsOn(), null, 'none');
  // Documentation addresses, only remembered: nothing is started, so nothing is reached.
  const remembered = network.remember('3000000000', '192.0.2.13');
  network.remember('4000000000', '192.0.2.14');
  assert.equal(fusion.soundsOn(), remembered, 'only remembered: the lowest serial number');
  const heard = network.remember('5000000000', '192.0.2.15');
  network._seen(heard);
  assert.equal(fusion.soundsOn(), heard, 'heard, before those only remembered');
  time.advance(TIMING.missingMs);
  const answering = network.remember('6000000000', '192.0.2.16');
  network._seen(answering);
  assert.equal(fusion.soundsOn(), answering, 'answering, before one not heard for missingMs');
  const lower = network.remember('900000001', '192.0.2.17');
  network._seen(lower);
  assert.equal(fusion.soundsOn(), lower, 'of those answering, the lowest serial number, its digits read as a number');
  fusion._alarm = { status: () => ({ stereo: { serial: '6000000000', name: 'Saloon' } }) };
  assert.equal(fusion.soundsOn(), answering, 'the one its alarm found, first');
  fusion._alarm = { status: () => ({ stereo: null }) };
  assert.equal(fusion.soundsOn(), lower, 'its alarm has found none');

  const named = (stereo) => new FusionAlarm({}, { clock, upnp: NO_UPNP, network, stereo }).soundsOn();
  assert.equal(named('6000000000'), answering, 'one configured by serial number');
  assert.equal(named('5000000000'), heard, 'one configured, not heard for missingMs, though others answer');
  assert.equal(named('3000000000'), remembered, 'one configured, only remembered');
  answering.name = 'Deck';
  assert.equal(named('deck'), answering, 'by unit name');
  lower.name = 'Deck';
  assert.equal(named('deck'), null, 'several with that name: none');
  assert.equal(named('Saloon'), null, 'none with that name');
});

test('putBack: what an earlier alarm found set back once on the stereo found by its serial number, what it does not know left as it is; no alarm meanwhile', async (t) => {
  const { stereo, fusion } = await rig(t, { stereo: { source: UPNP, volumes: [12, 12, 12, 12] } });
  const states = [];
  const before = { power: false, mute: true, source: AUX, volumes: [6, null, 0, 1] };
  const alarm = fusion.putBack({ serial: '1234567890', ip: '127.0.0.1', before }, { onState: (s) => states.push(s.state) });
  assert.throws(() => fusion.sound({ file: 'anchor' }), /already sounding/);
  await alarm.finished;
  assert.equal(alarm.status().restored, true);
  assert.deepEqual(stereo.state, { power: false, mute: true, source: AUX, volumes: [6, 12, 0, 1] });
  assert.deepEqual(stereo.commands().filter(([name]) => name !== 'requestStatus'), [
    ['setZoneVolume', { zone: 0, volume: 6 }],
    ['setZoneVolume', { zone: 2, volume: 0 }],
    ['setZoneVolume', { zone: 3, volume: 1 }],
    ['setSource', { source: AUX }],
    ['setMute', { on: true }],
    ['setPower', { on: false }],
  ]);
  assert.deepEqual(states, ['stopped']);
  assert.equal(fusion.alarm, null);
  assert.equal(fusion.network.attached, false);
});

test('putBack: a stereo in standby turned on to put it back, then in standby again', async (t) => {
  const { stereo, fusion } = await rig(t, { stereo: { power: false, source: UPNP, volumes: [12, 12, 12, 12] }, renderer: { on: false } });
  const alarm = fusion.putBack({ serial: '1234567890', ip: '127.0.0.1', before: { power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] } });
  await alarm.finished;
  assert.deepEqual([alarm.status().restored, alarm.status().reached], [true, true]);
  assert.deepEqual(stereo.state, { power: false, mute: false, source: BT, volumes: [6, 3, 0, 1] });
  const power = stereo.commands().filter(([name]) => name === 'setPower');
  assert.deepEqual(power, [['setPower', { on: true }], ['setPower', { on: false }]]);
});

test('putBack: the stereo found by its serial number at the port it announces, its last one closed', async (t) => {
  const { stereo, fusion } = await rig(t, { network: { controlPort: await freePort() } });
  const alarm = fusion.putBack({ serial: '1234567890', ip: '127.0.0.1', before: { power: true, mute: true, source: AUX, volumes: [1, 2, 3, 4] } });
  await alarm.finished;
  assert.equal(alarm.status().restored, true);
  assert.deepEqual(stereo.state, { power: true, mute: true, source: AUX, volumes: [1, 2, 3, 4] });
});

test('putBack: another stereo announcing the address kept, the one kept not answering: the stereo there left as it is, only asked for its status, and let go', async (t) => {
  const { stereo, fusion, lines } = await rig(t);
  const alarm = fusion.putBack({ serial: '9999999999', ip: '127.0.0.1', before: { power: false, mute: true, source: AUX, volumes: [1, 2, 3, 4] } });
  await alarm.finished;
  assert.equal(alarm.status().restored, false);
  assert.deepEqual(alarm.status().unrestored, ['the stereo, not found']);
  assert.equal(alarm.status().reached, false);
  assert.ok(lines.includes('Fusion: no Fusion stereo 9999999999 answered on the network'));
  assert.ok(stereo.commands().every(([name]) => name === 'requestStatus'), 'only asked for its status');
  await until(() => stereo.clients.size === 0, 'its connection let go');
  assert.deepEqual(stereo.state, { power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] });
});

test('an alarm given what an earlier one found on a stereo it could not put back: on that stereo, that put back, a zone it left out left as it is; on another, what it finds', async (t) => {
  const { stereo, fusion, sound, lines } = await rig(t, { stereo: { power: false } });
  // As the earlier alarm left it: on, on UPnP, unmuted and loud.
  stereo.takeOver(UPNP, { zone1: 20 });
  stereo.power = true;
  stereo.mute = false;
  const earlier = { serial: stereo.serial, before: { power: false, mute: true, source: AUX, volumes: [1, 2, 3, null] } };
  const snapshots = [];
  const alarm = fusion.sound({ file: sound, earlier, onSnapshot: (record) => snapshots.push(record) });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.deepEqual(snapshots, [{ serial: stereo.serial, ip: '127.0.0.1', before: earlier.before }], 'kept as the earlier alarm found it');
  assert.ok(lines.includes(`Fusion: before the alarm, as an earlier one found it: ${JSON.stringify(earlier.before)}`));
  assert.deepEqual(stereo.volumes, [12, 12, 12, 1], 'zone 4 not set');
  const final = await alarm.stop();
  assert.deepEqual([final.restored, final.reached, final.unrestored], [true, true, []]);
  assert.deepEqual(stereo.state, { power: false, mute: true, source: AUX, volumes: [1, 2, 3, 1] }, 'what that alarm found');
  assert.ok(stereo.commands().every(([name, f]) => name !== 'setZoneVolume' || f.zone !== 3), 'zone 4 never set');

  const now = stereo.state;
  const other = fusion.sound({ file: sound, earlier: { serial: '9999999999', before: earlier.before } });
  await until(() => other.state === 'confirmed', 'the next alarm confirmed');
  assert.ok(lines.includes('Fusion: stereo 9999999999, which an earlier alarm could not put back, is left as it is'));
  await other.stop();
  assert.deepEqual(stereo.state, now, 'what it found put back');
});

test('UDP port 9630 taken: logged once, and the stereo still reached at its last address, to put it back and for an alarm', async (t) => {
  const udp = fakeUdp({ fails: () => 'EADDRINUSE' });
  const { stereo, fusion, sound, lines } = await rig(t, { network: { createSocket: udp.createSocket } });
  const putBack = fusion.putBack({ serial: '1234567890', ip: '127.0.0.1', before: { power: true, mute: true, source: AUX, volumes: [1, 2, 3, 4] } });
  await putBack.finished;
  assert.equal(putBack.status().restored, true);
  assert.deepEqual(stereo.state, { power: true, mute: true, source: AUX, volumes: [1, 2, 3, 4] });

  const alarm = fusion.sound({ file: sound });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.state, { power: true, mute: true, source: AUX, volumes: [1, 2, 3, 4] });
  assert.equal(lines.filter((line) => line.startsWith('Fusion: cannot listen on UDP port')).length, 1);
  assert.ok(udp.sockets.every((s) => s.sent.length === 0), 'no probe');
});

test('a stereo heard during an earlier alarm and gone since: tried, then left out', async (t) => {
  const { lan, stereo, fusion, sound, lines } = await rig(t);
  const first = fusion.sound({ file: sound });
  await until(() => first.state === 'confirmed', 'the first alarm confirmed');
  // Another stereo, with a lower serial number, at a port where nothing answers.
  const gone = new FakeStereo({ serial: '0000000001', name: 'Gone' });
  lan.send(gone.announcement({ port: await freePort() }));
  await until(() => fusion.network.stereos.length === 2, 'the other stereo heard');
  await first.stop();

  const second = fusion.sound({ file: sound });
  await until(() => second.state === 'confirmed', 'the second alarm confirmed');
  assert.equal(second.status().stereo.serial, stereo.serial);
  assert.ok(lines.includes('Fusion: stereo 0000000001 at 127.0.0.1: ECONNREFUSED; connecting again'), 'tried');
  await second.stop();
});

const SILENT_BYTES = silentTrack(fs.readFileSync(BUILT_IN.get('anchor').file)).length;

test('an alarm started quiet: the title shown once with the silent track, levels and mute left as they were; sounding again, a show under way is dropped and the alarm plays at once', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t);
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  assert.equal(alarm.state, 'quiet');
  await until(() => stereo.track.title === 'Silenced until 14:05' && stereo.track.playing, 'shown');
  assert.deepEqual(levelCommands(stereo.commands()), [], 'levels and mute as they were');
  assert.deepEqual(renderer.fetches.at(-1), { method: 'GET', status: 200, type: 'audio/mpeg', length: SILENT_BYTES });
  alarm.quiet('Silenced until 14:05');
  await sleep(100);
  assert.equal(renderer.plays().length, 1, 'the same title: not shown again');

  renderer.delays.SetAVTransportURI = 300;
  const set = () => renderer.actions.filter((a) => a.action === 'SetAVTransportURI').length;
  const before = set();
  alarm.quiet('Silenced until 14:06');
  await until(() => set() > before, 'showing another title');
  alarm.resume();
  assert.equal(alarm.state, 'starting', 'at once');
  delete renderer.delays.SetAVTransportURI;
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.deepEqual(renderer.plays().map((p) => p.title), ['Silenced until 14:05', 'Anchor alarm'], 'the show dropped before its Play');
  assert.deepEqual([stereo.mute, stereo.volumes], [false, [12, 12, 12, 12]]);
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.state, { power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] });
});

test('sounding again as a show is played, then quiet again with the same title: the title shown again', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t);
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  renderer.delays.Play = 300;
  await until(() => renderer.actions.some((a) => a.action === 'Play'), 'the show played');
  alarm.resume();
  delete renderer.delays.Play;
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  alarm.quiet('Silenced until 14:05');
  await until(() => stereo.track.title === 'Silenced until 14:05' && stereo.track.playing, 'shown again');
  assert.deepEqual(renderer.plays().map((p) => p.title), ['Silenced until 14:05', 'Anchor alarm', 'Silenced until 14:05']);
  await alarm.stop();
});

test('sounding again after a silence with another title: that one shown, cleaned, and numbered afresh; with the same title, or none, numbered on', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t);
  const alarm = fusion.sound({ file: sound, title: 'Anchor dragging' });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const again = async (title, silenced) => {
    alarm.quiet(silenced);
    await until(() => stereo.track.title === silenced && stereo.track.playing, `"${silenced}" shown`);
    alarm.resume(title);
    await until(() => alarm.state === 'confirmed', `confirmed after "${silenced}"`);
  };
  await again(' GPS\u0007lost ', 'Silenced until 14:05');
  await again('GPS lost', 'Silenced until 14:10');
  await again(undefined, 'Silenced until 14:15');
  assert.deepEqual(renderer.plays().map((p) => p.title), [
    'Anchor dragging', 'Silenced until 14:05', 'GPS lost', 'Silenced until 14:10', 'GPS lost 2', 'Silenced until 14:15', 'GPS lost 3',
  ]);
  await alarm.stop();
});

test('a quiet show that wakes the stereo: its player, slow to answer, looked for again until it does, and the title shown', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t, { stereo: { power: false }, renderer: { on: false, lateMs: 600 } });
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  await until(() => stereo.track.title === 'Silenced until 14:05' && stereo.track.playing, 'shown once its player answered');
  assert.deepEqual(stereo.commands().filter(([name]) => name === 'setPower'), [['setPower', { on: true }]], 'woken');
  assert.ok(lines.includes('Fusion: no Fusion renderer found; showing it again in 0.0 s'), 'looked for again');
  assert.deepEqual(renderer.plays().map((p) => p.title), ['Silenced until 14:05']);
  assert.equal(alarm.state, 'quiet');
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.equal(stereo.power, false, 'back in standby');
});

test('a quiet show looking for the player of the stereo it woke: given up at once as the alarm sounds again, or stops', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t, {
    stereo: { power: false }, renderer: { on: false, lateMs: 1500 }, alarm: { timing: { ...FAST, retryMs: [1000, 40, 80] } },
  });
  const looking = () => lines.filter((line) => line.endsWith('; showing it again in 1.0 s')).length;
  const shows = () => renderer.actions.filter((a) => a.action === 'SetAVTransportURI' && a.title.startsWith('Silenced')).length;
  let alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  await until(() => looking() > 0, 'looking for its player');
  let at = Date.now();
  alarm.resume();
  const looked = looking();
  await until(() => lines.includes('Fusion: no Fusion renderer found; trying again in 1.0 s'), 'the alarm looking for it');
  assert.ok(Date.now() - at < 800, 'at once, not after the wait between searches');
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed once its player answered');
  assert.equal(looking(), looked, 'no longer looked for to show');
  assert.deepEqual(renderer.plays().map((p) => p.title), ['Anchor alarm']);
  await alarm.stop();
  assert.equal(stereo.power, false);

  alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  await until(() => looking() > looked, 'looking for its player again');
  at = Date.now();
  const final = await alarm.stop();
  assert.ok(Date.now() - at < 800, 'at once');
  assert.equal(final.restored, true);
  assert.equal(stereo.power, false, 'back in standby');
  await sleep(1600);
  assert.equal(shows(), 0, 'nothing shown');
  assert.equal(renderer.plays().length, 1);
});

test('an alarm confirmed only on the connection open at Play: progress on a new one, ahead of its mute, confirms nothing, and the stereo muted meanwhile silences nothing', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t, { stereo: { tickMs: 60 * 1000 }, alarm: { timing: { ...FAST, confirmMs: 2000 } } });
  let asked = 0;
  const alarm = fusion.sound({
    file: sound,
    onSilence: () => {
      asked += 1;
      return false;
    },
  });
  await until(() => stereo.track.playing, 'played, its progress at 0');
  await sleep(100); // heard on the first connection
  stereo.silent.add('mute');
  stereo.mute = true; // muted meanwhile, not reported yet
  stereo.disconnectAll();
  await until(() => stereo.connections === 2, 'connected again');
  await sleep(100); // its status, with no mute, heard on the second
  stereo.track.progress = 2;
  stereo.report('progress');
  await sleep(150);
  stereo.silent.delete('mute');
  stereo.tickMs = 40;
  stereo.report('mute');
  await until(() => alarm.state === 'confirmed' && renderer.plays().length === 2, 'played again, and confirmed', 8000);
  assert.equal(stereo.mute, false, 'unmuted as it played again');
  assert.equal(asked, 0, 'nothing silenced');
  await alarm.stop();
});

test('the stereo muted, or put in standby, as it plays the alarm it confirmed: onSilence asked once for each; quiet as it says so, else a mute left so and standby played again', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t);
  let silences = false;
  let asked = 0;
  const alarm = fusion.sound({
    file: sound,
    onSilence: () => {
      asked += 1;
      if (silences) alarm.quiet('Silenced until 14:05');
      return silences;
    },
  });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const plays = renderer.plays().length;
  stereo.mute = true;
  stereo.report('mute');
  stereo.report('mute');
  await sleep(FAST.stallMs + 100);
  assert.equal(asked, 1, 'once, for the change');
  assert.deepEqual([alarm.state, stereo.mute, renderer.plays().length], ['confirmed', true, plays], 'a mute left so');
  stereo.mute = false;
  stereo.report('mute');
  stereo.setPower(false);
  await until(() => alarm.state === 'confirmed' && renderer.plays().length > plays && stereo.power, 'woken, and played again');
  assert.equal(asked, 2);
  await until(() => renderer.listeners.length === 1, 'its renderer warmed up: one port again');

  silences = true;
  stereo.mute = true;
  stereo.report('mute');
  assert.equal(asked, 2, 'not yet heard');
  await until(() => stereo.track.title === 'Silenced until 14:05', 'quiet');
  assert.equal(asked, 3);
  assert.equal(alarm.state, 'quiet');
  assert.ok(lines.includes('Fusion: silenced at the stereo, muted'));
  await alarm.stop();
});

/** An alarm that the stereo, muted or put in standby, silences, counting each time it asks: `alarm.asked`. */
function counted(fusion, sound, options = {}) {
  const alarm = fusion.sound({
    file: sound,
    ...options,
    onSilence: () => {
      alarm.asked += 1;
      alarm.quiet('Silenced until 14:05');
      return true;
    },
  });
  alarm.asked = 0;
  return alarm;
}

/** The track the stereo plays, one second in, so heard there, yet not confirmed. */
function oneSecondIn(stereo) {
  stereo.track.progress = 1;
  stereo.report('progress');
}

test('before the alarm is confirmed, the stereo muted as it plays the alarm\'s track: onSilence asked, and quiet as it says so; not for a mute before that', async (t) => {
  // Its progress advances only as the test reports it, so the alarm is never confirmed.
  const { stereo, fusion, sound, lines } = await rig(t, { stereo: { tickMs: 60 * 1000, silent: ['title'] }, alarm: { timing: { ...FAST, confirmMs: 5000 } } });
  const alarm = counted(fusion, sound);
  await until(() => stereo.track.playing, 'played, its title not reported');
  await sleep(100);
  oneSecondIn(stereo);
  stereo.mute = true;
  stereo.report('mute');
  await sleep(150);
  assert.equal(alarm.asked, 0, 'not before the stereo reports the alarm\'s track');
  stereo.mute = false;
  stereo.report('mute');
  stereo.silent.delete('title');
  stereo.report('title');
  await sleep(150);
  assert.deepEqual([alarm.state, alarm.asked], ['playing', 0], 'unconfirmed');
  stereo.mute = true;
  stereo.report('mute');
  await until(() => alarm.state === 'quiet', 'quiet');
  assert.equal(alarm.asked, 1);
  assert.ok(lines.includes('Fusion: silenced at the stereo, muted'));
  await until(() => stereo.track.title === 'Silenced until 14:05', 'the silence shown');
  await alarm.stop();
});

test('before the alarm is confirmed, the stereo put in standby as it plays the alarm\'s track: a silence too', async (t) => {
  const { stereo, fusion, sound, lines } = await rig(t, { stereo: { tickMs: 60 * 1000 }, alarm: { timing: { ...FAST, confirmMs: 5000 } } });
  const alarm = silenceable(fusion, sound);
  const heard = fusion.network.stereo(stereo.serial);
  const reported = () => heard.upnpSource() !== null && heard.source === heard.upnpSource() && heard.track(heard.upnpSource()).title === stereo.track.title;
  await until(() => stereo.track.playing && reported(), 'the alarm\'s track reported, unconfirmed');
  oneSecondIn(stereo);
  await sleep(50);
  assert.equal(alarm.state, 'playing');
  stereo.setPower(false);
  await until(() => alarm.state === 'quiet', 'quiet');
  assert.ok(lines.includes('Fusion: silenced at the stereo, put in standby'));
  await alarm.stop();
});

test('before the alarm is confirmed, the stereo muted as it reports the alarm\'s track, before it has played half a second: a silence once it has', async (t) => {
  const { stereo, fusion, sound, lines } = await rig(t, { stereo: { tickMs: 60 * 1000 }, alarm: { timing: { ...FAST, confirmMs: 5000 } } });
  const alarm = counted(fusion, sound);
  const heard = fusion.network.stereo(stereo.serial);
  await until(() => stereo.track.playing && heard.track(heard.upnpSource()).title === stereo.track.title, 'the alarm\'s track reported, at its start');
  await sleep(100); // its zone levels set again
  stereo.mute = true;
  stereo.report('mute');
  await sleep(150);
  assert.deepEqual([alarm.asked, alarm.state], [0, 'playing'], 'not yet heard');
  oneSecondIn(stereo);
  await until(() => alarm.state === 'quiet', 'quiet');
  assert.equal(alarm.asked, 1);
  assert.ok(lines.includes('Fusion: silenced at the stereo, muted'));
  await alarm.stop();
});

test('before the alarm is confirmed, on a stereo put in standby during a silence and woken as the alarm sounds again, its unmute reported first: a mute silences it', async (t) => {
  const { stereo, fusion, sound, lines } = await rig(t, { stereo: { bootMs: 300 }, renderer: { lateMs: 400 }, alarm: { timing: { ...FAST, wakeMs: 5000, confirmMs: 5000 } } });
  const alarm = counted(fusion, sound);
  const heard = fusion.network.stereo(stereo.serial);
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  alarm.quiet('Silenced until 14:05');
  await until(() => stereo.track.title === 'Silenced until 14:05', 'the silence shown');
  stereo.setPower(false);
  await until(() => !heard.power, 'in standby');
  stereo.tickMs = 60 * 1000;
  alarm.resume('Anchor dragging');
  await until(() => stereo.power && stereo.track.playing && heard.track(heard.upnpSource()).title === stereo.track.title, 'woken, the alarm\'s track reported');
  await sleep(100);
  oneSecondIn(stereo);
  await sleep(50);
  assert.deepEqual([alarm.asked, alarm.state], [0, 'playing']);
  stereo.mute = true;
  stereo.report('mute');
  await until(() => alarm.state === 'quiet', 'quiet');
  assert.equal(alarm.asked, 1);
  assert.ok(lines.includes('Fusion: silenced at the stereo, muted'));
  await alarm.stop();
});

test('before the alarm is confirmed, the mute a stereo woken from standby reports as it starts, playing the alarm\'s track: no silence', async (t) => {
  // An earlier alarm's record: the stereo is played as it starts, its settings lost meanwhile.
  const { stereo, fusion, sound } = await rig(t, {
    stereo: { power: false, mute: true, bootMs: 500, dropsWhileBooting: true, tickMs: 60 * 1000 },
    renderer: { on: false, lateMs: 100 },
    alarm: { timing: { ...FAST, wakeMs: 1200, confirmMs: 3000 } },
  });
  const alarm = counted(fusion, sound, { earlier: { serial: stereo.serial, before: { power: false, mute: true, source: BT, volumes: [6, 3, 0, 1] } } });
  await until(() => stereo.track.playing, 'played as it starts');
  await until(() => !stereo.booting, 'started');
  oneSecondIn(stereo);
  stereo.report('volumes');
  stereo.report('source');
  stereo.report('mute');
  await sleep(150);
  assert.deepEqual([alarm.asked, alarm.state], [0, 'playing']);
  await alarm.stop();
});

test('before the alarm is confirmed, the mute a connection opened just before Play reports, as the stereo plays the alarm\'s track: no silence', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t, {
    stereo: { source: UPNP, titleOnSet: true, tickMs: 60 * 1000, unmuteOnVolume: false },
    renderer: { delays: { SetAVTransportURI: 300 } },
    alarm: { timing: { ...FAST, confirmMs: 3000 } },
  });
  const alarm = counted(fusion, sound);
  await until(() => renderer.actions.some((a) => a.action === 'SetAVTransportURI'), 'the track being set');
  const { connections } = stereo;
  stereo.silent.add('mute'); // its mute unheard on the next connection, until reported
  stereo.drop = (command) => command.name === 'setMute';
  stereo.mute = true;
  stereo.disconnectAll();
  await until(() => stereo.connections > connections, 'connected again');
  assert.equal(renderer.plays().length, 0, 'before Play');
  await until(() => stereo.track.playing, 'played');
  oneSecondIn(stereo);
  stereo.silent.delete('mute');
  stereo.report('mute');
  await sleep(150);
  assert.deepEqual([alarm.asked, alarm.state], [0, 'playing']);
  await alarm.stop();
});

test('before the alarm is confirmed, the stereo muted for a moment as it switches to the alarm\'s track: no silence', async (t) => {
  const { stereo, fusion, sound } = await rig(t, { stereo: { source: UPNP, titleOnSet: true } });
  const play = stereo.play.bind(stereo);
  stereo.play = (...args) => {
    stereo.mute = true;
    stereo.report('mute');
    setTimeout(() => {
      stereo.mute = false;
      stereo.report('mute');
    }, 10);
    return play(...args);
  };
  const alarm = counted(fusion, sound);
  await until(() => alarm.state === 'confirmed' || alarm.state === 'quiet', 'the alarm confirmed, or quiet');
  assert.deepEqual([alarm.asked, alarm.state], [0, 'confirmed']);
  await alarm.stop();
});

test('the stereo muted to silence the alarm, not reporting the title it shows: played again, and left muted', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t);
  const alarm = silenceable(fusion, sound);
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const mark = stereo.received.length;
  stereo.silent.add('title');
  stereo.mute = true;
  stereo.report('mute');
  await until(() => renderer.plays().filter((p) => p.title === 'Silenced until 14:05').length === 2, 'played again');
  assert.ok(lines.includes('Fusion: the stereo does not show "Silenced until 14:05" playing; showing it again in 0.0 s'));
  assert.deepEqual([alarm.state, stereo.mute], ['quiet', true], 'left muted');
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name === 'setMute'), []);
  await alarm.stop();
});

test('the first title reported in the same read as another source taking the stereo: left muted, on that source', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t);
  const heard = fusion.network.stereo(stereo.serial);
  const alarm = silenceable(fusion, sound);
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const mark = stereo.received.length;
  stereo.silent.add('title');
  stereo.mute = true;
  stereo.report('mute');
  await until(() => stereo.track.title === 'Silenced until 14:05' && stereo.track.playing, 'played, its title not reported');
  stereo.pauseUpnp();
  stereo.source = BT;
  stereo.write(Buffer.concat([
    messages.title(UPNP, 'Silenced until 14:05'),
    messages.sourceCount(stereo.sources.length), ...stereo.sources.map((s) => messages.source(s, BT)),
  ]));
  await until(() => heard.source === BT, 'both heard');
  const plays = renderer.plays().length;
  await sleep(FAST.confirmMs + 100);
  assert.deepEqual([alarm.state, stereo.mute, stereo.source, renderer.plays().length], ['quiet', true, BT, plays], 'shown: left muted, on that source');
  assert.ok(lines.includes('Fusion: another source took over: left as it is, until the next title'));
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name === 'setMute'), []);
  await alarm.stop();
});

test('the first title reported on a connection opened since Play, ahead of the source another took meanwhile: left muted', async (t) => {
  const { stereo, fusion, sound } = await rig(t);
  const heard = fusion.network.stereo(stereo.serial);
  const alarm = silenceable(fusion, sound);
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const mark = stereo.received.length;
  stereo.silent.add('title');
  stereo.mute = true;
  stereo.report('mute');
  await until(() => stereo.track.title === 'Silenced until 14:05' && stereo.track.playing, 'played, its title not reported');
  const { connections, replyMs } = stereo;
  stereo.replyMs = 200; // its answer to the status request comes after the title
  stereo.disconnectAll();
  stereo.pauseUpnp();
  stereo.source = BT; // unheard
  await until(() => stereo.connections > connections, 'connected again');
  stereo.write(messages.title(UPNP, 'Silenced until 14:05'));
  await until(() => heard.source === BT, 'its source heard');
  stereo.replyMs = replyMs;
  assert.deepEqual([alarm.state, stereo.mute], ['quiet', true], 'left muted');
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name === 'setMute'), []);
  await alarm.stop();
});

test('the stereo muted as the first show of a silence from the phones waits for its title: left muted', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t);
  const heard = fusion.network.stereo(stereo.serial);
  const alarm = fusion.sound({ file: sound });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const mark = stereo.received.length;
  stereo.silent.add('title');
  alarm.quiet('Silenced until 14:05');
  await until(() => stereo.track.title === 'Silenced until 14:05' && stereo.track.playing, 'played, its title not reported');
  stereo.mute = true;
  stereo.report('mute');
  stereo.silent.delete('title');
  stereo.report('title');
  await until(() => heard.track(UPNP).title === 'Silenced until 14:05', 'its title heard');
  const plays = renderer.plays().length;
  await sleep(FAST.confirmMs + 100);
  assert.deepEqual([alarm.state, stereo.mute, renderer.plays().length], ['quiet', true, plays], 'shown: left muted');
  assert.ok(lines.includes('Fusion: the stereo was muted: left as it is, until the next title'));
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name === 'setMute'), []);
  await alarm.stop();
});

test('another title as the first show waits for the stereo to report its own: a first show still, the stereo unmuted once it reports it', async (t) => {
  const { stereo, fusion, sound } = await rig(t);
  const alarm = silenceable(fusion, sound);
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  stereo.silent.add('title');
  stereo.mute = true;
  stereo.report('mute');
  await until(() => stereo.track.title === 'Silenced until 14:05' && stereo.track.playing, 'played, its title not reported');
  alarm.quiet('Silenced until 14:10'); // as a phone's time zone changes it
  stereo.silent.delete('title');
  await until(() => stereo.track.title === 'Silenced until 14:10' && stereo.mute === false, 'the other title shown, and unmuted');
  assert.equal(alarm.state, 'quiet');
  await alarm.stop();
});

test('the stereo muted again during the silence, once unmuted to show it: left muted, as another title is shown too', async (t) => {
  const { stereo, fusion, sound } = await rig(t);
  const heard = fusion.network.stereo(stereo.serial);
  const alarm = silenceable(fusion, sound);
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  stereo.mute = true;
  stereo.report('mute');
  await until(() => stereo.track.title === 'Silenced until 14:05' && stereo.mute === false, 'shown, and unmuted');
  const mark = stereo.received.length;
  stereo.mute = true;
  stereo.report('mute');
  await until(() => heard.mute === true, 'muted again, as the alarm hears');
  alarm.quiet('Silenced until 14:10');
  await until(() => stereo.track.title === 'Silenced until 14:10', 'the other title shown');
  await sleep(FAST.confirmMs + 100);
  assert.deepEqual([alarm.state, stereo.mute], ['quiet', true], 'left muted');
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name === 'setMute'), []);
  await alarm.stop();
});

test('the stereo muted, or on another source, between a silence\'s shows: left as it is, not shown again; another title not shown on that source either', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t, { stereo: { silent: ['title'] }, alarm: { timing: { ...FAST, retryMs: [300] } } });
  const heard = fusion.network.stereo(stereo.serial);
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  const failed = () => lines.filter((line) => line.includes('; showing it again in ')).length;
  const left = (why) => lines.filter((line) => line === `Fusion: ${why}: left as it is, until the next title`).length;
  const sets = () => renderer.actions.filter((a) => a.action === 'SetAVTransportURI').length;
  await until(() => failed() === 1, 'not shown, to be shown again');
  let set = sets();
  stereo.mute = true;
  stereo.report('mute');
  await until(() => left('the stereo was muted') === 1, 'left muted');
  assert.equal(sets(), set, 'not shown again');

  stereo.mute = false;
  stereo.report('mute');
  await until(() => heard.mute === false, 'unmuted, as the alarm hears');
  alarm.quiet('Silenced until 14:10');
  await until(() => failed() === 2, 'not shown, to be shown again');
  set = sets();
  stereo.takeOver(AUX);
  await until(() => left('another source took over') === 1, 'left on that source');
  alarm.quiet('Silenced until 14:15');
  await until(() => left('another source took over') === 2, 'the next title left on that source');
  await sleep(100);
  assert.deepEqual([sets(), stereo.source, alarm.state], [set, AUX, 'quiet'], 'not shown again');
  assert.deepEqual(stereo.commands().filter(([name]) => name === 'setMute'), [], 'never unmuted');
  await alarm.stop();
});

test('another source chosen at the stereo as a show stops its player, to set its track again: left as it is, the track neither set nor played', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t);
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  await until(() => lines.some((line) => line.startsWith('Fusion: "Silenced until 14:05" shown ')), 'shown');
  const actions = renderer.actions.length;
  renderer.delays.Stop = 200;
  stereo.endTrack();
  await until(() => renderer.actions.slice(actions).some((a) => a.action === 'Stop'), 'its player being stopped');
  stereo.takeOver(AUX);
  await until(() => lines.includes('Fusion: another source took over: left as it is, until the next title'), 'left on that source');
  await sleep(100);
  assert.deepEqual(renderer.actions.slice(actions).map((a) => a.action), ['Stop'], 'neither set nor played');
  assert.deepEqual([stereo.source, alarm.state], [AUX, 'quiet']);
  await alarm.stop();
});

test('an unmute to show the title that the stereo loses: the show not counted, and the stereo unmuted again as it is shown again', async (t) => {
  const { stereo, fusion, sound, lines } = await rig(t);
  const alarm = silenceable(fusion, sound);
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const mark = stereo.received.length;
  let unmutes = 0;
  stereo.drop = (command) => command.name === 'setMute' && unmutes++ === 0;
  stereo.mute = true;
  stereo.report('mute');
  await until(() => lines.some((line) => line.startsWith('Fusion: "Silenced until 14:05" shown ')), 'shown');
  assert.ok(lines.some((line) => line.startsWith('Fusion: the stereo stays muted over "Silenced until 14:05"; showing it again in ')));
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name === 'setMute'), [['setMute', { on: false }], ['setMute', { on: false }]], 'unmuted again');
  assert.deepEqual([alarm.state, stereo.mute], ['quiet', false]);
  await alarm.stop();
});

test('an alarm started quiet on a muted stereo: unmuted once it reports the title; sounding again, its levels set before its Play; muted again as it is put back', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t, { stereo: { mute: true } });
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  await until(() => stereo.track.title === 'Silenced until 14:05' && stereo.mute === false, 'shown, and unmuted');
  assert.deepEqual(levelCommands(stereo.commands()), [['setMute', { on: false }]], 'no level');
  const mark = stereo.received.length;
  alarm.resume();
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const play = renderer.plays().find((p) => p.title === 'Anchor alarm');
  const levels = stereo.received.slice(mark).filter((c) => c.name === 'setZoneVolume');
  assert.ok(levels.length === 4 && levels.every((c) => c.seq < play.seq), 'its levels before its Play');
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.state, { power: true, mute: true, source: BT, volumes: [6, 3, 0, 1] }, 'as it was, muted');
});

test('a first show of the title an earlier alarm showed, which the stereo still has: unmuted only once the stereo reports it again', async (t) => {
  const { stereo, fusion, sound } = await rig(t, { stereo: { mute: true } });
  let alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  await until(() => stereo.track.title === 'Silenced until 14:05' && stereo.mute === false, 'shown, and unmuted');
  await alarm.stop();
  assert.equal(stereo.mute, true, 'put back muted');
  stereo.silent.add('title');
  alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  await until(() => stereo.track.title === 'Silenced until 14:05' && stereo.track.playing, 'played, its title not reported');
  await sleep(FAST.confirmMs / 2);
  assert.equal(stereo.mute, true, 'not unmuted on the title it had');
  stereo.silent.delete('title');
  await until(() => stereo.mute === false, 'unmuted once it reports it');
  await alarm.stop();
});

test('an alarm started quiet on a muted stereo, with what an earlier alarm found, its mute unknown: left muted, as that could not be put back', async (t) => {
  const { stereo, fusion, sound } = await rig(t, { stereo: { mute: true } });
  const earlier = { serial: stereo.serial, before: { power: true, mute: null, source: BT, volumes: [6, 3, 0, 1] } };
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05', earlier });
  await until(() => stereo.track.title === 'Silenced until 14:05' && stereo.track.playing, 'shown');
  await sleep(100);
  assert.equal(stereo.mute, true, 'left muted');
  const final = await alarm.stop();
  assert.deepEqual([final.restored, final.unrestored], [true, []]);
});

test('a stereo that reports a track\'s title as it is set, not as it plays: the first title counted, shown, and the stereo unmuted', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t, { stereo: { titleOnSet: true } });
  const alarm = silenceable(fusion, sound);
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  stereo.mute = true;
  stereo.report('mute');
  await until(() => stereo.track.title === 'Silenced until 14:05' && stereo.mute === false, 'shown, and unmuted');
  assert.equal(renderer.plays().filter((p) => p.title === 'Silenced until 14:05').length, 1, 'played once');
  assert.equal(alarm.state, 'quiet');
  await alarm.stop();
});

test('a hold of the power button: the stereo muted, then in standby after a quick player would have shown the title; woken, the title shown, and unmuted', async (t) => {
  const holdMs = 600;
  const { stereo, fusion, sound } = await rig(t, { renderer: { lateMs: 300 }, alarm: { timing: { ...FAST, holdMs } } });
  const alarm = silenceable(fusion, sound);
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const mark = stereo.received.length;
  // A hold starts as a press: the stereo reports its mute, which silences the alarm, then goes into standby a moment later.
  stereo.mute = true;
  stereo.report('mute');
  await sleep(holdMs / 2);
  stereo.setPower(false);
  await until(() => stereo.power && stereo.track.title === 'Silenced until 14:05' && stereo.track.playing && stereo.mute === false, 'woken, shown, and unmuted');
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name === 'setPower'), [['setPower', { on: true }]], 'woken');
  assert.equal(alarm.state, 'quiet');
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.state, { power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] });
});

test('the stereo put in standby as the alarm plays, its player resuming its last track as it is woken: the alarm\'s sound no longer served, so not played again', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t, { renderer: { resumes: true } });
  const alarm = silenceable(fusion, sound);
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const { title } = renderer.loaded;
  const played = stereo.played.length;
  stereo.setPower(false);
  await until(() => renderer.resumed.some((r) => r.status !== null), 'its last track resumed as it is woken');
  await until(() => lines.some((line) => line.startsWith('Fusion: "Silenced until 14:05" shown ')), 'shown');
  assert.deepEqual(renderer.resumed, [{ title, status: 0 }], 'not served');
  assert.ok(stereo.played.slice(played).every((p) => p.title === 'Silenced until 14:05'), 'not played again');
  await alarm.stop();
});

test('a silence from the phones as an attempt wakes the stereo, whose player resumes its last track, the alarm\'s: that refused, so the alarm is not played again', async (t) => {
  const { stereo, renderer, ssdp, fusion, sound, lines } = await rig(t, { stereo: { silent: ['title'] }, renderer: { resumes: true, lateMs: 60 } });
  const alarm = fusion.sound({ file: sound });
  await until(() => stereo.played.length === 1, 'played, not confirmed');
  const { title } = renderer.loaded;
  const searches = ssdp.searches.length;
  stereo.setPower(false); // before it confirms: nothing silenced
  await until(() => stereo.power && ssdp.searches.length > searches, 'woken again, its player looked for');
  const played = stereo.played.length;
  alarm.quiet('Silenced until 14:05');
  await until(() => renderer.resumed.some((r) => r.status !== null), 'its last track resumed');
  await until(() => renderer.plays().some((p) => p.title === 'Silenced until 14:05'), 'shown');
  assert.deepEqual(renderer.resumed, [{ title, status: 403 }], 'refused');
  assert.ok(lines.includes('Fusion: GET of the sound from 127.0.0.1 refused'));
  assert.ok(stereo.played.slice(played).every((p) => p.title === 'Silenced until 14:05'), 'not played again');
  await alarm.stop();
});

test('the alarm\'s sound refused as soon as the alarm is quiet, as an attempt goes on, and served again by the same server once it sounds again', async (t) => {
  const { renderer, fusion, sound } = await rig(t);
  renderer.delays.Play = 300;
  const alarm = fusion.sound({ file: sound });
  await until(() => renderer.plays().length === 1, 'its Play sent');
  const { uri } = renderer.loaded;
  alarm.quiet('Silenced until 14:05');
  const refused = await get(uri);
  assert.deepEqual([refused.status, refused.body.length], [403, 0], 'refused');
  alarm.resume();
  assert.equal((await get(uri)).status, 200, 'served again');
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.equal(renderer.loaded.uri, uri, 'by the same server');
  await alarm.stop();
});

test('the stereo muted, then put in standby as the first show, which found it on, sets its track: left in standby', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t);
  const alarm = silenceable(fusion, sound);
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const mark = stereo.received.length;
  const actions = renderer.actions.length;
  renderer.delays.SetAVTransportURI = 200;
  stereo.mute = true;
  stereo.report('mute');
  await until(() => renderer.actions.slice(actions).some((a) => a.action === 'SetAVTransportURI'), 'its track being set');
  stereo.setPower(false);
  await until(() => lines.includes('Fusion: the stereo is in standby: left as it is, until the next title'), 'left in standby');
  await sleep(FAST.confirmMs);
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name === 'setPower' || name === 'setMute'), [], 'not woken, nor unmuted');
  assert.deepEqual([stereo.power, alarm.state], [false, 'quiet']);
  await alarm.stop();
});

test('a hold of the power button: the stereo woken, and woken again as it reports standby while it starts; put in standby once it reports more than its power: left so', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t, { stereo: { bootMs: 1500, heartbeatMs: 0 }, alarm: { timing: { ...FAST, retryMs: [100] } } });
  const alarm = silenceable(fusion, sound);
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const mark = stereo.received.length;
  const woken = () => stereo.commands(mark).filter(([name, { on }]) => name === 'setPower' && on).length;
  const failed = () => lines.filter((line) => line.includes('; showing it again in ')).length;
  renderer.broken = true; // never found once woken: shown again and again
  stereo.setPower(false);
  await until(() => woken() === 1 && failed() === 1, 'woken, and not shown');
  stereo.write(messages.power(false)); // as it starts, answering with its power alone
  await until(() => woken() === 2 && failed() === 2, 'woken again');
  for (const kind of ['mute', 'volumes', 'source']) stereo.report(kind); // started
  stereo.setPower(false);
  await until(() => lines.includes('Fusion: the stereo is in standby: left as it is, until the next title'), 'left in standby');
  assert.deepEqual([woken(), stereo.power, alarm.state], [2, false, 'quiet'], 'not woken again');
  await alarm.stop();
});

test('a silence on a stereo in standby: woken; put in standby once it has started, reporting more than its power: left so, at once', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t, {
    stereo: { power: false, bootMs: 300, heartbeatMs: 0 }, renderer: { on: false }, alarm: { timing: { ...FAST, wakeMs: 5000, retryMs: [100] } },
  });
  renderer.broken = true; // never found: shown again and again
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  const woken = () => stereo.commands().filter(([name, { on }]) => name === 'setPower' && on).length;
  const failed = () => lines.filter((line) => line.includes('; showing it again in ')).length;
  await until(() => failed() === 1, 'woken, and not shown');
  stereo.setPower(false);
  await until(() => lines.includes('Fusion: the stereo is in standby: left as it is, until the next title'), 'left in standby');
  assert.deepEqual([woken(), stereo.power, alarm.state], [1, false, 'quiet'], 'not woken again');
  await alarm.stop();
});

test('a first show on a stereo it wakes, whose paired player plays its first track untitled on a port that lingers: that port avoided next, and the title shown', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t, { stereo: { power: false }, renderer: { on: false, lingerMs: 5000 } });
  fusion.udn = renderer.udn; // paired: a search for it takes its first answer
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  await until(() => stereo.track.title === 'Silenced until 14:05' && stereo.track.playing, 'the title shown');
  const [cold, next] = renderer.plays();
  assert.deepEqual(stereo.played.map((p) => p.titled), [false, true], 'untitled at first');
  assert.ok(next.port !== cold.port && renderer.listeners.some((l) => l.port === cold.port), 'then on another port, the first still answering');
  assert.ok(lines.includes('Fusion: the stereo does not show "Silenced until 14:05" playing; showing it again in 0.0 s'));
  assert.equal(alarm.state, 'quiet');
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.equal(stereo.power, false, 'back in standby');
});

test('a show whose player is never found: looked for again with the alarm\'s backoff, without end', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t, {
    stereo: { power: false }, renderer: { on: false }, alarm: { timing: { ...FAST, retryMs: [100, 200, 300] } },
  });
  renderer.broken = true; // its description fails: never found
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  const delays = () => lines.map((line) => /; showing it again in (\d+\.\d) s$/.exec(line)).filter(Boolean).map((m) => m[1]);
  await until(() => delays().length >= 4, 'looked for again');
  assert.deepEqual(delays().slice(0, 4), ['0.1', '0.2', '0.3', '0.3']);
  assert.deepEqual([alarm.state, renderer.plays().length], ['quiet', 0]);
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.equal(stereo.power, false, 'back in standby');
});

test('a silence on a stereo in standby, whose first track after a wake has no picture: woken, and the title shown again until the stereo has its picture', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t, { stereo: { power: false }, renderer: { on: false, lateMs: 300, noPictureAfterWake: true } });
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  await until(() => lines.some((line) => line.startsWith('Fusion: "Silenced until 14:05" shown ')), 'shown');
  assert.ok(lines.some((line) => /^Fusion: "Silenced until 14:05" shown \d+\.\d s after Play$/.test(line)), 'with its picture');
  assert.deepEqual(stereo.played.map((p) => p.picture), [false, true], 'its picture the second time');
  assert.ok(lines.some((line) => line.startsWith('Fusion: the stereo shows "Silenced until 14:05" without its picture; showing it again in ')));
  assert.deepEqual(stereo.commands().filter(([name]) => name === 'setPower'), [['setPower', { on: true }]], 'woken');
  await sleep(FAST.confirmMs + FAST.stallMs);
  assert.deepEqual([alarm.state, renderer.plays().length], ['quiet', 2], 'then kept');
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.equal(stereo.power, false, 'back in standby');
});

test('the stereo put in standby to silence the alarm, its player playing the first show on a cold port that drops it at once: not counted, shown again as soon as the title is cleared, and counted on the next port', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t, { renderer: { coldTitled: true, lingerMs: 5000 }, alarm: { timing: { ...FAST, confirmMs: 3000 } } });
  fusion.udn = renderer.udn; // paired: a search for it takes its first answer
  const alarm = silenceable(fusion, sound);
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const mark = stereo.received.length;
  stereo.setPower(false);
  const shows = () => renderer.plays().filter((p) => p.title === 'Silenced until 14:05');
  await until(() => shows().length > 0, 'played');
  const playedAt = Date.now();
  await until(() => lines.some((line) => line.startsWith('Fusion: "Silenced until 14:05" shown ')), 'shown');
  assert.ok(Date.now() - playedAt < 2000, 'not confirmMs later');
  assert.ok(stereo.played.filter((p) => p.title === 'Silenced until 14:05').every((p) => p.titled && p.picture), 'titled, with its picture, every time');
  assert.notEqual(shows().at(-1).port, shows()[0].port, 'counted on the next port');
  assert.ok(lines.includes('Fusion: the stereo does not show "Silenced until 14:05" playing; showing it again in 0.0 s'));
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name === 'setPower'), [['setPower', { on: true }]], 'woken');
  assert.deepEqual([alarm.state, stereo.track.title, stereo.track.playing], ['quiet', 'Silenced until 14:05', true]);
  await alarm.stop();
});

test('during a silence, what is done at the stereo left as it is until the next title: a mute, another source, another track, standby', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t);
  const heard = fusion.network.stereo(stereo.serial);
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:00' });
  const left = (why) => lines.filter((line) => line === `Fusion: ${why}: left as it is, until the next title`).length;
  const steps = [
    // why, what is done at the stereo, and what is done there before the next title, if anything
    ['the stereo was muted', () => {
      stereo.mute = true;
      stereo.report('mute');
    }, () => {
      stereo.mute = false;
      stereo.report('mute');
    }],
    ['another source took over', () => stereo.takeOver(AUX), () => stereo.setSource(UPNP)],
    ['another track took over', () => {
      stereo.track.title = 'Another track';
      stereo.report('title');
    }],
    ['the stereo is in standby', () => stereo.setPower(false)],
  ];
  for (const [i, [why, act, undo]] of steps.entries()) {
    const title = `Silenced until 14:0${i}`;
    await until(() => lines.some((line) => line.startsWith(`Fusion: "${title}" shown `)), `"${title}" shown`);
    const plays = renderer.plays().length;
    act();
    await until(() => left(why) === 1, why);
    await sleep(FAST.stallMs + 100);
    assert.equal(renderer.plays().length, plays, `${why}: not shown again`);
    if (undo) {
      undo();
      await until(() => heard.mute === stereo.mute && heard.source === stereo.source, `${why}: undone, as the alarm hears`);
    }
    alarm.quiet(`Silenced until 14:0${i + 1}`);
  }
  await until(() => left('the stereo is in standby') === 2, 'the next title: left in standby');
  assert.deepEqual(stereo.commands().filter(([name]) => name === 'setPower' || name === 'setMute'), [], 'never woken, nor unmuted');
  assert.deepEqual([stereo.power, alarm.state], [false, 'quiet']);
  await alarm.stop();
});

test('the silent track dropped during a silence, as its player ends it or it stalls: shown again at once, avoiding the port that failed', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t);
  fusion.udn = renderer.udn; // paired: a search for it takes its first answer
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  const shows = () => lines.filter((line) => line.startsWith('Fusion: "Silenced until 14:05" shown ')).length;
  await until(() => shows() === 1, 'shown');
  const [first] = renderer.plays();
  await renderer.restart({ lingerMs: 5000 }); // its player on a new port, the old one still answering
  stereo.endTrack();
  await until(() => shows() === 2, 'shown again');
  assert.ok(lines.includes('Fusion: the silent track ended: showing "Silenced until 14:05" again'));
  assert.notEqual(renderer.plays()[1].port, first.port, 'not on the port that failed');
  stereo.freeze();
  await until(() => shows() === 3, 'shown again');
  assert.ok(lines.includes('Fusion: the silent track stopped playing: showing "Silenced until 14:05" again'));
  assert.equal(alarm.state, 'quiet');
  await alarm.stop();
});

test('a stereo that shows no picture: the title shown again for it, 3 tries in all, then counted without it, and kept', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t, { stereo: { pictures: false } });
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', quiet: 'Silenced until 14:05' });
  await until(() => lines.some((line) => line.startsWith('Fusion: "Silenced until 14:05" shown ')), 'shown');
  assert.ok(lines.some((line) => /^Fusion: "Silenced until 14:05" shown \d+\.\d s after Play, with no picture in 3 tries$/.test(line)), 'logged');
  assert.equal(lines.filter((line) => line.startsWith('Fusion: the stereo shows "Silenced until 14:05" without its picture; ')).length, 2);
  assert.equal(renderer.plays().length, 3);
  await sleep(FAST.confirmMs + FAST.stallMs);
  assert.deepEqual([alarm.state, renderer.plays().length, stereo.track.playing], ['quiet', 3, true], 'then kept');
  await alarm.stop();
});

test('a connection that drops, or goes silent, during an alarm: opened again, the stereo asked for its status, and the alarm goes on', async (t) => {
  const { stereo, renderer, fusion, sound, lines } = await rig(t, { stereo: { heartbeatMs: 100 }, network: { timing: { deadMs: 300 } } });
  const alarm = fusion.sound({ file: sound });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const asked = () => stereo.commands().filter(([name]) => name === 'requestStatus').length;
  const again = () => lines.filter((line) => line === 'Fusion: stereo 1234567890 at 127.0.0.1: connected again').length;
  const before = asked();
  stereo.disconnectAll();
  await until(() => stereo.connections === 2 && asked() > before && again() === 1, 'connected again, asked, and heard');
  assert.ok(lines.includes('Fusion: stereo 1234567890 at 127.0.0.1: the connection closed; connecting again'));

  stereo.stalled = true;
  await until(() => lines.includes('Fusion: stereo 1234567890 at 127.0.0.1: nothing heard for 0.3 s; connecting again'), 'the silent connection ended');
  stereo.stalled = false;
  await until(() => again() === 2, 'heard again');
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed again');
  const played = renderer.plays().length;
  stereo.takeOver(AUX);
  await until(() => renderer.plays().length > played && alarm.state === 'confirmed', 'the alarm taken back');
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.state, { power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] });
});

test('a stereo that moves during an alarm: connected where it announces itself, and the alarm goes on', async (t) => {
  const { stereo, renderer, fusion, sound } = await rig(t);
  const alarm = fusion.sound({ file: sound });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const port = stereo.port;
  await stereo.move();
  assert.notEqual(stereo.port, port);
  await until(() => stereo.connections === 2 && stereo.clients.size === 1, 'connected again');
  assert.equal(fusion.network.stereo('1234567890').port, stereo.port);
  const played = renderer.plays().length;
  stereo.takeOver(AUX);
  await until(() => renderer.plays().length > played && alarm.state === 'confirmed', 'the alarm taken back');
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.state, { power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] });
});

test('a renderer without a serial number, and another maker\'s with the stereo\'s name: played on the Fusion one at the stereo\'s address, an escaped title read back as sent', async (t) => {
  const { ssdp, stereo, renderer, fusion, sound, lines } = await rig(t, { stereo: { name: 'Main' }, renderer: { name: 'Helm', serial: '' } });
  const tv = await new FakeRenderer({ ssdp, udn: 'uuid:00000000-0000-4000-8000-0000000000aa', name: 'Main', manufacturer: 'Other Maker', serial: 'TV1' }).start();
  t.after(() => tv.close());
  const alarm = fusion.sound({ file: sound, title: 'Drag <alarm> & more' });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.equal(stereo.played[0].title, 'Drag <alarm> & more');
  assert.equal(tv.actions.length, 0, 'the other renderer, though it has the stereo\'s name, untouched');
  assert.equal(renderer.plays().length, 1);
  assert.ok(lines.includes(`Fusion: paired with renderer ${renderer.udn} (Helm), by address`));
  await alarm.stop();
});

test('stopping while the stereo turns on: turned off again', async (t) => {
  const { stereo, fusion, sound } = await rig(t, { stereo: { power: false }, renderer: { on: false } });
  stereo.setPower = function slow(on) {
    // Never reports the change.
    this.power = this.power && on;
  };
  const alarm = fusion.sound({ file: sound });
  const power = () => stereo.commands().filter(([name]) => name === 'setPower');
  await until(() => power().length === 1, 'power on sent');
  const final = await alarm.stop();
  assert.equal(final.state, 'stopped');
  // Its connection ended with the alarm: what was sent last still arrives.
  await until(() => power().length >= 2, 'power off received');
  await sleep(50);
  assert.deepEqual(power(), [['setPower', { on: true }], ['setPower', { on: false }]]);
});

test('an onState that fails, or whose promise fails: logged, the alarm going on', async (t) => {
  const { fusion, sound, lines } = await rig(t);
  const alarm = fusion.sound({
    file: sound,
    onState: async (s) => {
      if (s.state === 'playing') throw new Error('display gone');
    },
  });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.ok(lines.includes('Fusion: onState: display gone'));
});

test('an alarm released before it reports stopped: onState can sound another at once', async (t) => {
  const { fusion, sound } = await rig(t);
  let next = null;
  const first = fusion.sound({
    file: sound,
    onState: (s) => {
      if (s.state === 'stopped') next = fusion.sound({ file: sound });
    },
  });
  await until(() => first.state === 'confirmed', 'the first alarm confirmed');
  await first.stop();
  assert.ok(next, 'sounded from onState');
  assert.equal(fusion.alarm, next);
  await until(() => next.state === 'confirmed', 'the next alarm confirmed');
  await next.stop();
});

test('close() while another alarm starts: the new alarm left listening', async (t) => {
  const { fusion, sound } = await rig(t);
  const first = fusion.sound({ file: sound });
  await until(() => first.state === 'confirmed', 'the first alarm confirmed');
  let next = null;
  first.finished.then(() => {
    next = fusion.sound({ file: sound });
  });
  await fusion.close();
  assert.ok(next, 'sounding');
  assert.equal(fusion.network.attached, true);
  await until(() => next.state === 'confirmed', 'the new alarm confirmed');
  await next.stop();
});

test('a title of 48 characters ending in an emoji: kept whole, and confirmed', async (t) => {
  const { stereo, fusion, sound } = await rig(t);
  const title = `${'A'.repeat(47)}\u{1F6A8}`;
  const alarm = fusion.sound({ file: sound, title: `${title} and more` });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.equal(alarm.status().title, title);
  assert.equal(stereo.played[0].title, title);
  await alarm.stop();
});

test('two FusionAlarms on one server: one alarm at a time, each on a connection of its own, closed with it', async (t) => {
  const { app, lan, stereo, fusion, sound, ssdp } = await rig(t);
  const other = new FusionAlarm(app, { network: { ...lan.networkOptions, controlPort: stereo.port }, upnp: ssdp.upnpOptions, timing: FAST });
  t.after(() => other.close());
  const one = fusion.sound({ file: sound });
  await until(() => one.state === 'confirmed', 'the first alarm confirmed');
  assert.throws(() => other.sound({ file: sound }), /already sounding/, 'one alarm at a time on a server');
  await one.stop();
  const two = other.sound({ file: sound });
  await until(() => two.state === 'confirmed', 'the second alarm confirmed');
  assert.equal(stereo.clients.size, 1, 'the first alarm\'s connection closed');
  await two.stop();
  await fusion.close();
  const three = other.sound({ file: sound });
  await until(() => three.state === 'confirmed', 'the third alarm confirmed');
  await three.stop();
});
