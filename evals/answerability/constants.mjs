/** Shared constants for the independent Answerability benchmark protocol (development/validation only). */
export const BENCHMARK_FORMAT = 'shared-memory-answerability-benchmark-v1';
export const BENCHMARK_VERSION = '1.0.0';
export const FREEZE_FORMAT = 'shared-memory-answerability-freeze-v1';
export const GOLD_VERIFICATION_FORMAT = 'shared-memory-answerability-gold-verification-v1';
export const RESULTS_FORMAT = 'shared-memory-answerability-benchmark-results-v1';

export const SPLITS = Object.freeze(['development', 'validation']);
export const SEALED_SPLIT = 'blind';
export const ALL_SPLITS = Object.freeze(['development', 'validation', 'blind']);
export const FACT_STATES = Object.freeze(['current', 'deleted', 'expired', 'future', 'foreign_owner']);
export const HIDDEN_STATES = Object.freeze(['deleted', 'expired', 'future', 'foreign_owner']);
export const LANGUAGES = Object.freeze(['en', 'it', 'fr', 'es', 'de']);
export const EXPECTED_STATUSES = Object.freeze(['supported', 'uncertain', 'abstained']);
export const POLARITIES = Object.freeze(['positive', 'negative', 'restricted', 'not_applicable']);
export const TEMPORAL_SCOPES = Object.freeze(['current', 'past', 'interval', 'not_applicable']);

export const CATEGORIES = Object.freeze([
  'entity_attribute_value',
  'answer_shape',
  'same_entity_wrong_attribute',
  'same_entity_wrong_modifier',
  'same_topic_wrong_entity',
  'negation_restriction',
  'temporality',
  'ambiguity_conflict',
  'multi_fact',
  'exact_id',
  'eligibility',
  'typo_conversational_short',
  'unknown_unclassified',
]);

// Balanced quotas for each of the two authored splits (300 questions each; 600 total).
export const CATEGORY_COUNTS = Object.freeze({
  entity_attribute_value: 40,
  answer_shape: 30,
  same_entity_wrong_attribute: 28,
  same_entity_wrong_modifier: 24,
  same_topic_wrong_entity: 24,
  negation_restriction: 24,
  temporality: 24,
  ambiguity_conflict: 16,
  multi_fact: 20,
  exact_id: 20,
  eligibility: 16,
  typo_conversational_short: 22,
  unknown_unclassified: 12,
});

export const CATEGORY_QUOTAS = Object.freeze({
  development: CATEGORY_COUNTS,
  validation: CATEGORY_COUNTS,
});

export const LANGUAGE_COUNTS = Object.freeze({ en: 225, it: 21, fr: 18, es: 18, de: 18 });
export const LANGUAGE_QUOTAS = Object.freeze({ en: 0.75, it: 0.07, fr: 0.06, es: 0.06, de: 0.06 });
export const GROUP_COUNTS = Object.freeze({ development: 72, validation: 60 });
export const QUESTION_COUNTS = Object.freeze({ development: 300, validation: 300 });
export const BLIND_REQUIREMENTS = Object.freeze({ groups: 108, questions: 600 });
export const TOTAL_GROUPS = 132;
export const TOTAL_QUESTIONS = 600;

export const FROZEN_SEED = '7c9f5d0e4b3a2198f6e1c0d9b8a7654321fedcba9876543210abcdef13579bdf';
export const FROZEN_AT = '2026-12-18T00:00:00.000Z';
export const SPLIT_RULE = 'sorted-group-id + committed seed';
export const AUTHORS = Object.freeze(['benchmark-author-dev-validation']);
export const REVIEWERS = Object.freeze(['auto-gold-structural-v1', 'auto-gold-evidence-v1']);

// Cue tokens that identify each generated attribute family. Used by the independent
// evidence verifier for negative/absence checks, never by the runtime.
export const KIND_CUES = Object.freeze({
  price: ['costs', 'price'],
  hours: ['opens'],
  schedule: ['departs at'],
  frequency: ['run every'],
  location: ['is located on'],
  address: ['street address'],
  contact: ['booking email'],
  color: ['is painted'],
  person: ['is managed by'],
  originDate: ['was founded in'],
  dimension: ['meters tall', 'watchtower'],
  count: ['on display'],
  duration: ['lasts'],
  temperature: ['kept at', 'degrees celsius'],
  power: ['is powered by'],
  condition: ['allowed only when'],
  consequence: ['returned late'],
  loan: ['may borrow'],
  negation: ['not permitted'],
  acceptance: ['accepts', 'are not accepted'],
});

export const CONTAMINATION_JACCARD = 0.5;
export const DUP_JACCARD = 0.82;
