'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Policy, LinkState } = require('../lib/uplink/policy');

const S = 1000;
const MIN = 60 * S;
const MID = 0.5; // randomness at the middle: backoffs land on their base

function started(now = 0) {
  const p = new Policy(now);
  p.configResult(200, 1, now, MID);
  return p;
}

test('at start the configuration goes first, then the metadata', () => {
  const p = new Policy(0);
  assert.equal(p.configDue(0), true);
  assert.equal(p.metadataDue(0, 0), false, 'the configuration goes first');
  assert.equal(p.telemetryDue(0), true);
  p.configResult(200, 7, 0, MID);
  assert.equal(p.configDue(0), false);
  assert.equal(p.configVersion, 7);
  assert.equal(p.metadataDue(0, 0), true);
});

test('a delivered batch is dropped, and a backlog follows sooner than the regular interval', () => {
  const p = started();
  assert.equal(p.telemetryResult(200, 60, true, 0, MID), true);
  assert.equal(p.telemetryDue(29 * S), false);
  assert.equal(p.telemetryDue(30 * S), true);
  assert.equal(p.telemetryResult(200, 3, false, 30 * S, MID), true);
  assert.equal(p.telemetryDue(30 * S + MIN - 1), false);
  assert.equal(p.telemetryDue(30 * S + MIN), true);
  assert.equal(p.link, LinkState.OK);
});

test('with no answer, the retries back off', () => {
  const p = started();
  const waits = [];
  let now = 0;
  for (let i = 0; i < 6; i++) {
    assert.equal(p.telemetryResult(0, 5, false, now, MID), false);
    const next = p.nextTelemetryMs();
    waits.push(next - now);
    now = next;
  }
  assert.deepEqual(waits, [30 * S, 60 * S, 120 * S, 240 * S, 300 * S, 300 * S]);
  assert.equal(p.link, LinkState.RETRYING);
  assert.equal(p.lastStatus, 0);
});

test('the backoff jitter stays within its bounds', () => {
  const low = started();
  low.telemetryResult(503, 1, false, 0, 0);
  const high = started();
  high.telemetryResult(503, 1, false, 0, 1);
  assert.equal(low.nextTelemetryMs(), 24 * S);
  assert.equal(high.nextTelemetryMs(), 36 * S);
});

test('a new sample does not bring a retry forward', () => {
  const p = started();
  p.telemetryResult(503, 1, false, 0, MID);
  p.sampleQueued(10 * S);
  assert.equal(p.telemetryDue(10 * S), false);
  assert.equal(p.telemetryDue(30 * S), true);
});

test('a new sample goes promptly, but not too soon after the last batch', () => {
  const p = started();
  p.telemetryResult(200, 1, false, 0, MID); // next in a minute
  p.sampleQueued(5 * S);
  assert.equal(p.telemetryDue(29 * S), false);
  assert.equal(p.telemetryDue(30 * S), true);
  p.telemetryResult(204, 0, false, 30 * S, MID); // a keepalive does not count as a batch
  p.sampleQueued(31 * S);
  assert.equal(p.telemetryDue(90 * S), true, 'after a keepalive the gap is from the last batch');
});

test('a subscription paused, then active again', () => {
  const p = started();
  assert.equal(p.telemetryResult(403, 10, false, 0, MID), false);
  assert.equal(p.link, LinkState.INACTIVE);
  assert.equal(p.rowsAllowed(), false);
  assert.equal(p.metadataDue(0, 1), false);

  let now = 0;
  const probes = [];
  for (let i = 0; i < 4; i++) {
    const next = p.nextTelemetryMs();
    probes.push(next - now);
    now = next;
    p.telemetryResult(403, 0, false, now, MID);
  }
  assert.deepEqual(probes, [5 * MIN, 5 * MIN, 5 * MIN, 5 * MIN]);

  now = p.nextTelemetryMs();
  p.telemetryResult(204, 0, false, now, MID);
  assert.equal(p.link, LinkState.OK);
  assert.equal(p.rowsAllowed(), true);
  assert.equal(p.telemetryDue(now), true);
  assert.equal(p.metadataDue(now, 1), true);
});

test('a refused or unknown Collector ID halts everything until a configuration check succeeds', () => {
  for (const [status, state] of [[401, LinkState.UNAUTHORIZED], [404, LinkState.UNKNOWN_COLLECTOR]]) {
    const p = started();
    p.telemetryResult(status, 5, false, 0, MID);
    assert.equal(p.link, state);
    assert.equal(p.telemetryDue(10 * MIN), false);
    assert.equal(p.metadataDue(10 * MIN, 0), false);
    assert.equal(p.configDue(59 * MIN), false);
    assert.equal(p.configDue(60 * MIN), true);
    p.configResult(404, -1, 60 * MIN, MID);
    assert.equal(p.configDue(60 * MIN + 59 * MIN), false);
    assert.equal(p.configDue(120 * MIN), true);
    p.configResult(200, 3, 120 * MIN, MID);
    assert.equal(p.link, LinkState.OK);
    assert.equal(p.telemetryDue(120 * MIN), true);
    assert.equal(p.metadataDue(120 * MIN, 0), true);
  }
});

test('a rejected batch is split until the bad sample is found, and that sample is dropped', () => {
  const p = started();
  let now = 0;
  const limits = [];
  let rows = 60;
  while (rows > 1) {
    assert.equal(p.telemetryResult(400, rows, true, now, MID), false);
    rows = p.batchLimit;
    limits.push(rows);
    now = p.nextTelemetryMs();
  }
  assert.deepEqual(limits, [30, 15, 7, 3, 1]);
  assert.equal(p.telemetryResult(400, 1, true, now, MID), false);
  now = p.nextTelemetryMs();
  assert.equal(p.telemetryResult(400, 1, true, now, MID), false);
  now = p.nextTelemetryMs();
  assert.equal(p.telemetryResult(400, 1, true, now, MID), true, 'dropped');
  now = p.nextTelemetryMs();
  assert.equal(p.telemetryResult(200, 1, true, now, MID), true);
  assert.equal(p.batchLimit, 60, 'a 200 restores the full batch');
});

test('a batch too large is split too; a rejected keepalive is retried later, not split', () => {
  const p = started();
  p.telemetryResult(413, 60, false, 0, MID);
  assert.equal(p.batchLimit, 30);
  const q = started();
  q.telemetryResult(400, 0, false, 0, MID);
  assert.equal(q.batchLimit, 60);
  assert.equal(q.nextTelemetryMs(), 30 * S);
});

test('a request to slow down holds back new samples too', () => {
  const p = started();
  p.telemetryResult(429, 10, false, 0, MID);
  p.sampleQueued(1 * S);
  assert.equal(p.telemetryDue(29 * S), false);
  assert.equal(p.telemetryDue(30 * S), true);
  assert.equal(p.link, LinkState.OK);
});

test('metadata goes periodically, when new readings appear, and when asked', () => {
  const p = started();
  assert.equal(p.metadataDue(0, 1), true);
  p.metadataResult(200, 1, 0, MID);
  assert.equal(p.metadataDue(30 * S, 2), false);
  assert.equal(p.metadataDue(MIN, 2), true, 'the readings Signal K fills in after a start go after a minute');
  p.metadataResult(200, 2, MIN, MID);
  assert.equal(p.metadataDue(5 * MIN, 3), false, 'after that, new keys settle for 5 minutes');
  assert.equal(p.metadataDue(6 * MIN, 3), true);
  p.metadataResult(200, 2, 5 * MIN, MID);
  p.metadataWanted();
  assert.equal(p.metadataDue(5 * MIN + 1, 2), true, 'the server asked');
  p.metadataResult(200, 2, 6 * MIN, MID);
  assert.equal(p.metadataDue(65 * MIN, 2), false);
  assert.equal(p.metadataDue(66 * MIN, 2), true, 'hourly');
});

test('metadata retries wait for their deadline, whatever asks', () => {
  const p = started();
  p.metadataResult(0, 1, 0, MID);
  p.metadataWanted();
  assert.equal(p.metadataDue(29 * S, 1), false);
  assert.equal(p.metadataDue(30 * S, 1), true);
  p.metadataResult(429, 1, 30 * S, MID);
  assert.equal(p.metadataDue(89 * S, 1), false);
  assert.equal(p.metadataDue(90 * S, 1), true);
});

test('a newer configuration version seen in an answer fetches the configuration', () => {
  const p = started();
  p.configVersionSeen(1);
  assert.equal(p.configDue(0), false);
  p.configVersionSeen(5);
  assert.equal(p.configDue(0), true);
  p.configResult(200, 4, 0, MID); // older than the version seen
  assert.equal(p.configDue(4 * MIN), false);
  assert.equal(p.configDue(5 * MIN), true);
  p.configResult(200, 5, 5 * MIN, MID);
  assert.equal(p.configDue(10 * MIN), false);
});

test('a configuration in hand is fetched again every hour, and the loop wakes for it', () => {
  const p = started();
  p.setIntervals(3600, 86400);
  p.metadataResult(200, 1, 30 * MIN, MID);
  p.telemetryResult(204, 0, false, 30 * MIN, MID);
  assert.equal(p.nextWakeMs(30 * MIN, 1), 60 * MIN);
  assert.equal(p.configDue(59 * MIN), false);
  assert.equal(p.configDue(60 * MIN), true);
  p.configResult(200, 1, 60 * MIN, MID);
  assert.equal(p.configDue(119 * MIN), false);
  assert.equal(p.configDue(120 * MIN), true);
});

test('a configuration check that gets no answer backs off on its own, whatever the keepalives get', () => {
  const p = started();
  const fail = (at) => {
    p.configResult(503, -1, at, MID);
    p.telemetryResult(204, 0, false, at + 10 * S, MID); // a keepalive answered meanwhile
  };
  fail(60 * MIN);
  assert.equal(p.configDue(60 * MIN + 29 * S), false);
  assert.equal(p.configDue(60 * MIN + 30 * S), true);
  fail(61 * MIN);
  assert.equal(p.configDue(61 * MIN + 59 * S), false);
  assert.equal(p.configDue(62 * MIN), true);
  fail(62 * MIN);
  assert.equal(p.configDue(63 * MIN + 59 * S), false);
  assert.equal(p.configDue(64 * MIN), true);
  p.configResult(200, 1, 64 * MIN, MID);
  assert.equal(p.configDue(123 * MIN), false);
  assert.equal(p.configDue(124 * MIN), true);
});

test('with a cached configuration, a first fetch that fails is tried again after its own wait', () => {
  const p = new Policy(0);
  p.configLoaded(3);
  p.configResult(429, -1, 0, MID);
  assert.equal(p.configDue(4 * MIN), false);
  assert.equal(p.configDue(5 * MIN), true);
});

test('while the link is inactive the configuration is still fetched hourly, and its answer leaves the link as it is', () => {
  const p = started();
  p.telemetryResult(403, 0, false, 58 * MIN, MID); // the next probe at 63 minutes
  assert.equal(p.link, LinkState.INACTIVE);
  assert.equal(p.configDue(60 * MIN), true);
  p.configResult(200, 2, 60 * MIN, MID);
  assert.equal(p.link, LinkState.INACTIVE, 'only telemetry ends it');
  assert.equal(p.telemetryDue(62 * MIN), false, 'the probe keeps its deadline');
  assert.equal(p.telemetryDue(63 * MIN), true);
  assert.equal(p.configDue(119 * MIN), false);
  assert.equal(p.configDue(120 * MIN), true);
});

test('while the link is inactive, a configuration answer leaves the probes\' backoff as it is', () => {
  const p = started();
  p.telemetryResult(403, 0, false, 0, MID);
  p.telemetryResult(503, 0, false, 5 * MIN, MID); // probes answered with errors: 30 s, then 60 s
  p.telemetryResult(503, 0, false, 5 * MIN + 30 * S, MID);
  p.configResult(200, 1, 5 * MIN + 40 * S, MID);
  assert.equal(p.link, LinkState.INACTIVE);
  assert.equal(p.telemetryDue(6 * MIN + 29 * S), false, 'the backoff holds');
  p.telemetryResult(503, 0, false, 6 * MIN + 30 * S, MID);
  assert.equal(p.telemetryDue(8 * MIN + 29 * S), false, 'and keeps growing: 2 min');
  assert.equal(p.telemetryDue(8 * MIN + 30 * S), true);
});

test('without an answer the cached configuration does not unlock the metadata', () => {
  const p = new Policy(0);
  p.configLoaded(3);
  p.configResult(0, -1, 0, MID);
  assert.equal(p.metadataDue(MIN, 0), false);
  p.configResult(500, -1, 5 * MIN, MID);
  assert.equal(p.metadataDue(5 * MIN, 0), false, 'a server error is no answer either');
  p.configResult(429, -1, 6 * MIN, MID);
  assert.equal(p.metadataDue(6 * MIN, 0), true, 'an answered refusal falls back to the cached copy');
});

test('nextWakeMs is the earliest thing due', () => {
  const p = started();
  p.metadataResult(200, 1, 0, MID);
  p.telemetryResult(200, 1, false, 0, MID);
  assert.equal(p.nextWakeMs(0, 1), MIN);
  assert.equal(p.nextWakeMs(0, 2), MIN, 'the telemetry, and the first new keys, a minute on');
  p.telemetryResult(404, 0, false, MIN, MID);
  assert.equal(p.nextWakeMs(MIN, 1), 61 * MIN);
});

test('a configuration wanted at once is fetched at once, a minute after the last at the soonest, and never before a retry\'s deadline, until one arrives', () => {
  const p = started();
  p.setIntervals(3600, 86400);
  p.metadataResult(200, 1, 0, MID);
  p.telemetryResult(204, 0, false, 0, MID);
  assert.equal(p.configDue(30 * S), false);
  p.configWanted();
  assert.equal(p.configDue(59 * S), false, 'a minute after the last');
  assert.equal(p.nextWakeMs(30 * S, 1), MIN, 'the loop wakes for it');
  assert.equal(p.configDue(MIN), true);
  p.configResult(200, 1, MIN, MID);
  assert.equal(p.configDue(2 * MIN), false, 'once');
  assert.equal(p.configDue(60 * MIN), false, 'then hourly again');
  assert.equal(p.configDue(61 * MIN), true);

  p.configWanted();
  assert.equal(p.configDue(2 * MIN), true);
  p.configResult(0, -1, 2 * MIN, MID); // no answer: a retry, in 30 s
  assert.equal(p.configDue(2 * MIN + 59 * S), false, 'a minute after the last');
  assert.equal(p.configDue(3 * MIN), true, 'still wanted');
  p.configResult(200, 2, 3 * MIN, MID);
  assert.equal(p.configDue(5 * MIN), false, 'no longer wanted once one arrived');
});

test('a configuration wanted while the Collector ID is refused waits for the hourly check', () => {
  const p = started();
  p.telemetryResult(401, 0, false, 0, MID);
  p.configWanted();
  assert.equal(p.configDue(10 * MIN), false);
  assert.equal(p.configDue(60 * MIN), true);
});

// The anchor watch as its summary tells it (Watch.summary()): a key that changes with it, and whether its alarm sounds.
const ON = { key: 'w1', sounding: false };
const SOUNDING = { key: 'w1 raised', sounding: true };

test('while a watch is on, telemetry goes at least once a minute, whatever the interval; without one, at the interval', () => {
  const p = started();
  p.setIntervals(300, 3600);
  p.telemetryResult(204, 0, false, 0, MID);
  assert.equal(p.telemetryDue(299 * S), false, 'no watch: every 5 minutes, as before');
  assert.equal(p.telemetryDue(300 * S), true);
  p.watchSeen(300 * S, ON);
  p.telemetryResult(204, 0, false, 300 * S, MID);
  assert.equal(p.telemetryDue(359 * S), false);
  assert.equal(p.telemetryDue(360 * S), true, 'a watch on: every minute');
  p.telemetryResult(200, 3, false, 360 * S, MID);
  assert.equal(p.telemetryDue(419 * S), false);
  assert.equal(p.telemetryDue(420 * S), true, 'after a batch too');
  p.watchSeen(420 * S, null);
  p.telemetryResult(204, 0, false, 420 * S, MID);
  assert.equal(p.telemetryDue(719 * S), false, 'the watch over: every 5 minutes again');
  assert.equal(p.telemetryDue(720 * S), true);
});

test('a change of the watch sends telemetry at once, within the drain gap too; the same watch again does not', () => {
  const p = started();
  p.telemetryResult(200, 60, true, 0, MID); // a batch with more behind it: the next in 30 s
  p.sampleQueued(1 * S);
  assert.equal(p.telemetryDue(1 * S), false, 'a sample waits for the drain gap');
  let now = 1 * S;
  for (const [what, watch] of [['dropped', ON], ['adjusted', { key: 'w1 r2', sounding: false }], ['an alarm raised', SOUNDING],
    ['silenced', { key: 'w1 silenced', sounding: false }], ['weighed', null], ['dropped again', { key: 'w2', sounding: false }]]) {
    assert.equal(p.watchSeen(now, watch), true, what);
    assert.equal(p.telemetryDue(now), true, `${what}: at once`);
    p.telemetryResult(200, 60, true, now, MID);
    now += 1 * S;
    assert.equal(p.watchSeen(now, watch && { ...watch }), false, `${what}: then the same`);
    assert.equal(p.telemetryDue(now), false, `${what}: the drain gap holds`);
  }
  assert.equal(p.watchSeen(now, null), true);
  assert.equal(p.watchSeen(now, null), false, 'none, then none');
});

test('a change of the watch waits for a retry\'s deadline, at most 30 s away while its alarm sounds', () => {
  const p = started();
  let now = 0;
  for (let i = 0; i < 4; i++) {
    p.telemetryResult(503, 0, false, now, MID);
    now = p.nextTelemetryMs();
  }
  p.telemetryResult(503, 0, false, now, MID); // the next in 5 minutes
  assert.equal(p.nextTelemetryMs(), now + 5 * MIN);
  assert.equal(p.watchSeen(now + 10 * S, ON), true);
  assert.equal(p.nextTelemetryMs(), now + 5 * MIN, 'dropped: the retry keeps its deadline');
  assert.equal(p.watchSeen(now + 20 * S, SOUNDING), true);
  assert.equal(p.telemetryDue(now + 49 * S), false);
  assert.equal(p.telemetryDue(now + 50 * S), true, 'an alarm raised: 30 s later at most');

  const r = started();
  r.setIntervals(300, 3600);
  r.telemetryResult(422, 0, false, 0, MID); // refused: retried 5 minutes later
  assert.equal(r.watchSeen(10 * S, SOUNDING), true);
  r.sampleQueued(11 * S);
  assert.equal(r.telemetryDue(39 * S), false);
  assert.equal(r.telemetryDue(40 * S), true, 'an alarm raised: 30 s later at most, and a sample does not push it back');

  const q = started();
  q.telemetryResult(429, 0, false, 0, MID);
  q.watchSeen(1 * S, SOUNDING);
  assert.equal(q.telemetryDue(29 * S), false, 'a request to slow down holds');
  assert.equal(q.telemetryDue(30 * S), true);
});

test('while the watch\'s alarm sounds, a telemetry retry waits 30 s at most; then the backoff again; a halt keeps its time', () => {
  const p = started();
  p.watchSeen(0, SOUNDING);
  let now = 0;
  const waits = [];
  for (const status of [0, 503, 500, 0, 0, 0]) {
    p.telemetryResult(status, 5, false, now, 1); // the jitter at its highest
    const next = p.nextTelemetryMs();
    waits.push(next - now);
    now = next;
  }
  assert.deepEqual(waits, [30 * S, 30 * S, 30 * S, 30 * S, 30 * S, 30 * S]);
  assert.equal(p.link, LinkState.RETRYING);
  p.watchSeen(now, { key: 'w1 silenced', sounding: false });
  p.telemetryResult(0, 5, false, now, MID);
  assert.equal(p.nextTelemetryMs() - now, 5 * MIN, 'silenced: the backoff again');

  const r = started();
  r.watchSeen(0, SOUNDING);
  now = 0;
  for (const [status, rows] of [[400, 0], [413, 0], [422, 0], [400, 1], [400, 1]]) {
    r.telemetryResult(status, rows, false, now, MID);
    assert.equal(r.nextTelemetryMs() - now, 30 * S, `HTTP ${status} to ${rows} sample(s): its retry 30 s later at most`);
    now = r.nextTelemetryMs();
  }

  const q = started();
  q.watchSeen(0, SOUNDING);
  q.telemetryResult(401, 0, false, 0, MID);
  assert.equal(q.watchSeen(1 * MIN, { key: 'w1 resounded', sounding: true }), true);
  assert.equal(q.telemetryDue(1 * MIN), false, 'the alarm does not hurry a halt');
  assert.equal(q.watchSeen(2 * MIN, null), true);
  assert.equal(q.telemetryDue(2 * MIN), false, 'nor does its end');
});

test('an inactive link is tried again every minute while a watch is on, every 30 s while its alarm sounds, then every 5 minutes again', () => {
  const p = started();
  p.telemetryResult(403, 5, false, 0, MID);
  p.telemetryResult(403, 0, false, 5 * MIN, MID);
  assert.equal(p.nextTelemetryMs(), 10 * MIN);
  p.watchSeen(6 * MIN, ON);
  p.telemetryResult(403, 0, false, 6 * MIN, MID);
  assert.equal(p.nextTelemetryMs(), 7 * MIN);
  p.watchSeen(6 * MIN + 10 * S, SOUNDING);
  p.telemetryResult(403, 0, false, 6 * MIN + 10 * S, MID);
  assert.equal(p.nextTelemetryMs(), 6 * MIN + 40 * S, 'its alarm sounding');
  assert.equal(p.link, LinkState.INACTIVE);
  p.watchSeen(6 * MIN + 20 * S, null);
  p.telemetryResult(403, 0, false, 6 * MIN + 20 * S, MID);
  assert.equal(p.nextTelemetryMs(), 11 * MIN + 20 * S, 'the watch over');
});

test('after a 403 a change of the watch is told at once; after no answer it waits for the retry', () => {
  const p = started();
  p.telemetryResult(403, 5, false, 0, MID);
  let now = 0;
  for (const [what, watch] of [['dropped', ON], ['an alarm raised', SOUNDING], ['silenced', { key: 'w1 silenced', sounding: false }], ['weighed', null]]) {
    now += 10 * S;
    p.watchSeen(now, watch);
    assert.equal(p.telemetryDue(now), true, what);
    p.telemetryResult(403, 0, false, now, MID);
    assert.equal(p.telemetryDue(now + 9 * S), false, `${what}: then no sooner than before`);
  }
  p.watchSeen(now, ON);
  p.telemetryResult(503, 0, false, now, MID); // the next in 30 s
  p.watchSeen(now + 10 * S, SOUNDING);
  assert.equal(p.telemetryDue(now + 29 * S), false);
  assert.equal(p.telemetryDue(now + 30 * S), true);
});
