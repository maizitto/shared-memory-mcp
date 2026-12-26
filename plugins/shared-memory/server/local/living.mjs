/** Owner CLI helpers for living memory: doctor report text, relative --since, context. No fact is ever changed here; `context
 * --topic` may bring the search index up to date. */
import { currentRows } from '../src/memory/ledger.mjs';
import { diagnoseCollection, DEFAULT_STALE_DAYS, DEFAULT_EXPIRING_DAYS } from '../src/memory/living.mjs';
import { getMemoryChanges } from '../src/memory/changes.mjs';
import { buildMemoryContext, DEFAULT_BUDGET_TOKENS, estimateTokens } from '../src/memory/context.mjs';
import { workspaceWarnings } from './auto-evidence.mjs';
import { createLocalContext, resolveLocalAttestationMode } from './runtime.mjs';
import { evaluateCollectionWorkspaceWitnesses } from './witnesses.mjs';
import { getUsageReport } from './usage.mjs';
import { sanitize } from './review.mjs';
import { loadSigningFailures } from './signing-trace.mjs';

/** `--since` as typed: an ISO date/date-time, or a relative age such as 90m, 24h, 7d. */
export function resolveSince(text, now = Date.now()) {
  const m = /^(\d{1,4})([mhd])$/.exec(String(text).trim());
  if (!m) return String(text).trim();
  return new Date(now - Number(m[1]) * { m: 60000, h: 3600000, d: 86400000 }[m[2]]).toISOString();
}

/**
 * Read-only aggregate of signed/unsigned receipts and purges; never claims signatures were verified here.
 * Unsigned items are split into observed post-commit signing failures (durable local trace), intentional
 * --unsigned (approval/purge metadata) and legacy/unknown (including a crash before a trace could be written).
 */
export async function attestationCounts(db, owner, collection) {
  try {
    const receiptTotal = Number((await db.prepare('SELECT COUNT(*) AS n FROM memory_receipts WHERE owner_id=? AND collection_id=?')
      .bind(owner, collection).first())?.n ?? 0);
    const unsignedReceipts = (await db.prepare(`SELECT r.request_id,r.actor,a.approved_by
      FROM memory_receipts r
      LEFT JOIN memory_receipt_attestations att ON att.owner_id=r.owner_id AND att.collection_id=r.collection_id AND att.request_id=r.request_id
      LEFT JOIN memory_approvals a ON a.id=r.approval_id AND a.owner_id=r.owner_id AND a.collection_id=r.collection_id
      WHERE r.owner_id=? AND r.collection_id=? AND att.request_id IS NULL`).bind(owner, collection).all()).results ?? [];
    let purgeTotal = 0, unsignedPurges = [];
    try {
      purgeTotal = Number((await db.prepare('SELECT COUNT(*) AS n FROM memory_purges WHERE owner_id=? AND collection_id=?')
        .bind(owner, collection).first())?.n ?? 0);
      unsignedPurges = (await db.prepare(`SELECT p.fact_id,p.purged_by
        FROM memory_purges p
        LEFT JOIN memory_purge_attestations pa ON pa.owner_id=p.owner_id AND pa.collection_id=p.collection_id AND pa.fact_id=p.fact_id
        WHERE p.owner_id=? AND p.collection_id=? AND pa.fact_id IS NULL`).bind(owner, collection).all()).results ?? [];
    } catch { /* older schema without purge attestations */ }
    const failures = await loadSigningFailures(db, owner, collection);
    let observed = 0, voluntary = 0, unknown = 0;
    for (const row of unsignedReceipts) {
      const intentional = String(row.approved_by ?? '').endsWith(':unsigned') || String(row.actor ?? '').endsWith(':unsigned');
      if (intentional) voluntary++;
      else if (failures.receipt.has(row.request_id)) observed++;
      else unknown++;
    }
    for (const row of unsignedPurges) {
      if (String(row.purged_by ?? '').endsWith(':unsigned')) voluntary++;
      else if (failures.purge.has(row.fact_id)) observed++;
      else unknown++;
    }
    const total = receiptTotal + purgeTotal;
    const unsigned = unsignedReceipts.length + unsignedPurges.length;
    return {
      receipt_count: total, signed_count: Math.max(0, total - unsigned), unsigned_count: unsigned,
      unsigned_observed_failure_count: observed, unsigned_voluntary_count: voluntary, unsigned_legacy_unknown_count: unknown
    };
  } catch { return null; }
}

/** Only SELECTs: facts, versions, proposals and receipts are not modified. */
export async function runDoctor(db, principal, collections, {
  staleDays = DEFAULT_STALE_DAYS, expiringDays = DEFAULT_EXPIRING_DAYS, now = Date.now(),
  workspaceDir, includeUsage = false, unusedDays = 90, relationLimits, attestationMode
} = {}) {
  const mode = resolveLocalAttestationMode(db, attestationMode);
  const owner = principal.owner_id;
  const rowsByCollection = new Map();
  for (const col of collections) rowsByCollection.set(col, await currentRows(db, owner, col));
  const allHeadsByCollection = new Map(rowsByCollection);
  const reports = [];
  for (const col of collections) {
    const rows = rowsByCollection.get(col);
    const report = diagnoseCollection(col, rows, { now, staleDays, expiringDays, allHeadsByCollection, relationLimits });
    if (workspaceDir) {
      const workspaceEvidence = await evaluateCollectionWorkspaceWitnesses(rows, { workspaceDir });
      report.workspace_evidence = workspaceEvidence;
      report.summary.workspace_drifted = workspaceEvidence.drifted;
      report.summary.workspace_unverifiable = workspaceEvidence.unverifiable;
    }
    if (includeUsage) {
      const usage = await getUsageReport(db, { owner_id: owner, collection_id: col, currentRows: rows, unusedDays, now });
      report.usage = usage;
      report.summary.never_accessed = usage.never_accessed.length;
      report.summary.cold_facts = usage.cold_facts.length;
    }
    const counts = await attestationCounts(db, owner, col);
    report.attestation = { mode, ...(counts ?? { unavailable: true }) };
    reports.push(report);
  }
  return reports;
}

export function doctorText(reports) {
  const out = [];
  for (const r of reports) {
    const s = r.summary, total = Object.values(s).reduce((a, b) => a + b, 0);
    out.push(`collection ${sanitize(r.collection)}: ${r.facts_checked} fact(s) checked, ${total ? `${total} finding(s)` : 'no findings'}${r.partial ? ' [relations incomplete]' : ''}`);
    if (r.partial) out.push(`  partial relation analysis (${sanitize(r.reason ?? 'LIMIT')}): ${r.compared_pairs ?? 0} pair(s) checked; duplicate/conflict lists below are incomplete, not proof of absence`);
    const pair = x => `${sanitize(x.a.id)} (v${x.a.version}) ~ ${sanitize(x.b.id)} (v${x.b.version})`;
    for (const d of r.duplicates) out.push(`  duplicate [${d.relation}, ${d.similarity}] ${pair(d)}`);
    for (const c of r.conflicts) out.push(`  possible conflict [${c.similarity}] ${pair(c)}: ${c.reasons.map(sanitize).join('; ')}`);
    for (const x of r.obsolescence.expired) out.push(`  expired ${sanitize(x.id)} (v${x.version}) ${x.days_ago} day(s) ago`);
    for (const x of r.obsolescence.expiring_soon) out.push(`  expiring ${sanitize(x.id)} (v${x.version}) in ${x.days_left} day(s)`);
    for (const x of r.obsolescence.not_yet_valid) out.push(`  not yet valid ${sanitize(x.id)} (v${x.version}) from ${sanitize(x.valid_from)}`);
    for (const x of r.obsolescence.possibly_stale) out.push(`  possibly stale ${sanitize(x.id)} (v${x.version}) last confirmed ${x.days_old} day(s) ago`);
    if (r.obsolescence.possibly_stale.length) out.push('  confirm with: shared-memory confirm <id>');
    if (r.evidence) {
      for (const x of r.evidence.dependency_drift ?? []) {
        const targetCollection = x.collection && x.collection !== r.collection ? ` (${sanitize(x.collection)})` : '';
        out.push(`  dependency drift ${sanitize(x.fact_id)} [${sanitize(x.kind)}] -> ${sanitize(x.target_id)}${targetCollection}: ${sanitize(x.reason)}`);
      }
      for (const x of r.evidence.superseded_active ?? []) {
        out.push(`  active supersedes ${sanitize(x.fact_id)} -> ${sanitize(x.target_id)} (v${x.target_version ?? '?'})`);
      }
      for (const x of r.evidence.explicit_contradictions ?? []) {
        out.push(`  explicit contradiction ${sanitize(x.fact_id)} ~ ${sanitize(x.target_id)} (v${x.target_version ?? '?'})`);
      }
    }
    if (r.attestation) {
      const a = r.attestation;
      if (a.unavailable) out.push(`  attestation (${sanitize(a.mode)}): receipt table unavailable`);
      else {
        out.push(`  attestation (${sanitize(a.mode)}): ${a.unsigned_count} unsigned of ${a.receipt_count} receipt/purge event(s) (${a.signed_count} signed; signatures are checked by "shared-memory verify" and strict reads)`);
        if (a.unsigned_count > 0) {
          out.push(`    unsigned breakdown: ${a.unsigned_observed_failure_count} observed signing failure(s), ${a.unsigned_voluntary_count} intentional --unsigned, ${a.unsigned_legacy_unknown_count} legacy/unknown/crash`);
          out.push('    observed failures have a local trace; intentional --unsigned is recorded in the approval/purge metadata; legacy/unknown also covers a crash before tracing');
        }
      }
    }
    if (r.workspace_evidence) {
      const w = r.workspace_evidence;
      out.push(`  workspace evidence (${sanitize(w.workspace)}): ${w.checked_witnesses} witness(es) checked, ${w.drifted} drifted, ${w.unverifiable} unverifiable`);
      for (const id of w.drifted_fact_ids ?? []) out.push(`  workspace drifted ${sanitize(id)}`);
    }
    if (r.usage) {
      const u = r.usage;
      out.push(`  usage: ${u.accessed_facts}/${u.total_facts} fact(s) accessed, ${(u.never_accessed ?? []).length} never accessed, ${(u.cold_facts ?? []).length} cold`);
      for (const id of u.never_accessed ?? []) out.push(`  never accessed ${sanitize(id)}`);
      for (const id of u.cold_facts ?? []) out.push(`  cold ${sanitize(id)}`);
    }
  }
  out.push('', 'Read-only: nothing was changed. These are lexical hints (paraphrases and other languages are not compared); the owner decides.');
  return out.join('\n');
}

/** Changes for the owner terminal. `cursor` selects its own collection; otherwise `since` runs on each collection. */
export async function runChanges(db, principal, collections, { since, cursor, limit } = {}) {
  const results = [];
  if (cursor) {
    let col;
    try { col = JSON.parse(Buffer.from(cursor.replaceAll('-', '+').replaceAll('_', '/'), 'base64').toString('utf8')).c; } catch { /* handled below */ }
    results.push(await getMemoryChanges(db, principal, { collection: col ?? collections[0], cursor, ...(limit && { limit }) }));
  } else for (const col of collections) results.push(await getMemoryChanges(db, principal, { collection: col, ...(since && { since: resolveSince(since) }), ...(limit && { limit }) }));
  return results;
}

export function changesText(results) {
  const out = [];
  for (const r of results) {
    out.push(`collection ${sanitize(r.collection)} (${r.mode}): ${r.changes.length} change(s)${r.has_more ? ', more available' : ''}`);
    for (const c of r.changes) {
      if (c.content !== undefined) out.push(`  ${c.change} ${sanitize(c.id)} (v${c.version})\n    ${sanitize(c.content).replace(/\n/g, '\n    ')}\n    source: ${sanitize(c.source)}`);
      else out.push(`  ${c.change} ${sanitize(c.id)}${c.version ? ` (v${c.version})` : ''}${c.reason ? ` [${c.reason}]` : ''}`);
    }
    out.push(`  next cursor: ${r.next_cursor}`);
  }
  return out.join('\n');
}

export async function runContext(db, principal, collection, { topic = '', budget = DEFAULT_BUDGET_TOKENS, workspaceDir, ...options } = {}) {
  const local = createLocalContext(db, { collections: [collection], ...options });
  if (topic) local.refreshEmbeddings?.();
  const ctx = { ...local, principal };
  if (workspaceDir === undefined) return buildMemoryContext(ctx, { collection, topic, budget });
  // Warnings count against the same budget: find the largest fact budget whose text plus warnings still fits.
  const attempt = async target => {
    const seen = new Map();
    const out = await buildMemoryContext(ctx, { collection, topic, budget: target }, { observeFact: fact => seen.set(fact.id, fact) });
    const warnings = await workspaceWarnings(out.stats.included.map(id => seen.get(id)), { workspaceDir });
    const text = out.text.replace(`Budget ~${target} estimated`, `Budget ~${budget} estimated`) + warnings;
    const tokens = estimateTokens(text);
    return { ...out, text, stats: { ...out.stats, budget, estimated_tokens: tokens, within_budget: tokens <= budget } };
  };
  let best = await attempt(budget);
  if (best.stats.within_budget) return best;
  best = await attempt(0);
  for (let low = 1, high = budget - 1; low <= high;) {
    const middle = (low + high) >> 1, next = await attempt(middle);
    if (next.stats.within_budget) { best = next; low = middle + 1; } else high = middle - 1;
  }
  return best;
}
