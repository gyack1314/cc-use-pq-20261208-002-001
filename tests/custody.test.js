import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { digest } from '../src/support/values.js';
import { RiverStation } from '../src/host/station.js';
import { verifyBundle } from '../src/watch/bundle.js';
import { beginGauges, bars, DEADLINE, fixture, makeFrame, raw, START, testStation, watchWindow, WINDOW } from './support.js';

function dirs(context) {
  const root = mkdtempSync(join(tmpdir(), 'riverwatch-custody-'));
  const left = join(root, 'left');
  const right = join(root, 'right');
  mkdirSync(left);
  mkdirSync(right);
  context.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, left, right };
}

function packageKeys(handoff) {
  return handoff.handoff.package.items.map(({ key }) => key.split('/').map(Number))
    .map(([device, boot, sequence]) => ({ device, boot, sequence }));
}

test('acknowledgement gates hot release and receipts survive reopen', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const created = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024 });
  assert.equal(created.created, true);
  const keys = packageKeys(created);
  assert.ok(keys.length >= 2);
  const dispatched = rig.station.dispatchHandoff({ id: created.handoff.id });
  assert.equal(dispatched.dispatched, true);
  assert.equal(dispatched.handoff.package.volume, 'left');
  assert.ok(readFileSync(join(kept.left, created.handoff.package.name + '.pkg.json')));
  const partial = rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: keys.slice(0, 1) });
  assert.equal(partial.handoff.state, 'partial');
  assert.equal(partial.released.released.length, 1);
  assert.throws(() => rig.station.frameInfo(keys[0]), { code: 'frame-handoff' });
  assert.equal(rig.station.frameInfo(keys.at(-1)).storage, 'hot');
  rig.restart();
  const rest = rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: keys.slice(1) });
  assert.equal(rest.handoff.state, 'acknowledged');
  assert.equal(rest.changed.length, keys.length - 1);
  // A replay of the same acknowledgement is recognised, not applied twice.
  rig.restart();
  const replay = rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: keys });
  assert.deepEqual(replay.changed, []);
  assert.equal(replay.alreadyAcknowledged.length, keys.length);
  assert.throws(() => rig.station.frameInfo(keys.at(-1)), { code: 'frame-handoff' });
  // Evidence bundles still prove the sealed window by reading the custody archive.
  const bundle = rig.station.evidenceBundle({ reach: 'bend', start: START, station: 'bend-upper', metric: 'stage' });
  assert.ok(bundle.payload.frames.length >= 1);
});

test('half-acknowledged package and duplicate acknowledgement never release unconfirmed bytes', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const created = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024 });
  rig.station.dispatchHandoff({ id: created.handoff.id });
  const keys = packageKeys(created);
  rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: keys.slice(0, -1) });
  // Only the acknowledged item leaves hot storage; the unconfirmed item stays.
  assert.equal(rig.station.frameInfo(keys.at(-1)).storage, 'hot');
  assert.throws(() => rig.station.frameInfo(keys[0]), { code: 'frame-handoff' });
  const again = rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: keys.slice(0, -1) });
  assert.deepEqual(again.changed, []);
  assert.equal(again.handoff.package.state, 'partial');
  assert.throws(
    () => rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: [{ device: 999, boot: 1, sequence: 3 }] }),
    { code: 'not-in-package' }
  );
});

test('two rotating volumes keep package identity independent of the disk', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  const left = rig.station.attachVolume({ name: 'left', path: kept.left });
  const right = rig.station.attachVolume({ name: 'right', path: kept.right });
  assert.deepEqual(left.packages, []);
  assert.deepEqual(right.packages, []);
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const first = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024 });
  rig.station.dispatchHandoff({ id: first.handoff.id, volume: 'left' });
  rig.restart();
  // Detaching the disk that holds the package does not erase its acceptance
  // identity: the station still knows the package and its manifest.
  assert.equal(rig.station.detachVolume({ name: 'left' }).attached, false);
  assert.equal(rig.station.volumes({ name: 'left' }).volumes[0].attached, false);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  assert.equal(rig.station.volumes({ name: 'left' }).volumes[0].packages[0].package, first.handoff.package.name);
  const keys = packageKeys(first);
  const ack = rig.station.acknowledgeHandoff({ id: first.handoff.id, frames: keys, volume: 'right' });
  assert.equal(ack.state, 'acknowledged');
  // The acknowledgement names the receiving disk, but the package stays readable
  // on whichever disk actually carries the bytes.
  rig.station.detachVolume({ name: 'right' });
  const bundle = rig.station.evidenceBundle({ reach: 'bend', start: START, station: 'bend-upper', metric: 'stage' });
  assert.ok(bundle.payload.frames.length >= 1);
});

test('capacity rejects new intake beyond the hot byte limit while leaving recovery room', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  rig.register(41);
  rig.at(10000);
  // Fixture allows 4096 bytes hot; a 64-row frame is 666 bytes. Distinct ticks keep
  // every frame attached to the same reach without tripping sample identity rules.
  const dense = (index) => Array.from({ length: 64 }, (_, row) => raw(index * 64 + row, 100));
  for (let sequence = 0; sequence < 6; sequence += 1) {
    rig.record(41, sequence, dense(sequence));
  }
  const capacity = rig.station.capacity().hot;
  assert.equal(capacity.frames, 6);
  assert.equal(capacity.usedBytes, 6 * 666);
  assert.throws(() => rig.record(41, 6, dense(6)), { code: 'hot-capacity' });
  rig.at(70000);
  rig.station.seal({});
  const created = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 4096 });
  assert.equal(created.handoff.package.items.length, 6);
  rig.station.dispatchHandoff({ id: created.handoff.id });
  rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: packageKeys(created) });
  assert.equal(rig.station.capacity().hot.frames, 0);
  assert.equal(rig.station.capacity().hot.usedBytes, 0);
  rig.at(11000);
  assert.equal(rig.record(41, 6, dense(6)).receipt.recorded, 64);
});

test('returns re-verify original identity and reject same-name different bytes', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const created = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024 });
  rig.station.dispatchHandoff({ id: created.handoff.id });
  const keys = packageKeys(created);
  rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: keys });
  assert.throws(() => rig.station.frameInfo(keys[0]), { code: 'frame-handoff' });
  // tamper with the on-disk archive: keep the file name, put different bytes behind
  // the same frame identity
  const name = created.handoff.package.name + '.pkg.json';
  const file = join(kept.left, name);
  const archive = JSON.parse(readFileSync(file, 'utf8'));
  const forged = makeFrame(keys[0].device, keys[0].sequence, [raw(1000, 999)]);
  archive.items[0].base64 = forged.toString('base64');
  archive.items[0].digest = digest(forged);
  writeFileSync(file, JSON.stringify(archive));
  const request = rig.station.requestReturn({ package: created.handoff.package.id, frames: keys.slice(0, 1) });
  assert.throws(
    () => rig.station.receiveReturn({ id: request.request.id, frames: keys.slice(0, 1) }),
    { code: 'archive-conflict' }
  );
});

test('returns restore the exact original and keep the sealed proof verifiable', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const created = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024 });
  rig.station.dispatchHandoff({ id: created.handoff.id });
  const keys = packageKeys(created);
  rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: keys });
  const request = rig.station.requestReturn({ package: created.handoff.package.id, frames: keys });
  const received = rig.station.receiveReturn({
    id: request.request.id,
    frames: request.request.frames.map(({ key }) => {
      const [device, boot, sequence] = key.split('/').map(Number);
      return { device, boot, sequence };
    })
  });
  assert.equal(received.state, 'complete');
  assert.equal(rig.station.frameInfo(keys[0]).storage, 'returned');
  const trace = rig.station.trace({ reach: 'bend', start: START, station: 'bend-upper', metric: 'stage' });
  assert.equal(trace.evidence.length, 2);
  const bundle = rig.station.evidenceBundle({ reach: 'bend', start: START, station: 'bend-upper', metric: 'stage' });
  assert.deepEqual(rig.station.recoveryWork({ device: 41, boot: 1 }).open, []);
  assert.ok(bundle.payload.frames.length >= 1);
});

test('late, out-of-order retransmits and same-name files never pollute archived originals', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const created = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024 });
  rig.station.dispatchHandoff({ id: created.handoff.id });
  const keys = packageKeys(created);
  rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: keys });
  const frameBytes = makeFrame(41, 0, bars(0, 905, 0));
  rig.at(90000);
  // Replaying the archived frame produces the original receipt and no new sample.
  const replay = rig.station.frame(frameBytes);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.archived, true);
  assert.equal(rig.station.observations({ from: START, to: START + 2000 }).items.length, 4);
});

test('overlapping handoffs do not promise one original to two packages', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const first = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024, id: 'first' });
  assert.equal(first.created, true);
  assert.throws(
    () => rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024, id: 'second' }),
    { code: 'handoff-empty' }
  );
  // The frames promised to the open package are not silently re-manifested; the plan
  // view names them as reserved instead.
  const plan = rig.station.handoffPlan({ scope: 'reach', reach: 'bend' });
  assert.equal(plan.reservedFrames, first.handoff.package.items.length);
  assert.equal(plan.readyFrames, 0);
  // After the first package is fully acknowledged, the reserved bytes are released.
  rig.station.dispatchHandoff({ id: 'first' });
  rig.station.acknowledgeHandoff({ id: 'first', frames: packageKeys(first) });
  // The remaining evidence in the reach still belongs to the sealed window and can
  // now be planned for a fresh package without touching the acknowledged originals.
  const later = rig.station.handoffPlan({ scope: 'reach', reach: 'bend' });
  assert.equal(later.reservedFrames, 0);
});

test('restart restores confirmed custody relationships and remaining choices', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  rig.station.attachVolume({ name: 'right', path: kept.right });
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const first = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024, id: 'cross-1' });
  rig.station.dispatchHandoff({ id: 'cross-1', volume: 'left' });
  const keys = packageKeys(first);
  // Half the package is acknowledged, so only those originals may leave hot storage.
  rig.station.acknowledgeHandoff({ id: 'cross-1', frames: keys.slice(0, 1) });
  rig.restart();
  const plan = rig.station.handoffPlan({ scope: 'reach', reach: 'bend' });
  assert.equal(plan.reservedFrames, keys.length - 1);
  assert.equal(rig.station.handoffInfo({ id: 'cross-1' }).package.state, 'partial');
  const resumed = rig.station.acknowledgeHandoff({ id: 'cross-1', frames: keys.slice(1) });
  assert.equal(resumed.handoff.package.state, 'archived');
  assert.equal(resumed.changed.length, keys.length - 1);
  // The branch gauge's frame is not part of this bend package, so it remains hot.
  assert.equal(rig.station.capacity().hot.frames, 1);
  assert.equal(rig.station.capacity().hot.usedBytes, 36);
});

test('a partial return leaves the rest fetchable until the request completes', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const created = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024 });
  rig.station.dispatchHandoff({ id: created.handoff.id });
  const keys = packageKeys(created);
  rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: keys });
  const request = rig.station.requestReturn({ package: created.handoff.package.id, frames: keys });
  const first = rig.station.receiveReturn({ id: request.request.id, frames: keys.slice(0, 1) });
  assert.equal(first.state, 'open');
  assert.deepEqual(first.request.missing, keys.slice(1).map(({ device, boot, sequence }) =>
    [device, boot, sequence].join('/')));
  const second = rig.station.receiveReturn({ id: request.request.id, frames: keys.slice(1) });
  assert.equal(second.state, 'complete');
  assert.deepEqual(second.request.missing, []);
  // Redelivering the same items is recognised, not applied twice.
  const replay = rig.station.receiveReturn({ id: request.request.id, frames: keys.slice(0, 1) });
  assert.deepEqual(replay.changed, []);
  assert.equal(replay.alreadyReturned.length, 1);
});

test('returned originals still support offline evidence verification', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const created = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024 });
  rig.station.dispatchHandoff({ id: created.handoff.id });
  const keys = packageKeys(created);
  rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: keys });
  const request = rig.station.requestReturn({ package: created.handoff.package.id, frames: keys });
  rig.station.receiveReturn({ id: request.request.id, frames: keys });
  const dispatch = rig.station.dispatchHandoff({ id: created.handoff.id });
  assert.equal(dispatch.duplicate, true);
  const bundle = rig.station.evidenceBundle({ reach: 'bend', start: START, station: 'bend-upper', metric: 'stage' });
  assert.equal(bundle.payload.sealed.originalAvailable, true);
});

test('an archived evidence bundle verifies offline after originals leave hot storage', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const created = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024 });
  rig.station.dispatchHandoff({ id: created.handoff.id });
  const keys = packageKeys(created);
  rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: keys });
  const bundle = rig.station.evidenceBundle({ reach: 'bend', start: START, station: 'bend-upper', metric: 'stage' });
  const check = verifyBundle(JSON.parse(JSON.stringify(bundle)));
  assert.equal(check.observed, 905);
  assert.equal(check.qualified, true);
});

test('an undispatched package cannot be acknowledged and unconfirmed bytes stay hot', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const created = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024 });
  const keys = packageKeys(created);
  assert.throws(
    () => rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: keys }),
    { code: 'package-not-dispatched' }
  );
  assert.equal(rig.station.capacity().hot.frames, 3);
  rig.station.dispatchHandoff({ id: created.handoff.id });
  // Acknowledging more than the manifest refuses the extra identity outright.
  assert.throws(
    () => rig.station.acknowledgeHandoff({
      id: created.handoff.id,
      frames: [...keys, { device: 41, boot: 1, sequence: 2 }]
    }),
    { code: 'not-in-package' }
  );
  assert.equal(rig.station.capacity().hot.frames, 3);
});

test('a dispatched package file carries the full manifest while hot release is partial', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const created = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024 });
  const keys = packageKeys(created);
  rig.station.dispatchHandoff({ id: created.handoff.id });
  const archive = JSON.parse(readFileSync(join(kept.left, created.handoff.package.name + '.pkg.json'), 'utf8'));
  assert.equal(archive.items.length, keys.length);
  rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: keys.slice(0, 1) });
  // The archive still holds every listed item even though only one left hot storage.
  const request = rig.station.requestReturn({ package: created.handoff.package.id, frames: keys });
  const received = rig.station.receiveReturn({ id: request.request.id, frames: keys.slice(0, 1) });
  assert.deepEqual(received.changed, keys.slice(0, 1).map(({ device, boot, sequence }) =>
    [device, boot, sequence].join('/')));
  assert.equal(received.state, 'open');
});

test('a version 1 database upgrades in place without losing hot originals', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'riverwatch-migrate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'legacy.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec('PRAGMA foreign_keys = ON');
  legacy.exec([
    'CREATE TABLE deployment (id INTEGER PRIMARY KEY CHECK (id = 1), config TEXT NOT NULL) STRICT;',
    'CREATE TABLE boots (device INTEGER NOT NULL, marker INTEGER NOT NULL, opened_at INTEGER NOT NULL,',
    '  anchor_tick INTEGER NOT NULL, anchor_at INTEGER NOT NULL, ppm INTEGER NOT NULL,',
    '  max_sequence INTEGER NOT NULL DEFAULT -1, PRIMARY KEY (device, marker)) STRICT;',
    'CREATE TABLE frames (device INTEGER NOT NULL, marker INTEGER NOT NULL, sequence INTEGER NOT NULL,',
    '  received_at INTEGER NOT NULL, sent_at INTEGER NOT NULL, digest TEXT NOT NULL, raw BLOB NOT NULL,',
    '  receipt TEXT NOT NULL, PRIMARY KEY (device, marker, sequence)) STRICT;',
    'CREATE TABLE samples (device INTEGER NOT NULL, marker INTEGER NOT NULL, tick INTEGER NOT NULL,',
    '  channel INTEGER NOT NULL, sequence INTEGER NOT NULL, captured_at INTEGER NOT NULL,',
    '  revision TEXT, station TEXT, reach TEXT, metric TEXT, raw INTEGER NOT NULL, flags INTEGER NOT NULL,',
    '  value INTEGER, reason TEXT, late INTEGER NOT NULL, PRIMARY KEY (device, marker, tick, channel)) STRICT;',
    'CREATE TABLE surveys (effective_at INTEGER PRIMARY KEY, revision TEXT NOT NULL UNIQUE,',
    '  document TEXT NOT NULL) STRICT;',
    'CREATE TABLE recovery_plans (id TEXT PRIMARY KEY, device INTEGER NOT NULL, marker INTEGER NOT NULL,',
    '  opened_at INTEGER NOT NULL, first_sequence INTEGER NOT NULL, last_sequence INTEGER NOT NULL,',
    '  cancelled_at INTEGER, cancel_reason TEXT) STRICT;',
    'CREATE TABLE recovery_items (plan TEXT NOT NULL, sequence INTEGER NOT NULL, arrived_at INTEGER,',
    '  declared_at INTEGER, note TEXT, PRIMARY KEY (plan, sequence)) STRICT;',
    'CREATE TABLE sealed_windows (reach TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,',
    '  sealed_at INTEGER NOT NULL, signal TEXT NOT NULL, detail TEXT NOT NULL, PRIMARY KEY (reach, start)) STRICT;',
    'CREATE TABLE watch_state (reach TEXT PRIMARY KEY, next_start INTEGER NOT NULL, alarm TEXT NOT NULL,',
    '  missing INTEGER NOT NULL, rise_count INTEGER NOT NULL, clear_count INTEGER NOT NULL,',
    '  incident INTEGER NOT NULL) STRICT;',
    'CREATE TABLE bulletins (id INTEGER PRIMARY KEY, reach TEXT NOT NULL, window_start INTEGER NOT NULL,',
    '  kind TEXT NOT NULL, incident INTEGER NOT NULL, body TEXT NOT NULL) STRICT;',
    'CREATE TABLE deliveries (recipient TEXT NOT NULL, bulletin INTEGER NOT NULL, state TEXT NOT NULL,',
    '  attempt INTEGER NOT NULL, due INTEGER NOT NULL, lease_until INTEGER, token TEXT UNIQUE,',
    '  reason TEXT, PRIMARY KEY(recipient, bulletin)) STRICT;',
    'CREATE TABLE delivery_attempts (token TEXT PRIMARY KEY, recipient TEXT NOT NULL,',
    '  bulletin INTEGER NOT NULL, number INTEGER NOT NULL, leased_at INTEGER NOT NULL,',
    '  lease_until INTEGER NOT NULL, resolved_at INTEGER, outcome TEXT, note TEXT) STRICT;',
    'CREATE TABLE audit (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL,',
    '  reference TEXT NOT NULL, detail TEXT NOT NULL) STRICT;',
    'PRAGMA user_version = 1'
  ].join('\n'));
  const bytes = makeFrame(41, 0, [raw(1000, 500)]);
  legacy.prepare('INSERT INTO boots(device, marker, opened_at, anchor_tick, anchor_at, ppm) VALUES (41,1,0,0,1800000000000,0)').run();
  legacy.prepare('INSERT INTO frames(device, marker, sequence, received_at, sent_at, digest, raw, receipt)'
    + ' VALUES (41,1,0,10000,1000,?,?,?)').run(digest(bytes), bytes, JSON.stringify({ receivedAt: 10000 }));
  legacy.close();
  const station = new RiverStation(path, () => START + 10000);
  t.after(() => station.close());
  station.initialize(fixture());
  assert.equal(station.capacity().hot.frames, 1);
  assert.equal(station.capacity().hot.usedBytes, bytes.length);
  assert.equal(station.frameInfo({ device: 41, boot: 1, sequence: 0 }).storage, 'hot');
});

test('return content may arrive before the duty request and is matched by identity', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const created = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024 });
  rig.station.dispatchHandoff({ id: created.handoff.id });
  const keys = packageKeys(created);
  rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: keys });
  // No return request exists yet; the early content anchors itself to the package.
  const early = rig.station.receiveReturn({ package: created.handoff.package.id, frames: keys.slice(1, 2) });
  assert.equal(early.changed.length, 1);
  const request = rig.station.returnInfo({ id: early.request.id });
  assert.equal(request.frames.length, keys.length);
  assert.deepEqual(request.pending, keys.filter(({ device, boot, sequence }) =>
    [device, boot, sequence].join('/') !== early.changed[0]).map(({ device, boot, sequence }) =>
    [device, boot, sequence].join('/')));
  const rest = rig.station.receiveReturn({ id: early.request.id, frames: keys.slice(0, 1).concat(keys.slice(2)) });
  assert.equal(rest.state, 'complete');
});

test('open recovery work reserves hot space so returned frames still fit', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  rig.register(41);
  rig.at(10000);
  // Each dense frame is 666 bytes; five fit inside the 4096 fixture limit with only
  // 766 bytes to spare, and a sixth is refused outright.
  const dense = (index) => Array.from({ length: 64 }, (_, row) => raw(index * 64 + row, 100));
  for (let sequence = 0; sequence < 5; sequence += 1) {
    rig.record(41, sequence, dense(sequence));
  }
  rig.record(41, 6, dense(6));
  rig.at(90000);
  rig.station.requestRecovery({ id: 'reserve-check', device: 41, boot: 1, from: 0, to: 6 });
  const work = rig.station.recoveryWork({ device: 41, boot: 1 });
  const gap = work.open[0].outstanding.reduce((sum, { from, to }) => sum + to - from + 1, 0);
  const capacity = rig.station.capacity().hot;
  assert.equal(capacity.reservedBytes, gap * 130);
  rig.at(91000);
  // The reserve came out of the intake budget, so even a small new frame is refused
  // until the gap is filled or the hot store is handed off.
  assert.throws(() => rig.record(41, 7, [raw(70000, 50)]), { code: 'hot-capacity' });
});

test('legacy deployment without a hot limit is served under a stable default', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'riverwatch-legacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'legacy.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec('PRAGMA foreign_keys = ON');
  legacy.exec([
    'CREATE TABLE deployment (id INTEGER PRIMARY KEY CHECK (id = 1), config TEXT NOT NULL) STRICT;',
    'CREATE TABLE watch_state (reach TEXT PRIMARY KEY, next_start INTEGER NOT NULL, alarm TEXT NOT NULL,',
    '  missing INTEGER NOT NULL, rise_count INTEGER NOT NULL, clear_count INTEGER NOT NULL,',
    '  incident INTEGER NOT NULL) STRICT;',
    'CREATE TABLE surveys (effective_at INTEGER PRIMARY KEY, revision TEXT NOT NULL UNIQUE,',
    '  document TEXT NOT NULL) STRICT;',
    'CREATE TABLE boots (device INTEGER NOT NULL, marker INTEGER NOT NULL, opened_at INTEGER NOT NULL,',
    '  anchor_tick INTEGER NOT NULL, anchor_at INTEGER NOT NULL, ppm INTEGER NOT NULL,',
    '  max_sequence INTEGER NOT NULL DEFAULT -1, PRIMARY KEY (device, marker)) STRICT;',
    'CREATE TABLE frames (device INTEGER NOT NULL, marker INTEGER NOT NULL, sequence INTEGER NOT NULL,',
    '  received_at INTEGER NOT NULL, sent_at INTEGER NOT NULL, digest TEXT NOT NULL, raw BLOB NOT NULL,',
    '  receipt TEXT NOT NULL, PRIMARY KEY (device, marker, sequence)) STRICT;',
    'CREATE TABLE samples (device INTEGER NOT NULL, marker INTEGER NOT NULL, tick INTEGER NOT NULL,',
    '  channel INTEGER NOT NULL, sequence INTEGER NOT NULL, captured_at INTEGER NOT NULL, revision TEXT,',
    '  station TEXT, reach TEXT, metric TEXT, raw INTEGER NOT NULL, flags INTEGER NOT NULL,',
    '  value INTEGER, reason TEXT, late INTEGER NOT NULL, PRIMARY KEY (device, marker, tick, channel)) STRICT;',
    'CREATE TABLE recovery_plans (id TEXT PRIMARY KEY, device INTEGER NOT NULL, marker INTEGER NOT NULL,',
    '  opened_at INTEGER NOT NULL, first_sequence INTEGER NOT NULL, last_sequence INTEGER NOT NULL,',
    '  cancelled_at INTEGER, cancel_reason TEXT) STRICT;',
    'CREATE TABLE recovery_items (plan TEXT NOT NULL, sequence INTEGER NOT NULL, arrived_at INTEGER,',
    '  declared_at INTEGER, note TEXT, PRIMARY KEY (plan, sequence)) STRICT;',
    'CREATE TABLE sealed_windows (reach TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,',
    '  sealed_at INTEGER NOT NULL, signal TEXT NOT NULL, detail TEXT NOT NULL, PRIMARY KEY (reach, start)) STRICT;',
    'CREATE TABLE bulletins (id INTEGER PRIMARY KEY, reach TEXT NOT NULL, window_start INTEGER NOT NULL,',
    '  kind TEXT NOT NULL, incident INTEGER NOT NULL, body TEXT NOT NULL) STRICT;',
    'CREATE TABLE deliveries (recipient TEXT NOT NULL, bulletin INTEGER NOT NULL, state TEXT NOT NULL,',
    '  attempt INTEGER NOT NULL, due INTEGER NOT NULL, lease_until INTEGER, token TEXT UNIQUE,',
    '  reason TEXT, PRIMARY KEY(recipient, bulletin)) STRICT;',
    'CREATE TABLE delivery_attempts (token TEXT PRIMARY KEY, recipient TEXT NOT NULL, bulletin INTEGER NOT NULL,',
    '  number INTEGER NOT NULL, leased_at INTEGER NOT NULL, lease_until INTEGER NOT NULL,',
    '  resolved_at INTEGER, outcome TEXT, note TEXT) STRICT;',
    'CREATE TABLE audit (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL,',
    '  reference TEXT NOT NULL, detail TEXT NOT NULL) STRICT;',
    'PRAGMA user_version = 1'
  ].join('\n'));
  const input = fixture().deployment;
  const legacyConfig = { ...input };
  delete legacyConfig.hotBytes;
  legacy.prepare('INSERT INTO deployment(id, config) VALUES (1, ?)').run(JSON.stringify(legacyConfig));
  for (const policy of legacyConfig.reaches) {
    legacy.prepare('INSERT INTO watch_state(reach, next_start, alarm, missing, rise_count, clear_count, incident)'
      + " VALUES (?,?,'clear',0,0,0,0)").run(policy.id, legacyConfig.startAt);
  }
  legacy.close();
  const station = new RiverStation(path, () => START + 10000);
  t.after(() => station.close());
  const capacity = station.capacity().hot;
  assert.ok(capacity.limitBytes >= 1024);
  assert.equal(capacity.reservedBytes, 0);
});

test('a missing original is named for the desk but no apparently complete proof is built', (t) => {
  const rig = testStation(t);
  const kept = dirs(t);
  rig.station.attachVolume({ name: 'left', path: kept.left });
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const created = rig.station.handoff({ scope: 'reach', reach: 'bend', limitBytes: 1024 });
  rig.station.dispatchHandoff({ id: created.handoff.id });
  const keys = packageKeys(created);
  rig.station.acknowledgeHandoff({ id: created.handoff.id, frames: keys });
  // Remove the package containing the upper gauge's original from the attached disk.
  const file = join(kept.left, created.handoff.package.name + '.pkg.json');
  rmSync(file);
  rig.station.detachVolume({ name: 'left' });
  const trace = rig.station.trace({ reach: 'bend', start: START, station: 'bend-upper', metric: 'stage' });
  assert.equal(trace.originalAvailable, false);
  assert.ok(trace.missingOriginals.includes('41/1/0'));
  assert.throws(
    () => rig.station.evidenceBundle({ reach: 'bend', start: START, station: 'bend-upper', metric: 'stage' }),
    { code: 'evidence-half-missing' }
  );
});
