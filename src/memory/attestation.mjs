/**
 * Receipt attestation: ES256 (ECDSA P-256 + SHA-256) signatures over a per-collection SHA-256 hash chain of receipts.
 * WebCrypto only (Node 22+ and Cloudflare Workers): no Node built-in imports, no dependencies.
 * Private keys never enter the database; callers pass a signer or a private JWK for the duration of one call.
 */
import { MemoryError, identifier, hash, strict } from './ledger.mjs';
import { ATTESTATION_SCHEMA } from './attestation-schema.mjs';
export { ATTESTATION_SCHEMA };

export const ATTESTATION_ALG = 'ES256';
export const GENESIS_HASH = '0'.repeat(64);
export const ATTESTATION_MODES = ['off', 'advisory', 'strict'];
const fail = code => { throw new MemoryError(code); };
const HEX64 = /^[0-9a-f]{64}$/, B64URL = /^[A-Za-z0-9_-]+$/;
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' }, SIGN = { name: 'ECDSA', hash: 'SHA-256' };

function toB64url(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function fromB64url(text) {
  if (typeof text !== 'string' || !text || !B64URL.test(text) || text.length % 4 === 1) fail('INVALID_ENCODING');
  const s = atob(text.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - text.length % 4) % 4));
  return Uint8Array.from(s, c => c.charCodeAt(0));
}
const isKey = value => value && typeof value === 'object' && typeof value.type === 'string' && typeof value.algorithm === 'object';

/** Reduce a JWK to its exact EC P-256 members; anything else is refused. */
function cleanJwk(jwk, { priv }) {
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk) || jwk.kty !== 'EC' || jwk.crv !== 'P-256') fail('INVALID_KEY');
  for (const k of ['x', 'y']) if (typeof jwk[k] !== 'string' || !B64URL.test(jwk[k]) || fromB64url(jwk[k]).length !== 32) fail('INVALID_KEY');
  if (priv) { if (typeof jwk.d !== 'string' || !B64URL.test(jwk.d) || fromB64url(jwk.d).length !== 32) fail('INVALID_KEY'); }
  else if (jwk.d !== undefined) fail('INVALID_KEY'); // a public registration must never carry private material
  return priv ? { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d } : { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
}
async function thumbprintKeyId(publicJwk) {
  const j = cleanJwk(publicJwk, { priv: false });
  return 'k-' + (await hash(JSON.stringify({ crv: j.crv, kty: j.kty, x: j.x, y: j.y }))).slice(0, 24);
}

export async function importPublicKey(publicJwk) {
  const jwk = cleanJwk(publicJwk, { priv: false });
  try { return await crypto.subtle.importKey('jwk', jwk, ECDSA, false, ['verify']); } catch { return fail('INVALID_KEY'); }
}
export async function importPrivateKey(privateJwk) {
  const jwk = cleanJwk(privateJwk, { priv: true });
  try { return await crypto.subtle.importKey('jwk', jwk, ECDSA, false, ['sign']); } catch { return fail('INVALID_KEY'); }
}
export async function generateOwnerKeyPair() {
  const pair = await crypto.subtle.generateKey(ECDSA, true, ['sign', 'verify']);
  const public_jwk = cleanJwk(await crypto.subtle.exportKey('jwk', pair.publicKey), { priv: false });
  const private_jwk = cleanJwk(await crypto.subtle.exportKey('jwk', pair.privateKey), { priv: true });
  return { key_id: await thumbprintKeyId(public_jwk), alg: ATTESTATION_ALG, public_jwk, private_jwk };
}

const RECEIPT_FIELDS = ['owner_id', 'collection_id', 'request_id', 'digest', 'proposal_id', 'approval_id', 'fact_id', 'operation', 'version', 'actor', 'committed_at_ms'];
export function canonicalReceiptInput(receipt, prevHash) {
  if (!receipt || typeof receipt !== 'object' || typeof prevHash !== 'string' || !HEX64.test(prevHash)) fail('INVALID_ARGUMENTS');
  const out = {};
  for (const k of RECEIPT_FIELDS) out[k] = receipt[k] ?? null;
  out.prev_hash = prevHash;
  return JSON.stringify(out);
}
export const computeChainHash = (receipt, prevHash) => hash(canonicalReceiptInput(receipt, prevHash));

export async function signChainHash(privateJwkOrKey, chainHash) {
  if (typeof chainHash !== 'string' || !HEX64.test(chainHash)) fail('INVALID_ARGUMENTS');
  const key = isKey(privateJwkOrKey) ? privateJwkOrKey : await importPrivateKey(privateJwkOrKey);
  return toB64url(new Uint8Array(await crypto.subtle.sign(SIGN, key, new TextEncoder().encode(chainHash))));
}
/** Returns false (never throws) for a wrong, malformed or foreign signature. */
export async function verifyChainHashSignature(publicJwkOrKey, chainHash, signatureB64) {
  try {
    if (typeof chainHash !== 'string' || !HEX64.test(chainHash)) return false;
    const sig = fromB64url(signatureB64);
    if (sig.length !== 64) return false;
    const key = isKey(publicJwkOrKey) ? publicJwkOrKey : await importPublicKey(publicJwkOrKey);
    return await crypto.subtle.verify(SIGN, key, sig, new TextEncoder().encode(chainHash));
  } catch { return false; }
}

/**
 * v2 signature envelope: the signed message binds kind, chain hash, position, key, algorithm and signing time.
 * The ES256 signature covers the hex SHA-256 of the canonical envelope (a 64-hex string, so external signers keep working).
 */
export const SIGNATURE_ENVELOPE_VERSION = 2;
export const ENVELOPE_KINDS = ['receipt', 'purge'];
const RECEIPT_ENVELOPE_IDS = ['owner_id', 'collection_id', 'request_id', 'proposal_id', 'approval_id', 'fact_id'];
export function canonicalSignaturePayload(env) {
  if (!env || typeof env !== 'object' || env.v !== SIGNATURE_ENVELOPE_VERSION || !ENVELOPE_KINDS.includes(env.kind)
    || typeof env.chain_hash !== 'string' || !HEX64.test(env.chain_hash) || !Number.isSafeInteger(env.seq) || env.seq < 1
    || typeof env.key_id !== 'string' || !env.key_id || env.alg !== ATTESTATION_ALG
    || !Number.isSafeInteger(env.signed_at_ms) || env.signed_at_ms < 0) fail('INVALID_ARGUMENTS');
  if (env.kind === 'purge') return JSON.stringify({ v: env.v, kind: env.kind, chain_hash: env.chain_hash, seq: env.seq, key_id: env.key_id, alg: env.alg, signed_at_ms: env.signed_at_ms });
  // N3: a receipt signature also binds the non-sensitive metadata that survives a purge.
  if (typeof env.prev_hash !== 'string' || !HEX64.test(env.prev_hash)
    || RECEIPT_ENVELOPE_IDS.some(k => typeof env[k] !== 'string' || !env[k])
    || !['put', 'delete'].includes(env.operation)
    || !Number.isSafeInteger(env.version) || env.version < 1
    || !Number.isSafeInteger(env.committed_at_ms) || env.committed_at_ms < 0) fail('INVALID_ARGUMENTS');
  return JSON.stringify({
    v: env.v, kind: env.kind, chain_hash: env.chain_hash, prev_hash: env.prev_hash, seq: env.seq, key_id: env.key_id, alg: env.alg, signed_at_ms: env.signed_at_ms,
    owner_id: env.owner_id, collection_id: env.collection_id, request_id: env.request_id, proposal_id: env.proposal_id, approval_id: env.approval_id,
    fact_id: env.fact_id, operation: env.operation, version: env.version, committed_at_ms: env.committed_at_ms,
  });
}
/** Receipt envelope from an attestation row (chain_hash, prev_hash, seq, key_id, alg, signed_at_ms) and its receipt row. */
export const receiptEnvelope = (att, receipt) => ({
  v: SIGNATURE_ENVELOPE_VERSION, kind: 'receipt', chain_hash: att.chain_hash, prev_hash: att.prev_hash, seq: att.seq, key_id: att.key_id, alg: att.alg, signed_at_ms: att.signed_at_ms,
  owner_id: receipt?.owner_id, collection_id: receipt?.collection_id, request_id: receipt?.request_id, proposal_id: receipt?.proposal_id, approval_id: receipt?.approval_id,
  fact_id: receipt?.fact_id, operation: receipt?.operation, version: receipt?.version, committed_at_ms: receipt?.committed_at_ms,
});
export const purgeEnvelope = att => ({ v: SIGNATURE_ENVELOPE_VERSION, kind: 'purge', chain_hash: att.chain_hash, seq: att.seq, key_id: att.key_id, alg: att.alg, signed_at_ms: att.signed_at_ms });
export const signatureDigest = env => hash(canonicalSignaturePayload(env));
export async function signEnvelope(privateJwkOrKey, env) { return signChainHash(privateJwkOrKey, await signatureDigest(env)); }
/** Returns false (never throws) for a wrong, malformed or foreign envelope signature. */
export async function verifyEnvelope(publicJwkOrKey, env, signatureB64) {
  try { return await verifyChainHashSignature(publicJwkOrKey, await signatureDigest(env), signatureB64); } catch { return false; }
}
/** A key may sign at `signedAt` when it was not yet revoked. Creation time is checked where it is authoritative (signing, sync). */
export const keyUsableAt = (key, signedAt) => key.revoked_at_ms === null || key.revoked_at_ms === undefined || signedAt < key.revoked_at_ms;

const PURGE_FIELDS = ['owner_id', 'collection_id', 'fact_id', 'last_version', 'purged_by', 'purged_at_ms'];
export function canonicalPurgeInput(purge, prevHash) {
  if (!purge || typeof purge !== 'object' || typeof prevHash !== 'string' || !HEX64.test(prevHash)) fail('INVALID_ARGUMENTS');
  const out = { kind: 'purge' };
  for (const k of PURGE_FIELDS) out[k] = purge[k] ?? null;
  out.prev_hash = prevHash;
  return JSON.stringify(out);
}
export const computePurgeChainHash = (purge, prevHash) => hash(canonicalPurgeInput(purge, prevHash));

function ownerOf(principal) {
  if (!principal || typeof principal.owner_id !== 'string' || typeof principal.subject !== 'string') fail('FORBIDDEN');
  const scoped = Array.isArray(principal.scopes) && principal.scopes.includes('memory:approve');
  const granted = principal.grants && typeof principal.grants === 'object'
    && Object.values(principal.grants).some(s => Array.isArray(s) && s.includes('memory:approve'));
  if (!scoped && !granted) fail('FORBIDDEN');
  return principal.owner_id;
}
const keyRow = (db, owner, keyId) => db.prepare('SELECT * FROM memory_attestation_keys WHERE owner_id=? AND key_id=?').bind(owner, keyId).first();

export async function registerOwnerKey(db, principal, args, now = Date.now()) {
  const owner = ownerOf(principal);
  strict(args, ['key_id', 'public_jwk', 'label'], ['key_id', 'public_jwk', 'label']);
  identifier(args.key_id);
  if (typeof args.label !== 'string' || !args.label.trim() || args.label.length > 100 || args.label.includes('\0')) fail('INVALID_TEXT');
  const jwk = cleanJwk(args.public_jwk, { priv: false });
  if (args.key_id !== await thumbprintKeyId(jwk)) fail('INVALID_KEY_ID');
  await importPublicKey(jwk);
  if (await keyRow(db, owner, args.key_id)) fail('KEY_EXISTS');
  try {
    await db.prepare('INSERT INTO memory_attestation_keys(owner_id,key_id,alg,public_key_jwk,label,created_at_ms) VALUES(?,?,?,?,?,?)')
      .bind(owner, args.key_id, ATTESTATION_ALG, JSON.stringify(jwk), args.label, now).run();
  } catch (error) { if (await keyRow(db, owner, args.key_id)) fail('KEY_EXISTS'); throw error; }
  return { key_id: args.key_id, alg: ATTESTATION_ALG, label: args.label, created_at_ms: now, revoked_at_ms: null };
}
const keyView = r => ({ key_id: r.key_id, alg: r.alg, public_jwk: JSON.parse(r.public_key_jwk), label: r.label, created_at_ms: r.created_at_ms, revoked_at_ms: r.revoked_at_ms });
export async function listOwnerKeys(db, owner) {
  identifier(owner);
  return ((await db.prepare('SELECT * FROM memory_attestation_keys WHERE owner_id=? ORDER BY created_at_ms,key_id').bind(owner).all()).results ?? []).map(keyView);
}
export async function revokeOwnerKey(db, principal, args, now = Date.now()) {
  const owner = ownerOf(principal);
  strict(args, ['key_id'], ['key_id']);
  identifier(args.key_id);
  const row = await keyRow(db, owner, args.key_id);
  if (!row) fail('NOT_FOUND');
  if (row.revoked_at_ms !== null) return { key_id: args.key_id, revoked_at_ms: row.revoked_at_ms, already_revoked: true };
  await db.prepare('UPDATE memory_attestation_keys SET revoked_at_ms=? WHERE owner_id=? AND key_id=? AND revoked_at_ms IS NULL').bind(now, owner, args.key_id).run();
  return { key_id: args.key_id, revoked_at_ms: now, already_revoked: false };
}

/** Installations without the retention schema or the purge attestation table have no purge events. */
const missingTable = error => String(error).includes('no such table');
/** Real chain tip across receipt and purge attestations: one unified seq per collection. */
export async function chainTip(db, owner, collection) {
  const q = table => db.prepare(`SELECT seq,chain_hash FROM ${table} WHERE owner_id=? AND collection_id=? ORDER BY seq DESC LIMIT 1`).bind(owner, collection).first();
  const receipt = await q('memory_receipt_attestations');
  const purge = await q('memory_purge_attestations').catch(error => { if (missingTable(error)) return null; throw error; });
  const tip = purge && (!receipt || purge.seq > receipt.seq) ? purge : receipt;
  return { seq: tip?.seq ?? 0, chain_hash: tip?.chain_hash ?? GENESIS_HASH };
}
const ATTACH_RETRIES = 4;
const isConflict = error => String(error).includes('UNIQUE') || String(error).includes('PRIMARY');
const signWithSource = (args, envelope) => typeof args.signer === 'function'
  ? signerCall(args.signer, envelope) : signEnvelope(args.private_jwk, envelope);
/** The signer receives the 64-hex envelope digest, exactly like a chain hash for external signers. */
async function signerCall(signer, envelope) { return signer(await signatureDigest(envelope)); }

export async function attachReceiptAttestation(db, args) {
  strict(args, ['owner_id', 'collection_id', 'request_id', 'key_id', 'signer', 'private_jwk', 'signed_at_ms'], ['owner_id', 'collection_id', 'request_id', 'key_id']);
  const { owner_id: owner, collection_id: collection, request_id: requestId, key_id: keyId } = args;
  for (const v of [owner, collection, requestId, keyId]) identifier(v);
  const signedAt = args.signed_at_ms ?? Date.now();
  if (!Number.isSafeInteger(signedAt) || signedAt < 0) fail('INVALID_ARGUMENTS');
  if ((typeof args.signer === 'function') === (args.private_jwk !== undefined)) fail('INVALID_ARGUMENTS'); // exactly one signing source
  const receipt = await db.prepare('SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND request_id=?').bind(owner, collection, requestId).first();
  if (!receipt) fail('NOT_FOUND');
  if (receipt.digest === 'purged') fail('RECEIPT_PURGED');
  const key = await keyRow(db, owner, keyId);
  if (!key) fail('KEY_UNKNOWN');
  if (key.revoked_at_ms !== null) fail('KEY_REVOKED');
  if (await db.prepare('SELECT 1 FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? AND request_id=?').bind(owner, collection, requestId).first()) fail('ALREADY_ATTESTED');
  if (signedAt < key.created_at_ms) fail('KEY_NOT_YET_VALID');
  // N2: a concurrent signer (receipt or purge) can take our seq while we wait for the signature: re-read the tip and re-sign.
  for (let attempt = 1; ; attempt++) {
    const tip = await chainTip(db, owner, collection);
    const seq = tip.seq + 1, prevHash = tip.chain_hash;
    const chainHash = await computeChainHash(receipt, prevHash);
    const envelope = receiptEnvelope({ chain_hash: chainHash, prev_hash: prevHash, seq, key_id: keyId, alg: ATTESTATION_ALG, signed_at_ms: signedAt }, receipt);
    const signature = await signWithSource(args, envelope);
    if (!await verifyEnvelope(JSON.parse(key.public_key_jwk), envelope, signature)) fail('SIGNATURE_INVALID');
    try {
      await db.prepare(`INSERT INTO memory_receipt_attestations(owner_id,collection_id,request_id,seq,prev_hash,chain_hash,key_id,alg,signature_b64,signed_at_ms)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(owner, collection, requestId, seq, prevHash, chainHash, keyId, ATTESTATION_ALG, signature, signedAt).run();
    } catch (error) {
      if (!isConflict(error)) fail('ATTESTATION_FAILED');
      if (await db.prepare('SELECT 1 FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? AND request_id=?').bind(owner, collection, requestId).first()) fail('ALREADY_ATTESTED');
      if (attempt >= ATTACH_RETRIES) fail('ATTESTATION_CONFLICT');
      continue;
    }
    return { seq, prev_hash: prevHash, chain_hash: chainHash, key_id: keyId, alg: ATTESTATION_ALG, signature_b64: signature, signed_at_ms: signedAt };
  }
}

export async function attachPurgeAttestation(db, args) {
  strict(args, ['owner_id', 'collection_id', 'fact_id', 'key_id', 'signer', 'private_jwk', 'signed_at_ms'], ['owner_id', 'collection_id', 'fact_id', 'key_id']);
  const { owner_id: owner, collection_id: collection, fact_id: factId, key_id: keyId } = args;
  for (const v of [owner, collection, factId, keyId]) identifier(v);
  const signedAt = args.signed_at_ms ?? Date.now();
  if (!Number.isSafeInteger(signedAt) || signedAt < 0) fail('INVALID_ARGUMENTS');
  if ((typeof args.signer === 'function') === (args.private_jwk !== undefined)) fail('INVALID_ARGUMENTS');
  const purge = await db.prepare('SELECT * FROM memory_purges WHERE owner_id=? AND collection_id=? AND fact_id=?').bind(owner, collection, factId).first();
  if (!purge) fail('NOT_FOUND');
  const key = await keyRow(db, owner, keyId);
  if (!key) fail('KEY_UNKNOWN');
  if (key.revoked_at_ms !== null) fail('KEY_REVOKED');
  if (signedAt < key.created_at_ms) fail('KEY_NOT_YET_VALID');
  if (await db.prepare('SELECT 1 FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? AND fact_id=?').bind(owner, collection, factId).first()) fail('ALREADY_ATTESTED');
  for (let attempt = 1; ; attempt++) {
    const tip = await chainTip(db, owner, collection);
    const seq = tip.seq + 1, prevHash = tip.chain_hash;
    const chainHash = await computePurgeChainHash(purge, prevHash);
    const envelope = purgeEnvelope({ chain_hash: chainHash, seq, key_id: keyId, alg: ATTESTATION_ALG, signed_at_ms: signedAt });
    const signature = await signWithSource(args, envelope);
    if (!await verifyEnvelope(JSON.parse(key.public_key_jwk), envelope, signature)) fail('SIGNATURE_INVALID');
    try {
      await db.prepare(`INSERT INTO memory_purge_attestations(owner_id,collection_id,fact_id,last_version,purged_by,purged_at_ms,seq,prev_hash,chain_hash,key_id,alg,signature_b64,signed_at_ms)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(owner, collection, factId, purge.last_version, purge.purged_by, purge.purged_at_ms, seq, prevHash, chainHash, keyId, ATTESTATION_ALG, signature, signedAt).run();
    } catch (error) {
      if (!isConflict(error)) fail('ATTESTATION_FAILED');
      if (await db.prepare('SELECT 1 FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? AND fact_id=?').bind(owner, collection, factId).first()) fail('ALREADY_ATTESTED');
      if (attempt >= ATTACH_RETRIES) fail('ATTESTATION_CONFLICT');
      continue;
    }
    return { kind: 'purge', fact_id: factId, seq, prev_hash: prevHash, chain_hash: chainHash, key_id: keyId, alg: ATTESTATION_ALG, signature_b64: signature, signed_at_ms: signedAt };
  }
}

/** Installations without the retention schema have no purges. */
const noPurgeTable = error => { if (missingTable(error)) return []; throw error; };
const payloadDigest = (owner, payloadJson) => hash(JSON.stringify({ owner_id: owner, ...JSON.parse(payloadJson) }));
const fv = (fact, version) => `${fact}\u0000${version}`;
const CRITICAL = new Set(['CHAIN_GAP', 'CHAIN_BROKEN', 'CHAIN_HASH_MISMATCH', 'SIGNATURE_INVALID', 'KEY_UNKNOWN', 'KEY_REVOKED', 'PAYLOAD_DIGEST_MISMATCH',
  'PAYLOAD_MISSING', 'RECEIPT_MISSING', 'UNATTESTED_HEAD', 'HEAD_STATE_MISMATCH', 'ORPHAN_VERSION',
  'HEAD_VERSION_ROLLBACK', 'MISSING_HEAD', 'VERSION_METADATA_MISMATCH', 'PURGE_MISSING', 'PURGE_HASH_MISMATCH']);

/** Checks the key and the v2 envelope signature of one link (receipt or purge). */
async function checkSignature(kind, att, key, publicKeyCache, receipt = null) {
  const codes = [];
  if (!key) return ['KEY_UNKNOWN'];
  if (!keyUsableAt(key, att.signed_at_ms)) codes.push('KEY_REVOKED');
  let pub = publicKeyCache.get(key.key_id);
  if (pub === undefined) { try { pub = await importPublicKey(JSON.parse(key.public_key_jwk)); } catch { pub = null; } publicKeyCache.set(key.key_id, pub); }
  const envelope = kind === 'receipt' ? receiptEnvelope(att, receipt) : purgeEnvelope(att);
  if (!pub || att.alg !== ATTESTATION_ALG || !await verifyEnvelope(pub, envelope, att.signature_b64)) codes.push('SIGNATURE_INVALID');
  return codes;
}

/** Checks one receipt attestation link in isolation. `prevChain` is the chain_hash the previous link must have. */
async function checkLink(owner, att, receipt, key, versionRow, purged, prevChain, publicKeyCache) {
  const codes = [];
  if (!receipt) return ['RECEIPT_MISSING'];
  if (att.prev_hash !== prevChain) codes.push('CHAIN_BROKEN');
  if (!purged && await computeChainHash(receipt, att.prev_hash) !== att.chain_hash) codes.push('CHAIN_HASH_MISMATCH');
  codes.push(...await checkSignature('receipt', att, key, publicKeyCache, receipt));
  if (purged && receipt.actor !== 'purged') codes.push('CHAIN_HASH_MISMATCH');
  if (!purged) {
    if (!versionRow) codes.push('PAYLOAD_MISSING');
    else {
      let d = null; try { d = await payloadDigest(owner, versionRow.payload_json); } catch { /* malformed payload */ }
      if (d !== receipt.digest) codes.push('PAYLOAD_DIGEST_MISMATCH');
      if (versionRow.operation !== undefined && (versionRow.operation !== receipt.operation || versionRow.actor !== receipt.actor || versionRow.recorded_at_ms !== receipt.committed_at_ms)) codes.push('VERSION_METADATA_MISMATCH');
    }
  }
  return codes;
}

/** Checks one signed purge event: the purge row must hash to the signed chain hash. */
async function checkPurgeLink(att, purgeRow, key, prevChain, publicKeyCache) {
  const codes = [];
  if (!purgeRow) return ['PURGE_MISSING'];
  if (att.prev_hash !== prevChain) codes.push('CHAIN_BROKEN');
  if (await computePurgeChainHash(purgeRow, att.prev_hash) !== att.chain_hash
    || ['last_version', 'purged_by', 'purged_at_ms'].some(k => att[k] !== purgeRow[k])) codes.push('PURGE_HASH_MISMATCH');
  codes.push(...await checkSignature('purge', att, key, publicKeyCache));
  return codes;
}

export async function verifyCollectionChain(db, owner, collection) {
  identifier(owner); identifier(collection);
  const reads = (withPurges) => [
    ['SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? ORDER BY committed_at_ms,request_id', 1],
    ['SELECT * FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? ORDER BY seq', 1],
    ['SELECT fact_id,version,operation,actor,recorded_at_ms,payload_json FROM memory_versions WHERE owner_id=? AND collection_id=?', 1],
    ['SELECT id,version,deleted FROM memory_facts WHERE owner_id=? AND collection_id=?', 1],
    ['SELECT * FROM memory_attestation_keys WHERE owner_id=?', 0],
    ...(withPurges ? [['SELECT * FROM memory_purges WHERE owner_id=? AND collection_id=?', 1], ['SELECT * FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? ORDER BY seq', 1]] : []),
  ].map(([sql, withCollection]) => withCollection ? db.prepare(sql).bind(owner, collection) : db.prepare(sql).bind(owner));
  // One atomic batch = one snapshot. Older schemas without the purge tables fall back to a batch without them.
  let snapshot;
  try { snapshot = await db.batch(reads(true)); }
  catch (error) { if (!missingTable(error)) throw error; snapshot = await db.batch(reads(false)); }
  const [receipts, atts, versions, facts, keys, purges = [], purgeAtts = []] = snapshot.map(r => r?.results ?? []);
  const byReq = new Map(receipts.map(r => [r.request_id, r])), vMap = new Map(versions.map(v => [fv(v.fact_id, v.version), v]));
  const purgeRows = new Map(purges.map(p => [p.fact_id, p])), purgedFacts = new Set(purges.map(p => p.fact_id));
  const keyMap = new Map(keys.map(k => [k.key_id, k])), cache = new Map();
  const issues = [], links = [], attested = new Set(), okFV = new Set(), purgeAttested = new Set();
  const issue = (code, extra = {}) => issues.push({ code, ...extra });
  const ring = [...atts.map(a => ({ kind: 'receipt', att: a })), ...purgeAtts.map(a => ({ kind: 'purge', att: a }))].sort((a, b) => a.att.seq - b.att.seq);
  let expectedSeq = 1, prevChain = GENESIS_HASH, verified = 0, purgedCount = 0, tipSeq = 0, tipHash = GENESIS_HASH, seenSeq = null;
  for (const { kind, att } of ring) {
    if (att.seq === seenSeq) issue('CHAIN_GAP', { seq: att.seq, expected_seq: expectedSeq, reason: 'DUPLICATE_SEQ' });
    else if (att.seq !== expectedSeq) issue('CHAIN_GAP', { seq: att.seq, expected_seq: expectedSeq });
    seenSeq = att.seq;
    if (kind === 'purge') {
      purgeAttested.add(att.fact_id);
      const codes = await checkPurgeLink(att, purgeRows.get(att.fact_id) ?? null, keyMap.get(att.key_id), prevChain, cache);
      for (const code of codes) issue(code, { seq: att.seq, fact_id: att.fact_id });
      links.push({ seq: att.seq, kind: 'purge', request_id: null, fact_id: att.fact_id, version: att.last_version, status: codes.length ? 'tampered' : 'purge_event' });
    } else {
      const receipt = byReq.get(att.request_id) ?? null;
      attested.add(att.request_id);
      const purged = !!receipt && receipt.digest === 'purged' && purgedFacts.has(receipt.fact_id);
      const codes = await checkLink(owner, att, receipt, keyMap.get(att.key_id), receipt && vMap.get(fv(receipt.fact_id, receipt.version)), purged, prevChain, cache);
      for (const code of codes) issue(code, { seq: att.seq, request_id: att.request_id, ...(receipt ? { fact_id: receipt.fact_id, version: receipt.version } : {}) });
      const status = codes.length ? 'tampered' : purged ? 'purged_tombstone' : 'verified';
      links.push({ seq: att.seq, kind: 'receipt', request_id: att.request_id, fact_id: receipt?.fact_id ?? null, version: receipt?.version ?? null, status });
      if (!codes.length) { purged ? purgedCount++ : verified++; okFV.add(fv(receipt.fact_id, receipt.version)); }
    }
    expectedSeq = att.seq + 1; prevChain = att.chain_hash; tipSeq = att.seq; tipHash = att.chain_hash;
  }
  const unsigned = receipts.filter(r => !attested.has(r.request_id));
  for (const r of unsigned) {
    issue('UNSIGNED_RECEIPT', { request_id: r.request_id, fact_id: r.fact_id, version: r.version });
    // An unsigned receipt of a purged fact must still carry the canonical redaction markers.
    if (purgedFacts.has(r.fact_id) && (r.digest !== 'purged' || r.actor !== 'purged')) issue('CHAIN_HASH_MISMATCH', { request_id: r.request_id, fact_id: r.fact_id, version: r.version });
  }
  // A purge nobody signed proves nothing about who authorised it: it counts as unsigned, never as verified.
  const unsignedPurges = purges.filter(p => !purgeAttested.has(p.fact_id));
  for (const p of unsignedPurges) issue('UNSIGNED_PURGE', { fact_id: p.fact_id, version: p.last_version });
  const receiptFV = new Map(receipts.map(r => [fv(r.fact_id, r.version), r]));
  const maxVersion = new Map(), headIds = new Set(facts.map(f => f.id));
  for (const r of receipts) maxVersion.set(r.fact_id, Math.max(maxVersion.get(r.fact_id) ?? 0, r.version));
  // Heads and history must come from receipts: a row written around the ledger has no receipt behind it.
  for (const f of facts) {
    const r = receiptFV.get(fv(f.id, f.version));
    if (!r) { issue('UNATTESTED_HEAD', { fact_id: f.id, version: f.version }); continue; }
    if (f.version !== maxVersion.get(f.id)) issue('HEAD_VERSION_ROLLBACK', { fact_id: f.id, version: f.version, expected_version: maxVersion.get(f.id) });
    if (purgedFacts.has(f.id)) { if (f.deleted !== 1) issue('HEAD_STATE_MISMATCH', { fact_id: f.id, version: f.version }); }
    else if ((r.operation === 'delete') !== (f.deleted === 1)) issue('HEAD_STATE_MISMATCH', { fact_id: f.id, version: f.version });
  }
  for (const id of maxVersion.keys()) if (!headIds.has(id) && !purgedFacts.has(id)) issue('MISSING_HEAD', { fact_id: id, version: maxVersion.get(id) });
  for (const v of versions) if (!receiptFV.has(fv(v.fact_id, v.version))) issue('ORPHAN_VERSION', { fact_id: v.fact_id, version: v.version });
  const tampered = issues.some(i => CRITICAL.has(i.code));
  const unsignedCount = unsigned.length + unsignedPurges.length;
  const status = tampered ? 'tampered' : unsignedCount ? (verified + purgedCount ? 'partial' : 'unsigned') : 'verified';
  return { ok: status === 'verified', status, verified_count: verified, unsigned_count: unsignedCount, purged_count: purgedCount, tip_seq: tipSeq, tip_hash: tipHash, links, issues };
}

export async function verifyFactAttestation(db, owner, collection, factId, version, { requireLatestHead = true, includePayload = false } = {}) {
  identifier(owner); identifier(collection); identifier(factId);
  if (!Number.isSafeInteger(version) || version < 1) fail('INVALID_VERSION');
  const one = (sql, ...args) => db.prepare(sql).bind(...args).first();
  const purgeRow = await one('SELECT * FROM memory_purges WHERE owner_id=? AND collection_id=? AND fact_id=?', owner, collection, factId).catch(error => noPurgeTable(error)[0] ?? null);
  const purgeAtt = purgeRow ? await one('SELECT * FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? AND fact_id=?', owner, collection, factId).catch(error => noPurgeTable(error)[0] ?? null) : null;
  if (purgeRow) {
    // A purged fact is never a readable fact: report the tombstone, never `verified`.
    const key = purgeAtt && await one('SELECT * FROM memory_attestation_keys WHERE owner_id=? AND key_id=?', owner, purgeAtt.key_id);
    const codes = purgeAtt ? await checkSignature('purge', purgeAtt, key, new Map()) : [];
    if (purgeAtt && await computePurgeChainHash(purgeRow, purgeAtt.prev_hash) !== purgeAtt.chain_hash) codes.push('PURGE_HASH_MISMATCH');
    if (codes.length) return { status: 'tampered', reason: codes[0], reasons: codes, key_id: purgeAtt.key_id, seq: purgeAtt.seq, chain_hash: purgeAtt.chain_hash };
    return { status: 'purged', purged_tombstone: true, purge_attested: !!purgeAtt, ...(purgeAtt ? { key_id: purgeAtt.key_id, seq: purgeAtt.seq, chain_hash: purgeAtt.chain_hash } : {}) };
  }
  const receipt = await one('SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?', owner, collection, factId, version);
  if (!receipt) {
    const head = await one('SELECT version FROM memory_facts WHERE owner_id=? AND collection_id=? AND id=? AND version=?', owner, collection, factId, version);
    return head ? { status: 'tampered', reason: 'UNATTESTED_HEAD' } : { status: 'unsigned', reason: 'NO_RECEIPT' };
  }
  const att = await one('SELECT * FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? AND request_id=?', owner, collection, receipt.request_id);
  if (!att) return { status: 'unsigned', reason: 'UNSIGNED_RECEIPT' };
  let prevChain = GENESIS_HASH;
  if (att.seq > 1) {
    const prev = await one('SELECT chain_hash FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? AND seq=?', owner, collection, att.seq - 1)
      ?? await one('SELECT chain_hash FROM memory_purge_attestations WHERE owner_id=? AND collection_id=? AND seq=?', owner, collection, att.seq - 1).catch(error => noPurgeTable(error)[0] ?? null);
    if (!prev) return { status: 'tampered', reason: 'CHAIN_GAP', key_id: att.key_id, seq: att.seq, chain_hash: att.chain_hash };
    prevChain = prev.chain_hash;
  }
  const key = await one('SELECT * FROM memory_attestation_keys WHERE owner_id=? AND key_id=?', owner, att.key_id);
  const vrow = await one('SELECT operation,actor,recorded_at_ms,payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?', owner, collection, factId, version);
  const codes = await checkLink(owner, att, receipt, key, vrow, false, prevChain, new Map());
  if (requireLatestHead === true) {
    // H5: an authentic old version must never pass as the current head. Compare against the highest receipt, not just this one.
    if (vrow && (vrow.operation !== receipt.operation || vrow.actor !== receipt.actor || vrow.recorded_at_ms !== receipt.committed_at_ms) && !codes.includes('VERSION_METADATA_MISMATCH')) codes.push('VERSION_METADATA_MISMATCH');
    const max = await one('SELECT MAX(version) AS max_v FROM memory_receipts WHERE owner_id=? AND collection_id=? AND fact_id=?', owner, collection, factId);
    const head = await one('SELECT version FROM memory_facts WHERE owner_id=? AND collection_id=? AND id=?', owner, collection, factId);
    if (version !== max?.max_v || (head && head.version !== max?.max_v)) codes.push('HEAD_VERSION_ROLLBACK');
  }
  const base = { key_id: att.key_id, seq: att.seq, chain_hash: att.chain_hash };
  if (codes.length) return { status: 'tampered', reason: codes[0], reasons: codes, ...base };
  if (includePayload === true) return { status: 'verified', ...base, verified_payload: JSON.parse(vrow.payload_json), verified_meta: { actor: vrow.actor, recorded_at_utc: new Date(vrow.recorded_at_ms).toISOString() } };
  return { status: 'verified', ...base };
}
