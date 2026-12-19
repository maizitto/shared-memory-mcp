/**
 * Local keystore for ES256 receipt attestation. Private keys live only in files (mode 0600, directory 0700),
 * optionally encrypted with a passphrase (PBKDF2-SHA256 + AES-256-GCM). The database only ever sees public keys.
 * The signer is a plain { key_id, alg, sign(chainHash) } object, so hardware or agent-backed signers can replace it.
 */
import { mkdirSync, chmodSync, readFileSync, writeFileSync, existsSync, renameSync, statSync, unlinkSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryError } from '../src/memory/ledger.mjs';
import {
  generateOwnerKeyPair, signChainHash, registerOwnerKey, listOwnerKeys, revokeOwnerKey, attachReceiptAttestation, verifyCollectionChain,
  publicKeyFingerprint, publicKeyId
} from '../src/memory/attestation.mjs';
import { LOCAL_OWNER } from './db.mjs';
import { ownerPrincipal } from './runtime.mjs';
import { EXTERNAL_KEY_FORMAT, createCommandSigner } from './external-signer.mjs';
import { recordSigningFailure } from './signing-trace.mjs';
import { createSignerSession, SESSION_IDLE_MS, SESSION_ABSOLUTE_MS } from './signer-session.mjs';

export const KEY_FORMAT = 'shared-memory-key-v1';
export const KDF_ITERATIONS = 210000;
const KDF_MIN_ITERATIONS = 10000, KDF_MAX_ITERATIONS = 2000000;
const subtle = globalThis.crypto.subtle;
const b64 = bytes => Buffer.from(bytes).toString('base64');
const unb64 = text => new Uint8Array(Buffer.from(String(text), 'base64'));
const KEY_FILE = /^k-[0-9a-f]{24}\.json$/;

/** M09: verify the effective mode, not only that chmod was attempted. */
function assertPrivate(path, code) {
  if (process.platform === 'win32') return;
  let mode;
  try { mode = statSync(path).mode & 0o777; } catch { throw new MemoryError(code); }
  if ((mode & 0o077) !== 0) throw new MemoryError(code);
}
function ensureDir(keysDir) {
  mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  try { chmodSync(keysDir, 0o700); } catch { /* check below reports unresolvable modes */ }
  assertPrivate(keysDir, 'INSECURE_KEYSTORE');
}
function writePrivate(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* check below reports unresolvable modes */ }
    assertPrivate(tmp, 'INSECURE_KEYSTORE');
    renameSync(tmp, file);
    assertPrivate(file, 'INSECURE_KEYSTORE');
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw error;
  }
}
const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const keyFile = (keysDir, keyId) => {
  if (!/^k-[0-9a-f]{24}$/.test(String(keyId))) throw new MemoryError('INVALID_KEY_ID');
  return join(keysDir, `${keyId}.json`);
};
const activePath = keysDir => join(keysDir, 'active.json');
export const getActiveKeyId = keysDir => readJson(activePath(keysDir))?.active_key_id ?? null;
const setActiveKeyId = (keysDir, keyId) => writePrivate(activePath(keysDir), { active_key_id: keyId });

async function deriveKey(passphrase, salt, iterations) {
  const material = await subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function encryptPrivate(privateJwk, passphrase, aad) {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16)), iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, KDF_ITERATIONS);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) }, key, new TextEncoder().encode(JSON.stringify(privateJwk)));
  return { kdf: 'PBKDF2-SHA256', iterations: KDF_ITERATIONS, salt_b64: b64(salt), iv_b64: b64(iv), ciphertext_b64: b64(new Uint8Array(ct)) };
}

/** Generate a key pair, store the private half in the keystore and register the public half for the owner. */
export async function createLocalKey(db, { keysDir, label = 'local key', passphrase, principal = ownerPrincipal(), setActive = false } = {}) {
  if (!keysDir) throw new MemoryError('INVALID_ARGUMENTS');
  if (passphrase !== undefined && passphrase !== null && (typeof passphrase !== 'string' || !passphrase)) throw new MemoryError('INVALID_ARGUMENTS');
  const pair = await generateOwnerKeyPair();
  const created_at_ms = Date.now();
  const encrypted = typeof passphrase === 'string';
  const base = { format: KEY_FORMAT, key_id: pair.key_id, alg: 'ES256', label, created_at_ms, encrypted };
  const file = encrypted
    ? { ...base, ...await encryptPrivate(pair.private_jwk, passphrase, pair.key_id), public_jwk: pair.public_jwk }
    : { ...base, public_jwk: pair.public_jwk, private_jwk: pair.private_jwk };
  ensureDir(keysDir);
  // Register first: a refused label or principal must not leave an orphan private key behind.
  await registerOwnerKey(db, principal, { key_id: pair.key_id, public_jwk: pair.public_jwk, label });
  writePrivate(keyFile(keysDir, pair.key_id), file);
  const hadActive = getActiveKeyId(keysDir);
  const active = setActive || !hadActive;
  if (active) setActiveKeyId(keysDir, pair.key_id);
  return { key_id: pair.key_id, alg: 'ES256', label, created_at_ms, encrypted, active, public_jwk: pair.public_jwk };
}

async function decryptPrivate(file, passphrase) {
  if (!file.encrypted) return file.private_jwk;
  if (typeof passphrase !== 'string' || !passphrase) throw new MemoryError('PASSPHRASE_REQUIRED');
  // M09: bound KDF and ciphertext parameters read from the key file before spending work on them.
  const iterations = file.iterations;
  const salt = typeof file.salt_b64 === 'string' ? unb64(file.salt_b64) : null;
  const iv = typeof file.iv_b64 === 'string' ? unb64(file.iv_b64) : null;
  const ciphertext = typeof file.ciphertext_b64 === 'string' ? unb64(file.ciphertext_b64) : null;
  if (!Number.isSafeInteger(iterations) || iterations < KDF_MIN_ITERATIONS || iterations > KDF_MAX_ITERATIONS
    || !salt || salt.length !== 16 || !iv || iv.length !== 12 || !ciphertext || !ciphertext.length || ciphertext.length > 1024 * 1024) {
    throw new MemoryError('INVALID_KEY_FILE');
  }
  try {
    const key = await deriveKey(passphrase, salt, iterations);
    const plain = await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(file.key_id) }, key, ciphertext);
    return JSON.parse(new TextDecoder().decode(plain));
  } catch { throw new MemoryError('INVALID_PASSPHRASE'); }
}

/** Load the active (or named) key as a signer. Null when the keystore has no usable key. */
export async function loadLocalSigner({ keysDir, keyId, passphrase } = {}) {
  if (!keysDir) return null;
  const id = keyId ?? getActiveKeyId(keysDir);
  if (!id) return null;
  const path = keyFile(keysDir, id);
  const file = existsSync(path) ? readJson(path) : null;
  if (file && (file.format === KEY_FORMAT || file.format === EXTERNAL_KEY_FORMAT)) assertPrivate(path, 'INSECURE_KEYSTORE');
  if (file?.format === EXTERNAL_KEY_FORMAT && file.key_id === id) {
    // Descriptor only: the private key lives in the external signer (Touch ID helper, token, agent).
    return { ...createCommandSigner({ key_id: id, command: file.command, args: file.args ?? [] }), encrypted: false };
  }
  if (!file || file.format !== KEY_FORMAT || file.key_id !== id) return null;
  const privateJwk = await decryptPrivate(file, passphrase);
  return { key_id: id, alg: 'ES256', encrypted: !!file.encrypted, sign: chainHash => signChainHash(privateJwk, chainHash) };
}

/** True when the active key exists but needs a passphrase that was not supplied. */
export function activeKeyNeedsPassphrase(keysDir) {
  const id = keysDir && getActiveKeyId(keysDir);
  if (!id) return false;
  try { return !!readJson(keyFile(keysDir, id))?.encrypted; } catch { return false; }
}

/** True when a local signing key (file-backed or external descriptor) is configured in keysDir.
 * Peer public keys registered only in the database do not count as a local signer. */
export function localSigningConfigured(keysDir) {
  if (!keysDir) return false;
  try {
    if (getActiveKeyId(keysDir)) return true;
    return readdirSync(keysDir).some(name => KEY_FILE.test(name));
  } catch { return false; }
}

/** Validate that a signer's key is registered for the owner and not revoked. */
export async function assertSignerUsable(db, owner, signer) {
  if (!signer || typeof signer.key_id !== 'string' || typeof signer.sign !== 'function') throw new MemoryError('SIGNER_UNAVAILABLE');
  const row = await db.prepare('SELECT revoked_at_ms FROM memory_attestation_keys WHERE owner_id=? AND key_id=?').bind(owner, signer.key_id).first().catch(() => null);
  if (!row) throw new MemoryError('KEY_UNKNOWN');
  if (row.revoked_at_ms !== null) throw new MemoryError('KEY_REVOKED');
  return signer;
}

/**
 * D5(a): resolve the local approval signer. When a local signing key is configured, a usable signer is mandatory:
 * locked, missing, revoked, unknown or failed keys throw before any mutation (unless allowUnsigned is explicit for
 * CLI --unsigned). When no local signing key is configured, returns null (legacy unsigned approval allowed).
 * R5: if the active key has been revoked, another registered local key is selected (newest first); when none is
 * usable this throws an explicit key error instead of silently producing an unsigned approval.
 */
export async function resolveSigner(db, { keysDir, owner = LOCAL_OWNER, signer, passphrase, allowUnsigned = false, session } = {}) {
  // A managed session takes precedence over signer/keysDir so an explicit lock or timeout can never fall back
  // to re-reading an unencrypted key file in the same web process.
  if (session !== undefined && session !== null) {
    const active = typeof session.current === 'function' ? session.current() : session;
    return assertSignerUsable(db, owner, active);
  }
  if (signer !== undefined && signer !== null) return assertSignerUsable(db, owner, signer);
  if (allowUnsigned) return null;
  if (!localSigningConfigured(keysDir)) return null;
  const activeId = getActiveKeyId(keysDir);
  let fileIds = [];
  try { fileIds = readdirSync(keysDir).filter(name => KEY_FILE.test(name)).map(name => name.slice(0, -5)); } catch { /* missing dir */ }
  const ordered = [];
  if (activeId) ordered.push(activeId);
  for (const id of fileIds
    .filter(id => id !== activeId)
    .sort((a, b) => (readJson(join(keysDir, `${b}.json`))?.created_at_ms ?? 0) - (readJson(join(keysDir, `${a}.json`))?.created_at_ms ?? 0))) {
    ordered.push(id);
  }
  let lastError = new MemoryError('KEY_MISSING');
  for (const id of ordered) {
    if (!KEY_FILE.test(`${id}.json`)) continue;
    let row;
    try { row = await db.prepare('SELECT revoked_at_ms FROM memory_attestation_keys WHERE owner_id=? AND key_id=?').bind(owner, id).first(); }
    catch { row = null; }
    if (!row) { lastError = new MemoryError('KEY_UNKNOWN'); continue; }
    if (row.revoked_at_ms !== null) { lastError = new MemoryError('KEY_REVOKED'); continue; }
    if (!existsSync(keyFile(keysDir, id))) { lastError = new MemoryError('KEY_MISSING'); continue; }
    let loaded;
    try { loaded = await loadLocalSigner({ keysDir, keyId: id, passphrase }); }
    catch (error) { throw error instanceof MemoryError ? error : new MemoryError('SIGNER_FAILED'); }
    if (!loaded) { lastError = new MemoryError('KEY_MISSING'); continue; }
    return assertSignerUsable(db, owner, loaded);
  }
  throw lastError;
}

/**
 * D9: unlock a session signer at startup of ui / review --web. Returns { signer } kept only in memory, or a
 * locked/read-only state with a reason code when the key cannot be unlocked (no TTY, cancelled prompt, wrong
 * passphrase, revoked/missing key). Never returns a silent unsigned fallback.
 */
export async function resolveSessionSigner(db, { keysDir, owner = LOCAL_OWNER, passphrase, promptPassphrase = null, now = Date.now, inactivityMs, sessionIdleMs, absoluteMs = SESSION_ABSOLUTE_MS } = {}) {
  if (!localSigningConfigured(keysDir)) return { signer: null, session: null, configured: false, status: 'none' };
  const idleMs = inactivityMs ?? sessionIdleMs ?? SESSION_IDLE_MS;
  const attempt = value => resolveSigner(db, { keysDir, owner, passphrase: value });
  const wrap = loaded => {
    // Hardware/external signers have no passphrase-unlocked session: presence is requested per signature.
    if (loaded?.external === true) return { signer: loaded, session: null, configured: true, status: 'unlocked' };
    const session = createSignerSession({ signer: loaded, now, inactivityMs: idleMs, absoluteMs });
    return { signer: session.managed, session, configured: true, status: 'unlocked' };
  };
  let loaded;
  try { loaded = await attempt(passphrase); }
  catch (error) {
    if (error?.code === 'PASSPHRASE_REQUIRED' && typeof promptPassphrase === 'function') {
      let entered = null;
      try { entered = await promptPassphrase(); } catch { entered = null; }
      if (typeof entered === 'string' && entered.length) {
        try { loaded = await attempt(entered); }
        catch (second) { return { signer: null, session: null, configured: true, status: 'locked', code: second?.code ?? 'SIGNER_FAILED' }; }
      } else return { signer: null, session: null, configured: true, status: 'locked', code: 'PASSPHRASE_REQUIRED' };
    } else return { signer: null, session: null, configured: true, status: 'locked', code: error?.code ?? 'SIGNER_FAILED' };
  }
  return wrap(loaded);
}

export async function listLocalKeys(db, { keysDir, owner = LOCAL_OWNER } = {}) {
  const active = keysDir ? getActiveKeyId(keysDir) : null;
  const rows = await listOwnerKeys(db, owner);
  return rows.map(row => {
    const file = keysDir && KEY_FILE.test(`${row.key_id}.json`) ? readJson(join(keysDir, `${row.key_id}.json`)) : null;
    const has = !!file && file.format === KEY_FORMAT;
    const external = !!file && file.format === EXTERNAL_KEY_FORMAT;
    return { key_id: row.key_id, alg: row.alg, label: row.label, created_at_ms: row.created_at_ms, revoked_at_ms: row.revoked_at_ms,
      revocation_mode: row.revocation_mode ?? 'none', ...(row.thresholds && { thresholds: row.thresholds }),
      has_local_private_key: has, encrypted: has ? !!file.encrypted : null, active: row.key_id === active,
      external, ...(external && file.provider && { provider: file.provider }) };
  });
}

/** Public onboarding record for a peer: never includes private material. */
export async function exportLocalPublicKey(db, { keyId, owner = LOCAL_OWNER } = {}) {
  const rows = await listOwnerKeys(db, owner);
  const active = rows.find(k => k.key_id === keyId) ?? (keyId === undefined ? rows.filter(k => !k.revoked_at_ms).at(-1) : null);
  if (!active) throw new MemoryError('NOT_FOUND');
  return {
    format: 'shared-memory-public-key-v1', key_id: active.key_id, alg: active.alg, label: active.label,
    public_jwk: active.public_jwk, fingerprint: await publicKeyFingerprint(active.public_jwk),
    revoked_at_ms: active.revoked_at_ms, revocation_mode: active.revocation_mode ?? 'none',
    ...(active.thresholds && { thresholds: active.thresholds })
  };
}

/** Register a peer public key after an explicit out-of-band fingerprint match. Does not touch grants or revocations. */
export async function trustPeerPublicKey(db, { owner = LOCAL_OWNER, record, fingerprint, label } = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new MemoryError('INVALID_PUBLIC_KEY');
  const publicJwk = record.public_jwk ?? record;
  if (!publicJwk || typeof publicJwk !== 'object' || Array.isArray(publicJwk) || publicJwk.d !== undefined) throw new MemoryError('INVALID_PUBLIC_KEY');
  const normalized = record.format && record.format !== 'shared-memory-public-key-v1' ? null : record;
  if (record.format && !normalized) throw new MemoryError('INVALID_PUBLIC_KEY');
  if (typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint)) throw new MemoryError('INVALID_FINGERPRINT');
  const actual = await publicKeyFingerprint(publicJwk);
  let diff = actual.length ^ fingerprint.length;
  for (let i = 0; i < Math.min(actual.length, fingerprint.length); i++) diff |= actual.charCodeAt(i) ^ fingerprint.charCodeAt(i);
  if (diff !== 0) throw new MemoryError('FINGERPRINT_MISMATCH');
  const keyId = record.key_id ?? await publicKeyId(publicJwk);
  if (keyId !== await publicKeyId(publicJwk)) throw new MemoryError('INVALID_KEY_ID');
  const existing = (await listOwnerKeys(db, owner)).find(k => k.key_id === keyId);
  if (existing) {
    if (['kty', 'crv', 'x', 'y'].some(k => existing.public_jwk[k] !== publicJwk[k])) throw new MemoryError('KEY_EXISTS');
    return { key_id: existing.key_id, alg: existing.alg, label: existing.label, fingerprint: actual, owner_id: owner,
      created_at_ms: existing.created_at_ms, revoked_at_ms: existing.revoked_at_ms,
      revocation_mode: existing.revocation_mode ?? 'none', ...(existing.thresholds && { thresholds: existing.thresholds }),
      already_registered: true };
  }
  const keyLabel = typeof label === 'string' && label.trim() ? label.trim() : (typeof record.label === 'string' && record.label.trim() ? record.label.trim() : 'peer key');
  const principal = { owner_id: owner, subject: 'owner:peer-onboarding', scopes: ['memory:approve'], collections: [] };
  const registered = await registerOwnerKey(db, principal, { key_id: keyId, public_jwk: publicJwk, label: keyLabel });
  return { ...registered, fingerprint: actual, owner_id: owner, already_registered: false };
}

export async function revokeLocalKey(db, { keysDir, keyId, principal = ownerPrincipal() } = {}) {
  const result = await revokeOwnerKey(db, principal, { key_id: keyId });
  if (keysDir && getActiveKeyId(keysDir) === keyId) {
    const next = (await listLocalKeys(db, { keysDir, owner: principal.owner_id }))
      .filter(k => !k.revoked_at_ms && (k.has_local_private_key || k.external) && k.key_id !== keyId).sort((a, b) => b.created_at_ms - a.created_at_ms)[0];
    setActiveKeyId(keysDir, next?.key_id ?? null);
  }
  return result;
}

/** Sign the receipts of proposals that approveAndWrite just committed. Receipts already attested are skipped. */
export async function signReceiptsForProposals(db, { owner_id = LOCAL_OWNER, collection_id, proposalIds, signer }) {
  const out = [];
  if (!signer || !Array.isArray(proposalIds) || !proposalIds.length) return out;
  const marks = proposalIds.map(() => '?').join(',');
  const rows = (await db.prepare(`SELECT r.request_id FROM memory_receipts r
    WHERE r.owner_id=? AND r.collection_id=? AND r.proposal_id IN (${marks})
    AND NOT EXISTS(SELECT 1 FROM memory_receipt_attestations a WHERE a.owner_id=r.owner_id AND a.collection_id=r.collection_id AND a.request_id=r.request_id)
    ORDER BY r.rowid ASC`).bind(owner_id, collection_id, ...proposalIds).all()).results ?? [];
  for (let index = 0; index < rows.length; index++) {
    const { request_id } = rows[index];
    try {
      out.push({ request_id, ...await attachReceiptAttestation(db, { owner_id, collection_id, request_id, key_id: signer.key_id, signer: signer.sign }) });
    } catch (error) {
      if (error?.code !== 'ALREADY_ATTESTED') {
        const reason = typeof error?.code === 'string' ? error.code : 'SIGNING_FAILED';
        // Durable local trace (no content, no secrets) so doctor/Health distinguish observed failures from legacy unsigned.
        for (const pending of rows.slice(index)) {
          await recordSigningFailure(db, { owner_id, collection_id, kind: 'receipt', reference: pending.request_id, reason_code: reason });
        }
      }
      throw error;
    }
  }
  return out;
}

export async function verifyLocalDatabase(db, { collections, owner = LOCAL_OWNER, rowLimit } = {}) {
  const cols = collections ?? [];
  const results = [];
  const rowBudget = rowLimit === undefined ? undefined : { remaining: rowLimit };
  for (const collection of cols) results.push({ collection, ...await verifyCollectionChain(db, owner, collection, { rowBudget }) });
  const tampered = results.some(r => r.status === 'tampered');
  const verified = results.reduce((n, r) => n + r.verified_count + r.purged_count + r.verified_purge_count, 0);
  const unsigned = results.reduce((n, r) => n + (Number(r.unsigned_count) || 0), 0);
  const status = tampered ? 'tampered'
    : verified > 0 && unsigned > 0 ? 'partial'
    : unsigned > 0 ? 'unsigned'
    : 'verified';
  return { ok: status === 'verified', status, collections: results };
}
