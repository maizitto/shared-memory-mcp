/**
 * Local MCP runtime: the same ledger and MCP boundary as the Worker, on a local SQLite file.
 * The assistant principal can read and propose. It never holds memory:approve: approval is a
 * separate step the owner performs with `shared-memory review`.
 */
import { handleMemoryMcp } from '../src/memory/mcp.mjs';
import { DEFAULT_COLLECTION, LOCAL_OWNER, parseCollections, parseOwnerCollections } from './db.mjs';
import { verifyFactAttestation, ATTESTATION_MODES } from '../src/memory/attestation.mjs';
import { recordFactRead, recordSearchHits } from './usage.mjs';
import { ollamaEmbeddingProvider, sqliteVectorStore } from './ollama.mjs';

export const APPROVAL_HINT = 'Ask the owner to run "shared-memory review" in their own terminal and approve the proposal there.';
export const LOCAL_PROPOSAL_TTL_MS = 7 * 86400000;

/** Assistant side. Scopes are fixed here and never taken from tool arguments. */
export function assistantPrincipal({ client = 'stdio', collections = [DEFAULT_COLLECTION] } = {}) {
  return { owner_id: LOCAL_OWNER, subject: `connection:${client}`, scopes: ['memory:read', 'memory:write'], collections: parseCollections(collections) };
}

/** Owner side, used only by the interactive review command. */
export function ownerPrincipal({ collections = [DEFAULT_COLLECTION] } = {}) {
  return { owner_id: LOCAL_OWNER, subject: 'local-owner:review', scopes: ['memory:read', 'memory:approve', 'memory:purge', 'memory:export'], collections: parseOwnerCollections(collections) };
}

/**
 * Search is lexical (BM25 over the live facts, no index to build) by default.
 * When `ollamaModel` is given, local semantic + hybrid search runs via Ollama over SQLite vectors.
 */
export function createLocalContext(db, options = {}) {
  const attestationMode = options.attestationMode ?? 'off';
  if (!ATTESTATION_MODES.includes(attestationMode)) throw new Error('INVALID_ATTESTATION_MODE');
  const context = buildLocalContext(db, options);
  context.attestationMode = attestationMode;
  return context;
}

function buildLocalContext(db, options) {
  const cols = parseCollections(options.collections);
  if (options.ollamaModel || options.embedding?.fingerprint) {
    const embedding = options.embedding ?? ollamaEmbeddingProvider({
      model: options.ollamaModel,
      host: options.ollamaHost,
      allowRemote: options.allowRemoteOllama,
      fetchImpl: options.fetchImpl
    });
    const vectors = options.vectors ?? sqliteVectorStore(db, { embedding });
    return {
      db,
      principal: assistantPrincipal({ client: options.client, collections: cols }),
      allowedOrigins: [],
      approvalHint: APPROVAL_HINT,
      proposalTtlMs: options.proposalTtlMs ?? LOCAL_PROPOSAL_TTL_MS,
      defaultSearchMode: options.defaultSearchMode ?? 'hybrid',
      minSimilarity: options.minSimilarity ?? 0.35,
      semanticCollections: cols,
      lexicalIndex: false,
      embedding,
      vectors
    };
  }
  return {
    db,
    principal: assistantPrincipal({ client: options.client, collections: cols }),
    allowedOrigins: [],
    approvalHint: APPROVAL_HINT,
    proposalTtlMs: options.proposalTtlMs ?? LOCAL_PROPOSAL_TTL_MS,
    defaultSearchMode: 'lexical',
    lexicalIndex: false,
    // No embeddings locally. A null fingerprint is what makes the lexical path report no pending facts.
    embedding: { fingerprint: null, embed: async () => { throw new Error('no embeddings in local mode'); } }
  };
}

/** One JSON-RPC message in, at most one out. Notifications (no id) produce no output. */
export async function handleLine(line, context) {
  let request;
  try {
    request = new Request('http://localhost/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: line });
  } catch { return null; }
  const response = await handleMemoryMcp(request, context);
  if (response.status === 202) return null;
  let text = await response.text();
  const mode = context.attestationMode ?? 'off';
  if (mode !== 'off') text = await applyAttestation(text, line, context, mode);
  // Local usage telemetry is best effort: it must never make a read fail.
  try { await recordUsageFromResponse(line, text, context); } catch { /* best effort */ }
  return text;
}

/** Update local-only usage counters after a successful read tool response. */
async function recordUsageFromResponse(line, text, context) {
  let message, body;
  try { message = JSON.parse(line); body = JSON.parse(text); } catch { return; }
  if (message?.method !== 'tools/call') return;
  const tool = message.params?.name;
  if (tool !== 'get_fact' && tool !== 'search_facts') return;
  const result = body?.result;
  if (!result || result.isError) return;
  const data = result.structuredContent;
  if (!data || typeof data !== 'object' || data.error) return;
  const owner = context.principal?.owner_id;
  if (typeof owner !== 'string') return;
  if (tool === 'get_fact') {
    if (typeof data.id !== 'string' || typeof data.collection !== 'string') return;
    await recordFactRead(context.db, { owner_id: owner, collection_id: data.collection, fact_id: data.id });
    return;
  }
  const collection = typeof data.collection === 'string' ? data.collection : message.params?.arguments?.collection;
  const candidates = Array.isArray(data.candidates) ? data.candidates : [];
  if (typeof collection !== 'string' || !candidates.length) return;
  const factIds = candidates.map(candidate => candidate?.id).filter(id => typeof id === 'string');
  if (!factIds.length) return;
  await recordSearchHits(context.db, { owner_id: owner, collection_id: collection, fact_ids: factIds });
}

const READ_TOOLS = new Set(['get_fact', 'list_facts', 'search_facts']);

/** Check every fact a read tool is about to return against its signed receipt. Tampered text is never passed on. */
async function applyAttestation(text, line, context, mode) {
  let message, body;
  try { message = JSON.parse(line); body = JSON.parse(text); } catch { return text; }
  if (message?.method !== 'tools/call' || !READ_TOOLS.has(message.params?.name) || !body?.result || body.result.isError) return text;
  const tool = message.params.name, data = body.result.structuredContent;
  const owner = context.principal.owner_id;
  const check = async (collection, id, version) => {
    try { return await verifyFactAttestation(context.db, owner, collection, id, version); }
    catch { return { status: 'tampered', reason: 'VERIFY_FAILED' }; }
  };
  const view = a => ({ status: a.status, ...(a.key_id ? { key_id: a.key_id } : {}), ...(a.reason ? { reason: a.reason } : {}) });
  const reply = out => {
    body.result = { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, isError: false };
    return JSON.stringify(body);
  };
  const refuse = (reason, status) => {
    const out = { error: 'TAMPERED_RECORD', reason, attestation_status: status };
    body.result = { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, isError: true };
    return JSON.stringify(body);
  };
  if (tool === 'get_fact') {
    const a = await check(data.collection, data.id, data.version);
    if (mode === 'strict' && a.status !== 'verified') return refuse(a.reason ?? a.status, a.status);
    return reply({ ...data, attestation: view(a) });
  }
  const key = tool === 'list_facts' ? 'facts' : 'candidates';
  const kept = [];
  let blocked = 0;
  for (const fact of data[key] ?? []) {
    const a = await check(fact.collection ?? message.params.arguments?.collection, fact.id, fact.version);
    if (mode === 'strict' && a.status !== 'verified') { blocked++; continue; }
    kept.push({ ...fact, attestation: view(a) });
  }
  const out = { ...data, [key]: kept };
  if (mode === 'strict') out.tampered_blocked_count = blocked;
  return reply(out);
}
