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
