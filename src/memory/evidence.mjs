/**
 * Evidence-bound memory: optional fact links and deterministic witnesses.
 * Pure module (no I/O, no filesystem, no runtime dependencies): Worker-safe on Cloudflare Workers and Node 22+.
 * Evaluation helpers are deterministic and advisory: they never approve, rewrite or delete anything.
 */
import { MemoryError, identifier } from './ledger.mjs';

const fail = code => { throw new MemoryError(code); };

export const LINK_TYPES = ['depends_on', 'supersedes', 'contradicts', 'scoped_to'];
export const WITNESS_KINDS = ['fact_version', 'file_exists', 'file_sha256', 'json_path', 'text_contains'];
export const MAX_LINKS = 16, MAX_WITNESSES = 8;

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isPlainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

function checkedIdentifier(value, code) {
 try { return identifier(value); } catch (error) { if (error instanceof MemoryError) fail(code); throw error; }
}

function strictKeys(value, allowed, required, code) {
 if (!isPlainObject(value)) fail(code);
 const keys = Object.keys(value);
 if (keys.some(k => !allowed.includes(k)) || required.some(k => !Object.hasOwn(value, k))) fail(code);
}

/** Optional links: undefined stays undefined so digests of legacy payloads are unchanged. */
export function normalizeLinks(links) {
 if (links === undefined) return undefined;
 if (!Array.isArray(links) || links.length > MAX_LINKS) fail('INVALID_LINKS');
 const seen = new Set(), out = [];
 for (const link of links) {
  strictKeys(link, ['target_id', 'type'], ['target_id', 'type'], 'INVALID_LINKS');
  const target_id = checkedIdentifier(link.target_id, 'INVALID_LINKS');
  if (!LINK_TYPES.includes(link.type)) fail('INVALID_LINKS');
  const key = `${link.type}\0${target_id}`;
  if (seen.has(key)) fail('INVALID_LINKS');
  seen.add(key);
  out.push({ target_id, type: link.type });
 }
 out.sort((a, b) => cmp(a.type, b.type) || cmp(a.target_id, b.target_id));
 return out;
}

/**
 * Normalize a workspace-relative witness path. Leading './' is dropped; absolute paths, backslashes,
 * empty/dot/dotdot segments and '//' are refused.
 */
function normalizeWitnessPath(value) {
 if (typeof value !== 'string' || !value.length || value.length > 256 || value.includes('\0') || value.startsWith('/') || value.includes('\\')) fail('INVALID_WITNESSES');
 let path = value;
 while (path.startsWith('./')) path = path.slice(2);
 if (!path || path.length > 256) fail('INVALID_WITNESSES');
 for (const segment of path.split('/')) {
  if (segment === '' || segment === '.' || segment === '..') fail('INVALID_WITNESSES');
 }
 return path;
}

function normalizeJsonPointer(value) {
 if (typeof value !== 'string' || !value.startsWith('/') || value.length > 256 || value.includes('\0')) fail('INVALID_WITNESSES');
 for (let i = 0; i < value.length; i++) {
  if (value[i] !== '~') continue;
  const next = value[i + 1];
  if (next !== '0' && next !== '1') fail('INVALID_WITNESSES');
  i++;
 }
 return value;
}

function isPrimitive(value) {
 return value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

function normalizeWitness(witness) {
 if (!isPlainObject(witness) || typeof witness.kind !== 'string' || !WITNESS_KINDS.includes(witness.kind)) fail('INVALID_WITNESSES');
 switch (witness.kind) {
  case 'fact_version': {
   strictKeys(witness, ['kind', 'fact_id', 'version', 'collection'], ['kind', 'fact_id', 'version'], 'INVALID_WITNESSES');
   const fact_id = checkedIdentifier(witness.fact_id, 'INVALID_WITNESSES');
   if (!Number.isSafeInteger(witness.version) || witness.version < 1) fail('INVALID_WITNESSES');
   const out = { kind: 'fact_version', fact_id, version: witness.version };
   if (witness.collection !== undefined) out.collection = checkedIdentifier(witness.collection, 'INVALID_WITNESSES');
   return out;
  }
  case 'file_exists': {
   strictKeys(witness, ['kind', 'path'], ['kind', 'path'], 'INVALID_WITNESSES');
   return { kind: 'file_exists', path: normalizeWitnessPath(witness.path) };
  }
  case 'file_sha256': {
   strictKeys(witness, ['kind', 'path', 'sha256'], ['kind', 'path', 'sha256'], 'INVALID_WITNESSES');
   if (typeof witness.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(witness.sha256)) fail('INVALID_WITNESSES');
   return { kind: 'file_sha256', path: normalizeWitnessPath(witness.path), sha256: witness.sha256 };
  }
  case 'json_path': {
   strictKeys(witness, ['kind', 'path', 'pointer', 'expected'], ['kind', 'path', 'pointer', 'expected'], 'INVALID_WITNESSES');
   if (!isPrimitive(witness.expected)) fail('INVALID_WITNESSES');
   return { kind: 'json_path', path: normalizeWitnessPath(witness.path), pointer: normalizeJsonPointer(witness.pointer), expected: witness.expected };
  }
  case 'text_contains': {
   strictKeys(witness, ['kind', 'path', 'needle'], ['kind', 'path', 'needle'], 'INVALID_WITNESSES');
   if (typeof witness.needle !== 'string' || !witness.needle.length || witness.needle.length > 256 || witness.needle.includes('\0')) fail('INVALID_WITNESSES');
   return { kind: 'text_contains', path: normalizeWitnessPath(witness.path), needle: witness.needle };
  }
  default:
   return fail('INVALID_WITNESSES');
 }
}

/** Optional witnesses: undefined stays undefined so digests of legacy payloads are unchanged. */
export function normalizeWitnesses(witnesses) {
 if (witnesses === undefined) return undefined;
 if (!Array.isArray(witnesses) || witnesses.length > MAX_WITNESSES) fail('INVALID_WITNESSES');
 return witnesses.map(normalizeWitness);
}

function payloadOf(row) {
 if (!isPlainObject(row)) return {};
 if (isPlainObject(row.payload)) return row.payload;
 if (typeof row.payload_json === 'string') {
  try {
   const parsed = JSON.parse(row.payload_json);
   if (isPlainObject(parsed)) return parsed;
  } catch { /* fall through to the row itself */ }
 }
 if (isPlainObject(row.payload_json)) return row.payload_json;
 return row;
}

const rowIdOf = row => row?.id ?? row?.fact_id;
const isDeleted = row => !!row && (row.deleted === true || row.deleted === 1 || row.deleted === '1');

function validityState(payload, now) {
 const from = payload.valid_from === undefined || payload.valid_from === null ? null : Date.parse(payload.valid_from);
 if (from !== null && Number.isFinite(from) && from > now) return 'not_yet_valid';
 const expires = payload.expires_at === undefined || payload.expires_at === null ? null : Date.parse(payload.expires_at);
 if (expires !== null && Number.isFinite(expires) && expires <= now) return 'expired';
 return 'valid';
}

function normalizeHeadsByCollection(allHeadsByCollection) {
 const out = new Map();
 if (!allHeadsByCollection) return out;
 const entries = allHeadsByCollection instanceof Map
  ? allHeadsByCollection.entries()
  : isPlainObject(allHeadsByCollection) ? Object.entries(allHeadsByCollection) : [];
 for (const [collection, value] of entries) {
  const heads = new Map();
  if (value instanceof Map) {
   for (const [key, row] of value) heads.set(key, row);
  } else if (Array.isArray(value)) {
   for (const row of value) { const id = rowIdOf(row); if (typeof id === 'string') heads.set(id, row); }
  } else if (isPlainObject(value)) {
   const directId = rowIdOf(value);
   if (typeof directId === 'string' && (Object.hasOwn(value, 'version') || Object.hasOwn(value, 'deleted') || Object.hasOwn(value, 'payload_json') || Object.hasOwn(value, 'payload'))) {
    heads.set(directId, value);
   } else {
    for (const [key, row] of Object.entries(value)) heads.set(key, row);
   }
  }
  out.set(collection, heads);
 }
 return out;
}

/**
 * Pure drift analysis over the current rows of one collection.
 * allHeadsByCollection optionally supplies heads of other collections (Map or object keyed by collection),
 * needed when a fact_version witness points to another collection.
 */
export function evaluateFactDependencies(collection, currentRows, allHeadsByCollection = null, { now = Date.now() } = {}) {
 const rows = Array.isArray(currentRows) ? currentRows : [];
 const rowsById = new Map();
 for (const row of rows) { const id = rowIdOf(row); if (typeof id === 'string') rowsById.set(id, row); }
 const externalHeads = normalizeHeadsByCollection(allHeadsByCollection);
 const lookupHead = (collectionId, factId) => {
  if (collectionId === collection && rowsById.has(factId)) return rowsById.get(factId);
  const heads = externalHeads.get(collectionId);
  return heads?.has(factId) ? heads.get(factId) : null;
 };

 const dependency_drift = [], superseded_active = [], explicit_contradictions = [];
 for (const row of rows) {
  if (!isPlainObject(row)) continue;
  const factId = rowIdOf(row);
  if (typeof factId !== 'string' || isDeleted(row)) continue;
  const payload = payloadOf(row);
  const sourceValid = validityState(payload, now) === 'valid';
  const links = Array.isArray(payload.links) ? payload.links : [];
  for (const link of links) {
   if (!isPlainObject(link) || typeof link.target_id !== 'string' || typeof link.type !== 'string') continue;
   const targetId = link.target_id;
   if (link.type === 'depends_on') {
    const target = lookupHead(collection, targetId);
    let reason = null;
    if (!target) reason = 'missing';
    else if (isDeleted(target)) reason = 'deleted';
    else reason = validityState(payloadOf(target), now);
    if (reason !== 'valid') dependency_drift.push({ fact_id: factId, kind: 'depends_on', target_id: targetId, reason });
   } else if ((link.type === 'supersedes' || link.type === 'contradicts') && sourceValid) {
    const target = lookupHead(collection, targetId);
    if (!target || isDeleted(target) || validityState(payloadOf(target), now) !== 'valid') continue;
    const entry = { fact_id: factId, target_id: targetId, target_version: target.version ?? null };
    (link.type === 'supersedes' ? superseded_active : explicit_contradictions).push(entry);
   }
  }
  const witnesses = Array.isArray(payload.witnesses) ? payload.witnesses : [];
  for (const witness of witnesses) {
   if (!isPlainObject(witness) || witness.kind !== 'fact_version' || typeof witness.fact_id !== 'string') continue;
   const targetCollection = witness.collection ?? collection;
   const expectedVersion = witness.version;
   const head = lookupHead(targetCollection, witness.fact_id);
   let reason = null;
   if (!head) reason = 'missing';
   else if (isDeleted(head)) reason = 'deleted';
   else if (head.version !== expectedVersion) reason = 'version_changed';
   if (reason) {
    dependency_drift.push({
     fact_id: factId, kind: 'fact_version', collection: targetCollection, target_id: witness.fact_id,
     expected_version: expectedVersion, actual_version: head?.version ?? null, reason
    });
   }
  }
 }

 dependency_drift.sort((a, b) => cmp(a.fact_id, b.fact_id) || cmp(a.kind, b.kind) || cmp(a.target_id, b.target_id) ||
  cmp(a.collection ?? '', b.collection ?? '') || cmp(a.reason, b.reason));
 const orderPair = (a, b) => cmp(a.fact_id, b.fact_id) || cmp(a.target_id, b.target_id);
 superseded_active.sort(orderPair);
 explicit_contradictions.sort(orderPair);
 const drifted_fact_ids = [...new Set(dependency_drift.map(item => item.fact_id))].sort(cmp);
 return {
  dependency_drift, superseded_active, explicit_contradictions, drifted_fact_ids,
  summary: {
   dependency_drift: dependency_drift.length,
   superseded_active: superseded_active.length,
   explicit_contradictions: explicit_contradictions.length,
   drifted_facts: drifted_fact_ids.length
  }
 };
}

/**
 * Resolve the transitive depends_on closure of seed facts for the Context Compiler.
 * Deterministic topological order: dependencies before dependents; cycles and depth are bounded.
 */
export function resolveDependencyClosure(seedIds, rowsById, { maxDepth = 8 } = {}) {
 if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) fail('INVALID_ARGUMENTS');
 const rows = rowsById instanceof Map ? rowsById : new Map(Object.entries(isPlainObject(rowsById) ? rowsById : {}));
 const seeds = Array.isArray(seedIds) ? seedIds : Array.from(seedIds ?? []);
 const seedSet = new Set(seeds);
 const state = new Map(), stack = [], ordered = [], added = new Set(), missing = new Set(), cycles = new Map();

 const dependenciesOf = id => {
  const row = rows.get(id);
  if (!isPlainObject(row)) return [];
  const payload = payloadOf(row);
  const links = Array.isArray(payload.links) ? payload.links : [];
  const deps = new Set();
  for (const link of links) {
   if (isPlainObject(link) && link.type === 'depends_on' && typeof link.target_id === 'string') deps.add(link.target_id);
  }
  return [...deps].sort(cmp);
 };

 // Minimum depth at which each node is reachable from any seed within maxDepth.
 // Precomputing this avoids permanently marking a node complete when it was first reached at the limit.
 const depthOf = new Map(), queue = [];
 for (const seed of seeds) {
  if (!rows.has(seed)) { missing.add(seed); continue; }
  if (!depthOf.has(seed)) { depthOf.set(seed, 0); queue.push(seed); }
 }
 for (let i = 0; i < queue.length; i++) {
  const id = queue[i], depth = depthOf.get(id);
  if (depth >= maxDepth) continue;
  for (const dep of dependenciesOf(id)) {
   if (!rows.has(dep)) { missing.add(dep); continue; }
   if (!depthOf.has(dep)) { depthOf.set(dep, depth + 1); queue.push(dep); }
  }
 }

 const visit = id => {
  if (!rows.has(id)) { missing.add(id); return; }
  const current = state.get(id);
  if (current === 1) {
   const index = stack.lastIndexOf(id);
   if (index !== -1) {
    const cycle = stack.slice(index);
    let min = 0;
    for (let i = 1; i < cycle.length; i++) if (cmp(cycle[i], cycle[min]) < 0) min = i;
    const rotated = [...cycle.slice(min), ...cycle.slice(0, min)];
    const closed = [...rotated, rotated[0]];
    const key = closed.join('\0');
    if (!cycles.has(key)) cycles.set(key, closed);
   }
   return;
  }
  if (current === 2) return;
  state.set(id, 1);
  stack.push(id);
  if ((depthOf.get(id) ?? maxDepth) < maxDepth) for (const dep of dependenciesOf(id)) visit(dep);
  stack.pop();
  state.set(id, 2);
  ordered.push(id);
  if (!seedSet.has(id)) added.add(id);
 };

 for (const seed of seeds) visit(seed);
 const depth_truncated = ordered
  .filter(id => rows.has(id) && depthOf.get(id) === maxDepth && dependenciesOf(id).length > 0)
  .sort(cmp);
 return {
  ordered_ids: ordered,
  dependencies_added: [...added].sort(cmp),
  missing_dependencies: [...missing].sort(cmp),
  depth_truncated,
  cycles: [...cycles.values()].sort((a, b) => cmp(a.join('\0'), b.join('\0')))
 };
}
