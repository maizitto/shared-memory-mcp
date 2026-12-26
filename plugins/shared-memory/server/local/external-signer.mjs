/**
 * External signer bridge for ES256 receipt attestation (Touch ID / Secure Enclave helpers, hardware tokens, agents).
 * Local only. The private key never touches this repository's keystore: a descriptor file records which command to run,
 * and that command receives the 64-hex chain hash on stdin and prints the raw 64-byte IEEE P1363 ES256 signature as base64url.
 * Zero dependencies; the command runs with shell:false, so nothing is interpreted by a shell.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, chmodSync, writeFileSync, renameSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryError } from '../src/memory/ledger.mjs';
import { registerOwnerKey } from '../src/memory/attestation.mjs';
import { ownerPrincipal } from './runtime.mjs';

export const EXTERNAL_KEY_FORMAT = 'shared-memory-external-signer-v1';
const HEX64 = /^[0-9a-f]{64}$/;
const KEY_ID = /^k-[0-9a-f]{24}$/;
const fail = code => { throw new MemoryError(code); };
const ENV_ALLOW = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SSH_AUTH_SOCK',
  'SystemRoot', 'ComSpec', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA'];

/** M09: do not leak this process's secrets (passphrases, tokens, sync credentials) to the external signer. */
function minimalEnvironment() {
  const env = {};
  for (const key of ENV_ALLOW) if (typeof process.env[key] === 'string') env[key] = process.env[key];
  return env;
}
function assertPrivate(path) {
  if (process.platform === 'win32') return;
  let mode;
  try { mode = statSync(path).mode & 0o777; } catch { throw new MemoryError('INSECURE_KEYSTORE'); }
  if ((mode & 0o077) !== 0) throw new MemoryError('INSECURE_KEYSTORE');
}

function checkedCommand(command, args) {
  if (typeof command !== 'string' || !command.trim() || command.length > 1024 || command.includes('\0')) fail('INVALID_ARGUMENTS');
  if (!Array.isArray(args) || args.length > 64 || args.some(a => typeof a !== 'string' || a.length > 4096 || a.includes('\0'))) fail('INVALID_ARGUMENTS');
}

/** Raw P1363 ES256 signature: exactly 64 bytes as canonical unpadded base64url. */
function checkedSignature(output) {
  const text = String(output ?? '').trim();
  if (!/^[A-Za-z0-9_-]{86}$/.test(text)) fail('EXTERNAL_SIGNER_FAILED');
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.length !== 64 || bytes.toString('base64url') !== text) fail('EXTERNAL_SIGNER_FAILED');
  return text;
}

export function createCommandSigner({ key_id, command, args = [], timeoutMs = 15000 } = {}) {
  checkedCommand(command, args);
  if (!KEY_ID.test(String(key_id))) fail('INVALID_KEY_ID');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) fail('INVALID_ARGUMENTS');
  const sign = chainHash => new Promise((resolve, reject) => {
    if (typeof chainHash !== 'string' || !HEX64.test(chainHash)) return reject(new MemoryError('INVALID_ARGUMENTS'));
    let child;
    try {
      child = execFile(command, args, { shell: false, timeout: timeoutMs, maxBuffer: 4096, windowsHide: true, encoding: 'utf8', env: minimalEnvironment() }, (error, stdout) => {
        if (error) return reject(new MemoryError('EXTERNAL_SIGNER_FAILED'));
        try { resolve(checkedSignature(stdout)); } catch (e) { reject(e); }
      });
    } catch { return reject(new MemoryError('EXTERNAL_SIGNER_FAILED')); }
    child.stdin?.on('error', () => {});
    child.stdin?.end(chainHash);
  });
  return { key_id, alg: 'ES256', external: true, sign };
}

/** Register the public key and store a descriptor (never a private key) as <key_id>.json, mode 0600, in the keystore. */
export async function registerExternalSignerKey(db, { keysDir, key_id, public_jwk, label, provider = 'command', command, args = [], principal = ownerPrincipal(), setActive = false } = {}) {
  if (!keysDir || !KEY_ID.test(String(key_id)) || typeof provider !== 'string' || !provider || provider.length > 40) fail('INVALID_ARGUMENTS');
  checkedCommand(command, args);
  const created_at_ms = Date.now();
  mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  try { chmodSync(keysDir, 0o700); } catch { /* checked below */ }
  assertPrivate(keysDir);
  // Register first: a refused key or label must not leave a descriptor behind.
  await registerOwnerKey(db, principal, { key_id, public_jwk, label });
  const writePrivate = (target, value) => {
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
      try { chmodSync(tmp, 0o600); } catch { /* checked below */ }
      assertPrivate(tmp);
      renameSync(tmp, target);
      assertPrivate(target);
    } catch (error) {
      try { unlinkSync(tmp); } catch { /* already gone */ }
      throw error;
    }
  };
  const file = join(keysDir, `${key_id}.json`);
  const descriptor = { format: EXTERNAL_KEY_FORMAT, key_id, alg: 'ES256', label, created_at_ms, encrypted: false, external: true, provider, command, args, public_jwk };
  writePrivate(file, descriptor);
  const activePath = join(keysDir, 'active.json');
  let hadActive = null;
  try { hadActive = JSON.parse(readFileSync(activePath, 'utf8'))?.active_key_id ?? null; } catch { /* none yet */ }
  const active = setActive || !hadActive;
  if (active) writePrivate(activePath, { active_key_id: key_id });
  return { key_id, alg: 'ES256', label, created_at_ms, external: true, provider, active, public_jwk };
}
