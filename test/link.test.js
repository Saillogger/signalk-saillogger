'use strict';

/*
 * What the pairing keeps on disk: instance.json, link.json, the ID tags on
 * the data, the Collector ID option's import, the Unpair option, and what
 * unpairing removes.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { LinkFile, newLink, LINK_FILE } = require('../lib/pairing/link-file');
const { loadInstance, isInstanceId, INSTANCE_FILE } = require('../lib/pairing/instance');
const { importCollectorIdOption, showCollectorId, INVALID_OPTION, UNUSED_OPTION } = require('../lib/pairing/option-import');
const { asksToUnpair, unpairedOptions, saveOptions } = require('../lib/pairing/unpair-option');
const { ownerTag, claimDir, releaseDir, readTag, OWNER_FILE } = require('../lib/store/owner');
const { writeFileAtomic } = require('../lib/store/atomic-file');
const { ConfigurationStore, parseConfiguration } = require('../lib/uplink/config');
const { discardV1, BUFFER_FILE, CONFIG_FILE } = require('../lib/legacy/v1');
const { anchorOnlyAfter, removeSessionData } = require('../lib/session');
const { tmpdir } = require('./helpers/tmp');

const ID = 'TESTCOLLECTOR1234X';
const OTHER_ID = 'OTHERCOLLECTOR5678Y';
const PAIRED_AT = '2026-12-10T12:00:00.000Z';

const modeOf = (file) => fs.statSync(file).mode & 0o777;

test('link.json is written whole, readable by its owner only, and read back', (t) => {
  const dir = tmpdir(t);
  const file = path.join(dir, LINK_FILE);
  const links = new LinkFile(file);
  assert.deepEqual(links.read(), { link: null });
  const link = newLink({ source: 'app', collectorId: ID, anchorOnly: true, label: 'Test Boat', pairedAt: PAIRED_AT });
  links.write(link);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')),
    { v: 1, source: 'app', collectorId: ID, anchorOnly: true, boat: { label: 'Test Boat' }, pairedAt: PAIRED_AT });
  assert.equal(modeOf(file), 0o600);
  assert.deepEqual(links.read(), { link });
  assert.deepEqual(fs.readdirSync(dir), [LINK_FILE], 'no temporary file is left');
  assert.throws(() => links.write({ ...link, collectorId: 'not an id' }), { code: 'EINVAL' });
  assert.deepEqual(links.read(), { link });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(link)); // a write cut short
  links.remove();
  assert.deepEqual(links.read(), { link: null });
  assert.deepEqual(fs.readdirSync(dir), [], 'nor its temporary file');
  links.remove();
});

test('the device key and the ack owed are kept with the pairing; either is left out when it cannot be used', (t) => {
  const dir = tmpdir(t);
  const file = path.join(dir, LINK_FILE);
  const links = new LinkFile(file);
  const device = { key: '-----BEGIN PRIVATE KEY-----\n…', cert: '-----BEGIN CERTIFICATE-----\n…' };
  const ack = { secret: 'the pairing secret', until: 1765003600000 };
  const link = newLink({ source: 'app', collectorId: ID, pairedAt: PAIRED_AT, device, ack });
  links.write(link);
  assert.deepEqual(links.read(), { link });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).device, device);
  links.write({ ...link, device: { ...device, refused: true } });
  assert.equal(links.read().link.device.refused, true);
  const { device: noDevice, ack: noAck, ...pairing } = link;
  for (const [what, fields, kept] of [
    ['a key that is not text', { device: { ...device, key: 5 } }, { ack }],
    ['no certificate', { device: { key: device.key } }, { ack }],
    ['refused, not a boolean', { device: { ...device, refused: 'yes' } }, { ack }],
    ['an ack without a secret', { ack: { ...ack, secret: '' } }, { device }],
    ['an ack whose end is not a time', { ack: { ...ack, until: '1765003600000' } }, { device }],
    ['neither an object', { device: [device], ack: 'secret' }, {}],
  ]) {
    fs.writeFileSync(file, JSON.stringify({ ...link, ...fields }));
    assert.deepEqual(links.read(), { link: { ...pairing, ...kept } }, what);
  }
});

test('a link.json that cannot be read is an error, not the absence of a pairing', (t) => {
  const dir = tmpdir(t);
  const file = path.join(dir, LINK_FILE);
  const links = new LinkFile(file);
  const valid = newLink({ source: 'app', collectorId: ID, pairedAt: PAIRED_AT });
  for (const text of [
    '', '{"v":1', 'null', '[]',
    JSON.stringify({ ...valid, v: 2 }),
    JSON.stringify({ ...valid, source: 'elsewhere' }),
    JSON.stringify({ ...valid, collectorId: 'not an id' }),
    JSON.stringify({ ...valid, anchorOnly: 'no' }),
    JSON.stringify({ ...valid, boat: { label: 7 } }),
  ]) {
    fs.writeFileSync(file, text);
    assert.equal(links.read().error.code, 'EINVAL', text);
  }
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.equal(links.read().error.code, 'EISDIR');
  // No data directory at all: nothing was ever paired there.
  const plain = path.join(dir, 'plain-file');
  fs.writeFileSync(plain, 'x');
  assert.deepEqual(new LinkFile(path.join(plain, LINK_FILE)).read(), { link: null });
});

test('instance.json: a 32-hex id made once and kept, readable by its owner only', (t) => {
  const dir = tmpdir(t);
  const first = loadInstance(dir);
  assert.equal(first.readError, null);
  assert.equal(first.writeError, null);
  assert.ok(isInstanceId(first.instanceId));
  const file = path.join(dir, INSTANCE_FILE);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 1, instanceId: first.instanceId });
  assert.equal(modeOf(file), 0o600);
  assert.deepEqual(loadInstance(dir), first);
});

test('an instance.json without a valid id gets a new one, saved', (t) => {
  const made = { instanceId: 'ab'.repeat(16), readError: null, writeError: null };
  for (const text of ['{"v":1,"instanceId":"not-an-id"}', '{"v":1,', '', 'null', '{"instanceId":"abababababababababababababababab"}']) {
    const dir = tmpdir(t);
    fs.writeFileSync(path.join(dir, INSTANCE_FILE), text);
    assert.deepEqual(loadInstance(dir, { randomBytes: () => Buffer.alloc(16, 0xab) }), made, text);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, INSTANCE_FILE), 'utf8')), { v: 1, instanceId: made.instanceId }, text);
  }
});

test('an instance.json that cannot be read gets a new id for the run, and is left as it is', (t) => {
  const dir = tmpdir(t);
  const file = path.join(dir, INSTANCE_FILE);
  fs.mkdirSync(file);
  const run = loadInstance(dir, { randomBytes: () => Buffer.alloc(16, 0xab) });
  assert.equal(run.instanceId, 'ab'.repeat(16));
  assert.equal(run.readError.code, 'EISDIR');
  assert.equal(run.writeError, null);
  assert.ok(fs.statSync(file).isDirectory());
  assert.deepEqual(fs.readdirSync(dir), [INSTANCE_FILE], 'nothing was written');
  // Nor is a file that cannot be read for its permissions.
  if (process.getuid && process.getuid() === 0) return; // permissions do not hold for root
  const other = tmpdir(t);
  const saved = JSON.stringify({ v: 1, instanceId: 'cd'.repeat(16) });
  fs.writeFileSync(path.join(other, INSTANCE_FILE), saved, { mode: 0o000 });
  const locked = loadInstance(other);
  assert.equal(locked.readError.code, 'EACCES');
  assert.ok(isInstanceId(locked.instanceId));
  assert.notEqual(locked.instanceId, 'cd'.repeat(16));
  fs.chmodSync(path.join(other, INSTANCE_FILE), 0o600);
  assert.equal(fs.readFileSync(path.join(other, INSTANCE_FILE), 'utf8'), saved);
});

test('a new id that cannot be saved lasts the run', (t) => {
  const dir = tmpdir(t);
  fs.mkdirSync(path.join(dir, `${INSTANCE_FILE}.tmp`)); // instance.json cannot be written
  const unsaved = loadInstance(dir);
  assert.ok(isInstanceId(unsaved.instanceId));
  assert.equal(unsaved.readError, null);
  assert.equal(unsaved.writeError.code, 'EISDIR');
  assert.equal(fs.existsSync(path.join(dir, INSTANCE_FILE)), false);
});

test('an atomic write sets the mode asked for, over a temporary file left from before too', (t) => {
  const file = path.join(tmpdir(t), 'private.json');
  fs.writeFileSync(`${file}.tmp`, 'left from before', { mode: 0o644 });
  writeFileAtomic(file, 'new', { fsync: true, mode: 0o600 });
  assert.equal(fs.readFileSync(file, 'utf8'), 'new');
  assert.equal(modeOf(file), 0o600);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
});

test('an atomic write that fails leaves the file as it was, and no temporary file', (t) => {
  const dir = tmpdir(t);
  const file = path.join(dir, 'private.json');
  fs.writeFileSync(file, 'old');
  const fail = (code) => () => {
    throw Object.assign(new Error(code), { code });
  };
  const writeSync = t.mock.method(fs, 'writeSync', fail('ENOSPC'));
  assert.throws(() => writeFileAtomic(file, 'new', { mode: 0o600 }), { code: 'ENOSPC' });
  writeSync.mock.mockImplementation(() => 0);
  assert.throws(() => writeFileAtomic(file, 'new'), { code: 'EIO' });
  writeSync.mock.restore();
  const fsyncSync = t.mock.method(fs, 'fsyncSync', fail('EIO'));
  assert.throws(() => writeFileAtomic(file, 'new', { fsync: true }), { code: 'EIO' });
  fsyncSync.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), 'old');
  assert.deepEqual(fs.readdirSync(dir), ['private.json']);

  // A rename that fails: the target is a directory that is not empty.
  const blocked = path.join(dir, 'blocked');
  fs.mkdirSync(blocked);
  fs.writeFileSync(path.join(blocked, 'inside'), 'x');
  assert.throws(() => writeFileAtomic(blocked, 'new'));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['blocked', 'private.json']);

  // A temporary file that cannot be opened is not ours to remove.
  fs.mkdirSync(`${file}.tmp`);
  assert.throws(() => writeFileAtomic(file, 'new'), { code: 'EISDIR' });
  assert.ok(fs.statSync(`${file}.tmp`).isDirectory());
});

test('the ID tag: the same for the same ID, and not the ID itself', () => {
  const tag = ownerTag(ID);
  assert.match(tag, /^[0-9a-f]{32}$/);
  assert.equal(ownerTag(` ${ID.toLowerCase()} `), tag);
  assert.notEqual(ownerTag(OTHER_ID), tag);
  assert.equal(tag.toLowerCase().includes(ID.toLowerCase()), false);
});

test('a data directory is kept for its own ID, adopted only when asked, and emptied for another', (t) => {
  const dir = path.join(tmpdir(t), 'journal');
  const mine = ownerTag(ID);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'segment-1'), 'from before the tags');
  assert.deepEqual(claimDir(dir, mine, { adopt: true }), { adopted: true });
  assert.deepEqual(fs.readdirSync(dir).sort(), [OWNER_FILE, 'segment-1']);
  assert.equal(readTag(dir), mine);
  assert.equal(modeOf(path.join(dir, OWNER_FILE)), 0o600);
  assert.deepEqual(claimDir(dir, mine), { kept: true });
  assert.deepEqual(fs.readdirSync(dir).sort(), [OWNER_FILE, 'segment-1']);
  assert.deepEqual(claimDir(dir, ownerTag(OTHER_ID), { adopt: true }), { removed: 1 });
  assert.deepEqual(fs.readdirSync(dir), [OWNER_FILE]);
  assert.equal(readTag(dir), ownerTag(OTHER_ID));
});

test('untagged data is emptied unless adopted; a tag that cannot be read counts as another', (t) => {
  const root = tmpdir(t);
  const dir = path.join(root, 'events');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'segment-1'), 'untagged');
  assert.deepEqual(claimDir(dir, ownerTag(ID)), { removed: 1 });
  fs.writeFileSync(path.join(dir, 'segment-2'), 'tagged, but garbled');
  fs.writeFileSync(path.join(dir, OWNER_FILE), 'not json');
  assert.equal(readTag(dir), null);
  assert.deepEqual(claimDir(dir, ownerTag(ID), { adopt: true }), { removed: 1 });
  assert.equal(readTag(dir), ownerTag(ID));
  const fresh = path.join(root, 'fresh');
  assert.deepEqual(claimDir(fresh, ownerTag(ID)), { removed: 0 });
  assert.equal(readTag(fresh), ownerTag(ID));
});

test('data released under its own tag goes to a claim that adopts; under another tag it is not released', (t) => {
  const dir = path.join(tmpdir(t), 'journal');
  claimDir(dir, ownerTag(ID));
  fs.writeFileSync(path.join(dir, 'segment-1'), 'waiting');
  releaseDir(dir, ownerTag(OTHER_ID));
  assert.equal(readTag(dir), ownerTag(ID));
  releaseDir(dir, ownerTag(ID));
  releaseDir(dir, ownerTag(ID));
  assert.deepEqual(claimDir(dir, ownerTag(OTHER_ID), { adopt: true }), { adopted: true });
  assert.equal(fs.readFileSync(path.join(dir, 'segment-1'), 'utf8'), 'waiting');
  releaseDir(path.join(dir, 'missing'), ownerTag(ID));
});

test('the cached configuration loads only under the ID it was saved with, or adopted from before the tags', (t) => {
  const file = path.join(tmpdir(t), 'configuration.json');
  const served = parseConfiguration({ configVersion: 4, serverTime: 1, monitoring: {}, anchorOnly: true });
  new ConfigurationStore(file, { owner: ownerTag(ID) }).save(served);
  assert.equal(modeOf(file), 0o600);
  const loaded = new ConfigurationStore(file, { owner: ownerTag(ID) }).load();
  assert.equal(loaded.configVersion, 4);
  assert.equal(loaded.anchorOnly, true);
  assert.equal(new ConfigurationStore(file, { owner: ownerTag(OTHER_ID), adopt: true }).load(), null);
  new ConfigurationStore(file).save(served);
  assert.equal(new ConfigurationStore(file, { owner: ownerTag(ID) }).load(), null);
  assert.equal(new ConfigurationStore(file, { owner: ownerTag(ID), adopt: true }).load().configVersion, 4);
});

function importing(t, options, { link = null } = {}) {
  const linkFile = new LinkFile(path.join(tmpdir(t), LINK_FILE));
  if (link) linkFile.write(link);
  const lines = [];
  const replaced = []; // the pairing replaced, and what link.json held then
  const replacing = (old) => replaced.push([old, linkFile.read().link]);
  const result = importCollectorIdOption({
    options, read: linkFile.read(), linkFile, replacing, log: (line) => lines.push(line),
  });
  return { result, linkFile, lines, replaced };
}

test('a Collector ID in the options becomes a pairing', (t) => {
  const { result, linkFile, lines, replaced } = importing(t, { uuid: ` ${ID} `, source: 'gps.1' });
  assert.deepEqual({ ...result, link: { ...result.link, pairedAt: null } }, {
    link: { v: 1, source: 'legacy', collectorId: ID, anchorOnly: false, boat: { label: null }, pairedAt: null },
    error: null,
    unsaved: null,
    optionError: null,
  });
  assert.ok(!Number.isNaN(Date.parse(result.link.pairedAt)));
  assert.deepEqual(linkFile.read(), { link: result.link });
  assert.deepEqual(replaced, []);
  assert.equal(lines.some((line) => line.includes(ID)), false);
});

test('on a plugin paired from the app, another Collector ID in the options is not used, and that is reported', (t) => {
  const link = newLink({ source: 'app', collectorId: ID, anchorOnly: true, label: 'Test Boat', pairedAt: PAIRED_AT });
  const { result, linkFile, lines, replaced } = importing(t, { uuid: OTHER_ID, source: 'gps.1' }, { link });
  assert.deepEqual(result, { link, error: null, unsaved: null, optionError: UNUSED_OPTION });
  assert.deepEqual(replaced, []);
  assert.deepEqual(linkFile.read(), { link });
  assert.deepEqual(lines, ['the Collector ID in the settings is not used: the plugin is paired from the app']);
});

test('another Collector ID replaces a pairing made from the options', (t) => {
  const link = newLink({ source: 'legacy', collectorId: OTHER_ID, pairedAt: PAIRED_AT });
  const { result, linkFile, lines, replaced } = importing(t, { uuid: ` ${ID} ` }, { link });
  assert.equal(result.link.source, 'legacy');
  assert.equal(result.link.collectorId, ID);
  assert.deepEqual(replaced, [[link, link]], 'told while link.json still held the old pairing');
  assert.equal(result.unsaved, null);
  assert.equal(result.optionError, null);
  assert.deepEqual(linkFile.read(), { link: result.link });
  assert.ok(lines.includes('the Collector ID …234X from the settings replaces …678Y'));
});

test('the pairing\'s own Collector ID in the options changes nothing, nor does an empty option', (t) => {
  for (const source of ['app', 'legacy']) {
    const link = newLink({ source, collectorId: ID, pairedAt: PAIRED_AT });
    for (const uuid of [ID, ` ${ID} `, ID.toLowerCase(), undefined, '', '   ']) {
      const { result, linkFile, lines, replaced } = importing(t, { uuid }, { link });
      assert.deepEqual(result, { link, error: null, unsaved: null, optionError: null }, `${source}, ${uuid}`);
      assert.deepEqual(replaced, [], `${source}, ${uuid}`);
      assert.deepEqual(linkFile.read(), { link });
      assert.deepEqual(lines, []);
    }
  }
});

test('an option that is not a Collector ID is reported; a pairing there is runs on', (t) => {
  const unpaired = importing(t, { uuid: 'not a collector id' });
  assert.deepEqual(unpaired.result, { link: null, error: null, unsaved: null, optionError: INVALID_OPTION });
  assert.deepEqual(unpaired.linkFile.read(), { link: null });
  for (const source of ['app', 'legacy']) {
    const link = newLink({ source, collectorId: OTHER_ID, pairedAt: PAIRED_AT });
    const paired = importing(t, { uuid: 'not a collector id' }, { link });
    assert.deepEqual(paired.result, { link, error: null, unsaved: null, optionError: INVALID_OPTION }, source);
    assert.deepEqual(paired.linkFile.read(), { link }, source);
    assert.deepEqual(paired.replaced, [], source);
  }
});

test('while link.json cannot be read, the option waits', (t) => {
  const file = path.join(tmpdir(t), LINK_FILE);
  fs.writeFileSync(file, 'garbled');
  const linkFile = new LinkFile(file);
  const result = importCollectorIdOption({ options: { uuid: ID }, read: linkFile.read(), linkFile });
  assert.equal(result.link, null);
  assert.equal(result.error.code, 'EINVAL');
  assert.equal(fs.readFileSync(file, 'utf8'), 'garbled');
});

test('a pairing from the option that cannot be stored runs from memory, in place of another one too', (t) => {
  const old = newLink({ source: 'legacy', collectorId: OTHER_ID, pairedAt: PAIRED_AT });
  for (const link of [null, old]) {
    const linkFile = new LinkFile(path.join(tmpdir(t), LINK_FILE));
    if (link) linkFile.write(link);
    fs.mkdirSync(`${linkFile.file}.tmp`); // link.json cannot be written
    const lines = [];
    const result = importCollectorIdOption({ options: { uuid: ID }, read: linkFile.read(), linkFile, log: (line) => lines.push(line) });
    assert.equal(result.link.collectorId, ID);
    assert.equal(result.unsaved.code, 'EISDIR');
    assert.equal(result.optionError, null);
    assert.deepEqual(linkFile.read(), { link });
    assert.equal(lines.pop(), 'the Collector ID …234X could not be stored (EISDIR); it stays in the settings');
    assert.equal(lines.some((line) => line.includes(ID) || line.includes(OTHER_ID)), false);
  }
});

test('the option shows the Collector ID it is given, or nothing, and is saved only when that changes it', () => {
  const shown = (uuid, collectorId, fail = null) => {
    const options = { source: 'gps.1', ...(uuid === undefined ? {} : { uuid }) };
    const before = { ...options };
    const saved = [];
    const lines = [];
    const app = { savePluginOptions: (saving, callback) => { saved.push(saving); callback(fail); } };
    const result = showCollectorId(options, collectorId, app, (line) => lines.push(line));
    assert.deepEqual(options, before, 'left as they were');
    assert.deepEqual(result, saved[0] || options);
    return { saved, lines };
  };
  for (const uuid of [undefined, null, '', '  ', 'not a collector id', OTHER_ID, ` ${ID} `]) {
    assert.deepEqual(shown(uuid, ID), { saved: [{ source: 'gps.1', uuid: ID }], lines: [] }, String(uuid));
  }
  assert.deepEqual(shown(ID, ID), { saved: [], lines: [] });
  for (const uuid of [ID, 'not a collector id', '  ']) assert.deepEqual(shown(uuid, null), { saved: [{ source: 'gps.1' }], lines: [] }, uuid);
  assert.deepEqual(shown(undefined, null), { saved: [], lines: [] });

  const refused = new Error('read-only settings');
  assert.deepEqual(shown(undefined, ID, refused).lines, ['the Collector ID could not be shown in the settings (read-only settings)']);
  assert.deepEqual(shown(ID, null, refused).lines, ['the Collector ID could not be cleared from the settings (read-only settings)']);
});

test('only an Unpair option that is true asks to unpair; unpaired, the options keep neither it nor a Collector ID', () => {
  assert.equal(asksToUnpair({ unpair: true }), true);
  for (const options of [{ unpair: 'true' }, { unpair: 1 }, { unpair: false }, {}, null, undefined]) {
    assert.equal(asksToUnpair(options), false, JSON.stringify(options));
  }
  const options = { uuid: ID, source: 'gps.1', unpair: true };
  assert.deepEqual(unpairedOptions(options), { source: 'gps.1' });
  assert.deepEqual(options, { uuid: ID, source: 'gps.1', unpair: true }, 'left as they were');
});

test('saving the options answers once, when Signal K does, at once or later; any throw or no savePluginOptions is a failure', () => {
  const answers = [];
  const done = (err) => answers.push(err);
  const saved = [];
  saveOptions({ savePluginOptions: (options, cb) => { saved.push(options); cb(null); cb(new Error('again')); } }, { source: 'gps.1' }, done);
  assert.deepEqual(saved, [{ source: 'gps.1' }]);
  assert.deepEqual(answers, [null], 'answered before it returns, once');

  let answer;
  saveOptions({ savePluginOptions: (options, cb) => { answer = cb; } }, {}, done);
  assert.equal(answers.length, 1, 'not yet');
  answer(undefined);
  answer(new Error('again'));
  assert.deepEqual(answers, [null, null]);

  const refused = Object.assign(new Error('read-only file system'), { code: 'EROFS' });
  saveOptions({ savePluginOptions: (options, cb) => cb(refused) }, {}, done);
  saveOptions({ savePluginOptions: (options, cb) => { answer = cb; } }, {}, done);
  answer(refused);
  const thrown = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  saveOptions({ savePluginOptions: () => { throw thrown; } }, {}, done);
  saveOptions({}, {}, done);
  for (const falsy of [undefined, null, 0, '']) saveOptions({ savePluginOptions: () => { throw falsy; } }, {}, done);
  assert.deepEqual(answers.slice(2, 5), [refused, refused, thrown]);
  assert.equal(answers[5].message, 'not supported by this Signal K');
  assert.deepEqual(answers.slice(6).map((err) => err.message), Array(4).fill('savePluginOptions failed'));
  assert.equal(answers.length, 10);

  // Answered at once, done is called once savePluginOptions has returned.
  let returned = false;
  let calledAfter = null;
  saveOptions({ savePluginOptions: (options, cb) => { cb(null); returned = true; } }, {}, () => { calledAfter = returned; });
  assert.equal(calledAfter, true);
});

test('what 5.x left can be removed without importing it', (t) => {
  const dir = tmpdir(t);
  const left = [BUFFER_FILE, CONFIG_FILE, 'saillogger_v3.sqlite3', 'saillogger_v3.sqlite3-wal'];
  for (const name of [...left, INSTANCE_FILE]) fs.writeFileSync(path.join(dir, name), 'x');
  assert.deepEqual(discardV1(dir).sort(), [...left].sort());
  assert.deepEqual(fs.readdirSync(dir), [INSTANCE_FILE]);
  assert.deepEqual(discardV1(dir), []);
});

test('anchor-only after a configuration: as it says; when silent, kept for an app pairing, full for a legacy one', () => {
  const app = { source: 'app' };
  const legacy = { source: 'legacy' };
  const says = (anchorOnly) => ({ configVersion: 2, anchorOnly });
  assert.equal(anchorOnlyAfter(says(true), legacy, false), true);
  assert.equal(anchorOnlyAfter(says(false), app, true), false);
  assert.equal(anchorOnlyAfter(says(null), app, true), true);
  assert.equal(anchorOnlyAfter(says(null), app, false), false);
  assert.equal(anchorOnlyAfter(says(null), legacy, true), false);
  assert.equal(anchorOnlyAfter({ configVersion: -1, anchorOnly: null }, legacy, true), true, 'the default configuration changes nothing');
});

test('unpairing removes the configuration, the journal and the DSC calls, and nothing else', (t) => {
  const dir = tmpdir(t);
  fs.writeFileSync(path.join(dir, 'configuration.json'), '{}');
  fs.mkdirSync(path.join(dir, 'journal'));
  fs.writeFileSync(path.join(dir, 'journal', 'segment-1'), 'x');
  fs.mkdirSync(path.join(dir, 'events'));
  fs.writeFileSync(path.join(dir, INSTANCE_FILE), '{}');
  fs.writeFileSync(path.join(dir, LINK_FILE), '{}');
  assert.deepEqual(removeSessionData(dir), []);
  assert.deepEqual(fs.readdirSync(dir).sort(), [INSTANCE_FILE, LINK_FILE]);
  assert.deepEqual(removeSessionData(dir), []);
});

test('what unpairing cannot remove is named, with the reason', (t) => {
  if (process.getuid && process.getuid() === 0) {
    t.skip('permissions do not hold for root');
    return;
  }
  const dir = tmpdir(t);
  const locked = path.join(dir, 'journal', 'locked');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'segment-1'), 'x');
  fs.writeFileSync(path.join(dir, 'configuration.json'), '{}');
  fs.chmodSync(locked, 0o500);
  try {
    const left = removeSessionData(dir);
    assert.deepEqual(left.map(({ name }) => name), ['journal']);
    assert.match(left[0].code, /^(EACCES|ENOTEMPTY)$/); // the second on macOS, from Node.js 24
  } finally {
    fs.chmodSync(locked, 0o700);
  }
  assert.equal(fs.existsSync(path.join(dir, 'configuration.json')), false, 'the rest goes');
});
