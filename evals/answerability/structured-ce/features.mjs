/**
 * Feature extraction for the isolated Structured CE experiment. It reuses the
 * frozen Soft CE base signal read-only for a fair comparison and appends the
 * Constraint Matcher, Temporal Reasoner and Conflict Resolver features.
 * Only query text, authorized candidate content and runtime candidate metadata
 * reach this module; gold labels, IDs, annotations, template fields and
 * discarded indices are never features.
 */
import { extractSignals as extractBaseSignals, features as baseFeatures } from '../soft-ce/features.mjs';
import {
  analyzeStructured, PAIR_STRUCTURED_FEATURES, QUERY_DIRECT_STRUCTURED_FEATURES,
} from './components.mjs';

export const STRUCTURED_FAMILY_COMPONENTS = Object.freeze({
  base: Object.freeze([]),
  constraint: Object.freeze(['constraint']),
  temporal: Object.freeze(['temporal']),
  conflict: Object.freeze(['conflict']),
  constraint_temporal: Object.freeze(['constraint', 'temporal']),
  constraint_conflict: Object.freeze(['constraint', 'conflict']),
  temporal_conflict: Object.freeze(['temporal', 'conflict']),
  full: Object.freeze(['constraint', 'temporal', 'conflict']),
});
export const STRUCTURED_FAMILIES = Object.freeze(Object.keys(STRUCTURED_FAMILY_COMPONENTS));
export const STRUCTURED_COMPONENT_ORDER = Object.freeze(['constraint', 'temporal', 'conflict']);
export const STRUCTURED_FEATURE_FORMAT = 'shared-memory-answerability-structured-ce-features-v1';
export const STRUCTURED_SIGNAL_FORMAT = 'shared-memory-answerability-structured-ce-signal-v1';

export function hasExactId(candidates) {
  return candidates.some(candidate => Array.isArray(candidate?.retrieval?.channels) && candidate.retrieval.channels.includes('exact_id'));
}

export function extractStructuredSignals(query, candidates, scores, policy) {
  if (!Array.isArray(scores) || scores.length !== candidates.length || !scores.every(Number.isFinite)) {
    throw new Error('Unaligned CE scores');
  }
  if (!candidates.length || hasExactId(candidates)) return null;
  const base = extractBaseSignals(query, candidates, scores, policy);
  if (!base) return null;
  const analysis = analyzeStructured(query, candidates);
  return {
    format: STRUCTURED_SIGNAL_FORMAT,
    base,
    analysis,
    scores,
  };
}

function enabledComponents(family) {
  const components = STRUCTURED_FAMILY_COMPONENTS[family];
  if (!components) throw new Error(`Unknown structured feature family: ${family}`);
  return components;
}

export function structuredPairFeatures(pair, family) {
  const out = [];
  for (const component of STRUCTURED_COMPONENT_ORDER) {
    if (!enabledComponents(family).includes(component)) continue;
    for (const name of PAIR_STRUCTURED_FEATURES[component]) out.push(Number(pair[name] ?? 0));
  }
  return out;
}

export function structuredQueryFeatures(analysis, family) {
  const out = [];
  const pairs = analysis.pairs.length ? analysis.pairs : [{}];
  for (const component of STRUCTURED_COMPONENT_ORDER) {
    if (!enabledComponents(family).includes(component)) continue;
    for (const name of PAIR_STRUCTURED_FEATURES[component]) {
      const values = pairs.map(pair => Number(pair[name] ?? 0));
      out.push(Math.max(...values));
      out.push(values.reduce((sum, value) => sum + value, 0) / values.length);
    }
    for (const name of QUERY_DIRECT_STRUCTURED_FEATURES[component]) out.push(Number(analysis.query[name] ?? 0));
  }
  return out;
}

export function pairVector(signal, index, family) {
  const base = baseFeatures(signal.base.pair[index], 'generic');
  return [...base, ...structuredPairFeatures(signal.analysis.pairs[index], family)];
}

export function queryVector(signal, family) {
  const base = baseFeatures(signal.base.query, 'generic');
  return [...base, ...structuredQueryFeatures(signal.analysis, family)];
}

export function structuredFeatureNames(family) {
  const pair = [], query = [];
  for (const component of STRUCTURED_COMPONENT_ORDER) {
    if (!enabledComponents(family).includes(component)) continue;
    for (const name of PAIR_STRUCTURED_FEATURES[component]) {
      const prefixed = `${component}.${name}`;
      pair.push(prefixed);
      query.push(`${prefixed}.max`, `${prefixed}.mean`);
    }
    for (const name of QUERY_DIRECT_STRUCTURED_FEATURES[component]) query.push(`${component}.${name}`);
  }
  return { pair, query };
}

export function structuredVectorLengths(signal, family) {
  return {
    pair: pairVector(signal, 0, family).length,
    query: queryVector(signal, family).length,
  };
}
