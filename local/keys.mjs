/**
 * Local keystore for ES256 receipt attestation. Private keys live only in files (mode 0600, directory 0700),
 * optionally encrypted with a passphrase (PBKDF2-SHA256 + AES-256-GCM). The database only ever sees public keys.
 * The signer is a plain { key_id, alg, sign(chainHash) } object, so hardware or agent-backed signers can replace it.
 */
import { mkdirSync, chmodSync, readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryError } from '../src/memory/ledger.mjs';
import {
  generateOwnerKeyPair, signChainHash, registerOwnerKey, listOwnerKeys, revokeOwnerKey, attachReceiptAttestation, verifyCollectionChain
} from '../src/memory/attestation.mjs';
import { LOCAL_OWNER } from './db.mjs';
import { ownerPrincipal } from './runtime.mjs';
import { EXTERNAL_KEY_FORMAT, createCommandSigner } from './external-signer.mjs';

export const KEY_FORMAT = 'shared-memory-key-v1';
export const KDF_ITERATIONS = 210000;
const subtle = globalThis.crypto.subtle;
const b64 = bytes => Buffer.from(bytes).toString('base64');
const unb64 = text => new Uint8Array(Buffer.from(String(text), 'base64'));
const KEY_FILE = /^k-[0-9a-f]{24}\.json$/;

function ensureDir(keysDir) {
  mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  try { chmodSync(keysDir, 0o700); } catch { /* best effort on filesystems without modes */ }
}
function writePrivate(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch { /* best effort */ }
  renameSync(tmp, file);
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
  try {
    const key = await deriveKey(passphrase, unb64(file.salt_b64), file.iterations);
    const plain = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(file.iv_b64), additionalData: new TextEncoder().encode(file.key_id) }, key, unb64(file.ciphertext_b64));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch { throw new MemoryError('INVALID_PASSPHRASE'); }
}

/** Load the active (or named) key as a signer. Null when the keystore has no usable key. */
export async function loadLocalSigner({ keysDir, keyId, passphrase } = {}) {
  if (!keysDir) return null;
  const id = keyId ?? getActiveKeyId(keysDir);
  if (!id) return null;
  const file = existsSync(keyFile(keysDir, id)) ? readJson(keyFile(keysDir, id)) : null;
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

export async function listLocalKeys(db, { keysDir, owner = LOCAL_OWNER } = {}) {
  const active = keysDir ? getActiveKeyId(keysDir) : null;
  const rows = await listOwnerKeys(db, owner);
  return rows.map(row => {
    const file = keysDir && KEY_FILE.test(`${row.key_id}.json`) ? readJson(join(keysDir, `${row.key_id}.json`)) : null;
    const has = !!file && file.format === KEY_FORMAT;
    const external = !!file && file.format === EXTERNAL_KEY_FORMAT;
    return { key_id: row.key_id, alg: row.alg, label: row.label, created_at_ms: row.created_at_ms, revoked_at_ms: row.revoked_at_ms,
      has_local_private_key: has, encrypted: has ? !!file.encrypted : null, active: row.key_id === active,
      external, ...(external && file.provider && { provider: file.provider }) };
  });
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
  for (const { request_id } of rows) {
    out.push({ request_id, ...await attachReceiptAttestation(db, { owner_id, collection_id, request_id, key_id: signer.key_id, signer: signer.sign }) });
  }
  return out;
}

export async function verifyLocalDatabase(db, { collections, owner = LOCAL_OWNER } = {}) {
  const cols = collections ?? [];
  const results = [];
  for (const collection of cols) results.push({ collection, ...await verifyCollectionChain(db, owner, collection) });
  const tampered = results.some(r => r.status === 'tampered');
  const verified = results.reduce((n, r) => n + (Number(r.verified_count) || 0) + (Number(r.purged_count) || 0), 0);
  const unsigned = results.reduce((n, r) => n + (Number(r.unsigned_count) || 0), 0);
  const status = tampered ? 'tampered'
    : verified > 0 && unsigned > 0 ? 'partial'
    : unsigned > 0 ? 'unsigned'
    : 'verified';
  return { ok: status === 'verified', status, collections: results };
}
