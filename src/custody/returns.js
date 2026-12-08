import { digest, fail, integer, list, shape, word } from '../support/values.js';
import { decodeFrame } from '../wire/burst.js';
import { locateFrame, volumeRow } from './volumes.js';

const MAX_RETURN_ITEMS = 512;

function packageRow(store, id) {
  const row = store.get('SELECT * FROM archive_packages WHERE id = ?', id);
  if (!row) {
    fail('missing-package', 'no archive package has this id', 404);
  }
  return row;
}

function returnRow(store, id) {
  const row = store.get('SELECT * FROM returns WHERE id = ?', id);
  if (!row) {
    fail('missing-return', 'no return request has this id', 404);
  }
  return row;
}

function frameKey(device, marker, sequence) {
  return [device, marker, sequence].join('/');
}

function shapeKeys(available, label, limit) {
  const unique = new Set();
  return available.map((entry) => {
    shape(entry, ['device', 'boot', 'sequence'], [], label);
    const key = frameKey(
      integer(entry.device, 'device', 1, 0xffffffff),
      integer(entry.boot, 'boot', 1, 0xffffffff),
      integer(entry.sequence, 'sequence', 0, 0xffffffff)
    );
    if (unique.has(key)) {
      fail('invalid-input', label + ' repeats a frame identity');
    }
    unique.add(key);
    return key;
  });
}

function requestedKeys(input) {
  return shapeKeys(list(Array.isArray(input) ? input : input.frames, 'return frames', 1, MAX_RETURN_ITEMS),
    'return frame', MAX_RETURN_ITEMS);
}

// A return may ask for the whole package or an explicit list. The list is required to
// be a subset of the package manifest so a request can never invent an archived frame.
// An explicit id makes the request idempotent. Deliveries are matched item by item,
// so content may arrive in any order and a later batch completes the same request.
export function requestReturn(store, input, now) {
  shape(input, ['package'], ['id', 'frames'], 'custody return request');
  const pack = packageRow(store, word(input.package, 'package id'));
  const id = input.id === undefined ? 'return-' + now + '-' + (store.get('SELECT count(*) AS count FROM returns').count + 1)
    : word(input.id, 'return id');
  const existing = store.get('SELECT * FROM returns WHERE id = ?', id);
  if (existing) {
    return { created: false, request: viewReturn(store, existing) };
  }
  const manifest = store.all(
    'SELECT device, marker, sequence, digest, bytes FROM package_items WHERE package = ? ORDER BY device, marker, sequence',
    pack.id
  );
  if (!manifest.length) {
    fail('package-empty', 'the package lists no frames', 409);
  }
  const keys = input.frames === undefined ? null : requestedKeys(input);
  const wanted = keys === null
    ? manifest
    : manifest.filter((item) => keys.includes(frameKey(item.device, item.marker, item.sequence)));
  if (!wanted.length || (keys !== null && wanted.length !== keys.length)) {
    fail('not-in-package', 'every requested frame must belong to this package', 409);
  }
  const bytes = wanted.reduce((sum, item) => sum + item.bytes, 0);
  store.run(
    'INSERT INTO returns(id, package, created_at, updated_at, state, bytes, item_count, returned_count) '
      + "VALUES (?,?,?,?,'open',?,?,0)",
    id, pack.id, now, now, bytes, wanted.length
  );
  for (const item of wanted) {
    store.run(
      'INSERT INTO return_items(return_id, device, marker, sequence, digest, bytes) VALUES (?,?,?,?,?,?)',
      id, item.device, item.marker, item.sequence, item.digest, item.bytes
    );
  }
  store.audit(now, 'custody-return-requested', id, { package: pack.id, frames: wanted.length, bytes });
  return { created: true, request: viewReturn(store, returnRow(store, id) ) };
}

function viewReturn(store, row) {
  const items = store.all(
    'SELECT device, marker, sequence, digest, bytes, returned_at FROM return_items WHERE return_id = ?'
      + ' ORDER BY device, marker, sequence', row.id
  );
  return {
    id: row.id,
    package: row.package,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    bytes: row.bytes,
    frames: items.map((item) => ({
      key: frameKey(item.device, item.marker, item.sequence),
      bytes: item.bytes,
      returnedAt: item.returned_at
    })),
    pending: items.filter(({ returned_at }) => returned_at === null)
      .map((item) => frameKey(item.device, item.marker, item.sequence)),
    missing: missingItems(store, row.package, items)
  };
}

// Frames on a package that are no longer in hot storage and have not been returned are
// the ones a duty desk would notice as missing evidence.
function missingItems(store, packageId, returnItems) {
  const returned = new Set(returnItems.filter(({ returned_at }) => returned_at !== null)
    .map((item) => frameKey(item.device, item.marker, item.sequence)));
  return store.all('SELECT device, marker, sequence FROM package_items WHERE package = ?', packageId)
    .filter((item) => {
      const frame = store.get(
        'SELECT raw FROM frames WHERE device = ? AND marker = ? AND sequence = ?',
        item.device, item.marker, item.sequence
      );
      return (!frame || frame.raw === null)
        && !returned.has(frameKey(item.device, item.marker, item.sequence));
    })
    .map((item) => frameKey(item.device, item.marker, item.sequence));
}

export function submitReturn(store, config, input, now) {
  shape(input, ['frames'], ['id', 'package', 'volume'], 'custody return delivery');
  let request;
  if (input.id === undefined) {
    // Content may reach the station before the duty desk files a request. Anchor it
    // to an explicit package and open the request from the package manifest.
    if (input.package === undefined) {
      fail('invalid-input', 'early return content needs a package or a return id');
    }
    const created = requestReturn(store, { package: input.package }, now);
    request = returnRow(store, created.request.id);
  } else {
    request = returnRow(store, word(input.id, 'return id'));
  }

  if (input.volume !== undefined) {
    volumeRow(store, word(input.volume, 'return volume'));
  }
  const items = requestedKeys(input.frames);
  const expected = new Map(store.all('SELECT * FROM return_items WHERE return_id = ?', request.id)
    .map((row) => [frameKey(row.device, row.marker, row.sequence), row]));
  const changed = [];
  const already = [];
  for (const key of items) {
    if (!expected.has(key)) {
      fail('not-requested', 'frame is not part of this return request', 409);
    }
    const received = store.get(
      'SELECT digest FROM frames WHERE device = ? AND marker = ? AND sequence = ?',
      ...key.split('/').map(Number)
    );
    const source = received === undefined
      ? locateFrame(store, ...key.split('/').map(Number))
      : locateFrame(store, ...key.split('/').map(Number), received.digest);
    if (source === null) {
      fail('missing-archive', 'the custody archive does not carry this frame on an attached volume', 409);
    }
    const bytes = Buffer.from(source.base64, 'base64');
    if (bytes.toString('base64') !== source.base64 || digest(bytes) !== source.digest) {
      fail('archive-conflict', 'custody bytes differ from the archived digest', 409);
    }
    // A returned frame must keep its original identity. Bytes that decode to a different
    // device/boot/sequence, or that duplicate an existing archived frame under a different
    // digest, are refused instead of overwriting or being accepted as fresh observations.
    const decoded = decodeFrame(bytes);
    if (frameKey(decoded.device, decoded.boot, decoded.sequence) !== key) {
      fail('archive-identity', 'custody bytes decode to a different frame identity', 409);
    }
    const existing = store.get(
      'SELECT digest, raw, storage FROM frames WHERE device = ? AND marker = ? AND sequence = ?',
      decoded.device, decoded.boot, decoded.sequence
    );
    if (!existing) {
      fail('unknown-frame', 'returned frame was never received at this station', 409);
    }
    // Bytes under a familiar name that do not match the received digest are refused
    // outright rather than kept as a candidate original.
    if (existing.digest !== source.digest) {
      fail('archive-conflict', 'custody bytes differ from the received frame digest', 409);
    }
    const item = expected.get(key);
    if (item.returned_at !== null) {
      already.push(key);
      continue;
    }
    // Restore the original bytes without re-interpreting them, so a returned frame is
    // available for evidence verification but never becomes a new live observation.
    store.run('UPDATE frames SET raw = ?, storage = ?, bytes = ? WHERE device = ? AND marker = ? AND sequence = ?',
      bytes, 'returned', bytes.length, decoded.device, decoded.boot, decoded.sequence);
    store.run('UPDATE return_items SET returned_at = ? WHERE return_id = ? AND device = ? AND marker = ? AND sequence = ?',
      now, request.id, decoded.device, decoded.boot, decoded.sequence);
    changed.push(key);
  }
  const remaining = store.get(
    'SELECT count(*) AS count FROM return_items WHERE return_id = ? AND returned_at IS NULL', request.id
  ).count;
  const state = remaining === 0 ? 'complete' : 'open';
  store.run('UPDATE returns SET state = ?, updated_at = ?, returned_count = returned_count + ? WHERE id = ?',
    state, now, changed.length, request.id);
  if (changed.length) {
    store.audit(now, 'custody-return-received', request.id, { frames: changed, state });
  }
  return {
    changed,
    alreadyReturned: already,
    state,
    request: viewReturn(store, returnRow(store, request.id))
  };
}

export function returnInfo(store, input) {
  shape(input, ['id'], [], 'return lookup');
  return viewReturn(store, returnRow(store, word(input.id, 'return id')));
}
