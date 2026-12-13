'use strict';

/*
 * Runs the fix sequences in test/fixtures/anchor-sequences/ against the
 * anchor watch, second by second: in memory, on disk, and inside the
 * paired plugin, the fixes passing through Signal K's input handlers.
 *
 * A file: { v: 1, stepMs: 1000, wall0, initial: { armed: { watch, lat, lon,
 * radiusM } } or {}, rows }. A row: { s, repeat?, restart?, wallStepMs?,
 * fixes?, commands?, expect }.
 *
 *   - The rows cover every second from the first, once each. `repeat` makes
 *     a row stand for that many seconds, each with the same fixes.
 *   - At second s: a restart (true: after a clean stop; "crash": without
 *     one) and the first drop at s·1000 − 999 ms; `wallStepMs` moves the
 *     wall clock alone; each fix at s·1000 + offsetMs (−999 to 0); the tick
 *     at s·1000; then the commands.
 *   - A fix: { src, lat, lon } or { src, position: null }, with method,
 *     integrity, satellites, hdop, headingTrueRad, headingMagneticRad,
 *     variationRad and offsetMs as given; its values go in its own order.
 *   - A command: { actor, body, watch? }. In the body, `watchId` and the
 *     incidents' ids are aliases; `watch` is the alias of the watch a drop
 *     makes.
 *   - expect, after the row: { state, incidents: [[alias, kind, "active" or
 *     "cleared", audible, sounding, silenceLeft]], alarms: [[action, alias,
 *     sounding]], median?, furthest?, result? }. An incident's alias is set
 *     by the alarm that raises it. In a repeated row, silenceLeft is the
 *     first second's and counts down.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Clock } = require('../lib/clock');
const { Watch } = require('../lib/anchor/watch');
const { MemoryStateStore } = require('../lib/anchor/store');
const { MemoryLog } = require('../lib/anchor/log');
const { Runtime } = require('../lib/runtime');
const { LinkFile, newLink, LINK_FILE } = require('../lib/pairing/link-file');
const { fakeServer } = require('./helpers/fake-server');
const { FakeApp, testRuntime } = require('./helpers/fakes');
const { tmpdir } = require('./helpers/tmp');
const { SELF } = require('./helpers/anchor');

const DIR = path.join(__dirname, 'fixtures', 'anchor-sequences');
const PATHS = {
  method: 'navigation.gnss.methodQuality',
  integrity: 'navigation.gnss.integrity',
  satellites: 'navigation.gnss.satellites',
  hdop: 'navigation.gnss.horizontalDilution',
  headingTrueRad: 'navigation.headingTrue',
  headingMagneticRad: 'navigation.headingMagnetic',
  variationRad: 'navigation.magneticVariation',
};
const FIX_KEYS = new Set(['src', 'lat', 'lon', 'position', 'offsetMs', ...Object.keys(PATHS)]);
const ROW_KEYS = new Set(['s', 'repeat', 'restart', 'wallStepMs', 'fixes', 'commands', 'expect']);
const EXPECT_KEYS = new Set(['state', 'incidents', 'alarms', 'median', 'furthest', 'result']);

/** Throws when the file is not a sequence the runner can run. */
function validate(file, name) {
  const fail = (message) => {
    throw new Error(`${name}: ${message}`);
  };
  if (file.v !== 1 || file.stepMs !== 1000 || !Number.isFinite(Date.parse(file.wall0))) fail('v, stepMs or wall0');
  if (!Array.isArray(file.rows) || !file.rows.length) fail('no rows');
  const watches = new Set();
  const incidents = new Set();
  const armed = file.initial && file.initial.armed;
  if (armed) watches.add(armed.watch);
  let next = file.rows[0].s;
  if (!Number.isInteger(next) || next < 0) fail('the first second');
  for (const row of file.rows) {
    const at = `at ${row.s} s`;
    for (const key of Object.keys(row)) if (!ROW_KEYS.has(key)) fail(`${at}: ${key}?`);
    if (row.s > next) fail(`missing seconds ${next} to ${row.s - 1}`);
    if (row.s < next) fail(`${at}: overlaps the row before`);
    const count = row.repeat === undefined ? 1 : row.repeat;
    if (!Number.isInteger(count) || count < 1) fail(`${at}: repeat`);
    if (count > 1 && (row.restart || row.wallStepMs || row.commands)) fail(`${at}: only fixes repeat`);
    if (row.restart !== undefined && row.restart !== true && row.restart !== 'crash') fail(`${at}: restart`);
    next = row.s + count;
    for (const fix of row.fixes || []) {
      for (const key of Object.keys(fix)) if (!FIX_KEYS.has(key)) fail(`${at}: fix ${key}?`);
      if (typeof fix.src !== 'string') fail(`${at}: a fix without src`);
      if (!('position' in fix) && !(Number.isFinite(fix.lat) && Number.isFinite(fix.lon))) fail(`${at}: a fix without a position`);
      if (fix.offsetMs !== undefined && !(Number.isInteger(fix.offsetMs) && fix.offsetMs >= -999 && fix.offsetMs <= 0)) fail(`${at}: offsetMs`);
    }
    const expect = row.expect;
    if (!expect || typeof expect.state !== 'string' || !Array.isArray(expect.incidents) || !Array.isArray(expect.alarms)) fail(`${at}: expect`);
    for (const key of Object.keys(expect)) if (!EXPECT_KEYS.has(key)) fail(`${at}: expect ${key}?`);
    for (const [action, alias] of expect.alarms) {
      if (action !== 'raised') continue;
      if (incidents.has(alias)) fail(`${at}: ${alias} raised again`);
      incidents.add(alias);
    }
    for (const command of row.commands || []) {
      const body = command.body || {};
      if (body.watchId !== undefined && !watches.has(body.watchId)) fail(`${at}: watch ${body.watchId} not defined`);
      for (const target of Array.isArray(body.incidents) ? body.incidents : []) {
        if (!incidents.has(target.id)) fail(`${at}: incident ${target.id} not defined`);
      }
      if (command.watch !== undefined) watches.add(command.watch);
    }
    if ((expect.result !== undefined) && (row.commands || []).length !== 1) fail(`${at}: a result needs one command`);
    for (const [alias] of expect.incidents) if (!incidents.has(alias)) fail(`${at}: incident ${alias} not defined`);
    for (const [, alias] of expect.alarms) if (!incidents.has(alias)) fail(`${at}: incident ${alias} not defined`);
  }
}

/** A fix as Signal K delivers it: one update, its values in the fix's order. */
function fixDelta(fix, timestamp) {
  const values = [];
  for (const key of Object.keys(fix)) {
    if (key === 'lat') values.push({ path: 'navigation.position', value: { latitude: fix.lat, longitude: fix.lon } });
    else if (key === 'position') values.push({ path: 'navigation.position', value: null });
    else if (PATHS[key]) values.push({ path: PATHS[key], value: fix[key] });
  }
  return { context: SELF, updates: [{ $source: fix.src, timestamp, values }] };
}

/**
 * The watch, kept in memory or in files, rebuilt at each restart from what
 * it kept.
 */
function watchEngine(t, { files }) {
  const time = { mono: 0, wall: 0 };
  const dir = files ? path.join(tmpdir(t), 'anchor-watch') : null;
  const store = files ? null : new MemoryStateStore();
  const watchLog = files ? null : new MemoryLog({ wall: () => engine.clock.wallNow() });
  const abandoned = [];
  let ids = 0;
  const engine = {
    clock: null,
    watch: null,
    alarms: [],
    /** A new run: the monotonic clock from 1000 at `seqMs`. */
    run(seqMs) {
      const base = seqMs;
      this.clock = new Clock({ now: () => time.wall, monotonic: () => 1000 + time.mono - base });
      const w = new Watch({
        app: { selfContext: SELF },
        clock: this.clock,
        dir,
        autoTick: false,
        newId: () => `x${++ids}`,
        store,
        watchLog,
      });
      w.on('alarm', (a) => this.alarms.push([a.action, a.incident.id, a.incident.sounding]));
      this.watch = w;
      w.start();
    },
    at(seqMs, wall) {
      time.mono = seqMs;
      time.wall = wall;
    },
    restart(kind, seqMs) {
      if (kind === 'crash') abandoned.push(this.watch);
      else this.watch.stop();
      this.run(seqMs);
    },
    deliver(delta) {
      this.watch.onDelta(delta);
      this.watch.readings.handleDelta(delta);
    },
    finish() {
      this.watch.stop();
      for (const w of abandoned) if (w.log) w.log.close();
    },
  };
  return engine;
}

const SERVER_TIME = 1765000000000;
const SAILLOGGER = {
  'GET /configuration': { status: 200, body: { configVersion: 1, serverTime: SERVER_TIME, monitoring: {} } },
  'POST /metadata': { status: 200 },
  'POST /telemetry': { status: 204 },
};

/**
 * The paired plugin on a data directory, its watch ticked by the runner:
 * fixes through the input handlers and subscriptions of a Signal K. A clean
 * restart stops the plugin and starts it again; a crash leaves its watch
 * as it was and starts the plugin on a new Signal K.
 */
async function pluginEngine(t) {
  const mock = fakeServer(SAILLOGGER);
  const url = await mock.listen();
  t.after(() => mock.close());
  const time = { mono: 0, wall: 0 };
  const dir = tmpdir(t);
  new LinkFile(path.join(dir, LINK_FILE)).write(newLink({ source: 'app', collectorId: 'TESTCOLLECTOR1234X', anchorOnly: true, label: 'Test Boat' }));
  let app = new FakeApp({ dataDir: dir });
  let ids = 0;
  const engine = {
    clock: null,
    watch: null,
    runtime: null,
    alarms: [],
    run(seqMs) {
      const base = seqMs;
      this.clock = new Clock({ now: () => time.wall, monotonic: () => 1000 + time.mono - base });
      const runtime = new Runtime(app, {}, testRuntime({
        env: { SAILLOGGER_API_URL: url },
        clock: this.clock,
        anchor: {
          autoTick: false,
          newId: () => `x${++ids}`,
          listeners: { alarm: (a) => this.alarms.push([a.action, a.incident.id, a.incident.sounding]) },
        },
      }));
      this.runtime = runtime;
      t.after(() => runtime.stop());
      assert.equal(runtime.start(), true);
      assert.ok(runtime.parts && runtime.parts.watch, `the watch started: ${app.debugLines.slice(-3).join(' / ')}`);
      this.watch = runtime.parts.watch;
    },
    at(seqMs, wall) {
      time.mono = seqMs;
      time.wall = wall;
    },
    async restart(kind, seqMs) {
      if (kind === 'crash') {
        // The watch does and writes nothing more, its plugin stopping around it.
        this.watch._stopped = true;
        if (this.watch.log) this.watch.log.close();
        await this.runtime.stop();
        app = new FakeApp({ dataDir: dir });
      } else {
        await this.runtime.stop();
      }
      this.run(seqMs);
    },
    deliver(delta) {
      assert.equal(app.pushDelta(delta), delta);
    },
    async finish() {
      await this.runtime.stop();
    },
  };
  return engine;
}

function round2(value) {
  return value === null || value === undefined ? null : Math.round(value * 100) / 100;
}

async function runSequence(t, name, file, makeEngine) {
  const engine = await makeEngine(t);
  const wall0 = Date.parse(file.wall0);
  let wallStep = 0;
  const incidentAlias = new Map(); // actual id -> alias
  const incidentId = new Map(); // alias -> actual id
  const watchId = new Map(); // alias -> actual id
  const alias = (id) => incidentAlias.get(id) || `?${id}`;
  const at = (seqMs) => engine.at(seqMs, wall0 + seqMs + wallStep);

  const first = file.rows[0].s * 1000 - 999;
  at(first);
  engine.run(first);
  const armed = file.initial && file.initial.armed;
  if (armed) {
    const result = engine.watch.execute({
      id: 'initial',
      command: 'anchor.set',
      radius: armed.radiusM,
      placement: { type: 'position', position: { lat: armed.lat, lon: armed.lon }, kind: 'coordinates' },
    }, { via: 'app' }, { deadline: engine.watch.clock.monoNow() + 60000 });
    assert.equal(result.status, 'applied', `${name}: the first drop`);
    watchId.set(armed.watch, result.watchId);
  }

  for (const row of file.rows) {
    const count = row.repeat || 1;
    for (let k = 0; k < count; k++) {
      const s = row.s + k;
      engine.alarms = [];
      if (row.restart) {
        at(s * 1000 - 999);
        await engine.restart(row.restart, s * 1000 - 999);
      }
      if (row.wallStepMs) wallStep += row.wallStepMs;
      const fixes = (row.fixes || []).map((fix, i) => ({ fix, i, ms: s * 1000 + (fix.offsetMs || 0) }))
        .sort((a, b) => a.ms - b.ms || a.i - b.i);
      for (const { fix, ms } of fixes) {
        at(ms);
        engine.deliver(fixDelta(fix, new Date(wall0 + ms).toISOString()));
      }
      at(s * 1000);
      engine.watch.tick();
      const results = [];
      for (const command of row.commands || []) {
        const body = JSON.parse(JSON.stringify(command.body));
        if (body.watchId !== undefined) body.watchId = watchId.get(body.watchId);
        if (Array.isArray(body.incidents)) body.incidents = body.incidents.map((i) => ({ ...i, id: incidentId.get(i.id) }));
        const result = engine.watch.execute(body, command.actor || {}, { deadline: engine.watch.clock.monoNow() + 60000 });
        if (command.watch !== undefined && result.watchId) watchId.set(command.watch, result.watchId);
        results.push(result);
      }

      const expect = row.expect;
      engine.alarms.forEach(([action, id], i) => {
        const wanted = expect.alarms[i];
        if (action === 'raised' && !incidentAlias.has(id) && wanted && wanted[0] === 'raised' && !incidentId.has(wanted[1])) {
          incidentAlias.set(id, wanted[1]);
          incidentId.set(wanted[1], id);
        }
      });
      const now = engine.clock.monoNow();
      const actual = {
        state: engine.watch.judge.state(),
        incidents: engine.watch.judge.incidents(now).map((i) => [
          alias(i.id), i.kind, i.condition ? 'active' : 'cleared', i.audible, i.sounding, i.silenced ? i.silenced.left : 0,
        ]),
        alarms: engine.alarms.map(([action, id, sounding]) => [action, alias(id), sounding]),
      };
      const wanted = {
        state: expect.state,
        incidents: expect.incidents.map(([a, kind, condition, audible, sounding, left]) => [
          a, kind, condition, audible, sounding, audible ? left : Math.max(0, left - k),
        ]),
        alarms: expect.alarms,
      };
      if ('median' in expect) {
        actual.median = round2(engine.watch.judge.tickMedian && engine.watch.judge.tickMedian.m);
        wanted.median = expect.median;
      }
      if ('furthest' in expect) {
        actual.furthest = round2(engine.watch.judge.furthest && engine.watch.judge.furthest.distance);
        wanted.furthest = expect.furthest;
      }
      if ('result' in expect) {
        const { status, reason } = results[0];
        actual.result = reason ? { status, reason } : { status };
        wanted.result = expect.result;
      }
      assert.deepStrictEqual(actual, wanted, `${name}, ${s} s`);
    }
  }
  await engine.finish();
}

const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort();

test('the sequences are there, and well formed', () => {
  assert.equal(files.length, 12);
  for (const f of files) validate(JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')), f);
});

test('the runner refuses a file with missing seconds, overlapping rows or an alias not defined', () => {
  const base = () => ({
    v: 1,
    stepMs: 1000,
    wall0: '2030-01-01T00:00:00Z',
    initial: { armed: { watch: 'W1', lat: 0, lon: -140, radiusM: 30 } },
    rows: [
      { s: 0, repeat: 2, expect: { state: 'acquiring', incidents: [], alarms: [] } },
      { s: 2, expect: { state: 'acquiring', incidents: [], alarms: [] } },
    ],
  });
  validate(base(), 'base');
  const gap = base();
  gap.rows[1].s = 3;
  assert.throws(() => validate(gap, 'gap'), /missing seconds 2 to 2/);
  const overlap = base();
  overlap.rows[1].s = 1;
  assert.throws(() => validate(overlap, 'overlap'), /overlaps/);
  const undefinedIncident = base();
  undefinedIncident.rows[1].expect.incidents = [['D1', 'drag', 'active', true, 1, 0]];
  assert.throws(() => validate(undefinedIncident, 'alias'), /incident D1 not defined/);
  const undefinedWatch = base();
  undefinedWatch.rows[1].commands = [{ body: { command: 'anchor.raise', watchId: 'W2' } }];
  assert.throws(() => validate(undefinedWatch, 'watch'), /watch W2 not defined/);
});

test('the runner fails on an event the file does not expect', async (t) => {
  const file = {
    v: 1,
    stepMs: 1000,
    wall0: '2030-01-01T00:00:00Z',
    initial: { armed: { watch: 'W1', lat: 0, lon: -140, radiusM: 30 } },
    rows: [{ s: 0, repeat: 61, expect: { state: 'acquiring', incidents: [], alarms: [] } }],
  };
  validate(file, 'unexpected');
  await assert.rejects(runSequence(t, 'unexpected', file, (tt) => watchEngine(tt, { files: false })), /unexpected, 60 s/);
});

for (const f of files) {
  const name = f.replace(/\.json$/, '');
  const file = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
  test(`${name}, in memory`, (t) => runSequence(t, name, file, (tt) => watchEngine(tt, { files: false })));
  test(`${name}, on disk`, (t) => runSequence(t, name, file, (tt) => watchEngine(tt, { files: true })));
  test(`${name}, in the plugin`, (t) => runSequence(t, name, file, pluginEngine));
}
