/** Pure embedding helpers — no Cloudflare bindings; safe to import in Node scripts and tests. */
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

export function isFiniteNumberArray(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.length === length && value.every((n) => typeof n === "number" && Number.isFinite(n));
}

export function normalizeVector(vector: number[]): number[] {
  let sumSq = 0;
  for (const n of vector) sumSq += n * n;
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return vector.slice();
  return vector.map((n) => n / norm);
}

export function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function stem(token: string): string {
  let t = token;
  if (t.length > 4 && t.endsWith("ies")) t = `${t.slice(0, -3)}y`;
  else if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) t = t.slice(0, -1);
  return t;
}

const STOPWORDS = new Set([
  "a","an","and","are","as","at","be","by","can","do","does","for","from","how","i","if","in","is","it","my","of","on","or","our","the","to","we","what","when","who","will","with","you","your",
]);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
    .map(stem);
}

/** Deterministic, network-free embedder for CI. Hashed term-frequency + trigrams, L2-normalized. NOT a real semantic model. */
export function testEmbedder(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const tokens = tokenize(text);
  if (tokens.length === 0) {
    vector[0] = 1;
    return vector;
  }
  for (const token of tokens) {
    vector[fnv1a(token) % EMBEDDING_DIMENSIONS] += 1;
    for (let i = 0; i + 3 <= token.length; i++) {
      vector[fnv1a(token.slice(i, i + 3)) % EMBEDDING_DIMENSIONS] += 0.25;
    }
  }
  return normalizeVector(vector);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** pgvector text literal for a parameterized `$n::vector`. */
export function toVectorLiteral(vector: number[]): string {
  if (!isFiniteNumberArray(vector, EMBEDDING_DIMENSIONS)) {
    throw new Error(`Vector literal requires exactly ${EMBEDDING_DIMENSIONS} finite numbers.`);
  }
  return `[${vector.map((n) => (Object.is(n, -0) ? "0" : String(n))).join(",")}]`;
}
