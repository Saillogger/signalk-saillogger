'use strict';

/*
 * The anchor watch's stereo: the controller that takes the Fusion stereo
 * while an alarm sounds and puts it back once none does, with a watch,
 * against the stand-ins of the Fusion tests: a stereo on the network, its
 * renderer and SSDP. Nothing here reaches beyond 127.0.0.1.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { loopbackOnly, FakeLan, FakeStereo, FakeSsdp, FakeRenderer, BT, AUX, UPNP } = require('./helpers/fusion');

loopbackOnly();

const { StereoController, RESTORE_FILE } = require('../lib/anchor/stereo');
const { TIMING } = require('../lib/fusion/stereo');
const { Watch, TEST_PLAY_MS } = require('../lib/anchor/watch');
const { SILENCE_MS } = require('../lib/anchor/judge');
const { controlledClock, sleep } = require('./helpers/fakes');
const { tmpdir } = require('./helpers/tmp');
const { SELF, EQUATOR, at, n2kFix } = require('./helpers/anchor');

const FAST = {
  findMs: 400, probeMs: 60, statusMs: 300, powerOnMs: 1500, pollMs: 60, wakeMs: 1500, confirmMs: 700, stallMs: 400, retryMs: [40, 40, 80],
  restoreMs: 300, afterPlayMs: 100, relevelMs: 20, unconfirmedMs: 0,
};
const A = 'can0.receiver-a';
const DROP = { type: 'drop', radius: 30, position: { ...EQUATOR } };
const WHO = { member: 'M', name: 'P' };
// The stand-in stereo as it starts.
const BEFORE = { power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] };
const SERIAL = '1234567890';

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

/**
 * The stand-ins, and the controller sounding for a watch whose clock the
 * test moves: `drag()` drops and drags until the alarm is raised.
 */
async function rig(t, { stereo = {}, renderer = {}, dir = null } = {}) {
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
    fusion: { network: { ...lan.networkOptions, controlPort: fake.port }, upnp: ssdp.upnpOptions, timing: FAST },
    stopWaitMs: 4000,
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
  return {
    lan, stereo: fake, renderer: rend, controller, w, lines, file: path.join(dataDir, RESTORE_FILE), seconds, drag, phase, audible, fromApp, silenceAll,
  };
}

test('an alarm sounding: the stereo, in standby, kept as it was before it is turned on, then taken at the volume set on every zone; a silence puts it back', async (t) => {
  const { stereo, renderer, w, drag, phase, file, silenceAll } = await rig(t, { stereo: { power: false }, renderer: { on: false } });
  let keptAtPowerOn = null;
  stereo.drop = (command) => {
    if (command.name === 'setPower' && keptAtPowerOn === null) keptAtPowerOn = readKept(file);
    return false;
  };
  drag();
  await until(() => phase() === 'audible', 'the alarm audible', 10000);
  assert.deepEqual(keptAtPowerOn, { version: 2, serial: SERIAL, ip: '127.0.0.1', before: { power: false, mute: null, source: null, volumes: [null, null, null, null] } });
  assert.deepEqual(readKept(file), { version: 2, serial: SERIAL, ip: '127.0.0.1', before: { ...BEFORE, power: false } }, 'the rest as it reports once on');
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
  const { stereo, w, drag, phase, audible, file, fromApp } = await rig(t);
  const watchId = drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  const kept = fs.readFileSync(file, 'utf8');
  stereo.setPower(false);
  await until(() => powerSent(stereo).length === 1, 'woken');
  await until(() => phase() === 'audible', 'audible again', 10000);
  assert.deepEqual([stereo.power, stereo.volumes], [true, [14, 14, 14, 14]]);
  assert.equal(audible(), 1, 'nothing silenced');
  assert.equal(w.state().anchor.incidents[0].silence, undefined);
  assert.equal(fs.readFileSync(file, 'utf8'), kept, 'what it was before the alarm');

  fromApp({ type: 'weigh', watchId });
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, BEFORE, 'on, as it was');
  assert.deepEqual(powerSent(stereo), ['on']);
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
  const { stereo, w, seconds, drag, phase, file, fromApp, silenceAll } = await rig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  const kept = fs.readFileSync(file, 'utf8');
  const mark = stereo.received.length;
  seconds(61);
  const [dragging, lost] = w.state().anchor.incidents;
  assert.deepEqual([dragging.kind, lost.kind], ['drag', 'position_lost']);
  fromApp({ type: 'silence', incidents: [{ id: dragging.id, sounding: dragging.sounding }] });
  await sleep(300);
  assert.equal(phase(), 'audible', 'the position lost still sounds');
  assert.equal(fs.readFileSync(file, 'utf8'), kept);
  assert.deepEqual(stereo.commands(mark).filter(([name]) => name !== 'requestStatus'), [], 'nothing put back or set meanwhile');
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

/** The stand-in stereo gone from the network: what is sent to it lost, nothing heard from it. */
function gone(stereo, away = true) {
  stereo.hidden = away;
  stereo.stalled = away;
  stereo.drop = away ? () => true : null;
}

test('a stereo that does not answer as the alarm stops: fusion-restore.json kept, and the stereo put back once it answers again', async (t) => {
  const { lan, stereo, drag, phase, file, lines, silenceAll } = await rig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  gone(stereo);
  silenceAll();
  await until(() => phase() === 'idle', 'given up');
  assert.deepEqual(readKept(file), { version: 2, serial: SERIAL, ip: '127.0.0.1', before: BEFORE }, 'kept');
  assert.ok(lines.includes(`stereo ${SERIAL} did not answer as it was put back: it is put back once it answers again`));
  assert.deepEqual([stereo.power, stereo.mute, stereo.source, stereo.volumes], [true, false, UPNP, [14, 14, 14, 14]], 'as the alarm left it');

  gone(stereo, false);
  lan.announce(stereo);
  await until(() => !fs.existsSync(file), 'put back');
  assert.ok(lines.includes(`putting stereo ${SERIAL} back as it was before the alarm`));
  assert.deepEqual(stereo.state, BEFORE);
  assert.equal(phase(), 'idle');
});

test('an alarm while a stereo that did not answer waits to be put back: put back after it as it was before the first', async (t) => {
  const { stereo, seconds, drag, phase, file, lines, fromApp, silenceAll } = await rig(t);
  const watchId = drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  gone(stereo);
  silenceAll();
  await until(() => phase() === 'idle', 'given up');
  assert.ok(fs.existsSync(file));

  gone(stereo, false); // back, though not heard yet
  seconds(SILENCE_MS / 1000, at(EQUATOR, 45));
  await until(() => phase() === 'audible', 'taken again');
  assert.deepEqual(readKept(file).before, BEFORE, 'what the first alarm found');
  assert.ok(lines.includes(`Fusion: before the alarm, as an earlier one found it: ${JSON.stringify(BEFORE)}`));
  fromApp({ type: 'weigh', watchId });
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, BEFORE);
  assert.equal(fs.existsSync(file), false);
});

test('an alarm that finds no stereo while one waits to be put back: fusion-restore.json kept, and the stereo put back once it answers again', async (t) => {
  const { lan, stereo, controller, seconds, drag, phase, file, lines, fromApp, silenceAll } = await rig(t);
  const watchId = drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  gone(stereo);
  silenceAll();
  await until(() => phase() === 'idle', 'given up');

  seconds(SILENCE_MS / 1000, at(EQUATOR, 45));
  await until(() => controller.status().code === 'stereo_missing', 'none found');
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
  const { lan, stereo, drag, phase, file, lines, silenceAll } = await rig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  gone(stereo);
  silenceAll();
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
  const { lan, stereo, seconds, drag, phase, file, lines, fromApp, silenceAll } = await rig(t);
  const watchId = drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  gone(stereo);
  silenceAll();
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
  seconds(SILENCE_MS / 1000, at(EQUATOR, 45));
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
function restarted(t, controller, file) {
  const lines = [];
  const next = new StereoController({
    app: controller.app, dataDir: path.dirname(file), log: (line) => lines.push(line), fusion: controller.fusionOptions, stopWaitMs: 4000,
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

test('the stereo in the state: off as the settings have it; missing once none has answered on the network for about 3 minutes, until one does', async (t) => {
  const lan = await new FakeLan().start();
  const { clock, time } = controlledClock();
  const options = lan.networkOptions;
  const controller = new StereoController({
    app: {}, dataDir: tmpdir(t), clock, fusion: { network: { ...options, timing: { ...options.timing, probeEveryMs: 50 } } },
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
  time.advance(TIMING.missingMs);
  assert.equal(controller.word(), 'stereo_missing', 'silent since');
});

test('the stereo\'s word: starting until it confirms, then sounding; ready once put back; a failure\'s code once unconfirmed', (t) => {
  const controller = new StereoController({ app: {}, dataDir: tmpdir(t) });
  const alarm = { state: 'starting', failures: 0, stereo: null };
  controller._fusionAlarm = () => ({ network: { missing: () => false } });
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
  assert.equal(word({ state: 'retrying', failures: 0, unconfirmed: false }), 'starting');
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
