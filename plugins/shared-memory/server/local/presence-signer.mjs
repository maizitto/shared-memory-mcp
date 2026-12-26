/**
 * JS bridge for the local presence signer protocol "shared-memory-presence-signer-v1" and opt-in integration
 * with single-proposal local approvals. The helper is injected by a trusted caller (never selected by MCP/web
 * input and with no CLI provisioning yet): one helper process per approval, authorize(P,D) before any DB mutation
 * and sign(R,E) after commit on the same process, at most one signature. No generic-signer/unsigned fallback.
 * Node-only; never imported by the Worker or public bundle.
 */
import { spawn } from 'node:child_process';
import { MemoryError, approveAndWrite, authorize, hash, identifier, normalizeCommand } from '../src/memory/ledger.mjs';
import {
  ATTESTATION_ALG, attachReceiptAttestation, canonicalReceiptInput, canonicalSignaturePayload, chainTip, computeChainHash,
  importPublicKey, keyRevocationState, keyUsableForAttestation, publicKeyFingerprint, receiptEnvelope,
  verifyChainHashSignature, verifyEnvelope, verifyFactAttestation
} from '../src/memory/attestation.mjs';
import { recordSigningFailure } from './signing-trace.mjs';

export const PRESENCE_SIGNER_FORMAT = 'shared-memory-presence-signer-v1';
export const PRESENCE_MAX_FRAME_BYTES = 256 * 1024;
export const PRESENCE_MAX_PROPOSAL_BYTES = 64 * 1024;
export const PRESENCE_MAX_RECEIPT_BYTES = 4 * 1024;
export const PRESENCE_MAX_ENVELOPE_BYTES = 4 * 1024;
export const PRESENCE_DEFAULT_TIMEOUT_MS = 120_000;
export const PRESENCE_DEFAULT_SIGN_TIMEOUT_MS = 15_000;
export const PRESENCE_MAX_TIMEOUT_MS = 600_000;
export const PRESENCE_COMMIT_MARGIN_MS = 1_000;

const HEX64 = /^[0-9a-f]{64}$/;
const KEY_ID = /^k-[0-9a-f]{24}$/;
const AUTH_ID = /^[0-9a-f]{32}$/;
const SIG_B64URL = /^[A-Za-z0-9_-]{86}$/;
const ENV_ALLOW = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SSH_AUTH_SOCK',
  'SystemRoot', 'ComSpec', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA'];
const PROTOCOL_ERROR_CODES = new Set([
  'INVALID_REQUEST', 'INPUT_TOO_LARGE', 'DIGEST_MISMATCH', 'RECEIPT_MISMATCH', 'CHAIN_HASH_MISMATCH',
  'ENVELOPE_MISMATCH', 'AUTH_EXPIRED', 'AUTH_REUSED', 'USER_CANCELLED', 'PRESENCE_UNAVAILABLE', 'SIGNING_FAILED'
]);
const fail = code => { throw new MemoryError(code); };
const isObj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const byteLength = text => Buffer.byteLength(text, 'utf8');
const safeTime = value => Number.isSafeInteger(value) && value >= 0;

export function minimalPresenceEnvironment(source = process.env) {
  const env = {};
  for (const key of ENV_ALLOW) if (typeof source?.[key] === 'string') env[key] = source[key];
  return env;
}

function checkedHelper(command, args) {
  if (typeof command !== 'string' || !command.trim() || command.length > 1024 || command.includes('\0')) fail('INVALID_ARGUMENTS');
  if (!Array.isArray(args) || args.length > 64 || args.some(value => typeof value !== 'string' || value.length > 4096 || value.includes('\0'))) fail('INVALID_ARGUMENTS');
}

function checkedSignature(signature) {
  if (typeof signature !== 'string' || !SIG_B64URL.test(signature)) fail('PRESENCE_SIGNER_SIGNATURE_INVALID');
  const bytes = Buffer.from(signature, 'base64url');
  if (bytes.length !== 64 || bytes.toString('base64url') !== signature) fail('PRESENCE_SIGNER_SIGNATURE_INVALID');
  return signature;
}

function checkedBudget(ms) {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > PRESENCE_MAX_TIMEOUT_MS) fail('INVALID_ARGUMENTS');
  return ms;
}

function checkProposalUnicode(payload) {
  if (!payload.isWellFormed()) fail('PRESENCE_PAYLOAD_NOT_WELL_FORMED');
  // JSON.stringify escapes lone surrogates, so checking the serialized string alone misses them.
  try {
    JSON.parse(payload, (key, value) => {
      if (!key.isWellFormed() || (typeof value === 'string' && !value.isWellFormed())) fail('PRESENCE_PAYLOAD_NOT_WELL_FORMED');
      return value;
    });
  } catch (error) {
    if (error instanceof MemoryError) throw error;
    fail('INVALID_REQUEST');
  }
}

function checkedAuthorization(message, prefix, fingerprint) {
  if (!isObj(message) || typeof message.authorization_id !== 'string' || !AUTH_ID.test(message.authorization_id)
    || message.digest_prefix !== prefix || !safeTime(message.expires_at_ms)
    || typeof message.key_fingerprint !== 'string' || !HEX64.test(message.key_fingerprint)) fail('PRESENCE_SIGNER_PROTOCOL_INVALID');
  if (message.key_fingerprint !== fingerprint) fail('PRESENCE_KEY_MISMATCH');
  const { authorization_id, digest_prefix, expires_at_ms, key_fingerprint } = message;
  return { authorization_id, digest_prefix, expires_at_ms, key_fingerprint };
}

function checkExpiry(expiresAt, now, reserve = 0) {
  const stamp = now();
  if (!safeTime(stamp) || expiresAt - stamp <= reserve) fail('AUTH_EXPIRED');
}

const monotonicClock = () => performance.now();
const checkSignal = signal => { if (signal?.aborted) fail('PRESENCE_SIGNER_CANCELLED'); };

/**
 * Low-level protocol client for one injected helper process. It enforces separate authorize and sign deadlines,
 * frame limits, one authorization/one signature per process, minimal environment, strict response validation,
 * cancellation/abort, and process kill/cleanup. Both the fingerprint and the signature must match `expectedPublicJwk`.
 */
export function createPresenceSigner({
  command, args = [], presenceTimeoutMs = PRESENCE_DEFAULT_TIMEOUT_MS, signTimeoutMs = PRESENCE_DEFAULT_SIGN_TIMEOUT_MS,
  env = process.env, spawnImpl = spawn, expectedPublicJwk, signal = null, now = Date.now, monotonicNow = monotonicClock,
  timeoutMs
} = {}) {
  checkedHelper(command, args);
  if (timeoutMs !== undefined) fail('INVALID_ARGUMENTS'); // The former combined timeout is not a phase budget.
  checkedBudget(presenceTimeoutMs);
  checkedBudget(signTimeoutMs);
  if (expectedPublicJwk == null) fail('PRESENCE_EXPECTED_KEY_REQUIRED');
  const publicJwk = checkedPublicJwk(expectedPublicJwk);
  if (typeof spawnImpl !== 'function') fail('INVALID_ARGUMENTS');
  if (typeof now !== 'function' || typeof monotonicNow !== 'function') fail('INVALID_ARGUMENTS');
  if (signal !== null && (typeof signal !== 'object' || typeof signal.addEventListener !== 'function')) fail('INVALID_ARGUMENTS');

  let child = null, pid = null, state = 'idle'; // idle -> authorized -> signed; or failed/cancelled
  let pending = null, buffer = Buffer.alloc(0), timeoutTimer = null, cleanupPromise = null;
  let deadline = null, terminalError = null, authorization = null;
  let abortListener = null;

  function clearPhase() {
    clearTimeout(timeoutTimer);
    timeoutTimer = deadline = null;
  }
  function checkPhase() {
    if (terminalError) throw terminalError;
    checkSignal(signal);
    if (deadline !== null && monotonicNow() >= deadline) fail('PRESENCE_SIGNER_TIMEOUT');
  }
  function startPhase(end) {
    deadline = end;
    checkPhase();
    timeoutTimer = setTimeout(() => failWith(new MemoryError('PRESENCE_SIGNER_TIMEOUT')), Math.ceil(end - monotonicNow()));
  }
  function removeAbort() {
    if (signal && abortListener) { try { signal.removeEventListener('abort', abortListener); } catch { /* ignore */ } abortListener = null; }
  }
  function rejectPending(error) {
    if (!pending) return;
    const current = pending; pending = null;
    current.reject(error);
  }
  function cleanupChild() {
    if (cleanupPromise) return cleanupPromise;
    const target = child;
    child = null;
    buffer = Buffer.alloc(0);
    authorization = null;
    cleanupPromise = new Promise(resolve => {
      if (!target || target.exitCode != null || target.signalCode != null) { resolve(); return; }
      let finished = false;
      let timer;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        target.off('close', finish);
        resolve();
      };
      target.once('close', finish);
      timer = setTimeout(() => {
        timer = setTimeout(finish, 650);
        try { target.kill('SIGKILL'); } catch { finish(); }
      }, 150);
      try { target.stdin?.end(); } catch { /* ignore */ }
      if (!finished) try { target.kill('SIGTERM'); } catch { finish(); }
    });
    return cleanupPromise;
  }
  function failWith(error) {
    if (!(error instanceof MemoryError)) error = new MemoryError('PRESENCE_SIGNER_FAILED');
    if (terminalError) return terminalError;
    terminalError = error;
    state = error.code === 'PRESENCE_SIGNER_CANCELLED' ? 'cancelled' : 'failed';
    clearPhase();
    removeAbort();
    rejectPending(error);
    void cleanupChild();
    return error;
  }
  function spawnChild() {
    if (child) return;
    try {
      child = spawnImpl(command, args, {
        shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: minimalPresenceEnvironment(env), windowsHide: true
      });
    } catch { failWith(new MemoryError('PRESENCE_SIGNER_UNAVAILABLE')); throw terminalError; }
    pid = child.pid ?? null;
    child.stdout?.on('data', chunk => onStdout(chunk));
    child.stdout?.on('error', () => { /* stream error handled by exit */ });
    child.stderr?.on('data', () => { /* discard helper stderr: never log potentially sensitive data */ });
    child.stderr?.on('error', () => {});
    child.stdin?.on('error', () => { if (pending) failWith(new MemoryError('PRESENCE_SIGNER_UNAVAILABLE')); });
    child.once('error', () => { if (child) failWith(new MemoryError('PRESENCE_SIGNER_UNAVAILABLE')); });
    child.once('close', (code, sig) => {
      if (!child || (state === 'verifying' && code === 0 && sig === null)) return;
      child = null;
      failWith(new MemoryError('PRESENCE_SIGNER_FAILED'));
    });
    if (signal) {
      abortListener = cancel;
      if (signal.aborted) { abortListener(); }
      else signal.addEventListener('abort', abortListener, { once: true });
    }
  }

  function responseObject(line, op) {
    let message;
    try { message = JSON.parse(line); } catch { fail('PRESENCE_SIGNER_PROTOCOL_INVALID'); }
    if (!isObj(message) || message.format !== PRESENCE_SIGNER_FORMAT || typeof message.ok !== 'boolean') fail('PRESENCE_SIGNER_PROTOCOL_INVALID');
    const keys = Object.keys(message);
    if (!message.ok) {
      if (keys.some(key => !['format', 'ok', 'code'].includes(key))) fail('PRESENCE_SIGNER_PROTOCOL_INVALID');
      if (typeof message.code !== 'string' || !PROTOCOL_ERROR_CODES.has(message.code)) fail('PRESENCE_SIGNER_PROTOCOL_INVALID');
      throw new MemoryError(message.code);
    }
    const allowed = op === 'authorize' ? ['format', 'ok', 'authorization_id', 'digest_prefix', 'expires_at_ms', 'key_fingerprint']
      : ['format', 'ok', 'signature', 'signature_digest'];
    if (keys.some(key => !allowed.includes(key))) fail('PRESENCE_SIGNER_PROTOCOL_INVALID');
    return message;
  }

  function onStdout(chunk) {
    if (state === 'failed' || state === 'cancelled' || state === 'signed') return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (!bytes.length) return;
    // Stdout is a byte stream, not a series of write() calls. With no pending
    // request even an unterminated byte is unsolicited; never carry it to sign().
    if (!pending) { failWith(new MemoryError('PRESENCE_SIGNER_PROTOCOL_INVALID')); return; }
    buffer = Buffer.concat([buffer, bytes]);
    const newline = buffer.indexOf(0x0a);
    if (newline < 0) {
      if (buffer.length > PRESENCE_MAX_FRAME_BYTES) failWith(new MemoryError('PRESENCE_SIGNER_FRAME_TOO_LARGE'));
      return;
    }
    let lineBuffer = buffer.subarray(0, newline);
    if (lineBuffer.at(-1) === 0x0d) lineBuffer = lineBuffer.subarray(0, lineBuffer.length - 1);
    const current = pending;
    try {
      if (lineBuffer.length > PRESENCE_MAX_FRAME_BYTES) fail('PRESENCE_SIGNER_FRAME_TOO_LARGE');
      if (!lineBuffer.length || newline + 1 !== buffer.length) fail('PRESENCE_SIGNER_PROTOCOL_INVALID');
      checkPhase();
      const message = responseObject(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(lineBuffer), current.op);
      const result = current.handle(message);
      pending = null;
      buffer = Buffer.alloc(0);
      if (current.op === 'authorize') clearPhase();
      else state = 'verifying';
      current.resolve(result);
    } catch (error) {
      failWith(error instanceof MemoryError ? error : new MemoryError('PRESENCE_SIGNER_PROTOCOL_INVALID'));
    }
  }

  function sendRequest(request, handle) {
    if (!child || !child.stdin || child.stdin.destroyed) return Promise.reject(new MemoryError('PRESENCE_SIGNER_UNAVAILABLE'));
    const line = JSON.stringify(request);
    if (byteLength(line) > PRESENCE_MAX_FRAME_BYTES) return Promise.reject(new MemoryError('INPUT_TOO_LARGE'));
    return new Promise((resolve, reject) => {
      const current = pending = { resolve, reject, handle, op: request.op };
      try {
        child.stdin.write(line + '\n', error => {
          if (error && pending === current) failWith(new MemoryError('PRESENCE_SIGNER_UNAVAILABLE'));
        });
      } catch { failWith(new MemoryError('PRESENCE_SIGNER_UNAVAILABLE')); }
    });
  }

  async function authorize(proposalPayload, proposalDigest) {
    if (terminalError) throw terminalError;
    if (state !== 'idle') fail('PRESENCE_SIGNER_PROTOCOL_INVALID');
    state = 'authorizing';
    try {
      checkSignal(signal);
      if (typeof proposalPayload !== 'string' || typeof proposalDigest !== 'string' || !HEX64.test(proposalDigest)) fail('INVALID_REQUEST');
      if (byteLength(proposalPayload) > PRESENCE_MAX_PROPOSAL_BYTES) fail('INPUT_TOO_LARGE');
      if (await hash(proposalPayload) !== proposalDigest) fail('DIGEST_MISMATCH');
      checkProposalUnicode(proposalPayload);
      const fingerprint = await publicKeyFingerprint(publicJwk);
      startPhase(monotonicNow() + presenceTimeoutMs);
      spawnChild();
      checkPhase();
      const prefix = proposalDigest.slice(0, 12);
      const result = await sendRequest({ format: PRESENCE_SIGNER_FORMAT, op: 'authorize', proposal_payload: proposalPayload, proposal_digest: proposalDigest },
        message => checkedAuthorization(message, prefix, fingerprint));
      checkPhase();
      checkExpiry(result.expires_at_ms, now);
      authorization = result;
      state = 'authorized';
      return { ...result };
    } catch (error) {
      const failure = failWith(error);
      await cleanupChild();
      throw failure;
    }
  }

  function assertAuthorizationActive() {
    checkPhase();
    if (state !== 'authorized') fail('PRESENCE_SIGNER_PROTOCOL_INVALID');
    if (!child || child.exitCode != null || child.signalCode != null) fail('PRESENCE_SIGNER_FAILED');
    checkExpiry(authorization.expires_at_ms, now);
  }

  async function sign(authorizationId, receiptInput, envelope, end = Infinity) {
    if (terminalError) throw terminalError;
    if (state === 'signing' || state === 'verifying' || state === 'signed') fail('AUTH_REUSED');
    try {
      assertAuthorizationActive();
      if (authorizationId !== authorization.authorization_id) fail('PRESENCE_SIGNER_PROTOCOL_INVALID');
      const expiresAt = authorization.expires_at_ms;
      state = 'signing';
      if (typeof receiptInput !== 'string' || typeof envelope !== 'string') fail('INVALID_REQUEST');
      if (byteLength(receiptInput) > PRESENCE_MAX_RECEIPT_BYTES || byteLength(envelope) > PRESENCE_MAX_ENVELOPE_BYTES) fail('INPUT_TOO_LARGE');
      startPhase(Math.min(end, monotonicNow() + signTimeoutMs));
      const expectedDigest = await hash(envelope);
      checkPhase();
      checkExpiry(expiresAt, now);
      const result = await sendRequest({ format: PRESENCE_SIGNER_FORMAT, op: 'sign', authorization_id: authorizationId, receipt_input: receiptInput, envelope }, message => {
        checkedSignature(message.signature);
        if (typeof message.signature_digest !== 'string' || !HEX64.test(message.signature_digest) || message.signature_digest !== expectedDigest) fail('PRESENCE_SIGNER_DIGEST_MISMATCH');
        checkExpiry(expiresAt, now);
        return { signature: message.signature, signature_digest: message.signature_digest };
      });
      checkPhase();
      const verified = await verifyChainHashSignature(publicJwk, result.signature_digest, result.signature).catch(() => false);
      checkPhase();
      if (!verified) fail('PRESENCE_SIGNER_SIGNATURE_INVALID');
      clearPhase();
      await cleanupChild();
      checkPhase();
      state = 'signed';
      removeAbort();
      return result;
    } catch (error) {
      const failure = failWith(error);
      await cleanupChild();
      throw failure;
    }
  }

  async function dispose() {
    cancel();
    await cleanupChild();
  }
  function cancel() {
    if (state !== 'signed') failWith(new MemoryError('PRESENCE_SIGNER_CANCELLED'));
  }
  return {
    authorize, assertAuthorizationActive, sign, cancel, dispose,
    signTimeoutMs, presenceTimeoutMs, now, monotonicNow, signal,
    get pid() { return child ? pid : null; },
    get state() { return state; }
  };
}

export function presenceProposalPayload(ownerId, command) {
  return JSON.stringify({ owner_id: ownerId, ...command });
}

/** Explicitly refuse presence-flow conflicts/unsupported fallback options before any mutation. */
export function validatePresenceApprovalOptions(options) {
  if (!isObj(options) || options.presence === undefined) fail('PRESENCE_OPTION_REQUIRED');
  if (options.unsigned === true) fail('PRESENCE_UNSIGNED_NOT_ALLOWED');
  if (options.signer !== undefined && options.signer !== null) fail('PRESENCE_BYPASS_NOT_ALLOWED');
  if (options.session !== undefined && options.session !== null) fail('PRESENCE_BYPASS_NOT_ALLOWED');
  if (options.passphrase !== undefined && options.passphrase !== null) fail('PRESENCE_BYPASS_NOT_ALLOWED');
  return options.presence;
}

function checkedPublicJwk(jwk) {
  if (!isObj(jwk) || Object.keys(jwk).some(key => !['kty', 'crv', 'x', 'y'].includes(key))) fail('PRESENCE_KEY_MISMATCH');
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') fail('PRESENCE_KEY_MISMATCH');
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}

async function checkedExpectedKey(expectedKey, owner) {
  if (!isObj(expectedKey) || typeof expectedKey.key_id !== 'string' || !KEY_ID.test(expectedKey.key_id) || !isObj(expectedKey.public_jwk)) fail('PRESENCE_EXPECTED_KEY_REQUIRED');
  if (expectedKey.owner_id !== undefined && expectedKey.owner_id !== owner) fail('PRESENCE_KEY_MISMATCH');
  const { key_id, fingerprint: claimed } = expectedKey;
  const jwk = checkedPublicJwk(expectedKey.public_jwk);
  try { await importPublicKey(jwk); } catch { fail('PRESENCE_KEY_MISMATCH'); }
  const fingerprint = await publicKeyFingerprint(jwk);
  if (`k-${fingerprint.slice(0, 24)}` !== key_id || (claimed !== undefined && fingerprint !== claimed)) fail('PRESENCE_KEY_MISMATCH');
  return { key_id, public_jwk: jwk, fingerprint };
}

async function validateRegisteredKey(db, owner, collection, expectedKey) {
  const key = await db.prepare('SELECT * FROM memory_attestation_keys WHERE owner_id=? AND key_id=?').bind(owner, expectedKey.key_id).first();
  if (!key) fail('KEY_UNKNOWN');
  if (key.alg !== ATTESTATION_ALG) fail('PRESENCE_KEY_MISMATCH');
  let rowJwk;
  try { rowJwk = JSON.parse(key.public_key_jwk); } catch { fail('PRESENCE_KEY_MISMATCH'); }
  if (['kty', 'crv', 'x', 'y'].some(field => rowJwk?.[field] !== expectedKey.public_jwk[field])) fail('PRESENCE_KEY_MISMATCH');
  if (key.revoked_at_ms !== null) fail('KEY_REVOKED');
  const revocation = await keyRevocationState(db, owner, expectedKey.key_id, collection);
  if (revocation.revocation) fail('KEY_REVOKED');
  return key;
}

async function proposeSnapshot(db, owner, collection, proposal) {
  identifier(proposal.id);
  if (typeof proposal.digest !== 'string' || !HEX64.test(proposal.digest)) fail('PRESENCE_PROPOSAL_MISMATCH');
  const row = await db.prepare('SELECT * FROM memory_proposals WHERE owner_id=? AND collection_id=? AND id=?').bind(owner, collection, proposal.id).first();
  if (!row) return null;
  if (row.status !== 'pending' || row.digest !== proposal.digest) return null;
  if (!Number.isSafeInteger(row.expires_at_ms) || row.expires_at_ms <= Date.now()) return null;
  let parsed, normalized;
  try { parsed = JSON.parse(row.payload_json); } catch { fail('PRESENCE_PROPOSAL_MISMATCH'); }
  try { normalized = normalizeCommand(parsed); } catch { fail('PRESENCE_PROPOSAL_MISMATCH'); }
  if (row.payload_json !== JSON.stringify(normalized)) fail('PRESENCE_PROPOSAL_MISMATCH');
  if (normalized.collection !== collection || row.collection_id !== collection || row.owner_id !== owner) fail('PRESENCE_PROPOSAL_MISMATCH');
  if (normalized.fact_id !== row.fact_id || normalized.operation !== row.operation || normalized.expected_version !== row.expected_version) fail('PRESENCE_PROPOSAL_MISMATCH');
  const payload = presenceProposalPayload(owner, normalized);
  const digest = await hash(payload);
  if (digest !== row.digest || digest !== proposal.digest) fail('PRESENCE_PROPOSAL_MISMATCH');
  const head = await db.prepare('SELECT version,deleted FROM memory_facts WHERE owner_id=? AND collection_id=? AND id=?').bind(owner, collection, row.fact_id).first();
  const headVersion = head?.version ?? 0;
  if (head?.deleted || (row.operation === 'delete' && !head) || row.expected_version !== headVersion) fail('VERSION_CONFLICT');
  return { row, payload, digest, normalized, snapshot: JSON.stringify({ id: row.id, owner_id: row.owner_id, collection_id: row.collection_id, request_id: row.request_id, digest: row.digest, payload_json: row.payload_json, fact_id: row.fact_id, operation: row.operation, expected_version: row.expected_version, expires_at_ms: row.expires_at_ms }) };
}

function markPresencePostCommitError(error, saved) {
  const failure = error instanceof MemoryError ? error : new MemoryError('PRESENCE_SIGNER_FAILED');
  failure.saved = { ...saved, unsigned: true };
  return failure;
}

async function attachPresenceReceipt({ db, owner, collection, receipt, proposal, expectedKey, sign, signal, now }) {
  const requestId = receipt.request_id;
  const failureSaved = { id: receipt.fact_id, collection, version: receipt.version };
  try {
    if (receipt.owner_id !== owner || receipt.collection_id !== collection || receipt.digest !== proposal.digest
      || receipt.fact_id !== proposal.fact_id || receipt.operation !== proposal.operation || receipt.version !== proposal.expected_version + 1) fail('PRESENCE_RECEIPT_MISMATCH');
    if (receipt.digest === 'purged' || receipt.actor === 'purged') fail('RECEIPT_PURGED');
    const version = await db.prepare('SELECT * FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?')
      .bind(owner, collection, receipt.fact_id, receipt.version).first();
    if (!version || version.operation !== receipt.operation || version.actor !== receipt.actor || version.recorded_at_ms !== receipt.committed_at_ms
      || version.payload_json !== proposal.payload_json) fail('PRESENCE_RECEIPT_MISMATCH');
    const key = await validateRegisteredKey(db, owner, collection, expectedKey);
    const stamp = typeof now === 'function' ? now() : now;
    if (!safeTime(stamp) || !safeTime(receipt.committed_at_ms) || stamp < receipt.committed_at_ms) fail('PRESENCE_TIMESTAMP_INVALID');
    if (!safeTime(key.created_at_ms) || stamp < key.created_at_ms) fail('KEY_NOT_YET_VALID');
    const tip = await chainTip(db, owner, collection);
    const seq = tip.seq + 1, prevHash = tip.chain_hash;
    const chainHash = await computeChainHash(receipt, prevHash);
    const R = canonicalReceiptInput(receipt, prevHash);
    const envelope = receiptEnvelope({ chain_hash: chainHash, prev_hash: prevHash, seq, key_id: expectedKey.key_id, alg: ATTESTATION_ALG, signed_at_ms: stamp }, receipt);
    const E = canonicalSignaturePayload(envelope);
    const expectedDigest = await hash(E);
    if (await hash(R) !== chainHash) fail('PRESENCE_SIGNER_SIGNATURE_INVALID');
    const revocation = await keyRevocationState(db, owner, expectedKey.key_id, collection);
    if (!keyUsableForAttestation(key, revocation.revocation, revocation.threshold,
      { seq, chain_hash: chainHash, signed_at_ms: stamp })) fail('KEY_REVOKED');
    const response = await sign(R, E);
    const signature = checkedSignature(response?.signature);
    if (response.signature_digest !== expectedDigest) fail('PRESENCE_SIGNER_DIGEST_MISMATCH');
    const verified = await verifyEnvelope(expectedKey.public_jwk, envelope, signature);
    const verifiedDigest = await verifyChainHashSignature(expectedKey.public_jwk, expectedDigest, signature);
    if (!verified || !verifiedDigest) fail('PRESENCE_SIGNER_SIGNATURE_INVALID');
    // Re-check key/receipt state after awaits before attaching; attach also re-checks key/revocation atomically.
    const keyAfter = await validateRegisteredKey(db, owner, collection, expectedKey);
    const receiptAfter = await db.prepare('SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND request_id=?').bind(owner, collection, requestId).first();
    if (!receiptAfter || receiptAfter.digest !== receipt.digest || receiptAfter.actor !== receipt.actor || receiptAfter.committed_at_ms !== receipt.committed_at_ms
      || receiptAfter.fact_id !== receipt.fact_id || receiptAfter.version !== receipt.version) fail('PRESENCE_SIGNER_CONFLICT');
    if (keyAfter.revoked_at_ms !== null) fail('KEY_REVOKED');
    checkSignal(signal);
    let attestation;
    let furnished = false;
    try {
      attestation = await attachReceiptAttestation(db, {
        owner_id: owner, collection_id: collection, request_id: requestId, key_id: expectedKey.key_id,
        signed_at_ms: stamp,
        signer: async digest => {
          checkSignal(signal);
          if (furnished || digest !== expectedDigest) fail('PRESENCE_SIGNER_CONFLICT');
          furnished = true;
          return signature;
        }
      });
    } catch (error) {
      if (error?.code === 'ALREADY_ATTESTED') {
        const existing = await verifyFactAttestation(db, owner, collection, receipt.fact_id, receipt.version, { requireLatestHead: false }).catch(() => null);
        if (existing?.status === 'verified') return { already_attested: true, attestation: existing };
      }
      throw error;
    }
    if (attestation.seq !== seq || attestation.chain_hash !== chainHash || attestation.signature_b64 !== signature) fail('PRESENCE_SIGNER_CONFLICT');
    return { already_attested: false, attestation };
  } catch (error) {
    const code = error instanceof MemoryError ? error.code : 'PRESENCE_SIGNER_FAILED';
    const normalized = error instanceof MemoryError ? error : new MemoryError('PRESENCE_SIGNER_FAILED');
    await recordSigningFailure(db, { owner_id: owner, collection_id: collection, kind: 'receipt', reference: requestId, reason_code: code }).catch(() => {});
    throw markPresencePostCommitError(normalized, failureSaved);
  }
}

// A custom in-process bridge is trusted code, but its result cannot outlive the caller's phase.
async function rawPhase(invoke, deadline, clock, signal) {
  const check = () => {
    checkSignal(signal);
    if (clock() >= deadline) fail('PRESENCE_SIGNER_TIMEOUT');
  };
  check();
  let timer, abort;
  const stop = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new MemoryError('PRESENCE_SIGNER_TIMEOUT')), Math.ceil(deadline - clock()));
    abort = () => reject(new MemoryError('PRESENCE_SIGNER_CANCELLED'));
    signal?.addEventListener('abort', abort, { once: true });
  });
  try {
    const result = await Promise.race([stop, Promise.resolve().then(() => { check(); return invoke(); })]);
    check();
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

/**
 * Opt-in internal single-proposal approval with the injected presence signer. There is no fallback to the generic
 * signer/keysDir/unsigned path. authorize(P,D) runs before approveAndWrite; cancellation/error before commit leaves
 * the pending proposal unchanged. After commit, sign(R,E) uses the same process and authorization once; helper
 * failure/revocation/concurrency records a local receipt signing failure trace and never retries automatically.
 */
export async function approveWithPresence(db, proposal, principal, options = {}) {
  validatePresenceApprovalOptions(options);
  const [owner, collection] = authorize(principal, proposal?.collection, 'memory:approve');
  const presenceOption = options.presence;
  const expectedKeyInput = options.expectedKey ?? (isObj(presenceOption) ? presenceOption.expectedKey : undefined);
  const expectedKey = await checkedExpectedKey(expectedKeyInput, owner);

  const rawBridge = isObj(presenceOption) && typeof presenceOption.authorize === 'function' && typeof presenceOption.sign === 'function';
  let bridge;
  if (rawBridge) bridge = presenceOption;
  else {
    if (!isObj(presenceOption)) fail('PRESENCE_OPTION_REQUIRED');
    const { expectedKey: _ignored, ...config } = presenceOption;
    bridge = createPresenceSigner({ ...config, expectedPublicJwk: expectedKey.public_jwk });
  }
  const disposeBridge = async () => {
    try {
      if (typeof bridge.dispose === 'function') await bridge.dispose();
      else if (typeof bridge.close === 'function') await bridge.close();
      else if (typeof bridge.cancel === 'function') bridge.cancel();
    } catch { try { bridge.cancel?.(); } catch { /* ignore */ } }
  };

  try {
    const presenceBudget = checkedBudget(bridge.presenceTimeoutMs ?? PRESENCE_DEFAULT_TIMEOUT_MS);
    const signBudget = checkedBudget(bridge.signTimeoutMs ?? PRESENCE_DEFAULT_SIGN_TIMEOUT_MS);
    const { now = Date.now, monotonicNow = monotonicClock, signal } = bridge;
    checkSignal(signal);
    await validateRegisteredKey(db, owner, collection, expectedKey);
    const first = await proposeSnapshot(db, owner, collection, proposal);
    if (!first) return 'skipped (expired, changed or already decided)';
    checkProposalUnicode(first.payload);
    checkSignal(signal);
    // Phase 1: authorize exactly the P/D that will be approved, before any DB mutation.
    const request = () => bridge.authorize(first.payload, first.digest);
    const auth = rawBridge ? await rawPhase(request, monotonicNow() + presenceBudget, monotonicNow, signal) : await request();
    const authorization = checkedAuthorization(auth, first.digest.slice(0, 12), expectedKey.fingerprint);
    checkExpiry(authorization.expires_at_ms, now);

    // Re-check after the presence await: key revocation or proposal changes must not commit.
    await validateRegisteredKey(db, owner, collection, expectedKey);
    const second = await proposeSnapshot(db, owner, collection, { id: first.row.id, digest: first.digest });
    if (!second || second.snapshot !== first.snapshot) fail('PRESENCE_PROPOSAL_CHANGED');

    checkSignal(signal);
    bridge.assertAuthorizationActive?.();
    checkExpiry(authorization.expires_at_ms, now, signBudget + PRESENCE_COMMIT_MARGIN_MS);
    const proposalId = first.row.id;
    const result = await approveAndWrite(db, principal, { collection, items: [{ proposal_id: proposalId, expected_digest: first.digest }] });
    const signDeadline = monotonicNow() + signBudget;
    if (!result.written.includes(proposalId)) {
      if (result.approved_not_written.includes(proposalId)) return 'approved but not written (the fact changed meanwhile; the assistant must propose again)';
      return 'skipped (expired, changed or already decided)';
    }
    const receipt = await db.prepare('SELECT * FROM memory_receipts WHERE owner_id=? AND collection_id=? AND proposal_id=?').bind(owner, collection, proposalId).first();
    if (!receipt) {
      const error = new MemoryError('PRESENCE_RECEIPT_MISSING');
      error.saved = { id: first.normalized.fact_id, collection, version: first.normalized.expected_version + 1, unsigned: true };
      throw error;
    }
    // Phase 2: sign the committed receipt with the same process/authorization; verify before attaching.
    const sign = async (R, E) => {
      checkSignal(signal);
      if (monotonicNow() >= signDeadline) fail('PRESENCE_SIGNER_TIMEOUT');
      checkExpiry(authorization.expires_at_ms, now);
      const requestSignature = () => bridge.sign(authorization.authorization_id, R, E, signDeadline);
      if (!rawBridge) return requestSignature();
      const signature = await rawPhase(requestSignature, signDeadline, monotonicNow, signal);
      checkExpiry(authorization.expires_at_ms, now);
      return signature;
    };
    await attachPresenceReceipt({ db, owner, collection, receipt,
      proposal: { ...first.normalized, payload_json: first.row.payload_json, digest: first.digest },
      expectedKey, sign, signal, now: options.now ?? Date.now });
    return 'saved';
  } finally {
    await disposeBridge();
  }
}
