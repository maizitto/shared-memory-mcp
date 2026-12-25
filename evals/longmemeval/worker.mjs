/** One evaluation process: receives one question at a time from run.mjs. */
import { pathToFileURL } from 'node:url';
import { evaluateQuestion } from './harness.mjs';
import { cachedProvider } from './cache.mjs';

let options, embedding = null;
process.on('disconnect', () => process.exit(0));
process.on('message', async message => {
  try {
    if (message.options) {
      options = message.options;
      if (options.config === 'builtin') {
        const { builtinEmbeddingProvider } = await import(pathToFileURL(options.providerModule).href);
        const provider = await builtinEmbeddingProvider(options.modelsDir ? { modelsDir: options.modelsDir } : {});
        embedding = options.cache ? cachedProvider(provider, options.cache) : provider;
      }
      process.send({ ready: true, fingerprint: embedding?.fingerprint ?? null });
    } else if (message.entry) {
      embedding?.refresh?.();
      process.send({ outcome: await evaluateQuestion(message.entry, { granularity: options.granularity, embedding }) });
    } else {
      await embedding?.close?.();
      process.disconnect();
    }
  } catch (error) {
    process.send({ error: error?.message ?? String(error) });
  }
});
