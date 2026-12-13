'use strict';

/*
 * The anchor watch's stereo: the Fusion alarm's holds, standby and records,
 * and the controller that sounds it for a watch and puts the stereo back,
 * against the stand-ins of the Fusion tests. Nothing here reaches beyond
 * 127.0.0.1.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { loopbackOnly, FusionApp, FakeStereo, FakeSsdp, FakeRenderer, statusMessage, sourcesWith, BT, AUX, UPNP } = require('./helpers/fusion');

loopbackOnly();

const { FusionAlarm, confirms, FLOOR } = require('../lib/fusion/alarm');
const { FusionBus } = require('../lib/fusion/stereo');
const { StereoController, parseRecord, parseFile, levelsFor, settingsStereo, recordStereo, RESTORE_FILE } = require('../lib/anchor/stereo');
const { Watch } = require('../lib/anchor/watch');
const { SILENCE_MS } = require('../lib/anchor/judge');
const { MemoryStateStore } = require('../lib/anchor/store');
const { MemoryLog } = require('../lib/anchor/log');
const { controlledClock, sleep, BASE } = require('./helpers/fakes');
const { tmpdir } = require('./helpers/tmp');
const { SELF, EQUATOR, at, n2kFix } = require('./helpers/anchor');

const FAST = {
  findMs: 400, statusMs: 300, powerOnMs: 1500, pollMs: 60, confirmMs: 700, stallMs: 400, retryMs: [40, 40, 80],
  restoreMs: 300, afterPlayMs: 100, relevelMs: 20, holdMs: 600, settleMs: 100,
};
const CAN_NAME = '00a0c0ffee000001';
const A = 'can0.receiver-a';
const DROP = { command: 'anchor.set', radius: 30, placement: { type: 'position', position: { ...EQUATOR }, kind: 'chart' } };
const APP = { via: 'app', member: 'M', phone: 'P' };
// The stand-in stereo as it starts.
const before = () => ({ power: true, mute: false, source: BT, volumes: [6, 3, 0, 1] });

async function until(predicate, what, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Past the time in which what the stereo reports is taken as the alarm's own doing. */
const settled = () => sleep(FAST.settleMs + 60);

/** A zone turned at the stereo. */
function turn(stereo, zone, level) {
  stereo.volumes[zone] = level;
  stereo.report('volumes');
}

/** Muted or unmuted at the stereo. */
function muteAt(stereo, on) {
  stereo.mute = on;
  stereo.report('mute');
}

const volumesSent = (app, from = 0) => app.commands(from).filter(([id]) => id === 'fusionSetZoneVolume').map(([, f]) => [f.zone, f.volume]);
const levelsSent = (app, from = 0) => app.commands(from).filter(([id]) => id === 'fusionSetMute' || id === 'fusionSetZoneVolume');
const powerSent = (app, from = 0) => app.commands(from).filter(([id]) => id === 'fusionSetPower').map(([, f]) => (f.power === 1 ? 'on' : 'off'));

/** A stereo at address 43, listed with CAN_NAME, its renderer, SSDP, and a FusionAlarm searching only there. */
async function alarmRig(t, { stereo = {}, renderer = {}, timing = {}, timers = null } = {}) {
  const app = new FusionApp({ sources: sourcesWith({ canName: CAN_NAME }) });
  const fake = new FakeStereo(app, stereo);
  const ssdp = await new FakeSsdp().start();
  const rend = await new FakeRenderer({ stereo: fake, ssdp, ...renderer }).start();
  const fusion = new FusionAlarm(app, { upnp: ssdp.upnpOptions, timing: { ...FAST, ...timing }, timers });
  t.after(async () => {
    await fusion.close();
    fake.close();
    await rend.close();
    await ssdp.close();
  });
  return { app, stereo: fake, renderer: rend, fusion };
}

/**
 * The stand-ins, and the controller sounding for a watch whose clock the
 * test moves: `drag()` drops and drags until the alarm is raised. With
 * `start` false, the test starts the controller.
 */
async function watchRig(t, { stereo = {}, renderer = {}, timing = {}, sources = sourcesWith({ canName: CAN_NAME }), dir = null, start = true } = {}) {
  const app = new FusionApp({ sources });
  const fake = new FakeStereo(app, stereo);
  const ssdp = await new FakeSsdp().start();
  const rend = await new FakeRenderer({ stereo: fake, ssdp, ...renderer }).start();
  const dataDir = dir || tmpdir(t);
  const lines = [];
  const controller = new StereoController({
    app, dataDir, log: (line) => lines.push(line), fusion: { upnp: ssdp.upnpOptions, timing: { ...FAST, ...timing } }, stopWaitMs: 4000,
  });
  const { clock, time } = controlledClock();
  let n = 0;
  const w = new Watch({
    app: { selfContext: SELF },
    clock,
    dir: null,
    autoTick: false,
    newId: () => `id${++n}`,
    runId: 'run',
    store: new MemoryStateStore(),
    watchLog: new MemoryLog({ wall: () => clock.wallNow() }),
    stereo: controller,
  });
  t.after(async () => {
    w.stop();
    await controller.stop();
    fake.close();
    await rend.close();
    await ssdp.close();
  });
  if (start) controller.start();
  w.start();
  const second = (position = null) => {
    time.advance(1000);
    if (position) w.onDelta(n2kFix(A, position));
    w.tick();
  };
  const seconds = (count, position) => {
    for (let i = 0; i < count; i++) second(position);
  };
  let sent = 0;
  /** `command` as the app's transport gives it to the watch: with an id, and a drop's deadline a minute on. */
  const fromApp = (command) => w.execute({ id: `app${++sent}`, ...command }, APP, { deadline: clock.monoNow() + 60000 });
  /** A silence from the app of every incident, each named at the count it shows. */
  const silenceAll = () => fromApp({ command: 'anchor.silence', incidents: w.state().incidents.map((i) => ({ id: i.id, sounding: i.sounding })) });
  const drag = () => {
    const { watchId } = fromApp(DROP);
    seconds(13, at(EQUATOR, 45));
    assert.equal(w.judge.state(), 'dragging');
    return watchId;
  };
  const phase = () => controller.status().phase;
  return {
    app, stereo: fake, renderer: rend, controller, w, lines, file: path.join(dataDir, RESTORE_FILE), seconds, drag, phase, fromApp, silenceAll,
  };
}

// Two stereos, each listed with its own CAN NAME and serial number, and each with its renderer.
const FORE = { address: 43, canName: CAN_NAME, serial: '1111', name: 'Fore', udn: 'uuid:00000000-0000-4000-8000-000000000043' };
const AFT = { address: 44, canName: '00a0c0ffee000002', serial: '2222', name: 'Aft', udn: 'uuid:00000000-0000-4000-8000-000000000044' };

/**
 * The stand-ins, and the controller sounding for a stand-in watch with the
 * settings given, whose silence is the stereo's standby: `raise()`,
 * `resound()` and `silence()` set its demand. Only the stereos `listed` are
 * in Signal K's sources.
 */
async function controllerRig(t, {
  units = [FORE], listed = units, stereo = {}, settings = {}, timing = {}, dir = null, retryMs = 60, retryMaxMs = 400, stopWaitMs = 4000,
} = {}) {
  const app = new FusionApp({ sources: sourcesWith(...listed) });
  const ssdp = await new FakeSsdp().start();
  const stereos = [];
  const renderers = [];
  for (const unit of units) {
    const fake = new FakeStereo(app, { address: unit.address, name: unit.name, ...stereo });
    stereos.push(fake);
    renderers.push(await new FakeRenderer({ stereo: fake, ssdp, udn: unit.udn, name: unit.name, serial: unit.serial }).start());
  }
  const dataDir = dir || tmpdir(t);
  const lines = [];
  const controller = new StereoController({
    app, dataDir, log: (line) => lines.push(line), fusion: { upnp: ssdp.upnpOptions, timing: { ...FAST, ...timing } }, stopWaitMs, retryMs, retryMaxMs,
  });
  const silences = [];
  const watch = {
    settings: { stereo: { on: true, stereo: null, zones: null, high: 14, ...settings } },
    execute: (command, actor) => {
      silences.push({ command, actor });
      controller.setDemand({ audible: false });
      return { status: 'applied' };
    },
  };
  controller.attach(watch);
  t.after(async () => {
    await controller.stop();
    for (const fake of stereos) fake.close();
    for (const rend of renderers) await rend.close();
    await ssdp.close();
  });
  controller.start();
  const status = () => controller.status();
  return {
    app, ssdp, stereos, renderers, controller, watch, lines, silences, status, file: path.join(dataDir, RESTORE_FILE),
    raise: () => controller.setDemand({ audible: true }),
    resound: () => controller.setDemand({ audible: true, resound: true }),
    silence: () => controller.setDemand({ audible: false }),
    phase: () => status().phase,
    putBack: () => status().phase === 'idle' && !status().restore.pending,
  };
}

/** The records fusion-restore.json keeps. */
const keptRecords = (file) => parseFile(JSON.parse(fs.readFileSync(file, 'utf8'))).records;

/** What an earlier alarm left to put back, as fusion-restore.json keeps it. */
function leftover({ stereo = {}, was = {}, changed = {}, set = {}, title = 'Anchor Alarm' } = {}) {
  return {
    v: 1,
    stereo: { address: 43, name: 'Test Stereo', canName: null, serial: null, ...stereo },
    renderers: [],
    before: { ...before(), ...was },
    changed: { poweredOn: false, played: true, mute: true, volumes: [0, 1, 2, 3], ...changed },
    set: { power: null, mute: false, source: UPNP, volumes: [14, 14, 14, 14], ...set },
    title,
    at: BASE,
  };
}

// ---- What the controller works out ----

test('levelsFor, settingsStereo and recordStereo: high on the zones chosen and 0 on the others; the stereo by CAN NAME, serial number, unit name or address', () => {
  assert.equal(levelsFor({ zones: null, high: 14 }), 14, 'every zone');
  assert.deepEqual(levelsFor({ zones: [1, 3], high: 10 }), [10, 0, 10, 0]);

  const app = new FusionApp({
    sources: sourcesWith({ address: 43, canName: CAN_NAME }, { address: 44, name: 'Galley' }, { address: 45, serial: '42', name: 'Cockpit' }),
  });
  assert.deepEqual(settingsStereo(app, null), { stereo: null });
  assert.deepEqual(settingsStereo(app, { canName: ` ${CAN_NAME.toUpperCase()} ` }), { stereo: 43 });
  assert.deepEqual(settingsStereo(app, { serial: '42' }), { stereo: 45 });
  assert.deepEqual(settingsStereo(app, { serial: '1234567890' }), { code: 'stereo_ambiguous' });
  assert.deepEqual(settingsStereo(app, { canName: '00a0c0ffee0000ff' }), { code: 'stereo_missing' });
  assert.deepEqual(settingsStereo(app, { name: 'Galley' }), { stereo: 'Galley' });

  const other = new FusionApp({ sources: sourcesWith({ address: 43, serial: '42' }, { address: 44, canName: AFT.canName, serial: '44' }, { address: 45 }, { address: 46 }) });
  const named = (serial) => settingsStereo(other, { canName: CAN_NAME, serial });
  assert.deepStrictEqual(named('42'), { stereo: 43 }, 'the serial number at one address, with no CAN NAME');
  assert.deepStrictEqual(named('44'), { code: 'stereo_missing' }, 'the serial number at one address, with another CAN NAME');
  assert.deepStrictEqual(named('1234567890'), { code: 'stereo_ambiguous' }, 'the serial number at two addresses');
  assert.deepStrictEqual(named('99'), { code: 'stereo_missing' }, 'neither listed');
  other.sourcesTree = sourcesWith({ address: 43, canName: CAN_NAME, serial: '42' }, { address: 44, canName: CAN_NAME, serial: '44' });
  assert.deepStrictEqual(named('42'), { code: 'stereo_ambiguous' }, 'the CAN NAME at two addresses');

  const at50 = (stereo) => ({ stereo: { address: 50, canName: null, serial: null, ...stereo } });
  assert.equal(recordStereo(app, at50({ canName: CAN_NAME })), 43);
  assert.equal(recordStereo(app, at50({ serial: '42' })), 45);
  assert.equal(recordStereo(app, at50({})), 50);
  assert.equal(recordStereo(app, at50({ canName: '00a0c0ffee0000ff' })), null, 'not listed');
});

test('parseRecord: a record checked and copied; anything else refused', () => {
  const record = leftover({ stereo: { canName: CAN_NAME } });
  record.renderers = [{ udn: 'uuid:test', location: 'http://127.0.0.1:1/d.xml' }, { location: 'no udn' }];
  const parsed = parseRecord(JSON.parse(JSON.stringify(record)));
  assert.deepEqual(parsed, { ...record, renderers: [record.renderers[0]] });
  for (const broken of [
    { ...record, v: 2 },
    { ...record, stereo: { address: 254 } },
    { ...record, before: { ...record.before, volumes: [6, 3, 0, 25] } },
    { ...record, set: { ...record.set, volumes: [14, 14] } },
    { ...record, changed: { ...record.changed, volumes: [4] } },
    { ...record, changed: { ...record.changed, mute: 'yes' } },
    { ...record, title: null },
    null,
  ]) {
    assert.equal(parseRecord(broken), null, JSON.stringify(broken));
  }
});

// ---- The alarm's holds ----

test('holds: a zone turned at the stereo is left where turned for holdMs from its latest turn, then set back; the zones not turned stay at the alarm\'s level', async (t) => {
  const { app, stereo, fusion } = await alarmRig(t, { timing: { holdMs: 1000 } });
  const alarm = fusion.sound({ file: 'anchor', volume: 14, holds: true });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  await settled();
  assert.deepEqual(stereo.volumes, [14, 14, 14, 14]);
  const mark = app.sent.length;
  turn(stereo, 1, 5);
  assert.deepEqual(alarm.status().held, { mute: false, zones: [1] });
  await sleep(500);
  const latest = Date.now();
  turn(stereo, 1, 7);
  await sleep(650);
  assert.equal(stereo.volumes[1], 7, 'held past holdMs from the first turn');
  assert.deepEqual(volumesSent(app, mark), [], 'nothing sent meanwhile');
  await until(() => stereo.volumes[1] === 14, 'zone 2 set back');
  assert.ok(Date.now() - latest >= 1000 - 20, 'holdMs from the latest turn');
  assert.deepEqual(volumesSent(app, mark), [[1, 14]], 'zone 2 alone');
  assert.deepEqual(stereo.volumes, [14, 14, 14, 14]);
  assert.deepEqual(alarm.status().held, { mute: false, zones: [] });
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.state, before());
});

test('holds: a zone the alarm raises turned to 0 is set to FLOOR at once and held there; a zone it leaves at 0 turned up is held where turned; both set back after holdMs', async (t) => {
  const { app, stereo, fusion } = await alarmRig(t, { timing: { holdMs: 1000 } });
  const alarm = fusion.sound({ file: 'anchor', volume: [14, 14, 0, 14], holds: true });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  await settled();
  assert.deepEqual(stereo.volumes, [14, 14, 0, 14]);
  const mark = app.sent.length;
  turn(stereo, 0, 0);
  turn(stereo, 2, 4);
  await until(() => stereo.volumes[0] === FLOOR, 'zone 1 at the floor');
  assert.equal(FLOOR, 1);
  await settled();
  assert.deepEqual(volumesSent(app, mark), [[0, 1]], 'zone 1 at once, zone 3 left where turned');
  assert.deepEqual(stereo.volumes, [1, 14, 4, 14]);
  assert.deepEqual(alarm.status().held.zones, [0, 2]);
  await until(() => stereo.volumes[0] === 14 && stereo.volumes[2] === 0, 'both set back', 4000);
  assert.deepEqual(volumesSent(app, mark).slice(1).sort(), [[0, 14], [2, 0]]);
  await alarm.stop();
  assert.deepEqual(stereo.state, before());
});

test('holds: the alarm played again as its sound ends, or taken back from another source, leaves a held zone at its level', async (t) => {
  const { app, stereo, renderer, fusion } = await alarmRig(t, { timing: { holdMs: 4000 } });
  const alarm = fusion.sound({ file: 'anchor', volume: 14, holds: true });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  await settled();
  const mark = app.sent.length;
  turn(stereo, 1, 4);

  let played = renderer.plays().length;
  stereo.endTrack();
  await until(() => renderer.plays().length > played && alarm.state === 'confirmed', 'played again');
  assert.deepEqual(stereo.volumes, [14, 4, 14, 14]);

  // Taken back from Aux, the stereo setting zone 2 to another level as it switches to UPnP.
  played = renderer.plays().length;
  stereo.onUpnp = (s) => turn(s, 1, 9);
  stereo.takeOver(AUX);
  await until(() => renderer.plays().length > played && alarm.state === 'confirmed', 'taken back');
  await settled();
  assert.deepEqual(stereo.volumes, [14, 4, 14, 14], 'zone 2 at its held level again');
  assert.deepEqual(volumesSent(app, mark).filter(([zone]) => zone === 1), [[1, 4]], 'never at the alarm\'s level');
  assert.deepEqual(alarm.status().held.zones, [1]);
  await alarm.stop();
  assert.deepEqual(stereo.state, before());
});

test('holds: muted at the stereo, the alarm is left muted for holdMs from the latest mute, played again muted, nothing sent that would unmute it; then unmuted; unmuted at the stereo, the hold is over', async (t) => {
  const { app, stereo, renderer, fusion } = await alarmRig(t, { timing: { holdMs: 2500 } });
  const alarm = fusion.sound({ file: 'anchor', volume: 14, holds: true });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  await settled();
  const mark = app.sent.length;
  const muted = Date.now();
  muteAt(stereo, true);
  assert.deepEqual(alarm.status().held, { mute: true, zones: [] });
  assert.equal(alarm.status().muted, true);
  const played = renderer.plays().length;
  stereo.endTrack();
  await until(() => renderer.plays().length > played && alarm.state === 'confirmed', 'played again, muted');
  assert.equal(stereo.mute, true);
  assert.deepEqual(levelsSent(app, mark), [], 'no mute or volume sent');
  await until(() => stereo.mute === false, 'unmuted', 5000);
  assert.ok(Date.now() - muted >= 2500 - 20, 'holdMs after the mute');
  assert.deepEqual(levelsSent(app, mark)[0], ['fusionSetMute', { command: 2 }]);
  assert.equal(alarm.status().held.mute, false);

  await settled();
  muteAt(stereo, true);
  assert.equal(alarm.status().held.mute, true);
  const again = app.sent.length;
  muteAt(stereo, false);
  assert.equal(alarm.status().held.mute, false, 'over at once');
  assert.ok(!levelsSent(app, again).some(([id]) => id === 'fusionSetMute'), 'no mute sent');
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.state, before());
});

// ---- Standby ----

test('standby before the alarm is confirmed: the stereo lost, and woken; onStandby not asked', async (t) => {
  const { app, stereo, renderer, fusion } = await alarmRig(t, { renderer: { delays: { SetAVTransportURI: 500 } } });
  let asked = 0;
  const alarm = fusion.sound({
    file: 'anchor',
    volume: 14,
    holds: true,
    onStandby: () => {
      asked += 1;
      return true;
    },
  });
  await until(() => renderer.actions.some((a) => a.action === 'SetAVTransportURI'), 'the renderer given the sound');
  stereo.setPower(false);
  renderer.delays = {};
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed', 10000);
  assert.equal(asked, 0);
  assert.deepEqual(powerSent(app), ['on']);
  const final = await alarm.stop();
  assert.equal(final.restored, true);
  assert.deepEqual(stereo.state, before(), 'on, as it was');
});

test('standby once the alarm is confirmed: onStandby asked once; not silenced, the stereo woken, and stopped while it turns on, turned off as it was rather than left for later', async (t) => {
  const { app, stereo, fusion } = await alarmRig(t, { stereo: { power: false }, renderer: { on: false } });
  let asked = 0;
  const alarm = fusion.sound({
    file: 'anchor',
    volume: 14,
    holds: true,
    onStandby: () => {
      asked += 1;
      return false;
    },
  });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed', 10000);
  assert.deepEqual(powerSent(app), ['on']);
  // The command that wakes it is lost: the stereo goes on reporting standby.
  stereo.drop = (msg) => msg.fields.proprietaryId === 28 && msg.fields.power === 1;
  stereo.setPower(false);
  await until(() => powerSent(app).length === 2, 'woken');
  assert.equal(asked, 1);
  await sleep(300);
  assert.equal(asked, 1, 'asked once');
  const final = await alarm.stop();
  assert.deepEqual(final.pending, [], 'nothing left for when it is on');
  assert.deepEqual(powerSent(app), ['on', 'on', 'off']);
  assert.equal(stereo.power, false);
});

// ---- What to put back ----

test('onRecord: what to put back, given before the first power-on, the first sound given to the renderer and the first levels', async (t) => {
  const { app, renderer, fusion } = await alarmRig(t, { stereo: { power: false }, renderer: { on: false } });
  const given = [];
  const alarm = fusion.sound({
    file: 'anchor',
    volume: [14, 14, 0, null],
    holds: true,
    onRecord: (record) => given.push({ record, sent: app.sent.length, actions: renderer.actions.length }),
  });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed', 10000);
  assert.equal(given.length, 3);
  const [power, play, levels] = given;
  assert.equal(power.sent, app.sent.findIndex((m) => m.fields.proprietaryId === 28), 'before the power-on');
  assert.deepEqual(power.record.stereo, { address: 43, name: 'Test Stereo', canName: CAN_NAME, serial: '1234567890' });
  assert.deepEqual(power.record.changed, { poweredOn: true, played: false, mute: false, volumes: [] });
  assert.equal(power.record.before.power, false);
  assert.equal(power.record.set.power, true);

  assert.equal(play.actions, renderer.actions.findIndex((a) => a.action === 'SetAVTransportURI'), 'before the sound is given');
  assert.equal(play.record.changed.played, true);
  assert.deepEqual(play.record.renderers.map((r) => r.udn), [renderer.udn]);
  assert.equal(play.record.set.source, UPNP);

  assert.equal(levels.sent, app.sent.findIndex((m) => [17, 24].includes(m.fields.proprietaryId)), 'before the first level');
  assert.deepEqual(levels.record.changed, { poweredOn: true, played: true, mute: true, volumes: [0, 1, 2] });
  assert.deepEqual(levels.record.before, { ...before(), power: false });
  assert.deepEqual(levels.record.set, { power: true, mute: false, source: UPNP, volumes: [14, 14, 0, null] });
  assert.equal(levels.record.title, 'Anchor Alarm');
  assert.ok(parseRecord(levels.record), 'as fusion-restore.json takes it');
  await alarm.stop();
});

// ---- The controller, with a watch ----

test('standby at the stereo once the alarm plays: every alarm silenced, by the stereo, and the stereo left in standby; the silence over, woken and sounding again; the weigh puts it back as it was before the alarm', async (t) => {
  const { app, stereo, controller, w, seconds, drag, phase, file, fromApp } = await watchRig(t);
  const watchId = drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  assert.deepEqual(stereo.volumes, [14, 14, 14, 14]);
  assert.equal(w.state().channels.stereo.phase, 'audible');

  stereo.setPower(false);
  await until(() => phase() === 'idle' && controller.status().restore.pending, 'left in standby');
  assert.deepEqual(w.state().incidents[0].silenced.by, { via: 'stereo', name: 'Test Stereo' });
  assert.deepEqual(powerSent(app), [], 'neither woken nor turned off');
  assert.equal(controller.status().code, 'restore_pending');
  const [kept] = keptRecords(file);
  assert.deepEqual(kept.before, before(), 'as it was before the alarm');
  assert.deepEqual(kept.changed, { poweredOn: false, played: true, mute: true, volumes: [0, 1, 2, 3] });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  await sleep(300);
  assert.equal(stereo.power, false, 'still in standby');

  seconds(SILENCE_MS / 1000, at(EQUATOR, 45));
  assert.equal(w.state().incidents[0].sounding, 2, 'sounding again');
  await until(() => phase() === 'audible', 'woken and audible', 10000);
  assert.deepEqual(powerSent(app), ['on']);
  assert.deepEqual(stereo.volumes, [14, 14, 14, 14]);

  fromApp({ command: 'anchor.raise', watchId });
  await until(() => phase() === 'idle' && !controller.status().restore.pending, 'put back');
  assert.deepEqual(stereo.state, before(), 'on, as it was');
  assert.deepEqual(powerSent(app), ['on']);
  assert.equal(fs.existsSync(file), false);
});

test('a silence from the app: the stereo stops and is put back as it was, nothing kept', async (t) => {
  const { stereo, renderer, controller, w, drag, phase, file, silenceAll } = await watchRig(t, { stereo: { mute: true, volumes: [5, 0, 2, 9], source: AUX } });
  const was = stereo.state;
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  assert.ok(fs.existsSync(file), 'what to put back kept while it sounds');
  assert.equal(silenceAll().status, 'applied');
  await until(() => phase() === 'idle', 'stopped');
  assert.deepEqual(stereo.state, was);
  assert.equal(renderer.actions.at(-1).action, 'Stop');
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(controller.status().restore, { pending: false });
});

test('a zone turned down at the stereo silences nothing; the stereo on again after a standby silence: put back as it was before the alarm, but for what was changed at the stereo since', async (t) => {
  const { app, stereo, controller, w, drag, phase, file, lines } = await watchRig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  await settled();
  turn(stereo, 0, 0);
  turn(stereo, 1, 4);
  await settled();
  assert.equal(w.state().incidents[0].silenced, undefined, 'not silenced');
  assert.equal(phase(), 'audible');
  assert.deepEqual(stereo.volumes, [1, 4, 14, 14]);
  turn(stereo, 0, 14);
  stereo.setPower(false);
  await until(() => phase() === 'idle' && controller.status().restore.pending, 'left in standby');
  assert.deepEqual(keptRecords(file)[0].set.volumes, [14, 4, 14, 14], 'as the stereo was left');

  // Zone 3 set at the stereo before it is put back.
  stereo.volumes[2] = 9;
  const mark = app.sent.length;
  stereo.setPower(true);
  await until(() => !controller.status().restore.pending, 'put back');
  assert.deepEqual(stereo.state, { power: true, mute: false, source: BT, volumes: [6, 3, 9, 1] });
  assert.ok(!volumesSent(app, mark).some(([zone]) => zone === 2), 'zone 3 left as it is');
  assert.ok(lines.some((l) => /left as they are: zone 3 volume/.test(l)));
  assert.deepEqual(powerSent(app), [], 'its power as the crew set it');
  assert.equal(fs.existsSync(file), false);
});

test('incidents that overlap: the alarm sounded once, from one snapshot, while one is silenced and another raised; put back once they are all quiet', async (t) => {
  const { app, stereo, controller, w, seconds, drag, phase, fromApp, silenceAll } = await watchRig(t);
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  const since = controller.status().soundingSince;
  const mark = app.sent.length;
  seconds(61);
  const [dragging, lost] = w.state().incidents;
  assert.deepEqual([dragging.kind, lost.kind], ['drag', 'position_lost']);
  fromApp({ command: 'anchor.silence', incidents: [{ id: dragging.id, sounding: dragging.sounding }] });
  await sleep(300);
  assert.equal(phase(), 'audible', 'the position lost still sounds');
  assert.equal(controller.status().soundingSince, since, 'the same alarm');
  assert.ok(!app.commands(mark).some(([id]) => id === 'fusionSetSource'), 'nothing put back meanwhile');
  silenceAll();
  await until(() => phase() === 'idle', 'stopped');
  assert.deepEqual(stereo.state, before());
});

test('the stereo settings as the alarm starts: high on the zones chosen, 0 on the others; changed while it sounds, for the next alarm', async (t) => {
  const { stereo, controller, w, seconds, drag, phase, fromApp, silenceAll } = await watchRig(t);
  assert.equal(fromApp({ command: 'boat.settings', settings: { stereo: { zones: [1, 3], high: 10 } } }).status, 'applied');
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  assert.deepEqual(stereo.volumes, [10, 0, 10, 0]);
  assert.deepEqual(controller.status().zones, [1, 3]);

  fromApp({ command: 'boat.settings', settings: { stereo: { on: false, high: 20 } } });
  seconds(61);
  assert.equal(w.state().incidents[1].kind, 'position_lost', 'another alarm raised meanwhile');
  await sleep(300);
  assert.equal(phase(), 'audible', 'still sounding');
  assert.deepEqual(stereo.volumes, [10, 0, 10, 0], 'as it started');
  assert.deepEqual([controller.status().canSound, controller.status().why], [false, 'alarm_off']);
  silenceAll();
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, before());

  seconds(SILENCE_MS / 1000, at(EQUATOR, 45));
  assert.equal(w.state().incidents[0].sounding, 2, 'sounding again');
  await sleep(300);
  assert.equal(phase(), 'idle', 'not on the stereo');
  assert.deepEqual(stereo.state, before());
});

test('fusion-restore.json that cannot be written: the alarm sounds and the stereo is put back all the same, the state saying so meanwhile', async (t) => {
  const { stereo, controller, w, drag, phase, lines, silenceAll } = await watchRig(t, { dir: path.join(tmpdir(t), 'missing') });
  drag();
  await until(() => phase() === 'audible', 'the alarm audible');
  assert.equal(controller.status().code, 'storage_unavailable');
  assert.equal(lines.filter((l) => /cannot be written/.test(l)).length, 1, 'logged once');
  silenceAll();
  await until(() => phase() === 'idle', 'put back');
  assert.deepEqual(stereo.state, before());
  assert.equal(controller.status().code, undefined);
});

// ---- What an earlier run left ----

test('at start, what an earlier run left: put back on the stereo with its CAN NAME, at the address it has now; a zone turned since left as it is; standby again last', async (t) => {
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, RESTORE_FILE), JSON.stringify(leftover({
    stereo: { canName: CAN_NAME }, was: { power: false, mute: true }, changed: { poweredOn: true }, set: { power: true },
  })));
  const { app, stereo, controller, file, lines } = await watchRig(t, {
    dir, sources: sourcesWith({ address: 44, canName: CAN_NAME }), stereo: { address: 44, source: UPNP, volumes: [14, 7, 14, 14] },
  });
  assert.ok(lines.some((l) => /to be put back after an earlier alarm/.test(l)));
  await until(() => !controller.status().restore.pending, 'put back');
  assert.deepEqual(stereo.state, { power: false, mute: true, source: BT, volumes: [6, 7, 0, 1] });
  assert.ok(!volumesSent(app).some(([zone]) => zone === 1), 'zone 2 left as it is');
  assert.deepEqual(powerSent(app), ['off']);
  assert.equal(fs.existsSync(file), false);
});

test('at start, what an earlier run left on a stereo Signal K does not list: kept, and put back once it is listed and on', async (t) => {
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, RESTORE_FILE), JSON.stringify(leftover({ stereo: { canName: CAN_NAME } })));
  const { app, stereo, controller, file } = await watchRig(t, {
    dir, sources: sourcesWith(), stereo: { power: false, source: UPNP, volumes: [14, 14, 14, 14] },
  });
  assert.equal(controller.status().code, 'restore_pending');
  await sleep(200);
  assert.ok(fs.existsSync(file), 'kept');
  assert.deepEqual(app.commands(), [], 'nothing sent');

  app.sourcesTree = sourcesWith({ canName: CAN_NAME });
  stereo.setPower(true);
  await until(() => !controller.status().restore.pending, 'put back');
  assert.deepEqual(stereo.state, before());
  assert.equal(fs.existsSync(file), false);
  assert.equal(controller.status().code, undefined);
});

test('fusion-restore.json at start: one from a newer version left as it is; one that cannot be used, with nothing left to put back, or only for stereos known by their address alone, removed', async (t) => {
  const cases = [
    ['newer', JSON.stringify({ v: 2, anything: true }), true, /newer version of the plugin: left as it is/],
    ['unreadable', '{ not json', false, /cannot be used: removed/],
    ['broken', JSON.stringify({ ...leftover(), title: 7 }), false, /cannot be used: removed/],
    ['nothing left', JSON.stringify(leftover({ changed: { played: false, mute: false, volumes: [] } })), false, null],
    ['address alone', JSON.stringify({ v: 1, records: [leftover(), leftover({ stereo: { address: 44 } })] }), false, /2 record\(s\) of stereos known by their address alone, left out/],
  ];
  for (const [name, text, kept, line] of cases) {
    const dir = tmpdir(t);
    const file = path.join(dir, RESTORE_FILE);
    fs.writeFileSync(file, text);
    const lines = [];
    const controller = new StereoController({ app: new FusionApp({ sources: sourcesWith({}) }), dataDir: dir, log: (l) => lines.push(l) });
    controller.start();
    assert.equal(controller.status().restore.pending, false, name);
    assert.equal(fs.existsSync(file), kept, name);
    if (line) assert.ok(lines.some((l) => line.test(l)), name);
    else assert.deepEqual(lines, [], name);
    await controller.stop();
  }
});

// ---- Confirming the alarm ----

test('confirms: not with the stereo reported off; with `raised`, only once a zone the alarm raises reports above 0 since evidence.levelsSince, else evidence.since', () => {
  let now = 0;
  const bus = new FusionBus({ app: new FusionApp(), clock: { monoNow: () => now } });
  const feed = (kind, fields) => bus.handle(statusMessage(kind, fields));
  feed('power', { state: 'On' });
  feed('mute', { mute: 'Mute Off' });
  feed('source', { sourceId: UPNP, currentSourceId: UPNP, sourceType: 18, source: 'UPnP' });
  feed('volumes', { zone1: 14, zone2: 0, zone3: 0, zone4: 0 });
  const stereo = bus.stereo(43);
  now = 10;
  const evidence = { since: 10, titles: new Map([[UPNP, 'Anchor Alarm']]), samples: [{ sourceId: UPNP, value: 0 }, { sourceId: UPNP, value: 2 }] };
  const levels = [14, 0, 0, 0];
  assert.equal(confirms(stereo, 'Anchor Alarm', evidence, levels), true);
  assert.equal(confirms(stereo, 'Anchor Alarm', evidence, levels, { raised: true }), false, 'zone 1 reported before');
  feed('volumes', { zone1: 14, zone2: 0, zone3: 0, zone4: 0 });
  assert.equal(confirms(stereo, 'Anchor Alarm', evidence, levels, { raised: true }), true);
  assert.equal(confirms(stereo, 'Anchor Alarm', evidence, [0, 14, 0, 0], { raised: true }), false, 'the zone raised at 0');
  assert.equal(confirms(stereo, 'Anchor Alarm', evidence, [0, 0, 0, 0], { raised: true }), false, 'no zone raised');
  now = 20;
  const switched = { ...evidence, levelsSince: 20 };
  assert.equal(confirms(stereo, 'Anchor Alarm', switched, levels, { raised: true }), false, 'zone 1 reported before evidence.levelsSince');
  feed('volumes', { zone1: 14, zone2: 0, zone3: 0, zone4: 0 });
  assert.equal(confirms(stereo, 'Anchor Alarm', switched, levels, { raised: true }), true);
  feed('power', { state: 'Off' });
  assert.equal(confirms(stereo, 'Anchor Alarm', evidence, levels, { raised: true }), false, 'reported off');
});

// ---- Starting, and trying again ----

test('a stereo the settings name that Signal K does not list yet: tried again until it is, then sounding; nothing tried once silenced', async (t) => {
  const r = await controllerRig(t, { listed: [], settings: { stereo: { canName: CAN_NAME } } });
  r.raise();
  assert.equal(r.phase(), 'retrying');
  assert.equal(r.status().code, 'stereo_missing');
  await sleep(250);
  assert.deepEqual(r.app.sent, [], 'nothing sent meanwhile');

  r.app.sourcesTree = sourcesWith(FORE);
  await until(() => r.phase() === 'audible', 'audible once listed');
  assert.deepEqual(r.status().stereo, { address: 43, name: 'Fore' });
  r.silence();
  await until(r.putBack, 'put back');

  r.app.sourcesTree = sourcesWith();
  r.raise();
  await sleep(100);
  r.silence();
  assert.equal(r.phase(), 'idle');
  const mark = r.app.sent.length;
  r.app.sourcesTree = sourcesWith(FORE);
  await sleep(300);
  assert.deepEqual(r.app.commands(mark), [], 'nothing once silenced');
  assert.equal(r.phase(), 'idle');
});

test('an alarm that cannot start, with another sounding on the server: tried again until it can', async (t) => {
  const r = await controllerRig(t);
  const other = new FusionAlarm(r.app, { upnp: r.ssdp.upnpOptions, timing: FAST });
  const busy = other.sound({ file: 'anchor', stereo: 99 });
  r.raise();
  assert.equal(r.phase(), 'retrying');
  assert.equal(r.status().code, 'play_unconfirmed');
  await sleep(200);
  assert.equal(r.renderers[0].plays().length, 0);
  await busy.stop();
  await other.close();
  await until(() => r.phase() === 'audible', 'audible once it can start');
  r.silence();
  await until(r.putBack, 'put back');
  assert.deepEqual(r.stereos[0].state, before());
});

test('what an earlier run left on a stereo that reports before Signal K lists it, and stays on: put back as soon as it is listed and reports', async (t) => {
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, RESTORE_FILE), JSON.stringify(leftover({ stereo: { canName: CAN_NAME } })));
  const r = await controllerRig(t, { dir, listed: [], stereo: { source: UPNP, volumes: [14, 14, 14, 14] }, retryMs: 10000, retryMaxMs: 10000 });
  assert.equal(r.status().code, 'restore_pending');
  r.stereos[0].report('power');
  await sleep(150);
  assert.deepEqual(r.app.commands(), [], 'nothing sent while not listed');
  r.app.sourcesTree = sourcesWith(FORE);
  r.stereos[0].report('power');
  await until(r.putBack, 'put back');
  assert.deepEqual(r.stereos[0].state, before());
  assert.equal(fs.existsSync(r.file), false);
});

// ---- Zones ----

test('no zone chosen can sound, limited to 0: every zone reported at high instead, the state saying so', async (t) => {
  const r = await controllerRig(t, { settings: { zones: [4] }, stereo: { limits: [24, 24, 24, 0], volumes: [6, 3, 0, 0] } });
  r.raise();
  await until(() => r.phase() === 'audible', 'audible');
  assert.deepEqual(r.stereos[0].volumes, [14, 14, 14, 0]);
  assert.equal(r.status().code, 'zone_unverified');
  assert.deepEqual(r.status().zones, [1, 2, 3]);
  r.silence();
  await until(r.putBack, 'put back');
  assert.deepEqual(r.stereos[0].state, { ...before(), volumes: [6, 3, 0, 0] });
  assert.deepEqual(r.status().zones, [4], 'the zones chosen, once it is over');
});

test('no zone chosen reported by the stereo: every zone it reports at high', async (t) => {
  const r = await controllerRig(t, { settings: { zones: [4] } });
  for (const field of ['zone2', 'zone3', 'zone4']) r.stereos[0].omit.add(field);
  r.raise();
  await until(() => r.phase() === 'audible', 'audible');
  assert.deepEqual(r.stereos[0].volumes, [14, 3, 0, 1]);
  assert.ok(volumesSent(r.app).every(([zone, level]) => zone === 0 && level === 14), 'zone 1 alone');
  assert.equal(r.status().code, 'zone_unverified');
  assert.deepEqual(r.status().zones, [1]);
});

test('no zone of the stereo can sound: nothing played, the state saying so', async (t) => {
  const r = await controllerRig(t, { stereo: { limits: [0, 0, 0, 0] } });
  r.raise();
  await until(() => r.status().code === 'zone_unverified', 'the zones refused');
  await sleep(300);
  assert.equal(r.phase(), 'retrying');
  assert.equal(r.renderers[0].actions.length, 0, 'nothing played');
  assert.deepEqual(volumesSent(r.app), []);
});

test('the alarm audible only once a zone it raises reports above 0', async (t) => {
  const r = await controllerRig(t, { settings: { zones: [3] } });
  const [stereo] = r.stereos;
  stereo.drop = (msg) => msg.id === 'fusionSetZoneVolume' && msg.fields.zone === 2;
  r.raise();
  await until(() => r.status().code === 'play_unconfirmed', 'not confirmed');
  assert.notEqual(r.phase(), 'audible');
  assert.equal(stereo.volumes[2], 0);
  stereo.drop = null;
  await until(() => r.phase() === 'audible', 'audible once zone 3 is up', 10000);
  assert.equal(stereo.volumes[2], 14);
});

// ---- Stereos, and what is left of each ----

test('another stereo chosen for the next alarm: played on that stereo\'s renderer', async (t) => {
  const r = await controllerRig(t, { units: [FORE, AFT], settings: { stereo: { serial: FORE.serial } } });
  r.raise();
  await until(() => r.phase() === 'audible', 'audible on the first');
  r.silence();
  await until(r.putBack, 'put back');
  const plays = r.renderers[0].plays().length;
  r.watch.settings.stereo.stereo = { serial: AFT.serial };
  r.raise();
  await until(() => r.phase() === 'audible', 'audible on the second');
  assert.deepEqual(r.status().stereo, { address: 44, name: 'Aft' });
  assert.equal(r.renderers[0].plays().length, plays, 'nothing more on the first');
  assert.ok(r.renderers[1].plays().length > 0);
  assert.deepEqual(r.stereos[1].volumes, [14, 14, 14, 14]);
  assert.deepEqual(r.stereos[0].state, before());
});

test('what is left for a stereo Signal K no longer lists, with another at its address: kept apart, and the alarm sounds on the one chosen from its own state', async (t) => {
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, RESTORE_FILE), JSON.stringify(leftover({ stereo: { canName: CAN_NAME } })));
  const other = { ...AFT, address: 43 };
  const r = await controllerRig(t, { dir, units: [other], settings: { stereo: { canName: AFT.canName } }, stereo: { volumes: [1, 2, 3, 4] } });
  assert.equal(r.status().code, 'restore_pending');
  r.raise();
  await until(() => r.phase() === 'audible', 'audible');
  r.silence();
  await until(() => r.phase() === 'idle' && r.stereos[0].source === BT, 'stopped');
  assert.deepEqual(r.stereos[0].state, { power: true, mute: false, source: BT, volumes: [1, 2, 3, 4] });
  assert.deepEqual(keptRecords(r.file).map((k) => k.stereo.canName), [CAN_NAME], 'the other stereo\'s record kept');
  assert.equal(r.status().code, 'restore_pending');
});

test('another stereo chosen while the first is left in standby by a silence: the alarm sounds on the one chosen; the first, on again meanwhile, put back once the alarm is over', async (t) => {
  const r = await controllerRig(t, { units: [FORE, AFT], settings: { stereo: { serial: FORE.serial } } });
  r.raise();
  await until(() => r.phase() === 'audible', 'audible on the first');
  r.stereos[0].setPower(false);
  await until(() => r.phase() === 'idle' && r.status().restore.pending, 'left in standby');
  assert.equal(r.silences.length, 1);
  r.watch.settings.stereo.stereo = { serial: AFT.serial };
  r.raise();
  await until(() => r.phase() === 'audible', 'audible on the second');
  assert.deepEqual(r.status().stereo, { address: 44, name: 'Aft' });
  assert.equal(r.stereos[0].power, false, 'the first left in standby');
  assert.equal(r.renderers[0].plays().length, 1);
  assert.equal(keptRecords(r.file).length, 2);
  r.stereos[0].setPower(true);
  await sleep(300);
  assert.equal(r.stereos[0].source, UPNP, 'the first left as it is while the alarm sounds');
  r.silence();
  await until(r.putBack, 'both put back');
  assert.deepEqual([r.stereos[0].state, r.stereos[1].state], [before(), before()]);
  assert.equal(fs.existsSync(r.file), false);
});

// ---- Holds, again ----

test('holds: a zone turned to 0 again just after the alarm set it to FLOOR is set to FLOOR again, held from the latest turn', async (t) => {
  const { app, stereo, fusion } = await alarmRig(t, { timing: { holdMs: 1000, settleMs: 400 } });
  const alarm = fusion.sound({ file: 'anchor', volume: [14, 0, 0, 0], holds: true });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  await sleep(460);
  const mark = app.sent.length;
  turn(stereo, 0, 0);
  await until(() => stereo.volumes[0] === FLOOR, 'at the floor');
  const latest = Date.now();
  turn(stereo, 0, 0);
  await until(() => stereo.volumes[0] === FLOOR, 'at the floor again');
  assert.deepEqual(volumesSent(app, mark), [[0, FLOOR], [0, FLOOR]]);
  await until(() => stereo.volumes[0] === 14, 'set back', 3000);
  assert.ok(Date.now() - latest >= 1000 - 20, 'holdMs from the latest turn');
  await alarm.stop();
});

test('holds: a hold whose command throws as it ends: nothing escapes the timer', async (t) => {
  const HOLD = 777;
  const ends = [];
  const timers = {
    setTimeout: (fn, ms) => (ms === HOLD ? (ends.push(fn), { hold: true }) : setTimeout(fn, ms)),
    clearTimeout: (timer) => (timer && timer.hold ? undefined : clearTimeout(timer)),
  };
  const { app, stereo, fusion } = await alarmRig(t, { timing: { holdMs: HOLD }, timers });
  const alarm = fusion.sound({ file: 'anchor', volume: 14, holds: true });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  await settled();
  turn(stereo, 1, 4);
  muteAt(stereo, true);
  assert.equal(ends.length, 2);
  const thrower = () => {
    throw new Error('output failed');
  };
  app.on('nmea2000JsonOut', thrower);
  try {
    // the mute's end first, then the zone's
    for (const end of [...ends].reverse()) assert.doesNotThrow(end);
  } finally {
    app.off('nmea2000JsonOut', thrower);
  }
  await alarm.stop();
});

test('a resound while the alarm sounds: the holds over, and its levels set again at once', async (t) => {
  const r = await controllerRig(t, { timing: { holdMs: 30000 } });
  const [stereo] = r.stereos;
  r.raise();
  await until(() => r.phase() === 'audible', 'audible');
  const since = r.status().soundingSince;
  await settled();
  turn(stereo, 0, 3);
  muteAt(stereo, true);
  assert.equal(r.status().muted, true);
  const plays = r.renderers[0].plays().length;
  r.resound();
  await until(() => stereo.mute === false && stereo.volumes[0] === 14, 'unmuted, at high', 1000);
  assert.deepEqual(stereo.volumes, [14, 14, 14, 14]);
  assert.equal(r.status().soundingSince, since, 'the same alarm');
  assert.equal(r.renderers[0].plays().length, plays, 'not played again');
});

// ---- Standby, again ----

test('a standby report from before the alarm is confirmed: no silence; the alarm confirmed once the stereo reports on', async (t) => {
  const { app, stereo, fusion } = await alarmRig(t);
  let asked = 0;
  const alarm = fusion.sound({
    file: 'anchor',
    volume: 14,
    holds: true,
    onStandby: () => {
      asked += 1;
      return true;
    },
  });
  await until(() => alarm.state === 'playing', 'playing');
  app.emit('N2KAnalyzerOut', statusMessage('power', { state: 'Off' }, { src: 43 }));
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed', 10000);
  assert.equal(asked, 0);
  assert.equal(stereo.power, true);
  await sleep(300);
  assert.equal(asked, 0);
  await alarm.stop();
  assert.deepEqual(stereo.state, before());
});

// ---- What is kept to put back ----

test('the level the alarm sets for a zone turned to 0 is kept, and the zone put back after a standby silence', async (t) => {
  const r = await controllerRig(t);
  const [stereo] = r.stereos;
  r.raise();
  await until(() => r.phase() === 'audible', 'audible');
  await settled();
  turn(stereo, 0, 0);
  await until(() => stereo.volumes[0] === FLOOR, 'at the floor');
  stereo.setPower(false);
  await until(() => r.phase() === 'idle' && r.status().restore.pending, 'left in standby');
  assert.deepEqual(keptRecords(r.file)[0].set.volumes, [FLOOR, 14, 14, 14]);
  stereo.setPower(true);
  await until(r.putBack, 'put back');
  assert.deepEqual(stereo.state, before());
});

test('a resound at another high after a standby silence: the new level kept before it is set', async (t) => {
  const r = await controllerRig(t);
  const [stereo] = r.stereos;
  r.raise();
  await until(() => r.phase() === 'audible', 'audible');
  stereo.setPower(false);
  await until(() => r.phase() === 'idle' && r.status().restore.pending, 'left in standby');
  r.watch.settings.stereo.high = 20;
  const levels = [];
  stereo.drop = (msg) => {
    if (msg.id === 'fusionSetZoneVolume' && msg.fields.volume === 20) levels.push(keptRecords(r.file)[0].set.volumes);
    return false;
  };
  r.raise();
  await until(() => r.phase() === 'audible', 'audible again');
  assert.deepEqual(stereo.volumes, [20, 20, 20, 20]);
  assert.deepEqual(levels[0], [20, 20, 20, 20], 'kept before the first is set');
  assert.deepEqual(keptRecords(r.file)[0].set.volumes, [20, 20, 20, 20]);
  r.silence();
  await until(r.putBack, 'put back');
  assert.deepEqual(stereo.state, before());
});

test('volumes put back on a stereo muted at the stereo since the alarm: muted again after them', async (t) => {
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, RESTORE_FILE), JSON.stringify(leftover({ stereo: { canName: CAN_NAME } })));
  const r = await controllerRig(t, { dir, stereo: { mute: true, source: UPNP, volumes: [14, 14, 14, 14] } });
  await until(r.putBack, 'put back');
  assert.deepEqual(r.stereos[0].state, { ...before(), mute: true });
  assert.ok(r.lines.some((l) => /left as they are: mute/.test(l)));
});

// ---- Zones, at each attempt ----

test('zones chosen again at each attempt: the fallback following the zones reported, and a zone chosen raised in place of it once reported; put back as it was', async (t) => {
  const r = await controllerRig(t, { settings: { zones: [4] } });
  const [stereo] = r.stereos;
  for (const field of ['zone2', 'zone3', 'zone4']) stereo.omit.add(field);
  r.raise();
  await until(() => r.phase() === 'audible', 'audible on zone 1');
  assert.deepEqual(r.status().zones, [1]);
  assert.equal(r.status().code, 'zone_unverified');

  stereo.omit.delete('zone2');
  stereo.omit.delete('zone3');
  stereo.limits = [0, 24, 24, 24];
  stereo.report('limits');
  stereo.endTrack();
  await until(() => r.phase() === 'audible' && stereo.volumes[1] === 14, 'audible on zones 2 and 3');
  assert.deepEqual(r.status().zones, [2, 3]);
  assert.equal(r.status().code, 'zone_unverified');

  stereo.omit.clear();
  stereo.report('volumes');
  stereo.endTrack();
  await until(() => r.phase() === 'audible' && stereo.volumes[3] === 14, 'audible on zone 4');
  assert.deepEqual(stereo.volumes, [0, 0, 0, 14]);
  assert.deepEqual(r.status().zones, [4]);
  assert.equal(r.status().code, undefined);
  stereo.limits = [24, 24, 24, 24];
  r.silence();
  await until(r.putBack, 'put back');
  assert.deepEqual(stereo.state, before());
});

test('no zone can sound: the stereo asked for its status again at each attempt, and the alarm sounding once a zone\'s limit lets it', async (t) => {
  const r = await controllerRig(t, { stereo: { limits: [0, 0, 0, 0], volumes: [0, 0, 0, 0] } });
  const [stereo] = r.stereos;
  r.raise();
  await until(() => r.status().code === 'zone_unverified', 'the zones refused');
  const asked = () => r.app.commands().filter(([id]) => id === 'fusionRequestStatus').length;
  const mark = asked();
  await until(() => asked() >= mark + 2, 'asked again');
  assert.deepEqual(volumesSent(r.app), []);

  stereo.limits = [24, 0, 0, 0];
  await until(() => r.phase() === 'audible', 'audible');
  assert.deepEqual(stereo.volumes, [14, 0, 0, 0]);
  assert.deepEqual(r.status().zones, [1]);
});

test('a zone reported above 0 before the stereo switches to UPnP and turns it to 0: not audible until a report since the switch has it above 0', async (t) => {
  let switched = false;
  const onUpnp = (s) => {
    switched = true;
    s.volumes = [0, 0, 0, 0];
    s.silent.add('volumes');
  };
  const r = await controllerRig(t, { settings: { zones: [1] }, stereo: { onUpnp } });
  const [stereo] = r.stereos;
  stereo.drop = (msg) => switched && msg.id === 'fusionSetZoneVolume';
  r.raise();
  await until(() => r.status().code === 'play_unconfirmed', 'not confirmed');
  assert.notEqual(r.phase(), 'audible');
  assert.deepEqual(stereo.volumes, [0, 0, 0, 0]);

  stereo.drop = null;
  stereo.silent.delete('volumes');
  await until(() => r.phase() === 'audible', 'audible once zone 1 is up');
  assert.equal(stereo.volumes[0], 14);
});

// ---- Which stereo ----

test('recordStereo: by CAN NAME first; by serial number only where one address has it and its CAN NAME is not another', () => {
  const SHARED = '3333';
  const app = new FusionApp({
    sources: sourcesWith(
      { address: 43, canName: CAN_NAME, serial: SHARED },
      { address: 44, canName: AFT.canName, serial: SHARED },
      { address: 45, serial: '4545' },
      { address: 46, canName: '00a0c0ffee000046', serial: '4646' },
    ),
  });
  const at50 = (stereo) => ({ stereo: { address: 50, canName: null, serial: null, ...stereo } });
  assert.equal(recordStereo(app, at50({ canName: AFT.canName, serial: SHARED })), 44);
  assert.equal(recordStereo(app, at50({ serial: SHARED })), null, 'two addresses with the serial number');
  assert.equal(recordStereo(app, at50({ canName: '00a0c0ffee0000ff', serial: '4545' })), 45);
  assert.equal(recordStereo(app, at50({ canName: '00a0c0ffee0000ff', serial: '4646' })), null, 'another CAN NAME');
});

test('a stereo listed with another\'s serial number and its own CAN NAME: the record of each kept apart, and each put back as it was', async (t) => {
  const first = { ...FORE, serial: '3333' };
  const second = { ...AFT, serial: '3333' };
  const r = await controllerRig(t, { units: [first, second], settings: { stereo: { canName: first.canName } } });
  r.stereos[1].volumes = [1, 2, 3, 4];
  r.raise();
  await until(() => r.phase() === 'audible', 'audible on the first');
  r.stereos[0].setPower(false);
  await until(() => r.phase() === 'idle' && r.status().restore.pending, 'the first left in standby');

  r.watch.settings.stereo.stereo = { canName: second.canName };
  r.raise();
  await until(() => r.phase() === 'audible', 'audible on the second');
  const kept = keptRecords(r.file);
  assert.deepEqual(kept.map((k) => k.stereo.canName).sort(), [first.canName, second.canName].sort());
  assert.deepEqual(kept.find((k) => k.stereo.canName === second.canName).before.volumes, [1, 2, 3, 4]);
  r.silence();
  await until(() => r.phase() === 'idle' && r.stereos[1].source === BT, 'the second put back');
  assert.deepEqual(r.stereos[1].volumes, [1, 2, 3, 4]);
  r.stereos[0].setPower(true);
  await until(r.putBack, 'the first put back');
  assert.deepEqual(r.stereos[0].state, before());
});

test('what an earlier run left on a stereo known by its CAN NAME, only another listed, with its serial number and its own CAN NAME: left alone, and the record kept', async (t) => {
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, RESTORE_FILE), JSON.stringify(leftover({ stereo: { canName: CAN_NAME, serial: '3333' } })));
  const units = [{ ...AFT, address: 43, serial: '3333' }];
  const r = await controllerRig(t, { dir, units, stereo: { source: UPNP, volumes: [14, 14, 14, 14] } });
  await sleep(300);
  assert.deepEqual(r.app.commands(), []);
  assert.deepEqual(r.stereos[0].state, { ...before(), source: UPNP, volumes: [14, 14, 14, 14] });
  assert.deepEqual([r.status().code, r.status().restore.pending], ['restore_pending', true]);
  assert.deepEqual(keptRecords(r.file).map((k) => k.stereo.canName), [CAN_NAME]);
});

test('a stereo no longer listed as it is put in standby: its record keeps its CAN NAME and serial number, and another stereo given its address is left alone', async (t) => {
  const r = await controllerRig(t, { units: [FORE, AFT], settings: { stereo: { canName: FORE.canName } } });
  const [fore, aft] = r.stereos;
  r.raise();
  await until(() => r.phase() === 'audible', 'audible');
  r.app.sourcesTree = sourcesWith(AFT);
  fore.setPower(false);
  await until(() => r.phase() === 'idle' && r.status().restore.pending, 'left in standby');
  const [kept] = keptRecords(r.file);
  assert.deepEqual([kept.stereo.canName, kept.stereo.serial], [FORE.canName, FORE.serial]);
  fore.address = 46;
  aft.address = FORE.address;
  aft.volumes = [14, 9, 8, 7];
  r.app.sourcesTree = sourcesWith({ ...AFT, address: FORE.address });
  aft.report('power');
  await sleep(500);
  assert.deepEqual(aft.volumes, [14, 9, 8, 7]);
  assert.deepEqual(keptRecords(r.file).map((k) => k.stereo.canName), [FORE.canName]);
});

test('stereos known by their unit names alone, their addresses swapped: the alarm played on the renderer of the stereo named', async (t) => {
  const fore = { ...FORE, canName: null, serial: null };
  const aft = { ...AFT, canName: null, serial: null };
  const r = await controllerRig(t, { units: [fore, aft], settings: { stereo: { name: 'Fore' } } });
  r.raise();
  await until(() => r.phase() === 'audible', 'audible on Fore');
  r.silence();
  await until(r.putBack, 'put back');
  const plays = r.renderers[0].plays().length;

  r.stereos[0].address = 44;
  r.stereos[1].address = 43;
  r.app.sourcesTree = sourcesWith({ ...fore, address: 44 }, { ...aft, address: 43 });
  r.watch.settings.stereo.stereo = { name: 'Aft' };
  r.raise();
  await until(() => r.phase() === 'audible', 'audible on Aft');
  assert.deepEqual(r.status().stereo, { address: 43, name: 'Aft' });
  assert.equal(r.renderers[0].plays().length, plays, 'nothing more on Fore\'s renderer');
  assert.ok(r.renderers[1].plays().length > 0);
});

// ---- Holds, after the switch ----

test('holds: a zone turned to 0 and a mute at the stereo, once the levels set again after the switch to UPnP are reported, held within settleMs of the switch', async (t) => {
  const { stereo, fusion } = await alarmRig(t, { stereo: { tickMs: 300 }, timing: { settleMs: 1500, relevelMs: 100, confirmMs: 3000, stallMs: 2000 } });
  const alarm = fusion.sound({ file: 'anchor', volume: [14, 0, 0, 0], holds: true });
  await until(() => stereo.source === UPNP && stereo.track.playing, 'switched to UPnP');
  const switchedAt = Date.now();
  await sleep(250);
  turn(stereo, 0, 0);
  await until(() => stereo.volumes[0] === FLOOR, 'zone 1 at the floor');
  assert.deepEqual(alarm.status().held.zones, [0]);
  muteAt(stereo, true);
  assert.equal(alarm.status().held.mute, true);
  assert.ok(Date.now() - switchedAt < 1500, 'within settleMs of the switch');
  await alarm.stop();
});

// ---- What is put back, and when ----

test('a restart while a zone and the mute are held as set at the stereo: the record keeps what the alarm set, and the stereo is put back but for them', async (t) => {
  const first = await controllerRig(t);
  const [stereo] = first.stereos;
  first.raise();
  await until(() => first.phase() === 'audible', 'audible');
  await settled();
  turn(stereo, 1, 4);
  muteAt(stereo, true);
  const record = keptRecords(first.file)[0];
  assert.deepEqual(record.set.volumes, [14, 14, 14, 14]);
  assert.equal(record.set.mute, false);

  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, RESTORE_FILE), fs.readFileSync(first.file));
  const second = await controllerRig(t, { dir, stereo: stereo.state });
  await until(second.putBack, 'put back');
  assert.deepEqual(second.stereos[0].state, { power: true, mute: true, source: BT, volumes: [6, 4, 0, 1] });
});

test('a put-back refused while an alarm sounds, on any stereo, or another put-back runs; no alarm started while one runs', async (t) => {
  const { fusion } = await alarmRig(t);
  const record = leftover({ stereo: { canName: CAN_NAME } });
  const alarm = fusion.sound({ file: 'anchor', volume: 14 });
  await until(() => alarm.state === 'confirmed', 'the alarm confirmed');
  assert.throws(() => fusion.putBack(record, { stereo: 44 }), /already sounding/);
  await alarm.stop();
  const putBack = fusion.putBack(record, { stereo: 43 });
  assert.throws(() => fusion.putBack(record, { stereo: 44 }), /already being put back/);
  assert.throws(() => fusion.sound({ file: 'anchor' }), /being put back/);
  await putBack.stop();
});

test('a put-back of a record with a CAN NAME and serial number, the stereo no longer listed: the record it gives keeps them', async (t) => {
  const { app, stereo, fusion } = await alarmRig(t, { stereo: { source: UPNP, volumes: [14, 14, 14, 14] } });
  app.sourcesTree = sourcesWith();
  stereo.drop = (msg) => msg.id === 'fusionSetZoneVolume';
  const putBack = fusion.putBack(leftover({ stereo: { canName: CAN_NAME, serial: '1111' } }), { stereo: 43 });
  await putBack.finished;
  assert.equal(stereo.source, BT);
  const left = putBack.record();
  assert.deepEqual([left.stereo.canName, left.stereo.serial, left.changed.volumes], [CAN_NAME, '1111', [0, 1, 2, 3]]);
});
