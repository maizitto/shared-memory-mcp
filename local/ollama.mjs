/**
 * Optional local semantic embeddings via Ollama + cosine similarity over local SQLite vectors.
 * Zero npm runtime dependencies: talks to loopback Ollama over HTTP (or custom host with opt-in)
 * and reuses src/memory/indexer.mjs so chunking, versioning and purge semantics match the cloud runtime.
 */
import { runIndexJob } from '../src/memory/indexer.mjs';
import { identifier, MemoryError } from '../src/memory/ledger.mjs';
import { DEFAULT_COLLECTION, LOCAL_OWNER, parseCollections } from './db.mjs';
import { embeddingsDisabled } from './embeddings/resolve.mjs';

export const DEFAULT_OLLAMA_HOST = 'http://127.0.0.1:11434';
/** What a search may spend bringing the index up to date. `reindex` and `embeddings on` have no limit. */
export const QUERY_INDEX_BUDGET_MS = 8_000;
// Checked inside the writing statement itself, so nothing comes back after `embeddings off` returned.
const BUILTIN_ALLOWED = `NOT EXISTS(SELECT 1 FROM memory_local_settings WHERE owner_id='${LOCAL_OWNER}' AND key='embeddings' AND value='off')`;
const isBuiltin = fingerprint => String(fingerprint ?? '').startsWith('builtin:');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Validate an Ollama base URL. Defaults to loopback-only so local private facts
 * cannot be sent off-machine without an explicit opt-in (`allowRemote: true`).
 */
export function validateOllamaHost(host = DEFAULT_OLLAMA_HOST, { allowRemote = false } = {}) {
  let url;
  try {
    url = new URL(String(host || DEFAULT_OLLAMA_HOST));
  } catch {
    throw new Error(`Invalid Ollama host URL: ${host}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Ollama host must use http or https (got ${url.protocol})`);
  }
  if (url.username || url.password) {
    throw new Error('Ollama host URL must not contain credentials');
  }
  if (!allowRemote && !LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error(`Refusing non-loopback Ollama host "${url.hostname}". Pass --allow-remote-ollama to opt in.`);
  }
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path}`;
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return -1;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (!normA || !normB) return -1;
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Number.isFinite(sim) ? sim : -1;
}

/**
 * Build an embedding provider compatible with src/memory/indexer.mjs and src/memory/search.mjs.
 * Calls POST /api/embed first and falls back to POST /api/embeddings if /api/embed returns 404.
 */
export function ollamaEmbeddingProvider({ model, host = DEFAULT_OLLAMA_HOST, allowRemote = false, fetchImpl = fetch, timeoutMs = 10_000, refreshBeforeEmbed = false } = {}) {
  const cleanModel = String(model ?? '').trim();
  if (!cleanModel || cleanModel.length > 80 || /\s/.test(cleanModel)) {
    throw new Error('Invalid Ollama model name');
  }
  const baseUrl = validateOllamaHost(host, { allowRemote });
  // Never follow a redirect with the original POST body. Bound the response
  // (including JSON body reads) well within the indexer's 30 second lease.
  const request = (path, init = {}, limit = timeoutMs) => fetchImpl(baseUrl + path, {
    ...init, redirect: 'error', signal: AbortSignal.timeout(Math.max(1, Math.min(limit, timeoutMs)))
  });
  let fingerprint = `ollama:${cleanModel}`;
  let dims = null;

  // An Ollama tag may be updated without changing its name or dimensions.
  // Older compatible servers may expose only the embedding endpoints.
  async function refreshModel({ timeoutMs: limit } = {}) {
    const res = await request('/api/tags', {}, limit);
    let digest;
    if (res.ok) {
      const { models } = await res.json();
      digest = models?.find(m => [m.name, m.model].some(name =>
        name === cleanModel || name === cleanModel + ':latest'))?.digest;
    } else if (![404, 405].includes(res.status)) {
      throw new Error(`Ollama returned ${res.status}`);
    }
    fingerprint = `ollama:${cleanModel}` + (digest ? `@${digest}` : '');
  }

  const validateVectors = (rows, expectedCount) => {
    if (!Array.isArray(rows) || rows.length !== expectedCount) throw new Error('Invalid embedding response');
    const result = rows.map(values => {
      if ((!Array.isArray(values) && !ArrayBuffer.isView(values)) || values.length < 1) {
        throw new Error('Invalid embedding response');
      }
      if (values.length !== rows[0].length) throw new Error('Invalid embedding response');
      const copy = new Array(values.length);
      let nonzero = false;
      for (let i = 0; i < values.length; i++) {
        const value = values[i];
        if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid embedding response');
        copy[i] = value;
        if (value !== 0) nonzero = true;
      }
      if (!nonzero) throw new Error('Invalid embedding response');
      return copy;
    });
    dims = result[0].length;
    return result;
  };

  const embedMany = async (texts, { timeoutMs: limit } = {}) => {
    if (!Array.isArray(texts) || !texts.length || texts.length > 32 || texts.some(t => typeof t !== 'string' || !t)) {
      throw new Error('Invalid embedding input');
    }
    const res = await request('/api/embed', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: cleanModel, input: texts })
    }, limit);
    if (res.status === 404) {
      const legacyRows = await Promise.all(texts.map(async prompt => {
        const legRes = await request('/api/embeddings', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: cleanModel, prompt })
        }, limit);
        if (!legRes.ok) throw new Error(`Ollama returned ${legRes.status}`);
        const payload = await legRes.json();
        return payload?.embedding;
      }));
      return validateVectors(legacyRows, texts.length);
    }
    if (!res.ok) throw new Error(`Ollama returned ${res.status}`);
    const payload = await res.json();
    return validateVectors(payload?.embeddings, texts.length);
  };

  return {
    get fingerprint() { return fingerprint; },
    refreshModel,
    get dimensions() { return dims; },
    embedMany,
    async embed(text, { timeoutMs: limit, refresh = refreshBeforeEmbed } = {}) {
      // Read-only search skips syncLocalEmbeddings, which ordinarily resolves
      // the model fingerprint. Resolve it before embedding instead, so query
      // vectors are matched only against stored vectors from that model tag.
      if (refresh) await refreshModel({ timeoutMs: limit });
      return (await embedMany([text], { timeoutMs: limit }))[0];
    }
  };
}

/** SQLite-backed vector index matching the Vectorize surface used by indexer.mjs and search.mjs. */
export function sqliteVectorStore(db, { embedding, refreshOnQuery = true, budgetMs = QUERY_INDEX_BUDGET_MS, mayIndex } = {}) {
  // One budget for all the queries of this store: a search across collections does not get it once each.
  let spent = 0;
  return {
    async upsert(items) {
      if (!Array.isArray(items) || !items.length) return;
      const statements = items.map(item => {
        const meta = item.metadata ?? {};
        return db.prepare(`INSERT OR REPLACE INTO local_memory_vectors
          (id, namespace, owner_id, collection_id, fact_id, version, chunk, embedding_version, dimensions, values_json)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${isBuiltin(meta.embedding_version) ? ` WHERE ${BUILTIN_ALLOWED}` : ''}`)
          .bind(
            item.id,
            item.namespace,
            meta.owner_id,
            meta.collection_id,
            meta.fact_id,
            meta.version,
            meta.chunk ?? 0,
            meta.embedding_version,
            item.values.length,
            JSON.stringify(item.values)
          );
      });
      // Throwing keeps the indexer from recording the fact as indexed.
      if ((await db.batch(statements)).some(result => result?.meta?.changes === 0)) throw new Error('EMBEDDINGS_OFF');
    },

    async deleteByIds(ids) {
      if (!Array.isArray(ids) || !ids.length) return;
      for (let i = 0; i < ids.length; i += 40) {
        const chunk = ids.slice(i, i + 40);
        const marks = chunk.map(() => '?').join(',');
        await db.prepare(`DELETE FROM local_memory_vectors WHERE id IN (${marks})`).bind(...chunk).run();
      }
    },

    async query(values, { namespace, topK = 50, filter = {} } = {}) {
      // Only searchFacts reaches this point, after authorization, argument
      // validation and exact ID lookup. Never pre-index unrelated collections.
      if (embedding && refreshOnQuery && (!mayIndex || mayIndex())) {
        const started = performance.now();
        // An incomplete index is no reason to drop the vectors that exist: pending_current_facts tells what is missing.
        await syncLocalEmbeddings(db, {
          embedding, owner_id: identifier(filter.owner_id),
          collections: [identifier(filter.collection_id)], dimensions: values.length,
          budgetMs: Math.max(0, budgetMs - spent), mayIndex
        });
        spent += performance.now() - started;
        filter = { ...filter, embedding_version: embedding.fingerprint };
      }
      const clauses = ['namespace=?'];
      const args = [namespace];
      if (filter.embedding_version) {
        clauses.push('embedding_version=?');
        args.push(filter.embedding_version);
      }
      if (filter.owner_id) {
        clauses.push('owner_id=?');
        args.push(filter.owner_id);
      }
      if (filter.collection_id) {
        clauses.push('collection_id=?');
        args.push(filter.collection_id);
      }
      const rows = (await db.prepare(`SELECT * FROM local_memory_vectors WHERE ${clauses.join(' AND ')}`).bind(...args).all()).results ?? [];
      const matches = [];
      for (const row of rows) {
        if (filter.kind && filter.kind !== 'fact') continue;
        let vec;
        try { vec = JSON.parse(row.values_json); } catch { continue; }
        if (!Array.isArray(vec) || vec.length !== values.length) continue;
        const score = cosineSimilarity(values, vec);
        if (score < -1 || !Number.isFinite(score)) continue;
        matches.push({
          id: row.id,
          score,
          metadata: {
            kind: 'fact',
            owner_id: row.owner_id,
            collection_id: row.collection_id,
            fact_id: row.fact_id,
            version: row.version,
            chunk: row.chunk,
            embedding_version: row.embedding_version
          }
        });
      }
      matches.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
      return { matches: matches.slice(0, topK) };
    }
  };
}

/**
 * Clean up stale/purged vector rows and embed any live facts whose current version or
 * embedding_fingerprint is not yet stored in `local_memory_vectors`.
 */
export async function syncLocalEmbeddings(db, {
  embedding,
  vectors = sqliteVectorStore(db),
  owner_id = LOCAL_OWNER,
  collections = [DEFAULT_COLLECTION],
  dimensions = null,
  force = false,
  onProgress,
  budgetMs = null,
  mayIndex = null
} = {}) {
  if (!embedding?.fingerprint) throw new MemoryError('INVALID_ARGUMENTS');
  identifier(owner_id);
  const cols = parseCollections(collections);
  const marks = cols.map(() => '?').join(',');
  const builtin = isBuiltin(embedding.fingerprint);
  const off = () => builtin && embeddingsDisabled(db);
  const deadline = budgetMs === null ? null : performance.now() + budgetMs;
  const expired = () => deadline !== null && performance.now() >= deadline;
  const limit = () => deadline === null ? {} : { timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())) };
  // The indexer's view of the provider: no call outlasts the budget, and the model is resolved once, below.
  const bounded = {
    get fingerprint() { return embedding.fingerprint; },
    get dimensions() { return embedding.dimensions; },
    embed: text => embedding.embed(text, { ...limit(), refresh: false }),
    ...(embedding.embedMany && { embedMany: texts => embedding.embedMany(texts, limit()) })
  };

  // Always prune vectors belonging to deleted, purged, or superseded versions.
  await db.prepare(`DELETE FROM local_memory_vectors
    WHERE owner_id=? AND collection_id IN (${marks}) AND NOT EXISTS (
      SELECT 1 FROM memory_facts f
      WHERE f.owner_id=local_memory_vectors.owner_id
        AND f.collection_id=local_memory_vectors.collection_id
        AND f.id=local_memory_vectors.fact_id
        AND f.version=local_memory_vectors.version
        AND f.deleted=0
    )`).bind(owner_id, ...cols).run();

  if (off()) return { queued: 0, indexed: 0, status: 'off', error_code: 'EMBEDDINGS_OFF' };
  try { await embedding.refreshModel?.(limit()); }
  catch { return { queued: 0, indexed: 0, status: 'retry_pending', error_code: 'EMBEDDING_UNAVAILABLE', unavailable: true }; }

  const missing = async (rebuild, width) => (await db.prepare(`SELECT f.collection_id, f.id, f.version FROM memory_facts f
    WHERE f.owner_id=? AND f.collection_id IN (${marks}) AND f.deleted=0
      AND (
        ? OR f.indexed_version != f.version
        OR f.indexed_fingerprint IS NOT ?
        OR EXISTS (
          SELECT 1 FROM memory_index_jobs j
          WHERE j.owner_id=f.owner_id AND j.collection_id=f.collection_id AND j.fact_id=f.id
            AND j.version=f.version AND j.state!='done'
        )
        OR NOT EXISTS (
          SELECT 1 FROM local_memory_vectors v
          WHERE v.owner_id=f.owner_id AND v.collection_id=f.collection_id AND v.fact_id=f.id AND v.version=f.version AND v.embedding_version=?
            AND (? IS NULL OR v.dimensions=?)
        )
      )`)
    .bind(owner_id, ...cols, Number(rebuild), embedding.fingerprint, embedding.fingerprint, width, width).all()).results ?? [];
  const unindexed = await missing(force, dimensions);
  const allowed = builtin ? ` AND ${BUILTIN_ALLOWED}` : '';

  for (const row of unindexed) {
    // local_job_done AFTER INSERT trigger sets state='done' immediately on insert,
    // so run an explicit UPDATE afterwards (updates do not fire AFTER INSERT) to queue the job.
    await db.prepare(`INSERT INTO memory_index_jobs(owner_id, collection_id, fact_id, version, operation)
      SELECT ?,?,?,?,'put' WHERE true${allowed} ON CONFLICT(owner_id, collection_id, fact_id, version) DO NOTHING`)
      .bind(owner_id, row.collection_id, row.id, row.version).run();
    // A competing search must not reset an active lease or defeat backoff.
    // runIndexJob atomically claims expired leases itself.
    await db.prepare(`UPDATE memory_index_jobs
      SET state='pending', available_at_ms=0, last_error_code=NULL
      WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?
        AND operation='put' AND (state='done' OR (? AND state='pending'))${allowed}`)
      .bind(owner_id, row.collection_id, row.id, row.version, Number(force)).run();
  }

  let indexed = 0;
  let lastError = null, unavailable = false;
  // Every waiting job is claimed at most once: a failed one gets a later time and sorts behind the rest.
  const steps = (await db.prepare(`SELECT COUNT(*) AS n FROM memory_index_jobs WHERE owner_id=? AND collection_id IN (${marks}) AND state!='done'`)
    .bind(owner_id, ...cols).first()).n;
  for (let i = 0; i < steps; i++) {
    if (off()) { lastError ??= 'EMBEDDINGS_OFF'; break; }
    if (mayIndex && !mayIndex()) { lastError ??= 'INDEX_NOT_ALLOWED'; break; }
    if (expired()) { lastError ??= 'INDEX_BUDGET'; break; }
    const res = await runIndexJob(db, { embedding: bounded, vectors, owner_id, collections: cols });
    if (res.status === 'indexed' || res.status === 'deleted' || res.status === 'purged') { indexed++; onProgress?.(indexed); }
    if (res.status === 'idle') break;
    if (res.status === 'lease_lost') lastError ??= 'INDEX_LEASE_LOST';
    if (res.status === 'retry_pending') {
      lastError ??= res.error_code ?? 'EMBEDDING_UNAVAILABLE';
      if (res.error_code !== 'EMBEDDING_UNAVAILABLE') break;
      // One fact that cannot be embedded must not hold back the others; a model that answers nothing ends the pass.
      // Out of budget there is no time left to ask: a probe would only start the model to stop it again.
      if (expired()) break;
      try { await bounded.embed('ready'); }
      catch { unavailable = !expired(); break; }
    }
  }

  // Idle can mean another process owns the lease, or a retry is not yet due.
  // Vector IDs are deterministic per version/chunk, so upsert replaces the
  // previous model. A blanket delete here could erase another worker's output.
  if (!lastError && (await missing(false, dimensions ?? embedding.dimensions ?? null)).length) lastError = 'INDEX_INCOMPLETE';

  return {
    queued: unindexed.length,
    indexed,
    status: lastError ? 'retry_pending' : 'ok',
    error_code: lastError,
    ...(unavailable && { unavailable })
  };
}
