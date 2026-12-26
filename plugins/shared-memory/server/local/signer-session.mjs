/**
 * Session signer lifetime for local web surfaces (Studio/ui and review --web).
 * Applies only to unlocked file-backed signers: 10 minutes of inactivity (configurable 1..60) and a fixed
 * 60-minute absolute limit from unlock. Activity means an actual successful signature, never a GET or poll,
 * so reading the UI cannot extend the session. Explicit lock/timeout releases the signer reference and turns
 * any use into a locked error; key payloads/JS strings are not guaranteed to be zeroed by the language/runtime.
 * An injectable clock plus a real unref'd timer are used; callers check status lazily on each request too.
 * Node-only; never imported by the Worker or public bundle.
 */
import { MemoryError } from '../src/memory/ledger.mjs';

export const SESSION_IDLE_MINUTES_DEFAULT = 10;
export const SESSION_IDLE_MINUTES_MIN = 1;
export const SESSION_IDLE_MINUTES_MAX = 60;
export const SESSION_IDLE_MS = SESSION_IDLE_MINUTES_DEFAULT * 60 * 1000;
export const SESSION_ABSOLUTE_MS = 60 * 60 * 1000;
export const SESSION_LOCK_CODE = 'SESSION_LOCKED';
export const SESSION_EXPIRED_CODE = 'SESSION_EXPIRED';

const fail = code => { throw new MemoryError(code); };
const managedControllers = new WeakMap();

/** Parse/validate the operator-configured inactivity minutes (1..60). */
export function sessionIdleMinutes(value) {
  const number = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isSafeInteger(number) || number < SESSION_IDLE_MINUTES_MIN || number > SESSION_IDLE_MINUTES_MAX) fail('INVALID_ARGUMENTS');
  return number;
}

/** Controller for a file-backed signer unlocked in memory. Returns a stable wrapper plus lifecycle methods. */
export function createSignerSession({ signer, now = Date.now, inactivityMs = SESSION_IDLE_MS, absoluteMs = SESSION_ABSOLUTE_MS } = {}) {
  if (!signer || typeof signer.key_id !== 'string' || typeof signer.sign !== 'function') fail('SIGNER_UNAVAILABLE');
  if (typeof now !== 'function') fail('INVALID_ARGUMENTS');
  if (!Number.isFinite(inactivityMs) || inactivityMs <= 0 || inactivityMs > SESSION_ABSOLUTE_MS) fail('INVALID_ARGUMENTS');
  if (!Number.isFinite(absoluteMs) || absoluteMs <= 0) fail('INVALID_ARGUMENTS');
  let delegate = signer;
  let state = 'unlocked';
  let code = null;
  let reason = null;
  let timer = null;
  const unlockedAt = now();
  let lastActivityAt = unlockedAt;
  if (!Number.isFinite(unlockedAt)) fail('INVALID_ARGUMENTS');

  const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
  const lockInternal = (lockCode, lockReason) => {
    clearTimer();
    if (state === 'unlocked') { state = 'locked'; code = lockCode; reason = lockReason; }
    delegate = null;
  };
  const deadlines = () => ({ idle: lastActivityAt + inactivityMs, absolute: unlockedAt + absoluteMs });
  const expireCheck = () => {
    if (state !== 'unlocked') return true;
    const t = now();
    const { idle, absolute } = deadlines();
    if (t >= absolute) { lockInternal(SESSION_EXPIRED_CODE, 'absolute'); return true; }
    if (t >= idle) { lockInternal(SESSION_EXPIRED_CODE, 'inactivity'); return true; }
    return false;
  };
  const schedule = () => {
    clearTimer();
    if (state !== 'unlocked') return;
    const t = now(), { idle, absolute } = deadlines();
    const delay = Math.max(0, Math.min(idle, absolute) - t);
    if (!Number.isFinite(delay)) return;
    timer = setTimeout(() => {
      timer = null;
      if (state !== 'unlocked') return;
      if (expireCheck()) return;
      schedule();
    }, Math.min(delay, 2 ** 31 - 1));
    timer.unref?.();
  };
  const requireDelegate = () => {
    expireCheck();
    if (state !== 'unlocked' || !delegate) throw new MemoryError(code ?? SESSION_LOCK_CODE);
    return delegate;
  };
  const touch = () => {
    if (state !== 'unlocked') return;
    lastActivityAt = now();
    schedule();
  };
  const managed = {
    get key_id() { return requireDelegate().key_id; },
    get alg() { return requireDelegate().alg; },
    get encrypted() { return requireDelegate().encrypted === true; },
    get external() { return requireDelegate().external === true; },
    async sign(chainHash) {
      const active = requireDelegate();
      const signature = await active.sign(chainHash);
      touch();
      return signature;
    }
  };
  const status = () => {
    expireCheck();
    const { idle, absolute } = deadlines();
    return { status: state === 'unlocked' ? 'unlocked' : 'locked', code, reason, configured: true,
      unlocked_at_ms: unlockedAt, last_activity_at_ms: lastActivityAt, inactivity_deadline_ms: idle, absolute_deadline_ms: absolute };
  };
  const controller = {
    managed,
    status,
    current() { requireDelegate(); return managed; },
    assertActive() { requireDelegate(); return managed; },
    /** Explicit block: immediate, permanent for this object instance; no automatic re-unlock. */
    lock(lockReason = 'explicit') {
      if (state === 'unlocked') lockInternal(SESSION_LOCK_CODE, lockReason);
      else clearTimer();
      delegate = null;
      return status();
    },
    /** Release references on server close/SIGINT (best effort; no zeroization guarantee in JS). */
    dispose() {
      clearTimer();
      if (state === 'unlocked') { state = 'locked'; code = SESSION_LOCK_CODE; reason = 'closed'; }
      delegate = null;
      return status();
    }
  };
  // Stable link so surfaces given only the wrapper can recover its lifecycle controller.
  managedControllers.set(managed, controller);
  controller.current(); // validates the initial clock/deadline lazily
  schedule();
  return controller;
}

/** Controller associated with a managed signer wrapper, if any (used by surfaces given only a signer). */
export function sessionForSigner(signer) {
  return signer && typeof signer === 'object' ? managedControllers.get(signer) ?? null : null;
}
