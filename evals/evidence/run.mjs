/**
 * Evidence-drift eval: frozen fictional Aurora facts with links and witnesses.
 * Creates a clean temporary workspace in tmpdir, runs evaluateFactDependencies and
 * evaluateCollectionWorkspaceWitnesses, and scores labelled drift (expected 1.00 / 1.00, 0 false positives).
 * Offline, native Node, no model. Fictional fixtures only.
 */
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { evaluateFactDependencies } from '../../src/memory/evidence.mjs';
import { evaluateCollectionWorkspaceWitnesses } from '../../local/witnesses.mjs';

const corpus = JSON.parse(await readFile(new URL('corpus.json', import.meta.url), 'utf8'));
const args = new Set(process.argv.slice(2));
const now = Date.parse(corpus.now);

function buildRows(facts) {
  return facts.map(fact => {
    const payload = {
      content: fact.content,
      source: 'fictional evidence eval',
      observed_at: fact.observed_at ?? '2025-01-01T00:00:00.000Z',
      valid_from: fact.valid_from ?? '2025-01-01T00:00:00.000Z',
      expires_at: fact.expires_at ?? null
    };
    if (fact.links !== undefined) payload.links = fact.links;
    if (fact.witnesses !== undefined) payload.witnesses = fact.witnesses;
    return {
      id: fact.id,
      collection: corpus.collection,
      version: fact.version ?? 1,
      deleted: fact.deleted ? 1 : 0,
      payload,
      payload_json: JSON.stringify(payload)
    };
  });
}

function writeWorkspaceFiles(workspace, files) {
  const writes = [];
  for (const [relPath, contents] of Object.entries(files)) {
    const segments = relPath.split('/');
    if (!relPath || relPath.startsWith('/') || relPath.includes('\\') || segments.some(s => !s || s === '.' || s === '..')) {
      throw new Error(`Invalid corpus workspace path: ${relPath}`);
    }
    const target = join(workspace, ...segments);
    writes.push(mkdir(dirname(target), { recursive: true }).then(() => writeFile(target, contents, 'utf8')));
  }
  return Promise.all(writes);
}

const depToken = item => `dep|${item.fact_id}|${item.kind}|${item.target_id}|${item.reason}`;
const supToken = item => `sup|${item.fact_id}|${item.target_id}`;
const conToken = item => `con|${item.fact_id}|${item.target_id}`;
const wsToken = id => `ws|${id}`;

function score(actualTokens, expectedTokens) {
  const actual = new Set(actualTokens);
  const expected = new Set(expectedTokens);
  const tp = [...actual].filter(token => expected.has(token)).length;
  const fp = actual.size - tp;
  const fn = expected.size - tp;
  return {
    tp,
    fp,
    fn,
    precision: actual.size ? tp / actual.size : 1,
    recall: expected.size ? tp / expected.size : 1,
    actual: [...actual].sort(),
    expected: [...expected].sort()
  };
}

const rows = buildRows(corpus.facts);
const root = await mkdtemp(join(tmpdir(), 'sm-evidence-eval-'));
let evidence, workspace;
try {
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir, { recursive: true });
  await writeWorkspaceFiles(workspaceDir, corpus.workspace_files ?? {});
  evidence = evaluateFactDependencies(corpus.collection, rows, null, { now });
  workspace = await evaluateCollectionWorkspaceWitnesses(rows, { workspaceDir });
} finally {
  await rm(root, { recursive: true, force: true });
}

const labels = corpus.labels;
const expectedTokens = [
  ...labels.dependency_drift.map(depToken),
  ...labels.superseded_active.map(supToken),
  ...labels.explicit_contradictions.map(conToken),
  ...labels.workspace_drifted_fact_ids.map(wsToken)
];
const actualTokens = [
  ...evidence.dependency_drift.map(depToken),
  ...evidence.superseded_active.map(supToken),
  ...evidence.explicit_contradictions.map(conToken),
  ...workspace.drifted_fact_ids.map(wsToken)
];
const drift = score(actualTokens, expectedTokens);
const cleanFactsDrifted = (labels.clean_fact_ids ?? []).filter(id =>
  evidence.drifted_fact_ids.includes(id) || workspace.drifted_fact_ids.includes(id));
const ok = drift.precision === 1 && drift.recall === 1 && drift.fp === 0 && drift.fn === 0
  && workspace.unverifiable === 0 && cleanFactsDrifted.length === 0;

const f = value => value.toFixed(2);
const summary = {
  format: 'evidence-eval-result-v1',
  ok,
  precision: drift.precision,
  recall: drift.recall,
  true_positives: drift.tp,
  false_positives: drift.fp,
  false_negatives: drift.fn,
  labelled_items: drift.expected.length,
  clean_facts_drifted: cleanFactsDrifted,
  dependency_drift: evidence.dependency_drift,
  superseded_active: evidence.superseded_active,
  explicit_contradictions: evidence.explicit_contradictions,
  evidence_summary: evidence.summary,
  workspace: {
    checked_facts: workspace.checked_facts,
    checked_witnesses: workspace.checked_witnesses,
    drifted: workspace.drifted,
    unverifiable: workspace.unverifiable,
    ok_count: workspace.ok_count,
    drifted_fact_ids: workspace.drifted_fact_ids
  }
};

if (args.has('--json')) console.log(JSON.stringify(summary, null, 2));
else {
  const table = [
    '# Evidence drift eval (fictional Aurora fixtures)',
    '',
    '| Check | Items | True positives | False positives | Missed | Precision | Recall |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| Labelled drift (links, fact_version, workspace) | ${drift.expected.length} | ${drift.tp} | ${drift.fp} | ${drift.fn} | ${f(drift.precision)} | ${f(drift.recall)} |`,
    '',
    `Workspace witnesses: ${workspace.checked_witnesses} checked across ${workspace.checked_facts} fact(s), ${workspace.ok_count} ok, ${workspace.drifted} drifted, ${workspace.unverifiable} unverifiable.`,
    `Dependency drift: ${evidence.summary.dependency_drift}; active supersedes: ${evidence.summary.superseded_active}; explicit contradictions: ${evidence.summary.explicit_contradictions}.`,
    `Clean facts drifted: ${cleanFactsDrifted.length}.`
  ].join('\n');
  console.log(table);
}

if (args.has('--check')) {
  if (!ok) {
    console.error(`Evidence eval invariants violated: precision=${f(drift.precision)} recall=${f(drift.recall)} fp=${drift.fp} fn=${drift.fn} unverifiable=${workspace.unverifiable}`);
    process.exitCode = 1;
  } else if (!args.has('--json')) console.log('evidence eval matches the frozen labels');
}
