/**
 * Signed cross-device key-revocation declarations (0.9.2 lot G, isolated first phase).
 * Pure Worker-safe module: WebCrypto only through the existing attestation primitives; no DB, filesystem,
 * network, Node built-ins or persistence. The verifier receives trusted local state from the caller; it never
 * treats fields of the declaration as local trust. Not wired to sync, schema, runtime or Worker routes yet.
 *
 * Contract: one declaration signs one collection's cutoff for one revoked owner key, bound to the owner,
 * collection, key ids and full public-key fingerprints of both the revoked key and the signer, and to the
 * revocation time. Signatures use ES256 (P-256 + SHA-256) over the hex SHA-256 of a domain-separated canonical
 * JSON input, using the same signChainHash/verifyChainHashSignature primitives as attestation v2 envelopes.
 */
import { MemoryError, identifier, hash } from './ledger.mjs';
import {
  ATTESTATION_ALG, GENESIS_HASH, importPublicKey, publicKeyFingerprint, publicKeyId,
  signChainHash, verifyChainHashSignature
} from './attestation.mjs';

export const SIGNED_REVOCATION_DOMAIN = 'shared-memory-signed-key-revocation-v1';
export const SIGNED_REVOCATION_KIND = 'key_revocation';
export const SIGNED_REVOCATION_VERSION = 1;
export const SIGNED_REVOCATION_ALG = 'ES256';

const HEX64 = /^[0-9a-f]{64}$/;
const KEY_ID = /^k-[0-9a-f]{24}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const DECLARATION_FIELDS = ['kind', 'v', 'alg', 'owner_id', 'collection_id', 'revoked_key_id', 'revoked_key_fingerprint',
  'cutoff_seq', 'cutoff_hash', 'revoked_at_ms', 'signer_key_id', 'signer_key_fingerprint', 'signature'];
const SIGNED_FIELDS = DECLARATION_FIELDS.filter(field => field !== 'signature');
const SIGNER_MODES = new Set(['none', 'legacy_time', 'sequence']);

const fail = code => { throw new MemoryError(code); };
const isObj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeInt = value => Number.isSafeInteger(value) && value >= 0;
const exactKeys = (obj, keys) => isObj(obj) && Object.keys(obj).length === keys.length && keys.every(key => Object.hasOwn(obj, key));

function checkedIdentifier(value, code) {
  try { return identifier(value); } catch { fail(code); }
}
function checkedKeyId(value, code) {
  if (typeof value !== 'string' || !KEY_ID.test(value)) fail(code);
  return value;
}
function checkedHex64(value, code) {
  if (typeof value !== 'string' || !HEX64.test(value)) fail(code);
  return value;
}
function checkedSignature(value) {
  if (typeof value !== 'string' || !value || value.length > 128 || !B64URL.test(value)) fail('SIGNED_REVOCATION_MALFORMED');
  return value;
}

/** Validate the declaration shape (all fields including signature) and return a normalized copy. */
export function validateSignedRevocationDeclaration(declaration) {
  if (!exactKeys(declaration, DECLARATION_FIELDS)) fail('SIGNED_REVOCATION_MALFORMED');
  if (declaration.kind !== SIGNED_REVOCATION_KIND || declaration.v !== SIGNED_REVOCATION_VERSION) fail('SIGNED_REVOCATION_MALFORMED');
  if (declaration.alg !== SIGNED_REVOCATION_ALG) fail('SIGNED_REVOCATION_MALFORMED');
  const owner_id = checkedIdentifier(declaration.owner_id, 'SIGNED_REVOCATION_MALFORMED');
  const collection_id = checkedIdentifier(declaration.collection_id, 'SIGNED_REVOCATION_MALFORMED');
  const revoked_key_id = checkedKeyId(declaration.revoked_key_id, 'SIGNED_REVOCATION_MALFORMED');
  const revoked_key_fingerprint = checkedHex64(declaration.revoked_key_fingerprint, 'SIGNED_REVOCATION_MALFORMED');
  const cutoff_seq = declaration.cutoff_seq;
  if (!safeInt(cutoff_seq)) fail('SIGNED_REVOCATION_MALFORMED');
  const cutoff_hash = checkedHex64(declaration.cutoff_hash, 'SIGNED_REVOCATION_MALFORMED');
  const revoked_at_ms = declaration.revoked_at_ms;
  if (!safeInt(revoked_at_ms)) fail('SIGNED_REVOCATION_MALFORMED');
  const signer_key_id = checkedKeyId(declaration.signer_key_id, 'SIGNED_REVOCATION_MALFORMED');
  const signer_key_fingerprint = checkedHex64(declaration.signer_key_fingerprint, 'SIGNED_REVOCATION_MALFORMED');
  const signature = checkedSignature(declaration.signature);
  if (revoked_key_id === signer_key_id && revoked_key_fingerprint !== signer_key_fingerprint) fail('SIGNED_REVOCATION_MALFORMED');
  if (revoked_key_id !== signer_key_id && revoked_key_fingerprint === signer_key_fingerprint) fail('SIGNED_REVOCATION_MALFORMED');
  return { kind: declaration.kind, v: declaration.v, alg: declaration.alg, owner_id, collection_id,
    revoked_key_id, revoked_key_fingerprint, cutoff_seq, cutoff_hash, revoked_at_ms,
    signer_key_id, signer_key_fingerprint, signature };
}

/** Canonical domain-separated signed input (without signature). Validates the signed fields. */
export function canonicalSignedRevocationInput(declaration) {
  if (!isObj(declaration)) fail('SIGNED_REVOCATION_MALFORMED');
  const allowed = new Set([...SIGNED_FIELDS, ...(Object.hasOwn(declaration, 'signature') ? ['signature'] : [])]);
  if (Object.keys(declaration).some(key => !allowed.has(key)) || SIGNED_FIELDS.some(field => declaration[field] === undefined)) fail('SIGNED_REVOCATION_MALFORMED');
  const shape = { ...declaration, signature: typeof declaration.signature === 'string' ? declaration.signature : 'A'.repeat(86) };
  const checked = validateSignedRevocationDeclaration(shape);
  return JSON.stringify({
    domain: SIGNED_REVOCATION_DOMAIN,
    kind: SIGNED_REVOCATION_KIND,
    v: SIGNED_REVOCATION_VERSION,
    alg: SIGNED_REVOCATION_ALG,
    owner_id: checked.owner_id,
    collection_id: checked.collection_id,
    revoked_key_id: checked.revoked_key_id,
    revoked_key_fingerprint: checked.revoked_key_fingerprint,
    cutoff_seq: checked.cutoff_seq,
    cutoff_hash: checked.cutoff_hash,
    revoked_at_ms: checked.revoked_at_ms,
    signer_key_id: checked.signer_key_id,
    signer_key_fingerprint: checked.signer_key_fingerprint
  });
}

/** Hex SHA-256 digest of the domain-separated canonical input; signs/verifies this hex string as ES256 message. */
export async function signedRevocationDigest(declaration) {
  return await hash(canonicalSignedRevocationInput(declaration));
}

/** Verify just the ES256 signature against an explicitly supplied public key (no trust decision). */
export async function verifySignedRevocationSignature(declaration, publicJwkOrKey) {
  try {
    const checked = validateSignedRevocationDeclaration(declaration);
    const digest = await signedRevocationDigest(checked);
    return await verifyChainHashSignature(publicJwkOrKey, digest, checked.signature);
  } catch { return false; }
}

/**
 * Sign an unsigned declaration (all fields except signature) with the signer's private JWK/Key.
 * When a JWK object is supplied, its public half must match the declared signer key id and fingerprint.
 */
export async function signSignedRevocation(declaration, privateJwkOrKey) {
  if (!isObj(declaration)) fail('SIGNED_REVOCATION_MALFORMED');
  if (Object.hasOwn(declaration, 'signature')) fail('SIGNED_REVOCATION_MALFORMED');
  if (!exactKeys(declaration, SIGNED_FIELDS)) fail('SIGNED_REVOCATION_MALFORMED');
  const shape = { ...declaration, signature: 'A'.repeat(86) };
  const checked = validateSignedRevocationDeclaration(shape);
  const publicJwk = isObj(privateJwkOrKey) && typeof privateJwkOrKey.x === 'string' && typeof privateJwkOrKey.y === 'string'
    ? { kty: privateJwkOrKey.kty, crv: privateJwkOrKey.crv, x: privateJwkOrKey.x, y: privateJwkOrKey.y } : null;
  if (publicJwk) {
    try { await importPublicKey(publicJwk); } catch { fail('SIGNED_REVOCATION_SIGNER_KEY_MISMATCH'); }
    if (await publicKeyFingerprint(publicJwk) !== checked.signer_key_fingerprint || await publicKeyId(publicJwk) !== checked.signer_key_id) fail('SIGNED_REVOCATION_SIGNER_KEY_MISMATCH');
  }
  const digest = await signedRevocationDigest(checked);
  const signature = await signChainHash(privateJwkOrKey, digest);
  const signed = { ...checked, signature };
  if (publicJwk && !await verifySignedRevocationSignature(signed, publicJwk)) fail('SIGNED_REVOCATION_SIGNATURE_INVALID');
  return signed;
}

function rejected(base, reason_code, extra = {}) {
  return { ok: false, status: 'rejected', reconciled: false, authoritative: false, restriction_only: false, self_revocation: false,
    idempotent: false, reason_code, effective: null, ...base, ...extra };
}

function normalizeKeyRecords(trustedState) {
  const source = trustedState?.keys;
  let list;
  if (Array.isArray(source)) list = source;
  else if (source instanceof Map) list = [...source.values()];
  else if (isObj(source)) list = Object.values(source);
  else fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  if (list.length > 512) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  const keys = new Map();
  for (const raw of list) {
    if (!isObj(raw)) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
    const key_id = checkedKeyId(raw.key_id, 'SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
    if (keys.has(key_id)) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
    if (raw.owner_id !== undefined && raw.owner_id !== null && typeof raw.owner_id !== 'string') fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
    if (!isObj(raw.public_jwk)) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
    keys.set(key_id, raw);
  }
  return keys;
}

async function keyMaterial(record, trustedState, collection, requireCollectionThreshold) {
  const publicJwk = { kty: record.public_jwk.kty, crv: record.public_jwk.crv, x: record.public_jwk.x, y: record.public_jwk.y };
  if (Object.keys(record.public_jwk).some(key => !['kty', 'crv', 'x', 'y'].includes(key))) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  try { await importPublicKey(publicJwk); } catch { fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID'); }
  const fingerprint = await publicKeyFingerprint(publicJwk);
  const keyId = await publicKeyId(publicJwk);
  if (record.fingerprint !== undefined && record.fingerprint !== null && record.fingerprint !== fingerprint) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  if (record.key_id !== keyId) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  if (record.created_at_ms !== undefined && record.created_at_ms !== null && !safeInt(record.created_at_ms)) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  const revocation = isObj(record.revocation) ? record.revocation : null;
  const revTimeRaw = record.revoked_at_ms ?? revocation?.revoked_at_ms ?? null;
  if (revTimeRaw !== null && !safeInt(revTimeRaw)) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  const modeRaw = record.revocation_mode ?? revocation?.mode ?? null;
  if (modeRaw !== null && !SIGNER_MODES.has(modeRaw)) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  const seqMarker = record.seq_revocation ?? revocation?.seq_revocation ?? null;
  if (seqMarker !== null && ![0, 1].includes(seqMarker)) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  const rawThresholds = record.thresholds ?? revocation?.thresholds ?? (record.threshold !== undefined ? [record.threshold] : (revocation?.threshold !== undefined ? [revocation.threshold] : []));
  if (!Array.isArray(rawThresholds)) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  let threshold = null;
  for (const entry of rawThresholds) {
    if (!isObj(entry)) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
    const col = checkedIdentifier(entry.collection_id, 'SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
    if (!safeInt(entry.cutoff_seq) || !HEX64.test(String(entry.cutoff_hash ?? ''))) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
    if (col === collection) {
      if (threshold) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
      threshold = { collection_id: col, cutoff_seq: entry.cutoff_seq, cutoff_hash: entry.cutoff_hash };
    }
  }
  let derivedMode;
  if (modeRaw !== null) {
    if (modeRaw === 'none') {
      if (revTimeRaw !== null || seqMarker === 1 || rawThresholds.length > 0) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
      derivedMode = 'none';
    } else if (modeRaw === 'sequence') derivedMode = 'sequence';
    else derivedMode = 'legacy_time';
  } else if (seqMarker === 1 || threshold) derivedMode = 'sequence';
  else if (revTimeRaw !== null) derivedMode = 'legacy_time';
  else derivedMode = 'none';
  // Referenced sequence-revoked keys remain fail-closed without a local collection threshold.
  // Unrelated keys still undergo all other identity and state validation.
  if (requireCollectionThreshold && derivedMode === 'sequence' && !threshold) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  if (derivedMode === 'legacy_time' && revTimeRaw === null) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  if (derivedMode === 'none' && (revTimeRaw !== null || seqMarker === 1 || threshold !== null)) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  const legacyTime = derivedMode === 'legacy_time' ? revTimeRaw : null;
  const currentlyRevoked = derivedMode !== 'none';
  return {
    key_id: keyId, fingerprint, publicJwk, created_at_ms: record.created_at_ms ?? null,
    anchored: record.anchored === true || (Array.isArray(trustedState.anchors) && trustedState.anchors.includes(fingerprint)),
    authorized_to_revoke: record.authorized_to_revoke === true || record.authorized === true ||
      (Array.isArray(trustedState.authorized_revokers) && trustedState.authorized_revokers.includes(fingerprint)),
    revoked_at_ms: revTimeRaw, revocation_mode: derivedMode, legacyTime, threshold, currentlyRevoked,
    owner_id: record.owner_id ?? null
  };
}

function chainPrefixMap(trustedState) {
  const raw = Array.isArray(trustedState?.chain_prefix) ? trustedState.chain_prefix
    : Array.isArray(trustedState?.chain?.prefix) ? trustedState.chain.prefix : [];
  if (!Array.isArray(raw) || raw.length > 100000) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
  const map = new Map();
  for (const entry of raw) {
    if (!isObj(entry) || !safeInt(entry.seq) || !HEX64.test(String(entry.chain_hash ?? ''))) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
    if (map.has(entry.seq) && map.get(entry.seq) !== entry.chain_hash) fail('SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
    map.set(entry.seq, entry.chain_hash);
  }
  return map;
}

function cutoffVerification(declaration, trustedState) {
  const prefix = chainPrefixMap(trustedState);
  if (declaration.cutoff_seq === 0) {
    if (prefix.has(0) && prefix.get(0) !== declaration.cutoff_hash) return { status: 'conflict' };
    if (declaration.cutoff_hash !== GENESIS_HASH) return { status: 'conflict' };
    return { status: 'verified' };
  }
  if (prefix.has(declaration.cutoff_seq)) {
    if (prefix.get(declaration.cutoff_seq) !== declaration.cutoff_hash) return { status: 'conflict' };
    return { status: 'verified' };
  }
  return { status: 'unverifiable' };
}

/**
 * Pure verifier. trustedState is the caller's trusted local view:
 *   { owner_id, collection_id, now, keys: [...], chain_prefix?: [{seq, chain_hash}], anchors?, authorized_revokers? }
 * Each key record: { key_id, public_jwk, fingerprint?, created_at_ms?, revoked_at_ms?, revocation_mode?,
 *   thresholds?: [{collection_id, cutoff_seq, cutoff_hash}], anchored?, authorized_to_revoke? }.
 * The declaration is never used to obtain local keys, anchors, authorizations, revocation mode, clock, chain
 * hashes or thresholds. Returns a deterministic result object; malformed input is rejected, never thrown.
 */
export async function verifySignedRevocation(declaration, trustedState) {
  const base = {};
  try {
    if (!isObj(trustedState) || typeof trustedState.owner_id !== 'string' || typeof trustedState.collection_id !== 'string' || !safeInt(trustedState.now)) {
      return rejected({}, 'SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
    }
    let owner_id, collection_id;
    try {
      owner_id = checkedIdentifier(trustedState.owner_id, 'SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
      collection_id = checkedIdentifier(trustedState.collection_id, 'SIGNED_REVOCATION_TRUSTED_STATE_INVALID');
    } catch { return rejected({}, 'SIGNED_REVOCATION_TRUSTED_STATE_INVALID'); }
    let checked;
    try { checked = validateSignedRevocationDeclaration(declaration); }
    catch { return rejected({ owner_id, collection_id }, 'SIGNED_REVOCATION_MALFORMED'); }
    Object.assign(base, { owner_id, collection_id,
      revoked_key_id: checked.revoked_key_id, revoked_key_fingerprint: checked.revoked_key_fingerprint,
      signer_key_id: checked.signer_key_id, signer_key_fingerprint: checked.signer_key_fingerprint });
    if (checked.owner_id !== owner_id) return rejected(base, 'SIGNED_REVOCATION_OWNER_MISMATCH');
    if (checked.collection_id !== collection_id) return rejected(base, 'SIGNED_REVOCATION_COLLECTION_MISMATCH');

    let keys, materials;
    try {
      keys = normalizeKeyRecords(trustedState);
      materials = new Map();
      for (const [id, record] of keys) {
        const referenced = id === checked.revoked_key_id || id === checked.signer_key_id;
        materials.set(id, await keyMaterial(record, trustedState, collection_id, referenced));
      }
    } catch { return rejected(base, 'SIGNED_REVOCATION_TRUSTED_STATE_INVALID'); }
    const revokedMaterial = materials.get(checked.revoked_key_id);
    if (!revokedMaterial) return rejected(base, 'SIGNED_REVOCATION_REVOKED_KEY_UNKNOWN');
    if (revokedMaterial.fingerprint !== checked.revoked_key_fingerprint) return rejected(base, 'SIGNED_REVOCATION_REVOKED_KEY_MISMATCH');
    if (revokedMaterial.owner_id !== null && revokedMaterial.owner_id !== owner_id) return rejected(base, 'SIGNED_REVOCATION_REVOKED_KEY_MISMATCH');

    const selfRevocation = checked.signer_key_id === checked.revoked_key_id;
    let signerMaterial = revokedMaterial;
    if (selfRevocation) {
      if (checked.signer_key_fingerprint !== checked.revoked_key_fingerprint) return rejected(base, 'SIGNED_REVOCATION_SIGNER_KEY_MISMATCH');
    } else {
      signerMaterial = materials.get(checked.signer_key_id);
      if (!signerMaterial) return rejected(base, 'SIGNED_REVOCATION_SIGNER_KEY_UNKNOWN');
      if (signerMaterial.fingerprint !== checked.signer_key_fingerprint) return rejected(base, 'SIGNED_REVOCATION_SIGNER_KEY_MISMATCH');
      if (signerMaterial.owner_id !== null && signerMaterial.owner_id !== owner_id) return rejected(base, 'SIGNED_REVOCATION_SIGNER_KEY_MISMATCH');
      if (signerMaterial.key_id === revokedMaterial.key_id || signerMaterial.fingerprint === revokedMaterial.fingerprint) return rejected(base, 'SIGNED_REVOCATION_SELF_REVOCATION');
      if (!signerMaterial.anchored) return rejected(base, 'SIGNED_REVOCATION_SIGNER_NOT_ANCHORED');
      if (!signerMaterial.authorized_to_revoke) return rejected(base, 'SIGNED_REVOCATION_SIGNER_NOT_AUTHORIZED');
      // Current trusted state only: a signer revoked now is never accepted retroactively, even for older declarations.
      if (signerMaterial.currentlyRevoked) return rejected(base, 'SIGNED_REVOCATION_SIGNER_REVOKED');
    }

    // Time binding: safe trusted clock, non-future revocation time, key existence ordering when known.
    if (checked.revoked_at_ms > trustedState.now) return rejected(base, 'SIGNED_REVOCATION_TIME_INVALID');
    if (revokedMaterial.created_at_ms !== null && checked.revoked_at_ms < revokedMaterial.created_at_ms) return rejected(base, 'SIGNED_REVOCATION_TIME_INVALID');
    if (!selfRevocation && signerMaterial.created_at_ms !== null && checked.revoked_at_ms < signerMaterial.created_at_ms) return rejected(base, 'SIGNED_REVOCATION_TIME_INVALID');

    // Cryptographic verification over the domain-separated digest with the trusted signer public key.
    let digest;
    try { digest = await signedRevocationDigest(checked); } catch { return rejected(base, 'SIGNED_REVOCATION_MALFORMED'); }
    let signatureOk = false;
    try { signatureOk = await verifyChainHashSignature(signerMaterial.publicJwk, digest, checked.signature); } catch { signatureOk = false; }
    if (!signatureOk) return rejected(base, 'SIGNED_REVOCATION_SIGNATURE_INVALID');

    // A same-seq/different-hash conflict with the trusted local threshold is a conflict regardless of prefix availability.
    let localThreshold = revokedMaterial.threshold;
    if (localThreshold && localThreshold.cutoff_seq === checked.cutoff_seq && localThreshold.cutoff_hash !== checked.cutoff_hash) {
      return rejected(base, 'SIGNED_REVOCATION_CUTOFF_CONFLICT', { status: 'conflict' });
    }
    // Verify the declared cutoff against the trusted local collection chain prefix before adopting anything.
    let prefixCheck;
    try { prefixCheck = cutoffVerification(checked, trustedState); } catch { return rejected(base, 'SIGNED_REVOCATION_TRUSTED_STATE_INVALID'); }
    if (prefixCheck.status === 'conflict') return rejected(base, 'SIGNED_REVOCATION_CUTOFF_CONFLICT', { status: 'conflict' });
    if (prefixCheck.status === 'unverifiable') return rejected(base, 'SIGNED_REVOCATION_CUTOFF_UNVERIFIABLE', { status: 'unreconciled' });

    let effectiveSeq = checked.cutoff_seq, effectiveHash = checked.cutoff_hash, cutoffSource = 'declaration';
    let idempotent = false;
    if (localThreshold) {
      if (checked.cutoff_seq > localThreshold.cutoff_seq) {
        effectiveSeq = localThreshold.cutoff_seq; effectiveHash = localThreshold.cutoff_hash; cutoffSource = 'local';
      } else if (checked.cutoff_seq === localThreshold.cutoff_seq) {
        effectiveSeq = localThreshold.cutoff_seq; effectiveHash = localThreshold.cutoff_hash; cutoffSource = 'equal'; idempotent = true;
      }
    }
    const localLegacyTime = revokedMaterial.legacyTime;
    // Keep the declaration instant and the effective time limit distinct. legacy_time accepts signedAt < revokedAt,
    // so a later timestamp is more permissive: the effective limit is only the local trusted legacy limit and can
    // never be moved later (or replaced) by a peer-declared timestamp. The peer revocation instant is recorded
    // separately as declared_revoked_at_ms; both local legacy time and sequence cutoff constraints are retained.
    const effectiveTimeLimit = localLegacyTime;
    const authoritative = !selfRevocation;
    const status = selfRevocation ? 'restriction_only' : 'accepted';
    return {
      ok: true,
      status,
      reconciled: true,
      authoritative,
      restriction_only: selfRevocation,
      self_revocation: selfRevocation,
      idempotent,
      reason_code: null,
      ...base,
      effective: {
        owner_id, collection_id,
        revoked_key_id: checked.revoked_key_id,
        revoked_key_fingerprint: checked.revoked_key_fingerprint,
        declared_revoked_at_ms: checked.revoked_at_ms,
        effective_time_limit_ms: effectiveTimeLimit,
        cutoff_seq: effectiveSeq,
        cutoff_hash: effectiveHash,
        cutoff_source: cutoffSource
      }
    };
  } catch {
    return rejected(base, 'SIGNED_REVOCATION_MALFORMED');
  }
}
