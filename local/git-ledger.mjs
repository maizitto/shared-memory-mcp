/**
 * Git-backed team ledger: deterministic JSONL export/parse/diff and proposal-only sync for approved facts.
 * Local-only module (filesystem allowed); never imported by the public Worker.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { MemoryError, MAX_CONTENT, authorize, identifier, strict, currentRows, proposeFact } from '../src/memory/ledger.mjs';
import { LOCAL_PROPOSAL_TTL_MS } from './runtime.mjs';

export const GIT_LEDGER_FORMAT = 'shared-memory-git-ledger-v1';

const fail = code => { throw new MemoryError(code); };
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const LINK_TYPES = ['depends_on', 'supersedes', 'contradicts', 'scoped_to'];
const TIME_RE = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,9}))?)?(Z|[+-]\d\d:?\d\d)?)?$/;

function validText(value, max) {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0') && value.length <= max;
}
/** Ledger-consistent ISO 8601: a date or a zone-less date-time is UTC; impossible calendar values and offsets are refused. */
function canonicalTime(value) {
  const match = typeof value === 'string' ? TIME_RE.exec(value.trim()) : null;
  if (!match) fail('INVALID_GIT_LEDGER');
  const [, y, mo, d, h = '00', mi = '00', sec = '00', frac = '', zone = 'Z'] = match;
  const parts = [+y, +mo - 1, +d, +h, +mi, +sec];
  const check = new Date(Date.UTC(...parts));
  if (check.getUTCFullYear() !== parts[0] || check.getUTCMonth() !== parts[1] || check.getUTCDate() !== parts[2]
    || check.getUTCHours() !== parts[3] || check.getUTCMinutes() !== parts[4] || check.getUTCSeconds() !== parts[5]) fail('INVALID_GIT_LEDGER');
  let offsetMinutes = 0;
  if (zone !== 'Z') {
    const digits = zone.slice(1).replace(':', '');
    const hours = Number(digits.slice(0, 2)), minutes = Number(digits.slice(2, 4));
    if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) fail('INVALID_GIT_LEDGER');
    offsetMinutes = (zone[0] === '-' ? -1 : 1) * (hours * 60 + minutes);
  }
  const milliseconds = frac ? Number(frac.padEnd(3, '0').slice(0, 3)) : 0;
  return new Date(Date.UTC(...parts, milliseconds) - offsetMinutes * 60000).toISOString();
}

function normalizeLinks(links) {
  if (!Array.isArray(links) || links.length > 16) fail('INVALID_GIT_LEDGER');
  return links.map(link => {
    if (!isObject(link) || typeof link.target_id !== 'string' || !link.target_id || !LINK_TYPES.includes(link.type)) fail('INVALID_GIT_LEDGER');
    return { target_id: link.target_id, type: link.type };
  });
}
function normalizeWitnesses(witnesses) {
  if (!Array.isArray(witnesses) || witnesses.length > 8) fail('INVALID_GIT_LEDGER');
  return witnesses.map(witness => {
    if (!isObject(witness) || typeof witness.kind !== 'string' || !witness.kind) fail('INVALID_GIT_LEDGER');
    return JSON.parse(JSON.stringify(witness));
  });
}

/** Canonical, fixed-key-order fact derived from a fact view, row or parsed ledger object. */
function canonicalFact(input) {
  if (!isObject(input)) fail('INVALID_GIT_LEDGER');
  let src = input;
  if (typeof input.payload_json === 'string') {
    let payload;
    try { payload = JSON.parse(input.payload_json); } catch { fail('INVALID_GIT_LEDGER'); }
    if (!isObject(payload)) fail('INVALID_GIT_LEDGER');
    src = { ...payload, id: input.id, version: input.version };
  }
  if (typeof src.id !== 'string') fail('INVALID_GIT_LEDGER');
  let id;
  try { id = identifier(src.id); } catch { fail('INVALID_GIT_LEDGER'); }
  if (!Number.isSafeInteger(src.version) || src.version < 1) fail('INVALID_GIT_LEDGER');
  if (!validText(src.content, MAX_CONTENT)) fail('INVALID_GIT_LEDGER');
  if (!validText(src.source, 500)) fail('INVALID_GIT_LEDGER');
  const observedAt = canonicalTime(src.observed_at);
  const validFrom = canonicalTime(src.valid_from);
  const expires = src.expires_at === null || src.expires_at === undefined ? null : canonicalTime(src.expires_at);
  if (expires !== null && Date.parse(expires) <= Date.parse(validFrom)) fail('INVALID_GIT_LEDGER');
  const out = {
    id,
    version: src.version,
    content: src.content,
    source: src.source,
    observed_at: observedAt,
    valid_from: validFrom,
    expires_at: expires,
  };
  if (src.links !== undefined) out.links = normalizeLinks(src.links);
  if (src.witnesses !== undefined) out.witnesses = normalizeWitnesses(src.witnesses);
  return out;
}

export function serializeGitLedger(facts, args = {}) {
  strict(args, ['collection'], ['collection']);
  let collection;
  try { collection = identifier(args.collection); } catch { fail('INVALID_GIT_LEDGER'); }
  if (!Array.isArray(facts)) fail('INVALID_GIT_LEDGER');
  const seen = new Set();
  const normalized = facts.map(fact => {
    const out = canonicalFact(fact);
    if (seen.has(out.id)) fail('INVALID_GIT_LEDGER');
    seen.add(out.id);
    return out;
  }).sort((a, b) => cmp(a.id, b.id));
  const header = { format: GIT_LEDGER_FORMAT, collection, fact_count: normalized.length };
  return [JSON.stringify(header), ...normalized.map(fact => JSON.stringify(fact))].join('\n') + '\n';
}

function splitJsonl(jsonlText) {
  if (typeof jsonlText !== 'string' || !jsonlText.trim()) fail('INVALID_GIT_LEDGER');
  const lines = jsonlText.replace(/\r\n/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (!lines.length || lines.some(line => !line.trim())) fail('INVALID_GIT_LEDGER');
  return lines;
}

export function parseGitLedger(jsonlText) {
  const lines = splitJsonl(jsonlText);
  let header;
  try { header = JSON.parse(lines[0]); } catch { fail('INVALID_GIT_LEDGER'); }
  if (!isObject(header)) fail('INVALID_GIT_LEDGER');
  const headerKeys = Object.keys(header);
  if (headerKeys.some(k => !['format', 'collection', 'fact_count'].includes(k))) fail('INVALID_GIT_LEDGER');
  if (header.format !== GIT_LEDGER_FORMAT) fail('INVALID_GIT_LEDGER');
  let collection;
  try { collection = identifier(header.collection); } catch { fail('INVALID_GIT_LEDGER'); }
  if (!Number.isSafeInteger(header.fact_count) || header.fact_count < 0) fail('INVALID_GIT_LEDGER');
  const factLines = lines.slice(1);
  if (factLines.length !== header.fact_count) fail('INVALID_GIT_LEDGER');
  const required = ['id', 'version', 'content', 'source', 'observed_at', 'valid_from', 'expires_at'];
  const allowed = new Set([...required, 'links', 'witnesses']);
  const seen = new Set();
  const facts = [];
  for (const line of factLines) {
    let parsed;
    try { parsed = JSON.parse(line); } catch { fail('INVALID_GIT_LEDGER'); }
    if (!isObject(parsed)) fail('INVALID_GIT_LEDGER');
    const keys = Object.keys(parsed);
    if (required.some(k => !(k in parsed)) || keys.some(k => !allowed.has(k))) fail('INVALID_GIT_LEDGER');
    let fact;
    try { fact = canonicalFact(parsed); } catch (error) { if (error instanceof MemoryError) fail('INVALID_GIT_LEDGER'); throw error; }
    if (seen.has(fact.id)) fail('INVALID_GIT_LEDGER');
    seen.add(fact.id);
    facts.push(fact);
  }
  return { format: GIT_LEDGER_FORMAT, collection, facts };
}

async function approvedFacts(db, owner, collection) {
  // M06: compare against every non-deleted head, including expired or not-yet-valid facts. Filtering by
  // isCurrent() made an existing inactive head look new and produced expected_version=0 proposals.
  const rows = await currentRows(db, owner, collection);
  return rows.map(row => canonicalFact(row)).sort((a, b) => cmp(a.id, b.id));
}

/** Semantic content of a fact, independent of the local version number so identical re-imports stay unchanged. */
function semanticComparable(fact) {
  return JSON.stringify({
    content: fact.content,
    source: fact.source,
    observed_at: fact.observed_at,
    valid_from: fact.valid_from,
    expires_at: fact.expires_at,
    links: fact.links ?? [],
    witnesses: fact.witnesses ?? []
  });
}

function computeDiff(dbFacts, ledgerFacts) {
  const dbMap = new Map(dbFacts.map(f => [f.id, f]));
  const ledgerMap = new Map(ledgerFacts.map(f => [f.id, f]));
  const added = [], updated = [], removed = [], unchanged = [];
  for (const fact of ledgerFacts) {
    const local = dbMap.get(fact.id);
    if (!local) added.push(fact);
    else if (semanticComparable(local) !== semanticComparable(fact)) updated.push({ id: fact.id, db: local, ledger: fact });
    else unchanged.push(fact);
  }
  for (const fact of dbFacts) if (!ledgerMap.has(fact.id)) removed.push(fact);
  return { added, updated, removed, unchanged };
}

export async function exportCollectionToGitLedger(db, principal, args = {}) {
  strict(args, ['collection', 'filePath'], ['collection', 'filePath']);
  if (typeof args.filePath !== 'string' || !args.filePath.trim() || args.filePath.includes('\0')) fail('INVALID_ARGUMENTS');
  const [owner, collection] = authorize(principal, args.collection, 'memory:read');
  const facts = await approvedFacts(db, owner, collection);
  const text = serializeGitLedger(facts, { collection });
  await mkdir(dirname(args.filePath), { recursive: true });
  await writeFile(args.filePath, text, 'utf8');
  return { format: GIT_LEDGER_FORMAT, collection, fact_count: facts.length, file_path: args.filePath };
}

export async function diffGitLedgerWithDb(db, principal, args = {}) {
  strict(args, ['collection', 'jsonlText'], ['collection', 'jsonlText']);
  if (typeof args.jsonlText !== 'string') fail('INVALID_GIT_LEDGER');
  const [owner, collection] = authorize(principal, args.collection, 'memory:read');
  const parsed = parseGitLedger(args.jsonlText);
  if (parsed.collection !== collection) fail('INVALID_GIT_LEDGER');
  const dbFacts = await approvedFacts(db, owner, collection);
  return computeDiff(dbFacts, parsed.facts);
}

/**
 * Turn Git-ledger differences into pending proposals for owner review.
 * Never writes approved facts directly: every change goes through proposeFact.
 */
export async function proposeGitLedgerSync(db, principal, args = {}) {
  strict(args, ['collection', 'jsonlText'], ['collection', 'jsonlText']);
  if (typeof args.jsonlText !== 'string') fail('INVALID_GIT_LEDGER');
  const [owner, collection] = authorize(principal, args.collection, 'memory:write');
  const parsed = parseGitLedger(args.jsonlText);
  if (parsed.collection !== collection) fail('INVALID_GIT_LEDGER');
  const dbFacts = await approvedFacts(db, owner, collection);
  const diff = computeDiff(dbFacts, parsed.facts);
  const proposed = [];
  const proposePut = async (fact, expectedVersion, change) => {
    const result = await proposeFact(db, principal, {
      collection, fact_id: fact.id, operation: 'put', expected_version: expectedVersion,
      content: fact.content, source: fact.source, observed_at: fact.observed_at,
      valid_from: fact.valid_from, expires_at: fact.expires_at,
      ...(fact.links !== undefined && { links: fact.links }),
      ...(fact.witnesses !== undefined && { witnesses: fact.witnesses }),
    }, { proposalTtlMs: LOCAL_PROPOSAL_TTL_MS });
    proposed.push({
      change, fact_id: fact.id, operation: 'put', expected_version: expectedVersion,
      proposal_id: result.proposal_id, status: result.status, digest: result.digest,
    });
  };
  for (const fact of diff.added) await proposePut(fact, 0, 'added');
  for (const item of diff.updated) await proposePut(item.ledger, item.db.version, 'updated');
  for (const fact of diff.removed) {
    const result = await proposeFact(db, principal, {
      collection, fact_id: fact.id, operation: 'delete', expected_version: fact.version,
    }, { proposalTtlMs: LOCAL_PROPOSAL_TTL_MS });
    proposed.push({
      change: 'removed', fact_id: fact.id, operation: 'delete', expected_version: fact.version,
      proposal_id: result.proposal_id, status: result.status, digest: result.digest,
    });
  }
  return {
    collection,
    proposed,
    counts: { added: diff.added.length, updated: diff.updated.length, removed: diff.removed.length },
  };
}
