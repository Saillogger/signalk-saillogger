'use strict';

/*
 * The anchor watch inside the whole plugin: started with the pairing,
 * fed by the delta input handler, resumed after a restart, ended with the
 * pairing, its alarm on the stereo, its last check in the watch port's
 * pings. Saillogger is a fake server, and the stereo, its renderer and
 * SSDP stand-ins, all on loopback.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Runtime } = require('../lib/runtime');
const { LinkFile, newLink, LINK_FILE } = require('../lib/pairing/link-file');
const { ownerTag, readTag } = require('../lib/store/owner');
const { RESTORE_FILE } = require('../lib/anchor/stereo');
const { fakeServer } = require('./helpers/fake-server');
const { FakeApp, controlledClock, sleep, testRuntime, localGet } = require('./helpers/fakes');
const { loopbackOnly, FakeLan, FakeStereo, FakeSsdp, FakeRenderer } = require('./helpers/fusion');
const { tmpdir } = require('./helpers/tmp');
const { EQUATOR, at, n2kFix, positionOnly } = require('./helpers/anchor');
const { phone, connect, handshake } = require('./helpers/phone');

loopbackOnly();

const ID = 'TESTCOLLECTOR1234X';
const SERVER_TIME = 1765000000000;
const A = 'can0.receiver-a';
const STUCK = 'can0.receiver-stuck';
const DROP = { type: 'drop', radius: 30, position: { ...EQUATOR } };

let sent = 0;
/** `command` from a phone, with an id. */
function fromApp(watch, command) {
  return watch.execute({ id: `app${++sent}`, ...command }, { member: '7', name: 'P' });
}
const PAIRING = '/saillogger/v1/pairing';
const UNLINKED = { status: 410, body: { error: 'unlinked' } };
const CLAIMED = { status: 200, body: { state: 'claimed', serverTime: SERVER_TIME, collectorId: ID, anchorOnly: false, boatName: 'Test Boat' } };
const FUSION_TIMING = {
  findMs: 400, probeMs: 60, statusMs: 300, powerOnMs: 1500, pollMs: 60, wakeMs: 1500, confirmMs: 700, stallMs: 400, retryMs: [40, 40, 80],
  restoreMs: 300, afterPlayMs: 100, relevelMs: 20,
};

const ROUTES = {
  'POST /pairing': { status: 200, body: { state: 'pending', serverTime: SERVER_TIME } },
  'POST /pairing/ack': { status: 200, body: { state: 'acknowledged', serverTime: SERVER_TIME } },
  'GET /configuration': { status: 200, body: { configVersion: 1, serverTime: SERVER_TIME, monitoring: {} } },
  'POST /metadata': { status: 200 },
  'POST /telemetry': (body) => (body.samples.length === 0
    ? { status: 204 }
    : { status: 200, body: { accepted: body.samples.length, rejected: [], configVersion: 1, refreshMetadata: false, serverTime: SERVER_TIME } }),
};

async function until(predicate, what, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function saillogger(t, routes = {}) {
  const mock = fakeServer({ ...ROUTES, ...routes });
  mock.url = await mock.listen();
  t.after(() => mock.close());
  return mock;
}

function writeLink(dir, { source = 'app', anchorOnly = false } = {}) {
  new LinkFile(path.join(dir, LINK_FILE)).write(newLink({ source, collectorId: ID, anchorOnly, label: 'Test Boat' }));
}

/** The plugin on `dir`, the watch ticked by the test on `time`, with `anchor` its options: { app, runtime, watch(), second(position) }. */
function startPlugin(t, {
  mock, dir, app = new FakeApp({ dataDir: dir }), options = {}, time = controlledClock(), stereo = {}, watchPort = {}, anchor = {},
} = {}) {
  const runtime = new Runtime(app, options, testRuntime({
    env: { SAILLOGGER_API_URL: mock.url },
    pairing: { timing: { fastMs: 20, slowMs: 40, fastForMs: 200, windowMs: 3000, backoffMaxMs: 100, ackFirstMs: 20, ackMaxMs: 100, ackForMs: 2000 } },
    clock: time.clock,
    anchor: { autoTick: false, ...anchor },
    stereo,
    watchPort,
  }));
  assert.equal(runtime.start(), true);
  t.after(() => runtime.stop());
  const watch = () => runtime.parts && runtime.parts.watch;
  const second = (position = null) => {
    time.time.advance(1000);
    if (position) app.pushDelta(n2kFix(A, position));
    watch().tick();
  };
  return { app, runtime, watch, second, time };
}

/** The answer to the last telemetry request is taken: only from then on does moving the clock make the next one due. */
const answered = (runtime, time) => until(() => !runtime.parts.uplink.policy.telemetryDue(time.clock.monoNow()), 'its answer taken');

const anchorDir = (dir) => path.join(dir, 'anchor-watch');

/** The plugin, as startPlugin, with a stereo on the network, its renderer and SSDP; stopped before they close. */
async function startWithStereo(t, { mock, dir }) {
  const app = new FakeApp({ dataDir: dir });
  const lan = await new FakeLan().start();
  const stereo = await new FakeStereo({ lan }).start();
  const ssdp = await new FakeSsdp().start();
  const renderer = await new FakeRenderer({ stereo, ssdp }).start();
  const fusion = {
    network: { ...lan.networkOptions, controlPort: stereo.port },
    upnp: { ...ssdp.upnpOptions, soapMs: 6000 },
    timing: FUSION_TIMING,
  };
  const plugin = startPlugin(t, { mock, dir, app, stereo: { fusion, stopWaitMs: 4000 } });
  t.after(async () => {
    await plugin.runtime.stop();
    await stereo.close();
    await renderer.close();
    await ssdp.close();
    await lan.close();
  });
  return { ...plugin, stereo, renderer };
}

/** Pairs the plugin again, as the app does through the local API. */
async function pairAgain(mock, runtime) {
  mock.routes['POST /pairing'] = CLAIMED;
  await until(() => runtime.localApi.status.listening.length === 1, 'the local API');
  await localGet(runtime.localApi.status.listening[0].port, PAIRING);
  await until(() => runtime.parts !== null, 'paired again');
}

test('unpaired: no watch and no files; every delta passes on unchanged', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  const { app, runtime } = startPlugin(t, { mock, dir });
  assert.equal(runtime.parts, null);
  assert.equal(app.inputHandlers.length, 1);
  const delta = n2kFix(A, EQUATOR);
  assert.equal(app.pushDelta(delta), delta);
  assert.equal(fs.existsSync(anchorDir(dir)), false);
});

test('paired: the watch starts with the session, in a directory claimed for the pairing', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir);
  const { app, watch } = startPlugin(t, { mock, dir });
  assert.ok(watch());
  assert.equal(readTag(anchorDir(dir)), ownerTag(ID));
  assert.deepEqual(watch().statusSnapshot(), { armed: false, state: 'disarmed', faults: [] });
  assert.doesNotMatch(app.line.status, /anchor/i);
});

for (const [followed, options, heldBack] of [
  ['the GPS source in the settings', { source: A }, []],
  ['the one Signal K\'s source priorities prefer', {}, [STUCK]],
]) {
  test(`beside a stuck GPS heard first, the watch follows ${followed}, and raises the drag`, async (t) => {
    const mock = await saillogger(t);
    const dir = tmpdir(t);
    writeLink(dir);
    const { app, watch, time } = startPlugin(t, { mock, dir, options, app: new FakeApp({ dataDir: dir, perPath: true }) });
    const second = (meters) => {
      time.time.advance(1000);
      app.pushDelta(n2kFix(STUCK, EQUATOR));
      app.pushDelta(n2kFix(A, at(EQUATOR, meters)));
      watch().tick();
    };
    second(0); // Signal K prefers none yet: both let through
    for (const source of heldBack) app.heldBack.add(source);
    for (let s = 0; s < 8; s++) second(0);
    assert.equal(fromApp(watch(), DROP).status, 'applied');
    for (let meters = 0; meters <= 90; meters += 2) second(meters);
    assert.equal(watch().statusSnapshot().state, 'dragging');
  });
}

const AIS = 'can0.ais';
for (const [setting, options, { heldBack = [], every = 1 }] of [
  ['no GPS source set', {}, {}],
  ['the plotter as the GPS source', { source: A }, { every: 15 }],
  ['Signal K holding the AIS\'s back', {}, { heldBack: [AIS] }],
]) {
  test(`the plotter switched off at anchor with ${setting}: the AIS's GPS stands in with no alarm, for a new drop too, and "GPS lost" is raised only once that is off as well`, async (t) => {
    const mock = await saillogger(t);
    const dir = tmpdir(t);
    writeLink(dir);
    const { app, watch, time } = startPlugin(t, { mock, dir, options, app: new FakeApp({ dataDir: dir, perPath: true }) });
    for (const source of heldBack) app.heldBack.add(source);
    const alarms = [];
    watch().on('alarm', (a) => alarms.push([a.action, a.incident.kind]));
    let s = 0;
    const seconds = (n, { plotter = false, ais = false }) => {
      for (let i = 0; i < n; i++) {
        s += 1;
        time.time.advance(1000);
        if (plotter) app.pushDelta(n2kFix(A, at(EQUATOR, 10 + Math.sin(s))));
        if (ais && s % every === 0) app.pushDelta(positionOnly(AIS, at(EQUATOR, 12 + Math.sin(s))));
        watch().tick();
      }
      return watch().statusSnapshot().state;
    };
    const shown = () => watch().fixes.latestUsable().source;
    seconds(30, { plotter: true, ais: true });
    assert.equal(fromApp(watch(), DROP).status, 'applied');
    for (let look = 0; look < 3; look++) {
      assert.deepEqual([seconds(60, { plotter: true, ais: true }), shown()], ['holding', A]);
      assert.deepEqual([seconds(120, { ais: true }), shown()], ['holding', AIS]);
    }
    assert.equal(fromApp(watch(), { type: 'weigh', watchId: watch().record.watchId }).status, 'applied');
    assert.equal(fromApp(watch(), { type: 'drop', radius: 30 }).status, 'applied', 'here');
    assert.deepEqual([seconds(90, { ais: true }), shown()], ['holding', AIS]);
    assert.equal(seconds(59, {}), 'holding');
    assert.deepEqual(alarms, []);
    assert.equal(seconds(1, {}), 'position_lost');
    assert.deepEqual(alarms, [['raised', 'position_lost']]);
  });
}

test('anchor-only, the status line says the GPS source gives no position once the watch has none from it either', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir, { anchorOnly: true });
  const { app, runtime, second, time } = startPlugin(t, { mock, dir, options: { source: A } });
  await until(() => runtime.parts.policy.link === 'ok', 'Saillogger\'s answer');
  const line = () => {
    runtime._refreshStatus();
    return app.line.status;
  };
  assert.match(line(), /not logging\. No GPS position from the GPS source in the settings, can0\.receiver-a\./);
  app.heldBack.add(A); // Signal K prefers another GPS: the log hears nothing of this one, the watch does
  second(EQUATOR);
  assert.doesNotMatch(line(), /No GPS position/);
  time.time.advance(4 * 60 * 1000);
  assert.match(line(), /No GPS position/);
});

test('the input handler hands every delta on, the same object, unchanged, once, even when the watch throws', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir);
  const { app, watch, runtime } = startPlugin(t, { mock, dir });
  const passed = [];
  app.registerDeltaInputHandler((delta, next) => {
    passed.push(delta);
    next(delta);
  });
  const delta = n2kFix(A, EQUATOR);
  const before = JSON.stringify(delta);
  app.pushDelta(delta);
  assert.deepEqual(passed, [delta]);
  assert.equal(passed[0], delta);
  assert.equal(JSON.stringify(delta), before);
  assert.equal(watch().fixes.current, A, 'the watch has it');

  watch().onDelta = () => {
    throw new Error('broken');
  };
  app.pushDelta(delta);
  app.pushDelta(delta);
  assert.equal(passed.length, 3);
  assert.equal(app.debugLines.filter((l) => /the anchor watch could not take a delta \(broken\)/.test(l)).length, 1, 'logged once a minute');
  assert.equal(runtime._handlerErrors, 2);
});

test('a restart resumes the watch: the same watch, acquiring again; a drop sent again refused', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir);
  const app = new FakeApp({ dataDir: dir });
  const first = startPlugin(t, { mock, dir, app });
  assert.deepEqual(fromApp(first.watch(), { id: 'c1', ...DROP }), { status: 'applied' });
  const { watchId } = first.watch().record;
  for (let i = 0; i < 3; i++) first.second(at(EQUATOR, 10));
  assert.equal(first.watch().state().anchor.state, 'holding');
  await first.runtime.stop();

  const second = startPlugin(t, { mock, dir, app });
  const { anchor } = second.watch().state();
  assert.equal(anchor.watchId, watchId);
  assert.equal(anchor.state, 'acquiring');
  assert.equal(app.inputHandlers.length, 2, 'one handler a start');
  for (let i = 0; i < 3; i++) second.second(at(EQUATOR, 10));
  assert.equal(second.watch().state().anchor.state, 'holding', 'fixes reach the new watch only');
  assert.deepEqual(fromApp(second.watch(), { id: 'c1', ...DROP }), { status: 'refused', reason: 'already_armed' }, 'sent again: refused, the answer not kept over a restart');
});

test('a 410 while armed: the watch ends at once, its files go in the same tick, and the line says so until paired again', async (t) => {
  const mock = await saillogger(t, { 'POST /telemetry': UNLINKED });
  const dir = tmpdir(t);
  writeLink(dir);
  const { app, runtime, watch, second } = startPlugin(t, { mock, dir });
  const w = watch();
  const alarms = [];
  w.on('alarm', (a) => alarms.push(a));
  let goneAtOnce = null;
  w.on('stopping', () => queueMicrotask(() => {
    goneAtOnce = !fs.existsSync(anchorDir(dir));
  }));
  fromApp(w, DROP);
  for (let i = 0; i < 13; i++) second(at(EQUATOR, 45));
  assert.equal(w.judge.state(), 'dragging');

  await until(() => goneAtOnce !== null, 'the 410');
  assert.equal(goneAtOnce, true, 'gone in the same tick');
  assert.ok(app.debugLines.some((line) => /ended the pairing \(HTTP 410\)/.test(line)));
  assert.deepEqual(alarms.map((a) => [a.action, a.reason || null]), [['raised', null], ['ended', 'unpaired']]);
  assert.ok(app.debugLines.includes('the anchor watch ended with the pairing'));
  assert.equal(w.execute(DROP).reason, 'busy', 'stopped');
  const delta = n2kFix(A, EQUATOR);
  assert.equal(app.pushDelta(delta), delta, 'deltas still pass on');
  await until(() => /^The anchor watch ended with the pairing\. Not paired/.test(app.line.error || ''), 'the line');

  mock.routes['POST /telemetry'] = ROUTES['POST /telemetry'];
  await pairAgain(mock, runtime);
  await until(() => /^Paired with Saillogger/.test(app.line.status || ''), 'the paired line');
  assert.equal(runtime.watchEnded, false);
  assert.equal(watch().armed, false, 'a new pairing starts with no watch');
});

test('a 410 while the stereo sounds the alarm: anchor-watch/ removed in the same tick, and the stereo put back afterwards', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir);
  const { runtime, watch, second, stereo } = await startWithStereo(t, { mock, dir });
  const was = stereo.state;
  const w = watch();
  fromApp(w, DROP);
  for (let i = 0; i < 13; i++) second(at(EQUATOR, 45));
  await until(() => runtime.stereo.status().phase === 'audible', 'the alarm audible', 6000);
  assert.deepEqual(stereo.volumes, [9, 9, 9, 9]);
  const received = stereo.received.length;
  let atOnce = null;
  w.on('stopping', () => queueMicrotask(() => {
    atOnce = { gone: !fs.existsSync(anchorDir(dir)), sent: stereo.received.length - received, kept: fs.existsSync(path.join(dir, RESTORE_FILE)) };
  }));

  runtime.session.onUnlinked(runtime.session); // as Saillogger's 410 has it
  await until(() => atOnce !== null, 'the watch stopped');
  assert.deepEqual(atOnce, { gone: true, sent: 0, kept: true }, 'the files gone at once, the stereo not yet put back, what to put back kept');
  await until(() => runtime.stereo.status().phase === 'idle', 'put back');
  assert.deepEqual(stereo.state, was);
  assert.equal(fs.existsSync(path.join(dir, RESTORE_FILE)), false);
  assert.equal(runtime.parts, null);
});

test('paired again while the stereo is put back: the same stereo, and an alarm in the new pairing sounded on it once it is back', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir);
  const { runtime, watch, second, stereo, renderer } = await startWithStereo(t, { mock, dir });
  const was = stereo.state;
  fromApp(watch(), DROP);
  for (let i = 0; i < 13; i++) second(at(EQUATOR, 45));
  await until(() => runtime.stereo.status().phase === 'audible', 'the alarm audible', 6000);
  const controller = runtime.stereo;
  renderer.delays = { Stop: 3000 }; // the stereo put back once the renderer has stopped
  runtime.session.onUnlinked(runtime.session);

  await pairAgain(mock, runtime);
  renderer.delays = {};
  assert.equal(runtime.stereo, controller, 'the same stereo');
  assert.equal(runtime.stereo.status().phase, 'stopping', 'still being put back');
  assert.deepEqual(stereo.volumes, [9, 9, 9, 9]);
  fromApp(watch(), DROP);
  const { watchId } = watch().record;
  for (let i = 0; i < 13; i++) second(at(EQUATOR, 45));
  assert.equal(watch().judge.state(), 'dragging');

  await until(() => stereo.received.some((c) => c.name === 'setSource'), 'put back', 8000);
  await until(() => runtime.stereo.status().phase === 'audible', 'the new alarm audible', 8000);
  const back = stereo.received.findIndex((c) => c.name === 'setSource');
  assert.ok(stereo.received.slice(back).some((c) => c.name === 'setZoneVolume' && c.volume === 9), 'sounded after');
  assert.deepEqual(stereo.volumes, [9, 9, 9, 9]);
  fromApp(watch(), { type: 'weigh', watchId });
  await until(() => runtime.stereo.status().phase === 'idle', 'put back again');
  assert.deepEqual(stereo.state, was, 'as before the first alarm');
});

test('Unpair from the settings while armed: the watch ends with the pairing, and the line says so', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir);
  const app = new FakeApp({ dataDir: dir });
  const first = startPlugin(t, { mock, dir, app });
  fromApp(first.watch(), DROP);
  await first.runtime.stop();

  const { runtime } = startPlugin(t, { mock, dir, app, options: { unpair: true } });
  await until(() => !fs.existsSync(path.join(dir, LINK_FILE)), 'unpaired');
  assert.equal(fs.existsSync(anchorDir(dir)), false);
  assert.ok(app.debugLines.includes('the anchor watch ended with the pairing'));
  await until(() => /^The anchor watch ended with the pairing\./.test(app.line.error || ''), 'the line');
  assert.equal(runtime.parts, null);
});

test('another Collector ID in the settings while armed: the watch ends with the pairing it replaces', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir, { source: 'legacy' });
  const app = new FakeApp({ dataDir: dir });
  const first = startPlugin(t, { mock, dir, app });
  fromApp(first.watch(), DROP);
  await first.runtime.stop();

  const { runtime, watch } = startPlugin(t, { mock, dir, app, options: { uuid: 'OTHERCOLLECTOR5678Y' } });
  assert.equal(runtime.link.collectorId, 'OTHERCOLLECTOR5678Y');
  assert.equal(watch().armed, false);
  assert.equal(fs.existsSync(path.join(anchorDir(dir), 'state.json')), false);
  assert.ok(app.debugLines.includes('the anchor watch ended with the pairing'));
  await until(() => /^The anchor watch ended, so no anchor is being watched\. Paired with Saillogger/.test(app.line.error || ''), 'the line');
  fromApp(watch(), DROP);
  await until(() => /^Paired with Saillogger.* Anchor watch: /.test(app.line.status || ''), 'the line once an anchor is watched again');
});

/** `fs[name]` refusing `refused(file)` with EACCES until restored. */
function refuse(t, name, refused) {
  const real = fs[name];
  return t.mock.method(fs, name, function refusing(file, ...rest) {
    if (refused(String(file))) throw Object.assign(new Error('EACCES: refused by the test'), { code: 'EACCES' });
    return real.call(fs, file, ...rest);
  });
}

test('Unpair that cannot remove the rest of the data, or link.json: still paired, the watch ended with its files, and the line says why', async (t) => {
  const mock = await saillogger(t);
  const faults = {
    'the 5.x buffer': (dir) => {
      fs.mkdirSync(path.join(dir, 'saillogger_buffer.ndjson'));
      return () => {};
    },
    'link.json': () => {
      const refused = refuse(t, 'unlinkSync', (file) => file.endsWith(`/${LINK_FILE}`));
      return () => refused.mock.restore();
    },
  };
  for (const [what, fault] of Object.entries(faults)) {
    const dir = tmpdir(t);
    writeLink(dir);
    const app = new FakeApp({ dataDir: dir });
    const first = startPlugin(t, { mock, dir, app });
    fromApp(first.watch(), DROP);
    await first.runtime.stop();
    const restore = fault(dir);
    const { runtime, watch } = startPlugin(t, { mock, dir, app, options: { unpair: true } });
    await until(() => runtime.unpairError !== null, `the unpair refused: ${what}`);
    restore();
    assert.ok(fs.existsSync(path.join(dir, LINK_FILE)), what);
    assert.ok(app.debugLines.includes('the anchor watch ended with the pairing'), what);
    assert.equal(watch().armed, false, what);
    assert.equal(fs.existsSync(path.join(anchorDir(dir), 'state.json')), false, what);
    await until(() => /^The anchor watch ended, so no anchor is being watched\. Paired with Saillogger: Test Boat\b.* Could not unpair from Saillogger: /.test(app.line.error || ''), `the line: ${what}`);
    await runtime.stop();
  }
});

test('a pairing ended with no watch armed says nothing of one', async (t) => {
  const mock = await saillogger(t, { 'POST /telemetry': UNLINKED });
  const dir = tmpdir(t);
  writeLink(dir);
  const { app, runtime } = startPlugin(t, { mock, dir });
  await until(() => /^Not paired with Saillogger\./.test(app.line.status || ''), 'the unpaired line');
  assert.equal(runtime.parts, null);
  assert.equal(fs.existsSync(anchorDir(dir)), false);
  assert.equal(app.debugLines.includes('the anchor watch ended with the pairing'), false);
});

test('anchor-only: the watch judges while the telemetry carries no samples', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir, { anchorOnly: true });
  const { app, watch, second } = startPlugin(t, { mock, dir });
  await until(() => mock.requests.some((r) => r.path === '/telemetry'), 'a keepalive');
  fromApp(watch(), DROP);
  for (let i = 0; i < 13; i++) second(at(EQUATOR, 45));
  assert.equal(watch().judge.state(), 'dragging');
  assert.ok(mock.requests.filter((r) => r.path === '/telemetry').every((r) => r.body.samples.length === 0));
  assert.match(app.line.status, /anchor-only/);
});

test('telemetry tells Saillogger the watch: null from the start until taken; its state at once as it is dropped, adjusted, and as an alarm is raised, silenced, sounds again, clears or ends; null at once as it is weighed', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir, { anchorOnly: true });
  const { watch, second } = startPlugin(t, { mock, dir });
  const posts = () => mock.requests.filter((r) => r.path === '/telemetry');
  await until(() => posts().length === 1, 'the keepalive');
  assert.deepEqual(posts()[0].body, { samples: [], watch: null }, 'no watch on: null, from the start');
  /** Does `change`, ticking: the watch told by the one telemetry request it brings at once. */
  const told = async (what, change) => {
    const before = posts().length;
    change();
    await until(() => posts().length > before, what);
    await sleep(50);
    assert.equal(posts().length, before + 1, `${what}: one request`);
    assert.deepEqual(posts().at(-1).body.samples, [], what);
    return posts().at(-1).body.watch;
  };
  const quiet = async (what, change) => {
    const before = posts().length;
    change();
    await sleep(100);
    assert.equal(posts().length, before, `${what}: no request`);
  };
  const dropped = await told('dropped', () => {
    fromApp(watch(), DROP);
    second();
  });
  assert.equal(dropped.type, 'state');
  assert.deepEqual(dropped.anchor, watch().state().anchor);
  assert.deepEqual(Object.keys(dropped), Object.keys(watch().state()));
  const { watchId } = dropped.anchor;
  const adjusted = await told('adjusted', () => {
    fromApp(watch(), { type: 'adjust', watchId, revision: 1, radius: 40 });
    second();
  });
  assert.deepEqual([adjusted.anchor.radius, adjusted.anchor.revision], [40, 2]);
  await quiet('acquired, holding', () => {
    for (let i = 0; i < 4; i++) second(at(EQUATOR, 20));
  });
  const raised = await told('a drag raised', () => {
    for (let i = 0; i < 30 && watch().judge.state() !== 'dragging'; i++) second(at(EQUATOR, 45));
  });
  assert.equal(raised.anchor.state, 'dragging');
  const [{ id }] = raised.anchor.incidents;
  assert.deepEqual(raised.anchor.incidents, [{ id, kind: 'drag', sounding: 1 }]);
  const silenced = await told('silenced', () => {
    fromApp(watch(), { type: 'silence', incidents: [{ id, sounding: 1 }] });
    second(at(EQUATOR, 45));
  });
  assert.equal(silenced.anchor.silenced, true);
  const resounded = await told('sounding again', () => {
    for (let i = 0; i < 300 && watch().state().anchor.incidents[0].sounding === 1; i++) second(at(EQUATOR, 45));
  });
  assert.deepEqual(resounded.anchor.incidents, [{ id, kind: 'drag', sounding: 2 }]);
  const cleared = await told('cleared', () => {
    for (let i = 0; i < 60 && watch().judge.state() !== 'holding'; i++) second(at(EQUATOR, 20));
  });
  assert.equal(cleared.anchor.state, 'holding');
  assert.deepEqual(cleared.anchor.incidents, [{ id, kind: 'drag', sounding: 2 }], 'it sounds on until silenced');
  const ended = await told('ended', () => {
    fromApp(watch(), { type: 'silence', incidents: [{ id, sounding: 2 }] });
    second(at(EQUATOR, 20));
  });
  assert.equal(ended.anchor.incidents, undefined);
  const weighed = await told('weighed', () => {
    fromApp(watch(), { type: 'weigh', watchId });
    second();
  });
  assert.equal(weighed, null);
  await quiet('null taken, then nothing to tell', () => second());
});

test('a run that starts with a watch on tells its state from its first telemetry; one that starts with none, null', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir, { anchorOnly: true });
  const app = new FakeApp({ dataDir: dir });
  const posts = (from) => mock.requests.slice(from).filter((r) => r.path === '/telemetry');
  const first = startPlugin(t, { mock, dir, app });
  fromApp(first.watch(), DROP);
  const { watchId } = first.watch().record;
  await until(() => posts(0).length > 0, 'the first run\'s keepalive');
  await first.runtime.stop();

  let from = mock.requests.length;
  const resumed = startPlugin(t, { mock, dir, app });
  await until(() => posts(from).length > 0, 'the second run\'s keepalive');
  const { watch } = posts(from)[0].body;
  assert.equal(watch.type, 'state');
  assert.equal(watch.anchor.watchId, watchId, 'the watch resumed');
  await sleep(50);
  resumed.second();
  await sleep(100);
  assert.equal(posts(from).length, 1, 'known from the start: its first tick no change');
  fromApp(resumed.watch(), { type: 'weigh', watchId });
  await resumed.runtime.stop();

  from = mock.requests.length;
  startPlugin(t, { mock, dir, app });
  await until(() => posts(from).length > 0, 'the third run\'s keepalive');
  assert.deepEqual(posts(from)[0].body, { samples: [], watch: null });
});

test('a watch that has not judged for 45 s is left out of telemetry, never told as none, until it judges again', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir, { anchorOnly: true });
  const { runtime, watch, second, time } = startPlugin(t, { mock, dir });
  const posts = () => mock.requests.filter((r) => r.path === '/telemetry');
  await until(() => posts().length === 1, 'the keepalive');
  await answered(runtime, time);
  /** Does `change`: the one telemetry request it brings, its body. */
  const next = async (what, change) => {
    const before = posts().length;
    change();
    await until(() => posts().length > before, what);
    await answered(runtime, time);
    await sleep(50);
    assert.equal(posts().length, before + 1, `${what}: one request`);
    return posts().at(-1).body;
  };
  const dropped = await next('dropped', () => {
    fromApp(watch(), DROP);
    second();
  });
  const { watchId } = dropped.watch.anchor;
  const judge = watch().judge.tick;
  watch().judge.tick = () => {
    throw new Error('stuck');
  };
  for (let i = 0; i < 30; i++) second();
  const early = await next('adjusted, 31 s unjudged', () => {
    fromApp(watch(), { type: 'adjust', watchId, revision: 1, radius: 40 });
    second();
  });
  assert.equal(early.watch.anchor.radius, 40, 'within 45 s: told');
  for (let i = 0; i < 20; i++) second();
  const stuck = await next('adjusted, 52 s unjudged', () => {
    fromApp(watch(), { type: 'adjust', watchId, revision: 2, radius: 50 });
    second();
  });
  assert.deepEqual(stuck, { samples: [] }, 'stuck: left out');
  const weighed = await next('weighed while stuck', () => {
    fromApp(watch(), { type: 'weigh', watchId });
    second();
  });
  assert.deepEqual(weighed, { samples: [] }, 'left out, never null');
  watch().judge.tick = judge;
  const judging = await next('judging again, a minute on', () => {
    time.time.advance(60 * 1000);
    second();
    runtime.parts.uplink.wake();
  });
  assert.deepEqual(judging, { samples: [], watch: null }, 'then none, pending since the state went');
});

test('a watch that could not start is left out of telemetry, never told as none', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir, { anchorOnly: true });
  const broken = {
    withOwnGnss() {
      throw new Error('no clock');
    },
  };
  const { app, runtime, time } = startPlugin(t, { mock, dir, anchor: { clock: broken } });
  const posts = () => mock.requests.filter((r) => r.path === '/telemetry');
  await until(() => posts().length === 1, 'the keepalive');
  assert.equal(runtime.parts.watch, null);
  assert.ok(app.debugLines.includes('the anchor watch could not start: no clock'), app.debugLines.join('\n'));
  await answered(runtime, time);
  time.time.advance(60 * 1000);
  runtime.parts.uplink.wake();
  await until(() => posts().length === 2, 'the next keepalive');
  assert.deepEqual(posts().map((r) => r.body), [{ samples: [] }, { samples: [] }]);
});

test('a saved watch that cannot be used is left out of telemetry, never told as none, until a drop', async (t) => {
  const mock = await saillogger(t);
  const dir = tmpdir(t);
  writeLink(dir, { anchorOnly: true });
  const app = new FakeApp({ dataDir: dir });
  const posts = (from) => mock.requests.slice(from).filter((r) => r.path === '/telemetry');
  const first = startPlugin(t, { mock, dir, app });
  fromApp(first.watch(), DROP);
  await until(() => posts(0).length > 0, 'the first run\'s keepalive');
  await first.runtime.stop();
  fs.writeFileSync(path.join(anchorDir(dir), 'state.json'), '{"v":1,"watch":');

  const from = mock.requests.length;
  const { runtime, watch, second, time } = startPlugin(t, { mock, dir, app });
  await until(() => posts(from).length === 1, 'the keepalive');
  assert.deepEqual(watch().faults(), ['recovery_needed']);
  assert.deepEqual(posts(from)[0].body, { samples: [] }, 'left out, never null');
  await answered(runtime, time);
  time.time.advance(60 * 1000);
  second();
  runtime.parts.uplink.wake();
  await until(() => posts(from).length === 2, 'the next keepalive');
  assert.deepEqual(posts(from)[1].body, { samples: [] });
  fromApp(watch(), DROP);
  second();
  await until(() => posts(from).length === 3, 'the drop told');
  const { watch: dropped } = posts(from)[2].body;
  assert.equal(dropped.type, 'state');
  fromApp(watch(), { type: 'weigh', watchId: dropped.anchor.watchId });
  second();
  await until(() => posts(from).length === 4, 'the weigh told');
  assert.deepEqual(posts(from)[3].body, { samples: [], watch: null }, 'a watch of its own ended: none');
});

test('a telemetry 403 while armed: the watch keeps judging', async (t) => {
  const mock = await saillogger(t, { 'POST /telemetry': { status: 403 } });
  const dir = tmpdir(t);
  writeLink(dir);
  const { app, watch, second } = startPlugin(t, { mock, dir });
  fromApp(watch(), DROP);
  await until(() => /HTTP 403/.test(app.line.status || ''), 'the 403');
  for (let i = 0; i < 13; i++) second(at(EQUATOR, 45));
  assert.equal(watch().judge.state(), 'dragging');
  await until(() => /Anchor watch: dragging\./.test(app.line.status || ''), 'the line');
});

test('the watch port\'s pings carry the time, and while a watch is on, its last check; unpaired, the watch ends before her phones are told', async (t) => {
  const owner = phone({ role: 'owner', member: '7' });
  const mock = await saillogger(t, {
    'GET /configuration': { status: 200, body: { configVersion: 1, serverTime: SERVER_TIME, monitoring: {}, anchorAlarm: { phones: [owner.entry] } } },
  });
  const dir = tmpdir(t);
  writeLink(dir);
  const { runtime, watch, second } = startPlugin(t, { mock, dir, watchPort: { timing: { pingMs: 40 } } });
  await until(() => runtime.parts.watchPort.port !== null && runtime.parts.settings.current.anchorAlarm.phones.length === 1, 'the watch port, and her phones');
  const c = await connect(runtime.parts.watchPort.port);
  assert.equal((await handshake(c, owner, { deviceKeyId: runtime.deviceKey.id })).answer.type, 'welcome');
  const ping = async () => {
    for (let line = await c.next(); line; line = await c.next()) {
      if (line.type === 'ping') return line;
    }
    return null;
  };
  second(EQUATOR);
  await ping(); // one may have been on its way
  assert.deepEqual(await ping(), { type: 'ping', t: watch().clock.wallNow() }, 'no watch on');

  fromApp(watch(), DROP);
  second(EQUATOR);
  const { clock } = watch();
  const checkedAt = clock.wallNow() - (clock.monoNow() - watch().checkedMono);
  assert.equal(typeof checkedAt, 'number');
  await ping();
  assert.deepEqual(await ping(), { type: 'ping', t: watch().clock.wallNow(), checkedAt });

  const port = runtime.parts.watchPort;
  let sessionsWhenEnded = null;
  watch().on('stopping', () => { sessionsWhenEnded = port.sessions.length; });
  runtime.session.onUnlinked(runtime.session);
  await c.waitClosed();
  assert.deepEqual(c.lines.at(-1), { type: 'stopping', reason: 'unpaired' });
  assert.equal(sessionsWhenEnded, 1, 'the watch ended while the session was still open');
});

test('a phone\'s time zone and 12/24-hour setting, from its auth and its phone messages, reach the stereo', async (t) => {
  const owner = phone({ role: 'owner', member: '7' });
  const mock = await saillogger(t, {
    'GET /configuration': { status: 200, body: { configVersion: 1, serverTime: SERVER_TIME, monitoring: {}, anchorAlarm: { phones: [owner.entry] } } },
  });
  const dir = tmpdir(t);
  writeLink(dir);
  const { runtime } = startPlugin(t, { mock, dir });
  const clocks = [];
  const { stereo } = runtime;
  const setPhoneClock = stereo.setPhoneClock.bind(stereo);
  stereo.setPhoneClock = (clock) => {
    clocks.push(clock);
    setPhoneClock(clock);
  };
  await until(() => runtime.parts.watchPort.port !== null && runtime.parts.settings.current.anchorAlarm.phones.length === 1, 'the watch port, and her phones');
  const c = await connect(runtime.parts.watchPort.port);
  assert.equal((await handshake(c, owner, { deviceKeyId: runtime.deviceKey.id })).answer.type, 'welcome');
  c.send({ type: 'phone', phone: 'Test Phone', alerts: true, timeZone: 'Asia/Tokyo', hour12: true });
  await until(() => clocks.length === 2, 'the phone message');
  assert.deepEqual(clocks, [{ timeZone: undefined, hour12: undefined }, { timeZone: 'Asia/Tokyo', hour12: true }]);
});

test('on a clock it does not trust, the watch port\'s pings still carry the watch\'s last check, counted on the same clock as their time', async (t) => {
  const owner = phone({ role: 'owner', member: '7' });
  const mock = await saillogger(t, {
    'GET /configuration': { status: 200, body: { configVersion: 1, serverTime: 0, monitoring: {}, anchorAlarm: { phones: [owner.entry] } } },
  });
  const dir = tmpdir(t);
  writeLink(dir);
  const time = controlledClock(Date.UTC(2020, 0, 1)); // before any time the plugin trusts, and no GNSS time, nor Saillogger's
  const { runtime, watch, second } = startPlugin(t, { mock, dir, time, watchPort: { timing: { pingMs: 40 } } });
  await until(() => runtime.parts.watchPort.port !== null && runtime.parts.settings.current.anchorAlarm.phones.length === 1, 'the watch port, and her phones');
  assert.equal(watch().clock.wallNow(), null, 'no time to trust');
  const c = await connect(runtime.parts.watchPort.port);
  assert.equal((await handshake(c, owner, { deviceKeyId: runtime.deviceKey.id })).answer.type, 'welcome');
  fromApp(watch(), DROP);
  second(EQUATOR);
  time.time.advance(5000); // the last check, 5 s ago
  const pings = c.lines.length;
  await until(() => c.lines.slice(pings).filter((line) => line.type === 'ping').length >= 2, 'pings');
  const ping = c.lines.slice(pings).filter((line) => line.type === 'ping')[1];
  assert.ok(Math.abs(ping.t - Date.now()) < 5000, 'the system\'s time');
  assert.equal(ping.t - ping.checkedAt, 5000);
});
