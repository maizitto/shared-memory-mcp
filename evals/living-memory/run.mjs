/**
 * Living-memory eval: doctor/suggestion precision and recall on frozen fictional labels, context budget invariants,
 * and a deletion-leak check through the changes feed. Offline, no model. `--write` updates docs/living-memory.md; `--check` compares.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { LocalDb } from '../../local/db.mjs';
import { ownerPrincipal, assistantPrincipal, createLocalContext } from '../../local/runtime.mjs';
import { setFactDirect } from '../../local/review.mjs';
import { proposeFact, approveAndWrite, currentRows } from '../../src/memory/ledger.mjs';
import { findRelations } from '../../src/memory/living.mjs';
import { buildMemoryContext, estimateTokens } from '../../src/memory/context.mjs';
import { getMemoryChanges } from '../../src/memory/changes.mjs';

const corpus = JSON.parse(await readFile(new URL('corpus.json', import.meta.url), 'utf8'));
const DOC = fileURLToPath(new URL('../../docs/living-memory.md', import.meta.url));
const db = await new LocalDb(':memory:').init(), owner = ownerPrincipal({ collections: ['eval'] });
for (const f of corpus.facts) await setFactDirect(db, { collection: 'eval', fact_id: f.id, content: f.content, source: 'fictional eval' }, owner);

const key = (a, b) => [a, b].sort().join('|');
const score = (found, expected, universe) => {
  const f = new Set(found), e = new Set(expected.map(p => key(...p)));
  const tp = [...f].filter(x => e.has(x)).length;
  return { tp, fp: f.size - tp, fn: e.size - tp, precision: f.size ? tp / f.size : 1, recall: e.size ? tp / e.size : 1, universe };
};
const rows = await currentRows(db, 'local-owner', 'eval');
const rel = findRelations(rows);
const dup = score(rel.duplicates.map(d => key(d.a.id, d.b.id)), corpus.duplicate_pairs, rows.length * (rows.length - 1) / 2);
const conf = score(rel.conflicts.map(d => key(d.a.id, d.b.id)), corpus.conflict_pairs, dup.universe);
const missed = corpus.known_misses.map(m => ({ pair: m.pair.join(' ~ '), detected: [...rel.duplicates, ...rel.conflicts].some(d => key(d.a.id, d.b.id) === key(...m.pair)) }));

// Context: every budget must hold, facts verbatim, duplicates removed.
const ctx = { ...createLocalContext(db, { collections: ['eval'] }), principal: owner };
const budgets = [];
for (const budget of corpus.context_budgets) {
  const out = await buildMemoryContext(ctx, { collection: 'eval', budget });
  const verbatim = out.stats.included.every(id => out.text.includes(JSON.stringify(corpus.facts.find(f => f.id === id).content).slice(1, -1).replaceAll('<', '\\u003c')));
  budgets.push({ budget, estimated: estimateTokens(out.text), within: out.stats.within_budget, included: out.stats.included.length, omitted: out.stats.omitted_for_budget.length, removed: out.stats.deduplicated.length, verbatim });
}

// Changes feed: nothing from a deleted or purged fact may come back.
const writer = assistantPrincipal({ collections: ['eval'] });
const head = await db.prepare("SELECT version FROM memory_facts WHERE id='book.club' AND collection_id='eval'").bind().first();
const gone = await proposeFact(db, writer, { collection: 'eval', fact_id: 'book.club', operation: 'delete', expected_version: head.version });
await approveAndWrite(db, owner, { collection: 'eval', items: [{ proposal_id: gone.proposal_id, expected_digest: gone.digest }] });
await setFactDirect(db, { collection: 'eval', fact_id: 'secret.note', content: corpus.deleted_text, source: 'fictional eval' }, owner);
const { purgeFact } = await import('../../src/memory/retention.mjs');
await purgeFact(db, { ...owner, scopes: [...owner.scopes] }, { collection: 'eval', fact_id: 'secret.note' });
const feed = await getMemoryChanges(db, owner, { collection: 'eval', since: '2000-01-01', limit: 50 });
const leaks = JSON.stringify(feed).includes('Zebra') + feed.changes.filter(c => c.change === 'deleted' && c.content !== undefined).length;
db.close();

const pct = x => x.toFixed(2);
const table = [
  '| Check | Items | True positives | False positives | Missed | Precision | Recall |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  `| Duplicates (identical or near) | ${corpus.duplicate_pairs.length} labelled | ${dup.tp} | ${dup.fp} | ${dup.fn} | ${pct(dup.precision)} | ${pct(dup.recall)} |`,
  `| Possible conflicts | ${corpus.conflict_pairs.length} labelled | ${conf.tp} | ${conf.fp} | ${conf.fn} | ${pct(conf.precision)} | ${pct(conf.recall)} |`,
  '', `Pairs compared: ${dup.universe} (${corpus.facts.length} fictional facts). Known misses, kept on purpose: ${missed.map(m => `${m.pair} ${m.detected ? 'detected' : 'not detected'}`).join('; ')}.`, '',
  '| Context budget (est. tokens) | Estimated size | Within budget | Facts included | Omitted for budget | Repeats removed | Text verbatim |', '| ---: | ---: | :---: | ---: | ---: | ---: | :---: |',
  ...budgets.map(b => `| ${b.budget} | ${b.estimated} | ${b.within ? 'yes' : 'NO'} | ${b.included} | ${b.omitted} | ${b.removed} | ${b.verbatim ? 'yes' : 'NO'} |`),
  '', `Deleted or purged text returned by the changes feed: ${leaks} (feed entries: ${feed.changes.length}).`
].join('\n');

const START = '<!-- living-eval:start -->', END = '<!-- living-eval:end -->';
const doc = await readFile(DOC, 'utf8');
const next = doc.replace(new RegExp(`${START}[\\s\\S]*?${END}`), `${START}\n${table}\n${END}`);
if (process.argv.includes('--write')) { await writeFile(DOC, next); console.log('docs/living-memory.md updated'); }
else if (process.argv.includes('--check')) {
  if (next !== doc) { console.error('docs/living-memory.md is out of date: run npm run eval:living -- --write'); process.exit(1); }
  if (!budgets.every(b => b.within && b.verbatim) || leaks) { console.error('Invariant violated'); process.exit(1); }
  console.log('living-memory eval matches the documented results');
} else console.log(table);
