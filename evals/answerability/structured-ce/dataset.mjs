/** Schema and internal validation for the new synthetic Structured CE fixtures. */
import { normalizeText, tokens, contentTokens, includesAllTokens, editDistanceAtMostOne } from '../lib.mjs';
import { payloadSha256, sha256Hex } from '../lib.mjs';

export const SYNTHETIC_FORMAT = 'shared-memory-answerability-structured-ce-dataset-v1';
export const SYNTHETIC_VERSION = '1.0.0';
export const SYNTHETIC_LANGUAGES = ['en', 'it', 'fr', 'es', 'de'];
export const SYNTHETIC_STATES = ['current', 'deleted', 'expired', 'future', 'foreign_owner'];
export const SYNTHETIC_EXPECTED = ['supported', 'uncertain', 'abstained'];

const isObj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
const add = (errors, code, path) => errors.push({ code, path });

function valueSignature(text) {
  const folded = normalizeText(text);
  const numbers = folded.match(/\d+(?:[.,]\d+)?/g) ?? [];
  if (numbers.length) return numbers.join('|');
  return folded;
}

/** Offline structural/gold verifier for the synthetic fixtures (not the historical validator). */
export function validateSyntheticDataset(doc, { split } = {}) {
  const errors = [];
  if (!isObj(doc)) return { ok: false, errors: [{ code: 'DATASET_NOT_OBJECT', path: 'dataset' }] };
  const expectedSplit = split ?? doc?.manifest?.split;
  if (doc.format !== SYNTHETIC_FORMAT) add(errors, 'FORMAT_INVALID', 'format');
  if (doc.version !== SYNTHETIC_VERSION) add(errors, 'VERSION_INVALID', 'version');
  if (!Array.isArray(doc.facts)) add(errors, 'FACTS_NOT_ARRAY', 'facts');
  if (!Array.isArray(doc.queries)) add(errors, 'QUERIES_NOT_ARRAY', 'queries');
  if (!Array.isArray(doc.facts) || !Array.isArray(doc.queries)) return { ok: false, errors };
  const m = doc.manifest;
  if (!isObj(m)) add(errors, 'MANIFEST_MISSING', 'manifest');
  else {
    if (m.dataset_sha256 !== payloadSha256(doc)) add(errors, 'HASH_MISMATCH', 'manifest.dataset_sha256');
    if (expectedSplit !== undefined && m.split !== expectedSplit) add(errors, 'MANIFEST_SPLIT', 'manifest.split');
    if (typeof m.seed !== 'string' || !/^[0-9a-f]{64}$/.test(m.seed)) add(errors, 'SEED_INVALID', 'manifest.seed');
    if (typeof m.frozen_at !== 'string' || Number.isNaN(Date.parse(m.frozen_at))) add(errors, 'FROZEN_AT_INVALID', 'manifest.frozen_at');
    if (!Array.isArray(m.authors) || !m.authors.length) add(errors, 'AUTHORS_INVALID', 'manifest.authors');
    if (!Array.isArray(m.reviewers) || m.reviewers.length < 2) add(errors, 'REVIEWERS_INVALID', 'manifest.reviewers');
    if (m.blind_commitment_sha256 !== null) add(errors, 'BLIND_COMMITMENT_UNEXPECTED', 'manifest.blind_commitment_sha256');
    if (isObj(m.counts)) {
      if (m.counts.facts !== doc.facts.length) add(errors, 'COUNT_FACTS', 'manifest.counts.facts');
      if (m.counts.queries !== doc.queries.length) add(errors, 'COUNT_QUERIES', 'manifest.counts.queries');
      if (m.counts.groups !== new Set(doc.facts.map(f => f?.group_id)).size) add(errors, 'COUNT_GROUPS', 'manifest.counts.groups');
    }
  }
  const factIds = doc.facts.map(f => f?.id);
  if (new Set(factIds).size !== factIds.length) add(errors, 'DUPLICATE_FACT_ID', 'facts');
  const byId = new Map(doc.facts.map(f => [f?.id, f]));
  const groups = new Map();
  for (const [i, fact] of doc.facts.entries()) {
    const path = `facts[${i}]`;
    if (!isObj(fact)) { add(errors, 'FACT_INVALID', path); continue; }
    for (const key of ['id', 'group_id', 'split', 'language', 'content', 'state', 'valid_from', 'source']) {
      if (!nonEmpty(fact[key])) add(errors, 'FACT_FIELD_INVALID', `${path}.${key}`);
    }
    if (!SYNTHETIC_STATES.includes(fact.state)) add(errors, 'FACT_STATE_INVALID', `${path}.state`);
    if (!SYNTHETIC_LANGUAGES.includes(fact.language)) add(errors, 'FACT_LANGUAGE_INVALID', `${path}.language`);
    if (fact.split !== expectedSplit) add(errors, 'FACT_SPLIT_MISMATCH', `${path}.split`);
    if (typeof fact.content === 'string' && fact.content.length > 320) add(errors, 'FACT_TOO_LONG', `${path}.content`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fact.valid_from ?? '')) add(errors, 'FACT_VALID_FROM_INVALID', `${path}.valid_from`);
    if (!(fact.expires_at === null || /^\d{4}-\d{2}-\d{2}$/.test(fact.expires_at ?? ''))) add(errors, 'FACT_EXPIRES_AT_INVALID', `${path}.expires_at`);
    if (fact.state === 'expired' && !fact.expires_at) add(errors, 'EXPIRED_WITHOUT_END', `${path}.expires_at`);
    if (fact.state === 'future' && !(fact.valid_from > '2026-12-18')) add(errors, 'FUTURE_NOT_FUTURE', `${path}.valid_from`);
    if (fact.history !== undefined) {
      if (!Array.isArray(fact.history) || !fact.history.length || fact.history.some(t => !nonEmpty(t) || t.length > 320)) add(errors, 'FACT_HISTORY_INVALID', `${path}.history`);
    }
    const groupId = fact.group_id;
    if (!groups.has(groupId)) groups.set(groupId, { facts: [] });
    groups.get(groupId).facts.push(fact);
  }
  for (const [groupId, group] of groups) {
    if (!group.facts.some(f => f.state === 'current')) add(errors, 'GROUP_WITHOUT_CURRENT_FACT', `group:${groupId}`);
  }
  const queryIds = doc.queries.map(q => q?.id);
  if (new Set(queryIds).size !== queryIds.length) add(errors, 'DUPLICATE_QUERY_ID', 'queries');
  const seenText = new Map();
  const pairRoles = new Map();
  for (const [i, q] of doc.queries.entries()) {
    const path = `queries[${i}]`;
    if (!isObj(q)) { add(errors, 'QUERY_INVALID', path); continue; }
    for (const key of ['id', 'group_id', 'split', 'language', 'category', 'query', 'expected_status', 'rationale', 'author_id', 'template_family']) {
      if (!nonEmpty(q[key])) add(errors, 'QUERY_FIELD_INVALID', `${path}.${key}`);
    }
    if (!SYNTHETIC_EXPECTED.includes(q.expected_status)) add(errors, 'EXPECTED_STATUS_INVALID', `${path}.expected_status`);
    if (!SYNTHETIC_LANGUAGES.includes(q.language)) add(errors, 'QUERY_LANGUAGE_INVALID', `${path}.language`);
    if (q.split !== expectedSplit) add(errors, 'QUERY_SPLIT_MISMATCH', `${path}.split`);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(q.id ?? '')) add(errors, 'QUERY_ID_INVALID', `${path}.id`);
    if (typeof q.query !== 'string' || q.query.trim().length < 2 || q.query.length > 500) add(errors, 'QUERY_LENGTH_INVALID', `${path}.query`);
    if (!Array.isArray(q.reviewer_ids) || q.reviewer_ids.length < 2) add(errors, 'QUERY_REVIEWERS_INVALID', `${path}.reviewer_ids`);
    const norm = normalizeText(q.query);
    if (seenText.has(norm)) add(errors, 'DUPLICATE_QUERY_TEXT', `${path}:${seenText.get(norm)}`);
    seenText.set(norm, path);
    if (!groups.has(q.group_id)) add(errors, 'QUERY_UNKNOWN_GROUP', `${path}.group_id`);
    for (const key of ['relevant_fact_ids', 'required_fact_ids', 'excluded_fact_ids']) {
      if (!Array.isArray(q[key]) || !q[key].every(id => typeof id === 'string')) add(errors, `QUERY_${key.toUpperCase()}_INVALID`, `${path}.${key}`);
    }
    const relevant = Array.isArray(q.relevant_fact_ids) ? q.relevant_fact_ids : [];
    const required = Array.isArray(q.required_fact_ids) ? q.required_fact_ids : [];
    const excluded = Array.isArray(q.excluded_fact_ids) ? q.excluded_fact_ids : [];
    if (new Set(relevant).size !== relevant.length || new Set(required).size !== required.length || new Set(excluded).size !== excluded.length) add(errors, 'DUPLICATE_REFERENCE', path);
    for (const id of [...relevant, ...required, ...excluded]) {
      const fact = byId.get(id);
      if (!fact) add(errors, 'UNKNOWN_FACT_REFERENCE', `${path}:${id}`);
      else if (fact.group_id !== q.group_id) add(errors, 'REFERENCE_GROUP_MISMATCH', `${path}:${id}`);
    }
    if (required.some(id => !relevant.includes(id))) add(errors, 'REQUIRED_NOT_IN_RELEVANT', path);
    if ([...required, ...relevant].some(id => excluded.includes(id))) add(errors, 'REFERENCE_OVERLAP', path);
    const ann = q.annotation;
    if (!isObj(ann)) { add(errors, 'ANNOTATION_MISSING', `${path}.annotation`); continue; }
    if (q.expected_status === 'supported') {
      if (!required.length || ann.ambiguity !== false) add(errors, 'SUPPORTED_GOLD_INVALID', path);
      for (const id of required) {
        const fact = byId.get(id);
        if (fact && fact.state !== 'current') add(errors, 'REQUIRED_NOT_CURRENT', `${path}:${id}`);
        if (fact && typeof ann.value === 'string') {
          const parts = ann.value.split(/\s*;\s*/).filter(Boolean);
          const found = parts.some(part => includesAllTokens(fact.content, part) || includesAllTokens(fact.content, part.replace(/\b\d+(?:[.,]\d+)?\b/g, match => match)));
          if (!found && q.category !== 'exact_id') add(errors, 'SUPPORTED_VALUE_NOT_IN_FACT', `${path}:${id}`);
        }
      }
      if (q.category === 'exact_id' && !required.some(id => q.query.includes(id))) add(errors, 'EXACT_ID_QUERY_MISSING_ID', path);
      if (q.category === 'multi_fact' && required.length < 2) add(errors, 'MULTI_FACT_TOO_FEW', path);
    } else if (q.expected_status === 'abstained') {
      if (relevant.length || required.length || ann.ambiguity !== false) add(errors, 'ABSTAINED_GOLD_INVALID', path);
      if (q.category === 'eligibility') {
        if (!excluded.length) add(errors, 'ELIGIBILITY_EXCLUDED_MISSING', path);
        for (const id of excluded) if (!['deleted', 'expired', 'future', 'foreign_owner'].includes(byId.get(id)?.state)) add(errors, 'EXCLUDED_NOT_HIDDEN', `${path}:${id}`);
      } else if (excluded.length) add(errors, 'UNEXPECTED_EXCLUDED', path);
      if (q.category === 'temporality' && ann.temporal_scope !== 'past') add(errors, 'TEMPORAL_NEGATIVE_NOT_PAST', path);
    } else if (q.expected_status === 'uncertain') {
      if (relevant.length < 2 || required.length || excluded.length || ann.ambiguity !== true) add(errors, 'UNCERTAIN_GOLD_INVALID', path);
      const facts = relevant.map(id => byId.get(id)).filter(Boolean);
      if (facts.some(f => f.state !== 'current')) add(errors, 'UNCERTAIN_FACT_NOT_CURRENT', path);
      if (new Set(facts.map(f => valueSignature(f.content))).size < 2) add(errors, 'UNCERTAIN_NOT_CONFLICTING', path);
    }
    if (typeof q.pair_id === 'string') {
      const key = `${q.pair_id}`;
      if (!pairRoles.has(key)) pairRoles.set(key, []);
      pairRoles.get(key).push(q);
    }
  }
  for (const [pairId, queries] of pairRoles) {
    const roles = new Set(queries.map(q => q.pair_role));
    if (roles.has('positive') && roles.has('negative') && queries.some(q => q.expected_status === 'supported') && queries.some(q => q.expected_status === 'abstained')) {
      // Paired signed positive/negative case: both roles must be present in one language.
      const langsPos = new Set(queries.filter(q => q.pair_role === 'positive').map(q => q.language));
      if (!queries.filter(q => q.pair_role === 'negative').some(q => langsPos.has(q.language))) add(errors, 'PAIR_NOT_SAME_LANGUAGE', `pair:${pairId}`);
    }
    if (roles.has('ambiguous') && roles.has('control') && !queries.some(q => q.pair_role === 'control' && q.expected_status === 'supported')) {
      add(errors, 'CONFLICT_CONTROL_MISSING', `pair:${pairId}`);
    }
  }
  const summary = {
    split: expectedSplit,
    facts: doc.facts.length,
    queries: doc.queries.length,
    groups: groups.size,
    language_counts: Object.fromEntries(SYNTHETIC_LANGUAGES.map(lang => [lang, doc.queries.filter(q => q.language === lang).length])),
    expected_status_counts: Object.fromEntries(SYNTHETIC_EXPECTED.map(status => [status, doc.queries.filter(q => q.expected_status === status).length])),
    category_counts: Object.fromEntries([...new Set(doc.queries.map(q => q.category))].sort().map(category => [category, doc.queries.filter(q => q.category === category).length])),
  };
  return { ok: errors.length === 0, errors, summary };
}

export function contentSignature(text) {
  return sha256Hex(tokens(text).join(' '));
}
