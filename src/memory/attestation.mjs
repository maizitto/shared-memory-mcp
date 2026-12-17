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
  const tip = await db.prepare('SELECT seq,chain_hash FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? ORDER BY seq DESC LIMIT 1').bind(owner, collection).first();
  const seq = (tip?.seq ?? 0) + 1, prevHash = tip?.chain_hash ?? GENESIS_HASH;
  const chainHash = await computeChainHash(receipt, prevHash);
  const signature = typeof args.signer === 'function' ? await args.signer(chainHash) : await signChainHash(args.private_jwk, chainHash);
  if (!await verifyChainHashSignature(JSON.parse(key.public_key_jwk), chainHash, signature)) fail('SIGNATURE_INVALID');
  try {
    await db.prepare(`INSERT INTO memory_receipt_attestations(owner_id,collection_id,request_id,seq,prev_hash,chain_hash,key_id,alg,signature_b64,signed_at_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(owner, collection, requestId, seq, prevHash, chainHash, keyId, ATTESTATION_ALG, signature, signedAt).run();
  } catch (error) { fail(String(error).includes('UNIQUE') || String(error).includes('PRIMARY') ? 'ATTESTATION_CONFLICT' : 'ATTESTATION_FAILED'); }
  return { seq, prev_hash: prevHash, chain_hash: chainHash, key_id: keyId, alg: ATTESTATION_ALG, signature_b64: signature, signed_at_ms: signedAt };
}

/** Installations without the retention schema have no purges. */
const noPurgeTable = error => { if (String(error).includes('no such table')) return []; throw error; };
const payloadDigest = (owner, payloadJson) => hash(JSON.stringify({ owner_id: owner, ...JSON.parse(payloadJson) }));
const fv = (fact, version) => `${fact}\u0000${version}`;
const CRITICAL = new Set(['CHAIN_GAP', 'CHAIN_BROKEN', 'CHAIN_HASH_MISMATCH', 'SIGNATURE_INVALID', 'KEY_UNKNOWN', 'KEY_REVOKED', 'PAYLOAD_DIGEST_MISMATCH',
  'PAYLOAD_MISSING', 'RECEIPT_MISSING', 'UNATTESTED_HEAD', 'HEAD_STATE_MISMATCH', 'ORPHAN_VERSION']);

/** Checks one attestation link in isolation. `prevChain` is the chain_hash the previous link must have. */
async function checkLink(owner, att, receipt, key, versionRow, purged, prevChain, publicKeyCache) {
  const codes = [];
  if (!receipt) return ['RECEIPT_MISSING'];
  if (att.prev_hash !== prevChain) codes.push('CHAIN_BROKEN');
  if (!purged && await computeChainHash(receipt, att.prev_hash) !== att.chain_hash) codes.push('CHAIN_HASH_MISMATCH');
  if (!key) codes.push('KEY_UNKNOWN');
  else {
    if (key.revoked_at_ms !== null && key.revoked_at_ms <= att.signed_at_ms) codes.push('KEY_REVOKED');
    let pub = publicKeyCache.get(key.key_id);
    if (pub === undefined) { try { pub = await importPublicKey(JSON.parse(key.public_key_jwk)); } catch { pub = null; } publicKeyCache.set(key.key_id, pub); }
    if (!pub || att.alg !== ATTESTATION_ALG || !await verifyChainHashSignature(pub, att.chain_hash, att.signature_b64)) codes.push('SIGNATURE_INVALID');
  }
  if (!purged) {
    if (!versionRow) codes.push('PAYLOAD_MISSING');
    else { let d = null; try { d = await payloadDigest(owner, versionRow.payload_json); } catch { /* malformed payload */ } if (d !== receipt.digest) codes.push('PAYLOAD_DIGEST_MISMATCH'); }
  }
  return codes;
}

export async function verifyCollectionChain(db, owner, collection) {
  identifier(owner); identifier(collection);
  const all = async (sql, ...args) => (await db.prepare(sql).bind(...args).all()).results ?? [];
  const [receipts, atts, versions, purges, facts, keys] = await Promise.all([
    all('SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? ORDER BY committed_at_ms,request_id', owner, collection),
    all('SELECT * FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? ORDER BY seq', owner, collection),
    all('SELECT fact_id,version,payload_json FROM memory_versions WHERE owner_id=? AND collection_id=?', owner, collection),
    all('SELECT fact_id FROM memory_purges WHERE owner_id=? AND collection_id=?', owner, collection).catch(noPurgeTable),
    all('SELECT id,version,deleted FROM memory_facts WHERE owner_id=? AND collection_id=?', owner, collection),
    all('SELECT * FROM memory_attestation_keys WHERE owner_id=?', owner),
  ]);
  const byReq = new Map(receipts.map(r => [r.request_id, r])), vMap = new Map(versions.map(v => [fv(v.fact_id, v.version), v]));
  const purgedFacts = new Set(purges.map(p => p.fact_id)), keyMap = new Map(keys.map(k => [k.key_id, k])), cache = new Map();
  const issues = [], links = [], attested = new Set(), okFV = new Set();
  const issue = (code, extra = {}) => issues.push({ code, ...extra });
  let expectedSeq = 1, prevChain = GENESIS_HASH, verified = 0, purgedCount = 0, tipSeq = 0, tipHash = GENESIS_HASH;
  for (const att of atts) {
    const receipt = byReq.get(att.request_id) ?? null;
    attested.add(att.request_id);
    if (att.seq !== expectedSeq) issue('CHAIN_GAP', { seq: att.seq, expected_seq: expectedSeq });
    const purged = !!receipt && receipt.digest === 'purged' && purgedFacts.has(receipt.fact_id);
    const codes = await checkLink(owner, att, receipt, keyMap.get(att.key_id), receipt && vMap.get(fv(receipt.fact_id, receipt.version)), purged, prevChain, cache);
    for (const code of codes) issue(code, { seq: att.seq, request_id: att.request_id, ...(receipt ? { fact_id: receipt.fact_id, version: receipt.version } : {}) });
    const status = codes.length ? 'tampered' : purged ? 'purged_tombstone' : 'verified';
    links.push({ seq: att.seq, request_id: att.request_id, fact_id: receipt?.fact_id ?? null, version: receipt?.version ?? null, status });
    if (!codes.length) { purged ? purgedCount++ : verified++; okFV.add(fv(receipt.fact_id, receipt.version)); }
    expectedSeq = att.seq + 1; prevChain = att.chain_hash; tipSeq = att.seq; tipHash = att.chain_hash;
  }
  const unsigned = receipts.filter(r => !attested.has(r.request_id));
  for (const r of unsigned) issue('UNSIGNED_RECEIPT', { request_id: r.request_id, fact_id: r.fact_id, version: r.version });
  const receiptFV = new Map(receipts.map(r => [fv(r.fact_id, r.version), r]));
  // Heads and history must come from receipts: a row written around the ledger has no receipt behind it.
  for (const f of facts) {
    const r = receiptFV.get(fv(f.id, f.version));
    if (!r) { issue('UNATTESTED_HEAD', { fact_id: f.id, version: f.version }); continue; }
    if (!purgedFacts.has(f.id) && (r.operation === 'delete') !== (f.deleted === 1)) issue('HEAD_STATE_MISMATCH', { fact_id: f.id, version: f.version });
  }
  for (const v of versions) if (!receiptFV.has(fv(v.fact_id, v.version))) issue('ORPHAN_VERSION', { fact_id: v.fact_id, version: v.version });
  const tampered = issues.some(i => CRITICAL.has(i.code));
  const status = tampered ? 'tampered' : unsigned.length ? (verified + purgedCount ? 'partial' : 'unsigned') : 'verified';
  return { ok: status === 'verified', status, verified_count: verified, unsigned_count: unsigned.length, purged_count: purgedCount, tip_seq: tipSeq, tip_hash: tipHash, links, issues };
}

export async function verifyFactAttestation(db, owner, collection, factId, version) {
  identifier(owner); identifier(collection); identifier(factId);
  if (!Number.isSafeInteger(version) || version < 1) fail('INVALID_VERSION');
  const one = (sql, ...args) => db.prepare(sql).bind(...args).first();
  const receipt = await one('SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?', owner, collection, factId, version);
  if (!receipt) {
    const head = await one('SELECT version FROM memory_facts WHERE owner_id=? AND collection_id=? AND id=? AND version=?', owner, collection, factId, version);
    return head ? { status: 'tampered', reason: 'UNATTESTED_HEAD' } : { status: 'unsigned', reason: 'NO_RECEIPT' };
  }
  const att = await one('SELECT * FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? AND request_id=?', owner, collection, receipt.request_id);
  if (!att) return { status: 'unsigned', reason: 'UNSIGNED_RECEIPT' };
  const purged = receipt.digest === 'purged' && !!await one('SELECT 1 FROM memory_purges WHERE owner_id=? AND collection_id=? AND fact_id=?', owner, collection, factId).catch(error => noPurgeTable(error)[0]);
  let prevChain = GENESIS_HASH;
  if (att.seq > 1) {
    const prev = await one('SELECT chain_hash FROM memory_receipt_attestations WHERE owner_id=? AND collection_id=? AND seq=?', owner, collection, att.seq - 1);
    if (!prev) return { status: 'tampered', reason: 'CHAIN_GAP', key_id: att.key_id, seq: att.seq, chain_hash: att.chain_hash };
    prevChain = prev.chain_hash;
  }
  const key = await one('SELECT * FROM memory_attestation_keys WHERE owner_id=? AND key_id=?', owner, att.key_id);
  const vrow = purged ? null : await one('SELECT payload_json FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?', owner, collection, factId, version);
  const codes = await checkLink(owner, att, receipt, key, vrow, purged, prevChain, new Map());
  const base = { key_id: att.key_id, seq: att.seq, chain_hash: att.chain_hash };
  if (codes.length) return { status: 'tampered', reason: codes[0], reasons: codes, ...base };
  return { status: 'verified', ...(purged ? { purged_tombstone: true } : {}), ...base };
}
