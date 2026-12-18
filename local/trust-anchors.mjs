/**
 * Local-only pinning. This module neither verifies ledger signatures nor confers
 * approval, sync grants, or authority on any key supplied by a database/archive.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, renameSync, rmdirSync, unlinkSync, writeFileSync
} from 'node:fs';
import { join, normalize, parse, sep } from 'node:path';
import { importPublicKey, publicKeyFingerprint } from '../src/memory/attestation.mjs';
import { identifier, MemoryError } from '../src/memory/ledger.mjs';

const FORMAT = 'shared-memory-local-anchors-v1';
const OPERATION_FORMAT = 'shared-memory-anchor-operation-v1';
const MAX_BYTES = 256 * 1024;
const PRESENCE_MS = 120_000;
const STORE = 'anchors.json', LOCK = '.anchors.lock';
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY, O_WRONLY, O_CREAT, O_EXCL } = constants;
const currentUid = () => BigInt(process.geteuid());
const fail = code => { throw new MemoryError(code); };
const sha = value => createHash('sha256').update(value).digest('hex');
const hex64 = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value);
const validKeyId = value => typeof value === 'string' && value.length === 26 && /^k-[0-9a-f]+$/.test(value);
const derivedKeyId = fingerprint => `k-${fingerprint.slice(0, 24)}`;
const equalDigest = (a, b) => hex64(a) && hex64(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const lstat = path => lstatSync(path, { bigint: true });

function exactRecord(value, keys) {
  if (!value || typeof value !== 'object' || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    || Reflect.ownKeys(value).length !== keys.length) return false;
  return keys.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor?.enumerable === true && Object.hasOwn(descriptor, 'value');
  });
}

function pathArg(path) {
  if (typeof path !== 'string' || path.includes('\0') || parse(path).root !== sep ||
      path === sep || normalize(path) !== path || path.endsWith(sep)) fail('ANCHOR_INVALID_PATH');
  return path;
}

function statIfPresent(path) {
  try { return lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

const identity = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
const revision = stat => `${identity(stat)}:${stat.mode}:${stat.uid}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
const modeString = stat => `0${(stat.mode & 0o7777n).toString(8)}`;
function insecurePath(path, requirement, stat) {
  const error = new MemoryError('ANCHOR_INSECURE_PATH');
  error.detail = Object.freeze({ path, requirement, mode: modeString(stat) });
  throw error;
}

// Inspect every component instead of silently resolving symlinks. As with other
// path-based Node I/O, these checks are not a sandbox against racing renames.
function pathState(path, kind, create = false) {
  let name = sep;
  const states = [identity(lstat(sep))];
  const parts = path.slice(sep.length).split(sep);
  for (const [index, part] of parts.entries()) {
    name = join(name, part);
    const last = index === parts.length - 1;
    let stat = statIfPresent(name);
    if (!stat && kind === 'keys') return { token: JSON.stringify([...states, null]), stat: null };
    if (!stat && create) {
      try {
        if (last) closeSync(openSync(name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600));
        else mkdirSync(name, { mode: 0o700 });
      } catch (error) { if (error.code !== 'EEXIST') throw error; }
      stat = statIfPresent(name);
    }
    if (!stat) fail('ANCHOR_INSTANCE_MISSING');
    if (stat.isSymbolicLink()) fail('ANCHOR_SYMLINK');
    if ((!last || kind === 'keys') ? !stat.isDirectory() : !stat.isFile()) fail('ANCHOR_INVALID_PATH');
    if (!last && stat.uid !== 0n && stat.uid !== currentUid()) {
      insecurePath(name, 'must be owned by the current user or root', stat);
    }
    if (!last && (stat.mode & 0o022n) && !(stat.mode & 0o1000n)) {
      insecurePath(name, 'must not be group/world writable without the sticky bit (expected 0755 or 0700)', stat);
    }
    if (last && stat.uid !== currentUid()) {
      insecurePath(name, kind === 'keys' ? 'keystore directory must be owned by the current user' : 'database file must be owned by the current user', stat);
    }
    if (last && kind === 'keys' && ((stat.mode & 0o7777n) !== 0o700n || stat.birthtimeNs <= 0n)) {
      insecurePath(name, 'keystore directory must have mode 0700 and a stable birth time (expected 0700)', stat);
    }
    if (last && kind === 'db' && (stat.nlink !== 1n || stat.birthtimeNs <= 0n)) fail('ANCHOR_INSTANCE_UNSUPPORTED');
    if (last && kind === 'db' && (stat.mode & 0o022n)) {
      insecurePath(name, 'database file must not be group/world writable (expected 0600)', stat);
    }
    states.push(identity(stat));
    if (last) return { token: JSON.stringify(states), stat };
  }
}

const storeBytes = entries => `${JSON.stringify({ format: FORMAT, entries })}\n`;
const entryId = entry => JSON.stringify([entry.instance_id, entry.owner_id, entry.key_id]);

function parseStore(bytes) {
  let data;
  try { data = JSON.parse(bytes.toString('utf8')); } catch { fail('ANCHOR_INVALID_STORE'); }
  if (!exactRecord(data, ['format', 'entries']) || data.format !== FORMAT || !Array.isArray(data.entries)) fail('ANCHOR_INVALID_STORE');
  const ids = new Set(), entries = [];
  for (const item of data.entries) {
    if (!exactRecord(item, ['instance_id', 'owner_id', 'key_id', 'fingerprint']) ||
        !hex64(item.instance_id) || !hex64(item.fingerprint) || item.key_id !== derivedKeyId(item.fingerprint)) fail('ANCHOR_INVALID_STORE');
    try { identifier(item.owner_id); } catch { fail('ANCHOR_INVALID_STORE'); }
    const entry = { instance_id: item.instance_id, owner_id: item.owner_id, key_id: item.key_id, fingerprint: item.fingerprint };
    const id = entryId(entry);
    if (ids.has(id)) fail('ANCHOR_INVALID_STORE');
    ids.add(id);
    entries.push(entry);
  }
  // Reject duplicate JSON members, invalid UTF-8, unknown bytes and alternative
  // spellings rather than accepting whatever JSON.parse happens to retain.
  if (!bytes.equals(Buffer.from(storeBytes(entries)))) fail('ANCHOR_INVALID_STORE');
  return entries;
}

function assertStoreFile(stat) {
  if (stat.isSymbolicLink()) fail('ANCHOR_SYMLINK');
  if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== currentUid() ||
      (stat.mode & 0o7777n) !== 0o600n) fail('ANCHOR_INSECURE_STORE');
  if (stat.size > BigInt(MAX_BYTES)) fail('ANCHOR_INVALID_STORE');
}

function assertFileRevision(stat, expected) {
  if (!stat || revision(stat) !== expected) fail('ANCHOR_STORE_CHANGED');
}

function readStore(path) {
  const before = statIfPresent(path);
  if (!before) return { revision: null, entries: [] };
  assertStoreFile(before);
  const expected = revision(before);
  const fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    assertFileRevision(fstatSync(fd, { bigint: true }), expected);
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let used = 0, count;
    while (used < bytes.length && (count = readSync(fd, bytes, used, bytes.length - used, null)) !== 0) used += count;
    assertFileRevision(fstatSync(fd, { bigint: true }), expected);
    assertFileRevision(statIfPresent(path), expected);
    if (used !== Number(before.size)) fail('ANCHOR_STORE_CHANGED');
    return { revision: expected, entries: parseStore(bytes.subarray(0, used)) };
  } finally { closeSync(fd); }
}

function withLock(keysDir, job) {
  const lock = join(keysDir, LOCK);
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') fail('ANCHOR_STORE_BUSY'); throw error; }
  const token = identity(lstat(lock));
  try { return job(); }
  finally {
    if (identity(lstat(lock)) !== token) fail('ANCHOR_STORE_CHANGED');
    rmdirSync(lock);
  }
}

function writeStore(keysDir, path, snapshot, entries, recheckPaths) {
  const bytes = storeBytes(entries);
  if (Buffer.byteLength(bytes) > MAX_BYTES) fail('ANCHOR_STORE_FULL');
  const tmp = join(keysDir, `.anchors-${randomBytes(16).toString('hex')}.tmp`);
  const fd = openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  let installed = false;
  try {
    assertStoreFile(fstatSync(fd, { bigint: true }));
    writeFileSync(fd, bytes, 'utf8');
    fsyncSync(fd);
    const expected = revision(fstatSync(fd, { bigint: true }));
    recheckPaths();
    const live = statIfPresent(path);
    if (live) assertStoreFile(live);
    if ((live ? revision(live) : null) !== snapshot.revision) fail('ANCHOR_STORE_CHANGED');
    assertFileRevision(statIfPresent(tmp), expected);
    renameSync(tmp, path);
    installed = true;
    recheckPaths();
    // rename can change ctime: compare identity, then inspect the installed inode.
    const published = lstat(path);
    assertStoreFile(published);
    if (identity(published) !== identity(fstatSync(fd, { bigint: true }))) fail('ANCHOR_STORE_CHANGED');
    const dir = openSync(keysDir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally {
    const ownFile = identity(fstatSync(fd, { bigint: true }));
    closeSync(fd);
    if (!installed) {
      const current = statIfPresent(tmp);
      if (current && identity(current) === ownFile) unlinkSync(tmp);
    }
  }
}

async function requestPresence(confirmPresence, entry) {
  if (typeof confirmPresence !== 'function') fail('ANCHOR_PRESENCE_UNAVAILABLE');
  const payload = JSON.stringify({
    format: OPERATION_FORMAT, operation: 'anchor', ...entry, nonce: randomBytes(32).toString('hex')
  });
  const digest = sha(payload);
  const abort = new AbortController();
  const deadline = performance.now() + PRESENCE_MS;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new MemoryError('ANCHOR_PRESENCE_TIMEOUT'));
      abort.abort();
    }, PRESENCE_MS);
  });
  let answer;
  try {
    const confirmation = Promise.resolve().then(() => confirmPresence(Object.freeze({ payload, digest, signal: abort.signal })))
      .catch(() => fail('ANCHOR_PRESENCE_FAILED'));
    answer = await Promise.race([confirmation, timeout]);
    if (performance.now() >= deadline) { abort.abort(); fail('ANCHOR_PRESENCE_TIMEOUT'); }
  } finally { clearTimeout(timer); }
  if (!exactRecord(answer, ['confirmed', 'digest']) || answer.confirmed !== true || !equalDigest(answer.digest, digest)) fail('ANCHOR_PRESENCE_NOT_CONFIRMED');
}

function publicJwkSnapshot(value) {
  if (!exactRecord(value, ['kty', 'crv', 'x', 'y'])) fail('ANCHOR_INVALID_PUBLIC_KEY');
  const { kty, crv, x, y } = value;
  if (kty !== 'EC' || crv !== 'P-256' || ![x, y].every(coordinate =>
    typeof coordinate === 'string' && coordinate.length === 43 && /^[\w-]+$/.test(coordinate) &&
    Buffer.from(coordinate, 'base64url').toString('base64url') === coordinate
  )) fail('ANCHOR_INVALID_PUBLIC_KEY');
  return { kty, crv, x, y };
}

/** Bind to a real local database file, never to an ID from its rows or an archive. */
export function openTrustAnchorStore({ keysDir, dbPath, createDatabase = false } = {}) {
  if (typeof process.geteuid !== 'function' || !O_NOFOLLOW || !O_DIRECTORY) fail('ANCHOR_PLATFORM_UNSUPPORTED');
  pathArg(keysDir);
  pathArg(dbPath);
  if (dbPath === keysDir || dbPath.startsWith(keysDir + sep) || keysDir.startsWith(dbPath + sep)) fail('ANCHOR_INVALID_PATH');
  if (createDatabase === true) pathState(keysDir, 'keys'); // validate before creating database parents
  const database = pathState(dbPath, 'db', createDatabase === true);
  const keys = pathState(keysDir, 'keys');
  const path = join(keysDir, STORE);
  const instanceId = sha(JSON.stringify([FORMAT, dbPath, identity(database.stat), keysDir, keys.stat && identity(keys.stat)]));

  function assertCurrentDatabase() {
    if (pathState(dbPath, 'db').token !== database.token) fail('ANCHOR_INSTANCE_CHANGED');
  }

  function recheckPaths() {
    assertCurrentDatabase();
    if (pathState(keysDir, 'keys').token !== keys.token) fail('ANCHOR_KEYSTORE_CHANGED');
  }

  function assertTerminalKeyPolicy(keyId) {
    if (!validKeyId(keyId)) fail('ANCHOR_INVALID_BINDING');
    recheckPaths();
    if (!keys.stat) fail('ANCHOR_KEYSTORE_MISSING');
    const descriptor = join(keysDir, `${keyId}.json`);
    const before = statIfPresent(descriptor);
    if (!before) return; // A public-only key may be pinned without a local signing descriptor.
    assertStoreFile(before);
    const expected = revision(before);
    const fd = openSync(descriptor, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const bytes = Buffer.alloc(Number(before.size) + 1);
    try {
      assertFileRevision(fstatSync(fd, { bigint: true }), expected);
      let used = 0, count;
      while (used < bytes.length && (count = readSync(fd, bytes, used, bytes.length - used, null)) !== 0) used += count;
      assertFileRevision(fstatSync(fd, { bigint: true }), expected);
      assertFileRevision(statIfPresent(descriptor), expected);
      if (used !== Number(before.size)) fail('ANCHOR_STORE_CHANGED');
      let file;
      try { file = JSON.parse(bytes.subarray(0, used).toString('utf8')); }
      catch { fail('ANCHOR_INVALID_KEY_DESCRIPTOR'); }
      if (file?.format !== 'shared-memory-key-v1') fail('ANCHOR_STRONG_PROVIDER_REQUIRED');
      if (file.key_id !== keyId || file.external !== undefined || file.provider !== undefined ||
          !bytes.subarray(0, used).equals(Buffer.from(`${JSON.stringify(file, null, 2)}\n`))) fail('ANCHOR_INVALID_KEY_DESCRIPTOR');
    } finally { bytes.fill(0); closeSync(fd); }
  }

  function lookupAnchor({ ownerId, keyId, fingerprint } = {}) {
    try {
      identifier(ownerId);
      if (!validKeyId(keyId) || !hex64(fingerprint)) fail('ANCHOR_INVALID_BINDING');
      recheckPaths();
      const { entries } = keys.stat ? readStore(path) : { entries: [] };
      recheckPaths();
      if (keyId !== derivedKeyId(fingerprint)) return { status: 'mismatch', anchored: false };
      const entry = entries.find(e => e.instance_id === instanceId && e.owner_id === ownerId && e.key_id === keyId);
      if (!entry) return { status: 'absent', anchored: false };
      return equalDigest(entry.fingerprint, fingerprint) ? { status: 'matched', anchored: true } : { status: 'mismatch', anchored: false };
    } catch (error) {
      return { status: 'error', anchored: false, reason: error instanceof MemoryError ? error.code : 'ANCHOR_STORE_IO' };
    }
  }

  async function anchorKey({ ownerId, keyId, publicJwk, expectedFingerprint, confirmPresence, beforePublish } = {}) {
    identifier(ownerId);
    if (!validKeyId(keyId)) fail('ANCHOR_INVALID_BINDING');
    if (!hex64(expectedFingerprint)) fail('ANCHOR_INVALID_FINGERPRINT');
    if (beforePublish !== undefined && typeof beforePublish !== 'function') fail('ANCHOR_INVALID_BINDING');
    const jwk = publicJwkSnapshot(publicJwk);
    try { await importPublicKey(jwk); } catch { fail('ANCHOR_INVALID_PUBLIC_KEY'); }
    const fingerprint = await publicKeyFingerprint(jwk);
    if (!equalDigest(fingerprint, expectedFingerprint)) fail('ANCHOR_FINGERPRINT_MISMATCH');
    if (keyId !== derivedKeyId(fingerprint)) fail('ANCHOR_INVALID_BINDING');
    const entry = { instance_id: instanceId, owner_id: ownerId, key_id: keyId, fingerprint };
    recheckPaths();
    if (!keys.stat) fail('ANCHOR_KEYSTORE_MISSING');
    const before = readStore(path);
    await requestPresence(confirmPresence, entry);
    recheckPaths();

    try {
      return withLock(keysDir, () => {
        recheckPaths();
        const latest = readStore(path);
        // Other cooperating writers may append during the prompt, never mutate
        // or replace existing bindings. Do not silently restore lost records.
        if (before.revision !== latest.revision &&
            (latest.entries.length <= before.entries.length || before.entries.some((item, index) =>
              entryId(latest.entries[index]) !== entryId(item) || latest.entries[index].fingerprint !== item.fingerprint))) fail('ANCHOR_STORE_CHANGED');
        const existing = latest.entries.find(item => entryId(item) === entryId(entry));
        if (existing && !equalDigest(existing.fingerprint, fingerprint)) fail('ANCHOR_FINGERPRINT_MISMATCH');
        if (beforePublish && beforePublish() !== true) fail('ANCHOR_KEY_CHANGED');
        if (!existing) writeStore(keysDir, path, latest, [...latest.entries, entry], recheckPaths);
        return { status: existing ? 'already_anchored' : 'anchored', owner_id: ownerId, key_id: keyId, fingerprint };
      });
    } catch (error) {
      if (error instanceof MemoryError) throw error;
      fail('ANCHOR_STORE_IO');
    }
  }

  return Object.freeze({ lookupAnchor, anchorKey, assertCurrentInstance: recheckPaths, assertCurrentDatabase, assertTerminalKeyPolicy });
}

/** Project only onto an already-verified local trust bundle; do not alter trusted. */
export function applyLocalTrustAnchor(trust, { mode, store, ownerId } = {}) {
  let result = { status: 'not_checked', anchored: false };
  const signature = trust.signature;
  if (store && (mode === 'strict' || mode === 'advisory') && signature?.status === 'verified') {
    result = store.lookupAnchor({ ownerId, keyId: signature.key_id, fingerprint: signature.key_fingerprint });
  }
  const { anchor_reason: _oldReason, ...base } = trust;
  return {
    ...base,
    ...(signature && { signature: { ...signature, anchored: result.anchored } }),
    anchored: result.anchored,
    anchor_status: result.status,
    ...(result.reason && { anchor_reason: result.reason }),
    trusted_anchored: trust.trusted === true && result.anchored
  };
}
