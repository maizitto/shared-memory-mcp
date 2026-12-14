/**
 * Local MCP runtime: the same ledger and MCP boundary as the Worker, on a local SQLite file.
 * The assistant principal can read and propose. It never holds memory:approve: approval is a
 * separate step the owner performs with `shared-memory review`.
 */
import { handleMemoryMcp } from '../src/memory/mcp.mjs';
import { DEFAULT_COLLECTION, LOCAL_OWNER, parseCollections } from './db.mjs';
import { ollamaEmbeddingProvider, sqliteVectorStore, syncLocalEmbeddings } from './ollama.mjs';

export const APPROVAL_HINT = 'Ask the owner to run "shared-memory review" in their own terminal and approve the proposal there.';
export const LOCAL_PROPOSAL_TTL_MS = 7 * 86400000;

/** Assistant side. Scopes are fixed here and never taken from tool arguments. */
export function assistantPrincipal({ client = 'stdio', collections = [DEFAULT_COLLECTION] } = {}) {
  return { owner_id: LOCAL_OWNER, subject: `connection:${client}`, scopes: ['memory:read', 'memory:write'], collections: parseCollections(collections) };
}

/** Owner side, used only by the interactive review command. */
export function ownerPrincipal({ collections = [DEFAULT_COLLECTION] } = {}) {
  return { owner_id: LOCAL_OWNER, subject: 'local-owner:review', scopes: ['memory:read', 'memory:approve', 'memory:purge', 'memory:export'], collections: parseCollections(collections) };
}

/**
 * Search is lexical (BM25 over the live facts, no index to build) by default.
 * When `ollamaModel` is given, local semantic + hybrid search runs via Ollama over SQLite vectors.
 */
export function createLocalContext(db, options = {}) {
  const cols = parseCollections(options.collections);
  if (options.ollamaModel || options.embedding?.fingerprint) {
    const embedding = options.embedding ?? ollamaEmbeddingProvider({
      model: options.ollamaModel,
      host: options.ollamaHost,
      allowRemote: options.allowRemoteOllama,
      fetchImpl: options.fetchImpl
    });
    const vectors = options.vectors ?? sqliteVectorStore(db);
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
  if (context.embedding?.fingerprint && context.vectors) {
    try {
      const parsed = JSON.parse(line);
      const isHybridSearch = parsed?.method === 'tools/call'
        && parsed?.params?.name === 'search_facts'
        && !['lexical', 'exact'].includes(parsed?.params?.arguments?.mode);
      const isTopicPrompt = parsed?.method === 'prompts/get'
        && parsed?.params?.name === 'memory-context'
        && String(parsed?.params?.arguments?.topic ?? '').trim().length >= 2;
      if (isHybridSearch || isTopicPrompt) {
        await syncLocalEmbeddings(context.db, {
          embedding: context.embedding,
          vectors: context.vectors,
          collections: context.principal.collections
        }).catch(() => {});
      }
    } catch { /* invalid JSON is handled by handleMemoryMcp below */ }
  }
  let request;
  try {
    request = new Request('http://localhost/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: line });
  } catch { return null; }
  const response = await handleMemoryMcp(request, context);
  if (response.status === 202) return null;
  return await response.text();
}
