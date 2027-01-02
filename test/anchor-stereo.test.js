'use strict';

/*
 * The anchor watch's stereo: the controller that takes the Fusion stereo
 * while an alarm sounds, keeps it quiet while everything is silenced, and
 * puts it back once nothing sounds or is silenced, with a watch, against
 * the stand-ins of the Fusion tests: a stereo on the network, its renderer
 * and SSDP. Nothing here reaches beyond 127.0.0.1.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { loopbackOnly, FakeLan, FakeStereo, FakeSsdp, FakeRenderer, messages, BT, AUX, UPNP } = require('./helpers/fusion');

loopbackOnly();

const { StereoController, RESTORE_FILE, STEREOS_FILE, PROOF_FILE, silencedTitle, knownZone } = require('../lib/anchor/stereo');
const { TIMING } = require('../lib/fusion/stereo');
const { BUILT_IN } = require('../lib/fusion/alarm');
const { silentTrack } = require('../lib/fusion/silent-track');
const { Watch, TEST_PLAY_MS } = require('../lib/anchor/watch');
const { SILENCE_MS } = require('../lib/anchor/judge');
const { controlledClock, sleep, BASE } = require('./helpers/fakes');
const { tmpdir } = require('./helpers/tmp');
const { SELF, EQUATOR, at, n2kFix } = require('./helpers/anchor');

const FAST = {
  findMs: 400, probeMs: 60, statusMs: 300, powerOnMs: 1500, pollMs: 60, wakeMs: 1500, confirmMs: 700, stallMs: 400, retryMs: [40, 40, 80],
  restoreMs: 300, afterPlayMs: 100, relevelMs: 20, unconfirmedMs: 0, holdMs: 100,
};
const A = 'can0.receiver-a';
const DROP = { type: 'drop', radius: 30, position: { ...EQUATOR } };
const WHO = { member: 'M', name: 'P' };
// The stand-in stereo as it starts.
const BEFORE = { power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] };
const SERIAL = '1234567890';
// UPnP searches from no address, so that they send nothing.
const NO_PLAYERS = { addresses: () => [], target: { address: '127.0.0.1', port: 9 } };
// The host's one interface on the boat's network, where the network's searches for UPnP players go from: loopback, with no broadcast address.
const LOOPBACK_LAN = () => [{ address: '127.0.0.1', netmask: '255.255.255.255' }];

async function until(predicate, what, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

const powerSent = (stereo) => stereo.commands().filter(([name]) => name === 'setPower').map(([, f]) => (f.on ? 'on' : 'off'));
const readKept = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
/** What the stereo is shown while silenced, until `ms` (epoch), as the phones of these tests have it: UTC, 24 hours. */
const silencedUntil = (ms) => `Silenced until ${new Date(ms).toISOString().slice(11, 16)}`;
/** The titles set on the renderer that say until when it is silenced. */
const shown = (renderer) => renderer.actions.filter((a) => a.action === 'SetAVTransportURI' && a.title.startsWith('Silenced')).map((a) => a.title);
const SILENT_BYTES = silentTrack(fs.readFileSync(BUILT_IN.get('anchor').file)).length;

/**
 * The stand-ins, and the controller sounding for a watch whose clock the
 * test moves: `drag()` drops and drags until the alarm is raised.
 */
async function rig(t, { stereo = {}, renderer = {}, dir = null, network = {}, timing = {} } = {}) {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, ...stereo }).start();
  const ssdp = await new FakeSsdp().start();
  const rend = await new FakeRenderer({ stereo: fake, ssdp, ...renderer }).start();
  const dataDir = dir || tmpdir(t);
  const lines = [];
  const controller = new StereoController({
    app: {},
    dataDir,
    log: (line) => lines.push(line),
    fusion: {
      network: { ...lan.networkOptions, controlPort: fake.port, ...network, timing: { ...lan.networkOptions.timing, ...network.timing } },
      upnp: ssdp.upnpOptions,
      timing: { ...FAST, ...timing },
    },
    stopWaitMs: 4000,
  });
  controller.setPhoneClock({ timeZone: 'UTC', hour12: false });
  const { clock, time } = controlledClock();
  let n = 0;
  const w = new Watch({
    app: { selfContext: SELF },
    clock,
    dir: path.join(dataDir, 'anchor-watch'),
    autoTick: false,
    newId: () => `id${++n}`,
    stereo: controller,
  });
  const alarms = [];
  w.on('alarm', (a) => alarms.push(a));
  t.after(async () => {
    w.stop();
    await controller.stop();
    await fake.close();
    await rend.close();
    await ssdp.close();
    await lan.close();
  });
  controller.start();
  w.start();
  const seconds = (count, position = null) => {
    for (let i = 0; i < count; i++) {
      time.advance(1000);
      if (position) w.onDelta(n2kFix(A, position));
      w.tick();
    }
  };
  let sent = 0;
  /** `command` from a phone, with an id. */
  const fromApp = (command, options) => w.execute({ id: `app${++sent}`, ...command }, WHO, options);
  /** A silence from a phone of every incident, each named at the count it shows. */
  const silenceAll = () => fromApp({ type: 'silence', incidents: w.state().anchor.incidents.map((i) => ({ id: i.id, sounding: i.sounding })) });
  const drag = () => {
    fromApp(DROP);
    seconds(13, at(EQUATOR, 45));
    assert.equal(w.judge.state(), 'dragging');
    return w.record.watchId;
  };
  const phase = () => controller.status().phase;
  const audible = () => w.judge.incidents(w.clock.monoNow()).filter((i) => i.audible).length;
  /** Sends `settings` for the stereo from a phone. */
  const stereoSettings = (settings) => assert.equal(fromApp({ type: 'settings', stereo: settings }).status, 'applied');
  return {
    lan, stereo: fake, renderer: rend, controller, w, lines, file: path.join(dataDir, RESTORE_FILE), seconds, drag, phase, audible, fromApp, silenceAll,
    stereoSettings, time, alarms,
  };
}

test('an alarm sounding: the stereo, in standby, kept as it was before it is turned on, then taken at the volume set on every zone, nothing silenced; the weigh puts it back', async (t) => {
  const { stereo, renderer, w, drag, phase, audible, file, fromApp } = await rig(t, { stereo: { power: false }, renderer: { on: false } });
  let keptAtPowerOn = null;
  stereo.drop = (command) => {
    if (command.name === 'setPower' && keptAtPowerOn === null) keptAtPowerOn = readKept(file);
    return false;
  };
  const watchId = drag();
  await until(() => phase() === 'audible', 'the alarm audible', 10000);
  assert.equal(audible(), 1, 'the standby it was woken from silences nothing');
  assert.deepEqual(keptAtPowerOn, { version: 2, serial: SERIAL, ip: '127.0.0.1', before: { power: false, mute: null, source: null, volumes: [null, null, null, null] } });
  assert.deepEqual(readKept(file), { version: 2, serial: SERIAL, ip: '127.0.0.1', before: { ...BEFORE, power: false } }, 'the rest as it reports once on');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual([stereo.power, stereo.mute, stereo.source, stereo.volumes], [true, false, UPNP, [9, 9, 9, 9]]);
  assert.equal(renderer.plays()[0].title, 'Anchor dragging');
  assert.equal(w.state().channels.stereo, 'sounding');

  assert.equal(fromApp({ type: 'weigh', watchId }).status, 'applied');
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, { ...BEFORE, power: false });
  assert.equal(fs.existsSync(file), false);
  assert.equal(w.state().channels.stereo, 'ready');
});

test('the stereo muted once it confirmed the alarm: every incident sounding silenced, by the stereo; quiet, it shows until when, unmuted once it does, and nothing plays again', async (t) => {
  const { stereo, renderer, w, drag, phase, file, time, alarms, lines } = await rig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  const kept = fs.readFileSync(file, 'utf8');
  const plays = renderer.plays().length;
  const mark = stereo.received.length;
  const title = silencedUntil(time.system + SILENCE_MS);
  stereo.mute = true;
  stereo.report('mute');
  await until(() => w.state().anchor.silenced, 'silenced');
  assert.deepEqual(w.state().anchor.incidents[0].silence, { left: 300, name: 'Stereo' }, 'by the stereo, with no member');
  assert.deepEqual([alarms.at(-1).action, alarms.at(-1).incident.silence], ['silenced', { left: 300, name: 'Stereo' }]);
  assert.equal(phase(), 'quiet');
  assert.equal(w.state().channels.stereo, 'ready');
  assert.ok(lines.includes('Fusion: silenced at the stereo, muted'));

  await until(() => stereo.track.title === title && stereo.track.playing && stereo.mute === false, 'until when, shown, and unmuted');
  const set = renderer.actions.filter((a) => a.action === 'SetAVTransportURI').at(-1);
  assert.equal(set.title, title);
  assert.doesNotMatch(set.metadata, /upnp:artist|upnp:album/, 'the album from the track\'s own tag');
  assert.deepEqual(renderer.fetches.at(-1), { method: 'GET', status: 200, type: 'audio/mpeg', length: SILENT_BYTES }, 'the silent track');
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name !== 'requestStatus'), [['setMute', { on: false }]], 'unmuted, as its mute would hide it: no level');
  assert.ok(lines.includes(`Fusion: the stereo reports "${title}": unmuted, as its mute would hide it`));
  await sleep(FAST.stallMs + FAST.confirmMs);
  assert.equal(renderer.plays().length, plays + 1, 'the silent track alone: nothing played again');
  assert.deepEqual([phase(), w.state().anchor.silenced, stereo.mute], ['quiet', true, false], 'still silenced, and unmuted');
  assert.equal(fs.readFileSync(file, 'utf8'), kept, 'what it was before the alarm, kept');
});

test('the stereo put in standby once it confirmed the alarm: silenced by the stereo, then woken to show until when; the weigh puts it back as it was', async (t) => {
  const { stereo, renderer, w, drag, phase, file, time, fromApp, lines } = await rig(t);
  const watchId = drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  const kept = fs.readFileSync(file, 'utf8');
  const title = silencedUntil(time.system + SILENCE_MS);
  stereo.setPower(false);
  await until(() => w.state().anchor.silenced, 'silenced');
  assert.deepEqual(w.state().anchor.incidents[0].silence, { left: 300, name: 'Stereo' });
  assert.ok(lines.includes('Fusion: silenced at the stereo, put in standby'));
  await until(() => lines.some((line) => line.startsWith(`Fusion: "${title}" shown `)), 'until when, shown', 10000);
  assert.deepEqual([...new Set(shown(renderer))], [title], 'its player woken: shown again until it counts');
  assert.deepEqual(powerSent(stereo), ['on'], 'woken');
  assert.equal(stereo.power, true);
  assert.equal(phase(), 'quiet');
  assert.equal(fs.readFileSync(file, 'utf8'), kept);

  fromApp({ type: 'weigh', watchId });
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, BEFORE, 'on, as it was');
  assert.deepEqual(powerSent(stereo), ['on']);
  assert.equal(fs.existsSync(file), false);
});

test('the stereo muted, or put in standby, while it does not report the alarm\'s title: nothing silenced, and the alarm plays once it confirms', async (t) => {
  const { stereo, renderer, w, drag, phase, audible } = await rig(t, { stereo: { silent: ['title'] } });
  drag();
  await until(() => renderer.plays().length >= 2, 'unconfirmed, played again');
  stereo.mute = true;
  stereo.report('mute');
  await sleep(100);
  stereo.setPower(false);
  await until(() => powerSent(stereo).includes('on'), 'woken', 10000);
  stereo.silent.delete('title');
  await until(() => phase() === 'audible', 'the alarm audible', 10000);
  assert.equal(audible(), 1, 'nothing silenced');
  assert.equal(w.state().anchor.incidents[0].silence, undefined);
  assert.deepEqual([stereo.power, stereo.mute, stereo.volumes], [true, false, [9, 9, 9, 9]]);
});

test('the stereo\'s connection dropped once it confirmed the alarm, and open again on a stereo in standby or muted: nothing silenced, and the alarm plays again', async (t) => {
  for (const [what, change] of [['in standby', (s) => s.setPower(false)], ['muted', (s) => { s.mute = true; }]]) {
    const { stereo, renderer, w, drag, phase, audible } = await rig(t, { stereo: { trackSeconds: 20 } });
    drag();
    await until(() => phase() === 'audible', `the alarm audible, ${what}`);
    const played = renderer.plays().length;
    stereo.disconnectAll();
    change(stereo); // with no connection to report it on
    await until(() => stereo.connections >= 2, `connected again, ${what}`);
    await until(() => renderer.plays().length > played && phase() === 'audible' && stereo.power && !stereo.mute, `played again, ${what}`, 10000);
    assert.equal(audible(), 1, `nothing silenced, ${what}`);
    assert.equal(w.state().anchor.incidents[0].silence, undefined, what);
  }
});

test('a stereo turned down while an alarm sounds: set up again as the alarm plays again, nothing silenced', async (t) => {
  const { stereo, renderer, w, drag, phase, audible } = await rig(t, { stereo: { trackSeconds: 8 } });
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  const played = renderer.plays().length;
  stereo.volumes[0] = 2;
  stereo.volumes[1] = 0;
  stereo.report('volumes');
  await until(() => renderer.plays().length > played, 'played again');
  await until(() => phase() === 'audible' && stereo.volumes.every((v) => v === 9), 'set up again');
  assert.equal(audible(), 1, 'nothing silenced');
  assert.equal(w.state().anchor.incidents[0].silence, undefined);
});

test('the volume changed while an alarm sounds: set as the alarm plays again, what the stereo was before the alarm kept as it was', async (t) => {
  const { stereo, renderer, drag, phase, file, fromApp } = await rig(t, { stereo: { trackSeconds: 8 } });
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  const kept = fs.readFileSync(file, 'utf8');
  assert.equal(fromApp({ type: 'settings', stereo: { volume: 20 } }).status, 'applied');
  const played = renderer.plays().length;
  await until(() => renderer.plays().length > played && stereo.volumes.every((v) => v === 20), 'the new volume');
  assert.equal(fs.readFileSync(file, 'utf8'), kept);
});

test('incidents that overlap: the stereo taken once, while one is silenced and another sounds; quiet once both are, showing when the first silence ends, then the next once that incident ends', async (t) => {
  const { stereo, renderer, w, seconds, drag, phase, file, time, fromApp } = await rig(t);
  const watchId = drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  const kept = fs.readFileSync(file, 'utf8');
  const mark = stereo.received.length;
  seconds(61);
  const [dragging, lost] = w.state().anchor.incidents;
  assert.deepEqual([dragging.kind, lost.kind], ['drag', 'position_lost']);
  const first = silencedUntil(time.system + SILENCE_MS);
  fromApp({ type: 'silence', incidents: [{ id: lost.id, sounding: lost.sounding }] });
  await sleep(300);
  assert.equal(phase(), 'audible', 'the drag still sounds');
  assert.ok(renderer.plays().every((p) => p.title.startsWith('Anchor dragging')), 'the title as it started');
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name !== 'requestStatus'), [], 'nothing put back or set meanwhile');
  seconds(90);
  const next = silencedUntil(time.system + SILENCE_MS);
  fromApp({ type: 'silence', incidents: [{ id: dragging.id, sounding: dragging.sounding }] });
  await until(() => stereo.track.title === first, 'the first silence\'s end shown');

  seconds(3, at(EQUATOR, 45)); // fixes again: the position lost ends, the drag goes on
  assert.deepEqual(w.state().anchor.incidents.map((i) => i.kind), ['drag']);
  await until(() => stereo.track.title === next, 'the next end shown');
  assert.deepEqual(shown(renderer), [first, next], 'shown again only as it changed');
  assert.equal(phase(), 'quiet');
  assert.equal(fs.readFileSync(file, 'utf8'), kept);
  fromApp({ type: 'weigh', watchId });
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, BEFORE);
  assert.equal(fs.existsSync(file), false);
});

test('a silence from Anchor Alarm by Saillogger: the stereo kept, quiet, showing until when; the alarm played again as it sounds again; the drag ended during a silence, the stereo put back', async (t) => {
  const { stereo, renderer, w, seconds, drag, phase, file, time, silenceAll } = await rig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  const kept = fs.readFileSync(file, 'utf8');
  const mark = stereo.received.length;
  const title = silencedUntil(time.system + SILENCE_MS);
  assert.equal(silenceAll().status, 'applied');
  assert.equal(phase(), 'quiet', 'at once');
  assert.equal(w.state().channels.stereo, 'ready');
  await until(() => stereo.track.title === title && stereo.track.playing, 'until when, shown');
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name !== 'requestStatus'), [], 'not put back: nothing set');
  assert.equal(stereo.source, UPNP);
  assert.equal(fs.readFileSync(file, 'utf8'), kept);
  stereo.takeOver(AUX); // another source taken meanwhile is left so

  seconds(SILENCE_MS / 1000, at(EQUATOR, 45));
  assert.equal(w.state().anchor.incidents[0].sounding, 2, 'sounding again');
  await until(() => phase() === 'audible', 'audible again');
  assert.equal(renderer.plays().at(-1).title, 'Anchor dragging 2');
  assert.deepEqual([stereo.source, stereo.mute, stereo.volumes], [UPNP, false, [9, 9, 9, 9]]);
  assert.equal(fs.readFileSync(file, 'utf8'), kept, 'still what it was before the alarm');

  silenceAll();
  await until(() => stereo.track.title === silencedUntil(time.system + SILENCE_MS), 'quiet again');
  seconds(30, at(EQUATOR, 5)); // back inside: the drag ends
  assert.equal(w.state().anchor.incidents, undefined);
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, BEFORE, 'as it was before the alarm');
  assert.equal(fs.existsSync(file), false);
});

test('the position lost: the stereo shows "GPS lost"; sounding again after its silence, "GPS lost 2"', async (t) => {
  const { stereo, renderer, w, seconds, phase, time, fromApp, silenceAll } = await rig(t);
  fromApp(DROP);
  seconds(60); // no fix since the drop
  assert.equal(w.judge.state(), 'position_lost');
  await until(() => phase() === 'audible', 'the alarm audible');
  assert.equal(renderer.plays()[0].title, 'GPS lost');

  silenceAll();
  await until(() => stereo.track.title === silencedUntil(time.system + SILENCE_MS), 'until when, shown');
  seconds(SILENCE_MS / 1000);
  assert.equal(w.state().anchor.incidents[0].sounding, 2, 'sounding again');
  await until(() => phase() === 'audible', 'audible again');
  assert.equal(renderer.plays().at(-1).title, 'GPS lost 2');
});

test('a drag silenced, then the position lost: the stereo shows "Anchor dragging", then "GPS lost", numbered afresh', async (t) => {
  const { stereo, renderer, w, seconds, drag, phase, time, silenceAll } = await rig(t);
  drag();
  await until(() => phase() === 'audible', 'the drag audible');
  assert.equal(renderer.plays()[0].title, 'Anchor dragging');

  silenceAll();
  await until(() => stereo.track.title === silencedUntil(time.system + SILENCE_MS), 'until when, shown');
  seconds(61); // no fix since: the position lost, the drag still silenced
  assert.deepEqual(w.judge.incidents(w.clock.monoNow()).map((i) => [i.kind, i.audible]), [['drag', false], ['position_lost', true]]);
  await until(() => phase() === 'audible', 'the position lost audible');
  assert.equal(renderer.plays().at(-1).title, 'GPS lost');
});

test('a test of the stereo once a drag is over and the stereo put back: it shows "Anchor Alarm", the sound\'s own title', async (t) => {
  const { renderer, drag, phase, fromApp } = await rig(t);
  const watchId = drag();
  await until(() => phase() === 'audible', 'the drag audible');
  assert.equal(renderer.plays()[0].title, 'Anchor dragging');
  fromApp({ type: 'weigh', watchId });
  await until(() => phase() === 'idle', 'put back');

  fromApp({ type: 'test', channel: 'stereo' }, { later: () => {} });
  await until(() => phase() === 'audible', 'the test audible');
  assert.equal(renderer.plays().at(-1).title, 'Anchor Alarm');
});

test('a silence from Anchor Alarm by Saillogger, the stereo\'s renderer not found again: the alarm\'s sound stopped all the same, and the renderer looked for again', async (t) => {
  const { stereo, renderer, drag, phase, silenceAll, lines } = await rig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  assert.equal(stereo.track.playing, true);
  renderer.broken = true; // its description fails: not found again
  silenceAll();
  await until(() => lines.some((line) => /^Fusion: renderer [^;]+; showing it again in /.test(line)), 'not found, and looked for again');
  assert.equal(stereo.track.playing, false, 'the alarm\'s sound stopped');
  assert.equal(phase(), 'quiet');
  assert.deepEqual(shown(renderer), []);
});

test('the stereo muted, then put in standby, during a silence: nothing more silenced, left in standby; woken as the alarm sounds again', async (t) => {
  const { stereo, w, seconds, drag, phase, time, alarms, silenceAll } = await rig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  silenceAll();
  await until(() => stereo.track.title === silencedUntil(time.system + SILENCE_MS), 'until when, shown');
  const told = alarms.length;
  stereo.mute = true;
  stereo.report('mute');
  await sleep(100);
  stereo.setPower(false);
  await sleep(500);
  assert.equal(alarms.length, told, 'no other silence');
  assert.deepEqual(w.state().anchor.incidents[0].silence, { left: 300, ...WHO }, 'the phone\'s, as it was');
  assert.deepEqual(powerSent(stereo), [], 'left in standby');
  assert.equal(phase(), 'quiet');

  seconds(SILENCE_MS / 1000, at(EQUATOR, 45));
  await until(() => phase() === 'audible', 'audible again', 10000);
  assert.deepEqual(powerSent(stereo), ['on']);
  assert.deepEqual([stereo.power, stereo.mute], [true, false]);
});

test('the stereo turned off in the settings during a silence: put back at once; on again, quiet again, showing until when', async (t) => {
  const { stereo, w, drag, phase, file, time, silenceAll, stereoSettings } = await rig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  const title = silencedUntil(time.system + SILENCE_MS);
  silenceAll();
  await until(() => stereo.track.title === title, 'until when, shown');
  stereoSettings({ on: false });
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, BEFORE);
  assert.equal(fs.existsSync(file), false);
  assert.equal(w.state().channels.stereo, 'off');

  stereo.takeOver(AUX);
  stereoSettings({ on: true });
  await until(() => stereo.track.title === title && stereo.source === UPNP, 'quiet again');
  assert.equal(phase(), 'quiet');
  assert.equal(w.state().channels.stereo, 'ready');
  assert.deepEqual(readKept(file).before, { ...BEFORE, source: AUX }, 'kept as it was then');
});

test('a test of the stereo, nothing sounding: muting it silences nothing, and is left so; standby plays it again', async (t) => {
  const { stereo, w, phase, fromApp } = await rig(t);
  fromApp({ type: 'test', channel: 'stereo' }, { later: () => {} });
  await until(() => phase() === 'audible', 'the test audible');
  const mark = stereo.received.length;
  stereo.mute = true;
  stereo.report('mute');
  await sleep(FAST.stallMs + 100);
  assert.equal(stereo.mute, true, 'left muted');
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name === 'setMute'), [], 'no fight');
  assert.equal(phase(), 'audible');
  assert.equal(w.state().anchor, null, 'nothing to silence');

  stereo.setPower(false);
  await until(() => powerSent(stereo).includes('on'), 'woken');
  await until(() => phase() === 'audible' && stereo.mute === false, 'played again', 10000);
});

test('muted during a test of the stereo, then an alarm raised as it plays: the mute reported again silences nothing; muted again, it does', async (t) => {
  // The plugin's own limit: a slow machine can pause longer than FAST's, and the alarm then plays again.
  const { stereo, renderer, w, phase, fromApp, seconds, audible } = await rig(t, { timing: { stallMs: 5000 } });
  fromApp(DROP);
  seconds(3, at(EQUATOR, 20));
  seconds(5, at(EQUATOR, 45)); // outside: the drag's dwell under way
  fromApp({ type: 'test', channel: 'stereo' }, { later: () => {} });
  await until(() => phase() === 'audible', 'the test audible');
  stereo.mute = true;
  stereo.report('mute');
  await sleep(100);
  const plays = renderer.plays().length;
  seconds(8, at(EQUATOR, 45));
  assert.equal(w.judge.state(), 'dragging', 'raised as the test plays');
  stereo.report('mute');
  await sleep(100);
  assert.equal(audible(), 1, 'a mute from before the alarm silences nothing');
  assert.equal(renderer.plays().length, plays, 'the same play, the stereo kept');

  stereo.mute = false;
  stereo.report('mute');
  stereo.mute = true;
  stereo.report('mute');
  await until(() => w.state().anchor.silenced, 'silenced');
  assert.deepEqual(w.state().anchor.incidents[0].silence, { left: 300, name: 'Stereo' });
});

test('the phones\' clock during a silence: shown again in their time zone and on their clock, unless the stereo is in standby; a zone this server does not know ignored', async (t) => {
  const { stereo, renderer, drag, phase, time, controller, silenceAll, lines } = await rig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  const end = time.system + SILENCE_MS;
  silenceAll();
  await until(() => stereo.track.title === silencedUntil(end), 'until when, in UTC');
  controller.setPhoneClock({ timeZone: 'Mars/Olympus_Mons', hour12: 'yes' });
  controller.setPhoneClock({ timeZone: 'x'.repeat(65) });
  await sleep(200);
  assert.equal(shown(renderer).length, 1, 'nothing new to show');
  controller.setPhoneClock({ timeZone: 'Asia/Tokyo' });
  await until(() => stereo.track.title === silencedTitle(end, { timeZone: 'Asia/Tokyo', hour12: false }), 'in Tokyo');
  controller.setPhoneClock({ hour12: true });
  const tokyo = silencedTitle(end, { timeZone: 'Asia/Tokyo', hour12: true });
  assert.match(tokyo, /^Silenced until ([1-9]|1[0-2]):[0-5]\d[ap]m$/);
  await until(() => stereo.track.title === tokyo, 'on a 12-hour clock');
  assert.equal(shown(renderer).length, 3);

  stereo.setPower(false);
  await sleep(100);
  controller.setPhoneClock({ hour12: false });
  await until(() => lines.includes('Fusion: the stereo is in standby: left as it is, until the next title'), 'left in standby');
  assert.deepEqual(powerSent(stereo), [], 'not woken');
  assert.equal(shown(renderer).length, 3);
});

/** The stand-in stereo gone from the network: what is sent to it lost, nothing heard from it. */
function gone(stereo, away = true) {
  stereo.hidden = away;
  stereo.stalled = away;
  stereo.drop = away ? () => true : null;
}

test('a stereo that does not answer as the alarm stops: fusion-restore.json kept, and the stereo put back once it answers again', async (t) => {
  const { lan, stereo, drag, phase, file, lines, fromApp } = await rig(t);
  const watchId = drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  gone(stereo);
  fromApp({ type: 'weigh', watchId });
  await until(() => phase() === 'idle', 'given up');
  assert.deepEqual(readKept(file), { version: 2, serial: SERIAL, ip: '127.0.0.1', before: BEFORE }, 'kept');
  assert.ok(lines.includes(`stereo ${SERIAL} did not answer as it was put back: it is put back once it answers again`));
  assert.deepEqual([stereo.power, stereo.mute, stereo.source, stereo.volumes], [true, false, UPNP, [9, 9, 9, 9]], 'as the alarm left it');

  gone(stereo, false);
  lan.announce(stereo);
  await until(() => !fs.existsSync(file), 'put back');
  assert.ok(lines.includes(`putting stereo ${SERIAL} back as it was before the alarm`));
  assert.deepEqual(stereo.state, BEFORE);
  assert.equal(phase(), 'idle');
});

test('an alarm while a stereo that did not answer waits to be put back: put back after it as it was before the first', async (t) => {
  const { stereo, drag, phase, file, lines, fromApp, stereoSettings } = await rig(t);
  const watchId = drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  gone(stereo);
  stereoSettings({ on: false });
  await until(() => phase() === 'idle', 'given up');
  assert.ok(fs.existsSync(file));

  gone(stereo, false); // back, though not heard yet
  stereoSettings({ on: true });
  await until(() => phase() === 'audible', 'taken again');
  assert.deepEqual(readKept(file).before, BEFORE, 'what the first alarm found');
  assert.ok(lines.includes(`Fusion: before the alarm, as an earlier one found it: ${JSON.stringify(BEFORE)}`));
  fromApp({ type: 'weigh', watchId });
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, BEFORE);
  assert.equal(fs.existsSync(file), false);
});

test('an alarm that finds no stereo while one waits to be put back: fusion-restore.json kept, and the stereo put back once it answers again', async (t) => {
  const { lan, stereo, controller, drag, phase, file, lines, fromApp, stereoSettings } = await rig(t);
  const watchId = drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  gone(stereo);
  stereoSettings({ on: false });
  await until(() => phase() === 'idle', 'given up');

  stereoSettings({ on: true });
  await until(() => controller.status().code === 'play_unconfirmed', 'none found, the one found before not reached');
  fromApp({ type: 'weigh', watchId });
  await until(() => phase() === 'idle', 'stopped');
  assert.deepEqual(readKept(file).before, BEFORE, 'still kept');
  assert.ok(lines.includes(`stereo ${SERIAL} was not found to put it back: it is put back once it answers again`));

  gone(stereo, false);
  lan.announce(stereo);
  await until(() => !fs.existsSync(file), 'put back');
  assert.deepEqual(stereo.state, BEFORE);
});

test('a stereo that never answers as it is put back: tried again each time it is heard, 3 times at most, then left as it is', async (t) => {
  const { lan, stereo, drag, phase, file, lines, fromApp } = await rig(t);
  const watchId = drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  gone(stereo);
  fromApp({ type: 'weigh', watchId });
  await until(() => phase() === 'idle', 'given up');
  // It answers probes, but never on its connection.
  stereo.hidden = false;
  for (let tries = 1; tries <= 3; tries++) {
    const waiting = () => lines.filter((line) => line.endsWith('it is put back once it answers again')).length;
    assert.equal(waiting(), tries);
    lan.announce(stereo);
    await until(() => waiting() === tries + 1 || lines.some((line) => line.endsWith('left as it is')), `try ${tries}`, 10000);
  }
  assert.ok(lines.includes(`stereo ${SERIAL} did not answer as it was put back, tried again 3 times: left as it is`));
  assert.equal(fs.existsSync(file), false);
  lan.announce(stereo);
  await sleep(200);
  assert.equal(lines.filter((line) => line === `putting stereo ${SERIAL} back as it was before the alarm`).length, 3, 'not tried again');
});

test('an alarm after put-backs the stereo did not answer: its own put-back gets its own tries', async (t) => {
  const { lan, stereo, drag, phase, file, lines, fromApp, stereoSettings } = await rig(t);
  const watchId = drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  gone(stereo);
  stereoSettings({ on: false });
  await until(() => phase() === 'idle', 'given up');
  // Heard, but never answering on its connection: tried again twice.
  stereo.hidden = false;
  const waiting = () => lines.filter((line) => line.endsWith('it is put back once it answers again')).length;
  for (let tries = 1; tries <= 2; tries++) {
    lan.announce(stereo);
    await until(() => waiting() === tries + 1, `try ${tries}`, 10000);
  }

  // Back for another alarm, and gone again before it is put back.
  gone(stereo, false);
  stereoSettings({ on: true });
  await until(() => phase() === 'audible', 'taken again', 10000);
  gone(stereo);
  fromApp({ type: 'weigh', watchId });
  await until(() => waiting() === 4, 'that one not answered either', 10000);
  assert.ok(fs.existsSync(file), 'still kept');
  assert.ok(!lines.some((line) => line.endsWith('left as it is')), 'not given up');

  gone(stereo, false);
  lan.announce(stereo);
  await until(() => !fs.existsSync(file), 'put back');
  assert.deepEqual(stereo.state, BEFORE);
});

/** A run started on the same server and data as `controller`'s, as after the plugin restarts: its log lines too. */
function restarted(t, controller, file, fusion = {}) {
  const lines = [];
  const next = new StereoController({
    app: controller.app, dataDir: path.dirname(file), log: (line) => lines.push(line), fusion: { ...controller.fusionOptions, ...fusion }, stopWaitMs: 4000,
  });
  t.after(() => next.stop());
  return { next, lines };
}

test('a restart while the earlier run\'s put-back outlasts stopWaitMs: an alarm raised at once sounds once that put-back is over, which is not done again', async (t) => {
  const { stereo, renderer, controller, drag, phase, file } = await rig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  renderer.delays.Stop = 600; // the put-back stops the renderer first
  controller.stopWaitMs = 50;
  await controller.stop();
  assert.equal(phase(), 'stopping', 'its put-back still running');

  const { next, lines } = restarted(t, controller, file);
  next.start();
  next.take({ on: true, volume: 14 });
  assert.equal(lines.filter((line) => line === 'the stereo: a Fusion alarm is already sounding').length, 2, 'both refused at first');
  delete renderer.delays.Stop;
  await until(() => next.status().phase === 'audible', 'the alarm audible again', 10000);
  assert.ok(lines.some((line) => line.startsWith('Fusion: before the alarm: ')), 'the stereo as that put-back left it');
  assert.equal(lines.filter((line) => line.startsWith('putting stereo')).length, 1, 'the earlier run\'s put-back not done again');
  next.putBack();
  await until(() => next.status().phase === 'idle', 'put back');
  assert.deepEqual(stereo.state, BEFORE);
  assert.equal(fs.existsSync(file), false);
});

test('a restart while the earlier run\'s put-back outlasts stopWaitMs, nothing sounding: that put-back not done again', async (t) => {
  const { stereo, renderer, controller, drag, phase, file } = await rig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  renderer.delays.Stop = 300;
  controller.stopWaitMs = 50;
  await controller.stop();

  const { next, lines } = restarted(t, controller, file);
  next.start();
  await until(() => phase() === 'idle', 'the earlier run\'s put-back over', 10000);
  const sent = stereo.received.length;
  await sleep(300);
  assert.equal(stereo.received.length, sent, 'nothing more sent to the stereo');
  assert.equal(lines.filter((line) => line.startsWith('putting stereo')).length, 1);
  assert.deepEqual(stereo.state, BEFORE);
  assert.equal(fs.existsSync(file), false);
});

test('a restart while the earlier run\'s put-back, which the stereo does not answer, outlasts stopWaitMs: the new run puts the stereo back once that one is over', async (t) => {
  const { lan, stereo, controller, drag, phase, file } = await rig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  gone(stereo);
  controller.stopWaitMs = 50;
  await controller.stop();
  assert.equal(phase(), 'stopping', 'its put-back still running');

  const { next, lines } = restarted(t, controller, file);
  next.start();
  assert.ok(lines.includes('the stereo: a Fusion alarm is already sounding'));
  await until(() => phase() === 'idle', 'the earlier run\'s put-back over', 10000);
  assert.ok(fs.existsSync(file), 'kept, as that put-back was not answered');

  gone(stereo, false);
  lan.announce(stereo);
  await until(() => !fs.existsSync(file), 'put back by the new run', 10000);
  assert.ok(lines.includes(`putting stereo ${SERIAL} back as it was before the alarm`));
  assert.deepEqual(stereo.state, BEFORE);
});

test('the stereo alarm turned off in the settings while it sounds: the stereo put back at once, nothing silenced; on again, taken at the volume set', async (t) => {
  const { stereo, w, drag, phase, audible, fromApp } = await rig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  assert.equal(fromApp({ type: 'settings', stereo: { on: false } }).status, 'applied');
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, BEFORE);
  assert.equal(w.state().channels.stereo, 'off');
  assert.equal(audible(), 1, 'nothing silenced');
  fromApp({ type: 'settings', stereo: { on: true, volume: 20 } });
  await until(() => phase() === 'audible', 'taken again');
  assert.deepEqual(stereo.volumes, [20, 20, 20, 20]);
});

test('at start, what an earlier run left: the stereo put back as it was, once, and fusion-restore.json removed', async (t) => {
  const dir = tmpdir(t);
  const file = path.join(dir, RESTORE_FILE);
  fs.writeFileSync(file, JSON.stringify({ version: 2, serial: SERIAL, ip: '127.0.0.1', before: { power: false, mute: true, source: BT, volumes: [6, 3, 0, null] } }));
  const { stereo, phase, lines } = await rig(t, { dir, stereo: { source: UPNP, volumes: [14, 14, 14, 14] } });
  assert.ok(lines.includes(`putting stereo ${SERIAL} back as it was before an alarm of an earlier run`));
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, { power: false, mute: true, source: BT, volumes: [6, 3, 0, 14] }, 'zone 4 left as it is');
  assert.deepEqual(powerSent(stereo), ['off']);
  assert.equal(fs.existsSync(file), false);
});

test('fusion-restore.json at start that cannot be used, or one of an earlier version: removed, the stereo left as it is', async (t) => {
  for (const [name, text, why] of [
    ['unreadable', '{ not json', ''],
    ['of an earlier version', JSON.stringify({ version: 1, address: 43, before: BEFORE }), 'was kept by an earlier version, and '],
    ['newer', JSON.stringify({ version: 3, serial: SERIAL, ip: '127.0.0.1', before: BEFORE }), ''],
    ['not a serial number', JSON.stringify({ version: 2, serial: '../x', ip: '127.0.0.1', before: BEFORE }), ''],
    ['not an IPv4 address', JSON.stringify({ version: 2, serial: SERIAL, ip: 'stereo.local', before: BEFORE }), ''],
  ]) {
    const dir = tmpdir(t);
    const file = path.join(dir, RESTORE_FILE);
    fs.writeFileSync(file, text);
    const { stereo, phase, lines } = await rig(t, { dir, stereo: { source: AUX } });
    await until(() => phase() === 'idle', name);
    assert.equal(fs.existsSync(file), false, name);
    assert.deepEqual(lines.filter((line) => line.startsWith(file)), [`${file} ${why}cannot be used: removed, the stereo left as it is`], name);
    assert.deepEqual(stereo.commands().filter(([command]) => command !== 'requestStatus'), [], name);
    assert.equal(stereo.source, AUX, name);
  }
});

test('fusion-restore.json at start for a stereo not on the network, its address now another\'s: kept, the stereo there left as it is, and put back once it answers', async (t) => {
  const dir = tmpdir(t);
  const file = path.join(dir, RESTORE_FILE);
  const before = { power: true, mute: true, source: AUX, volumes: [1, 2, 3, 4] };
  fs.writeFileSync(file, JSON.stringify({ version: 2, serial: '9999999999', ip: '127.0.0.1', before }));
  const { lan, stereo, phase, lines } = await rig(t, { dir, stereo: { source: AUX } });
  await until(() => lines.includes('stereo 9999999999 did not answer as it was put back: it is put back once it answers again'), 'waiting for it');
  assert.equal(phase(), 'idle');
  assert.ok(fs.existsSync(file), 'kept');
  assert.deepEqual(stereo.commands().filter(([command]) => command !== 'requestStatus'), [], 'the stereo there left as it is');

  const galley = await new FakeStereo({ lan, serial: '9999999999', name: 'Galley' }).start();
  t.after(() => galley.close());
  lan.announce(galley);
  await until(() => !fs.existsSync(file), 'put back');
  assert.deepEqual(galley.state, before);
  assert.deepEqual(stereo.commands().filter(([command]) => command !== 'requestStatus'), [], 'the other still left as it is');
});

test('the stereo in the state: off as the settings have it; missing once none has answered on the network for about 3 minutes, until one does; unreachable once one found falls silent', async (t) => {
  const lan = await new FakeLan().start();
  const { clock, time } = controlledClock();
  const options = lan.networkOptions;
  const controller = new StereoController({
    app: {}, dataDir: tmpdir(t), clock, fusion: { network: { ...options, timing: { ...options.timing, probeEveryMs: 50 } }, upnp: NO_PLAYERS },
  });
  t.after(async () => {
    await controller.stop();
    await lan.close();
  });
  assert.deepEqual(controller.status({ on: false, volume: 14 }), { canSound: false, why: 'off', phase: 'idle' });
  assert.equal(controller.word({ on: false, volume: 14 }), 'off');
  assert.equal(controller.word(), 'stereo_missing', 'not looked for yet');

  controller.start();
  assert.deepEqual(controller.status(), { canSound: true, phase: 'idle' }, 'just started looking');
  await until(() => lan.probes.length >= 2, 'probes');
  time.advance(3 * 60 * 1000);
  assert.equal(controller.word(), 'ready');
  time.advance(5000);
  assert.deepEqual(controller.status(), { canSound: false, why: 'stereo_missing', phase: 'idle' }, 'three probes unanswered');
  assert.equal(controller.word({ on: false, volume: 14 }), 'off');

  const fake = await new FakeStereo({ lan, power: false }).start();
  t.after(() => fake.close());
  await until(() => controller.word() === 'ready', 'a stereo in standby answering');
  fake.hidden = true;
  time.advance(TIMING.missingMs);
  assert.deepEqual(controller.status(), { canSound: false, why: 'stereo_unreachable', phase: 'idle' }, 'silent since');
  assert.equal(controller.word(), 'stereo_unreachable');
  assert.equal(controller.word({ on: false, volume: 14 }), 'off');
});

test('the stereo\'s word: starting until it confirms, then sounding; ready once put back; a failure\'s code once unconfirmed', (t) => {
  const controller = new StereoController({ app: {}, dataDir: tmpdir(t) });
  const alarm = { state: 'starting', failures: 0, stereo: null };
  let found = false;
  controller._fusionAlarm = () => ({ network: { missing: () => false, found: () => found } });
  const word = (status) => {
    Object.assign(alarm, status);
    controller._alarm = status ? { status: () => alarm } : null;
    return controller.word();
  };
  assert.equal(word(null), 'ready');
  assert.equal(word({ state: 'starting' }), 'starting');
  assert.equal(word({ state: 'playing' }), 'starting');
  assert.equal(word({ state: 'confirmed' }), 'sounding');
  const stereo = { serial: SERIAL, name: 'Test Stereo' };
  assert.equal(word({ state: 'retrying', failures: 1, unconfirmed: false, stereo }), 'starting', 'still waking, as from standby');
  assert.equal(word({ state: 'playing', failures: 2, unconfirmed: false, stereo: null }), 'starting');
  assert.equal(word({ state: 'retrying', failures: 1, unconfirmed: true, stereo }), 'play_unconfirmed');
  assert.equal(word({ state: 'playing', failures: 2, unconfirmed: true, stereo: null }), 'stereo_missing');
  found = true;
  // One found before: lost only as the network has it.
  assert.equal(word({ state: 'playing', failures: 2, unconfirmed: true, stereo: null }), 'play_unconfirmed');
  assert.deepEqual(controller.status(), { canSound: true, phase: 'starting', code: 'play_unconfirmed' });
  assert.equal(word({ state: 'retrying', failures: 0, unconfirmed: false }), 'starting');
  assert.equal(word({ state: 'stopping' }), 'ready', 'putting it back');
  assert.equal(word({ state: 'stopped' }), 'ready');
  assert.equal(word({ state: 'quiet', failures: 2, stereo: null }), 'ready', 'quiet, whatever failed before');
  assert.equal(controller.status().phase, 'quiet');
});

test('until when a silence lasts, as the stereo shows it: on a 12-hour clock, with no leading zero and a small am or pm, else on a 24-hour one; the seconds dropped; in the zone given, else the server\'s', () => {
  const at = Date.UTC(2026, 6, 4, 19, 53, 41);
  assert.equal(silencedTitle(at, { timeZone: 'UTC', hour12: true }), 'Silenced until 7:53pm');
  assert.equal(silencedTitle(at, { timeZone: 'UTC', hour12: false }), 'Silenced until 19:53');
  assert.equal(silencedTitle(at, { timeZone: 'Europe/Istanbul', hour12: true }), 'Silenced until 10:53pm');
  assert.equal(silencedTitle(at, { timeZone: 'Europe/Istanbul', hour12: false }), 'Silenced until 22:53');
  assert.equal(silencedTitle(at, { timeZone: 'Asia/Kolkata', hour12: false }), 'Silenced until 01:23');
  const midnight = Date.UTC(2026, 0, 1, 0, 5, 59);
  assert.equal(silencedTitle(midnight, { timeZone: 'UTC', hour12: true }), 'Silenced until 12:05am');
  assert.equal(silencedTitle(midnight, { timeZone: 'UTC', hour12: false }), 'Silenced until 00:05');
  assert.equal(silencedTitle(Date.UTC(2026, 0, 1, 12, 0), { timeZone: 'UTC', hour12: true }), 'Silenced until 12:00pm');
  assert.equal(silencedTitle(Date.UTC(2026, 0, 1, 9, 7), { timeZone: 'UTC', hour12: false }), 'Silenced until 09:07');
  const server = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions();
  assert.equal(silencedTitle(at), silencedTitle(at, { timeZone: server.timeZone, hour12: server.hour12 === true }), 'the server\'s');
  assert.equal(silencedTitle(at, { hour12: false }), silencedTitle(at, { timeZone: server.timeZone, hour12: false }));
  assert.equal(silencedTitle(NaN), 'Silenced');
  assert.deepEqual(['Europe/Istanbul', 'UTC', 'America/Argentina/Buenos_Aires', 'Mars/Olympus_Mons', '', 'x'.repeat(65), 42, null].map(knownZone),
    [true, true, true, false, false, false, false, false]);
});

test('a test of the stereo: answered once the stereo plays the alarm, at the volume set; put back as it was about 10 s later', async (t) => {
  const { stereo, renderer, w, seconds, phase, file, fromApp } = await rig(t);
  const answers = [];
  assert.equal(fromApp({ type: 'test', channel: 'stereo' }, { later: (a) => answers.push(a) }), null);
  assert.equal(w.state().channels.stereo, 'starting');
  await until(() => phase() === 'audible', 'the test audible');
  assert.deepEqual(answers, []);
  seconds(1);
  assert.deepEqual(answers, [{ status: 'applied' }]);
  assert.equal(w.state().channels.stereo, 'sounding');
  assert.deepEqual([stereo.source, stereo.volumes], [UPNP, [9, 9, 9, 9]]);
  assert.equal(renderer.plays()[0].title, 'Anchor Alarm');
  assert.ok(fs.existsSync(file));
  seconds(TEST_PLAY_MS / 1000);
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, BEFORE);
  assert.equal(fs.existsSync(file), false);
  assert.equal(w.state().channels.stereo, 'ready');
});

test('the stereo\'s zones to choose from: none told yet, as an empty list; each with whether the alarm sounds in it, two linked as the first of them; null with no stereo, or fewer than two', (t) => {
  const { clock } = controlledClock();
  const controller = new StereoController({ app: {}, dataDir: tmpdir(t), clock });
  const settings = (...on) => ({ on: true, volume: 9, zones: { serial: SERIAL, on } });
  assert.equal(controller.zones(), null, 'no stereo');
  const stereo = controller._fusionAlarm().network.remember(SERIAL, '192.0.2.10'); // a documentation address: never reached
  assert.deepEqual(controller.zones(), { serial: SERIAL, zones: [] });
  stereo.receive(Buffer.concat([messages.volumes([9, 9, 9, null]), messages.zoneName(0, 'Saloon'), messages.zoneName(1, 'Cockpit')]));
  const told = (...on) => ({ serial: SERIAL, zones: ['Saloon', 'Cockpit', 'Zone 3'].map((name, i) => ({ zone: i + 1, name, on: on.includes(i + 1) })) });
  assert.deepEqual(controller.zones(), told(1, 2, 3));
  assert.deepEqual(controller.zones(settings(2)), told(2));
  assert.deepEqual(controller.zones({ ...settings(2), on: false }), told(2), 'the stereo off in the settings too');
  assert.deepEqual(controller.zones(settings(4)), told(1, 2, 3), 'none chosen that it has: every one');
  assert.deepEqual(controller.zones({ ...settings(2), zones: { serial: '2222222222', on: [2] } }), told(1, 2, 3), 'chosen on another stereo');
  stereo.receive(messages.settings({ 2: 1 }));
  assert.deepEqual(controller.zones(settings(2)).zones, [{ zone: 1, name: 'Saloon + Cockpit', on: true }, { zone: 3, name: 'Zone 3', on: false }]);
  stereo.receive(messages.setting(4, 0)); // its zone 3 disabled: one left to sound in
  assert.equal(controller.zones(settings(2)), null);
});

test('zones chosen from a phone: a test and an alarm sound in those alone, each the stereo\'s proof, which other zones chosen take away; the stereo put back after each', async (t) => {
  const { stereo, w, seconds, phase, fromApp, stereoSettings, drag } = await rig(t);
  const zones = () => w.state().settings.stereo.zones;
  const proof = () => w.state().channels.stereoProof;
  await until(() => zones() && zones().length === 4, 'its zones told');
  assert.deepEqual(zones()[1], { zone: 2, name: 'Cockpit', on: true });
  stereoSettings({ zones: [{ zone: 1, on: false }, { zone: 4, on: false }] });
  assert.deepEqual(zones().map((z) => z.on), [false, true, true, false]);
  fromApp({ type: 'test', channel: 'stereo' }, { later: () => {} });
  await until(() => phase() === 'audible', 'the test audible');
  seconds(1);
  assert.deepEqual([stereo.volumes, proof()], [[0, 9, 9, 0], { kind: 'test', age: 0 }]);
  seconds(TEST_PLAY_MS / 1000);
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, BEFORE);

  stereoSettings({ zones: [{ zone: 3, on: false }] });
  assert.equal(proof(), undefined);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  seconds(1, at(EQUATOR, 45));
  assert.deepEqual([stereo.volumes, proof()], [[0, 9, 0, 0], { kind: 'alarm', age: 0 }]);
  fromApp({ type: 'weigh', watchId: w.record.watchId });
  await until(() => phase() === 'idle', 'put back again');
  assert.deepEqual(stereo.state, BEFORE);
});

test('a restart with the stereo in standby: its zones told as the earlier run kept them, those chosen with them, and an alarm sounds in those alone', async (t) => {
  const { stereo, controller, w, file, stereoSettings } = await rig(t);
  const kept = path.join(path.dirname(file), STEREOS_FILE);
  await until(() => fs.existsSync(kept) && readKept(kept).stereos[0].zones, 'its zones told, and kept');
  stereoSettings({ zones: [{ zone: 2, on: false }, { zone: 3, on: false }] });
  const settings = { ...w.settings.stereo };
  w.stop();
  await controller.stop();
  stereo.setPower(false);
  const before = stereo.state;

  const { next } = restarted(t, controller, file);
  next.start();
  assert.deepEqual(next.zones(settings).zones, ['Saloon', 'Cockpit', 'Lounge', 'Bow'].map((name, i) => ({ zone: i + 1, name, on: i === 0 || i === 3 })));
  next.take(settings);
  await until(() => next.status().phase === 'audible', 'the alarm audible', 8000);
  assert.deepEqual(stereo.volumes, [9, 0, 0, 9]);
  next.putBack();
  await until(() => next.status().phase === 'idle', 'put back');
  assert.deepEqual(stereo.state, before);
});

test('a new run, the stereo no longer answering probes: an alarm sounds on it at the address the earlier run kept, connected at once, not after findMs', async (t) => {
  const { stereo, controller, lines, file } = await rig(t);
  await until(() => lines.includes(`Fusion: stereo ${SERIAL} (Test Stereo, Test Model) at 127.0.0.1`), 'the stereo found');
  await controller.stop();
  stereo.hidden = true; // its discovery stuck, its control port still answering

  const findMs = 8000;
  const { next, lines: nextLines } = restarted(t, controller, file, { timing: { ...FAST, findMs } });
  next.start();
  next.take({ on: true, volume: 14 });
  await until(() => next.status().phase === 'audible', 'the alarm audible, well before findMs', findMs - 2000);
  assert.ok(nextLines.includes(`Fusion: stereo ${SERIAL} has not answered probes: trying its last address, 127.0.0.1`));
  assert.deepEqual(readKept(path.join(path.dirname(file), STEREOS_FILE)), { version: 1, stereos: [{ serial: SERIAL, ip: '127.0.0.1' }] });
  next.putBack();
  await until(() => next.status().phase === 'idle', 'put back');
  assert.deepEqual(stereo.state, BEFORE);
});

test('a drag before the first round of discovery, no stereo answering probes and none kept: the alarm finds none, then the stereo through its UPnP player once its control port answers there, logged once and its address kept, and sounds on it', async (t) => {
  const { lines, file, drag, phase } = await rig(t, { stereo: { hidden: true }, network: { interfaces: LOOPBACK_LAN } });
  const kept = path.join(path.dirname(file), STEREOS_FILE);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  assert.deepEqual(readKept(kept), { version: 1, stereos: [{ serial: SERIAL, ip: '127.0.0.1' }] });
  assert.equal(fs.statSync(kept).mode & 0o777, 0o600);
  assert.deepEqual(lines.filter((line) => line.includes('UPnP player')), [`Fusion: stereo ${SERIAL} found through its UPnP player at 127.0.0.1: it does not answer probes`]);
});

test('a drag at once, the address kept gone stale and the stereo answering no probe: the alarm finds it at the address its UPnP player gives, once its control port answers there, keeps that one, and sounds on it', async (t) => {
  const dir = tmpdir(t);
  const kept = path.join(dir, STEREOS_FILE);
  // Where nothing answers: on loopback, as a test reaches nothing beyond.
  fs.writeFileSync(kept, JSON.stringify({ version: 1, stereos: [{ serial: SERIAL, ip: '127.0.0.2' }] }));
  const { lines, drag, phase } = await rig(t, { dir, stereo: { hidden: true }, network: { interfaces: LOOPBACK_LAN } });
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  assert.deepEqual(readKept(kept), { version: 1, stereos: [{ serial: SERIAL, ip: '127.0.0.1' }] });
  assert.ok(lines.includes(`Fusion: stereo ${SERIAL} has not answered probes: trying its last address, 127.0.0.2`));
  assert.ok(lines.includes(`Fusion: stereo ${SERIAL} found through its UPnP player at 127.0.0.1: it does not answer probes`));
});

test('an alarm on a stereo that falls silent with a new address, answering no probe: the stereo found through its UPnP player, its connection moved there, and the alarm plays again', async (t) => {
  const { stereo, controller, lines, drag, phase } = await rig(t, { network: { interfaces: LOOPBACK_LAN } });
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  const played = stereo.played.length;
  // Its new address: the plugin still has its old one, where nothing answers, as a test reaches nothing beyond loopback.
  const known = controller._fusion.network.stereo(SERIAL);
  stereo.hidden = true;
  known.ip = '127.0.0.2';
  stereo.disconnectAll();
  await until(() => stereo.played.length > played && phase() === 'audible', 'the alarm audible again');
  assert.equal(known.ip, '127.0.0.1');
  assert.ok(lines.includes(`Fusion: stereo ${SERIAL} found through its UPnP player at 127.0.0.1: it does not answer probes`));
});

test('an alarm waiting to try again, having found no stereo: it tries again as soon as one announces itself, not once the wait is over', async (t) => {
  // Its wait after each failure: longer than the test waits.
  const { stereo, lines, drag, phase } = await rig(t, { stereo: { hidden: true }, timing: { retryMs: [60 * 1000] } });
  drag();
  await until(() => lines.some((line) => line.includes('no Fusion stereo answered on the network; trying again')), 'a failure');
  stereo.hidden = false;
  stereo.announce();
  await until(() => phase() === 'audible', 'the alarm audible, well before its wait is over');
  assert.ok(lines.includes(`Fusion: stereo ${SERIAL} heard: trying again now`));
});

test('a new run, another stereo the earlier run kept gone: an alarm sounds on the one that answers, not after findMs, as one only remembered is not waited for', async (t) => {
  const dir = tmpdir(t);
  // The one gone, where nothing answers on loopback, has the lower serial number.
  const stereos = [{ serial: '0000000001', ip: '127.0.0.2' }, { serial: SERIAL, ip: '127.0.0.1' }];
  fs.writeFileSync(path.join(dir, STEREOS_FILE), JSON.stringify({ version: 1, stereos }));
  const findMs = 8000;
  const { lines, drag, phase } = await rig(t, { dir, timing: { findMs } });
  await until(() => lines.includes(`Fusion: stereo ${SERIAL} (Test Stereo, Test Model) at 127.0.0.1`), 'the one that answers heard');
  drag();
  await until(() => phase() === 'audible', 'the alarm audible, well before findMs', findMs - 2000);
  assert.ok(lines.includes('Fusion: stereo 0000000001 has not answered probes: trying its last address, 127.0.0.2'));
  assert.ok(lines.includes(`Fusion: stereo ${SERIAL} at 127.0.0.1 (Test Stereo)`));
});

test('a stereo waited for, to put it back: put back once the network hears it anew, by an announcement, a check at its address, its UPnP player, or as it is back; not for a status, another stereo, or as stereos go missing', (t) => {
  const controller = new StereoController({ app: {}, dataDir: tmpdir(t) });
  let told = null;
  const putBacks = [];
  controller._fusion = {
    network: {
      watch: (fn) => {
        told = fn;
        return () => {
          told = null;
        };
      },
    },
    putBack: (record) => {
      putBacks.push(record.serial);
      return { finished: new Promise(() => {}), status: () => ({}) };
    },
  };
  for (const kind of ['announcement', 'answered', 'found', 'back']) {
    controller._alarm = null;
    controller._record = { serial: SERIAL, ip: '127.0.0.1', before: BEFORE };
    controller._waitForStereo(false);
    told(null, 'missing');
    told({ serial: '2222222222' }, kind);
    told({ serial: SERIAL }, 'power');
    assert.equal(putBacks.length, 0, kind);
    told({ serial: SERIAL }, kind);
    assert.deepEqual(putBacks, [SERIAL], kind);
    assert.equal(told, null, `${kind}: no longer waited for`);
    putBacks.length = 0;
  }
});

test('the stereo in the state: one an earlier run kept that answers on its control port only is ready; once it answers neither way for about 3 minutes, unreachable', async (t) => {
  const lan = await new FakeLan().start();
  const fake = await new FakeStereo({ lan, hidden: true }).start();
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, STEREOS_FILE), JSON.stringify({ version: 1, stereos: [{ serial: SERIAL, ip: '127.0.0.1' }] }));
  const { clock, time } = controlledClock();
  const options = lan.networkOptions;
  const lines = [];
  const controller = new StereoController({
    app: {},
    dataDir: dir,
    clock,
    log: (line) => lines.push(line),
    fusion: { network: { ...options, controlPort: fake.port, timing: { ...options.timing, probeEveryMs: 50 } }, upnp: NO_PLAYERS },
  });
  t.after(async () => {
    await controller.stop();
    await fake.close();
    await lan.close();
  });
  controller.start();
  await until(() => fake.connections > 0, 'checked at its address');
  time.advance(TIMING.missingMs);
  const checks = fake.connections;
  await until(() => fake.connections > checks + 1, 'checked again');
  assert.equal(controller.word(), 'ready', 'heard on its control port');
  assert.ok(lines.includes(`Fusion: stereo ${SERIAL} at 127.0.0.1 answers on its control port, not to probes`));
  assert.deepEqual(fake.frames, ['0100'], 'its status asked for once, for its zones');

  await fake.move({ announce: false }); // its control port gone too
  await sleep(150); // the checks under way over
  time.advance(TIMING.missingMs);
  assert.deepEqual(controller.status(), { canSound: false, why: 'stereo_unreachable', phase: 'idle' });
  assert.equal(controller.word(), 'stereo_unreachable');
  assert.equal(controller.word({ on: false, volume: 14 }), 'off');
});

/** A stereo on a network, with the zones it has told (Stereo.zones()), or none yet. Documentation addresses: only written to the file, never reached. */
const stereoAt = (serial, ip, zones = null) => ({ serial, ip, zones: () => zones });

/** A network that keeps what it is told to remember, and `told`, its watcher. */
function keeping(dir, lines = []) {
  const network = { known: [], remembered: [], told: null };
  network.remember = (serial, ip, zones) => network.remembered.push([serial, ip, ...(zones ? [zones] : [])]);
  network.watch = (fn) => {
    network.told = fn;
    return () => {};
  };
  new StereoController({ app: {}, dataDir: dir, log: (line) => lines.push(line) })._keepStereos(network);
  return network;
}

test('fusion-stereos.json: read as discovery starts, each address remembered; written as a stereo announces itself or is found, only once an address has changed; one that cannot be used removed and logged', (t) => {
  const dir = tmpdir(t);
  const kept = path.join(dir, STEREOS_FILE);
  const lines = [];
  fs.writeFileSync(kept, JSON.stringify({ version: 1, stereos: [{ serial: SERIAL, ip: '192.0.2.10' }, { serial: '2222222222', ip: '192.0.2.11' }] }));
  const network = keeping(dir, lines);
  assert.deepEqual(network.remembered, [[SERIAL, '192.0.2.10'], ['2222222222', '192.0.2.11']]);
  const written = () => fs.statSync(kept).ino;
  const first = written();
  network.known = [stereoAt(SERIAL, '192.0.2.10'), stereoAt('2222222222', '192.0.2.11')];
  network.told(network.known[0], 'announcement');
  network.told(network.known[1], 'found');
  assert.equal(written(), first, 'as it was: not written');
  network.known = [stereoAt(SERIAL, '192.0.2.12'), stereoAt('2222222222', '192.0.2.12')];
  network.told(network.known[0], 'power');
  network.told(null, 'missing');
  assert.equal(written(), first, 'not for a status, nor as stereos go missing');
  network.told(network.known[0], 'announcement');
  assert.deepEqual(readKept(kept), { version: 1, stereos: [{ serial: SERIAL, ip: '192.0.2.12' }] }, 'an address for one stereo');
  assert.equal(fs.statSync(kept).mode & 0o777, 0o600);
  network.known = [stereoAt(SERIAL, '192.0.2.13')];
  network.told(network.known[0], 'found');
  assert.deepEqual(readKept(kept), { version: 1, stereos: [{ serial: SERIAL, ip: '192.0.2.13' }] });
  assert.deepEqual(lines, []);

  const bad = [
    '{',
    JSON.stringify({ version: 2, stereos: [] }),
    JSON.stringify({ version: 1, stereos: [{ serial: SERIAL, ip: 'boat.local' }] }),
    JSON.stringify({ version: 1, stereos: [{ serial: SERIAL, ip: '192.0.2.10' }, { serial: SERIAL, ip: '192.0.2.11' }] }),
    JSON.stringify({ version: 1, stereos: [{ serial: SERIAL, ip: '192.0.2.10' }, { serial: '2222222222', ip: '192.0.2.10' }] }),
    JSON.stringify({ version: 1, stereos: Array.from({ length: 17 }, (_, i) => ({ serial: `S${i}`, ip: `192.0.2.${i + 1}` })) }),
  ];
  for (const text of bad) {
    fs.writeFileSync(kept, text);
    assert.deepEqual(keeping(dir, lines).remembered, [], text);
    assert.equal(fs.existsSync(kept), false, text);
  }
  assert.deepEqual(lines, bad.map(() => `${kept} cannot be used: removed, the stereos looked for on the network`));
});

test('fusion-stereos.json: a stereo\'s zones beside its address once it has told them, and remembered with it; written as they change; what are not zones left out, the address kept', (t) => {
  const dir = tmpdir(t);
  const kept = path.join(dir, STEREOS_FILE);
  const zones = [{ zones: [1, 2], name: 'Saloon + Cockpit' }, { zones: [4], name: 'Bow' }];
  const network = keeping(dir);
  const saved = (...stereos) => {
    network.known = stereos;
    network.told(stereos[0], 'announcement');
    return readKept(kept).stereos;
  };
  assert.deepEqual(saved(stereoAt(SERIAL, '192.0.2.10')), [{ serial: SERIAL, ip: '192.0.2.10' }], 'not told yet');
  assert.deepEqual(saved(stereoAt(SERIAL, '192.0.2.10', zones), stereoAt('2222222222', '192.0.2.11', [])),
    [{ serial: SERIAL, ip: '192.0.2.10', zones }, { serial: '2222222222', ip: '192.0.2.11', zones: [] }]);
  assert.deepEqual(keeping(dir).remembered, [[SERIAL, '192.0.2.10', zones], ['2222222222', '192.0.2.11', []]]);
  const renamed = [zones[0], { zones: [4], name: 'Foredeck' }];
  assert.deepEqual(saved(stereoAt(SERIAL, '192.0.2.10', renamed))[0].zones, renamed);

  const lines = [];
  const bad = [
    'Saloon', {}, null, [null], [{ name: 'Bow' }], [{ zones: [], name: 'Bow' }], [{ zones: [0], name: 'Bow' }], [{ zones: [5], name: 'Bow' }],
    [{ zones: ['4'], name: 'Bow' }], [{ zones: [4] }], [{ zones: [4], name: 4 }], Array.from({ length: 5 }, () => ({ zones: [1], name: 'Saloon' })),
  ];
  for (const wrong of bad) {
    fs.writeFileSync(kept, JSON.stringify({ version: 1, stereos: [{ serial: SERIAL, ip: '192.0.2.10', zones: wrong }] }));
    assert.deepEqual(keeping(dir, lines).remembered, [[SERIAL, '192.0.2.10']], JSON.stringify(wrong));
  }
  assert.deepEqual(lines, []);
});

test('fusion-stereos.json: one that cannot be read left as it is, and logged; a write that fails tried again as a stereo is next heard, by a check too, and logged once; 16 stereos kept at most, as many as it is read with', (t) => {
  const dir = tmpdir(t);
  const kept = path.join(dir, STEREOS_FILE);
  const lines = [];
  fs.mkdirSync(kept); // can be neither read nor written over
  const network = keeping(dir, lines);
  assert.deepEqual(network.remembered, []);
  assert.equal(fs.statSync(kept).isDirectory(), true, 'left as it is');
  network.known = Array.from({ length: 17 }, (_, i) => stereoAt(`S${i}`, `192.0.2.${i + 1}`));
  network.told(network.known[0], 'announcement');
  network.told(network.known[0], 'answered');
  fs.rmdirSync(kept);
  network.told(network.known[0], 'answered');
  assert.deepEqual(readKept(kept), { version: 1, stereos: network.known.slice(0, 16).map(({ serial, ip }) => ({ serial, ip })) });
  assert.deepEqual(lines, [
    `${kept} cannot be read (EISDIR): the stereos looked for on the network`,
    `${kept} cannot be written (EISDIR): after a restart, the stereo would be found only if it answers on the network`,
  ]);
});

/**
 * A controller on a clock the test moves, with a stand-in for its Fusion
 * alarm: `fusion.on`, the stereo an alarm would sound on (soundsOn()), with
 * its own chosenZones() if it is to sound in others than those chosen, and
 * `found(stereo, played, state)`, the one its alarm has found, or none,
 * with the levels it set for the play confirmed, and its state.
 */
function proofRig(t, { dir = tmpdir(t), wall0 = BASE } = {}) {
  const { clock, time } = controlledClock(wall0);
  const lines = [];
  const controller = new StereoController({ app: {}, dataDir: dir, clock, log: (line) => lines.push(line) });
  // Each stereo with its four zones, whichever of them are chosen.
  const stereo = (serial) => ({ serial, limits: [null, null, null, null], chosenZones: (zones) => (zones ? new Set(zones.on) : null) });
  const fusion = { on: null, soundsOn: () => fusion.on && { ...stereo(fusion.on.serial), ...fusion.on }, network: { clock, known: [], remember() {}, watch: () => () => {}, start() {}, stereo } };
  controller._fusionAlarm = () => fusion;
  const found = (stereo, played = [14, 14, 14, 14], state = 'confirmed') => {
    controller._alarm = stereo ? { status: () => ({ state, stereo, played }) } : null;
  };
  controller.start();
  return { controller, fusion, found, time, lines, file: path.join(dir, PROOF_FILE) };
}

const ON_14 = { on: true, volume: 14 };
const THE_STEREO = { serial: SERIAL, name: 'Test Stereo' };

test('the stereo\'s proof: a play it confirmed, kept in fusion-proof.json, 0600, with its serial number, the volume and when; told for that stereo alone, while an alarm would sound on it, at that volume', (t) => {
  const { controller, fusion, found, time, lines, file } = proofRig(t);
  fusion.on = THE_STEREO;
  assert.equal(controller.proof(ON_14), null, 'none yet');
  controller.prove('test', ON_14);
  assert.equal(fs.existsSync(file), false, 'the alarm has found no stereo: none');
  found(THE_STEREO);
  controller.prove('test', ON_14);
  assert.deepEqual(readKept(file), { version: 1, serial: SERIAL, kind: 'test', volume: 14, levels: [14, 14, 14, 14], at: BASE });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  time.advance(90500);
  assert.deepEqual(controller.proof(ON_14), { kind: 'test', ago: 90500 });
  assert.equal(controller.proof({ on: true, volume: 15 }), null, 'another volume');
  assert.equal(controller.proof({ on: false, volume: 14 }), null, 'off');
  fusion.on = { serial: '2222222222', name: 'Other Stereo' };
  assert.equal(controller.proof(ON_14), null, 'another stereo is the one an alarm would sound on');
  fusion.on = null;
  assert.equal(controller.proof(ON_14), null, 'none an alarm would sound on');
  fusion.on = THE_STEREO;
  assert.deepEqual(controller.proof(ON_14), { kind: 'test', ago: 90500 }, 'that stereo again');

  found(THE_STEREO, [20, 20, 20, 20]);
  controller.prove('alarm', { on: true, volume: 20 });
  assert.deepEqual(readKept(file), { version: 1, serial: SERIAL, kind: 'alarm', volume: 20, levels: [20, 20, 20, 20], at: BASE + 90500 });
  assert.deepEqual(controller.proof({ on: true, volume: 20 }), { kind: 'alarm', ago: 0 });
  assert.equal(controller.proof(ON_14), null, 'the last one alone');
  controller.prove('alarm', { on: false, volume: 14 });
  assert.equal(readKept(file).volume, 20, 'none for the stereo off');
  controller.clearProof();
  assert.equal(fs.existsSync(file), false, 'cleared: removed');
  assert.equal(controller.proof({ on: true, volume: 20 }), null);
  assert.deepEqual(lines, []);
});

test('the stereo\'s proof only at the volume its alarm played, in the zones chosen: the levels it set for the play confirmed, as asked, a zone left as it is aside; none for another volume, for other zones, or with no play confirmed', (t) => {
  const { controller, fusion, found, file } = proofRig(t);
  fusion.on = THE_STEREO;
  const proven = (played, state = 'confirmed', settings = ON_14) => {
    controller.clearProof();
    found(THE_STEREO, played, state);
    controller.prove('test', settings);
    return controller.proof(settings);
  };
  assert.deepEqual(proven([14, 14, 14, 14]), { kind: 'test', ago: 0 });
  assert.deepEqual(proven([14, null, 14, null]), { kind: 'test', ago: 0 }, 'zones left as they are');
  assert.equal(proven([20, 20, 20, 20]), null, 'played at 20, the settings 14 since');
  assert.equal(proven([14, 14, 20, 14]), null, 'a zone at another');
  assert.equal(proven([null, null, null, null]), null, 'every zone left as it is');
  assert.equal(proven(null), null, 'no levels set');
  assert.equal(proven([14, 14, 14, 14], 'playing'), null, 'not confirmed');
  assert.equal(proven([14, 0, 14, 0]), null, 'two zones silent, the settings every zone since');
  const some = (...on) => ({ ...ON_14, zones: { serial: SERIAL, on } });
  assert.deepEqual(proven([14, 0, 14, 0], 'confirmed', some(1, 3)), { kind: 'test', ago: 0 }, 'in the zones chosen');
  assert.deepEqual(proven([14, null, 0, 0], 'confirmed', some(1)), { kind: 'test', ago: 0 }, 'a zone left as it is');
  assert.equal(proven([14, 0, 14, 0], 'confirmed', some(1)), null, 'in one more than the settings have since');
  assert.equal(proven([14, 0, 0, 0], 'confirmed', some(1, 3)), null, 'in one fewer');
  assert.equal(proven([14, 14, 14, 14], 'confirmed', some(1, 3)), null, 'in every zone');
  assert.equal(fs.existsSync(file), false);
});

test('the stereo\'s proof told only while an alarm would sound in the zones it played in: not once every zone would, as the one chosen is disabled on the stereo, or none is chosen any more', (t) => {
  const { controller, fusion, found } = proofRig(t);
  const cockpit = { ...ON_14, zones: { serial: SERIAL, on: [2] } };
  fusion.on = THE_STEREO;
  found(THE_STEREO, [0, 14, 0, 0]);
  controller.prove('test', cockpit);
  assert.deepEqual(controller.proof(cockpit), { kind: 'test', ago: 0 });
  assert.equal(controller.proof(ON_14), null, 'none chosen, as on a boat paired anew');
  fusion.on = { ...THE_STEREO, chosenZones: () => null };
  assert.equal(controller.proof(cockpit), null, 'disabled');
  fusion.on = THE_STEREO;
  assert.deepEqual(controller.proof(cockpit), { kind: 'test', ago: 0 }, 'enabled again');
});

test('the stereo\'s proof through a restart: back from fusion-proof.json with its age; one that cannot be used removed and logged; one that cannot be read, or dated later than now, left as it is and unused', (t) => {
  const dir = tmpdir(t);
  const first = proofRig(t, { dir });
  first.found(THE_STEREO);
  first.controller.prove('alarm', ON_14);
  const again = proofRig(t, { dir, wall0: BASE + 90 * 60 * 1000 });
  again.fusion.on = THE_STEREO;
  assert.deepEqual(again.controller.proof(ON_14), { kind: 'alarm', ago: 90 * 60 * 1000 });
  again.time.advance(1000);
  assert.deepEqual(again.controller.proof(ON_14), { kind: 'alarm', ago: 90 * 60 * 1000 + 1000 }, 'counted on');
  assert.deepEqual(again.lines, []);

  const file = again.file;
  const good = { version: 1, serial: SERIAL, kind: 'test', volume: 14, at: BASE - 60000 }; // as 6.1 keeps it, with no levels
  const bad = [
    '{',
    JSON.stringify({ ...good, version: 2 }),
    JSON.stringify({ ...good, serial: 'no serial' }),
    JSON.stringify({ ...good, kind: 'phone' }),
    JSON.stringify({ ...good, volume: 25 }),
    JSON.stringify({ ...good, levels: [14, 14] }),
    JSON.stringify({ ...good, levels: [14, 14, 14, 25] }),
    JSON.stringify({ ...good, at: 'yesterday' }),
  ];
  for (const text of bad) {
    fs.writeFileSync(file, text);
    const later = proofRig(t, { dir });
    later.fusion.on = THE_STEREO;
    assert.equal(later.controller.proof(ON_14), null, text);
    assert.equal(fs.existsSync(file), false, text);
    assert.deepEqual(later.lines, [`${file} cannot be used: removed, no play of the stereo known as confirmed`], text);
  }
  const ahead = { ...good, at: BASE + 1000 };
  fs.writeFileSync(file, JSON.stringify(ahead));
  const behind = proofRig(t, { dir }); // a clock behind, as after a power cut
  behind.fusion.on = THE_STEREO;
  assert.equal(behind.controller.proof(ON_14), null, 'dated later than now: unused');
  assert.deepEqual(readKept(file), ahead, 'kept');
  assert.deepEqual(behind.lines, [`${file} is dated later than now, as by a clock behind: kept, unused until the plugin starts again`]);
  const right = proofRig(t, { dir, wall0: BASE + 61000 });
  right.fusion.on = THE_STEREO;
  assert.deepEqual(right.controller.proof(ON_14), { kind: 'test', ago: 60000 }, 'used once the clock has passed it');
  assert.equal(right.controller.proof({ ...ON_14, zones: { serial: SERIAL, on: [1] } }), null, 'of every zone');

  fs.rmSync(file);
  fs.mkdirSync(file); // can be neither read nor written over
  const unreadable = proofRig(t, { dir });
  assert.equal(fs.statSync(file).isDirectory(), true, 'left as it is');
  unreadable.found(THE_STEREO);
  unreadable.fusion.on = THE_STEREO;
  unreadable.controller.prove('test', ON_14);
  unreadable.controller.prove('test', ON_14);
  assert.deepEqual(unreadable.controller.proof(ON_14), { kind: 'test', ago: 0 }, 'kept all the same, until a restart');
  fs.rmdirSync(file);
  unreadable.controller.prove('test', ON_14);
  assert.equal(readKept(file).kind, 'test', 'written once it can be');
  assert.deepEqual(unreadable.lines, [
    `${file} cannot be read (EISDIR): no play of the stereo known as confirmed`,
    `${file} cannot be written (EISDIR): after a restart, the stereo's last confirmed play would be forgotten`,
  ], 'a write that fails logged once');
});

test('how long ago the stereo an alarm would sound on was last heard: none until it has been since start, then ms since, growing while it is not heard', (t) => {
  const { controller, fusion, time } = proofRig(t);
  assert.equal(controller.heardAgo(), null, 'no stereo');
  fusion.on = { serial: SERIAL, seenAt: null };
  assert.equal(controller.heardAgo(), null, 'one only remembered');
  fusion.on.seenAt = time.mono;
  assert.equal(controller.heardAgo(), 0);
  time.advance(2500);
  assert.equal(controller.heardAgo(), 2500);
  time.advance(10 * 60 * 1000);
  assert.equal(controller.heardAgo(), 602500, 'on past the time it counts as missing');
  fusion.on = { serial: '2222222222', seenAt: time.mono - 40 };
  assert.equal(controller.heardAgo(), 40, 'another stereo an alarm would sound on: its own');
});

test('a test of the stereo confirmed, with the stand-ins: its proof in the state and in fusion-proof.json, kept once the stereo is put back, until the volume changes; stereoAge since the stereo was last heard', async (t) => {
  const dir = tmpdir(t);
  const { w, seconds, phase, fromApp, stereoSettings, controller } = await rig(t, { dir });
  await until(() => controller.heardAgo() !== null, 'the stereo heard');
  const age = w.state().channels.stereoAge;
  assert.ok(Number.isInteger(age) && age >= 0 && age < 5, `stereoAge ${age}`);
  assert.equal(Object.hasOwn(w.state().channels, 'stereoProof'), false, 'none confirmed yet');
  fromApp({ type: 'test', channel: 'stereo' }, { later: () => {} });
  await until(() => phase() === 'audible', 'the test audible');
  seconds(1);
  assert.deepEqual(w.state().channels.stereoProof, { kind: 'test', age: 0 });
  assert.deepEqual(readKept(path.join(dir, PROOF_FILE)).serial, SERIAL);
  seconds(TEST_PLAY_MS / 1000);
  await until(() => phase() === 'idle', 'put back');
  assert.equal(w.state().channels.stereoProof.kind, 'test', 'kept once put back');
  stereoSettings({ volume: 20 });
  assert.equal(Object.hasOwn(w.state().channels, 'stereoProof'), false, 'a new volume');
  assert.equal(fs.existsSync(path.join(dir, PROOF_FILE)), false);
});

test('a test of the stereo whose volume changes as it plays, its levels set: confirmed at the old one, so no proof, in the state or on disk; the next test, played at the new one, its proof', async (t) => {
  const dir = tmpdir(t);
  const { stereo, w, seconds, phase, fromApp, stereoSettings } = await rig(t, {
    dir, stereo: { tickMs: 1000 }, timing: { relevelMs: 300, confirmMs: 10000, stallMs: 5000 },
  });
  stereoSettings({ volume: 20 });
  const answers = [];
  fromApp({ type: 'test', channel: 'stereo' }, { later: (a) => answers.push(a) });
  await until(() => stereo.track.progress >= 1, 'the test playing', 10000);
  seconds(1);
  stereoSettings({ volume: 3 });
  await until(() => phase() === 'audible', 'the test confirmed', 10000);
  seconds(1);
  assert.deepEqual(answers, [{ status: 'applied' }]);
  assert.deepEqual(stereo.volumes, [20, 20, 20, 20], 'played at 20');
  assert.equal(Object.hasOwn(w.state().channels, 'stereoProof'), false);
  assert.equal(fs.existsSync(path.join(dir, PROOF_FILE)), false);

  seconds(TEST_PLAY_MS / 1000);
  await until(() => phase() === 'idle', 'put back', 10000);
  fromApp({ type: 'test', channel: 'stereo' }, { later: (a) => answers.push(a) });
  await until(() => phase() === 'audible', 'the next test confirmed', 10000);
  seconds(1);
  assert.deepEqual(answers.at(-1), { status: 'applied' });
  assert.deepEqual(stereo.volumes, [3, 3, 3, 3]);
  assert.deepEqual(w.state().channels.stereoProof, { kind: 'test', age: 0 });
  assert.equal(readKept(path.join(dir, PROOF_FILE)).volume, 3);
});

test('an alarm raised as a test of the stereo plays out, its volume changed since the test was confirmed: still on the test\'s play, at the old volume, so no proof', async (t) => {
  const dir = tmpdir(t);
  const { stereo, w, seconds, phase, fromApp, stereoSettings } = await rig(t, { dir });
  stereoSettings({ volume: 20 });
  fromApp(DROP);
  seconds(5, at(EQUATOR, 45)); // outside: the drag's dwell under way
  fromApp({ type: 'test', channel: 'stereo' }, { later: () => {} });
  await until(() => phase() === 'audible', 'the test confirmed');
  seconds(1, at(EQUATOR, 45));
  assert.deepEqual(w.state().channels.stereoProof, { kind: 'test', age: 0 });
  stereoSettings({ volume: 3 });
  seconds(8, at(EQUATOR, 45));
  assert.equal(w.judge.state(), 'dragging');
  assert.equal(w.state().channels.stereo, 'sounding');
  assert.deepEqual(stereo.volumes, [20, 20, 20, 20], 'the test\'s play, at 20');
  assert.equal(Object.hasOwn(w.state().channels, 'stereoProof'), false);
  assert.equal(fs.existsSync(path.join(dir, PROOF_FILE)), false);
});

test('an alarm whose volume changes once the stereo confirms it, before the watch finds it sounding: confirmed at the old one, so no proof', async (t) => {
  const dir = tmpdir(t);
  const { stereo, w, drag, phase, seconds, stereoSettings } = await rig(t, { dir });
  stereoSettings({ volume: 20 });
  drag();
  await until(() => phase() === 'audible', 'the alarm confirmed');
  stereoSettings({ volume: 3 });
  seconds(1, at(EQUATOR, 45));
  assert.equal(w.state().channels.stereo, 'sounding');
  assert.deepEqual(stereo.volumes, [20, 20, 20, 20], 'played at 20');
  assert.equal(Object.hasOwn(w.state().channels, 'stereoProof'), false);
  assert.equal(fs.existsSync(path.join(dir, PROOF_FILE)), false);
});
