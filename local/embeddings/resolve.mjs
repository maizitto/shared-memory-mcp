/**
 * The one place that decides which embeddings local search uses. An explicit Ollama model wins; otherwise the
 * database setting switches on the built-in model; otherwise, or when its files are not there, search uses words.
 */
import { LOCAL_OWNER } from '../db.mjs';
import { filesPresent } from './install.mjs';
import { MANIFEST, defaultModelsDir } from './manifest.mjs';
import { builtinEmbeddingProvider } from './provider.mjs';

const SETTING = 'embeddings';

export function embeddingsEnabled(db, owner = LOCAL_OWNER) {
  try { return db.raw.prepare('SELECT value FROM memory_local_settings WHERE owner_id=? AND key=?').get(owner, SETTING)?.value === 'on'; }
  catch { return false; }
}

/** Explicitly switched off, as opposed to never set: what stops an index write already under way. */
export function embeddingsDisabled(db, owner = LOCAL_OWNER) {
  return db.raw.prepare('SELECT value FROM memory_local_settings WHERE owner_id=? AND key=?').get(owner, SETTING)?.value === 'off';
}

const settingStatement = (db, on, owner, now) => db.prepare(`INSERT INTO memory_local_settings(owner_id,key,value,updated_at_ms) VALUES(?,?,?,?)
    ON CONFLICT(owner_id,key) DO UPDATE SET value=excluded.value, updated_at_ms=excluded.updated_at_ms`)
    .bind(owner, SETTING, on ? 'on' : 'off', now);

export async function setEmbeddings(db, on, owner = LOCAL_OWNER, now = Date.now()) {
  await settingStatement(db, on, owner, now).run();
}

/**
 * 'ollama', 'builtin', 'unavailable' (switched on, files not there) or 'off'.
 * `builtin: false` rules the built-in model out; the models folder is only looked at when the setting is on.
 */
export function semanticMode(db, { ollamaModel, builtin, modelsDir } = {}) {
  if (ollamaModel) return 'ollama';
  // An explicit empty model (--ollama '') means no embeddings at all.
  if (ollamaModel === '' || builtin === false || !embeddingsEnabled(db)) return 'off';
  return filesPresent(modelsDir ?? defaultModelsDir()) ? 'builtin' : 'unavailable';
}

// One model process per folder and per program, however many contexts ask.
const providers = new Map();

export function sharedProvider(modelsDir = defaultModelsDir()) {
  let provider = providers.get(modelsDir);
  if (!provider) providers.set(modelsDir, provider = builtinEmbeddingProvider({ modelsDir }));
  return provider;
}

export async function closeSharedProviders() {
  const open = [...providers.values()];
  providers.clear();
  await Promise.all(open.map(provider => provider.close()));
}

/**
 * Switch off and drop the built-in vectors, in one transaction. Unfinished jobs lose their lease, so work already
 * under way records nothing; jobs carry no model name, and any other provider queues its own again. Lexical search
 * then reports nothing as waiting to be indexed.
 */
export async function disableEmbeddings(db, manifest = MANIFEST) {
  const results = await db.batch([
    settingStatement(db, false, LOCAL_OWNER, Date.now()),
    db.prepare(`UPDATE memory_index_jobs SET state='done', lease_token=NULL, lease_until_ms=NULL, last_error_code=NULL
      WHERE owner_id=? AND operation='put' AND state!='done'`).bind(LOCAL_OWNER),
    db.prepare('DELETE FROM local_memory_vectors WHERE embedding_version=?').bind(manifest.fingerprint),
    db.prepare('UPDATE memory_facts SET indexed_fingerprint=NULL WHERE indexed_fingerprint=?').bind(manifest.fingerprint)
  ]);
  return results[2].meta.changes;
}
