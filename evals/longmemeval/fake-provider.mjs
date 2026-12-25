/** Stand-in for the built-in model, for tests only: hashed bag of words, no meaning at all. */
export function builtinEmbeddingProvider() {
  const dimensions = 64;
  const embed = async text => {
    const vector = new Array(dimensions).fill(0);
    for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? ['']) {
      let h = 2166136261;
      for (const c of word) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
      vector[h % dimensions] += 1;
    }
    const norm = Math.hypot(...vector);
    return vector.map(v => v / norm);
  };
  return { fingerprint: 'fake-bag-of-words-v1', dimensions, embed, embedMany: texts => Promise.all(texts.map(embed)), async close() {} };
}
