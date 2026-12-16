'use strict';

/*
 * The anchor watch's stereo: the controller that takes the Fusion stereo
 * while an alarm sounds and puts it back once none does, with a watch,
 * against the stand-ins of the Fusion tests. Nothing here reaches beyond
 * 127.0.0.1.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { loopbackOnly, FusionApp, FakeStereo, FakeSsdp, FakeRenderer, sourcesWith, BT, AUX, UPNP } = require('./helpers/fusion');

loopbackOnly();

const { StereoController, RESTORE_FILE } = require('../lib/anchor/stereo');
const { Watch, TEST_PLAY_MS } = require('../lib/anchor/watch');
const { SILENCE_MS } = require('../lib/anchor/judge');
const { controlledClock, sleep } = require('./helpers/fakes');
const { tmpdir } = require('./helpers/tmp');
const { SELF, EQUATOR, at, n2kFix } = require('./helpers/anchor');

const FAST = { findMs: 400, statusMs: 300, powerOnMs: 1500, pollMs: 60, wakeMs: 1500, confirmMs: 700, stallMs: 400, retryMs: [40, 40, 80], restoreMs: 300, afterPlayMs: 100, relevelMs: 20 };
const A = 'can0.receiver-a';
const DROP = { type: 'drop', radius: 30, position: { ...EQUATOR } };
const WHO = { member: 'M', name: 'P' };
// The stand-in stereo as it starts.
const BEFORE = { power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] };

async function until(predicate, what, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

const powerSent = (app) => app.commands().filter(([id]) => id === 'fusionSetPower').map(([, f]) => (f.power === 1 ? 'on' : 'off'));
const readKept = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/**
 * The stand-ins, and the controller sounding for a watch whose clock the
 * test moves: `drag()` drops and drags until the alarm is raised.
 */
async function rig(t, { stereo = {}, renderer = {}, dir = null } = {}) {
  const app = new FusionApp({ sources: sourcesWith({}) });
  const fake = new FakeStereo(app, stereo);
  const ssdp = await new FakeSsdp().start();
  const rend = await new FakeRenderer({ stereo: fake, ssdp, ...renderer }).start();
  const dataDir = dir || tmpdir(t);
  const lines = [];
  const controller = new StereoController({
    app, dataDir, log: (line) => lines.push(line), fusion: { upnp: ssdp.upnpOptions, timing: FAST }, stopWaitMs: 4000,
  });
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
  t.after(async () => {
    w.stop();
    await controller.stop();
    fake.close();
    await rend.close();
    await ssdp.close();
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
  return {
    app, stereo: fake, renderer: rend, controller, w, lines, file: path.join(dataDir, RESTORE_FILE), seconds, drag, phase, audible, fromApp, silenceAll,
  };
}

test('an alarm sounding: the stereo, in standby, kept as it was before it is turned on, then taken at the volume set on every zone; a silence puts it back', async (t) => {
  const { stereo, renderer, w, drag, phase, file, silenceAll } = await rig(t, { stereo: { power: false }, renderer: { on: false } });
  let keptAtPowerOn = null;
  stereo.drop = (msg) => {
    if (msg.fields.proprietaryId === 28 && keptAtPowerOn === null) keptAtPowerOn = readKept(file);
    return false;
  };
  drag();
  await until(() => phase() === 'audible', 'the alarm audible', 10000);
  assert.deepEqual(keptAtPowerOn, { version: 1, address: 43, before: { power: false, mute: null, source: null, volumes: [null, null, null, null] } });
  assert.deepEqual(readKept(file), { version: 1, address: 43, before: { ...BEFORE, power: false } }, 'the rest as it reports once on');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual([stereo.power, stereo.mute, stereo.source, stereo.volumes], [true, false, UPNP, [14, 14, 14, 14]]);
  assert.equal(renderer.plays()[0].title, 'Anchor Alarm');
  assert.equal(w.state().channels.stereo, 'sounding');

  assert.equal(silenceAll().status, 'applied');
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, { ...BEFORE, power: false });
  assert.equal(fs.existsSync(file), false);
  assert.equal(w.state().channels.stereo, 'ready');
});

test('the stereo put in standby while an alarm sounds: taken again at once, nothing silenced; the weigh puts it back as it was before the alarm', async (t) => {
  const { app, stereo, w, drag, phase, audible, file, fromApp } = await rig(t);
  const watchId = drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  const kept = fs.readFileSync(file, 'utf8');
  stereo.setPower(false);
  await until(() => powerSent(app).length === 1, 'woken');
  await until(() => phase() === 'audible', 'audible again', 10000);
  assert.deepEqual([stereo.power, stereo.volumes], [true, [14, 14, 14, 14]]);
  assert.equal(audible(), 1, 'nothing silenced');
  assert.equal(w.state().anchor.incidents[0].silence, undefined);
  assert.equal(fs.readFileSync(file, 'utf8'), kept, 'what it was before the alarm');

  fromApp({ type: 'weigh', watchId });
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, BEFORE, 'on, as it was');
  assert.deepEqual(powerSent(app), ['on']);
  assert.equal(fs.existsSync(file), false);
});

test('a stereo turned down or muted while an alarm sounds: set up again as the alarm plays again, nothing silenced', async (t) => {
  const { stereo, renderer, w, drag, phase, audible } = await rig(t, { stereo: { trackSeconds: 8 } });
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  const played = renderer.plays().length;
  stereo.volumes[0] = 2;
  stereo.volumes[1] = 0;
  stereo.report('volumes');
  stereo.mute = true;
  stereo.report('mute');
  await until(() => renderer.plays().length > played, 'played again');
  await until(() => phase() === 'audible' && stereo.mute === false && stereo.volumes.every((v) => v === 14), 'set up again');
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

test('incidents that overlap: the stereo taken once, while one is silenced and another raised; put back once they are all quiet', async (t) => {
  const { app, stereo, w, seconds, drag, phase, file, fromApp, silenceAll } = await rig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  const kept = fs.readFileSync(file, 'utf8');
  const mark = app.sent.length;
  seconds(61);
  const [dragging, lost] = w.state().anchor.incidents;
  assert.deepEqual([dragging.kind, lost.kind], ['drag', 'position_lost']);
  fromApp({ type: 'silence', incidents: [{ id: dragging.id, sounding: dragging.sounding }] });
  await sleep(300);
  assert.equal(phase(), 'audible', 'the position lost still sounds');
  assert.equal(fs.readFileSync(file, 'utf8'), kept);
  assert.deepEqual(app.commands(mark).filter(([id]) => id !== 'fusionRequestStatus'), [], 'nothing put back or set meanwhile');
  silenceAll();
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, BEFORE);
  assert.equal(fs.existsSync(file), false);
});

test('a silence that runs out: the stereo taken again, and kept as it is then', async (t) => {
  const { stereo, w, seconds, drag, phase, file, fromApp, silenceAll } = await rig(t);
  const watchId = drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  silenceAll();
  await until(() => phase() === 'idle', 'put back');
  assert.equal(fs.existsSync(file), false);
  stereo.takeOver(AUX, { zone1: 9 });
  const then = stereo.state;
  seconds(SILENCE_MS / 1000, at(EQUATOR, 45));
  assert.equal(w.state().anchor.incidents[0].sounding, 2, 'sounding again');
  await until(() => phase() === 'audible', 'taken again');
  assert.deepEqual(readKept(file).before, then);
  fromApp({ type: 'weigh', watchId });
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, then);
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
  fs.writeFileSync(file, JSON.stringify({ version: 1, address: 43, before: { power: false, mute: true, source: BT, volumes: [6, 3, 0, null] } }));
  const { app, stereo, phase, lines } = await rig(t, { dir, stereo: { source: UPNP, volumes: [14, 14, 14, 14] } });
  assert.ok(lines.some((l) => /putting the stereo at NMEA 2000 address 43 back/.test(l)));
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, { power: false, mute: true, source: BT, volumes: [6, 3, 0, 14] }, 'zone 4 left as it is');
  assert.deepEqual(powerSent(app), ['off']);
  assert.equal(fs.existsSync(file), false);
});

test('fusion-restore.json at start that cannot be used, or for a stereo not there: removed, the stereo left as it is', async (t) => {
  for (const [name, text] of [
    ['unreadable', '{ not json'],
    ['newer', JSON.stringify({ version: 2, address: 43, before: BEFORE })],
    ['not there', JSON.stringify({ version: 1, address: 44, before: BEFORE })],
  ]) {
    const dir = tmpdir(t);
    const file = path.join(dir, RESTORE_FILE);
    fs.writeFileSync(file, text);
    const { app, stereo, phase } = await rig(t, { dir, stereo: { source: AUX } });
    await until(() => phase() === 'idle', name);
    assert.equal(fs.existsSync(file), false, name);
    assert.deepEqual(app.commands().filter(([id]) => id !== 'fusionRequestStatus'), [], name);
    assert.equal(stereo.source, AUX, name);
  }
});

test('the stereo in the state: missing while Signal K lists none and none is heard, off as the settings have it', async (t) => {
  const controller = new StereoController({ app: new FusionApp(), dataDir: tmpdir(t) });
  assert.deepEqual(controller.status(), { canSound: false, why: 'stereo_missing', phase: 'idle' });
  assert.deepEqual(controller.status({ on: false, volume: 14 }), { canSound: false, why: 'off', phase: 'idle' });
  assert.equal(controller.word(), 'stereo_missing');
  assert.equal(controller.word({ on: false, volume: 14 }), 'off');
  await controller.stop();
});

test('the stereo\'s word: starting until it confirms, then sounding; ready once put back; a failure\'s code while it tries again', (t) => {
  const controller = new StereoController({ app: new FusionApp({ sources: sourcesWith({}) }), dataDir: tmpdir(t) });
  const alarm = { state: 'starting', failures: 0, stereo: null };
  controller._fusionAlarm = () => ({ bus: { stereos: [] } });
  const word = (status) => {
    Object.assign(alarm, status);
    controller._alarm = status ? { status: () => alarm } : null;
    return controller.word();
  };
  assert.equal(word(null), 'ready');
  assert.equal(word({ state: 'starting' }), 'starting');
  assert.equal(word({ state: 'playing' }), 'starting');
  assert.equal(word({ state: 'confirmed' }), 'sounding');
  assert.equal(word({ state: 'retrying', failures: 1, stereo: 43 }), 'play_unconfirmed');
  assert.equal(word({ state: 'playing', failures: 2, stereo: null }), 'stereo_missing');
  assert.equal(word({ state: 'retrying', failures: 0 }), 'starting');
  assert.equal(word({ state: 'stopping' }), 'ready', 'putting it back');
  assert.equal(word({ state: 'stopped' }), 'ready');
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
  assert.deepEqual([stereo.source, stereo.volumes], [UPNP, [14, 14, 14, 14]]);
  assert.equal(renderer.plays()[0].title, 'Anchor Alarm');
  assert.ok(fs.existsSync(file));
  seconds(TEST_PLAY_MS / 1000);
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, BEFORE);
  assert.equal(fs.existsSync(file), false);
  assert.equal(w.state().channels.stereo, 'ready');
});
