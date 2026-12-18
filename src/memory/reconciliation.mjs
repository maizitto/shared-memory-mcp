/**
 * Explicit fork reconciliation protocol (M01): choose a verifiable source replica as the chain
 * of record, restore it into a fresh replica (recovery/verifiable.mjs), then turn the old local
 * divergent facts into pending proposals on top of the verified source tip. After the owner
 * approves them the new successor receipts chain onto the source tip and sync cleanly back.
 * Never rewrites an existing chain link and never auto-approves a fact.
 */
import {MemoryError, authorize, identifier, strict, proposeFact, PROPOSAL_TTL_MS} from './ledger.mjs';
import {validateCollectionExport} from './recovery/archive.mjs';
import {validateVerifiableExport} from './recovery/verifiable.mjs';

export const RECONCILE_FORMAT = 'shared-memory-reconcile-v1';
const fail = code => { throw new MemoryError(code); };
const isObj = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const semantic = fact => JSON.stringify({
  id: fact.id, deleted: fact.deleted, content: fact.versions.at(-1)?.payload?.content,
  source: fact.versions.at(-1)?.payload?.source, observed_at: fact.versions.at(-1)?.payload?.observed_at,
  valid_from: fact.versions.at(-1)?.payload?.valid_from, expires_at: fact.versions.at(-1)?.payload?.expires_at ?? null,
  links: fact.versions.at(-1)?.payload?.links ?? [], witnesses: fact.versions.at(-1)?.payload?.witnesses ?? []
});

/**
 * Turn divergent local facts into pending proposals against an authoritative verified source archive.
 * The source must be a persistent-memory-verifiable-export; its canonical rows, signatures and chain are verified first.
 */
export async function proposeReconcileFromSource(db, principal, args = {}) {
  strict(args, ['source', 'local', 'collection', 'proposalTtlMs'], ['source', 'local', 'collection']);
  const [owner, collection] = authorize(principal, args.collection, 'memory:write');
  const proposalTtlMs = args.proposalTtlMs ?? PROPOSAL_TTL_MS;
  if (!Number.isSafeInteger(proposalTtlMs) || proposalTtlMs <= 0) fail('INVALID_ARGUMENTS');
  const restorePrincipal = { owner_id: owner, subject: principal.subject, collections: [collection], scopes: ['memory:restore'] };
  let sourceSummary;
  try { sourceSummary = await validateVerifiableExport(restorePrincipal, args.source); }
  catch { fail('INVALID_RECONCILE_SOURCE'); }
  try { await validateCollectionExport(restorePrincipal, args.local); }
  catch { fail('INVALID_RECONCILE_LOCAL'); }
  if (args.source.owner_id !== owner || args.source.collection !== collection || args.local.owner_id !== owner || args.local.collection !== collection) {
    fail('INVALID_RECONCILE_SOURCE');
  }

  const sourceFacts = new Map(args.source.facts.map(f => [f.id, f]));
  const sourcePurged = new Set(args.source.purged.map(p => p.fact_id));
  const proposals = [], skipped = [];
  for (const localFact of args.local.facts) {
    const localPayload = localFact.versions.at(-1).payload;
    const sourceFact = sourceFacts.get(localFact.id);
    if (sourcePurged.has(localFact.id)) { skipped.push({ fact_id: localFact.id, reason: 'SOURCE_PURGED' }); continue; }
    if (localFact.deleted) {
      if (!sourceFact || sourceFact.deleted) continue;
      const result = await proposeFact(db, principal, {
        collection, fact_id: localFact.id, operation: 'delete', expected_version: sourceFact.head_version
      }, { proposalTtlMs });
      proposals.push({ change: 'delete', fact_id: localFact.id, expected_version: sourceFact.head_version, proposal_id: result.proposal_id, status: result.status, digest: result.digest });
      continue;
    }
    if (sourceFact && !sourceFact.deleted && semantic(sourceFact) === semantic(localFact)) continue;
    const expectedVersion = sourceFact ? sourceFact.head_version : 0;
    const result = await proposeFact(db, principal, {
      collection, fact_id: localFact.id, operation: 'put', expected_version: expectedVersion,
      content: localPayload.content, source: localPayload.source,
      observed_at: localPayload.observed_at, valid_from: localPayload.valid_from, expires_at: localPayload.expires_at ?? null,
      ...(localPayload.links !== undefined && { links: localPayload.links }),
      ...(localPayload.witnesses !== undefined && { witnesses: localPayload.witnesses })
    }, { proposalTtlMs });
    proposals.push({ change: sourceFact ? 'update' : 'add', fact_id: localFact.id, expected_version: expectedVersion, proposal_id: result.proposal_id, status: result.status, digest: result.digest });
  }
  return {
    format: RECONCILE_FORMAT, collection,
    source_tip_seq: sourceSummary.tip_seq, source_tip_hash: sourceSummary.tip_hash,
    source_verified_count: sourceSummary.verified_count, source_unsigned_count: sourceSummary.unsigned_count,
    required_successor_seq: sourceSummary.tip_seq + 1,
    proposals, skipped
  };
}
