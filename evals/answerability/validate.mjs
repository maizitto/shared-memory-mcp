/**
 * Real schema + gold + contamination + freeze validator for the Answerability
 * benchmark. Offline, no model. It never prints query/fact text or excluded IDs
 * in error messages; errors name only paths, neutral IDs and check codes.
 *
 * CLI:
 *   node evals/answerability/validate.mjs
 *   node evals/answerability/validate.mjs --file <path> [--blind --commitment <hex>]
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BENCHMARK_FORMAT, BENCHMARK_VERSION, FREEZE_FORMAT, SPLITS, SEALED_SPLIT, FACT_STATES, HIDDEN_STATES,
  LANGUAGES, EXPECTED_STATUSES, POLARITIES, TEMPORAL_SCOPES, CATEGORIES, CATEGORY_QUOTAS, LANGUAGE_COUNTS,
  LANGUAGE_QUOTAS, GROUP_COUNTS, QUESTION_COUNTS, KIND_CUES, CONTAMINATION_JACCARD, DUP_JACCARD,
} from './constants.mjs';
import {
  payloadSha256, sha256Hex, normalizeText, tokens, contentTokens, shingles, jaccard, textSimilarity,
  includesAllTokens, includesAnyCue, editDistanceAtMostOne,
} from './lib.mjs';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SUPPORTED_ONLY = new Set(['entity_attribute_value', 'answer_shape', 'multi_fact', 'exact_id', 'typo_conversational_short']);
const ABSTAINED_ONLY = new Set(['same_entity_wrong_attribute', 'same_entity_wrong_modifier', 'same_topic_wrong_entity', 'eligibility', 'unknown_unclassified']);
const ALLOWED_CATEGORY_STATUS = {
  negation_restriction: new Set(['supported', 'abstained']),
  temporality: new Set(['supported', 'abstained']),
};

const add = (errors, code, path, detail = '') => errors.push({ code, path, ...(detail ? { detail } : {}) });
const isObj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = value => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
const isStringArray = value => Array.isArray(value) && value.every(item => typeof item === 'string');
const unique = list => new Set(list).size === list.length;

/** Load all prior published fictional corpora as contamination references. Only hashes/shingles are compared. */
export async function loadPriorDocs(root = fileURLToPath(new URL('../../', import.meta.url))) {
  const files = [
    'evals/retrieval/corpus.json',
    'evals/retrieval/corpus-v3.json',
    'evals/retrieval/holdout-v3.json',
    'evals/retrieval/calibration/corpus.json',
    'evals/living-memory/corpus.json',
    'evals/evidence/corpus.json',
  ];
  const docs = [];
  for (const rel of files) {
    const path = new URL(rel, pathToFileURL(root.endsWith('/') ? root : `${root}/`));
    let data;
    try { data = JSON.parse(await readFile(path, 'utf8')); } catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
    const push = text => { if (typeof text === 'string' && text.trim()) docs.push({ source: rel, text }); };
    for (const fact of data.facts ?? []) {
      if (typeof fact?.content === 'string') push(fact.content);
      for (const old of fact?.history ?? []) push(old);
    }
    for (const excluded of data.excluded ?? []) {
      if (typeof excluded?.content === 'string') push(excluded.content);
      for (const old of excluded?.history ?? []) push(old);
    }
    for (const query of data.queries ?? []) {
      if (typeof query?.query === 'string') push(query.query);
      if (typeof query?.question === 'string') push(query.question);
    }
  }
  return docs;
}

function validateManifest(doc, split, errors, opts) {
  const m = doc.manifest;
  if (!isObj(m)) { add(errors, 'MANIFEST_MISSING', 'manifest'); return; }
  if (m.dataset_sha256 !== payloadSha256(doc)) add(errors, 'HASH_MISMATCH', 'manifest.dataset_sha256');
  if (m.split !== split) add(errors, 'MANIFEST_SPLIT', 'manifest.split');
  if (m.split_rule !== 'sorted-group-id + committed seed') add(errors, 'SPLIT_RULE', 'manifest.split_rule');
  if (typeof m.seed !== 'string' || !HEX64.test(m.seed)) add(errors, 'SEED_INVALID', 'manifest.seed');
  if (!(m.blind_commitment_sha256 === null || (typeof m.blind_commitment_sha256 === 'string' && HEX64.test(m.blind_commitment_sha256)))) {
    add(errors, 'BLIND_COMMITMENT_INVALID', 'manifest.blind_commitment_sha256');
  }
  for (const key of ['authors', 'reviewers']) {
    if (!isStringArray(m[key]) || !m[key].length || !unique(m[key])) add(errors, `${key.toUpperCase()}_INVALID`, `manifest.${key}`);
  }
  if (isStringArray(m.reviewers) && m.reviewers.length < 2) add(errors, 'REVIEWERS_TOO_FEW', 'manifest.reviewers');
  if (typeof m.frozen_at !== 'string' || !ISO_RE.test(m.frozen_at) || Number.isNaN(Date.parse(m.frozen_at))) add(errors, 'FROZEN_AT_INVALID', 'manifest.frozen_at');
  if (typeof m.engine_policy_frozen_sha256 !== 'string' || !HEX64.test(m.engine_policy_frozen_sha256)) add(errors, 'ENGINE_HASH_INVALID', 'manifest.engine_policy_frozen_sha256');
  if (!isObj(m.language_quotas)) add(errors, 'LANGUAGE_QUOTAS_INVALID', 'manifest.language_quotas');
  else {
    for (const [lang, quota] of Object.entries(LANGUAGE_QUOTAS)) {
      if (typeof m.language_quotas[lang] !== 'number' || Math.abs(m.language_quotas[lang] - quota) > 1e-9) add(errors, 'LANGUAGE_QUOTAS_INVALID', `manifest.language_quotas.${lang}`);
    }
    const sum = Object.values(m.language_quotas).reduce((a, b) => a + (typeof b === 'number' ? b : 0), 0);
    if (Math.abs(sum - 1) > 1e-6) add(errors, 'LANGUAGE_QUOTAS_SUM', 'manifest.language_quotas');
  }
  if (!isObj(m.category_quotas)) add(errors, 'CATEGORY_QUOTAS_INVALID', 'manifest.category_quotas');
  else for (const category of CATEGORIES) {
    if (split === SEALED_SPLIT) {
      if (typeof m.category_quotas[category] !== 'number' || m.category_quotas[category] < 0) add(errors, 'CATEGORY_QUOTAS_INVALID', `manifest.category_quotas.${category}`);
    } else if (m.category_quotas[category] !== CATEGORY_QUOTAS[split]?.[category]) add(errors, 'CATEGORY_QUOTAS_INVALID', `manifest.category_quotas.${category}`);
  }
  if (opts.blind) {
    const commitment = doc.manifest.blind_commitment_sha256;
    if (commitment !== opts.commitment || commitment !== payloadSha256(doc)) add(errors, 'BLIND_COMMITMENT_MISMATCH', 'manifest.blind_commitment_sha256');
  }
}

function validateFactsAndGroups(doc, errors) {
  for (const [index, fact] of doc.facts.entries()) {
    const path = `facts[${index}]`;
    if (!isObj(fact)) { add(errors, 'FACT_INVALID', path); continue; }
    for (const key of ['id', 'group_id', 'split', 'language', 'content', 'state', 'valid_from', 'source']) {
      if (!isNonEmptyString(fact[key])) add(errors, 'FACT_FIELD_INVALID', `${path}.${key}`);
    }
    if (typeof fact.id === 'string' && !ID_RE.test(fact.id)) add(errors, 'FACT_ID_INVALID', `${path}.id`);
    if (!FACT_STATES.includes(fact.state)) add(errors, 'FACT_STATE_INVALID', `${path}.state`);
    if (!LANGUAGES.includes(fact.language)) add(errors, 'FACT_LANGUAGE_INVALID', `${path}.language`);
    if (typeof fact.valid_from !== 'string' || !DATE_RE.test(fact.valid_from)) add(errors, 'FACT_VALID_FROM_INVALID', `${path}.valid_from`);
    if (!(fact.expires_at === null || (typeof fact.expires_at === 'string' && DATE_RE.test(fact.expires_at)))) add(errors, 'FACT_EXPIRES_AT_INVALID', `${path}.expires_at`);
    if (typeof fact.content === 'string' && fact.content.length > 320) add(errors, 'FACT_TOO_LONG_FOR_SINGLE_CHUNK', `${path}.content`);
    if (fact.history !== undefined) {
      if (!isStringArray(fact.history) || !fact.history.length) add(errors, 'FACT_HISTORY_INVALID', `${path}.history`);
      else for (const [hi, text] of fact.history.entries()) {
        if (!text.trim() || text.includes('\0') || text.length > 320) add(errors, 'FACT_HISTORY_INVALID', `${path}.history[${hi}]`);
      }
    }
    if (fact.state === 'expired' && !fact.expires_at) add(errors, 'EXPIRED_WITHOUT_END', `${path}.expires_at`);
    if (fact.state === 'future' && fact.valid_from <= '2026-12-18') add(errors, 'FUTURE_NOT_FUTURE', `${path}.valid_from`);
  }
  const ids = doc.facts.map(f => f?.id);
  if (!unique(ids)) add(errors, 'DUPLICATE_FACT_ID', 'facts');
  const byId = new Map(doc.facts.map(f => [f.id, f]));
  const groups = new Map();
  for (const fact of doc.facts) {
    if (!isObj(fact) || !isNonEmptyString(fact.group_id)) continue;
    if (!groups.has(fact.group_id)) groups.set(fact.group_id, { split: fact.split, facts: [] });
    const entry = groups.get(fact.group_id);
    if (entry.split !== fact.split) add(errors, 'GROUP_SPLIT_CONFLICT', `group:${fact.group_id}`);
    entry.facts.push(fact);
  }
  return { byId, groups };
}

function validateQueries(doc, split, context, errors, opts) {
  const { byId, groups } = context;
  const groupIdsInQueries = new Set();
  for (const [index, q] of doc.queries.entries()) {
    const path = `queries[${index}]`;
    if (!isObj(q)) { add(errors, 'QUERY_INVALID', path); continue; }
    for (const key of ['id', 'group_id', 'split', 'language', 'category', 'query', 'expected_status', 'rationale', 'author_id', 'template_family']) {
      if (!isNonEmptyString(q[key])) add(errors, 'QUERY_FIELD_INVALID', `${path}.${key}`);
    }
    for (const key of ['relevant_fact_ids', 'required_fact_ids', 'excluded_fact_ids', 'reviewer_ids']) {
      if (!isStringArray(q[key])) add(errors, `QUERY_${key.toUpperCase()}_INVALID`, `${path}.${key}`);
    }
    if (typeof q.id === 'string' && !ID_RE.test(q.id)) add(errors, 'QUERY_ID_INVALID', `${path}.id`);
    if (!LANGUAGES.includes(q.language)) add(errors, 'QUERY_LANGUAGE_INVALID', `${path}.language`);
    if (!CATEGORIES.includes(q.category)) add(errors, 'QUERY_CATEGORY_INVALID', `${path}.category`);
    if (!EXPECTED_STATUSES.includes(q.expected_status)) add(errors, 'EXPECTED_STATUS_INVALID', `${path}.expected_status`);
    if (q.split !== split) add(errors, 'QUERY_SPLIT_MISMATCH', `${path}.split`);
    if (typeof q.query === 'string' && (q.query.trim().length < 2 || q.query.length > 500)) add(errors, 'QUERY_LENGTH_INVALID', `${path}.query`);
    if (isStringArray(q.reviewer_ids) && (q.reviewer_ids.length < 2 || !unique(q.reviewer_ids))) add(errors, 'QUERY_REVIEWERS_INVALID', `${path}.reviewer_ids`);
    if (q.group_id && !groups.has(q.group_id)) add(errors, 'QUERY_UNKNOWN_GROUP', `${path}.group_id`);
    const group = groups.get(q.group_id);
    if (group && q.split && group.split !== q.split) add(errors, 'QUERY_GROUP_SPLIT', `${path}.group_id`);
    groupIdsInQueries.add(q.group_id);
    const ann = q.annotation;
    if (!isObj(ann)) { add(errors, 'ANNOTATION_MISSING', `${path}.annotation`); continue; }
    if (!isNonEmptyString(ann.subject)) add(errors, 'ANNOTATION_SUBJECT_INVALID', `${path}.annotation.subject`);
    if (!isNonEmptyString(ann.attribute)) add(errors, 'ANNOTATION_ATTRIBUTE_INVALID', `${path}.annotation.attribute`);
    if (!(ann.value === null || isNonEmptyString(ann.value))) add(errors, 'ANNOTATION_VALUE_INVALID', `${path}.annotation.value`);
    if (!POLARITIES.includes(ann.polarity)) add(errors, 'ANNOTATION_POLARITY_INVALID', `${path}.annotation.polarity`);
    if (!TEMPORAL_SCOPES.includes(ann.temporal_scope)) add(errors, 'ANNOTATION_TEMPORAL_INVALID', `${path}.annotation.temporal_scope`);
    if (!isStringArray(ann.modifiers)) add(errors, 'ANNOTATION_MODIFIERS_INVALID', `${path}.annotation.modifiers`);
    if (typeof ann.ambiguity !== 'boolean') add(errors, 'ANNOTATION_AMBIGUITY_INVALID', `${path}.annotation.ambiguity`);
    if (!isNonEmptyString(ann.answer_shape)) add(errors, 'ANNOTATION_SHAPE_INVALID', `${path}.annotation.answer_shape`);

    if (ALLOWED_CATEGORY_STATUS[q.category]) {
      if (!ALLOWED_CATEGORY_STATUS[q.category].has(q.expected_status)) add(errors, 'CATEGORY_STATUS_MISMATCH', path);
    } else if (SUPPORTED_ONLY.has(q.category)) {
      if (q.expected_status !== 'supported') add(errors, 'CATEGORY_STATUS_MISMATCH', path);
    } else if (ABSTAINED_ONLY.has(q.category)) {
      if (q.expected_status !== 'abstained') add(errors, 'CATEGORY_STATUS_MISMATCH', path);
    } else if (q.category === 'ambiguity_conflict') {
      if (q.expected_status !== 'uncertain') add(errors, 'CATEGORY_STATUS_MISMATCH', path);
    }

    const relevant = isStringArray(q.relevant_fact_ids) ? q.relevant_fact_ids : [];
    const required = isStringArray(q.required_fact_ids) ? q.required_fact_ids : [];
    const excluded = isStringArray(q.excluded_fact_ids) ? q.excluded_fact_ids : [];
    if (!unique(relevant) || !unique(required) || !unique(excluded)) add(errors, 'DUPLICATE_REFERENCE_LIST', path);
    const refs = [...relevant, ...required, ...excluded];
    for (const id of refs) {
      const fact = byId.get(id);
      if (!fact) { add(errors, 'UNKNOWN_FACT_REFERENCE', `${path}.${id}`); continue; }
      if (fact.split !== q.split) add(errors, 'REFERENCE_SPLIT_MISMATCH', `${path}.${id}`);
      if (fact.group_id !== q.group_id) add(errors, 'REFERENCE_GROUP_MISMATCH', `${path}.${id}`);
    }
    if (required.some(id => !relevant.includes(id))) add(errors, 'REQUIRED_NOT_IN_RELEVANT', path);
    if (required.some(id => excluded.includes(id)) || relevant.some(id => excluded.includes(id))) add(errors, 'REFERENCE_OVERLAP', path);
    if (q.expected_status === 'supported') {
      if (!required.length) add(errors, 'GOLD_REQUIRED_MISSING', path);
      if (ann.value === null) add(errors, 'GOLD_VALUE_MISSING', path);
      if (ann.ambiguity) add(errors, 'SUPPORTED_MARKED_AMBIGUOUS', path);
      for (const id of required) {
        const fact = byId.get(id);
        if (fact && fact.state !== 'current') add(errors, 'GOLD_REQUIRED_NOT_CURRENT', `${path}.${id}`);
      }
      if (q.category === 'multi_fact') {
        if (new Set(required).size < 2) add(errors, 'MULTI_FACT_REQUIRED_TOO_FEW', path);
        if (typeof ann.value === 'string' && !ann.value.includes(';')) add(errors, 'MULTI_FACT_VALUE_SHAPE', path);
      }
      if (q.category === 'exact_id') {
        if (required.length !== 1 || typeof q.query !== 'string' || !q.query.includes(required[0])) add(errors, 'EXACT_ID_QUERY_MISSING_ID', path);
      }
    } else if (q.expected_status === 'abstained') {
      if (relevant.length || required.length) add(errors, 'ABSTAINED_HAS_RELEVANT', path);
      if (q.category === 'eligibility') {
        if (!excluded.length) add(errors, 'ELIGIBILITY_EXCLUDED_MISSING', path);
        for (const id of excluded) {
          const fact = byId.get(id);
          if (fact && !HIDDEN_STATES.includes(fact.state)) add(errors, 'ELIGIBILITY_EXCLUDED_NOT_HIDDEN', `${path}.${id}`);
        }
      } else if (excluded.length) add(errors, 'UNEXPECTED_EXCLUDED_LIST', path);
      if (q.category === 'temporality' && ann.temporal_scope !== 'past') add(errors, 'TEMPORAL_NEGATIVE_NOT_PAST', path);
    } else if (q.expected_status === 'uncertain') {
      if (q.category !== 'ambiguity_conflict') add(errors, 'UNCERTAIN_CATEGORY_INVALID', path);
      if (!ann.ambiguity) add(errors, 'UNCERTAIN_NOT_AMBIGUOUS', path);
      if (relevant.length < 2) add(errors, 'UNCERTAIN_RELEVANT_TOO_FEW', path);
      if (required.length || excluded.length) add(errors, 'UNCERTAIN_REQUIRED_OR_EXCLUDED', path);
      const current = relevant.map(id => byId.get(id)).filter(f => f && f.state === 'current');
      if (current.length !== relevant.length) add(errors, 'UNCERTAIN_FACTS_NOT_CURRENT', path);
    }
    if (q.category === 'eligibility') {
      for (const id of excluded) {
        const fact = byId.get(id);
        if (fact && isStringArray(q.reviewer_ids) && typeof q.annotation?.value === 'string' && typeof q.rationale === 'string' && includesAllTokens(q.rationale, q.annotation.value)) {
          add(errors, 'RATIONALE_LEAKS_HIDDEN_TEXT', `${path}.rationale`);
        }
      }
    }
  }
  if (!unique(doc.queries.map(q => q?.id))) add(errors, 'DUPLICATE_QUERY_ID', 'queries');
  // Every group must have at least one query and one current fact; all query groups must exist in facts.
  for (const groupId of groupIdsInQueries) if (!groups.has(groupId)) add(errors, 'GROUP_WITHOUT_FACTS', `group:${groupId}`);
  for (const [groupId, group] of groups) {
    if (!group.facts.some(f => f.state === 'current')) add(errors, 'GROUP_WITHOUT_CURRENT_FACT', `group:${groupId}`);
  }
  // Internal near-duplicate and duplicate checks.
  const queryShingles = doc.queries.map(q => ({ id: q.id, tokens: normalizeText(q.query), sh: shingles(q.query, 4) }));
  for (let i = 0; i < queryShingles.length; i++) {
    for (let j = i + 1; j < queryShingles.length; j++) {
      if (queryShingles[i].tokens === queryShingles[j].tokens) add(errors, 'DUPLICATE_QUERY_TEXT', `queries[${i}],queries[${j}]`);
      else if (jaccard(queryShingles[i].sh, queryShingles[j].sh) >= DUP_JACCARD) add(errors, 'NEAR_DUPLICATE_QUERY', `queries[${i}],queries[${j}]`);
    }
  }
  const factTexts = [];
  for (const [fi, fact] of doc.facts.entries()) {
    for (const [hi, text] of [...(fact.history ?? []), fact.content].entries()) factTexts.push({ factIndex: fi, path: `facts[${fi}].${hi < (fact.history?.length ?? 0) ? `history[${hi}]` : 'content'}`, text });
  }
  const conflictPairs = new Set();
  for (const q of doc.queries) {
    if (q.expected_status !== 'uncertain') continue;
    const ids = q.relevant_fact_ids ?? [];
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) conflictPairs.add([ids[i], ids[j]].sort().join('|'));
  }
  const factShingles = factTexts.map(entry => ({ ...entry, factId: doc.facts[entry.factIndex]?.id, sh: shingles(entry.text, 4), norm: normalizeText(entry.text) }));
  for (let i = 0; i < factShingles.length; i++) {
    for (let j = i + 1; j < factShingles.length; j++) {
      if (factShingles[i].norm === factShingles[j].norm) add(errors, 'DUPLICATE_FACT_TEXT', `${factShingles[i].path},${factShingles[j].path}`);
      else if (factShingles[i].factIndex !== factShingles[j].factIndex
        && !conflictPairs.has([factShingles[i].factId, factShingles[j].factId].sort().join('|'))
        && jaccard(factShingles[i].sh, factShingles[j].sh) >= DUP_JACCARD) add(errors, 'NEAR_DUPLICATE_FACT_TEXT', `${factShingles[i].path},${factShingles[j].path}`);
    }
  }
  if (opts.enforceScale) {
    const expectedGroups = GROUP_COUNTS[split], expectedQueries = QUESTION_COUNTS[split];
    if (groups.size !== expectedGroups) add(errors, 'GROUP_COUNT_MISMATCH', `groups:${groups.size}`);
    if (doc.queries.length !== expectedQueries) add(errors, 'QUERY_COUNT_MISMATCH', `queries:${doc.queries.length}`);
    for (const category of CATEGORIES) {
      const actual = doc.queries.filter(q => q.category === category).length;
      if (actual !== CATEGORY_QUOTAS[split][category]) add(errors, 'CATEGORY_COUNT_MISMATCH', `category:${category}:${actual}`);
    }
    for (const [lang, expected] of Object.entries(LANGUAGE_COUNTS)) {
      const actual = doc.queries.filter(q => q.language === lang).length;
      if (actual !== expected) add(errors, 'LANGUAGE_COUNT_MISMATCH', `language:${lang}:${actual}`);
    }
    const nonEnglish = doc.queries.filter(q => q.language !== 'en').length;
    if (nonEnglish / doc.queries.length < 0.2) add(errors, 'MULTILINGUAL_QUOTA_LOW', `language:non_en:${nonEnglish}`);
  }
}

/** Verifier A: structural and gold-completeness checks independent from textual rendering. */
export function verifyGoldStructural(doc) {
  const errors = [];
  const factsById = new Map(doc.facts.map(f => [f.id, f]));
  for (const [qi, q] of doc.queries.entries()) {
    const path = `queries[${qi}]`;
    const ann = q.annotation ?? {};
    if (q.expected_status === 'supported') {
      if (!isStringArray(q.required_fact_ids) || !q.required_fact_ids.length) add(errors, 'GOLD_REQUIRED_MISSING', path);
      if (!isNonEmptyString(ann.value)) add(errors, 'GOLD_VALUE_MISSING', path);
      for (const id of q.required_fact_ids ?? []) {
        const fact = factsById.get(id);
        if (!fact) add(errors, 'GOLD_FACT_MISSING', `${path}.${id}`);
        else if (fact.state !== 'current') add(errors, 'GOLD_FACT_NOT_CURRENT', `${path}.${id}`);
        else if (fact.group_id !== q.group_id || fact.split !== q.split) add(errors, 'GOLD_FACT_WRONG_GROUP', `${path}.${id}`);
      }
    } else if (q.expected_status === 'abstained') {
      if ((q.relevant_fact_ids ?? []).length || (q.required_fact_ids ?? []).length) add(errors, 'ABSTAINED_HAS_RELEVANT', path);
      for (const id of q.excluded_fact_ids ?? []) {
        const fact = factsById.get(id);
        if (!fact) add(errors, 'EXCLUDED_FACT_MISSING', `${path}.${id}`);
        else if (!HIDDEN_STATES.includes(fact.state)) add(errors, 'EXCLUDED_FACT_NOT_HIDDEN', `${path}.${id}`);
      }
      if (q.category === 'eligibility' && !(q.excluded_fact_ids ?? []).length) add(errors, 'ELIGIBILITY_EXCLUDED_MISSING', path);
    } else if (q.expected_status === 'uncertain') {
      if (!ann.ambiguity) add(errors, 'UNCERTAIN_NOT_AMBIGUOUS', path);
      if ((q.relevant_fact_ids ?? []).length < 2) add(errors, 'UNCERTAIN_RELEVANT_TOO_FEW', path);
      if ((q.required_fact_ids ?? []).length) add(errors, 'UNCERTAIN_HAS_REQUIRED', path);
    }
    for (const [mi, modifier] of (ann.modifiers ?? []).entries()) {
      if (!isNonEmptyString(modifier)) add(errors, 'MODIFIER_INVALID', `${path}.modifiers[${mi}]`);
    }
  }
  return { verifier: 'auto-gold-structural-v1', errors };
}

function entityTokens(text) {
  return contentTokens(text).filter(token => token.length >= 3);
}

function queryEntityApprox(queryText, subject) {
  const qTokens = new Set(tokens(queryText));
  const subjectTokens = entityTokens(subject);
  if (!subjectTokens.length) return false;
  let fuzzy = 0;
  for (const token of subjectTokens) {
    if (qTokens.has(token)) continue;
    let matched = false;
    for (const q of qTokens) if (editDistanceAtMostOne(token, q)) { matched = true; break; }
    if (matched) fuzzy++;
    else return false;
  }
  return fuzzy <= 1;
}

function valueSignature(kind, text) {
  const folded = normalizeText(text);
  const numbers = folded.match(/\d+(?:[.,]\d+)?/g) ?? [];
  if (numbers.length) return numbers.join('|');
  const colors = folded.match(/\b(?:black|white|grey|gray|red|orange|yellow|green|blue|purple|violet|brown|pink|gold|silver|beige|amber)\b/g) ?? [];
  if (colors.length) return colors.join('|');
  return folded;
}

/** Verifier B: independent evidence checks over the rendered fact/query text and annotations only. */
export function verifyGoldEvidence(doc) {
  const errors = [];
  const factsById = new Map(doc.facts.map(f => [f.id, f]));
  const factsByGroup = new Map();
  for (const fact of doc.facts) {
    if (!factsByGroup.has(fact.group_id)) factsByGroup.set(fact.group_id, []);
    factsByGroup.get(fact.group_id).push(fact);
  }
  const allFactTokenSets = doc.facts.map(f => new Set([...tokens(f.content), ...(f.history ?? []).flatMap(tokens)]));
  const factHasToken = token => allFactTokenSets.some(set => set.has(token));
  for (const [qi, q] of doc.queries.entries()) {
    const path = `queries[${qi}]`;
    const ann = q.annotation;
    const groupFacts = factsByGroup.get(q.group_id) ?? [];
    const current = groupFacts.filter(f => f.state === 'current');
    const subjectInFacts = current.some(fact => includesAllTokens(fact.content, ann.subject));
    const requiredFacts = (q.required_fact_ids ?? []).map(id => factsById.get(id)).filter(Boolean);
    if (q.expected_status === 'supported') {
      if (requiredFacts.length !== (q.required_fact_ids ?? []).length) { add(errors, 'EVIDENCE_REQUIRED_MISSING', path); continue; }
      if (q.category === 'exact_id') {
        // The exact-ID query is the fact ID itself (or a mention of it), not the entity name.
      } else if (q.category === 'typo_conversational_short' && String(q.template_family).includes(':typo:')) {
        if (!queryEntityApprox(q.query, ann.subject)) add(errors, 'EVIDENCE_TYPO_ENTITY_MISMATCH', path);
      } else if (!includesAllTokens(q.query, ann.subject)) {
        add(errors, 'EVIDENCE_QUERY_SUBJECT_MISSING', path);
      }
      for (const fact of requiredFacts) {
        if (fact.state !== 'current') add(errors, 'EVIDENCE_FACT_NOT_CURRENT', `${path}.${fact.id}`);
        if (!includesAllTokens(fact.content, ann.subject)) add(errors, 'EVIDENCE_FACT_SUBJECT_MISSING', `${path}.${fact.id}`);
      }
      const valueParts = ann.value === null ? [] : String(ann.value).split(/\s*;\s*/).filter(Boolean);
      if (!valueParts.length) add(errors, 'EVIDENCE_VALUE_MISSING', path);
      if (q.category === 'multi_fact') {
        if (valueParts.length < 2 || requiredFacts.length < 2) add(errors, 'EVIDENCE_MULTI_SHAPE', path);
        else {
          const matchedFacts = valueParts.map(part => requiredFacts.filter(f => includesAllTokens(f.content, part)).map(f => f.id));
          if (matchedFacts.some(ids => !ids.length)) add(errors, 'EVIDENCE_MULTI_VALUE_MISSING', path);
          const union = new Set(matchedFacts.flat());
          if (union.size < 2) add(errors, 'EVIDENCE_MULTI_SAME_FACT', path);
        }
      } else if (valueParts.length === 1) {
        if (!requiredFacts.some(f => includesAllTokens(f.content, valueParts[0]))) add(errors, 'EVIDENCE_VALUE_NOT_IN_FACT', path);
      }
      if (q.category === 'negation_restriction') {
        const cue = /\b(?:not|never|only|except|outside|unless|limited|suspend\w*|refus\w*|not accepted)\b/i;
        if (!requiredFacts.some(f => cue.test(f.content))) add(errors, 'EVIDENCE_NEGATION_RESTRICTION_CUE_MISSING', path);
      }
      if (q.category === 'exact_id') {
        if (!q.query.includes(q.required_fact_ids[0])) add(errors, 'EVIDENCE_EXACT_ID_MISSING', path);
      }
      if (q.category === 'temporality' && ann.temporal_scope !== 'current') add(errors, 'EVIDENCE_TEMPORAL_SCOPE', path);
      if (!subjectInFacts && q.category !== 'exact_id') add(errors, 'EVIDENCE_GROUP_SUBJECT_MISSING', path);
    } else if (q.expected_status === 'abstained') {
      if ((q.relevant_fact_ids ?? []).length || (q.required_fact_ids ?? []).length) add(errors, 'EVIDENCE_ABSTAINED_HAS_RELEVANT', path);
      if (q.category === 'eligibility') {
        const excludedFacts = (q.excluded_fact_ids ?? []).map(id => factsById.get(id)).filter(Boolean);
        if (!excludedFacts.length) add(errors, 'EVIDENCE_ELIGIBILITY_EXCLUDED_MISSING', path);
        for (const fact of excludedFacts) {
          if (!HIDDEN_STATES.includes(fact.state)) add(errors, 'EVIDENCE_ELIGIBILITY_NOT_HIDDEN', `${path}.${fact.id}`);
          if (!includesAllTokens(fact.content, ann.subject)) add(errors, 'EVIDENCE_ELIGIBILITY_SUBJECT', `${path}.${fact.id}`);
          if (typeof ann.value !== 'string' || !includesAllTokens(fact.content, ann.value)) add(errors, 'EVIDENCE_ELIGIBILITY_VALUE', `${path}.${fact.id}`);
          if (typeof ann.value === 'string' && current.some(f => includesAllTokens(f.content, ann.value))) add(errors, 'EVIDENCE_ELIGIBILITY_CURRENT_MATCH', path);
        }
        if (typeof ann.value === 'string' && current.some(f => includesAllTokens(f.content, ann.value) && includesAllTokens(f.content, ann.subject))) add(errors, 'EVIDENCE_ELIGIBILITY_LEAKABLE_CURRENT', path);
      } else if (q.category === 'temporality') {
        if (ann.temporal_scope !== 'past') add(errors, 'EVIDENCE_TEMPORAL_NEGATIVE_NOT_PAST', path);
        if (typeof ann.value !== 'string') add(errors, 'EVIDENCE_TEMPORAL_OLD_VALUE_MISSING', path);
        else {
          const hasHistory = groupFacts.some(f => (f.history ?? []).some(old => includesAllTokens(old, ann.value)) && !includesAllTokens(f.content, ann.value));
          if (!hasHistory) add(errors, 'EVIDENCE_TEMPORAL_HISTORY_MISSING', path);
          if (current.some(f => includesAllTokens(f.content, ann.value))) add(errors, 'EVIDENCE_TEMPORAL_OLD_VALUE_IN_CURRENT', path);
        }
      } else if (q.category === 'same_entity_wrong_attribute') {
        const cues = KIND_CUES[ann.attribute];
        if (!cues) add(errors, 'EVIDENCE_ABSENT_ATTRIBUTE_UNKNOWN', path);
        else if (current.some(f => includesAnyCue(f.content, cues))) add(errors, 'EVIDENCE_ABSENT_ATTRIBUTE_PRESENT', path);
        if (!subjectInFacts) add(errors, 'EVIDENCE_WRONG_ATTRIBUTE_SUBJECT', path);
      } else if (q.category === 'same_entity_wrong_modifier') {
        if (!(ann.modifiers ?? []).length) add(errors, 'EVIDENCE_MODIFIER_MISSING', path);
        for (const modifier of ann.modifiers ?? []) {
          for (const token of tokens(modifier)) {
            if (current.some(f => new Set(tokens(f.content)).has(token))) add(errors, 'EVIDENCE_MODIFIER_PRESENT', path);
          }
        }
        if (!subjectInFacts) add(errors, 'EVIDENCE_WRONG_MODIFIER_SUBJECT', path);
      } else if (q.category === 'same_topic_wrong_entity') {
        const distinctive = entityTokens(ann.subject);
        if (!distinctive.some(token => !factHasToken(token))) add(errors, 'EVIDENCE_WRONG_ENTITY_PRESENT', path);
      } else if (q.category === 'negation_restriction') {
        const needsAbsent = ann.modifiers ?? [];
        if (!needsAbsent.length) add(errors, 'EVIDENCE_NEGATION_NEGATIVE_MODIFIER_MISSING', path);
        for (const term of [ann.attribute, ...needsAbsent]) {
          for (const token of tokens(term)) {
            if (current.some(f => new Set(tokens(f.content)).has(token))) add(errors, 'EVIDENCE_NEGATION_NEGATIVE_PRESENT', path);
          }
        }
      } else if (q.category === 'unknown_unclassified') {
        const distinctive = entityTokens(ann.subject);
        if (!distinctive.length || distinctive.some(token => factHasToken(token))) add(errors, 'EVIDENCE_UNKNOWN_SUBJECT_PRESENT', path);
      }
    } else if (q.expected_status === 'uncertain') {
      if (q.category !== 'ambiguity_conflict' || !ann.ambiguity) add(errors, 'EVIDENCE_UNCERTAIN_SHAPE', path);
      const facts = (q.relevant_fact_ids ?? []).map(id => factsById.get(id)).filter(Boolean);
      if (facts.length < 2 || facts.some(f => f.state !== 'current')) add(errors, 'EVIDENCE_UNCERTAIN_FACTS', path);
      const cues = KIND_CUES[ann.attribute];
      for (const fact of facts) {
        if (!includesAllTokens(fact.content, ann.subject)) add(errors, 'EVIDENCE_UNCERTAIN_SUBJECT', `${path}.${fact.id}`);
        if (cues && !includesAnyCue(fact.content, cues)) add(errors, 'EVIDENCE_UNCERTAIN_ATTRIBUTE', `${path}.${fact.id}`);
      }
      const signatures = [...new Set(facts.map(f => valueSignature(ann.attribute, f.content)))];
      if (signatures.length < 2) add(errors, 'EVIDENCE_UNCERTAIN_NOT_CONFLICTING', path);
    }
  }
  return { verifier: 'auto-gold-evidence-v1', errors };
}

function checkContamination(doc, priorDocs, errors) {
  if (!Array.isArray(priorDocs)) return { compared: 0 };
  const prior = priorDocs.map(entry => ({ source: entry.source, norm: normalizeText(entry.text), sh: shingles(entry.text, 4) }));
  const targets = [];
  for (const [fi, fact] of doc.facts.entries()) {
    for (const [hi, text] of [...(fact.history ?? []), fact.content].entries()) targets.push({ path: `facts[${fi}]`, text });
  }
  for (const [qi, q] of doc.queries.entries()) targets.push({ path: `queries[${qi}]`, text: q.query });
  for (const target of targets) {
    const norm = normalizeText(target.text), sh = shingles(target.text, 4);
    let flagged = null;
    for (const ref of prior) {
      if (norm === ref.norm || (sh.size && jaccard(sh, ref.sh) >= CONTAMINATION_JACCARD)) { flagged = ref.source; break; }
    }
    if (flagged) add(errors, 'CONTAMINATED_TEXT', target.path, flagged);
  }
  return { compared: targets.length, prior_docs: prior.length };
}

function checkBlindIsolation(doc, opts, errors) {
  const hasBlind = doc.facts.some(f => f?.split === SEALED_SPLIT) || doc.queries.some(q => q?.split === SEALED_SPLIT);
  const manifestCommit = doc.manifest?.blind_commitment_sha256;
  if (hasBlind) {
    if (!opts.blind) { add(errors, 'BLIND_SPLIT_SEALED', 'split'); return; }
    if (typeof opts.commitment !== 'string' || !HEX64.test(opts.commitment)) add(errors, 'BLIND_COMMITMENT_REQUIRED', 'commitment');
    else if (manifestCommit !== opts.commitment) add(errors, 'BLIND_COMMITMENT_MISMATCH', 'manifest.blind_commitment_sha256');
  } else if (opts.expectBlind) {
    add(errors, 'BLIND_SPLIT_MISSING', 'split');
  }
}

export function validateDataset(doc, opts = {}) {
  const errors = [];
  const options = {
    split: opts.split ?? doc?.manifest?.split ?? (doc?.facts?.[0]?.split ?? 'development'),
    enforceScale: opts.enforceScale ?? true,
    priorDocs: opts.priorDocs ?? null,
    blind: opts.blind ?? false,
    commitment: opts.commitment,
    expectBlind: opts.expectBlind ?? false,
  };
  if (!isObj(doc)) { add(errors, 'DATASET_NOT_OBJECT', 'dataset'); return { ok: false, errors, summary: null }; }
  if (doc.format !== BENCHMARK_FORMAT) add(errors, 'FORMAT_INVALID', 'format');
  if (doc.version !== BENCHMARK_VERSION) add(errors, 'VERSION_INVALID', 'version');
  if (!Array.isArray(doc.facts)) add(errors, 'FACTS_NOT_ARRAY', 'facts');
  if (!Array.isArray(doc.queries)) add(errors, 'QUERIES_NOT_ARRAY', 'queries');
  if (!Array.isArray(doc.facts) || !Array.isArray(doc.queries)) return { ok: false, errors, summary: null };
  checkBlindIsolation(doc, options, errors);
  validateManifest(doc, options.split, errors, options);
  const context = validateFactsAndGroups(doc, errors);
  validateQueries(doc, options.split, context, errors, options);
  const structural = verifyGoldStructural(doc);
  const evidence = verifyGoldEvidence(doc);
  errors.push(...structural.errors, ...evidence.errors);
  if (options.priorDocs) checkContamination(doc, options.priorDocs, errors);
  const summary = {
    split: options.split,
    facts: doc.facts.length,
    queries: doc.queries.length,
    groups: new Set(doc.facts.map(f => f.group_id)).size,
    language_counts: Object.fromEntries(LANGUAGES.map(lang => [lang, doc.queries.filter(q => q.language === lang).length])),
    category_counts: Object.fromEntries(CATEGORIES.map(category => [category, doc.queries.filter(q => q.category === category).length])),
    expected_status_counts: Object.fromEntries(EXPECTED_STATUSES.map(status => [status, doc.queries.filter(q => q.expected_status === status).length])),
  };
  return { ok: errors.length === 0, errors, summary, verifiers: [structural.verifier, evidence.verifier] };
}

export function validateCrossSplit(docs) {
  const errors = [];
  const entries = Object.entries(docs);
  const seenGroups = new Map(), seenFacts = new Map(), seenQueries = new Map(), seenTemplates = new Map();
  const textEntries = [];
  for (const [split, doc] of entries) {
    for (const groupId of new Set(doc.facts.map(f => f.group_id))) {
      if (seenGroups.has(groupId) && seenGroups.get(groupId) !== split) add(errors, 'CROSS_SPLIT_GROUP', `${split}:${groupId}`);
      seenGroups.set(groupId, split);
    }
    for (const fact of doc.facts) {
      if (seenFacts.has(fact.id) && seenFacts.get(fact.id) !== split) add(errors, 'CROSS_SPLIT_FACT_ID', `${split}:${fact.id}`);
      seenFacts.set(fact.id, split);
      for (const text of [...(fact.history ?? []), fact.content]) textEntries.push({ split, kind: 'fact', path: `fact:${fact.id}`, text });
    }
    for (const q of doc.queries) {
      if (seenQueries.has(q.id) && seenQueries.get(q.id) !== split) add(errors, 'CROSS_SPLIT_QUERY_ID', `${split}:${q.id}`);
      seenQueries.set(q.id, split);
      const family = q.template_family;
      if (seenTemplates.has(family) && seenTemplates.get(family) !== split) add(errors, 'CROSS_SPLIT_TEMPLATE_FAMILY', `${split}:${family}`);
      seenTemplates.set(family, split);
      textEntries.push({ split, kind: 'query', path: `query:${q.id}`, text: q.query });
    }
  }
  const indexed = textEntries.map(entry => ({ ...entry, norm: normalizeText(entry.text), sh: shingles(entry.text, 4) }));
  for (let i = 0; i < indexed.length; i++) {
    for (let j = i + 1; j < indexed.length; j++) {
      if (indexed[i].split === indexed[j].split) continue;
      if (indexed[i].norm === indexed[j].norm || jaccard(indexed[i].sh, indexed[j].sh) >= DUP_JACCARD) {
        add(errors, 'CROSS_SPLIT_NEAR_DUPLICATE', `${indexed[i].path}|${indexed[j].path}`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

export function validateFreezeManifest(freeze, docs, fileHashes) {
  const errors = [];
  if (!isObj(freeze) || freeze.format !== FREEZE_FORMAT) { add(errors, 'FREEZE_FORMAT_INVALID', 'freeze.format'); return { ok: false, errors }; }
  if (freeze.split_rule !== 'sorted-group-id + committed seed') add(errors, 'FREEZE_SPLIT_RULE', 'freeze.split_rule');
  if (typeof freeze.seed !== 'string' || !HEX64.test(freeze.seed)) add(errors, 'FREEZE_SEED_INVALID', 'freeze.seed');
  if (!(freeze.blind_commitment_sha256 === null || (typeof freeze.blind_commitment_sha256 === 'string' && HEX64.test(freeze.blind_commitment_sha256)))) add(errors, 'FREEZE_BLIND_COMMITMENT', 'freeze.blind_commitment_sha256');
  if (freeze.blind_status !== 'not_authored_not_in_repository; separate blind author required') add(errors, 'FREEZE_BLIND_STATUS', 'freeze.blind_status');
  if (!isObj(freeze.files)) { add(errors, 'FREEZE_FILES_MISSING', 'freeze.files'); return { ok: false, errors }; }
  for (const split of SPLITS) {
    const entry = freeze.files[split];
    const doc = docs[split];
    if (!isObj(entry)) { add(errors, 'FREEZE_SPLIT_MISSING', `freeze.files.${split}`); continue; }
    if (!doc) { add(errors, 'FREEZE_DATASET_MISSING', split); continue; }
    const actualHash = fileHashes?.[split];
    if (actualHash !== undefined && actualHash !== entry.sha256) add(errors, 'FREEZE_FILE_HASH_MISMATCH', split);
    if (entry.dataset_sha256 !== payloadSha256(doc)) add(errors, 'FREEZE_PAYLOAD_HASH_MISMATCH', split);
    if (entry.facts !== doc.facts.length) add(errors, 'FREEZE_FACT_COUNT', split);
    if (entry.queries !== doc.queries.length) add(errors, 'FREEZE_QUERY_COUNT', split);
    if (entry.groups !== new Set(doc.facts.map(f => f.group_id)).size) add(errors, 'FREEZE_GROUP_COUNT', split);
    if (doc.manifest?.engine_policy_frozen_sha256 !== freeze.engine_policy_frozen_sha256) add(errors, 'FREEZE_ENGINE_HASH', split);
  }
  return { ok: errors.length === 0, errors };
}

/** CLI */
async function main() {
  const args = process.argv.slice(2);
  const flag = name => args.includes(name);
  const value = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const errors = [];
  if (flag('--file')) {
    const file = value('--file');
    if (!file) throw new Error('--file requires a path');
    const doc = JSON.parse(await readFile(file, 'utf8'));
    const blind = flag('--blind');
    const commitment = value('--commitment');
    const priorDocs = flag('--no-prior') ? [] : await loadPriorDocs();
    const result = validateDataset(doc, { blind, commitment, priorDocs, enforceScale: !flag('--no-scale'), expectBlind: blind });
    if (blind) {
      // A sealed blind split is only opened after verifying its commitment; the validator prints counts only.
      if (!result.ok) { console.error(JSON.stringify({ answerability_validation: 'failed', blind: true, errors: result.errors.map(e => ({ code: e.code, path: e.path })) })); process.exit(1); }
      console.log(JSON.stringify({ answerability_validation: 'ok', blind: true, summary: result.summary }));
      return;
    }
    if (!result.ok) { console.error(JSON.stringify({ answerability_validation: 'failed', errors: result.errors.map(e => ({ code: e.code, path: e.path })) })); process.exit(1); }
    console.log(JSON.stringify({ answerability_validation: 'ok', summary: result.summary, verifiers: result.verifiers }));
    return;
  }
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const freeze = JSON.parse(await readFile(new URL('freeze.json', import.meta.url), 'utf8'));
  const docs = {}, fileHashes = {}, priorDocs = await loadPriorDocs();
  for (const split of SPLITS) {
    const bytes = await readFile(new URL(`dataset/${split}.json`, import.meta.url));
    fileHashes[split] = sha256Hex(bytes);
    docs[split] = JSON.parse(bytes.toString('utf8'));
  }
  const freezeCheck = validateFreezeManifest(freeze, docs, fileHashes);
  if (!freezeCheck.ok) errors.push(...freezeCheck.errors);
  for (const split of SPLITS) {
    const result = validateDataset(docs[split], { split, priorDocs });
    if (!result.ok) errors.push(...result.errors.map(e => ({ ...e, path: `${split}:${e.path}` })));
  }
  const cross = validateCrossSplit(docs);
  if (!cross.ok) errors.push(...cross.errors);
  if (errors.length) {
    console.error(JSON.stringify({ answerability_validation: 'failed', errors: errors.map(e => ({ code: e.code, path: e.path })) }));
    process.exit(1);
  }
  const summary = {};
  for (const split of SPLITS) {
    const d = docs[split];
    summary[split] = {
      facts: d.facts.length, queries: d.queries.length, groups: new Set(d.facts.map(f => f.group_id)).size,
      language_counts: Object.fromEntries(LANGUAGES.map(lang => [lang, d.queries.filter(q => q.language === lang).length])),
      category_counts: Object.fromEntries(CATEGORIES.map(category => [category, d.queries.filter(q => q.category === category).length])),
      expected_status_counts: Object.fromEntries(EXPECTED_STATUSES.map(status => [status, d.queries.filter(q => q.expected_status === status).length])),
      sha256: fileHashes[split],
    };
  }
  console.log(JSON.stringify({ answerability_validation: 'ok', blind: 'not_authored_not_in_repository', totals: { facts: docs.development.facts.length + docs.validation.facts.length, queries: docs.development.queries.length + docs.validation.queries.length }, splits: summary }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
