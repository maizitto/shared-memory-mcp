/**
 * Memory Studio read model: owner-side reads over the existing ledger APIs. No function here writes.
 * Text in every result is untrusted data (facts, sources, actors, imports): pages must escape it.
 * `principal` is an owner principal (see local/runtime.mjs) whose `collections` bound what can be read.
 */
import { statSync } from 'node:fs';
import { authorize, currentRows, isCurrent, factView, listFacts, getFact, getCollectionCapacity, identifier, MemoryError } from '../../src/memory/ledger.mjs';
import { getFactAsOf } from '../../src/memory/bitemporal.mjs';
import { getUsageReport } from '../usage.mjs';
import { findRelations, suggestForProposal, DEFAULT_STALE_DAYS, DEFAULT_EXPIRING_DAYS } from '../../src/memory/living.mjs';
import { getMemoryChanges, CHANGES_DEFAULT_LIMIT, CHANGES_MAX_LIMIT } from '../../src/memory/changes.mjs';
import { buildMemoryContext, parseBudget } from '../../src/memory/context.mjs';
import { searchFacts } from '../../src/memory/indexer.mjs';
import { exportCollection } from '../../src/memory/retention.mjs';
import { listPending, factHistory, sanitize } from '../review.mjs';
import { runDoctor, resolveSince } from '../living.mjs';
import { createLocalContext } from '../runtime.mjs';
import { parseMarkdown, toMarkdown } from '../markdown.mjs';
import { clientConfig, CLIENTS } from '../config.mjs';
import { instructionsText } from '../instructions.mjs';
import { validateOllamaHost } from '../ollama.mjs';
import { listLocalKeys, verifyLocalDatabase } from '../keys.mjs';
import { StudioError } from './errors.mjs';

export const CAPACITY = 200;
export const MAX_LIBRARY_LIST = 50;
/** M13: bound full-chain verification work in one Overview request; larger files get a deferred status. */
export const OVERVIEW_VERIFY_FACT_LIMIT = 2000;
const DEFAULT_COLLECTION_FIRST = (a, b) => a === 'shared' ? -1 : b === 'shared' ? 1 : a.localeCompare(b);

const ollamaOptions = o => ({ ollamaModel: o?.ollamaModel || undefined, ollamaHost: o?.ollamaHost, allowRemoteOllama: Boolean(o?.allowRemoteOllama), fetchImpl: o?.fetchImpl });
const ollamaConfigured = o => Boolean(o?.ollamaModel);

/** Integer query parameter in [min, max]; undefined/'' -> fallback. Anything else is INVALID_INPUT naming the field. */
export function intParam(raw, { name, fallback, min, max }) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const text = String(raw).trim();
  if (!/^\d{1,6}$/.test(text)) throw new StudioError('INVALID_INPUT', { field: name });
  const n = Number(text);
  if (n < min || n > max) throw new StudioError('INVALID_INPUT', { field: name });
  return n;
}

/** Collections the owner may read, sorted with "shared" first. A requested collection must be among them. */
export function selectCollections(principal, requested) {
  const all = [...principal.collections].sort(DEFAULT_COLLECTION_FIRST);
  if (requested === undefined || requested === null || requested === '') return all;
  identifier(requested);
  authorize(principal, requested, 'memory:read');
  return [requested];
}

const liveCurrent = async (db, owner, collection) => (await currentRows(db, owner, collection)).filter(row => isCurrent(row));

export async function collectionsModel(db, principal, options = {}) {
  const pending = await listPending(db, principal);
  const out = [];
  for (const name of selectCollections(principal, options.collection)) {
    const mine = pending.filter(p => p.collection === name);
    out.push({ name, facts: (await liveCurrent(db, principal.owner_id, name)).length, pending: mine.length, blocked: mine.filter(p => p.problem).length, capacity: await getCollectionCapacity(db, principal.owner_id, name) });
  }
  return out;
}

const hasAttestation = async db => Boolean(await db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='memory_attestation_keys'").first().catch(() => null));

export async function overviewModel(db, principal, options = {}) {
  const collections = await collectionsModel(db, principal, options);
  const reports = await runDoctor(db, principal, collections.map(c => c.name), { staleDays: DEFAULT_STALE_DAYS, expiringDays: DEFAULT_EXPIRING_DAYS, ...(options.relationLimits && { relationLimits: options.relationLimits }) });
  const summaryKeys = [...new Set(reports.flatMap(r => Object.keys(r.summary ?? {})))];
  const health = Object.fromEntries(summaryKeys.map(key => [key, reports.reduce((sum, r) => sum + (r.summary?.[key] ?? 0), 0)]));
  const totals = { facts: collections.reduce((n, c) => n + c.facts, 0), pending: collections.reduce((n, c) => n + c.pending, 0), blocked: collections.reduce((n, c) => n + c.blocked, 0), capacity: collections.reduce((n, c) => n + c.capacity, 0) };
  let bytes = null;
  if (db.path && db.path !== ':memory:') try { bytes = statSync(db.path).size; } catch { /* file vanished */ }
  const last = await db.prepare('SELECT MAX(committed_at_ms) AS at FROM memory_receipts WHERE owner_id=?').bind(principal.owner_id).first();
  // Ledger integrity (signed receipt chain). Null when this file predates attestation or verification cannot run.
  let trust = null;
  const verifyLimit = Number.isSafeInteger(options.verifyLimit) && options.verifyLimit >= 0 ? options.verifyLimit : OVERVIEW_VERIFY_FACT_LIMIT;
  if (await hasAttestation(db)) {
    if (totals.facts > verifyLimit) {
      trust = { ok: false, status: 'deferred', reason: 'OVERVIEW_FACT_LIMIT', limit: verifyLimit, total_facts: totals.facts };
    } else {
      try { trust = await verifyLocalDatabase(db, { collections: collections.map(c => c.name), owner: principal.owner_id }); } catch { trust = null; }
    }
  }
  return { database: db.path ?? ':memory:', bytes, node: process.version, collections, totals, trust,
    pending: totals.pending, healthPartial: reports.some(r => r.partial === true),
    healthSummary: { ...health, findings: Object.values(health).reduce((a, b) => a + b, 0) },
    recentHint: { last_write_utc: last?.at ? new Date(last.at).toISOString() : null } };
}

/** Lexical or hybrid (when Ollama is configured) search; browse without a query. Ollama trouble degrades to lexical. */
export async function libraryList(db, principal, { collection, query, mode, limit = MAX_LIBRARY_LIST, ollama } = {}) {
  const cols = selectCollections(principal, collection);
  const text = typeof query === 'string' ? query.trim() : '';
  const configured = ollamaConfigured(ollama);
  const modes = configured ? ['lexical', 'hybrid'] : ['lexical'];
  if (mode !== undefined && mode !== '' && !['lexical', 'hybrid'].includes(mode)) throw new StudioError('INVALID_INPUT', { field: 'mode' });
  const chosen = mode && modes.includes(mode) ? mode : configured ? 'hybrid' : 'lexical';
  if (!text) {
    const facts = [];
    let hasMore = false;
    for (const col of cols) {
      const res = await listFacts(db, principal, { collection: col, limit: Math.min(limit, MAX_LIBRARY_LIST) });
      facts.push(...res.facts);
      hasMore ||= res.has_more;
    }
    return { facts, degraded: false, has_more: hasMore, modes, mode: chosen, query: '' };
  }
  if (text.length < 2 || text.length > 500) throw new StudioError('INVALID_QUERY', { field: 'q' });
  let degraded = false, base;
  try { base = createLocalContext(db, { collections: cols, ...ollamaOptions(chosen === 'hybrid' ? ollama : undefined) }); }
  catch { degraded = true; base = createLocalContext(db, { collections: cols }); }
  const hits = [];
  for (const col of cols) {
    const res = await searchFacts(db, principal, { collection: col, query: text, mode: base.embedding?.fingerprint ? chosen : 'lexical', limit: 10 }, base);
    if (res.degraded) degraded = true;
    res.candidates.forEach((fact, rank) => hits.push({ fact, rank, exact: fact.retrieval?.channels?.includes('exact_id') }));
  }
  hits.sort((a, b) => Number(b.exact) - Number(a.exact) || a.rank - b.rank);
  const facts = [];
  for (const { fact: candidate } of hits) {
    // An Ollama call can outlive a correction or purge: only the canonical current version is shown.
    let fact;
    try { fact = await getFact(db, principal, { collection: candidate.collection, id: candidate.id }); }
    catch (error) { if (['NOT_FOUND', 'NOT_CURRENT'].includes(error.code)) continue; throw error; }
    if (fact.version !== candidate.version) continue;
    facts.push({ ...fact, channels: candidate.retrieval?.channels ?? [] });
    if (facts.length === 10) break;
  }
  return { facts, degraded, has_more: false, modes, mode: chosen, query: text };
}

/**
 * One fact with its full history. A logically deleted fact is a tombstone: no text and no source in any version
 * (the ledger keeps old payloads for audit; the Studio never shows them). A purged or unknown ID is NOT_FOUND.
 */
export async function factDetail(db, principal, { collection, id, valid_at, recorded_at } = {}) {
  const [owner, col] = authorize(principal, collection, 'memory:read');
  identifier(id);
  let history;
  try { history = await factHistory(db, { collection: col, fact_id: id }, principal); }
  catch (error) { if (error instanceof MemoryError && error.code === 'NOT_FOUND') throw new StudioError('NOT_FOUND'); throw error; }
  const deleted = history.deleted;
  const versions = history.versions.map(v => deleted
    ? { version: v.version, operation: v.operation, actor: v.actor, recorded_at_utc: v.recorded_at_utc, content: null, source: null, observed_at: null, valid_from: null, expires_at: null }
    : v);
  const wantsAsOf = typeof valid_at === 'string' && valid_at.trim() !== '';
  const asOfRequest = { valid_at: wantsAsOf ? valid_at.trim() : null, recorded_at: typeof recorded_at === 'string' && recorded_at.trim() !== '' ? recorded_at.trim() : null };
  if (deleted) return { fact: null, state: 'deleted', id, collection: col, current_version: history.current_version, history: versions, relations: { duplicates: [], conflicts: [] },
    links: [], witnesses: [], asOf: wantsAsOf ? { ...asOfRequest, fact: null, error: 'NOT_FOUND' } : null };
  const rows = await currentRows(db, owner, col);
  const head = rows.find(row => row.id === id);
  if (!head) throw new StudioError('NOT_FOUND');
  const current = rows.filter(row => isCurrent(row));
  const all = findRelations(current), mine = item => item.a.id === id || item.b.id === id;
  const view = factView(head);
  // Bitemporal time-travel: read-only; a request that matches no version is a clean state, never an error page.
  let asOf = null;
  if (wantsAsOf) {
    asOf = { ...asOfRequest, fact: null, error: null };
    try { asOf.fact = await getFactAsOf(db, principal, { collection: col, id, valid_at: asOfRequest.valid_at, ...(asOfRequest.recorded_at && { recorded_at: asOfRequest.recorded_at }) }); }
    catch (error) { if (error instanceof MemoryError && ['NOT_FOUND', 'NOT_CURRENT', 'INVALID_TIME'].includes(error.code)) asOf.error = error.code; else throw error; }
  }
  return { fact: view, state: isCurrent(head) ? 'current' : 'inactive', id, collection: col, current_version: history.current_version, history: versions,
    relations: { duplicates: all.duplicates.filter(mine), conflicts: all.conflicts.filter(mine) },
    links: view.links ?? [], witnesses: view.witnesses ?? [], asOf };
}

export async function inboxModel(db, principal, { collection } = {}) {
  const cols = selectCollections(principal, collection);
  const scoped = { ...principal, collections: cols };
  const pending = await listPending(db, scoped);
  const cache = new Map();
  const items = [];
  for (const p of pending) {
    if (!cache.has(p.collection)) cache.set(p.collection, await liveCurrent(db, principal.owner_id, p.collection));
    items.push({ ...p, suggestions: p.problem ? null : suggestForProposal(p.command, cache.get(p.collection)) });
  }
  return { items, collections: cols };
}

export async function healthModel(db, principal, { collection, staleDays, expiringDays } = {}) {
  const stale = intParam(staleDays, { name: 'stale_days', fallback: DEFAULT_STALE_DAYS, min: 1, max: 3650 });
  const expiring = intParam(expiringDays, { name: 'expiring_days', fallback: DEFAULT_EXPIRING_DAYS, min: 1, max: 3650 });
  const cols = selectCollections(principal, collection);
  const reports = await runDoctor(db, principal, cols, { staleDays: stale, expiringDays: expiring });
  // Local usage telemetry (never synced). A database without the usage table simply has no usage section.
  for (const report of reports) {
    try {
      const rows = await liveCurrent(db, principal.owner_id, report.collection);
      report.usage = await getUsageReport(db, { owner_id: principal.owner_id, collection_id: report.collection, currentRows: rows });
    } catch { report.usage = null; }
  }
  const attestationReports = reports.map(r => r.attestation).filter(Boolean);
  const attestation = attestationReports.length ? {
    mode: attestationReports[0].mode,
    unavailable: attestationReports.some(a => a.unavailable === true),
    unsigned_count: attestationReports.reduce((n, a) => n + Number(a.unsigned_count ?? 0), 0),
    signed_count: attestationReports.reduce((n, a) => n + Number(a.signed_count ?? 0), 0),
    receipt_count: attestationReports.reduce((n, a) => n + Number(a.receipt_count ?? 0), 0),
    unsigned_observed_failure_count: attestationReports.reduce((n, a) => n + Number(a.unsigned_observed_failure_count ?? 0), 0),
    unsigned_voluntary_count: attestationReports.reduce((n, a) => n + Number(a.unsigned_voluntary_count ?? 0), 0),
    unsigned_legacy_unknown_count: attestationReports.reduce((n, a) => n + Number(a.unsigned_legacy_unknown_count ?? 0), 0)
  } : null;
  return { reports, collections: cols, stale_days: stale, expiring_days: expiring, read_only: true, attestation,
    note: 'Lexical hints only: paraphrases and other languages are not compared. Nothing was changed; the owner decides.' };
}

/** Line diff by longest common subsequence. Pure, dependency-free, bounded (returns null beyond the cap). */
export function lineDiff(previous, current, { maxLines = 400 } = {}) {
  const a = String(previous ?? '').split('\n'), b = String(current ?? '').split('\n');
  if (a.length > maxLines || b.length > maxLines) return null;
  const table = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ type: 'same', text: a[i] }); i++; j++; }
    else if (table[i + 1][j] >= table[i][j + 1]) out.push({ type: 'del', text: a[i++] });
    else out.push({ type: 'add', text: b[j++] });
  }
  while (i < a.length) out.push({ type: 'del', text: a[i++] });
  while (j < b.length) out.push({ type: 'add', text: b[j++] });
  return out;
}

/** Feed of changes (not an audit log). Updated entries carry a diff against the previous version; tombstones never carry text. */
export async function activityModel(db, principal, { collection, cursor, since, limit } = {}) {
  const [col] = selectCollections(principal, collection || principal.collections[0]);
  const lim = intParam(limit, { name: 'limit', fallback: CHANGES_DEFAULT_LIMIT, min: 1, max: CHANGES_MAX_LIMIT });
  const hasCursor = typeof cursor === 'string' && cursor.trim() !== '', hasSince = typeof since === 'string' && since.trim() !== '';
  if (hasCursor && hasSince) throw new StudioError('INVALID_ARGUMENTS');
  const args = { collection: col, limit: lim, ...(hasCursor && { cursor: cursor.trim() }), ...(hasSince && { since: resolveSince(since) }) };
  const result = await getMemoryChanges(db, principal, args);
  const changes = [];
  for (const change of result.changes) {
    if (change.change === 'updated' && change.version > 1) {
      const row = await db.prepare('SELECT payload_json, operation FROM memory_versions WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?').bind(principal.owner_id, col, change.id, change.version - 1).first();
      const previous = row && row.operation === 'put' ? JSON.parse(row.payload_json).content : null;
      changes.push({ ...change, diff: previous === null ? null : lineDiff(previous, change.content) });
    } else changes.push(change);
  }
  return { ...result, changes, collection: col, limit: lim };
}

/** Context block exactly as an assistant would receive it. No budget = the legacy prompt text (parseBudget validates 200..32000). */
export async function contextModel(db, principal, { collection, topic = '', budget, ollama } = {}) {
  const [col] = selectCollections(principal, collection || principal.collections[0]);
  let parsed;
  try { parsed = parseBudget(budget); } catch { throw new StudioError('INVALID_BUDGET', { field: 'budget' }); }
  const text = String(topic ?? '').trim();
  if (text && (text.length < 2 || text.length > 500)) throw new StudioError('INVALID_QUERY', { field: 'topic' });
  let base, degradedConfig = false;
  try { base = createLocalContext(db, { collections: [col], ...ollamaOptions(ollama) }); }
  catch { degradedConfig = true; base = createLocalContext(db, { collections: [col] }); }
  const result = await buildMemoryContext({ ...base, principal }, { collection: col, topic: text, budget: parsed });
  return { ...result, collection: col, topic: text, budget: parsed ?? null, degraded_config: degradedConfig };
}

export async function settingsModel(db, principal, options = {}) {
  const cols = [...principal.collections].sort(DEFAULT_COLLECTION_FIRST);
  const explicit = options.explicitCollections ?? null;
  const configs = CLIENTS.map(kind => ({ kind, ...clientConfig(kind, { database: options.dbPath, collection: explicit ? explicit.join(',') : undefined,
    ollama: options.ollamaModel, ollamaHost: options.ollamaHost, allowRemoteOllama: options.allowRemoteOllama }) }));
  let loopback = null;
  if (options.ollamaModel) {
    try { validateOllamaHost(options.ollamaHost, { allowRemote: false }); loopback = true; } catch { loopback = false; }
  }
  // Registered signing keys (public data only). With no keysDir the filesystem is never touched.
  let keys = [];
  if (await hasAttestation(db)) {
    try { keys = await listLocalKeys(db, { keysDir: options.keysDir, owner: principal.owner_id }); } catch { keys = []; }
  }
  return { database: db.path ?? ':memory:', collections: cols, node: process.version, keys, clientConfig: configs, instructions: instructionsText({ collections: cols }),
    ollama: { configured: Boolean(options.ollamaModel), model: options.ollamaModel ?? null, host: options.ollamaHost ?? null, allowRemote: Boolean(options.allowRemoteOllama), loopback } };
}

/** Parse only: no database, no writes. */
export function transferPreview(text, name) {
  const { items, skipped } = parseMarkdown(text, name);
  return { items, skipped, count: items.length };
}

/** JSON (full history and tombstones, as the CLI export) or Markdown (current approved facts). `now` is injectable for tests. */
export async function exportModel(db, principal, { collection, format = 'json', now = Date.now() } = {}) {
  if (!['json', 'markdown'].includes(format)) throw new StudioError('INVALID_INPUT', { field: 'format' });
  identifier(collection);
  authorize(principal, collection, 'memory:export');
  const day = new Date(now).toISOString().slice(0, 10).replaceAll('-', '');
  if (format === 'json') {
    const data = await exportCollection(db, principal, { collection }, now);
    return { filename: `shared-memory-${collection}-${day}.json`, contentType: 'application/json; charset=utf-8', body: JSON.stringify(data, null, 2) + '\n' };
  }
  const facts = (await liveCurrent(db, principal.owner_id, collection)).map(factView);
  return { filename: `shared-memory-${collection}-${day}.md`, contentType: 'text/markdown; charset=utf-8', body: toMarkdown({ collection, facts, now: new Date(now) }) + '\n' };
}

export { sanitize };
