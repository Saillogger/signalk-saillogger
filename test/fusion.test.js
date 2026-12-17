'use strict';

/*
 * The Fusion stereo alarm against stand-ins for the stereo, its renderer
 * and SSDP, all on loopback: nothing here reaches beyond 127.0.0.1.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const path = require('path');
const {
  loopbackOnly, isLoopback, FusionApp, FakeStereo, FakeSsdp, FakeRenderer, statusMessage, sourcesWith, BT, AUX, UPNP, PLAYING_FLAGS,
} = require('./helpers/fusion');

loopbackOnly();

const { FusionAlarm, confirms, alarmLevels, BUILT_IN } = require('../lib/fusion/alarm');
const { FusionBus, parseStatus, seconds, deviceInfo, fusionPlayers } = require('../lib/fusion/stereo');
const { Upnp, pairRenderer, parseDescription, parseAnswer, parseFault, parseXml, didl } = require('../lib/fusion/upnp');
const { MediaServer, mimeType, localAddressFor } = require('../lib/fusion/media-server');
const { controlledClock, sleep } = require('./helpers/fakes');
const { tmpdir } = require('./helpers/tmp');

const FAST = { findMs: 400, statusMs: 300, powerOnMs: 1500, pollMs: 60, wakeMs: 1500, confirmMs: 700, stallMs: 400, retryMs: [40, 40, 80], restoreMs: 300, afterPlayMs: 100, relevelMs: 20 };
const SOUND = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(4093, 0x55)]);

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

/**
 * An app whose sources list a stereo at address 43, the stereo, its
 * renderer, SSDP, and a FusionAlarm searching only there.
 */
async function rig(t, { format = 4, stereo = {}, renderer = {}, alarm = {}, sources = sourcesWith({}) } = {}) {
  const app = new FusionApp({ sources });
  const fake = new FakeStereo(app, { format, ...stereo });
  const ssdp = await new FakeSsdp().start();
  const rend = await new FakeRenderer({ stereo: fake, ssdp, ...renderer }).start();
  const lines = [];
  const fusion = new FusionAlarm(app, { log: (line) => lines.push(line), upnp: ssdp.upnpOptions, timing: FAST, ...alarm });
  const sound = soundIn(t);
  t.after(async () => {
    await fusion.close();
    fake.close();
    await rend.close();
    await ssdp.close();
  });
  return { app, stereo: fake, ssdp, renderer: rend, fusion, sound, lines };
}

function get(url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = require('http').request(url, { method, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

const levelCommands = (commands) => commands.filter(([id]) => id === 'fusionSetMute' || id === 'fusionSetZoneVolume');

// ---- NMEA 2000 status, as canboatjs 3 and 4 decode it ----

const PLAYING = {
  3: [
    statusMessage('power', { state: 'On' }),
    statusMessage('mute', { mute: 'Mute Off' }),
    statusMessage('volumes', { zone1: 9, zone2: 9, zone3: 9, zone4: 9 }),
    statusMessage('limits', { zone1VolumeLimit: 24, zone2VolumeLimit: 18, zone3VolumeLimit: 24, zone4VolumeLimit: 24 }),
    statusMessage('name', { name: 'Test Stereo' }),
    statusMessage('source', { sourceId: AUX, currentSourceId: UPNP, sourceType: 'Aux', flags: 0, source: 'Aux' }),
    statusMessage('source', { sourceId: UPNP, currentSourceId: UPNP, sourceType: 18, flags: 0, source: 'UPnP' }),
    statusMessage('media', { sourceId: UPNP, flags: PLAYING_FLAGS, track: 0, trackCount: 0, length: '00:00:30', positionInTrack: '00:00:01.25000' }),
    statusMessage('title', { sourceId: UPNP, index: 0, track: 'Test alarm' }),
    statusMessage('progress', { sourceId: UPNP, progress: '00:00:01.25000' }),
  ],
  4: [
    statusMessage('power', { state: 'On' }),
    statusMessage('mute', { mute: 'Mute Off' }),
    statusMessage('volumes', { zone1: 9, zone2: 9, zone3: 9, zone4: 9 }),
    statusMessage('limits', { zone1VolumeLimit: 24, zone2VolumeLimit: 18, zone3VolumeLimit: 24, zone4VolumeLimit: 24 }),
    statusMessage('name', { name: 'Test Stereo' }),
    statusMessage('source', { sourceId: AUX, currentSourceId: UPNP, sourceType: 'Aux', flags: 0, source: 'Aux' }),
    statusMessage('source', { sourceId: UPNP, currentSourceId: UPNP, sourceType: 18, flags: 0, source: 'UPnP' }),
    statusMessage('media', { sourceId: UPNP, flags: PLAYING_FLAGS, track: 0, trackCount: 0, length: 30, positionInTrack: 1.25 }),
    statusMessage('title', { sourceId: UPNP, index: 0, track: 'Test alarm' }),
    statusMessage('progress', { sourceId: UPNP, progress: 1.25 }),
  ],
};

const ENDED = {
  3: [
    statusMessage('progress', { sourceId: UPNP, progress: '00:00:00' }),
    statusMessage('media', { sourceId: UPNP, flags: 'Paused', track: 0, trackCount: 0, length: '00:00:00', positionInTrack: '00:00:00' }),
    statusMessage('title', { sourceId: UPNP, index: 0, track: '' }),
  ],
  4: [
    statusMessage('progress', { sourceId: UPNP, progress: 0 }),
    statusMessage('media', { sourceId: UPNP, flags: 'Paused', track: 0, trackCount: 0, length: 0, positionInTrack: 0 }),
    statusMessage('title', { sourceId: UPNP, index: 0 }),
  ],
};

function busWith(messages) {
  const bus = new FusionBus({ app: new FusionApp(), clock: controlledClock().clock });
  for (const msg of messages) bus.handle(msg);
  return bus;
}

test('seconds: canboatjs 3 durations ("HH:MM:SS.sssss") and canboatjs 4 seconds', () => {
  assert.ok(near(seconds('00:00:01.25000'), 1.25));
  assert.ok(near(seconds('00:05:07.25000'), 307.25));
  assert.ok(near(seconds('01:00:00'), 3600));
  assert.equal(seconds('00:00:00'), 0);
  assert.equal(seconds(1.25), 1.25);
  assert.deepEqual([seconds(''), seconds('soon'), seconds(null), seconds(undefined), seconds(NaN)], [null, null, null, null, null]);
});

for (const format of [3, 4]) {
  test(`FusionBus: a stereo's state from its status (canboatjs ${format})`, () => {
    const bus = busWith(PLAYING[format]);
    assert.equal(bus.stereos.length, 1);
    const stereo = bus.stereos[0];
    assert.equal(stereo.address, 43);
    assert.equal(stereo.providerId, 'test');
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

    for (const msg of ENDED[format]) bus.handle(msg);
    assert.deepEqual(stereo.track(UPNP), { title: '', progress: 0, state: 'paused' }, 'the track ended');
  });
}

test('FusionBus: a progress message without a progress concerns no source', () => {
  const bus = busWith(PLAYING[4]);
  const seen = [];
  bus.watch((stereo, kind, sourceId) => seen.push([kind, sourceId]));
  bus.handle(statusMessage('progress', { sourceId: UPNP }));
  bus.handle(statusMessage('progress', { sourceId: UPNP, progress: 'soon' }));
  bus.handle(statusMessage('progress', { sourceId: UPNP, progress: 2.5 }));
  assert.deepEqual(seen, [['progress', null], ['progress', null], ['progress', UPNP]]);
  assert.equal(bus.stereos[0].track(UPNP).progress, 2.5);
});

test('parseStatus: canboat\'s own field names, a message without an id, and what is not a stereo\'s status', () => {
  const words = { pgn: 130820, src: 43, dst: 255, description: 'Fusion: Source', fields: { 'Manufacturer Code': 'Fusion Electronics', 'Source ID': 7, 'Current Source ID': 7, 'Source Type': 18, Source: 'UPnP' } };
  const parsed = parseStatus(words);
  assert.equal(parsed.kind, 'source');
  assert.equal(parsed.fields.currentsourceid, 7);
  assert.equal(parseStatus({ ...PLAYING[4][0], fields: { ...PLAYING[4][0].fields, manufacturerCode: 'Other Maker' } }), null, 'another maker');
  assert.equal(parseStatus({ ...PLAYING[4][0], pgn: 126720, id: 'fusionRequestStatus' }), null, 'a command');
  assert.equal(parseStatus({ ...PLAYING[4][0], src: 254 }), null, 'no address');
  assert.equal(parseStatus({ ...PLAYING[4][0], id: '__proto__', description: 'toString' }), null);
  assert.equal(parseStatus(null), null);
});

test('Stereo.upnpSource: by type 18, else by name', () => {
  const typed = busWith([statusMessage('source', { sourceId: 7, currentSourceId: 3, sourceType: 18, flags: 0, source: 'Net' })]).stereos[0];
  assert.equal(typed.upnpSource(), 7);
  const named = busWith([statusMessage('source', { sourceId: 4, currentSourceId: 3, sourceType: 'Aux', flags: 0, source: 'UPnP' })]).stereos[0];
  assert.equal(named.upnpSource(), 4);
  const none = busWith([statusMessage('source', { sourceId: 2, currentSourceId: 3, sourceType: 'Aux', flags: 0, source: 'Aux' })]).stereos[0];
  assert.equal(none.upnpSource(), null);
});

test('confirms: the UPnP source, unmuted, a raised zone above 0, this attempt\'s title, and progress since it last went back from below 3 s rising 1.5 s or more', () => {
  const stereo = busWith(PLAYING[4]).stereos[0];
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

test('Signal K\'s sources: the Fusion media players, and what is known of a device', () => {
  const app = new FusionApp({
    sources: {
      can0: {
        label: 'can0',
        type: 'NMEA2000',
        43: { n2k: { src: '43', manufacturerCode: 'Fusion Electronics', deviceClass: 'Entertainment', deviceFunction: 130, modelSerialCode: '1111111111', installationDescription2: 'Galley' } },
        52: { n2k: { src: '52', manufacturerCode: 'Fusion Electronics', deviceClass: 'Entertainment', deviceFunction: 140 } },
        61: { n2k: { src: '61', manufacturerCode: 'Other Maker', deviceClass: 'Navigation', deviceFunction: 130 } },
      },
      ws: { label: 'ws', type: 'signalk', 'some.client': { n2k: null } },
    },
  });
  assert.deepEqual(fusionPlayers(app), [43]);
  assert.equal(deviceInfo(app, 43, 'can0').modelSerialCode, '1111111111');
  assert.equal(deviceInfo(app, 43).installationDescription2, 'Galley');
  assert.equal(deviceInfo(app, 99), null);
  assert.deepEqual(fusionPlayers(new FusionApp()), [], 'no sources');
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

test('pairRenderer: the UDN given, else the serial number, else the name, else the only Fusion renderer; never one with another serial number', () => {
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

test('FusionAlarm: nothing listens and nothing is sent before an alarm sounds; a file or an address it cannot use, or a Signal K before 2.15, is refused', async (t) => {
  const app = new FusionApp();
  const fusion = new FusionAlarm(app, { upnp: { addresses: () => [], target: { address: '127.0.0.1', port: 9 } }, timing: FAST });
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, 'alarm.ogg'), SOUND);
  assert.equal(app.listenerCount('N2KAnalyzerOut'), 0);
  assert.throws(() => fusion.sound({ file: path.join(dir, 'alarm.ogg') }), /cannot play \.ogg/);
  assert.throws(() => fusion.sound({ file: path.join(dir, 'missing.mp3') }), /no sound file/);
  fs.mkdirSync(path.join(dir, 'folder.mp3'));
  assert.throws(() => fusion.sound({ file: path.join(dir, 'folder.mp3') }), /is not a file/);
  assert.throws(() => fusion.sound({}), /no sound file given/);
  assert.throws(() => fusion.sound({ file: soundIn(t), volume: 'loud' }), /volume/);
  for (const stereo of [254, 255, -1, 1.5, NaN]) {
    assert.throws(() => new FusionAlarm(app, { stereo }), /0 to 253/);
  }
  assert.equal(new FusionAlarm(app, { stereo: 0 }).stereo, 0);
  for (const version of ['1.46.3', '2.14.3', '2.0.0']) {
    assert.throws(() => new FusionAlarm(Object.assign(new FusionApp(), { config: { version } })), /Signal K 2\.15 or later/);
  }
  for (const version of ['2.15.0', '2.15.0-beta.1', '2.38.0', '3.0.0', undefined]) {
    assert.ok(new FusionAlarm(Object.assign(new FusionApp(), { config: { version } })));
  }
  assert.equal(app.listenerCount('N2KAnalyzerOut'), 0);
  assert.equal(app.sent.length, 0);
  assert.equal(fusion.alarm, null);
  assert.ok(BUILT_IN.get('anchor').file.endsWith(path.join('sounds', 'anchor-alarm.mp3')));
  await fusion.close();
});

for (const format of [3, 4]) {
  test(`a stereo that is on: the alarm confirmed from its status, then everything put back (canboatjs ${format})`, async (t) => {
    const { app, stereo, renderer, fusion, sound } = await rig(t, { format, stereo: { mute: true, volumes: [6, 3, 0, 1], source: BT } });
    const before = stereo.state;
    const states = [];
    const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', artist: 'Boat & Co', album: 'Anchor dragging', volume: 12, onState: (s) => states.push(s) });
    assert.equal(app.listenerCount('N2KAnalyzerOut'), 1);
    assert.equal(fusion.alarm, alarm);
    assert.throws(() => fusion.sound({ file: sound }), /already sounding/);

    await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
    assert.deepEqual(stereo.state, { power: true, mute: false, source: UPNP, volumes: [12, 12, 12, 12] });
    for (const msg of app.sent) {
      assert.equal(msg.pgn, 126720);
      assert.equal(msg.dst, 43);
      assert.equal(msg.prio, 3);
      assert.equal(msg.fields.manufacturerCode, 419);
      assert.equal(msg.fields.industryCode, 4);
    }
    assert.deepEqual(app.commands().slice(0, 6), [
      ['fusionRequestStatus', {}],
      ['fusionSetMute', { command: 2 }],
      ['fusionSetZoneVolume', { zone: 0, volume: 12 }],
      ['fusionSetZoneVolume', { zone: 1, volume: 12 }],
      ['fusionSetZoneVolume', { zone: 2, volume: 12 }],
      ['fusionSetZoneVolume', { zone: 3, volume: 12 }],
    ]);
    assert.deepEqual(app.sent.slice(0, 6).map((m) => m.fields.proprietaryId), [1, 17, 24, 24, 24, 24]);

    assert.deepEqual(renderer.actions.map((a) => a.action), ['Stop', 'SetAVTransportURI', 'Play']);
    const [, set, play] = renderer.actions;
    const levels = stereo.received.filter((c) => c.id !== 'fusionRequestStatus');
    assert.ok(levels.slice(0, 5).every((c) => c.seq > set.seq && c.seq < play.seq), 'levels set once the renderer has the sound, before Play');
    assert.deepEqual(levels.slice(5).map((c) => c.seq > play.seq && [c.id, c.zone, c.volume]), [0, 1, 2, 3].map((z) => ['fusionSetZoneVolume', z, 12]), 'the zone levels again once on UPnP');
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
    assert.deepEqual(status.stereo, { address: 43, name: 'Test Stereo' });
    assert.equal(status.renderer.udn, renderer.udn);
    assert.equal(status.muted, false);
    assert.equal(fusion.udn, renderer.udn, 'paired');

    const mark = app.sent.length;
    const final = await alarm.stop();
    assert.equal(final.state, 'stopped');
    assert.equal(final.restored, true);
    assert.deepEqual(final.unrestored, []);
    assert.deepEqual(stereo.state, before);
    assert.equal(renderer.actions[renderer.actions.length - 1].action, 'Stop');
    assert.deepEqual(app.commands(mark).filter(([id]) => id !== 'fusionRequestStatus'), [
      ['fusionSetZoneVolume', { zone: 0, volume: 6 }],
      ['fusionSetZoneVolume', { zone: 1, volume: 3 }],
      ['fusionSetZoneVolume', { zone: 2, volume: 0 }],
      ['fusionSetZoneVolume', { zone: 3, volume: 1 }],
      ['fusionSetSource', { sourceId: BT }],
      ['fusionSetMute', { command: 1 }],
    ]);
    await assert.rejects(get(set.uri), /ECONNREFUSED/, 'the sound no longer served');
    assert.equal(fusion.bus.attached, false, 'no longer listening');
    assert.deepEqual(states.map((s) => s.state).slice(-2), ['stopping', 'stopped']);
    assert.ok(states.some((s) => s.state === 'playing' && s.title === 'Anchor alarm'));
    assert.ok(states.some((s) => s.state === 'confirmed'));
    assert.equal(fusion.alarm, null);
  });
}

test('a stereo that is off: turned on, played again until it reports the attempt\'s title, then turned off', async (t) => {
  const { app, stereo, renderer, fusion, sound } = await rig(t, { stereo: { power: false }, renderer: { on: false, coldMs: 400, lingerMs: 900 } });
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm' });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed', 8000);
  assert.deepEqual(app.commands().slice(0, 2), [['fusionRequestStatus', {}], ['fusionSetPower', { power: 1 }]]);
  const plays = renderer.plays();
  assert.equal(plays.length, 2);
  assert.deepEqual(plays.map((p) => p.title), ['Anchor alarm', 'Anchor alarm 2']);
  assert.notEqual(plays[0].port, plays[1].port, 'played on the second port');
  assert.deepEqual(stereo.played, [{ title: 'Anchor alarm', titled: false }, { title: 'Anchor alarm 2', titled: true }]);
  assert.equal(alarm.status().attempts, 2);
  assert.equal(alarm.status().title, 'Anchor alarm 2');

  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.state, { power: false, mute: false, source: BT, volumes: [6, 3, 0, 1] });
  assert.deepEqual(app.commands().filter(([id]) => id === 'fusionSetPower'), [['fusionSetPower', { power: 1 }], ['fusionSetPower', { power: 2 }]]);
});

test('a stereo that is off and reports the rest only a while after it turns on: asked again until it does, and all of it put back', async (t) => {
  // Longer than statusMs, shorter than wakeMs: as an MS-RA770, which takes about 6 s.
  const { app, stereo, fusion, sound } = await rig(t, { stereo: { power: false, bootMs: 600 }, renderer: { on: false } });
  const alarm = fusion.sound({ file: sound });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed', 8000);
  assert.ok(levelCommands(app.commands()).length > 0);
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(final.unrestored, []);
  assert.deepEqual(stereo.state, { power: false, mute: false, source: BT, volumes: [6, 3, 0, 1] });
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
  const sinceOn = () => stereo.received.slice(stereo.received.findIndex((c) => c.id === 'fusionSetPower'));
  await until(() => stereo.power && sinceOn().filter((c) => c.id === 'fusionRequestStatus').length >= 3, 'asked again while it boots');
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.equal(stereo.power, false);
  assert.equal(renderer.plays().length, 0);
  assert.deepEqual(stereo.received.filter((c) => c.id === 'fusionSetPower').map((c) => c.power), [1, 2]);
});

test('a FusionAlarm sounding again on a stereo changed and in standby since: what this alarm found put back, and standby again', async (t) => {
  const { stereo, fusion, sound } = await rig(t);
  const first = fusion.sound({ file: sound });
  await until(() => first.state === 'confirmed', 'the first alarm confirmed');
  await first.stop();
  // Changed while the alarm listens to nothing, then put in standby.
  Object.assign(stereo, { source: AUX, mute: true, volumes: [3, 4, 0, 2] });
  stereo.setPower(false);
  const before = stereo.state;

  const second = fusion.sound({ file: sound });
  await until(() => second.state === 'confirmed', 'the second alarm confirmed', 8000);
  const final = await second.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.state, before);
});

test('a stereo named in the configuration, in standby: found by the name Signal K lists for it, and turned on', async (t) => {
  const { app, stereo, fusion, sound } = await rig(t, {
    sources: sourcesWith({ address: 43, name: 'Galley' }),
    stereo: { name: 'Galley', power: false },
    renderer: { on: false, name: 'Galley' },
    alarm: { stereo: 'galley' },
  });
  const alarm = fusion.sound({ file: sound });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed', 8000);
  assert.deepEqual(app.commands().slice(0, 2), [['fusionRequestStatus', {}], ['fusionSetPower', { power: 1 }]]);
  assert.deepEqual(alarm.status().stereo, { address: 43, name: 'Galley' });
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.equal(stereo.power, false);
});

test('another source taking the stereo: the alarm taken back with a new title and its volumes set again', async (t) => {
  const { app, stereo, renderer, fusion, sound } = await rig(t);
  const states = [];
  const alarm = fusion.sound({ file: sound, title: 'Anchor alarm', volume: 12, onState: (s) => states.push(s) });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  const mark = app.sent.length;
  const received = stereo.received.length;
  const played = renderer.plays().length;
  stereo.takeOver(AUX, { zone1: 3 });
  await until(() => renderer.plays().length > played && alarm.state === 'confirmed', 'the alarm taken back');
  assert.ok(states.some((s) => s.state === 'retrying' && s.reason === 'another source took over'));
  const retake = renderer.plays()[played];
  assert.equal(retake.title, 'Anchor alarm 2');
  assert.equal(stereo.source, UPNP);
  assert.deepEqual(stereo.volumes, [12, 12, 12, 12]);
  assert.deepEqual(app.commands(mark).slice(0, 5), [
    ['fusionSetMute', { command: 2 }],
    ['fusionSetZoneVolume', { zone: 0, volume: 12 }],
    ['fusionSetZoneVolume', { zone: 1, volume: 12 }],
    ['fusionSetZoneVolume', { zone: 2, volume: 12 }],
    ['fusionSetZoneVolume', { zone: 3, volume: 12 }],
  ]);
  assert.ok(stereo.received.slice(received, received + 5).every((c) => c.seq > retake.seq), 'set again once played');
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
  const zone0 = (from, to = Infinity) => stereo.received.filter((c) => c.id === 'fusionSetZoneVolume' && c.zone === 0 && c.seq > from && c.seq < to).map((c) => c.volume);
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
    // Signal K knows no serial number for the stereo; at first, another stereo's renderer is the only one.
    const { ssdp, renderer, fusion, sound } = await rig(t, { sources: sourcesWith({ serial: null }), renderer: { on: false } });
    const other = await new FakeRenderer({ ssdp, udn: 'uuid:00000000-0000-4000-8000-0000000000bb', name: 'Other Stereo', serial: '999' }).start();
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
  const { app, stereo, renderer, fusion, sound } = await rig(t, { stereo: { mute: true, limits: [24, 10, 24, 24] }, renderer: { stereo: null } });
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
  assert.equal(app.commands().filter(([id]) => id === 'fusionSetSource').length, 0, 'the source was never changed');
  assert.equal(app.commands().filter(([id, f]) => id === 'fusionSetZoneVolume' && f.zone === 2).length, 0);
});

test('stopping while the renderer is given the sound or told to play: no alarm level sent after the stop', async (t) => {
  const { app, stereo, renderer, fusion, sound } = await rig(t, { stereo: { mute: true }, renderer: { delays: { SetAVTransportURI: 150 } } });
  const before = stereo.state;
  const first = fusion.sound({ file: sound });
  await until(() => renderer.actions.some((a) => a.action === 'SetAVTransportURI'), 'the renderer given the sound');
  const final = await first.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(levelCommands(app.commands()), [], 'no level set');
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
  const mark = app.sent.length;
  await second.stop();
  const after = app.commands(mark);
  assert.ok(!after.some(([id, f]) => (id === 'fusionSetMute' && f.command === 2) || (id === 'fusionSetZoneVolume' && f.volume === 12)), 'no alarm level after the stop');
  assert.deepEqual(stereo.state, before);
});

test('a volume not back at first when restoring: sent again, the mute after it', async (t) => {
  const { app, stereo, fusion, sound } = await rig(t, { stereo: { mute: true } });
  const alarm = fusion.sound({ file: sound });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  let dropped = false;
  stereo.drop = (msg) => {
    if (dropped || msg.id !== 'fusionSetZoneVolume' || msg.fields.zone !== 1 || msg.fields.volume !== 3) return false;
    dropped = true;
    return true;
  };
  const mark = app.sent.length;
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.state, { power: true, mute: true, source: BT, volumes: [6, 3, 0, 1] });
  assert.deepEqual(app.commands(mark).filter(([id]) => id !== 'fusionRequestStatus'), [
    ['fusionSetZoneVolume', { zone: 0, volume: 6 }],
    ['fusionSetZoneVolume', { zone: 1, volume: 3 }],
    ['fusionSetZoneVolume', { zone: 2, volume: 0 }],
    ['fusionSetZoneVolume', { zone: 3, volume: 1 }],
    ['fusionSetSource', { sourceId: BT }],
    ['fusionSetMute', { command: 1 }],
    ['fusionSetZoneVolume', { zone: 1, volume: 3 }],
    ['fusionSetMute', { command: 1 }],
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
  const { app, stereo, fusion, sound } = await rig(t);
  const first = fusion.sound({ file: sound });
  await until(() => first.state === 'confirmed', 'the first alarm confirmed');
  assert.equal((await first.stop()).restored, true);
  // Changed while the alarm listens to nothing; zone 2 left out of its answers from now on.
  stereo.volumes = [2, 7, 0, 1];
  stereo.omit.add('zone2');

  const second = fusion.sound({ file: sound, volume: 12 });
  await until(() => second.state === 'confirmed', 'the second alarm confirmed');
  assert.deepEqual(stereo.volumes, [12, 7, 12, 12]);
  const mark = app.sent.length;
  const final = await second.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(app.commands(mark).filter(([id]) => id === 'fusionSetZoneVolume'), [
    ['fusionSetZoneVolume', { zone: 0, volume: 2 }],
    ['fusionSetZoneVolume', { zone: 2, volume: 0 }],
    ['fusionSetZoneVolume', { zone: 3, volume: 1 }],
  ]);
  assert.deepEqual(stereo.volumes, [2, 7, 0, 1]);
});

test('zones the stereo leaves out of its volumes: left as they are, the stereo asked once', async (t) => {
  const { app, stereo, fusion, sound } = await rig(t);
  stereo.omit.add('zone3').add('zone4');
  const alarm = fusion.sound({ file: sound, volume: 12 });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.deepEqual(app.commands().slice(0, 4), [
    ['fusionRequestStatus', {}],
    ['fusionSetMute', { command: 2 }],
    ['fusionSetZoneVolume', { zone: 0, volume: 12 }],
    ['fusionSetZoneVolume', { zone: 1, volume: 12 }],
  ]);
  assert.equal(app.commands().filter(([id, f]) => id === 'fusionSetZoneVolume' && f.zone > 1).length, 0);
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.volumes, [6, 3, 0, 1]);
});

test('several stereos: the one at the lowest address unless one is named; the one named played on, its renderer paired by serial number', async (t) => {
  const sources = sourcesWith(
    { address: 43, serial: '1111111111', name: 'Galley' },
    { address: 45, serial: '2222222222', name: 'Flybridge' },
    { address: 52, serial: '3333333333', name: 'Controller', deviceFunction: 140 },
  );
  const app = new FusionApp({ sources });
  const galley = new FakeStereo(app, { address: 43, name: 'Galley' });
  const flybridge = new FakeStereo(app, { address: 45, name: 'Flybridge' });
  const ssdp = await new FakeSsdp().start();
  const galleyRenderer = await new FakeRenderer({ stereo: galley, ssdp, udn: 'uuid:00000000-0000-4000-8000-000000000043', name: 'Galley', serial: '1111111111' }).start();
  // A name that does not match: paired by serial number.
  const flybridgeRenderer = await new FakeRenderer({ stereo: flybridge, ssdp, udn: 'uuid:00000000-0000-4000-8000-000000000045', name: 'Upper deck', serial: '2222222222' }).start();
  const sound = soundIn(t);
  const either = new FusionAlarm(app, { upnp: ssdp.upnpOptions, timing: FAST });
  const named = new FusionAlarm(app, { upnp: ssdp.upnpOptions, timing: FAST, stereo: 'flybridge' });
  t.after(async () => {
    await either.close();
    await named.close();
    galley.close();
    flybridge.close();
    await galleyRenderer.close();
    await flybridgeRenderer.close();
    await ssdp.close();
  });

  const first = either.sound({ file: sound });
  await until(() => first.state === 'confirmed', 'the first alarm confirmed');
  assert.deepEqual(first.status().stereo, { address: 43, name: 'Galley' });
  assert.equal(either.udn, galleyRenderer.udn);
  assert.equal(flybridgeRenderer.actions.length, 0);
  assert.deepEqual([...new Set(app.sent.filter((m) => m.dst === 45).map((m) => m.id))], ['fusionRequestStatus'], 'the other only asked for its status');
  await first.stop();
  await either.close();
  assert.deepEqual(galley.state, { power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] });

  const mark = app.sent.length;
  const galleyActions = galleyRenderer.actions.length;
  const alarm = named.sound({ file: sound });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.deepEqual(alarm.status().stereo, { address: 45, name: 'Flybridge' });
  assert.equal(named.udn, flybridgeRenderer.udn);
  assert.equal(galleyRenderer.actions.length, galleyActions);
  assert.equal(app.sent.filter((m) => m.dst === 52).length, 0, 'nothing to the controller');
  assert.deepEqual([...new Set(app.sent.slice(mark).filter((m) => m.id !== 'fusionRequestStatus').map((m) => m.dst))], [45]);
  await alarm.stop();
  assert.deepEqual(flybridge.state, { power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] });
});

test('a renderer paired with one stereo: not played on for another at a lower address that comes on later', async (t) => {
  const app = new FusionApp({ sources: sourcesWith({ address: 43, serial: '1111111111', name: 'Galley' }) });
  const galley = new FakeStereo(app, { address: 43, name: 'Galley' });
  const ssdp = await new FakeSsdp().start();
  const galleyRenderer = await new FakeRenderer({ stereo: galley, ssdp, udn: 'uuid:00000000-0000-4000-8000-000000000043', name: 'Galley', serial: '1111111111' }).start();
  const fusion = new FusionAlarm(app, { upnp: ssdp.upnpOptions, timing: FAST });
  const sound = soundIn(t);
  let saloon = null;
  let saloonRenderer = null;
  t.after(async () => {
    await fusion.close();
    galley.close();
    if (saloon) saloon.close();
    await galleyRenderer.close();
    if (saloonRenderer) await saloonRenderer.close();
    await ssdp.close();
  });
  const first = fusion.sound({ file: sound });
  await until(() => first.state === 'confirmed', 'the first alarm confirmed');
  assert.deepEqual([fusion.udn, fusion.udnFor], [galleyRenderer.udn, 43]);
  await first.stop();

  app.sourcesTree = sourcesWith({ address: 43, serial: '1111111111', name: 'Galley' }, { address: 40, serial: '4444444444', name: 'Saloon' });
  saloon = new FakeStereo(app, { address: 40, name: 'Saloon' });
  saloonRenderer = await new FakeRenderer({ stereo: saloon, ssdp, udn: 'uuid:00000000-0000-4000-8000-000000000040', name: 'Saloon', serial: '4444444444' }).start();
  const galleyActions = galleyRenderer.actions.length;
  const second = fusion.sound({ file: sound });
  await until(() => second.state === 'confirmed', 'the second alarm confirmed');
  assert.deepEqual(second.status().stereo, { address: 40, name: 'Saloon' });
  assert.equal(saloonRenderer.plays().length, 1);
  assert.equal(galleyRenderer.actions.length, galleyActions, 'nothing sent to the galley stereo\'s renderer');
  assert.deepEqual([fusion.udn, fusion.udnFor], [saloonRenderer.udn, 40]);
  await second.stop();
});

test('two stereos in standby with the name configured, one answering later: neither chosen nor turned on', async (t) => {
  const app = new FusionApp({ sources: sourcesWith({ address: 43, name: 'Deck' }, { address: 45, name: 'Deck' }) });
  const one = new FakeStereo(app, { address: 43, power: false });
  const two = new FakeStereo(app, { address: 45, power: false, replyMs: 150 });
  const fusion = new FusionAlarm(app, { upnp: { addresses: () => [], target: { address: '127.0.0.1', port: 9 } }, timing: FAST, stereo: 'deck' });
  t.after(async () => {
    await fusion.close();
    one.close();
    two.close();
  });
  const alarm = fusion.sound({ file: soundIn(t) });
  await until(() => alarm.state === 'retrying', 'a failed attempt');
  assert.equal(alarm.status().reason, 'several Fusion stereos named deck on NMEA 2000');
  await alarm.stop();
  assert.deepEqual([...new Set(app.commands().map(([id]) => id))], ['fusionRequestStatus']);
});

test('no stereo listed or heard before: all those reporting within findMs counted, the one at the lowest address taken', async (t) => {
  const app = new FusionApp();
  const one = new FakeStereo(app, { address: 58, announceMs: 30 });
  const two = new FakeStereo(app, { address: 43, announceMs: 200 });
  const fusion = new FusionAlarm(app, { upnp: { addresses: () => [], target: { address: '127.0.0.1', port: 9 } }, timing: FAST });
  t.after(async () => {
    await fusion.close();
    one.close();
    two.close();
  });
  const alarm = fusion.sound({ file: soundIn(t) });
  await until(() => alarm.state === 'retrying', 'a failed attempt');
  assert.equal(alarm.status().stereo.address, 43);
  await alarm.stop();
});

test('putBack: what an earlier alarm found set back once on the stereo at its address, what it does not know left as it is; no alarm meanwhile', async (t) => {
  const { app, stereo, fusion } = await rig(t, { stereo: { source: UPNP, volumes: [12, 12, 12, 12] } });
  const states = [];
  const alarm = fusion.putBack({ address: 43, before: { power: false, mute: true, source: AUX, volumes: [6, null, 0, 1] } }, { onState: (s) => states.push(s.state) });
  assert.throws(() => fusion.sound({ file: 'anchor' }), /already sounding/);
  await alarm.finished;
  assert.equal(alarm.status().restored, true);
  assert.deepEqual(stereo.state, { power: false, mute: true, source: AUX, volumes: [6, 12, 0, 1] });
  assert.deepEqual(app.commands().filter(([id]) => id !== 'fusionRequestStatus'), [
    ['fusionSetZoneVolume', { zone: 0, volume: 6 }],
    ['fusionSetZoneVolume', { zone: 2, volume: 0 }],
    ['fusionSetZoneVolume', { zone: 3, volume: 1 }],
    ['fusionSetSource', { sourceId: AUX }],
    ['fusionSetMute', { command: 1 }],
    ['fusionSetPower', { power: 2 }],
  ]);
  assert.deepEqual(states, ['stopped']);
  assert.equal(fusion.alarm, null);
  assert.equal(fusion.bus.attached, false);
});

test('a stereo heard during an earlier alarm and silent since: asked, then left out', async (t) => {
  const { app, stereo, fusion, sound } = await rig(t);
  const first = fusion.sound({ file: sound });
  await until(() => first.state === 'confirmed', 'the first alarm confirmed');
  app.emit('N2KAnalyzerOut', statusMessage('power', { state: 'On' }, { src: 53 }));
  await first.stop();

  const mark = app.sent.length;
  const second = fusion.sound({ file: sound });
  await until(() => second.state === 'confirmed', 'the second alarm confirmed');
  assert.equal(second.status().stereo.address, stereo.address);
  assert.deepEqual(app.sent.slice(mark).filter((m) => m.dst === 53).map((m) => m.id), ['fusionRequestStatus']);
  await second.stop();
});

test('a stereo known from its own status only, another renderer with its name: played on the only Fusion renderer, an escaped title read back as sent', async (t) => {
  const { ssdp, stereo, renderer, fusion, sound } = await rig(t, { sources: null, stereo: { name: 'Main', announceMs: 50 }, renderer: { name: 'Helm', serial: '555' } });
  const tv = await new FakeRenderer({ ssdp, udn: 'uuid:00000000-0000-4000-8000-0000000000aa', name: 'Main', manufacturer: 'Other Maker', serial: 'TV1' }).start();
  t.after(() => tv.close());
  const alarm = fusion.sound({ file: sound, title: 'Drag <alarm> & more' });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.equal(stereo.played[0].title, 'Drag <alarm> & more');
  assert.equal(tv.actions.length, 0, 'the other renderer, though it has the stereo\'s name, untouched');
  assert.equal(renderer.plays().length, 1);
  await alarm.stop();
});

test('stopping while the stereo turns on: turned off again', async (t) => {
  const { app, stereo, fusion, sound } = await rig(t, { stereo: { power: false }, renderer: { on: false } });
  stereo.setPower = function slow(on) {
    // Never reports the change.
    this.power = this.power && on;
  };
  const alarm = fusion.sound({ file: sound });
  await until(() => app.commands().some(([id]) => id === 'fusionSetPower'), 'power on sent');
  const final = await alarm.stop();
  assert.equal(final.state, 'stopped');
  assert.deepEqual(app.commands().filter(([id]) => id === 'fusionSetPower'), [['fusionSetPower', { power: 1 }], ['fusionSetPower', { power: 2 }]]);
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
  assert.equal(fusion.bus.attached, true);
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

test('FusionAlarm: one listener for each app, the alarm sounding last receiving', async (t) => {
  const { app, fusion, sound, ssdp } = await rig(t);
  const other = new FusionAlarm(app, { upnp: ssdp.upnpOptions, timing: FAST });
  t.after(() => other.close());
  const one = fusion.sound({ file: sound });
  await until(() => one.state === 'confirmed', 'the first alarm confirmed');
  assert.throws(() => other.sound({ file: sound }), /already sounding/, 'one alarm at a time on a server');
  await one.stop();
  const two = other.sound({ file: sound });
  await until(() => two.state === 'confirmed', 'the second alarm confirmed');
  assert.equal(app.listenerCount('N2KAnalyzerOut'), 1);
  await two.stop();
  await fusion.close();
  const three = other.sound({ file: sound });
  await until(() => three.state === 'confirmed', 'still receiving');
  await three.stop();
});
