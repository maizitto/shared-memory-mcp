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
  INVALID_REASON: [400, 'The reason must be 300 characters or fewer.'],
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
  TAMPERED_RECORD: [409, 'Strict mode withheld this record: its signed receipt could not be verified. Nothing is shown.'],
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
  EMBEDDINGS_UNAVAILABLE: [503, 'The built-in model is not available. Check it with: shared-memory embeddings status'],
  PREVIEW_PROVIDER_MISSING: [503, 'The claude command was not found. Install Claude Code and sign in, then try again.'],
  PREVIEW_TIMEOUT: [503, 'The model call took too long and was stopped.'],
  PREVIEW_CALL_LIMIT: [503, 'The preview reached its limit of model calls.'],
  PREVIEW_BAD_OUTPUT: [503, 'The model returned output in an unexpected shape.'],
  PREVIEW_PROVIDER_FAILED: [503, 'The model call failed. Check that the claude command is signed in and works.'],
  PREVIEW_BUSY: [409, 'A preview is already running. Wait for it to finish.'],
  PREVIEW_STRICT: [409, 'Effect preview is not available in strict attestation mode.'],
  PROPOSAL_EXPIRED: [409, 'The proposal expired.'],
  PROPOSAL_NOT_APPLICABLE: [409, 'The proposal cannot be applied to the current memory.'],
  PROPOSAL_ENDED: [409, 'The validity of the proposed note has already ended, so it would not change any answer.'],
  MEMORY_CHANGED: [409, 'The approved memory changed. Check again what would be sent.'],
  INTERNAL: [500, 'The operation did not finish. Nothing more is shown here.']
};

const TABLE_IT = {
  UNAUTHENTICATED: 'Apri il link monouso stampato nel terminale.',
  BOOT_TOKEN_USED: 'Apri il link monouso stampato nel terminale.',
  HOST_DENIED: 'Richiesta non consentita.',
  ORIGIN_DENIED: 'Richiesta non consentita.',
  CSRF_INVALID: 'Richiesta non consentita.',
  FORBIDDEN: 'Questa operazione non è consentita.',
  INVALID_INPUT: 'Controlla i valori del modulo e riprova.',
  INVALID_ARGUMENTS: 'Controlla i valori del modulo e riprova.',
  INVALID_IDENTIFIER: 'Gli ID usano da 1 a 128 lettere, cifre e . _ : - e iniziano con una lettera o una cifra.',
  INVALID_TIME: 'Le date usano AAAA-MM-GG oppure data e ora ISO come 2026-12-01T09:00:00Z.',
  INVALID_TEXT: 'Il testo deve avere da 1 a 8000 caratteri, senza byte nulli (la fonte fino a 500).',
  INVALID_REASON: 'Il motivo deve avere al massimo 300 caratteri.',
  INVALID_VALIDITY: 'La fine della validità deve essere successiva al suo inizio.',
  INVALID_LINKS: 'I collegamenti devono essere un array JSON di elementi {target_id, type} con type depends_on, supersedes, contradicts o scoped_to.',
  PASSPHRASE_REQUIRED: 'La firma è bloccata per questa sessione: la chiave locale protetta da passphrase non è stata sbloccata. Riavvia da un terminale e inserisci la passphrase, oppure approva con shared-memory review; nulla è stato modificato.',
  SESSION_LOCKED: 'La firma è bloccata per questa sessione. Riavvia da un terminale e inserisci la passphrase della chiave; nulla è stato modificato.',
  SESSION_EXPIRED: 'La sessione di firma è scaduta. Riavvia da un terminale e inserisci la passphrase della chiave; nulla è stato modificato.',
  PRESENCE_BUSY: 'Un\'altra approvazione di Studio è in corso. Questa richiesta non è stata messa in coda e nulla è stato modificato. Ricarica l\'Inbox prima di riprovare.',
  PRESENCE_LOCKED: 'La firma con presenza è bloccata per questa sessione di Studio. Riavvia Studio per approvare di nuovo. Nulla è stato modificato.',
  PRESENCE_CONFIGURATION_INVALID: 'La firma con presenza di Studio non è configurata correttamente. Nulla è stato modificato.',
  PRESENCE_FLOW_UNSUPPORTED: 'La firma con presenza è supportata solo per una singola approvazione senza modifiche; i flussi in blocco, di modifica, di cancellazione definitiva e altri sono rifiutati. Nulla è stato modificato.',
  PRESENCE_OPTION_REQUIRED: 'Mancano le opzioni del firmatario con presenza. Nulla è stato modificato.',
  PRESENCE_BYPASS_NOT_ALLOWED: 'La firma con presenza non può essere combinata con un firmatario generico, una sessione o una passphrase. Nulla è stato modificato.',
  PRESENCE_UNSIGNED_NOT_ALLOWED: 'La firma con presenza richiede la presenza e non può essere combinata con --unsigned. Nulla è stato modificato.',
  PRESENCE_EXPECTED_KEY_REQUIRED: 'Per la firma con presenza serve una chiave pubblica attesa. Nulla è stato modificato.',
  PRESENCE_KEY_MISMATCH: 'La chiave pubblica di presenza attesa non corrisponde alla chiave del proprietario registrata. Nulla è stato modificato.',
  PRESENCE_PROPOSAL_MISMATCH: 'Il contenuto o il digest della proposta non sono coerenti. Nulla è stato modificato.',
  PRESENCE_PROPOSAL_CHANGED: 'La proposta è cambiata durante la conferma di presenza. Nulla è stato modificato.',
  PRESENCE_PAYLOAD_NOT_WELL_FORMED: 'La proposta contiene Unicode non valido. Nulla è stato modificato.',
  AUTH_EXPIRED: 'L\'autorizzazione di presenza è scaduta o restava troppo poco tempo per firmare. Nulla è stato modificato, a meno che una ricevuta registrata sia indicata come non firmata.',
  USER_CANCELLED: 'La conferma di presenza è stata annullata. Nulla è stato modificato.',
  PRESENCE_UNAVAILABLE: 'La conferma di presenza non è disponibile. Nulla è stato modificato.',
  PRESENCE_SIGNER_UNAVAILABLE: 'L\'helper di presenza non è disponibile. Nulla è stato modificato.',
  PRESENCE_SIGNER_FAILED: 'L\'helper di presenza non è riuscito. Nulla è stato modificato.',
  PRESENCE_SIGNER_TIMEOUT: 'La conferma di presenza è scaduta per timeout. Nulla è stato modificato, a meno che una ricevuta registrata sia indicata come non firmata.',
  PRESENCE_SIGNER_CANCELLED: 'La conferma di presenza è stata annullata. Nulla è stato modificato, a meno che una ricevuta registrata sia indicata come non firmata.',
  PRESENCE_SIGNER_PROTOCOL_INVALID: 'L\'helper di presenza ha restituito una risposta di protocollo non valida. Nulla è stato modificato, a meno che una ricevuta registrata sia indicata come non firmata.',
  PRESENCE_SIGNER_FRAME_TOO_LARGE: 'La risposta dell\'helper di presenza ha superato il limite di dimensione del frame. Nulla è stato modificato, a meno che una ricevuta registrata sia indicata come non firmata.',
  PRESENCE_SIGNER_SIGNATURE_INVALID: 'La firma di presenza non è stata verificata rispetto alla chiave attesa. Nulla è stato firmato.',
  PRESENCE_SIGNER_DIGEST_MISMATCH: 'La firma di presenza non corrisponde al digest della busta firmata. Nulla è stato firmato.',
  PRESENCE_SIGNER_CONFLICT: 'La catena delle ricevute è cambiata durante la firma con presenza. Il record è salvato senza firma; non è stato eseguito alcun nuovo tentativo automatico.',
  PRESENCE_RECEIPT_MISMATCH: 'La ricevuta registrata non corrisponde alla proposta approvata. Il record è salvato senza firma; non è stato eseguito alcun nuovo tentativo automatico.',
  PRESENCE_TIMESTAMP_INVALID: 'Il timestamp di firma non è valido. Nulla è stato firmato.',
  INVALID_PASSPHRASE: 'La passphrase non ha sbloccato la chiave di firma locale. Nulla è stato modificato; riavvia da un terminale e riprova.',
  KEY_MISSING: 'Per questa sessione non è disponibile alcuna chiave di firma locale utilizzabile. Correggi il keystore o crea una chiave; nulla è stato modificato.',
  KEY_UNKNOWN: 'La chiave di firma locale non è registrata per questo proprietario. Nulla è stato modificato.',
  KEY_REVOKED: 'La chiave di firma locale è stata revocata. Nulla è stato modificato; riavvia con un\'altra chiave o creane una.',
  SIGNER_UNAVAILABLE: 'Il firmatario configurato non è disponibile. Nulla è stato modificato.',
  SIGNER_FAILED: 'Il firmatario configurato non è riuscito. Nulla è stato modificato.',
  EXTERNAL_SIGNER_FAILED: 'Il firmatario esterno non è riuscito. Nulla è stato modificato.',
  SIGNATURE_INVALID: 'Il firmatario ha prodotto una firma non valida. Nulla è stato firmato.',
  SIGNING_FAILED_AFTER_COMMIT: 'La modifica è stata salvata, ma la sua firma non è riuscita; il record non è firmato e non è una proposta in sospeso. Non è stato eseguito alcun nuovo tentativo automatico.',
  INVALID_COMMAND: 'La modifica non è valida.',
  INVALID_QUERY: 'Il testo di ricerca deve avere da 2 a 500 caratteri.',
  TAMPERED_RECORD: 'La modalità strict ha trattenuto questo record: la sua ricevuta firmata non ha potuto essere verificata. Non viene mostrato nulla.',
  INVALID_LIMIT: 'Il limite non è valido.',
  INVALID_CURSOR: 'Questo cursore non appartiene a questa collezione o a questo registro. Avvia una nuova base di partenza.',
  INVALID_SINCE: 'Usa una data come 2026-12-01, una data e ora, oppure un\'età come 24h o 7d.',
  INVALID_VERSION: 'La versione non è valida.',
  INVALID_DIGEST: 'Il digest della proposta non è valido.',
  INVALID_BUDGET: 'Il budget è un numero intero da 200 a 32000 (token stimati).',
  NOT_FOUND: 'Non trovato.',
  NOT_CURRENT: 'Non trovato.',
  METHOD_NOT_ALLOWED: 'Metodo non consentito.',
  UNSUPPORTED_MEDIA_TYPE: 'Tipo di contenuto non supportato.',
  VERSION_CONFLICT: 'Il fatto è cambiato. Ricaricalo e riprova.',
  DELETED_ID: 'Questo ID è stato eliminato e non può essere riscritto.',
  CAPACITY_REACHED: 'Questa collezione ha raggiunto il limite di capacità.',
  DIGEST_MISMATCH: 'La proposta è cambiata o non è più disponibile. Ricarica l\'inbox.',
  APPROVAL_MISMATCH: 'La proposta è cambiata o non è più disponibile. Ricarica l\'inbox.',
  PROPOSAL_UNAVAILABLE: 'La proposta è cambiata o non è più disponibile. Ricarica l\'inbox.',
  PAYLOAD_TOO_LARGE: 'Il testo è troppo grande.',
  OLLAMA_UNAVAILABLE: 'Ollama non è disponibile.',
  OLLAMA_INVALID: 'Ollama non è configurato oppure il suo host non è valido.',
  EMBEDDINGS_UNAVAILABLE: 'Il modello integrato non è disponibile. Controllalo con: shared-memory embeddings status',
  PREVIEW_PROVIDER_MISSING: 'Il comando claude non è stato trovato. Installa Claude Code, accedi e riprova.',
  PREVIEW_TIMEOUT: 'La chiamata al modello ha richiesto troppo tempo ed è stata interrotta.',
  PREVIEW_CALL_LIMIT: 'L\'anteprima ha raggiunto il limite di chiamate al modello.',
  PREVIEW_BAD_OUTPUT: 'Il modello ha restituito una risposta in una forma inattesa.',
  PREVIEW_PROVIDER_FAILED: 'La chiamata al modello non è riuscita. Controlla che il comando claude abbia effettuato l\'accesso e funzioni.',
  PREVIEW_BUSY: 'Un\'anteprima è già in corso. Attendi che finisca.',
  PREVIEW_STRICT: 'L\'anteprima dell\'effetto non è disponibile in modalità di attestazione strict.',
  PROPOSAL_EXPIRED: 'La proposta è scaduta.',
  PROPOSAL_NOT_APPLICABLE: 'La proposta non si può applicare alla memoria attuale.',
  PROPOSAL_ENDED: 'La validità della nota proposta è già terminata: non cambierebbe nessuna risposta.',
  MEMORY_CHANGED: 'La memoria approvata è cambiata. Ricontrolla che cosa verrebbe inviato.',
  INTERNAL: 'L\'operazione non è terminata. Qui non viene mostrato altro.'
};

const localized = (code, language) => (language === 'it' ? TABLE_IT : {})[code] ?? (TABLE[code] ?? TABLE.INTERNAL)[1];

export class StudioError extends Error {
  constructor(code, { field, message } = {}) {
    super(code);
    this.code = code in TABLE ? code : 'INTERNAL';
    this.field = field;
    this.status = TABLE[this.code][0];
    this.safeMessage = message ?? TABLE[this.code][1];
  }
}

/** Anything thrown -> { code, status, message, field? }. Unknown errors become INTERNAL with no detail. `language` ('it', English by default) only picks the fixed message; a custom StudioError message is kept as given. */
export function describeError(error, language = 'en') {
  if (error instanceof StudioError) return { code: error.code, status: error.status, message: error.safeMessage === TABLE[error.code][1] ? localized(error.code, language) : error.safeMessage, ...(error.field && { field: error.field }) };
  if (error instanceof MemoryError && error.code in TABLE) return { code: error.code, status: TABLE[error.code][0], message: localized(error.code, language) };
  return { code: 'INTERNAL', status: 500, message: localized('INTERNAL', language) };
}

/** An action result's message for an Italian page: the fixed table text in Italian, or { text, lang: 'en' } for a custom English-only message so the caller can mark its language. */
export function resultError(result, language = 'en') {
  const message = result?.message;
  if (language !== 'it' || typeof message !== 'string') return message;
  if (result.code in TABLE && message === TABLE[result.code][1]) return localized(result.code, 'it');
  return { text: message, lang: 'en' };
}

export const failure = (error, field) => {
  const described = describeError(error);
  return { ok: false, ...described, ...(field && !described.field && { field }) };
};

export const messageFor = (code, language = 'en') => localized(code in TABLE ? code : 'INTERNAL', language);
export const statusFor = code => (TABLE[code] ?? TABLE.INTERNAL)[0];
