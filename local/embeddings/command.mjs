/**
 * `shared-memory embeddings on|off|status`. Everything outside the terminal is passed in, so tests can use a small
 * fake manifest and a fake model; nothing here is configurable from the environment.
 */
import { existsSync } from 'node:fs';
import { openLocalDb, discoverCollections, LOCAL_OWNER } from '../db.mjs';
import { sqliteVectorStore, syncLocalEmbeddings } from '../ollama.mjs';
import { deleteModelFiles, installModel, verifyFiles } from './install.mjs';
import { MANIFEST, defaultModelsDir, installedFiles, modelDirectory } from './manifest.mjs';
import { disableEmbeddings, embeddingsEnabled, setEmbeddings, sharedProvider } from './resolve.mjs';

const megabytes = bytes => `${Math.round(bytes / 1e6)} MB`;

export function explanation(modelsDir, manifest = MANIFEST) {
  const total = list => list.reduce((sum, item) => sum + item.bytes, 0);
  return `Meaning-based search with a model that runs on this computer. No account, no Ollama, no npm packages.

It downloads ${megabytes(total(manifest.downloads))} and keeps ${megabytes(total(installedFiles(manifest)))} in ${modelDirectory(modelsDir, manifest)}:
  - from registry.npmjs.org: onnxruntime-web (MIT) and @huggingface/tokenizers (Apache-2.0)
  - from huggingface.co and the download servers it redirects to: ${manifest.model} (Apache-2.0)
Every file is checked against a fixed SHA-256. The network is used only for this download.
While it computes, a separate process uses about 900 MB of memory; it is stopped after a minute without requests.
The model reads your facts on this computer and sends them nowhere.
`;
}

/** Index what is already approved, one collection at a time (a grant is limited to eight). */
async function indexExisting(db, cols, embedding, progress) {
  const vectors = sqliteVectorStore(db);
  const total = db.raw.prepare(`SELECT COUNT(*) AS n FROM memory_facts WHERE owner_id=? AND deleted=0
    AND collection_id IN (SELECT value FROM json_each(?)) AND indexed_fingerprint IS NOT ?`)
    .get(LOCAL_OWNER, JSON.stringify(cols), embedding.fingerprint).n;
  let done = 0, failed = null;
  for (const collection of cols) {
    const res = await syncLocalEmbeddings(db, { embedding, vectors, collections: [collection],
      onProgress: n => progress(`Indexing facts: ${Math.min(done + n, total)} of ${total}`) });
    done += res.indexed;
    if (res.status !== 'ok') failed ??= res.error_code ?? 'RETRY_PENDING';
    if (res.unavailable) break;
  }
  progress(null);
  return { done, failed };
}

/**
 * Returns the exit code. `confirm` asks y/N and is null without a terminal; `progress(text)` shows one changing line
 * and `progress(null)` ends it.
 */
export async function embeddingsCommand(action, {
  databasePath, collections = null, yes = false, deleteFiles = false, ollamaModel = null, out, err, confirm = null, progress = () => {},
  modelsDir = defaultModelsDir(), manifest = MANIFEST, fetchImpl = fetch, provider = () => sharedProvider(modelsDir)
} = {}) {
  const suffix = ollamaModel ? `\nNote: the Ollama model "${ollamaModel}" is set and takes precedence over the built-in model while it is.` : '';

  if (action === 'status') {
    const db = await openLocalDb(existsSync(databasePath) ? databasePath : ':memory:');
    try {
      const on = embeddingsEnabled(db), files = await verifyFiles(modelsDir, manifest);
      const vectors = db.raw.prepare('SELECT COUNT(*) AS n FROM local_memory_vectors WHERE embedding_version=?').get(manifest.fingerprint).n;
      out(`setting       ${on ? 'on' : 'off'} (database ${databasePath})\nmodel files   ${files} (${modelDirectory(modelsDir, manifest)})\nvectors       ${vectors}`);
      if (on && files !== 'ready') out(`Search uses words and exact IDs until the files are restored: run "shared-memory embeddings on".`);
      if (suffix) out(suffix.trim());
    } finally { db.close(); }
    return 0;
  }

  if (action === 'off') {
    const db = await openLocalDb(databasePath);
    let removed;
    try { removed = await disableEmbeddings(db, manifest); }
    finally { db.close(); }
    out(`Meaning-based search with the built-in model is off; ${removed} vector(s) removed. Search uses words and exact IDs${ollamaModel ? ' or Ollama' : ''}.`);
    if (deleteFiles) {
      await deleteModelFiles(modelsDir, manifest);
      out(`Model files deleted from ${modelDirectory(modelsDir, manifest)}. Other databases that had it on now search by words.`);
    } else out(`The model files are kept in ${modelDirectory(modelsDir, manifest)} (--delete-files removes them).`);
    return 0;
  }

  out(explanation(modelsDir, manifest));
  if (!yes) {
    if (!confirm) { err('Nothing was changed. Without a terminal, add --yes to confirm.'); return 2; }
    if (!await confirm('Switch it on? [y/N] ')) { out('Cancelled. Nothing was changed.'); return 0; }
  }
  try {
    let shown = '';
    const { downloads } = await installModel({ modelsDir, manifest, fetchImpl, onProgress: ({ url, received, bytes }) => {
      const line = `Downloading ${url.slice(url.lastIndexOf('/') + 1)}: ${Math.floor(received / bytes * 10) * 10}%`;
      if (line !== shown) progress(shown = line);
    } });
    progress(null);
    out(downloads ? 'Downloaded and verified.' : 'The files are already there and verified.');
  } catch (error) {
    progress(null);
    err(`Download failed (${error?.message ?? error?.code ?? 'error'}). The setting was not changed; files already downloaded are kept for the next try. Run "shared-memory embeddings on" again.`);
    return 1;
  }
  const embedding = provider();
  try { await embedding.embed('ready'); }
  catch {
    err('The model could not be started on this computer, so it was not switched on. It needs about 900 MB of free memory.');
    return 1;
  }
  const db = await openLocalDb(databasePath);
  try {
    await setEmbeddings(db, true);
    const cols = collections ?? await discoverCollections(db);
    const { done, failed } = await indexExisting(db, cols, embedding, progress);
    if (failed) {
      err(`It is on, but some facts could not be indexed (${failed}); ${done} indexed. The rest is tried again at a later search, or run "shared-memory reindex".`);
      return 1;
    }
    out(`Meaning-based search is on; ${done} fact(s) indexed. Servers already running use it from their next request.
Check it with: shared-memory search "a question in your own words"
Switch it off with: shared-memory embeddings off${suffix}`);
    return 0;
  } finally { db.close(); }
}
