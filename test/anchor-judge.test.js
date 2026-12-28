'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const geo = require('../lib/anchor/geo');
const { Judge, insideBy, randomId } = require('../lib/anchor/judge');
const { EQUATOR, at } = require('./helpers/anchor');

/** A judge with a watch at EQUATOR, and a tick with a sample `meters` east of the anchor (or none). */
function setup({ radius = 30, anchor = EQUATOR } = {}) {
  let n = 0;
  const judge = new Judge({ newId: () => `I${++n}` });
  judge.drop(0, { anchor, radius });
  const tick = (T, meters, { source = 'A', arrived = T, from = anchor } = {}) => judge.tick(
    T,
    meters === null || meters === undefined ? null : { source, position: at(from, meters), at: arrived },
  );
  /** Ticks every second from `from` to `to` (inclusive), all at `meters`, collecting the events. */
  const run = (fromS, toS, meters, options) => {
    const events = [];
    for (let s = fromS; s <= toS; s++) events.push(...tick(s * 1000, meters, options).map((e) => ({ s, ...e })));
    return events;
  };
  return { judge, tick, run };
}

const brief = (events) => events.map((e) => [e.s, e.action, e.incident, e.sounding]);

test('a drop: acquiring until the first median, then holding', () => {
  const { judge, tick } = setup();
  assert.equal(judge.state(), 'acquiring');
  tick(1000, 20);
  tick(2000, 20);
  assert.equal(judge.state(), 'acquiring');
  tick(3000, 20);
  assert.equal(judge.state(), 'holding');
  assert.ok(Math.abs(judge.distance() - 20) < 1e-6);
});

test('a median exactly at the radius is not outside', () => {
  const p = at(EQUATOR, 30);
  const radius = geo.distance(EQUATOR, p);
  const { run } = setup({ radius });
  assert.deepEqual(run(1, 120, 30), []);
});

test('a median exactly the margin inside the radius counts as inside', () => {
  const p = at(EQUATOR, 80);
  const d = geo.distance(EQUATOR, p);
  const radius = d + 5;
  assert.equal(radius - insideBy(radius), d, 'the test\'s own premise');
  const { run, judge } = setup({ radius });
  assert.deepEqual(brief(run(1, 13, 95)), [[13, 'raised', 'I1', 1]], 'outside from the median at 3 s: raised at 13 s');
  assert.equal(judge.state(), 'dragging');
  const inside = run(14, 40, 80);
  assert.deepEqual(brief(inside), [[35, 'cleared', 'I1', 1]], 'inside from the median at 15 s: cleared at 35 s');
});

test('drag hysteresis: just short of the margin never clears', () => {
  const { run } = setup({ radius: 30 });
  run(1, 13, 40);
  // h = 3 m: 27.05 m is not inside by h.
  assert.deepEqual(run(14, 100, 27.05), []);
});

test('three samples spanning 59 999 ms make a median, 60 000 ms none', () => {
  const ok = setup();
  ok.tick(1000, 20, { arrived: 0 });
  ok.tick(2000, 20, { arrived: 30000 });
  ok.tick(3000, 20, { arrived: 59999 });
  assert.equal(ok.judge.state(), 'holding');
  const none = setup();
  none.tick(1000, 20, { arrived: 0 });
  none.tick(2000, 20, { arrived: 30000 });
  none.tick(3000, 20, { arrived: 60000 });
  assert.equal(none.judge.state(), 'acquiring');
});

test('the newest sample inside holds the alarm back', () => {
  const held = setup({ radius: 30 });
  assert.deepEqual(held.run(1, 12, 40), [], 'outside since the median at 3 s');
  assert.deepEqual(held.tick(13000, 20), [], '10 s on, but the newest sample is inside');
  assert.deepEqual(held.tick(14000, 20), [], 'the median is inside: the dwell starts again');
  assert.deepEqual(held.tick(15000, 40), []);
  assert.equal(held.judge.state(), 'holding');
  assert.deepEqual(brief(held.run(16, 26, 40)), [[26, 'raised', 'I1', 1]], 'outside again from the median at 16 s');

  const agrees = setup({ radius: 30 });
  agrees.run(1, 12, 40);
  assert.deepEqual(agrees.tick(13000, 20), []);
  assert.deepEqual(agrees.tick(14000, 40).map((e) => e.action), ['raised'], 'the median still outside, the newest agreeing');
});

test('a receiver giving a fix every 6 s proves a drag', () => {
  const { tick } = setup({ radius: 30 });
  const events = [];
  for (let s = 0; s <= 30; s++) events.push(...tick(s * 1000, s % 6 === 0 ? 50 : null).map((e) => ({ s, ...e })));
  assert.deepEqual(brief(events), [[24, 'raised', 'I1', 1]], 'medians at 12, 18, 24 s');
});

test('ticks that stall 70 s: GPS lost at the next one, and the drag\'s dwell starts again', () => {
  const { run, tick, judge } = setup({ radius: 30 });
  run(1, 8, 50); // outside since the median at 3 s
  const events = tick(78000, 50).map((e) => ({ s: 78, ...e }));
  assert.deepEqual(brief(events), [[78, 'raised', 'I1', 1]]);
  assert.equal(judge.state(), 'position_lost');
  assert.deepEqual(brief(run(79, 80, 50)), [[80, 'cleared', 'I1', 1]], 'a median at 80 s ends the loss');
  assert.deepEqual(brief(run(81, 90, 50)), [[90, 'raised', 'I2', 1]], 'the dwell counted from 80 s');
});

test('a median 60 s after the last, in the tick that would have found the position lost: she is outside since the one before', () => {
  const { run, tick, judge } = setup({ radius: 30 });
  run(1, 3, 50); // outside since the median at 3 s
  // A new receiver: two samples, then the ticks stall until a third makes a median 60 s after the last.
  tick(4000, 50, { source: 'B' });
  tick(5000, 50, { source: 'B' });
  const events = tick(63000, 50, { source: 'B' }).map((e) => ({ s: 63, ...e }));
  assert.deepEqual(brief(events), [[63, 'raised', 'I1', 1]]);
  assert.equal(judge.state(), 'dragging', 'a drag, not a position lost');
});

test('a move or a new radius during the dwell starts it again; a move starts the furthest again, never acquiring', () => {
  const resize = setup({ radius: 30 });
  resize.run(1, 8, 50);
  resize.judge.adjust(8000, { radius: 40 });
  assert.deepEqual(brief(resize.run(9, 19, 50)), [[19, 'raised', 'I1', 1]], 'counted from the median at 9 s');

  const move = setup({ radius: 30 });
  move.run(1, 8, 50);
  assert.ok(move.judge.furthest > 49);
  move.judge.adjust(8000, { anchor: at(EQUATOR, 5) });
  assert.equal(move.judge.furthest, null);
  assert.equal(move.judge.state(), 'holding');
  assert.ok(Math.abs(move.judge.distance() - 45) < 1e-6, 'the last median measured from the new anchor');
  assert.deepEqual(brief(move.run(9, 19, 50)), [[19, 'raised', 'I1', 1]]);
  assert.ok(Math.abs(move.judge.furthest - 45) < 1e-6);
});

test('a new radius with the boat within it ends a drag at once, with no margin: silenced, it ends; sounding, it clears and sounds on', () => {
  const silenced = setup({ radius: 30 });
  silenced.run(1, 13, 50); // raised at 13
  silenced.judge.silence(13000, [{ id: 'I1' }]);
  assert.deepEqual(silenced.judge.adjust(14000, { radius: 45 }), [], 'still outside the new circle');
  assert.equal(silenced.judge.state(), 'dragging');
  // 2 m inside: short of the margin a boat coming back by itself needs.
  const ended = silenced.judge.adjust(15000, { radius: 52 });
  assert.deepEqual(ended.map((e) => [e.action, e.incident, e.reason]), [['ended', 'I1', 'cleared']]);
  assert.equal(silenced.judge.state(), 'holding');
  assert.equal(silenced.judge.sounding(), false);
  assert.deepEqual(brief(silenced.run(16, 30, 60)), [[27, 'raised', 'I2', 1]], 'outside the new circle: a new alarm 10 s on');

  const sounding = setup({ radius: 30 });
  sounding.run(1, 13, 50);
  const cleared = sounding.judge.adjust(14000, { radius: 52 });
  assert.deepEqual(cleared.map((e) => [e.action, e.incident]), [['cleared', 'I1']]);
  assert.equal(sounding.judge.state(), 'holding');
  assert.equal(sounding.judge.sounding(), true, 'it sounds on until silenced');
});

test('an anchor move with the boat within the circle from the new anchor ends a drag at once; with the position lost, nothing ends', () => {
  const moved = setup({ radius: 30 });
  moved.run(1, 13, 50);
  moved.judge.silence(13000, [{ id: 'I1' }]);
  const ended = moved.judge.adjust(14000, { anchor: at(EQUATOR, 25) });
  assert.deepEqual(ended.map((e) => [e.action, e.incident, e.reason]), [['ended', 'I1', 'cleared']]);
  assert.equal(moved.judge.state(), 'holding');

  const lost = setup({ radius: 30 });
  lost.run(1, 13, 50);
  lost.run(14, 73, null);
  assert.equal(lost.judge.state(), 'position_lost');
  assert.deepEqual(lost.judge.adjust(74000, { radius: 100 }), []);
  assert.deepEqual(lost.judge.incidents(74000).map((i) => [i.kind, i.condition]), [['drag', true], ['position_lost', true]]);

  // The last median 60 s old, before the tick that finds the position lost.
  const stale = setup({ radius: 30 });
  stale.run(1, 13, 50);
  stale.run(14, 72, null);
  assert.equal(stale.judge.state(), 'dragging');
  assert.deepEqual(stale.judge.adjust(73000, { radius: 100 }), []);
  assert.equal(stale.judge.state(), 'dragging');
});

test('the furthest is the largest median, kept through a new radius', () => {
  const { run, tick, judge } = setup({ radius: 30 });
  run(1, 3, 20);
  tick(4000, 99); // one spike: the median stays 20
  tick(5000, 21);
  assert.ok(Math.abs(judge.furthest - 21) < 1e-6);
  judge.adjust(6000, { radius: 50 });
  assert.ok(Math.abs(judge.furthest - 21) < 1e-6);
});

test('when the furthest last grew: its median\'s time, kept while none goes further and through a new radius, none after an anchor move', () => {
  const { run, tick, judge } = setup({ radius: 30 });
  assert.equal(judge.furthestAt, null);
  run(1, 3, 20);
  assert.equal(judge.furthestAt, 3000);
  tick(4000, 99); // one spike: the median stays 20
  assert.equal(judge.furthestAt, 3000, 'no further');
  tick(5000, 21, { arrived: 4500 });
  assert.equal(judge.furthestAt, 4500, 'when its newest sample arrived');
  run(6, 7, 10);
  assert.equal(judge.furthestAt, 4500, 'nearer');
  judge.adjust(8000, { radius: 50 });
  assert.equal(judge.furthestAt, 4500);
  judge.adjust(9000, { anchor: at(EQUATOR, 5) });
  assert.equal(judge.furthestAt, null);
  tick(10000, 10);
  assert.equal(judge.furthestAt, 10000, 'the first median from the new anchor');
});

test('a silenced drag sounds again only when its silence runs out, however far the boat goes', () => {
  const { run, judge } = setup({ radius: 30 });
  run(1, 13, 50); // raised at 13
  const [silenced] = judge.silence(13000, [{ id: 'I1' }], { member: 'M' });
  assert.equal(silenced.action, 'silenced');
  judge.adjust(14000, { anchor: at(EQUATOR, 10) });
  judge.adjust(14000, { radius: 35 });
  assert.deepEqual(run(14, 312, 500, { from: EQUATOR }), [], '490 m from the new anchor, with a move and a new radius: still silent');
  assert.deepEqual(brief(run(313, 313, 500, { from: EQUATOR })), [[313, 'resounded', 'I1', 2]], 'five minutes after the silence');
});

test('drag and GPS lost together, then both conditions clear and the incidents sound on', () => {
  const { run, judge } = setup({ radius: 30 });
  assert.deepEqual(brief(run(1, 13, 50)), [[13, 'raised', 'I1', 1]]);
  assert.deepEqual(brief(run(14, 73, null)), [[73, 'raised', 'I2', 1]]);
  assert.equal(judge.state(), 'position_lost');
  assert.deepEqual(judge.incidents(73000).map((i) => [i.id, i.kind, i.condition]), [['I1', 'drag', true], ['I2', 'position_lost', true]]);
  assert.deepEqual(brief(run(74, 76, 10)), [[76, 'cleared', 'I2', 1]]);
  assert.equal(judge.state(), 'dragging', 'the drag carried through');
  assert.deepEqual(brief(run(77, 96, 10)), [[96, 'cleared', 'I1', 1]], 'inside from the median at 76 s');
  assert.equal(judge.state(), 'holding');
  assert.deepEqual(judge.incidents(96000).map((i) => [i.id, i.condition, i.audible]), [['I1', false, true], ['I2', false, true]]);
});

test('a drag back while its incident still sounds: that incident, one higher, however often she comes and goes', () => {
  const { run, judge } = setup({ radius: 30 });
  assert.deepEqual(brief(run(1, 13, 50)), [[13, 'raised', 'I1', 1]]);
  assert.deepEqual(brief(run(14, 35, 10)), [[35, 'cleared', 'I1', 1]]);
  assert.deepEqual(brief(run(36, 47, 50)), [[47, 'resounded', 'I1', 2]], 'outside from the median at 37 s');
  assert.equal(judge.state(), 'dragging');
  assert.deepEqual(judge.incidents(47000).map((i) => [i.id, i.kind, i.sounding, i.condition, i.audible]), [['I1', 'drag', 2, true, true]]);
  assert.deepEqual(judge.checkSilence([{ id: 'I1', sounding: 1 }]), { ok: false, reason: 'alarm_changed' }, 'a silence of it as it was, cleared');
  const events = [];
  let s = 48;
  for (let k = 0; k < 100; k++) {
    events.push(...run(s, s + 24, 10));
    events.push(...run(s + 25, s + 39, 50));
    s += 40;
  }
  assert.deepEqual([...new Set(events.map((e) => e.incident))], ['I1']);
  assert.deepEqual(events.map((e) => e.action), Array.from({ length: 200 }, (_, i) => (i % 2 ? 'resounded' : 'cleared')));
  assert.deepEqual(judge.incidents(s * 1000).map((i) => [i.id, i.sounding]), [['I1', 102]]);
});

test('a carried-on incident keeps its place in the list, before one raised after it', () => {
  const { run, judge } = setup({ radius: 30 });
  run(1, 13, 50);
  run(14, 73, null);
  run(74, 96, 10);
  assert.deepEqual(judge.incidents(96000).map((i) => [i.id, i.condition]), [['I1', false], ['I2', false]], 'both cleared, sounding on');
  assert.deepEqual(brief(run(97, 108, 50)), [[108, 'resounded', 'I1', 2]], 'outside from the median at 98 s');
  assert.deepEqual(judge.incidents(108000).map((i) => [i.id, i.kind, i.sounding, i.condition]), [['I1', 'drag', 2, true], ['I2', 'position_lost', 1, false]]);
});

test('GPS lost again while its incident still sounds: that incident, one higher; once it has ended, a new one', () => {
  const { run, judge } = setup({ radius: 30 });
  run(1, 13, 10);
  assert.deepEqual(brief(run(14, 73, null)), [[73, 'raised', 'I1', 1]]);
  assert.deepEqual(brief(run(74, 76, 10)), [[76, 'cleared', 'I1', 1]]);
  assert.deepEqual(brief(run(77, 136, null)), [[136, 'resounded', 'I1', 2]], 'a minute after the median at 76 s');
  assert.equal(judge.state(), 'position_lost');
  assert.deepEqual(judge.silence(136000, [{ id: 'I1' }], { member: 'M' }).map((e) => [e.action, e.incident]), [['silenced', 'I1']], 'silenced, not ended: her GPS is lost again');
  const ended = run(137, 139, 10);
  assert.deepEqual(brief(ended), [[139, 'ended', 'I1', 2]]);
  assert.equal(ended[0].reason, 'cleared');
  assert.deepEqual(brief(run(140, 199, null)), [[199, 'raised', 'I2', 1]]);
});

test('her stereo lost again while its incident still sounds: that incident, one higher', () => {
  const { judge } = setup();
  const told = (events) => events.map((e) => [e.action, e.incident, e.sounding]);
  assert.deepEqual(told(judge.stereo(1000, 'stereo_unreachable')), [['raised', 'I1', 1]]);
  assert.deepEqual(told(judge.stereo(2000, 'ready')), [['cleared', 'I1', 1]]);
  assert.deepEqual(told(judge.stereo(3000, 'stereo_unreachable')), [['resounded', 'I1', 2]]);
  assert.deepEqual(judge.incidents(3000).map((i) => [i.id, i.kind, i.sounding, i.condition]), [['I1', 'stereo_unreachable', 2, true]]);
});

test('silencing an incident whose condition has cleared ends it, keeping who', () => {
  const { run, judge } = setup({ radius: 30 });
  run(1, 13, 50);
  assert.deepEqual(brief(run(14, 35, 10)), [[35, 'cleared', 'I1', 1]], 'inside from the median at 15 s');
  assert.deepEqual(judge.checkSilence([{ id: 'I1', sounding: 1 }]), { ok: true });
  const events = judge.silence(36000, [{ id: 'I1', sounding: 1 }], { member: 'M', name: 'P' });
  assert.deepEqual(events, [{
    action: 'ended', incident: 'I1', kind: 'drag', sounding: 1, at: 36000, reason: 'silenced', by: { member: 'M', name: 'P' },
  }]);
  assert.deepEqual(judge.incidents(36000), []);
  assert.equal(judge.sounding(), false);
  assert.deepEqual(judge.checkSilence([{ id: 'I1', sounding: 1 }]), { ok: true }, 'ended at that count: done');
  assert.deepEqual(judge.checkSilence([{ id: 'I1', sounding: 2 }]), { ok: false, reason: 'alarm_changed' });
});

test('a condition that clears while silenced ends the incident, once', () => {
  const { run, judge } = setup({ radius: 30 });
  run(1, 13, 50);
  judge.silence(13000, [{ id: 'I1' }], { member: 'M' });
  const events = run(14, 40, 10);
  assert.deepEqual(brief(events), [[35, 'ended', 'I1', 1]]);
  assert.equal(events[0].reason, 'cleared');
  assert.equal(events[0].by, undefined, 'nobody ended it');
  assert.deepEqual(events[0].silenced, { until: 313000, by: { member: 'M' } }, 'as it was when it ended');
});

test('GPS lost silenced: it sounds again only when the silence runs out', () => {
  const { run, judge } = setup({ radius: 30 });
  run(1, 3, 20);
  assert.deepEqual(brief(run(4, 63, null)), [[63, 'raised', 'I1', 1]]);
  judge.silence(63000, [{ id: 'I1', sounding: 1 }], null);
  assert.equal(judge.incidents(64000)[0].silenced.left, 299);
  assert.deepEqual(run(64, 362, null), []);
  assert.equal(judge.incidents(362000)[0].silenced.left, 1);
  assert.deepEqual(brief(run(363, 363, null)), [[363, 'resounded', 'I1', 2]]);
  assert.equal(judge.incidents(363000)[0].audible, true);
});

test('recovery exactly when the silence runs out: the incident ends without sounding again', () => {
  const { run, tick, judge } = setup({ radius: 30 });
  run(1, 3, 20);
  run(4, 63, null);
  judge.silence(63000, [{ id: 'I1' }], null);
  run(64, 360, null);
  tick(361000, 20);
  const events = tick(362000, 20).map((e) => ({ s: 362, ...e }));
  assert.deepEqual(events, []);
  const last = tick(363000, 20).map((e) => ({ s: 363, ...e }));
  assert.deepEqual(brief(last), [[363, 'ended', 'I1', 1]]);
  assert.equal(last[0].reason, 'cleared');
});

test('the silence guard: each named incident must sound, or be silenced or ended, at the count named', () => {
  const { run, judge } = setup({ radius: 30 });
  run(1, 13, 50);
  run(14, 73, null); // I1 drag, I2 lost
  assert.deepEqual(judge.checkSilence([{ id: 'I1', sounding: 1 }, { id: 'I2', sounding: 1 }]), { ok: true });
  assert.deepEqual(judge.checkSilence([{ id: 'I1', sounding: 2 }]), { ok: false, reason: 'alarm_changed' });
  assert.deepEqual(judge.checkSilence([{ id: 'nope', sounding: 1 }]), { ok: false, reason: 'alarm_changed' });
  const events = judge.silence(73000, [{ id: 'I2', sounding: 1 }], { member: 'M' });
  assert.deepEqual(events.map((e) => [e.action, e.incident]), [['silenced', 'I2']]);
  assert.equal(judge.sounding(), true, 'I1 still sounds');
  assert.deepEqual(judge.checkSilence([{ id: 'I2', sounding: 1 }, { id: 'I1', sounding: 1 }]), { ok: true }, 'done and match');
  assert.deepEqual(judge.silence(73000, [{ id: 'I2', sounding: 1 }], null), [], 'done: nothing to do');
  const again = judge.silence(74000, [{ id: 'I2', sounding: 1 }, { id: 'I1', sounding: 1 }], { member: 'N' });
  assert.deepEqual(again.map((e) => [e.action, e.incident]), [['silenced', 'I1']], 'a second silence changes nothing');
  assert.deepEqual(judge.incidents(74000).map((i) => [i.id, i.silenced]), [
    ['I1', { left: 300, by: { member: 'N' } }],
    ['I2', { left: 299, by: { member: 'M' } }],
  ]);
  assert.equal(judge.sounding(), false);
});

test('a new incident sounds at once, through another\'s silence', () => {
  const { run, judge } = setup({ radius: 30 });
  run(1, 13, 50);
  judge.silence(13000, [{ id: 'I1' }], null);
  assert.deepEqual(brief(run(14, 73, null)), [[73, 'raised', 'I2', 1]]);
  assert.deepEqual(judge.incidents(73000).map((i) => [i.id, i.audible]), [['I1', false], ['I2', true]]);
});

test('weighing ends every incident and disarms; a disarmed judge does nothing', () => {
  const { run, judge, tick } = setup({ radius: 30 });
  run(1, 13, 50);
  run(14, 73, null);
  const events = judge.weigh(74000, { member: 'M' });
  assert.deepEqual(events.map((e) => [e.action, e.incident, e.reason, e.by]), [['ended', 'I1', 'weighed', { member: 'M' }], ['ended', 'I2', 'weighed', { member: 'M' }]]);
  assert.equal(judge.state(), 'disarmed');
  assert.deepEqual(tick(200000, null), []);
  assert.equal(judge.distance(), null);
  assert.deepEqual(judge.checkSilence([{ id: 'I1', sounding: 1 }]), { ok: true }, 'ended at that count');
});

test('an incident\'s events: what happened, to which, at what count, and its silence while it has one', () => {
  const { run, judge } = setup({ radius: 30 });
  const raised = run(1, 13, 50);
  const silenced = judge.silence(13000, [{ id: 'I1' }], { member: 'M' });
  const resounded = run(14, 313, 50);
  const strip = ({ s, ...e }) => e;
  assert.deepEqual([...raised, ...silenced, ...resounded].map(strip), [
    { action: 'raised', incident: 'I1', kind: 'drag', sounding: 1, at: 13000 },
    { action: 'silenced', incident: 'I1', kind: 'drag', sounding: 1, at: 13000, by: { member: 'M' }, silenced: { until: 313000, by: { member: 'M' } } },
    { action: 'resounded', incident: 'I1', kind: 'drag', sounding: 2, at: 313000 },
  ]);
});

test('ids: 16 random bytes, in base64url', () => {
  const ids = new Set(Array.from({ length: 100 }, () => randomId()));
  assert.equal(ids.size, 100);
  for (const id of ids) {
    assert.match(id, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(Buffer.from(id, 'base64url').length, 16);
  }
  const judge = new Judge();
  judge.drop(0, { anchor: EQUATOR, radius: 30 });
  let raised = [];
  for (let s = 1; s <= 60 && !raised.length; s++) raised = judge.tick(s * 1000, null);
  assert.match(raised[0].incident, /^[A-Za-z0-9_-]{22}$/, 'an incident\'s, by default');
});

test('a resume keeps the circle and the furthest, acquiring with 60 s to find a median', () => {
  const judge = new Judge({ newId: () => 'R1' });
  judge.resume(5000, { anchor: EQUATOR, radius: 30, furthest: 25 });
  assert.equal(judge.state(), 'acquiring');
  assert.equal(judge.furthest, 25);
  assert.deepEqual(judge.incidents(5000), []);
  assert.deepEqual(judge.tick(64999, null), []);
  assert.deepEqual(judge.tick(65000, null).map((e) => [e.action, e.kind]), [['raised', 'position_lost']]);
});

test('a resume keeps when the furthest last grew, if known; not known, it is once the furthest grows again', () => {
  const sample = (s, meters) => ({ source: 'A', position: at(EQUATOR, meters), at: s * 1000 });
  const known = new Judge({ newId: () => 'R1' });
  known.resume(5000, { anchor: EQUATOR, radius: 30, furthest: 25, furthestAt: 1000 });
  assert.deepEqual([known.furthest, known.furthestAt], [25, 1000]);
  const none = new Judge({ newId: () => 'R1' });
  none.resume(5000, { anchor: EQUATOR, radius: 30, furthest: null, furthestAt: 1000 });
  assert.equal(none.furthestAt, null, 'no furthest, no time');

  const before = new Judge({ newId: () => 'R1' });
  before.resume(5000, { anchor: EQUATOR, radius: 30, furthest: 25 });
  assert.deepEqual([before.furthest, before.furthestAt], [25, null], 'saved without it');
  for (const s of [6, 7, 8]) before.tick(s * 1000, sample(s, 20));
  assert.deepEqual([before.furthest, before.furthestAt], [25, null], 'nearer: still not known');
  for (const s of [9, 10]) before.tick(s * 1000, sample(s, 26));
  assert.equal(before.furthestAt, 10000);
});

test('a switch of receiver empties the window, and she stays outside since when she was until a median says she is not', () => {
  const { run, judge } = setup({ radius: 30 });
  run(1, 8, 50); // outside since 3 s
  assert.deepEqual(run(9, 10, 50, { source: 'B' }), []);
  assert.equal(judge.distance() > 49, true, 'the last median stays until a new one');
  assert.deepEqual(brief(run(11, 21, 50, { source: 'B' })), [[13, 'raised', 'I1', 1]], 'B\'s first median at 11 s');
  const inside = setup({ radius: 30 });
  inside.run(1, 12, 50);
  assert.deepEqual(inside.run(13, 60, 20, { source: 'B' }), [], 'B has her inside');
  assert.deepEqual(brief(inside.run(61, 72, 50)), [], 'outside again from the median at 63 s');
  assert.deepEqual(brief(inside.run(73, 73, 50)), [[73, 'raised', 'I1', 1]]);
});

test('a drag is raised though the receiver followed keeps dropping out, and clears only on 20 s of one', () => {
  const { tick, judge } = setup({ radius: 30 });
  /** Two receivers in turn, 9 s each, both `meters` from the anchor. */
  const turns = (fromS, toS, meters) => {
    const events = [];
    for (let s = fromS; s <= toS; s++) {
      const source = Math.floor((s - 1) / 9) % 2 ? 'B' : 'A';
      events.push(...tick(s * 1000, meters, { source }).map((e) => ({ s, ...e })));
    }
    return events;
  };
  assert.deepEqual(brief(turns(1, 60, 50)), [[13, 'raised', 'I1', 1]], 'outside from the median at 3 s');
  assert.deepEqual(turns(61, 180, 20), []);
  assert.equal(judge.state(), 'dragging');
});

test('told of a switch with no sample from the new receiver: the window starts again, the time outside and the loss time kept', () => {
  const { run, judge } = setup({ radius: 30 });
  run(1, 11, 50); // outside since the median at 3 s
  judge.switched();
  assert.deepEqual(run(12, 13, 50), [], 'two samples: no median yet');
  assert.deepEqual(brief(run(14, 14, 50)), [[14, 'raised', 'I1', 1]]);
  const lost = setup({ radius: 30 });
  lost.run(1, 3, 20);
  lost.judge.switched();
  assert.deepEqual(brief(lost.run(4, 63, null)), [[63, 'raised', 'I1', 1]], 'lost 60 s after the median at 3 s');
});

test('a sample that arrived the loss time before its tick or more is not taken', () => {
  const { run, tick, judge } = setup({ radius: 30 });
  run(1, 3, 20);
  const events = tick(64000, 20, { arrived: 4000 }).map((e) => ({ s: 64, ...e }));
  assert.deepEqual(brief(events), [[64, 'raised', 'I1', 1]]);
  assert.equal(judge.state(), 'position_lost');
  const taken = tick(65000, 20, { arrived: 5001 }).map((e) => ({ s: 65, ...e }));
  assert.deepEqual(brief(taken), [[65, 'cleared', 'I1', 1]], 'just under: taken, a median with the two before it');
});

/**
 * Seconds `fromS` to `toS` (inclusive) with the receivers in `places`, { id: (s) => metres east of the anchor, or null }: the events.
 * A is the one followed. `moved(id, s)`: the second a receiver last moved in, by default this one.
 */
function heard(judge, fromS, toS, places, { moved = (id, s) => s } = {}) {
  const events = [];
  for (let s = fromS; s <= toS; s++) {
    const fixes = Object.entries(places).filter(([, place]) => place(s) !== null)
      .map(([source, place]) => ({ source, position: at(EQUATOR, place(s)), at: s * 1000, movedAt: moved(source, s) * 1000 }));
    events.push(...judge.tick(s * 1000, fixes.find(({ source }) => source === 'A') || null, fixes).map((e) => ({ s, ...e })));
  }
  return events;
}

/** `meters` from second `from` to `to`, else none. */
const during = (from, to, meters) => (s) => (s >= from && s <= to ? meters : null);

test('once the receiver followed has made no median for 60 s another stands in, and the position is lost only 60 s after that one\'s last', () => {
  const { judge } = setup({ radius: 30 });
  const places = { A: during(1, 10, 20), B: during(1, 200, 22) };
  assert.deepEqual(heard(judge, 1, 69, places), []);
  assert.deepEqual([judge.standIn, Math.round(judge.distance())], [null, 20]);
  assert.deepEqual(heard(judge, 70, 259, places), []);
  assert.deepEqual([judge.standIn, judge.state(), Math.round(judge.distance())], ['B', 'holding', 22]);
  assert.deepEqual(brief(heard(judge, 260, 260, places)), [[260, 'raised', 'I1', 1]]);
  assert.deepEqual([judge.standIn, judge.state()], [null, 'position_lost']);
  assert.deepEqual(brief(heard(judge, 261, 300, { B: during(290, 400, 22) })), [[292, 'cleared', 'I1', 1]]);
});

test('the stand-in judges by all it has heard: a drag it has had for 10 s is raised as it takes over, none before', () => {
  for (const [outsideFrom, raisedAt] of [[1, 70], [40, 70], [65, 76], [100, 111]]) {
    for (const before of [20, 50]) {
      const { judge } = setup({ radius: 30 });
      const places = { A: during(1, 10, 20), B: (s) => (s >= outsideFrom ? 50 : s < 20 ? before : 20) };
      assert.deepEqual(brief(heard(judge, 1, 150, places)), [[raisedAt, 'raised', 'I1', 1]], `outside from ${outsideFrom} s, ${before} m at first`);
    }
  }
});

test('a stand-in with a fix every 20 s takes over with its last median, in time for the position not to be lost', () => {
  const slow = (meters) => (s) => (s % 20 === 5 ? meters : null);
  const quiet = setup({ radius: 30 });
  assert.deepEqual(heard(quiet.judge, 1, 300, { A: during(1, 10, 20), B: slow(20) }), []);
  const drag = setup({ radius: 30 });
  assert.deepEqual(brief(heard(drag.judge, 1, 300, { A: during(1, 10, 20), B: slow(50) })), [[70, 'raised', 'I1', 1]], 'outside at 45 and 65 s');
});

test('the receiver followed counts again from its first median, and not before', () => {
  const { judge } = setup({ radius: 30 });
  const places = { A: (s) => (s <= 10 || s >= 100 ? 20 : null), B: () => 50 };
  assert.deepEqual(brief(heard(judge, 1, 101, places)), [[70, 'raised', 'I1', 1]]);
  assert.equal(judge.standIn, 'B');
  assert.deepEqual(brief(heard(judge, 102, 200, places)), [[122, 'cleared', 'I1', 1]], 'inside from the median at 102 s');
  assert.equal(judge.standIn, null);
  assert.equal(judge.distance() < 21, true);
});

test('outside by the stand-in and then by the receiver followed: outside all along', () => {
  const { judge } = setup({ radius: 30 });
  const places = { A: (s) => (s <= 10 || s >= 97 ? (s <= 10 ? 20 : 50) : null), B: (s) => (s < 94 ? 20 : 50) };
  assert.deepEqual(brief(heard(judge, 1, 150, places)), [[105, 'raised', 'I1', 1]], 'from B\'s median at 95 s, A\'s first at 99 s');
});

test('a drag clears only on 20 s of one receiver: they start again as another stands in, as it hands back, and as the one followed changes', () => {
  const B = () => 20;
  for (const [A, change, cleared] of [
    [(s) => (s <= 13 ? 50 : s <= 20 ? 20 : null), null, 100], // inside from 15 s by A; B stands in at 80 s
    [(s) => (s <= 20 ? 50 : s >= 88 ? 20 : null), null, 110], // A counts again at 90 s
    [(s) => (s <= 20 ? 50 : null), 90, 110],
  ]) {
    const { judge } = setup({ radius: 30 });
    const events = heard(judge, 1, 89, { A, B });
    if (change) judge.switched();
    assert.deepEqual(brief([...events, ...heard(judge, 90, 150, { A, B })]), [[13, 'raised', 'I1', 1], [cleared, 'cleared', 'I1', 1]]);
  }
});

test('of several, the one that moved last stands in, kept while it works; one that has stood still for 10 minutes does not work', () => {
  const { judge } = setup({ radius: 30 });
  const places = { A: during(1, 10, 20), B: () => 21, C: during(1, 100, 22), D: () => 23 };
  const moved = (id, s) => ({ B: Math.min(s, s > 80 ? 90 : 20), C: s - (s % 2), D: Math.min(s, 15) }[id] || s);
  const until = (from, to) => [brief(heard(judge, from, to, places, { moved })), judge.standIn];
  assert.deepEqual(until(1, 70), [[], 'C']);
  assert.deepEqual(until(71, 81), [[], 'C'], 'B moved last, a second ago');
  assert.deepEqual(until(82, 159), [[], 'C']);
  assert.deepEqual(until(160, 689), [[], 'B'], 'C\'s last median 60 s ago');
  assert.deepEqual(until(690, 748), [[], null], 'no movement from any since 90 s');
  assert.deepEqual(until(749, 770), [[[749, 'raised', 'I1', 1]], null]);
  assert.deepEqual(brief(heard(judge, 771, 771, places)), [[771, 'cleared', 'I1', 1]], 'moving again');
});

test('the stand-in stays from one watch to the next, its fixes from before a drop left out', () => {
  const judge = new Judge({ newId: () => 'I1' });
  const places = { A: during(1, 10, 20), B: () => 20 };
  heard(judge, 1, 70, places);
  assert.deepEqual([judge.standIn, judge.state(), judge.tickMedian], ['B', 'disarmed', null]);
  judge.drop(70000, { anchor: EQUATOR, radius: 30 });
  assert.deepEqual([heard(judge, 71, 72, places), judge.standIn, judge.state()], [[], 'B', 'acquiring']);
  assert.deepEqual([heard(judge, 73, 73, places), judge.standIn, judge.state()], [[], 'B', 'holding']);
  judge.weigh(74000);
  assert.equal(judge.standIn, 'B');
  heard(judge, 75, 77, { A: () => 20 });
  assert.equal(judge.standIn, null);
});

test('as a watch begins or resumes, the receiver followed has 60 s to make a median before another stands in', () => {
  for (const begin of ['drop', 'resume']) {
    const judge = new Judge({ newId: () => 'I1' });
    const places = { A: during(1, 10, 20), B: () => 20 };
    heard(judge, 1, 65, places);
    judge[begin](65000, { anchor: EQUATOR, radius: 30 });
    assert.deepEqual([heard(judge, 66, 124, places), judge.standIn, judge.state()], [[], null, 'acquiring']);
    assert.deepEqual([heard(judge, 125, 125, places), judge.standIn, judge.state()], [[], 'B', 'holding']);
  }
});

test('a new watch, a change of the circle and a minute without a median start a stand-in\'s time outside again', () => {
  for (const [change, every, raisedAt] of [
    [(judge) => judge.adjust(65500, { radius: 45 }), 1, 76],
    [(judge) => judge.drop(65500, { anchor: EQUATOR, radius: 45 }), 19, 133], // takes over at 126 s, outside since 114 s, its first median
  ]) {
    const places = { A: during(1, 10, 20), B: (s) => (s % every === 0 ? 50 : null) };
    const { judge } = setup({ radius: 30 });
    assert.deepEqual(heard(judge, 1, 65, places), []);
    change(judge);
    assert.deepEqual(brief(heard(judge, 66, 150, places)), [[raisedAt, 'raised', 'I1', 1]]);
  }
  const back = setup({ radius: 30 });
  const gone = { A: during(1, 10, 20), B: (s) => (s <= 5 || s >= 100 ? 50 : null) };
  assert.deepEqual(brief(heard(back.judge, 1, 150, gone)), [[70, 'raised', 'I1', 1], [102, 'cleared', 'I1', 1], [112, 'raised', 'I2', 1]]);
});
