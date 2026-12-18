/** One error map for Studio: ledger/Ollama/HTTP failures -> status and a message that is safe to show (no stack, SQL or paths). */
import { MemoryError } from '../../src/memory/ledger.mjs';

const TABLE = {
  UNAUTHENTICATED: [403, 'Open the one-time link printed in your terminal.'],
  BOOT_TOKEN_USED: [403, 'Open the one-time link printed in your terminal.'],
  HOST_DENIED: [403, 'Request not allowed.'],
  ORIGIN_DENIED: [403, 'Request not allowed.'],
  CSRF_INVALID: [403, 'Request not allowed.'],
  FORBIDDEN: [403, 'This operation is not allowed.'],
  INVALID_INPUT: [400, 'Check the form values and try again.'],
  INVALID_ARGUMENTS: [400, 'Check the form values and try again.'],
  INVALID_IDENTIFIER: [400, 'IDs use 1 to 128 letters, digits and . _ : - and start with a letter or digit.'],
  INVALID_TIME: [400, 'Dates use YYYY-MM-DD or an ISO date-time such as 2026-12-01T09:00:00Z.'],
  INVALID_TEXT: [400, 'Text must be 1 to 8000 characters with no null bytes (the source up to 500).'],
  INVALID_VALIDITY: [400, 'The end of validity must be after its start.'],
  INVALID_LINKS: [400, 'Links must be a JSON array of {target_id, type} items with type depends_on, supersedes, contradicts or scoped_to.'],
  PASSPHRASE_REQUIRED: [409, 'Signing is locked for this session: the passphrase-protected local key was not unlocked. Restart from a terminal and enter the passphrase, or approve with shared-memory review; nothing was changed.'],
  SESSION_LOCKED: [409, 'Signing is locked for this session. Restart from a terminal and enter the key passphrase; nothing was changed.'],
  SESSION_EXPIRED: [409, 'The signing session expired. Restart from a terminal and enter the key passphrase; nothing was changed.'],
  PRESENCE_BUSY: [409, 'Another Studio approval is in progress. This request was not queued and nothing was changed. Reload the Inbox before trying again.'],
  PRESENCE_LOCKED: [409, 'Presence signing is blocked for this Studio session. Restart Studio to approve again. Nothing was changed.'],
  PRESENCE_CONFIGURATION_INVALID: [503, 'Studio presence signing is not configured correctly. Nothing was changed.'],
  PRESENCE_FLOW_UNSUPPORTED: [409, 'Presence signing is supported only for a single unedited approval; batch, edit, purge and other flows are refused. Nothing was changed.'],
  PRESENCE_OPTION_REQUIRED: [400, 'Presence signer options are missing. Nothing was changed.'],
  PRESENCE_BYPASS_NOT_ALLOWED: [400, 'Presence signing cannot be combined with a generic signer, session or passphrase. Nothing was changed.'],
  PRESENCE_UNSIGNED_NOT_ALLOWED: [400, 'Presence signing requires presence and cannot be combined with --unsigned. Nothing was changed.'],
  PRESENCE_EXPECTED_KEY_REQUIRED: [400, 'An expected public key is required for presence signing. Nothing was changed.'],
  PRESENCE_KEY_MISMATCH: [409, 'The expected presence public key does not match the registered owner key. Nothing was changed.'],
  PRESENCE_PROPOSAL_MISMATCH: [409, 'The proposal content or digest is inconsistent. Nothing was changed.'],
  PRESENCE_PROPOSAL_CHANGED: [409, 'The proposal changed during presence confirmation. Nothing was changed.'],
  PRESENCE_PAYLOAD_NOT_WELL_FORMED: [400, 'The proposal contains invalid Unicode. Nothing was changed.'],
  AUTH_EXPIRED: [409, 'Presence authorization expired or too little time remained to sign. Nothing was changed unless a committed receipt is reported as unsigned.'],
  USER_CANCELLED: [409, 'Presence confirmation was cancelled. Nothing was changed.'],
  PRESENCE_UNAVAILABLE: [503, 'Presence confirmation is unavailable. Nothing was changed.'],
  PRESENCE_SIGNER_UNAVAILABLE: [503, 'The presence helper is unavailable. Nothing was changed.'],
  PRESENCE_SIGNER_FAILED: [503, 'The presence helper failed. Nothing was changed.'],
  PRESENCE_SIGNER_TIMEOUT: [503, 'Presence confirmation timed out. Nothing was changed unless a committed receipt is reported as unsigned.'],
  PRESENCE_SIGNER_CANCELLED: [409, 'Presence confirmation was cancelled. Nothing was changed unless a committed receipt is reported as unsigned.'],
  PRESENCE_SIGNER_PROTOCOL_INVALID: [503, 'The presence helper returned an invalid protocol response. Nothing was changed unless a committed receipt is reported as unsigned.'],
  PRESENCE_SIGNER_FRAME_TOO_LARGE: [503, 'The presence helper response exceeded the frame limit. Nothing was changed unless a committed receipt is reported as unsigned.'],
  PRESENCE_SIGNER_SIGNATURE_INVALID: [409, 'The presence signature did not verify against the expected key. Nothing was signed.'],
  PRESENCE_SIGNER_DIGEST_MISMATCH: [409, 'The presence signature did not match the signed envelope digest. Nothing was signed.'],
  PRESENCE_SIGNER_CONFLICT: [409, 'The receipt chain changed during presence signing. The record is saved unsigned; no automatic retry was performed.'],
  PRESENCE_RECEIPT_MISMATCH: [409, 'The committed receipt does not match the approved proposal. The record is saved unsigned; no automatic retry was performed.'],
  PRESENCE_TIMESTAMP_INVALID: [409, 'The signing timestamp is invalid. Nothing was signed.'],
  INVALID_PASSPHRASE: [409, 'The passphrase did not unlock the local signing key. Nothing was changed; restart from a terminal and try again.'],
  KEY_MISSING: [409, 'No usable local signing key is available for this session. Fix the keystore or create a key; nothing was changed.'],
  KEY_UNKNOWN: [409, 'The local signing key is not registered for this owner. Nothing was changed.'],
  KEY_REVOKED: [409, 'The local signing key was revoked. Nothing was changed; restart with another key or create one.'],
  SIGNER_UNAVAILABLE: [503, 'The configured signer is unavailable. Nothing was changed.'],
  SIGNER_FAILED: [503, 'The configured signer failed. Nothing was changed.'],
  EXTERNAL_SIGNER_FAILED: [503, 'The external signer failed. Nothing was changed.'],
  SIGNATURE_INVALID: [409, 'The signer produced an invalid signature. Nothing was signed.'],
  SIGNING_FAILED_AFTER_COMMIT: [500, 'The change was saved, but its signature failed; the record is unsigned and is not a pending proposal. No automatic retry was performed.'],
  INVALID_COMMAND: [400, 'The change is not valid.'],
  INVALID_QUERY: [400, 'Search text must be 2 to 500 characters.'],
  INVALID_LIMIT: [400, 'The limit is not valid.'],
  INVALID_CURSOR: [400, 'This cursor does not belong to this collection or ledger. Start a new baseline.'],
  INVALID_SINCE: [400, 'Use a date such as 2026-12-01, a date-time, or an age such as 24h or 7d.'],
  INVALID_VERSION: [400, 'The version is not valid.'],
  INVALID_DIGEST: [400, 'The proposal digest is not valid.'],
  INVALID_BUDGET: [400, 'The budget is an integer from 200 to 32000 (estimated tokens).'],
  NOT_FOUND: [404, 'Not found.'],
  NOT_CURRENT: [404, 'Not found.'],
  METHOD_NOT_ALLOWED: [405, 'Method not allowed.'],
  UNSUPPORTED_MEDIA_TYPE: [415, 'Content type not supported.'],
  VERSION_CONFLICT: [409, 'The fact changed. Reload it and try again.'],
  DELETED_ID: [409, 'This ID was deleted and cannot be rewritten.'],
  CAPACITY_REACHED: [409, 'This collection reached its capacity limit.'],
  DIGEST_MISMATCH: [409, 'The proposal changed or is no longer available. Reload the inbox.'],
  APPROVAL_MISMATCH: [409, 'The proposal changed or is no longer available. Reload the inbox.'],
  PROPOSAL_UNAVAILABLE: [409, 'The proposal changed or is no longer available. Reload the inbox.'],
  PAYLOAD_TOO_LARGE: [413, 'The text is too large.'],
  OLLAMA_UNAVAILABLE: [503, 'Ollama is not available.'],
  OLLAMA_INVALID: [400, 'Ollama is not configured or its host is not valid.'],
  INTERNAL: [500, 'The operation did not finish. Nothing more is shown here.']
};

export class StudioError extends Error {
  constructor(code, { field, message } = {}) {
    super(code);
    this.code = code in TABLE ? code : 'INTERNAL';
    this.field = field;
    this.status = TABLE[this.code][0];
    this.safeMessage = message ?? TABLE[this.code][1];
  }
}

/** Anything thrown -> { code, status, message, field? }. Unknown errors become INTERNAL with no detail. */
export function describeError(error) {
  if (error instanceof StudioError) return { code: error.code, status: error.status, message: error.safeMessage, ...(error.field && { field: error.field }) };
  if (error instanceof MemoryError && error.code in TABLE) return { code: error.code, status: TABLE[error.code][0], message: TABLE[error.code][1] };
  return { code: 'INTERNAL', status: 500, message: TABLE.INTERNAL[1] };
}

export const failure = (error, field) => {
  const described = describeError(error);
  return { ok: false, ...described, ...(field && !described.field && { field }) };
};

export const messageFor = code => (TABLE[code] ?? TABLE.INTERNAL)[1];
export const statusFor = code => (TABLE[code] ?? TABLE.INTERNAL)[0];
