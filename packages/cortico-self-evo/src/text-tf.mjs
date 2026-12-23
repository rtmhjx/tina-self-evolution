// Self-contained FTS/lexical tokenizer with TF preservation and camelCase/snake_case subword splitting.
// Zero external dependencies; pure Node >= 24 ESM.

/**
 * Splits identifier chunks such as `camelCase`, `PascalCase`, `HTTPServer`,
 * `snake_case`, `kebab-case`, and `dotted.path/name` into lowercase subwords.
 *
 * @param {string} rawChunk
 * @returns {string[]}
 */
export function splitIdentifierSubwords(rawChunk) {
  const chunk = String(rawChunk || '');
  if (!chunk) return [];
  const camelExpanded = chunk
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return camelExpanded
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Tokenizes mixed CJK + identifier text into lexical terms.
 * Preserves term frequency on index side (`forQuery: false`) and deduplicates on query side (`forQuery: true`).
 *
 * @param {string} text
 * @param {{ forQuery?: boolean, maxTermFreq?: number }} [opts]
 * @returns {string[]}
 */
export function segmentForFts(text, { forQuery = false, maxTermFreq = 64 } = {}) {
  const raw = String(text || '');
  const tokens = [];

  for (const m of raw.matchAll(/[A-Za-z0-9_.:/\\-]+|[\u4e00-\u9fff]+/g)) {
    const chunk = m[0];
    if (/^[\u4e00-\u9fff]+$/.test(chunk)) {
      const chars = Array.from(chunk);
      if (chars.length === 1) {
        tokens.push(chars[0]);
      } else {
        for (let i = 0; i < chars.length - 1; i++) tokens.push(chars[i] + chars[i + 1]);
        if (!forQuery) tokens.push(...chars);
      }
      continue;
    }

    const fullLower = chunk.toLowerCase();
    tokens.push(fullLower);
    const subwords = splitIdentifierSubwords(chunk);
    if (subwords.length > 1 || (subwords.length === 1 && subwords[0] !== fullLower)) {
      for (const sw of subwords) {
        if (sw !== fullLower) tokens.push(sw);
      }
    }
  }

  if (forQuery) {
    return [...new Set(tokens)];
  }

  if (!Number.isFinite(maxTermFreq) || maxTermFreq <= 0) {
    return tokens;
  }

  const counts = new Map();
  const capped = [];
  for (const tok of tokens) {
    const n = (counts.get(tok) ?? 0) + 1;
    if (n <= maxTermFreq) {
      counts.set(tok, n);
      capped.push(tok);
    }
  }
  return capped;
}
