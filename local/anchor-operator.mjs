/** Trusted local operator composition; intentionally not imported by runtime or the Worker. */
import { createHash } from 'node:crypto';
import { lstatSync, readlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';
import { LocalDb } from './db.mjs';
import { openTrustAnchorStore } from './trust-anchors.mjs';
import { identifier, MemoryError } from '../src/memory/ledger.mjs';
import { importPublicKey, keyRevocationMode, publicKeyFingerprint } from '../src/memory/attestation.mjs';

const fail = code => { throw new MemoryError(code); };
const failedLookup = Object.freeze({ status: 'error', anchored: false });
const hex64 = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
const keyShape = value => typeof value === 'string' && value.length === 26 && /^k-[0-9a-f]{24}$/.test(value);

function configuredPath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) fail('ANCHOR_INVALID_PATH');
  const path = resolve(value);
  if (process.platform !== 'darwin') return path;
  // macOS exposes its standard temp paths through root-owned system aliases.
  // Do not realpath arbitrary user-selected symlinks.
  const alias = ['/tmp', '/var'].find(prefix => path === prefix || path.startsWith(`${prefix}/`));
  if (!alias) return path;
  const stat = lstatSync(alias);
  if (!stat.isSymbolicLink()) return path;
  if (stat.uid !== 0 || resolve('/', readlinkSync(alias)) !== `/private${alias}`) fail('ANCHOR_SYMLINK');
  return `/private${path}`;
}

function assertSidecars(dbPath) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    let stat;
    try { stat = lstatSync(dbPath + suffix); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid() ||
        (stat.mode & 0o022)) fail('ANCHOR_UNSAFE_SIDECAR');
  }
}

/**
 * Open and bind together; do not make a verifier for a separately opened handle.
 * Only the trusted serve bootstrap opts into exclusive first-run provisioning.
 */
export async function openAnchorRuntime({ dbPath, keysDir, createDatabase = false, readOnly = false } = {}) {
  let db, store;
  try {
    if (dbPath === ':memory:' || (readOnly && createDatabase)) fail('ANCHOR_INSTANCE_UNSUPPORTED');
    dbPath = configuredPath(dbPath);
    keysDir = configuredPath(keysDir);
    if (typeof process.geteuid !== 'function') fail('ANCHOR_PLATFORM_UNSUPPORTED');
    assertSidecars(dbPath);
    store = openTrustAnchorStore({ dbPath, keysDir, createDatabase });
    assertSidecars(dbPath);
    if (readOnly) {
      const raw = new DatabaseSync(dbPath, { readOnly: true });
      db = { raw, close: () => raw.close() };
    } else {
      db = new LocalDb(dbPath);
      await db.init();
    }
    store.assertCurrentInstance();
  } catch (error) {
    if (db) db.close();
    if (error instanceof MemoryError) throw error;
    fail('ANCHOR_BINDING_FAILED');
  }

  const raw = db.raw;
  const sameHandle = dbInUse => dbInUse === db && db.raw === raw && raw.isOpen;
  const anchorVerifier = (binding, dbInUse) => {
    if (!sameHandle(dbInUse)) return failedLookup;
    const { status, anchored } = store.lookupAnchor(binding);
    return { status, anchored };
  };
  Object.defineProperties(anchorVerifier, {
    databaseIsCurrent: { value(dbInUse) {
      if (!sameHandle(dbInUse)) return false;
      store.assertCurrentDatabase();
      assertSidecars(dbPath);
      return true;
    } },
    recheck: { value: anchorVerifier }
  });
  Object.freeze(anchorVerifier);

  function keyRow(ownerId, keyId) {
    if (!sameHandle(db)) fail('ANCHOR_BINDING_FAILED');
    return raw.prepare(`SELECT k.alg,k.public_key_jwk,k.created_at_ms,k.revoked_at_ms,
      r.seq_revocation,r.revoked_at_ms AS revocation_at_ms
      FROM memory_attestation_keys k LEFT JOIN memory_attestation_key_revocations r
      ON r.owner_id=k.owner_id AND r.key_id=k.key_id WHERE k.owner_id=? AND k.key_id=?`).get(ownerId, keyId);
  }

  async function writeAnchor({ ownerId, keyId, expectedFingerprint, confirmPresence } = {}, terminal = false) {
    if (readOnly) fail('ANCHOR_READ_ONLY');
    identifier(ownerId);
    if (!keyShape(keyId)) fail('ANCHOR_INVALID_BINDING');
    if (!hex64(expectedFingerprint)) fail('ANCHOR_INVALID_FINGERPRINT');
    if (typeof confirmPresence !== 'function') fail('ANCHOR_PRESENCE_UNAVAILABLE');
    try {
      store.assertCurrentInstance();
      const row = keyRow(ownerId, keyId);
      if (!row || row.alg !== 'ES256') fail('ANCHOR_KEY_NOT_FOUND');
      if (terminal) store.assertTerminalKeyPolicy(keyId);
      let publicJwk;
      try { publicJwk = JSON.parse(row.public_key_jwk); } catch { fail('ANCHOR_INVALID_PUBLIC_KEY'); }
      const snapshot = JSON.stringify(row);
      return await store.anchorKey({
        ownerId, keyId, publicJwk, expectedFingerprint, confirmPresence,
        beforePublish: () => {
          if (terminal) store.assertTerminalKeyPolicy(keyId);
          return JSON.stringify(keyRow(ownerId, keyId)) === snapshot;
        }
      });
    } catch (error) {
      if (error instanceof MemoryError) throw error;
      fail('ANCHOR_OPERATOR_FAILED');
    }
  }

  async function anchorKeyFromTerminal({ ownerId, keyId, expectedFingerprint } = {}) {
    if (!process.stdin.isTTY || !process.stderr.isTTY) fail('ANCHOR_TTY_REQUIRED');
    const result = await writeAnchor({ ownerId, keyId, expectedFingerprint, confirmPresence: confirmAnchorInTerminal }, true);
    return { ...result, confirmation: 'terminal_digest' };
  }

  async function anchorStatus({ ownerId, keyId } = {}) {
    identifier(ownerId);
    if (!keyShape(keyId)) fail('ANCHOR_INVALID_BINDING');
    const basic = { owner_id: ownerId, key_id: keyId };
    try {
      store.assertCurrentDatabase();
      const row = keyRow(ownerId, keyId);
      if (!row) return { ...basic, status: 'key_missing', anchored: false };
      if (row.alg !== 'ES256') return { ...basic, ...failedLookup };
      const jwk = JSON.parse(row.public_key_jwk);
      await importPublicKey(jwk);
      const fingerprint = await publicKeyFingerprint(jwk);
      store.assertCurrentDatabase();
      if (JSON.stringify(keyRow(ownerId, keyId)) !== JSON.stringify(row)) return { ...basic, ...failedLookup };
      const { status, anchored } = store.lookupAnchor({ ownerId, keyId, fingerprint });
      return { ...basic, fingerprint, status, anchored,
        revocation_mode: keyRevocationMode(row, { seq_revocation: row.seq_revocation, revoked_at_ms: row.revocation_at_ms }) };
    } catch { return { ...basic, ...failedLookup }; }
  }

  return Object.freeze({ db, anchorVerifier, anchorKey: options => writeAnchor(options), anchorKeyFromTerminal, anchorStatus });
}

/** Deliberately separate from an injected stronger presence provider. No fallback. */
async function confirmAnchorInTerminal({ payload, digest, signal }) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) fail('ANCHOR_TTY_REQUIRED');
  if (!hex64(digest) || digest !== createHash('sha256').update(payload).digest('hex')) fail('ANCHOR_INVALID_CHALLENGE');
  const { format, operation, owner_id, key_id, fingerprint, nonce, instance_id } = JSON.parse(payload);
  identifier(owner_id);
  if (format !== 'shared-memory-anchor-operation-v1' || operation !== 'anchor' || !keyShape(key_id) ||
      !hex64(fingerprint) || !hex64(nonce) || !hex64(instance_id)) fail('ANCHOR_INVALID_CHALLENGE');
  const { promise: cancelled, resolve: cancel } = Promise.withResolvers();
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true, historySize: 0 });
  rl.once('close', () => cancel(null));
  rl.once('SIGINT', () => cancel(null));
  try {
    const prompt = `Local key anchor (terminal confirmation, not hardware presence)\nOwner: ${owner_id}\nKey: ${key_id}\nIndependent fingerprint: ${fingerprint}\nOperation digest: ${digest}\nType the full operation digest to confirm: `;
    const typed = await Promise.race([rl.question(prompt, { signal }), cancelled]);
    return { confirmed: typed === digest, digest };
  } finally { rl.close(); }
}
