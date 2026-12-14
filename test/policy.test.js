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
  assert.deepEqual(probes, [5 * MIN, 15 * MIN, 60 * MIN, 60 * MIN]);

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
  p.telemetryResult(403, 0, false, 10 * MIN, MID); // probes then at 15, 30, 90 minutes
  p.telemetryResult(403, 0, false, 15 * MIN, MID);
  p.telemetryResult(403, 0, false, 30 * MIN, MID);
  assert.equal(p.link, LinkState.INACTIVE);
  assert.equal(p.configDue(60 * MIN), true);
  p.configResult(200, 2, 60 * MIN, MID);
  assert.equal(p.link, LinkState.INACTIVE, 'only telemetry ends it');
  assert.equal(p.telemetryDue(89 * MIN), false, 'the probe keeps its deadline');
  assert.equal(p.telemetryDue(90 * MIN), true);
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
