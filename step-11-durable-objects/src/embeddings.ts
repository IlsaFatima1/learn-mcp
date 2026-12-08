import { env } from "cloudflare:workers";
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  isFiniteNumberArray,
  normalizeVector,
  testEmbedder,
  cosineSimilarity,
  toVectorLiteral,
} from "./embeddings-core";

export { EMBEDDING_MODEL, EMBEDDING_DIMENSIONS, testEmbedder, cosineSimilarity, toVectorLiteral } from "./embeddings-core";

/** Minimal shape of the Workers AI binding we use (standard MCP/Workers, no client-specific APIs). */
type AiBinding = {
  run: (model: string, input: { text: string[] }) => Promise<unknown>;
};

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

export type EmbeddingProvider = "ai" | "test";

function getProvider(): EmbeddingProvider {
  const e = env as unknown as { EMBEDDINGS_PROVIDER?: string };
  return (e.EMBEDDINGS_PROVIDER ?? "ai").toLowerCase() === "test" ? "test" : "ai";
}

async function aiEmbed(texts: string[]): Promise<number[][]> {
  const ai = (env as unknown as { AI?: AiBinding }).AI;
  if (!ai || typeof ai.run !== "function") {
    throw new EmbeddingError("Workers AI binding `AI` is not configured.");
  }
  let result: unknown;
  try {
    result = await ai.run(EMBEDDING_MODEL, { text: texts });
  } catch (error) {
    throw new EmbeddingError(`Workers AI embedding call failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const data = (result as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length !== texts.length) {
    throw new EmbeddingError("Workers AI returned an unexpected embedding response shape.");
  }
  return data.map((vector, index) => {
    if (!isFiniteNumberArray(vector, EMBEDDING_DIMENSIONS)) {
      throw new EmbeddingError(
        `Embedding ${index} did not contain exactly ${EMBEDDING_DIMENSIONS} finite numbers. ` +
          `Model ${EMBEDDING_MODEL} must match vector(${EMBEDDING_DIMENSIONS}).`,
      );
    }
    return normalizeVector(vector);
  });
}

/** Single-text embedding. Fails loudly unless the vector has exactly EMBEDDING_DIMENSIONS finite numbers. */
export async function embed(text: string): Promise<number[]> {
  const [vector] = await embedBatch([text]);
  return vector;
}

/** Batch embedding. Same model for questions and passages; validates dimensions on every vector. */
export async function embedBatch(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  for (const t of texts) {
    if (typeof t !== "string" || t.trim().length === 0) throw new EmbeddingError("Cannot embed empty text.");
  }
  if (getProvider() === "test") return texts.map((t) => testEmbedder(t));
  return aiEmbed(texts);
}
