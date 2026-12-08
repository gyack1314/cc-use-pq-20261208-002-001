import { fail, integer, list, oneOf, shape, text, word } from '../support/values.js';
import { recoveryReserve } from '../receiver/intake.js';
import {
  chooseVolume, packageManifest, volumeRemaining, volumeRow, writePackageFile
} from './volumes.js';

export const MAX_HANDOFF_ITEMS = 512;
export const MAX_ACK_ITEMS = 512;

// One frame can support many windows and inspections, so a handoff selects frames by
// reach or window membership rather than by arrival time. A shared frame is listed on
// one package at a time; acknowledged originals do not block a later window from
// being planned, because the custody archive still carries the bytes for proof.
function scopedFrames(store, scope) {
  if (scope.mode === 'reach') {
    return store.all(
      'SELECT DISTINCT f.device, f.marker, f.sequence, f.digest, f.bytes, f.received_at'
        + ' FROM frames f JOIN samples s ON s.device = f.device AND s.marker = f.marker AND s.sequence = f.sequence'
        + " WHERE f.storage = 'hot' AND s.reach = ?"
        + ' ORDER BY f.received_at, f.device, f.marker, f.sequence',
      scope.reach
    );
  }
  return store.all(
    'SELECT DISTINCT f.device, f.marker, f.sequence, f.digest, f.bytes, f.received_at'
      + ' FROM frames f JOIN samples s ON s.device = f.device AND s.marker = f.marker AND s.sequence = f.sequence'
      + " WHERE f.storage = 'hot' AND s.captured_at >= ? AND s.captured_at < ?"
      + ' ORDER BY f.received_at, f.device, f.marker, f.sequence',
    scope.windowStart, scope.windowEnd
  );
}

// A frame already promised to another package that has not been acknowledged is not
// available for a second manifest. Overlapping requests would otherwise put the same
// original on two packages and let one acknowledgement release the other's evidence.
function reservedByOtherPackage(store, row) {
  return store.get(
    'SELECT 1 AS held FROM package_items i JOIN archive_packages p ON p.id = i.package'
      + ' WHERE i.device = ? AND i.marker = ? AND i.sequence = ? AND i.acked_at IS NULL'
      + " AND p.state IN ('open','dispatched','partial') LIMIT 1",
    row.device, row.marker, row.sequence
  ) !== undefined;
}

// A frame that reaches into a collecting window must stay reachable while that window
// is still open, even when an older handoff would otherwise sweep it up.
function reachesOpenWindow(store, row) {
  return store.get(
    'SELECT 1 AS active FROM samples s JOIN watch_state w ON w.reach = s.reach'
      + ' WHERE s.device = ? AND s.marker = ? AND s.sequence = ?'
      + ' AND s.reach IS NOT NULL AND s.captured_at >= w.next_start LIMIT 1',
    row.device, row.marker, row.sequence
  ) !== undefined;
}

function hotTotals(store) {
  const hot = store.get(
    "SELECT coalesce(sum(bytes), 0) AS used, count(*) AS count FROM frames WHERE storage = 'hot'"
  );
  const returned = store.get(
    "SELECT coalesce(sum(bytes), 0) AS used, count(*) AS count FROM frames WHERE storage = 'returned'"
  );
  return { used: hot.used, count: hot.count, returned: returned.used, returnedFrames: returned.count };
}

export function hotCapacity(store, config) {
  const { used, count, returned, returnedFrames } = hotTotals(store);
  return {
    limitBytes: config.hotBytes,
    usedBytes: used,
    returnedBytes: returned,
    reservedBytes: recoveryReserve(store, config),
    availableBytes: Math.max(0, config.hotBytes - used - recoveryReserve(store, config)),
    frames: count,
    returnedFrames
  };
}

export function handoffRow(store, id) {
  const row = store.get('SELECT * FROM handoffs WHERE id = ?', id);
  if (!row) {
    fail('missing-handoff', 'no handoff has this id', 404);
  }
  return row;
}

function packageRow(store, id) {
  const row = store.get('SELECT * FROM archive_packages WHERE id = ?', id);
  if (!row) {
    fail('missing-package', 'no archive package has this id', 404);
  }
  return row;
}

function scopeFromInput(input) {
  if (input.scope === 'reach') {
    return { mode: 'reach', reach: word(input.reach, 'reach') };
  }
  const windowStart = integer(input.windowStart, 'window start');
  return {
    mode: 'window',
    windowStart,
    windowEnd: integer(input.windowEnd, 'window end', windowStart + 1)
  };
}

function nextId(store, now) {
  const count = store.get('SELECT count(*) AS count FROM handoffs').count + 1;
  return 'handoff-' + now + '-' + count;
}

// Duty planning view: which originals can leave now, which are still promised to an
// unacknowledged package, and which must stay hot for a window still collecting.
export function handoffPlan(store, config, input) {
  shape(input, ['scope'], ['reach', 'windowStart', 'windowEnd', 'limitBytes'], 'handoff plan');
  oneOf(input.scope, ['reach', 'window'], 'handoff scope');
  const limitBytes = integer(input.limitBytes ?? config.hotBytes, 'handoff byte limit', 1, config.hotBytes);
  const scope = scopeFromInput(input);
  const frames = scopedFrames(store, scope);
  let ready = 0;
  let readyBytes = 0;
  let deferred = 0;
  let reserved = 0;
  let held = 0;
  for (const row of frames) {
    if (reachesOpenWindow(store, row)) {
      deferred += 1;
    } else if (reservedByOtherPackage(store, row)) {
      reserved += 1;
      held += row.bytes;
    } else if (readyBytes + row.bytes <= limitBytes && ready < MAX_HANDOFF_ITEMS) {
      ready += 1;
      readyBytes += row.bytes;
    }
  }
  return {
    scope,
    limitBytes,
    hot: hotCapacity(store, config),
    readyFrames: ready,
    readyBytes,
    pendingWindowFrames: deferred,
    reservedFrames: reserved,
    reservedBytes: held,
    volumes: store.all('SELECT name FROM custody_volumes WHERE attached = 1 ORDER BY name')
      .map(({ name }) => ({ name, remainingBytes: volumeRemaining(store, name) }))
  };
}

export function viewHandoff(store, row) {
  const pack = row.primary_package === null ? null : store.get(
    'SELECT * FROM archive_packages WHERE id = ?', row.primary_package
  );
  const items = pack === null ? [] : store.all(
    'SELECT device, marker, sequence, digest, bytes, acked_at, ack_volume FROM package_items'
      + ' WHERE package = ? ORDER BY device, marker, sequence', pack.id
  );
  return {
    id: row.id,
    state: row.state,
    scope: JSON.parse(row.scope),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    limitBytes: row.limit_bytes,
    volume: row.volume,
    package: pack === null ? null : {
      id: pack.id,
      name: pack.name,
      bytes: pack.bytes,
      itemCount: pack.item_count,
      state: pack.state,
      volume: pack.volume,
      manifestDigest: pack.manifest_digest,
      dispatchedAt: pack.dispatched_at,
      acknowledgedAt: pack.acknowledged_at,
      items: items.map((item) => ({
        key: [item.device, item.marker, item.sequence].join('/'),
        bytes: item.bytes,
        acknowledgedAt: item.acked_at,
        acknowledgedOn: item.ack_volume
      }))
    }
  };
}

export function createHandoff(store, config, input, now) {
  shape(input, ['scope', 'limitBytes'], ['id', 'reach', 'windowStart', 'windowEnd', 'volume'], 'handoff request');
  oneOf(input.scope, ['reach', 'window'], 'handoff scope');
  const limitBytes = integer(input.limitBytes, 'handoff byte limit', 1, config.hotBytes);
  const id = input.id === undefined ? nextId(store, now) : word(input.id, 'handoff id');
  const existing = store.get('SELECT * FROM handoffs WHERE id = ?', id);
  if (existing) {
    const requested = JSON.stringify(scopeFromInput(input));
    if (existing.scope !== requested || existing.limit_bytes !== limitBytes) {
      fail('handoff-conflict', 'handoff id already describes a different request', 409);
    }
    return { created: false, handoff: viewHandoff(store, existing) };
  }
  const volume = input.volume === undefined ? null : word(input.volume, 'volume');
  if (volume !== null) {
    volumeRow(store, volume);
  }
  const scope = scopeFromInput(input);
  const frames = scopedFrames(store, scope);
  const chosen = [];
  let bytes = 0;
  let deferred = 0;
  let reserved = 0;
  for (const row of frames) {
    if (reachesOpenWindow(store, row)) {
      deferred += 1;
      continue;
    }
    if (reservedByOtherPackage(store, row)) {
      reserved += 1;
      continue;
    }
    if (chosen.length >= MAX_HANDOFF_ITEMS || bytes + row.bytes > limitBytes) {
      continue;
    }
    chosen.push(row);
    bytes += row.bytes;
    if (bytes >= limitBytes) {
      break;
    }
  }
  if (!chosen.length) {
    fail('handoff-empty', 'no eligible hot frames fit within the handoff limit', 409);
  }
  if (volume !== null && volumeRemaining(store, volume) < bytes) {
    fail('custody-capacity', 'the selected custody volume cannot hold this package', 507);
  }
  const manifestDigest = packageManifest(id, chosen);
  store.run(
    'INSERT INTO handoffs(id, created_at, updated_at, state, scope, limit_bytes, reserved_bytes, volume, primary_package) '
      + "VALUES (?,?,?,'open',?,?,?,?,?)",
    id, now, now, JSON.stringify(scope), limitBytes, bytes, volume, id
  );
  store.run(
    'INSERT INTO archive_packages(id, handoff, name, created_at, bytes, item_count, manifest_digest, state, volume) '
      + "VALUES (?,?,?,?,?,?,?,'open',?)",
    id, id, id, now, bytes, chosen.length, manifestDigest, volume
  );
  for (const row of chosen) {
    store.run(
      'INSERT INTO package_items(package, device, marker, sequence, digest, bytes) VALUES (?,?,?,?,?,?)',
      id, row.device, row.marker, row.sequence, row.digest, row.bytes
    );
  }
  store.audit(now, 'handoff-created', id, {
    scope, limitBytes, bytes, items: chosen.length, deferredFrames: deferred, reservedFrames: reserved
  });
  return {
    created: true,
    handoff: viewHandoff(store, handoffRow(store, id)),
    deferredFrames: deferred,
    reservedFrames: reserved,
    eligibleRemaining: frames.length - chosen.length - deferred - reserved,
    capacity: hotCapacity(store, config)
  };
}

export function dispatchHandoff(store, config, input, now) {
  shape(input, ['id'], ['volume'], 'handoff dispatch');
  const handoff = handoffRow(store, word(input.id, 'handoff id'));
  const pack = packageRow(store, handoff.primary_package);
  if (pack.state === 'dispatched' || pack.state === 'partial'
      || pack.state === 'acknowledged' || pack.state === 'archived') {
    if (input.volume !== undefined && handoff.volume !== null && input.volume !== handoff.volume) {
      fail('dispatch-conflict', 'handoff was already dispatched to another volume', 409);
    }
    return { dispatched: false, duplicate: true, handoff: viewHandoff(store, handoff) };
  }
  const requested = input.volume === undefined ? handoff.volume : word(input.volume, 'volume');
  const volume = requested ?? chooseVolume(store, pack.bytes, now);
  if (volume === null) {
    fail('volume-required', 'no attached custody volume has room for this package', 507);
  }
  if (volumeRemaining(store, volume) < pack.bytes) {
    fail('custody-capacity', 'the custody volume cannot hold this package', 507);
  }
  const items = store.all(
    'SELECT i.device, i.marker, i.sequence, i.digest, i.bytes, f.raw FROM package_items i'
      + ' JOIN frames f ON f.device = i.device AND f.marker = i.marker AND f.sequence = i.sequence'
      + ' WHERE i.package = ? AND f.raw IS NOT NULL ORDER BY i.device, i.marker, i.sequence',
    pack.id
  );
  const remaining = store.get(
    'SELECT count(*) AS count FROM package_items WHERE package = ? AND acked_at IS NULL', pack.id
  ).count;
  if (items.length !== remaining) {
    fail('package-incomplete', 'unacknowledged hot frames for this package are no longer all present', 409);
  }
  writePackageFile(store, pack, volume, items, now);
  store.run('UPDATE handoffs SET volume = ?, state = ?, updated_at = ? WHERE id = ?',
    volume, 'dispatched', now, handoff.id);
  store.run('UPDATE archive_packages SET state = ?, dispatched_at = ? WHERE id = ?', 'dispatched', now, pack.id);
  store.audit(now, 'handoff-dispatched', handoff.id, {
    volume, bytes: pack.bytes, items: items.length, manifestDigest: pack.manifest_digest
  });
  return { dispatched: true, duplicate: false, handoff: viewHandoff(store, handoffRow(store, handoff.id)) };
}

function listedKeys(input, label) {
  const available = list(input, label, 1, MAX_ACK_ITEMS);
  const unique = new Set();
  return available.map((entry) => {
    shape(entry, ['device', 'boot', 'sequence'], [], label + ' entry');
    const key = [
      integer(entry.device, 'device', 1, 0xffffffff),
      integer(entry.boot, 'boot', 1, 0xffffffff),
      integer(entry.sequence, 'sequence', 0, 0xffffffff)
    ].join('/');
    if (unique.has(key)) {
      fail('invalid-input', label + ' repeats a frame identity');
    }
    unique.add(key);
    return key;
  });
}

function refreshState(store, handoff, now) {
  const pack = packageRow(store, handoff.primary_package);
  const items = store.all('SELECT acked_at FROM package_items WHERE package = ?', pack.id);
  const acked = items.filter(({ acked_at }) => acked_at !== null).length;
  let state;
  if (pack.state === 'archived') {
    state = 'acknowledged';
    store.run('UPDATE archive_packages SET acknowledged_at = coalesce(acknowledged_at, ?) WHERE id = ?', now, pack.id);
  } else if (acked === items.length) {
    state = 'acknowledged';
    store.run('UPDATE archive_packages SET state = ?, acknowledged_at = ? WHERE id = ?', state, now, pack.id);
  } else if (acked === 0) {
    state = pack.dispatched_at === null ? 'open' : 'dispatched';
    store.run('UPDATE archive_packages SET state = ? WHERE id = ?', state, pack.id);
  } else {
    state = 'partial';
    store.run('UPDATE archive_packages SET state = ? WHERE id = ?', state, pack.id);
  }
  store.run('UPDATE handoffs SET state = ?, updated_at = ? WHERE id = ?', state, now, handoff.id);
  return state;
}

export function acknowledgeHandoff(store, config, input, now) {
  shape(input, ['id', 'frames'], ['volume', 'manifestDigest'], 'handoff acknowledgement');
  const handoff = handoffRow(store, word(input.id, 'handoff id'));
  if (handoff.state === 'cancelled') {
    fail('handoff-cancelled', 'handoff was cancelled', 409);
  }
  const pack = packageRow(store, handoff.primary_package);
  if (pack.dispatched_at === null) {
    fail('package-not-dispatched', 'dispatch the package before acknowledging it', 409);
  }
  // Acceptance may arrive on either rotating disk. The disk named by the custodian is
  // recorded, but the package identity is never tied to whichever disk happens to hold
  // it, so detaching one drive cannot invalidate acceptance on the other.
  const volume = input.volume === undefined
    ? pack.volume
    : word(input.volume, 'acknowledgement volume');
  if (volume !== null) {
    volumeRow(store, volume);
  }
  if (input.manifestDigest !== undefined
      && text(input.manifestDigest, 'manifest digest', 64) !== pack.manifest_digest) {
    fail('manifest-conflict', 'acknowledged manifest differs from the dispatched package', 409);
  }
  const keys = listedKeys(input.frames, 'acknowledged frames');
  const items = new Map(store.all('SELECT * FROM package_items WHERE package = ?', pack.id)
    .map((row) => [[row.device, row.marker, row.sequence].join('/'), row]));
  const changed = [];
  const already = [];
  for (const key of keys) {
    const item = items.get(key);
    if (!item) {
      fail('not-in-package', 'frame is not listed on this package', 409);
    }
    if (item.acked_at !== null) {
      if (volume !== null && item.ack_volume !== null && item.ack_volume !== volume) {
        fail('acknowledgement-conflict', 'frame was acknowledged on another volume', 409);
      }
      already.push(key);
      continue;
    }
    store.run(
      'UPDATE package_items SET acked_at = ?, ack_volume = ? WHERE package = ? AND device = ? AND marker = ? AND sequence = ?',
      now, volume, pack.id, item.device, item.marker, item.sequence
    );
    changed.push(key);
  }
  const state = refreshState(store, handoff, now);
  if (changed.length) {
    store.audit(now, 'handoff-acknowledged', handoff.id, { volume, frames: changed, state });
  }
  return {
    changed,
    alreadyAcknowledged: already,
    state,
    handoff: viewHandoff(store, handoffRow(store, handoff.id))
  };
}

// Only a package the custodian has acknowledged item-by-item is allowed to leave hot
// storage. A partial acknowledgement leaves the rest of the evidence in place.
export function releaseAcknowledged(store, now) {
  const packs = store.all(
    'SELECT * FROM archive_packages WHERE state IN (\'partial\',\'acknowledged\',\'archived\')'
  );
  const released = [];
  let bytes = 0;
  for (const pack of packs) {
    const items = store.all(
      'SELECT * FROM package_items WHERE package = ? AND acked_at IS NOT NULL', pack.id
    );
    for (const item of items) {
      const frame = store.get(
        'SELECT raw FROM frames WHERE device = ? AND marker = ? AND sequence = ?',
        item.device, item.marker, item.sequence
      );
      if (!frame || frame.raw === null) {
        continue;
      }
      store.run('UPDATE frames SET storage = ?, raw = NULL WHERE device = ? AND marker = ? AND sequence = ?',
        'archived', item.device, item.marker, item.sequence);
      released.push([item.device, item.marker, item.sequence].join('/'));
      bytes += item.bytes;
    }
    // A partial package never releases the unconfirmed remainder. The package closes
    // only once every listed item has both been acknowledged and left hot storage, so
    // a later acknowledgement of the remaining items still finds their bytes in place.
    const pending = store.get(
      'SELECT count(*) AS count FROM package_items i JOIN frames f'
        + ' ON f.device = i.device AND f.marker = i.marker AND f.sequence = i.sequence'
        + ' WHERE i.package = ? AND f.raw IS NOT NULL', pack.id
    ).count;
    if (pending === 0) {
      if (pack.state !== 'archived') {
        store.run('UPDATE archive_packages SET state = ?, acknowledged_at = ? WHERE id = ?',
          'archived', now, pack.id);
      }
      store.run('UPDATE handoffs SET state = ?, updated_at = ? WHERE id = ?', 'acknowledged', now, pack.handoff);
    }
  }
  if (released.length) {
    store.audit(now, 'frames-archived', 'custody', { frames: released, bytes });
  }
  return { released, bytes };
}
