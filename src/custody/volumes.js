import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonical, digest, fail, integer, shape, text, word } from '../support/values.js';

const PACKAGE_FILE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\.pkg\.json$/;

function diskFree(path) {
  const stats = statfsSync(path);
  return Math.floor(Number(stats.bavail) * Number(stats.bsize));
}

function readPackageFile(path) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || typeof parsed.package !== 'string'
      || typeof parsed.manifestDigest !== 'string' || !Array.isArray(parsed.items)) {
    throw new Error('package file is not a custody archive');
  }
  return parsed;
}

export function packageManifest(packageId, items) {
  return canonical({
    package: packageId,
    items: [...items].sort((a, b) => a.device - b.device || a.marker - b.marker || a.sequence - b.sequence)
      .map(({ device, marker, sequence, digest, bytes }) => ({ device, marker, sequence, digest, bytes }))
  });
}

export function volumeRow(store, name) {
  const row = store.get('SELECT * FROM custody_volumes WHERE name = ?', name);
  if (!row) {
    fail('unknown-volume', 'no custody volume has this name', 404);
  }
  return row;
}

function attachedPath(store, name) {
  const row = volumeRow(store, name);
  if (!row.attached || !existsSync(row.path)) {
    fail('volume-detached', 'custody volume is not attached', 409);
  }
  return row.path;
}

function volumeUsage(store, name, excludePackage = null) {
  return store.get(
    'SELECT coalesce(sum(bytes), 0) AS used FROM volume_packages'
      + ' WHERE volume = ? AND present = 1 AND package <> ?',
    name, excludePackage ?? ''
  ).used;
}

export function volumeRemaining(store, name) {
  const row = volumeRow(store, name);
  if (!row.attached || !existsSync(row.path)) {
    return 0;
  }
  const recorded = volumeUsage(store, name);
  return Math.max(0, Math.min(diskFree(row.path), row.capacity_bytes - recorded));
}

export function chooseVolume(store, bytes, now) {
  const candidates = store.all(
    'SELECT name FROM custody_volumes WHERE attached = 1 ORDER BY last_used_at, name'
  ).filter(({ name }) => volumeRemaining(store, name) >= bytes);
  if (!candidates.length) {
    return null;
  }
  const selected = candidates[0].name;
  store.run('UPDATE custody_volumes SET last_used_at = ? WHERE name = ?', now, selected);
  return selected;
}

function recordVolumePackage(store, volume, packageRow, now) {
  store.run(
    'INSERT INTO volume_packages(volume, package, present, bytes, checked_at) VALUES (?,?,1,?,?)'
      + ' ON CONFLICT(volume, package) DO UPDATE SET present = 1, bytes = excluded.bytes, checked_at = excluded.checked_at',
    volume, packageRow.id, packageRow.bytes, now
  );
}

// A package may be written to its disk in more than one batch (for example after a
// partial acknowledgement left some items hot). Each batch is merged into the existing
// file under the same manifest identity; a familiar item whose bytes differ is refused
// rather than overwritten.
export function writePackageFile(store, packageRow, volume, items, now) {
  const path = attachedPath(store, volume);
  const file = join(path, packageRow.name + '.pkg.json');
  const incoming = items.map(({ device, marker, sequence, digest, bytes, raw }) => ({
    device, marker, sequence, digest, bytes, base64: Buffer.from(raw).toString('base64')
  }));
  const byIdentity = new Map(incoming.map((item) => [
    [item.device, item.marker, item.sequence].join('/'), item
  ]));
  let existing = null;
  if (existsSync(file)) {
    existing = readPackageFile(file);
    if (existing.manifestDigest !== packageRow.manifest_digest) {
      fail('package-conflict', 'a custody file already uses this name with different bytes', 409);
    }
    for (const item of existing.items) {
      const key = [item.device, item.marker, item.sequence].join('/');
      const prior = byIdentity.get(key);
      if (prior && prior.digest !== item.digest) {
        fail('package-conflict', 'a custody file already carries different bytes for this frame', 409);
      }
      if (!prior) {
        byIdentity.set(key, item);
      }
    }
  }
  const body = {
    package: packageRow.name,
    handoff: packageRow.handoff,
    manifestDigest: packageRow.manifest_digest,
    items: [...byIdentity.values()].sort((a, b) => a.device - b.device || a.marker - b.marker
      || a.sequence - b.sequence)
  };
  if (!existing || body.items.length !== existing.items.length) {
    const temporary = file + '.writing';
    writeFileSync(temporary, JSON.stringify(body), { mode: 0o600 });
    renameSync(temporary, file);
  }
  recordVolumePackage(store, volume, packageRow, now);
  store.run('UPDATE archive_packages SET volume = ? WHERE id = ?', volume, packageRow.id);
  return volume;
}


// Locate a single frame across every attached volume. Identity is the archived byte
// digest, never the file name, so a same-named file with other bytes cannot displace
// the original or be mistaken for a new observation.
export function locateFrame(store, device, marker, sequence, expectedDigest = null) {
  const volumes = store.all('SELECT name, path FROM custody_volumes WHERE attached = 1 ORDER BY name');
  let fallback = null;
  for (const volume of volumes) {
    if (!existsSync(volume.path)) {
      continue;
    }
    for (const entry of readdirSync(volume.path, { withFileTypes: true })) {
      if (!entry.isFile() || !PACKAGE_FILE.test(entry.name)) {
        continue;
      }
      let parsed;
      try {
        parsed = readPackageFile(join(volume.path, entry.name));
      } catch {
        continue;
      }
      const item = parsed.items.find((candidate) =>
        candidate.device === device && candidate.marker === marker && candidate.sequence === sequence);
      if (!item || typeof item.base64 !== 'string') {
        continue;
      }
      const bytes = Buffer.from(item.base64, 'base64');
      if (bytes.toString('base64') !== item.base64 || digest(bytes) !== item.digest) {
        continue;
      }
      const found = { volume: volume.name, package: parsed.package, digest: item.digest, base64: item.base64 };
      if (expectedDigest === null || item.digest === expectedDigest) {
        return found;
      }
      // A second disk may still hold a good copy when one drive was tampered with.
      fallback ??= found;
    }
  }
  return fallback;
}

function scanVolume(store, name, path, now) {
  const found = [];
  const conflicts = [];
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (!entry.isFile() || !PACKAGE_FILE.test(entry.name)) {
      continue;
    }
    let parsed;
    try {
      parsed = readPackageFile(join(path, entry.name));
    } catch {
      conflicts.push({ file: entry.name, reason: 'unreadable' });
      continue;
    }
    const known = store.get('SELECT * FROM archive_packages WHERE id = ?', parsed.package);
    if (!known) {
      conflicts.push({ file: entry.name, reason: 'unknown-package' });
      continue;
    }
    if (known.manifest_digest !== parsed.manifestDigest) {
      conflicts.push({ file: entry.name, reason: 'digest-differs' });
      continue;
    }
    recordVolumePackage(store, name, known, now);
    // An already dispatched primary keeps its package; a package found elsewhere is a replica.
    if (known.state === 'open' || known.state === 'dispatched') {
      store.run('UPDATE archive_packages SET volume = coalesce(volume, ?) WHERE id = ?', name, parsed.package);
    }
    found.push({ package: parsed.package, bytes: known.bytes, items: parsed.items.length });
  }
  return { found, conflicts };
}

export function attachVolume(store, input, now) {
  shape(input, ['name', 'path'], [], 'custody volume');
  const name = word(input.name, 'volume name');
  const path = text(input.path, 'volume path', 4096);
  if (!path || path.length === 0) {
    fail('invalid-volume', 'custody path must be an absolute directory');
  }
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  const free = diskFree(path);
  const existing = store.get('SELECT capacity_bytes, path FROM custody_volumes WHERE name = ?', name);
  const capacity = existing && !store.get('SELECT count(*) AS count FROM volume_packages WHERE volume = ?', name).count
    ? free
    : existing?.capacity_bytes ?? free;
  store.run(
    'INSERT INTO custody_volumes(name, path, capacity_bytes, attached, attached_at, detached_at) VALUES (?,?,?,0,?,NULL)'
      + ' ON CONFLICT(name) DO UPDATE SET path = excluded.path, attached = 0, detached_at = NULL',
    name, path, capacity, now
  );
  store.run('UPDATE custody_volumes SET attached = 1, attached_at = ? WHERE name = ?', now, name);
  const scan = scanVolume(store, name, path, now);
  store.audit(now, 'custody-volume-attached', name, {
    path, freeBytes: free, packages: scan.found, conflicts: scan.conflicts
  });
  const row = volumeRow(store, name);
  return {
    name,
    path,
    capacityBytes: row.capacity_bytes,
    freeBytes: free,
    remainingBytes: volumeRemaining(store, name),
    packages: scan.found,
    conflicts: scan.conflicts
  };
}

export function detachVolume(store, input, now) {
  shape(input, ['name'], [], 'custody volume detach');
  const name = word(input.name, 'volume name');
  const row = volumeRow(store, name);
  if (row.attached) {
    store.run('UPDATE custody_volumes SET attached = 0, detached_at = ? WHERE name = ?', now, name);
    store.audit(now, 'custody-volume-detached', name, {});
  }
  return { name, attached: false, detachedAt: now };
}

export function volumeReport(store, input) {
  shape(input, [], ['name'], 'custody volume query');
  const names = input.name === undefined
    ? store.all('SELECT name FROM custody_volumes ORDER BY name').map(({ name }) => name)
    : [word(input.name, 'volume name')];
  return {
    volumes: names.map((name) => {
      const row = volumeRow(store, name);
      const packages = store.all(
        'SELECT package, present, bytes, checked_at FROM volume_packages WHERE volume = ? ORDER BY package', name
      );
      return {
        name,
        path: row.path,
        attached: Boolean(row.attached),
        attachedAt: row.attached_at,
        detachedAt: row.detached_at,
        capacityBytes: row.capacity_bytes,
        freeBytes: existsSync(row.path) ? diskFree(row.path) : 0,
        recordedBytes: volumeUsage(store, name),
        remainingBytes: volumeRemaining(store, name),
        packages: packages.map((entry) => ({
          package: entry.package, present: Boolean(entry.present),
          bytes: entry.bytes, checkedAt: entry.checked_at
        }))
      };
    })
  };
}
