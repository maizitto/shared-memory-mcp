/**
 * Memory Studio read model: owner-side reads over the existing ledger APIs. No function here changes a
 * fact; a Library or Context search may bring the search index up to date, never while signing is locked or blocked.
 * Text in every result is untrusted data (facts, sources, actors, imports): pages must escape it.
 * `principal` is an owner principal (see local/runtime.mjs) whose `collections` bound what can be read.
 */
import { statSync } from 'node:fs';
import { authorize, currentRows, isCurrent, factView, listFacts, getFact, getCollectionCapacity, identifier, MemoryError } from '../../src/memory/ledger.mjs';
import { getFactAsOf } from '../../src/memory/bitemporal.mjs';
import { getUsageReport } from '../usage.mjs';
import { priorRejection, waitingTwinsBatch, waitingTwinCandidates } from '../proposal-outcomes.mjs';
import { diagnoseCollection, findRelations, suggestForProposal, DEFAULT_STALE_DAYS, DEFAULT_EXPIRING_DAYS } from '../../src/memory/living.mjs';
import { getMemoryChanges, CHANGES_DEFAULT_LIMIT, CHANGES_MAX_LIMIT } from '../../src/memory/changes.mjs';
import { buildMemoryContext, parseBudget } from '../../src/memory/context.mjs';
import { searchFacts } from '../../src/memory/indexer.mjs';
import { exportCollection } from '../../src/memory/retention.mjs';
import { detectExplicitConflicts } from '../../src/memory/trust.mjs';
import { listOwnerKeys, publicKeyFingerprint, verifyFactAttestation } from '../../src/memory/attestation.mjs';
import { listPending, factHistory, sanitize, PENDING_LIMIT } from '../review.mjs';
import { attestationCounts, runDoctor, resolveSince } from '../living.mjs';
import { applyAttestation, captureLocalReadFence, createLocalContext, handleLine, matchesVerifiedPayload, resolveLocalAttestationMode } from '../runtime.mjs';
import { parseMarkdown, toMarkdown } from '../markdown.mjs';
import { clientConfig, CLIENTS } from '../config.mjs';
import { DEFAULT_COLLECTION, defaultDatabasePath } from '../db.mjs';
import { embeddingsEnabled } from '../embeddings/resolve.mjs';
import { verifyFiles } from '../embeddings/install.mjs';
import { instructionsText } from '../instructions.mjs';
import { validateOllamaHost } from '../ollama.mjs';
import { listLocalKeys, verifyLocalDatabase } from '../keys.mjs';
import { StudioError } from './errors.mjs';

export const CAPACITY = 200;
export const MAX_LIBRARY_LIST = 50;
/** Each inspected collection and each database row read by the verifier costs one unit. */
export const OVERVIEW_VERIFY_HISTORY_LIMIT = 2000;
const DEFAULT_COLLECTION_FIRST = (a, b) => a === 'shared' ? -1 : b === 'shared' ? 1 : a.localeCompare(b);

const ollamaOptions = o => ({ builtin: Boolean(o?.builtin), modelsDir: o?.modelsDir, ollamaModel: o?.ollamaModel || undefined, ollamaHost: o?.ollamaHost, allowRemoteOllama: Boolean(o?.allowRemoteOllama), fetchImpl: o?.fetchImpl,
  // Only ever adds "do not index": it must not override a caller that already said so.
  mayIndex: o?.mayIndex, ...(o?.refreshVectorsOnQuery === false && { refreshVectorsOnQuery: false }) });
/** Meaning-based search is available: an Ollama model, or the built-in one. */
const ollamaConfigured = o => Boolean(o?.ollamaModel || o?.builtin);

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
    try { authorize(principal, name, 'memory:read'); } catch { continue; }
    const heads = await currentRows(db, principal.owner_id, name);
    const rows = heads.filter(row => isCurrent(row, options.now));
    options.onRows?.(name, rows, heads);
    const mine = pending.filter(p => p.collection === name);
    out.push({ name, facts: rows.length, pending: mine.length, blocked: mine.filter(p => p.problem).length, capacity: await getCollectionCapacity(db, principal.owner_id, name) });
  }
  return out;
}

const hasAttestation = async db => Boolean(await db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='memory_attestation_keys'").first().catch(() => null));

/** Count only up to the remaining budget + one, without loading any payload or signature. */
async function overviewHistoryFits(db, owner, collections, limit) {
  let remaining = limit;
  for (const collection of collections) {
    if (--remaining < 0) return false;
    for (const [table, scoped] of [
      ['memory_receipts', true], ['memory_versions', true], ['memory_facts', true], ['memory_purges', true],
      ['memory_receipt_attestations', true], ['memory_purge_attestations', true], ['memory_attestation_keys', false],
      ['memory_attestation_key_revocations', false], ['memory_attestation_revocation_thresholds', true]
    ]) {
      const { n } = await db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${table}
        WHERE owner_id=?${scoped ? ' AND collection_id=?' : ''} LIMIT ?)`)
        .bind(owner, ...(scoped ? [collection] : []), remaining + 1).first();
      remaining -= n;
      if (remaining < 0) return false;
    }
  }
  return true;
}

export async function overviewModel(db, principal, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const rowsByCollection = new Map();
  const allHeadsByCollection = new Map();
  const collections = await collectionsModel(db, principal, { ...options, now, onRows: (name, rows, heads) => {
    rowsByCollection.set(name, rows); allHeadsByCollection.set(name, heads);
  } });
  // Only current heads are needed for health hints. Doctor's separate
  // attestation/unsigned classification scans history and is not used here.
  const reports = collections.map(({ name }) => diagnoseCollection(name, allHeadsByCollection.get(name), {
    staleDays: DEFAULT_STALE_DAYS, expiringDays: DEFAULT_EXPIRING_DAYS, now, allHeadsByCollection, relationLimits: options.relationLimits
  }));
  const summaryKeys = [...new Set(reports.flatMap(r => Object.keys(r.summary ?? {})))];
  const health = Object.fromEntries(summaryKeys.map(key => [key, reports.reduce((sum, r) => sum + (r.summary?.[key] ?? 0), 0)]));
  const totals = { facts: collections.reduce((n, c) => n + c.facts, 0), pending: collections.reduce((n, c) => n + c.pending, 0), blocked: collections.reduce((n, c) => n + c.blocked, 0), capacity: collections.reduce((n, c) => n + c.capacity, 0) };
  let bytes = null;
  if (db.path && db.path !== ':memory:') try { bytes = statSync(db.path).size; } catch { /* file vanished */ }
  const auditPrincipal = options.historyPrincipal?.owner_id === principal.owner_id ? options.historyPrincipal : principal;
  const auditNames = selectCollections(auditPrincipal, options.collection)
    .filter(name => { try { authorize(auditPrincipal, name, 'memory:read'); return true; } catch { return false; } });
  let trust = null, last = null, lastChecked = false;
  const verifyLimit = Number.isSafeInteger(options.verifyLimit) && options.verifyLimit >= 0 ? options.verifyLimit : OVERVIEW_VERIFY_HISTORY_LIMIT;
  const deferred = { ok: false, status: 'deferred', reason: 'OVERVIEW_HISTORY_LIMIT', limit: verifyLimit };
  if (auditNames.length && await hasAttestation(db)) {
    try {
      if (!await overviewHistoryFits(db, principal.owner_id, auditNames, verifyLimit)) trust = deferred;
      else {
        trust = await verifyLocalDatabase(db, { collections: auditNames, owner: principal.owner_id, rowLimit: verifyLimit });
        // The preflight also bounds the receipt scan for this dashboard hint.
        last = await db.prepare(`SELECT MAX(committed_at_ms) AS at, COUNT(*) AS n FROM (
          SELECT committed_at_ms FROM memory_receipts WHERE owner_id=?
            AND collection_id IN (SELECT value FROM json_each(?)) LIMIT ?)`)
          .bind(principal.owner_id, JSON.stringify(auditNames), verifyLimit + 1).first();
        lastChecked = last.n <= verifyLimit;
        if (!lastChecked) last = null;
      }
    } catch (error) {
      if (error?.code === 'VERIFY_HISTORY_LIMIT') trust = deferred;
    }
  }
  const effectiveMode = resolveLocalAttestationMode(db, options.attestationMode);
  let explicitConflicts = 0, conflictsUnavailable = false;
  for (const collection of collections) {
    try {
      const detected = detectExplicitConflicts(rowsByCollection.get(collection.name) ?? [], { now });
      explicitConflicts += detected.contested_ids.length;
    } catch { conflictsUnavailable = true; }
  }
  // Recent current facts: choose a bounded candidate set from already-loaded row metadata WITHOUT parsing every
  // payload, parse only the selected candidates, then re-hydrate them canonically with the current time and
  // re-verify strict receipts against the current payload before showing anything.
  const tamperedKeys = new Set();
  if (trust && trust.status !== 'deferred' && Array.isArray(trust.collections)) {
    for (const collection of trust.collections) {
      for (const link of Array.isArray(collection.links) ? collection.links : []) {
        if (link?.status === 'tampered' && typeof link.fact_id === 'string' && Number.isSafeInteger(link.version)) {
          tamperedKeys.add(`${collection.collection}\0${link.fact_id}\0${link.version}`);
        }
      }
    }
  }
  let verifiedCurrent = null;
  if (effectiveMode === 'strict') {
    verifiedCurrent = new Set();
    if (trust && trust.status !== 'deferred' && Array.isArray(trust.collections)) {
      for (const collection of trust.collections) {
        for (const link of Array.isArray(collection.links) ? collection.links : []) {
          if (link?.kind === 'receipt' && link?.status === 'verified' && typeof link.fact_id === 'string' && Number.isSafeInteger(link.version)) {
            verifiedCurrent.add(`${collection.collection}\0${link.fact_id}\0${link.version}`);
          }
        }
      }
    }
  }
  const strictRecentUnavailable = effectiveMode === 'strict' && (!trust || trust.status === 'deferred' || !Array.isArray(trust.collections));
  const recentCandidates = [];
  let recentWithheldStrict = 0, recentWithheldTampered = 0;
  for (const [collection, rows] of rowsByCollection) {
    for (const row of rows) {
      const key = `${collection}\0${row.id}\0${row.version}`;
      if (effectiveMode === 'strict' && !verifiedCurrent?.has(key)) { recentWithheldStrict++; continue; }
      if (tamperedKeys.has(key)) { recentWithheldTampered++; continue; }
      recentCandidates.push({ collection, row });
    }
  }
  const recency = item => Number.isFinite(item.row.recorded_at_ms) ? item.row.recorded_at_ms : -Infinity;
  recentCandidates.sort((a, b) => recency(b) - recency(a) || a.collection.localeCompare(b.collection) || a.row.id.localeCompare(b.row.id));
  const recentLimit = Number.isSafeInteger(options.recentLimit) && options.recentLimit >= 1 ? Math.min(10, options.recentLimit) : 5;
  const selectedRecent = recentCandidates.slice(0, recentLimit);
  const recentFence = selectedRecent.length ? captureLocalReadFence(db, principal) : null;
  const recent = [];
  let recentWithheldFinal = 0;
  for (const { collection, row } of selectedRecent) {
    let payload;
    try { payload = JSON.parse(row.payload_json); } catch { recentWithheldFinal++; continue; }
    let ownerCheck, col;
    try { [ownerCheck, col] = authorize(principal, collection, 'memory:read'); } catch { recentWithheldFinal++; continue; }
    let fresh;
    try {
      fresh = await db.prepare(`SELECT f.deleted, f.version, v.operation, v.payload_json, v.actor, v.recorded_at_ms
        FROM memory_facts f JOIN memory_versions v
          ON v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version
        WHERE f.owner_id=? AND f.collection_id=? AND f.id=?`).bind(ownerCheck, col, row.id).first();
    } catch { recentWithheldFinal++; continue; }
    if (!fresh || fresh.deleted || fresh.operation !== 'put' || fresh.version !== row.version) { recentWithheldFinal++; continue; }
    if (fresh.payload_json !== row.payload_json || fresh.actor !== row.actor || fresh.recorded_at_ms !== row.recorded_at_ms) { recentWithheldFinal++; continue; }
    if (!isCurrent(fresh)) { recentWithheldFinal++; continue; }
    const recorded = Number.isFinite(fresh.recorded_at_ms) ? fresh.recorded_at_ms : null;
    const recordedAt = recorded === null ? null : new Date(recorded).toISOString();
    if (effectiveMode === 'strict' || (trust && trust.status !== 'deferred')) {
      // Re-read point verification after the earlier chain scan, including in
      // advisory/off whenever that scan ran. Unsigned remains eligible there,
      // but a stale affirmative chain result must not mask a newly invalid key.
      let attestation;
      try { attestation = await verifyFactAttestation(db, ownerCheck, col, row.id, row.version, { requireLatestHead: true, includePayload: true }); }
      catch { attestation = null; }
       const verified = attestation?.status === 'verified' && !attestation.purged_tombstone &&
         attestation.current_key_trusted !== false && matchesVerifiedPayload(
        { ...payload, actor: fresh.actor, recorded_at_utc: recordedAt },
        attestation.verified_payload, { verifiedMeta: attestation.verified_meta }
      );
      if (!verified && (effectiveMode === 'strict' || attestation?.status !== 'unsigned')) { recentWithheldFinal++; continue; }
    }
    recentFence.observe(payload);
    recent.push({ collection, id: row.id, version: row.version, content: payload.content ?? '', source: payload.source ?? '',
      recorded_at_ms: recorded, recorded_at_utc: recordedAt });
  }
  const model = { database: db.path ?? ':memory:', bytes, node: process.version, collections, auditNames, totals, trust,
    pending: totals.pending, healthPartial: reports.some(r => r.partial === true),
    healthChecked: reports.reduce((n, r) => n + (Number(r.facts_checked) || 0), 0),
    healthSummary: { ...health, findings: Object.values(health).reduce((a, b) => a + b, 0) },
    effectiveMode, explicitConflicts, conflictsUnavailable,
    recent, recentLimit, recentTotal: recentCandidates.length, recentWithheldStrict: recentWithheldStrict + recentWithheldFinal,
    recentWithheldTampered, strictRecentUnavailable,
    recentHint: { last_write_utc: last?.at != null ? new Date(last.at).toISOString() : null, last_write_checked: lastChecked } };
  const publish = () => recentFence && !recentFence.isCurrent()
    ? { ...model, recent: [], recentSnapshotChanged: true }
    : model;
  return { ...publish(), publish };
}

/** Lexical or hybrid (when Ollama is configured) search; browse without a query. Ollama trouble degrades to lexical. */
export async function libraryList(db, principal, { collection, query, mode, limit = MAX_LIBRARY_LIST, ollama } = {}) {
  const cols = selectCollections(principal, collection);
  const text = typeof query === 'string' ? query.trim() : '';
  const configured = ollamaConfigured(ollama);
  const modes = configured ? ['lexical', 'hybrid'] : ['lexical'];
  if (mode !== undefined && mode !== '' && !['lexical', 'hybrid'].includes(mode)) throw new StudioError('INVALID_INPUT', { field: 'mode' });
  let chosen = mode && modes.includes(mode) ? mode : configured ? 'hybrid' : 'lexical';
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
  // An ID found in one collection must not start the built-in model just because another does not have it.
  if (chosen === 'hybrid' && ollama?.builtin) {
    for (const col of cols) {
      try { await getFact(db, principal, { collection: col, id: text }); chosen = 'lexical'; break; }
      catch (error) { if (!(error instanceof MemoryError)) throw error; }
    }
  }
  let degraded = false, base;
  try { base = createLocalContext(db, { collections: cols, ...ollamaOptions(chosen === 'hybrid' ? ollama : undefined) }); }
  catch { degraded = true; base = createLocalContext(db, { collections: cols }); }
  base.refreshEmbeddings?.();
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
  const pending = (await listPending(db, { ...principal, collections: [col] }))
    .filter(p => p.collection === col && p.command?.fact_id === id)
    .map(p => ({ id: p.id, operation: p.command.operation, problem: p.problem }));
  if (deleted) return { fact: null, state: 'deleted', id, collection: col, current_version: history.current_version, history: versions, relations: { duplicates: [], conflicts: [] },
    links: [], witnesses: [], asOf: wantsAsOf ? { ...asOfRequest, fact: null, error: 'NOT_FOUND' } : null, pending };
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
    links: view.links ?? [], witnesses: view.witnesses ?? [], asOf, pending };
}

export async function inboxModel(db, principal, { collection } = {}) {
  const cols = selectCollections(principal, collection);
  const scoped = { ...principal, collections: cols };
  const now = Date.now();
  const pending = await listPending(db, scoped, now);
  let twinsByProposal = new Map();
  try {
    // A full listing holds the oldest rows only; the assistant signal compares with the newest ones.
    const candidates = pending.length < PENDING_LIMIT ? null
      : await waitingTwinCandidates(db, principal.owner_id, pending.map(p => p.collection), { now });
    twinsByProposal = waitingTwinsBatch(pending, { now, candidates });
  } catch { twinsByProposal = new Map(); }
  const cache = new Map();
  const contentCache = new Map();
  const items = [];
  for (const p of pending) {
    if (!cache.has(p.collection)) {
      const rows = await liveCurrent(db, principal.owner_id, p.collection);
      cache.set(p.collection, rows);
      const byId = new Map();
      for (const row of rows) {
        try {
          const payload = row.payload ?? JSON.parse(row.payload_json);
          if (typeof payload?.content === 'string') byId.set(row.id, payload.content);
        } catch { /* skip unreadable payload */ }
      }
      contentCache.set(p.collection, byId);
    }
    const raw = p.problem ? null : suggestForProposal(p.command, cache.get(p.collection));
    const byId = contentCache.get(p.collection);
    const suggestions = raw ? {
      ...raw,
      matches: raw.matches.map(m => byId.has(m.id) ? { ...m, content: byId.get(m.id) } : m)
    } : null;
    let previouslyRejected = null;
    try { previouslyRejected = await priorRejection(db, principal.owner_id, p.collection, p.command); } catch { previouslyRejected = null; }
    const twins = twinsByProposal.get(p.id);
    const alreadyWaiting = Array.isArray(twins) && twins.length ? twins : null;
    items.push({
      ...p,
      suggestions,
      ...(previouslyRejected ? { previously_rejected: previouslyRejected } : {}),
      ...(alreadyWaiting ? { already_waiting: alreadyWaiting } : {})
    });
  }
  return { items, collections: cols };
}

export async function healthModel(db, principal, { collection, staleDays, expiringDays, attestationMode } = {}) {
  const stale = intParam(staleDays, { name: 'stale_days', fallback: DEFAULT_STALE_DAYS, min: 1, max: 3650 });
  const expiring = intParam(expiringDays, { name: 'expiring_days', fallback: DEFAULT_EXPIRING_DAYS, min: 1, max: 3650 });
  const cols = selectCollections(principal, collection);
  const reports = await runDoctor(db, principal, cols, { staleDays: stale, expiringDays: expiring, attestationMode });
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

/** Word diff by longest common subsequence on tokens preserving whitespace. Pure, bounded; returns null above the token cap or when common words are too few. */
export function wordDiff(previous, current, { maxTokens = 600, minCommonRatio = 0.3 } = {}) {
  const prevStr = String(previous ?? ''), currStr = String(current ?? '');
  const a = prevStr.match(/\s+|\S+/g) ?? [];
  const b = currStr.match(/\s+|\S+/g) ?? [];
  if (a.length > maxTokens || b.length > maxTokens) return null;
  const n = a.length, m = b.length;
  const stride = m + 1;
  const dp = new Uint32Array((n + 1) * stride);
  for (let i = n - 1; i >= 0; i--) {
    const row = i * stride, nextRow = (i + 1) * stride, tokA = a[i];
    for (let j = m - 1; j >= 0; j--) {
      dp[row + j] = tokA === b[j]
        ? dp[nextRow + j + 1] + 1
        : Math.max(dp[nextRow + j], dp[row + j + 1]);
    }
  }
  const prevSegs = [], currSegs = [];
  const push = (list, type, token) => {
    const last = list[list.length - 1];
    if (last && last.type === type) last.text += token;
    else list.push({ type, text: token });
  };
  let i = 0, j = 0, commonWords = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      if (/\S/.test(a[i])) commonWords++;
      push(prevSegs, 'same', a[i]);
      push(currSegs, 'same', b[j]);
      i++; j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
      push(prevSegs, 'del', a[i++]);
    } else {
      push(currSegs, 'add', b[j++]);
    }
  }
  while (i < n) push(prevSegs, 'del', a[i++]);
  while (j < m) push(currSegs, 'add', b[j++]);
  const prevWords = a.reduce((k, tok) => k + (/\S/.test(tok) ? 1 : 0), 0);
  const currWords = b.reduce((k, tok) => k + (/\S/.test(tok) ? 1 : 0), 0);
  const maxWords = Math.max(prevWords, currWords);
  if (maxWords > 0 && commonWords / maxWords < minCommonRatio) return null;
  const mergeChanged = (segs, kind) => {
    const out = [];
    for (let k = 0; k < segs.length; k++) {
      const s = segs[k];
      if (s.type === 'same' && !/\S/.test(s.text) && out.length && out[out.length - 1].type === kind && k + 1 < segs.length && segs[k + 1].type === kind) {
        out[out.length - 1].text += s.text + segs[++k].text;
      } else if (out.length && out[out.length - 1].type === s.type) {
        out[out.length - 1].text += s.text;
      } else {
        out.push({ ...s });
      }
    }
    return out;
  };
  return { previous: mergeChanged(prevSegs, 'del'), current: mergeChanged(currSegs, 'add') };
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
export async function contextModel(db, principal, { collection, topic = '', budget, ollama, attestationMode } = {}) {
  if (resolveLocalAttestationMode(db, attestationMode) === 'strict') throw new StudioError('TAMPERED_RECORD');
  const [col] = selectCollections(principal, collection || principal.collections[0]);
  let parsed;
  try { parsed = parseBudget(budget); } catch { throw new StudioError('INVALID_BUDGET', { field: 'budget' }); }
  const text = String(topic ?? '').trim();
  if (text && (text.length < 2 || text.length > 500)) throw new StudioError('INVALID_QUERY', { field: 'topic' });
  const attestation = attestationMode ? { attestationMode } : {};
  let base, degradedConfig = false;
  try { base = createLocalContext(db, { collections: [col], ...ollamaOptions(ollama), ...attestation }); }
  catch { degradedConfig = true; base = createLocalContext(db, { collections: [col], ...attestation }); }
  if (text) base.refreshEmbeddings?.();
  const result = await buildMemoryContext({ ...base, principal }, { collection: col, topic: text, budget: parsed });
  return { ...result, collection: col, topic: text, budget: parsed ?? null, degraded_config: degradedConfig };
}

/** Never surface the endpoint or validation error on this page. Other Studio views have separate policies. */
export function inspectorHybridStatus(ollama) {
  if (!ollamaConfigured(ollama)) return 'not_configured';
  if (!ollama.ollamaModel) return 'available';
  try { validateOllamaHost(ollama.ollamaHost, { allowRemote: false }); return 'available'; }
  catch { return 'loopback_required'; }
}
export const inspectorModes = ollama => inspectorHybridStatus(ollama) === 'available' ? ['lexical', 'hybrid'] : ['lexical'];

const toolErrorCode = error => {
  const data = error?.data;
  const code = data?.error ?? error?.message;
  if (code === 'TAMPERED_RECORD') return 'TAMPERED_RECORD';
  return typeof code === 'string' ? code : 'INTERNAL';
};

/**
 * One local runtime context for the Inspector. Lexical selection never configures Ollama; hybrid only uses the
 * explicitly configured local Ollama options. The caller's original owner/grants principal is preserved: never
 * replaced or widened by the assistant principal that createLocalContext builds internally.
 */
function inspectorRuntimeContext(db, principal, col, { mode, ollama, attestationMode }) {
  const attestation = attestationMode ? { attestationMode } : {};
  // Hybrid Inspector reads existing vectors only; automatic index maintenance
  // writes via this same SQLite handle and is not part of a read-only inspection.
  const base = { collections: [col], refreshVectorsOnQuery: false, builtin: false, ...attestation };
  let context, degradedConfig = false;
  if (mode === 'hybrid') {
    try { context = createLocalContext(db, { ...base, ...ollamaOptions(ollama), allowRemoteOllama: false }); }
    catch { degradedConfig = true; context = createLocalContext(db, base); }
  } else context = createLocalContext(db, base);
  context.principal = principal;
  return { context, degradedConfig };
}

const sameCanonicalFact = (candidate, current) =>
  ['version', 'content', 'source', 'actor', 'recorded_at_utc', 'observed_at', 'valid_from', 'expires_at']
    .every(key => (candidate[key] ?? null) === (current[key] ?? null))
  && JSON.stringify(candidate.links ?? null) === JSON.stringify(current.links ?? null)
  && JSON.stringify(candidate.witnesses ?? null) === JSON.stringify(current.witnesses ?? null);

/**
 * After the context compiler/verification awaits, re-hydrate every search candidate against the canonical current
 * ledger and re-apply the runtime attestation fence. Changed/deleted/purged/expired candidates are withheld, never
 * shown from the earlier snapshot. This performs no semantic search call.
 */
async function recheckInspectorSearch({ db, principal, context, col, searchLine, search }) {
  const candidates = Array.isArray(search.candidates) ? search.candidates : [];
  const kept = [];
  let staleRemoved = 0;
  for (const candidate of candidates) {
    if (typeof candidate?.id !== 'string' || typeof candidate?.version !== 'number') { staleRemoved++; continue; }
    let current;
    try { current = await getFact(db, principal, { collection: col, id: candidate.id }); }
    catch (error) {
      if (error instanceof MemoryError && ['NOT_FOUND', 'NOT_CURRENT'].includes(error.code)) { staleRemoved++; continue; }
      throw error;
    }
    if (!sameCanonicalFact(candidate, current)) { staleRemoved++; continue; }
    kept.push(candidate);
  }
  const beforeBlocked = Number(search.tampered_blocked_count) || 0;
  const intermediate = { ...search, candidates: kept, ...(staleRemoved ? { stale_removed_count: staleRemoved } : {}) };
  if (staleRemoved && !kept.length) intermediate.evidence = 'no_candidates';
  const mode = context.attestationMode ?? 'off';
  if (mode === 'off') return intermediate;
  const body = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(intermediate) }], structuredContent: intermediate, isError: false } };
  const recheckedRaw = await applyAttestation(JSON.stringify(body), searchLine, context, mode);
  let rechecked;
  try { rechecked = JSON.parse(recheckedRaw); } catch { throw new StudioError('INTERNAL'); }
  if (rechecked.error) throw new StudioError(toolErrorCode(rechecked.error));
  if (rechecked.result?.isError) {
    const code = toolErrorCode({ data: rechecked.result.structuredContent });
    throw new StudioError(code);
  }
  const finalSearch = rechecked.result?.structuredContent;
  if (!finalSearch || typeof finalSearch !== 'object' || !Array.isArray(finalSearch.candidates)) throw new StudioError('INTERNAL');
  const afterBlocked = Number(finalSearch.tampered_blocked_count) || 0;
  if (mode === 'strict' || beforeBlocked > 0 || afterBlocked > 0) {
    finalSearch.tampered_blocked_count = beforeBlocked + afterBlocked;
    if (!finalSearch.candidates.length) finalSearch.evidence = 'no_candidates';
  }
  return finalSearch;
}

/**
 * Memory Inspector: explicit read-only search through the real local runtime/MCP search pipeline (grants, strict
 * filtering, canonical hydration and trust projection) without recording usage counters, plus one real context
 * compiler build for the same collection/topic/budget, verified without recompiling it. No writes.
 */
export async function inspectorModel(db, principal, { collection, query, mode, budget, ollama, attestationMode } = {}) {
  identifier(collection);
  const [owner, col] = authorize(principal, collection, 'memory:read');
  const modes = inspectorModes(ollama);
  if (mode !== undefined && mode !== '' && !modes.includes(mode)) throw new StudioError('INVALID_INPUT', { field: 'mode' });
  const chosenMode = mode || 'lexical';
  let parsedBudget;
  try { parsedBudget = parseBudget(budget); } catch { throw new StudioError('INVALID_BUDGET', { field: 'budget' }); }
  const text = typeof query === 'string' ? query.trim() : '';
  const { context, degradedConfig } = inspectorRuntimeContext(db, principal, col, { mode: chosenMode, ollama, attestationMode });
  const searchLine = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_facts',
    arguments: { collection: col, query: text, mode: chosenMode, limit: 10 } } });
  const fence = captureLocalReadFence(db, principal);
  const searchRaw = await handleLine(searchLine, context, { recordUsage: false });
  let searchParsed;
  try { searchParsed = JSON.parse(searchRaw); } catch { throw new StudioError('INTERNAL'); }
  if (searchParsed.error) throw new StudioError(toolErrorCode(searchParsed.error));
  if (searchParsed.result?.isError) {
    const code = toolErrorCode({ data: searchParsed.result.structuredContent });
    throw new StudioError(code);
  }
  const search = searchParsed.result?.structuredContent;
  if (!search || typeof search !== 'object' || !Array.isArray(search.candidates)) throw new StudioError('INTERNAL');
  // One real compiler build for both the verified text and the metadata shown. Strict checks this exact output
  // through the runtime prompt attestation fence; it never compiles a second context (which could call Ollama twice).
  const compiled = await buildMemoryContext(context, { collection: col, topic: text, budget: parsedBudget }, { observeFact: fence.observe });
  let contextBlocked = null, verifiedContext = compiled;
  if (context.attestationMode === 'strict') {
    const promptLine = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'prompts/get', params: { name: 'memory-context',
      arguments: { collection: col, topic: text, ...(parsedBudget !== undefined && { budget: String(parsedBudget) }) } } });
    const promptResponse = JSON.stringify({ jsonrpc: '2.0', id: 2, result: { description: compiled.description,
      messages: [{ role: 'user', content: { type: 'text', text: compiled.text } }] } });
    const checkedRaw = await applyAttestation(promptResponse, promptLine, context, 'strict');
    let checked;
    try { checked = JSON.parse(checkedRaw); } catch { throw new StudioError('INTERNAL'); }
    if (checked.error) {
      const code = toolErrorCode(checked.error);
      if (code === 'TAMPERED_RECORD') contextBlocked = { reason: checked.error?.data?.reason ?? 'TAMPERED_RECORD', attestation_status: checked.error?.data?.attestation_status ?? null };
      else throw new StudioError(code);
    } else {
      const checkedText = checked.result?.messages?.[0]?.content?.text;
      if (typeof checkedText !== 'string') throw new StudioError('INTERNAL');
      verifiedContext = { ...compiled, text: checkedText };
    }
  }
  const finalSearch = await recheckInspectorSearch({ db, principal, context, col, searchLine, search });
  for (const fact of finalSearch.candidates) fence.observe(fact);
  const contextResult = contextBlocked ? null : { ...verifiedContext, collection: col, topic: text,
    budget: parsedBudget ?? null, degraded_config: degradedConfig };
  const model = { owner, collection: col, query: text, mode: chosenMode, modes, budget: parsedBudget ?? null,
    attestationMode: context.attestationMode, search: finalSearch, degraded_config: degradedConfig,
    context: contextResult, contextBlocked };
  const publish = () => fence.isCurrent() ? model
    : { ...model, search: null, context: null, contextBlocked: null, snapshotChanged: true };
  return { ...publish(), publish };
}

/**
 * Local Trust Center: read-only owner view of effective attestation mode, per-collection unsigned counts and
 * explicit conflicts, public keys/fingerprints/revocations from the database only (filtered by authorized
 * collections), and explicit not-checked local key/anchor state. Full chain verification is opt-in
 * (`verify: true`). Nothing here reads the keystore, unlocks keys, calls an external service or touches biometrics.
 */
export async function trustCenterModel(db, principal, { attestationMode, verify = false, now = Date.now() } = {}) {
  const owner = principal.owner_id;
  if (typeof owner !== 'string' || !owner) throw new StudioError('FORBIDDEN');
  const collections = [...principal.collections]
    .filter(collection => { try { authorize(principal, collection, 'memory:read'); return true; } catch { return false; } })
    .sort(DEFAULT_COLLECTION_FIRST);
  const effectiveMode = resolveLocalAttestationMode(db, attestationMode);
  const attestationAvailable = await hasAttestation(db);
  let verification = null, verificationUnavailable = false, verificationError = false;
  if (verify) {
    if (!attestationAvailable) verificationUnavailable = true;
    else {
      try { verification = await verifyLocalDatabase(db, { collections, owner }); }
      catch { verificationError = true; verification = null; }
    }
  }
  const verifiedByCollection = new Map((verification?.collections ?? []).map(report => [report.collection, report]));
  const reports = [];
  for (const collection of collections) {
    let counts = null;
    try { counts = await attestationCounts(db, owner, collection); } catch { counts = null; }
    let conflicts = [];
    try {
      const rows = await currentRows(db, owner, collection);
      const detected = detectExplicitConflicts(rows, { now });
      const byId = new Map(rows.map(row => [row.id, row]));
      conflicts = detected.contested_ids.map(id => ({ id, version: byId.get(id)?.version ?? null, relations: detected.by_id.get(id) ?? [] }));
    } catch { conflicts = null; }
    const chainReport = verifiedByCollection.get(collection) ?? null;
    let chain = null;
    if (chainReport) {
      const issues = {};
      for (const issue of Array.isArray(chainReport.issues) ? chainReport.issues : []) {
        const code = typeof issue?.code === 'string' ? issue.code : 'UNKNOWN';
        issues[code] = (issues[code] ?? 0) + 1;
      }
      chain = { status: chainReport.status, verified_count: chainReport.verified_count, unsigned_count: chainReport.unsigned_count,
        redacted_receipt_count: chainReport.purged_count, verified_purge_count: chainReport.verified_purge_count,
        tip_seq: chainReport.tip_seq, issues };
    }
    reports.push({ collection, counts, conflicts, chain, chain_checked: Boolean(chain) });
  }
  let keys = [], keysAvailable = attestationAvailable, keysError = false;
  if (attestationAvailable) {
    try {
      // Database public rows only: never listLocalKeys, keystore files, active.json or local signer metadata.
      const publicRows = await listOwnerKeys(db, owner);
      for (const row of publicRows) {
        let fingerprint = null;
        try { fingerprint = await publicKeyFingerprint(row.public_jwk); } catch { fingerprint = null; }
        const allThresholds = row.revocation_mode === 'sequence' && Array.isArray(row.thresholds) ? row.thresholds : [];
        const thresholds = allThresholds
          .filter(threshold => collections.includes(threshold.collection_id))
          .map(threshold => ({ collection_id: threshold.collection_id, cutoff_seq: threshold.cutoff_seq, cutoff_hash: threshold.cutoff_hash }));
        keys.push({
          key_id: row.key_id, alg: row.alg, label: row.label, created_at_ms: row.created_at_ms,
          revoked_at_ms: row.revoked_at_ms ?? null, revocation_mode: row.revocation_mode ?? 'none',
          fingerprint, thresholds,
          local_state: 'not_checked',
          anchor_status: 'not_checked', anchor_reason: 'STUDIO_DOES_NOT_PROJECT_ANCHORS'
        });
      }
    } catch { keysAvailable = false; keysError = true; keys = []; }
  }
  const totalUnsigned = reports.reduce((n, report) => n + (report.counts?.unsigned_count ?? 0), 0);
  const totalEvents = reports.reduce((n, report) => n + (report.counts?.receipt_count ?? 0), 0);
  const totalContested = reports.reduce((n, report) => n + (report.conflicts?.length ?? 0), 0);
  const countsUnavailable = reports.some(report => report.counts === null);
  const conflictsUnavailable = reports.some(report => report.conflicts === null);
  const chainStatuses = reports.map(report => report.chain?.status ?? 'not_checked');
  let posture;
  if (!verify) {
    posture = { key: 'not_checked', label: 'not checked', kind: 'stale', reason: 'Lightweight summary only: signatures, receipts, purge events and hash chains have not been cryptographically verified yet. Run full verification explicitly.' };
  } else if (verificationError || verificationUnavailable || !verification) {
    posture = { key: 'not_checked', label: 'not checked', kind: 'stale', reason: verificationUnavailable ? 'Attestation tables are not available in this file; full chain verification could not run.' : 'Full chain verification did not complete; no verification result is shown.' };
  } else if (chainStatuses.includes('tampered')) {
    posture = { key: 'tampered', label: 'tampered', kind: 'danger', reason: 'At least one authorized collection chain does not match its signed records. Do not trust this file until you know why.' };
  } else if (countsUnavailable || conflictsUnavailable) {
    posture = { key: 'not_checked', label: 'not checked', kind: 'stale', reason: 'Some collection checks were unavailable; the overall state is not reported as verified.' };
  } else if (chainStatuses.includes('partial') || (chainStatuses.includes('verified') && totalUnsigned > 0) || chainStatuses.includes('unsigned')) {
    const anyVerified = chainStatuses.includes('verified');
    if (anyVerified && totalUnsigned > 0 && !chainStatuses.every(status => status === 'unsigned')) {
      posture = { key: 'partial', label: 'partial', kind: 'pending', reason: 'Some signed records verify, but unsigned or partial history remains. This is not a verified overall state.' };
    } else if (chainStatuses.includes('partial')) {
      posture = { key: 'partial', label: 'partial', kind: 'pending', reason: 'The signed chain is only partly verified for the authorized collections.' };
    } else {
      posture = { key: 'unsigned', label: 'unsigned', kind: 'stale', reason: 'Unsigned receipt or purge events exist; the chain is not fully signed and verified.' };
    }
  } else if (totalContested > 0) {
    posture = { key: 'contested', label: 'contested', kind: 'pending', reason: 'Explicit conflicts exist between eligible facts; review them below.' };
  } else if (chainStatuses.length && chainStatuses.every(status => status === 'verified')) {
    posture = totalEvents > 0
      ? { key: 'verified', label: 'verified', kind: 'current', reason: 'Every authorized collection chain verified with no unsigned records or explicit conflicts.' }
      : { key: 'not_checked', label: 'nothing to verify', kind: 'stale', reason: 'No receipt or purge events are recorded yet, so there is no signed history to verify.' };
  } else {
    posture = { key: 'not_checked', label: 'not checked', kind: 'stale', reason: 'No complete verification result is available.' };
  }
  return {
    owner, collections, effectiveMode, modeSource: attestationMode ? 'explicit' : 'default',
    attestationAvailable, verification: { requested: verify, performed: Boolean(verification), unavailable: verificationUnavailable, error: verificationError },
    reports, keys, keysAvailable, keysError,
    anchors: { status: 'not_checked', reason: 'STUDIO_DOES_NOT_PROJECT_ANCHORS' },
    totals: { unsigned: totalUnsigned, events: totalEvents, contested: totalContested },
    posture, read_only: true
  };
}

/** Reuse the existing CLI config and instructions generators without duplicating client templates. */
function clientSetup(cols, options = {}, { includeOllama = true, collection } = {}) {
  const explicit = options.explicitCollections ?? null;
  const chosenCollection = collection !== undefined ? collection : explicit ? explicit.join(',') : undefined;
  const configs = CLIENTS.map(kind => ({ kind, ...clientConfig(kind, { database: options.dbPath, collection: chosenCollection,
    ...(includeOllama ? { ollama: options.ollamaModel, ollamaHost: options.ollamaHost, allowRemoteOllama: options.allowRemoteOllama } : {}) }) }));
  return { clientConfig: configs, instructions: instructionsText({ collections: cols }), explicit };
}

export async function settingsModel(db, principal, options = {}) {
  const cols = [...principal.collections].sort(DEFAULT_COLLECTION_FIRST);
  const setup = clientSetup(cols, options);
  let loopback = null;
  if (options.ollamaModel) {
    try { validateOllamaHost(options.ollamaHost, { allowRemote: false }); loopback = true; } catch { loopback = false; }
  }
  // Registered signing keys (public data only). With no keysDir the filesystem is never touched.
  let keys = [];
  if (await hasAttestation(db)) {
    try { keys = await listLocalKeys(db, { keysDir: options.keysDir, owner: principal.owner_id }); } catch { keys = []; }
  }
  // The models folder is only read when this database has the built-in model on.
  const enabled = embeddingsEnabled(db);
  const embeddings = { enabled, files: enabled ? await verifyFiles(options.modelsDir) : null, defaultDatabase: db.path === defaultDatabasePath() };
  return { database: db.path ?? ':memory:', collections: cols, node: process.version, keys, clientConfig: setup.clientConfig, instructions: setup.instructions, embeddings,
    ollama: { configured: Boolean(options.ollamaModel), disabled: options.ollamaModel === '', model: options.ollamaModel ?? null, host: options.ollamaHost ?? null, allowRemote: Boolean(options.allowRemoteOllama), loopback } };
}

/**
 * Local Getting started guide: read-only model reusing the existing client setup and instructions generators.
 * No client config files are read or modified, no keys/keystore or network are touched, and no facts are created.
 */
export function gettingStartedModel(db, principal, options = {}) {
  const collections = [...principal.collections]
    .filter(collection => { try { authorize(principal, collection, 'memory:read'); return true; } catch { return false; } })
    .sort(DEFAULT_COLLECTION_FIRST);
  const explicit = options.explicitCollections ?? null;
  // The automatic serve default is only the "shared" collection: never silently expand it to every
  // discovered Studio collection. Explicit sessions expose exactly their authorized configured subset.
  const assistantCollections = explicit
    ? collections
    : collections.includes(DEFAULT_COLLECTION) ? [DEFAULT_COLLECTION] : [];
  const setup = assistantCollections.length
    ? clientSetup(assistantCollections, options, {
      includeOllama: false,
      collection: explicit ? assistantCollections.join(',') : undefined
    })
    : null;
  return {
    database: options.dbPath ?? db.path ?? ':memory:',
    collections,
    assistantCollections,
    explicitCollections: Boolean(explicit),
    setupAvailable: Boolean(setup),
    exampleCollection: assistantCollections[0] ?? null,
    clientConfig: setup ? setup.clientConfig : [],
    instructions: setup ? setup.instructions : null,
    read_only: true
  };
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
