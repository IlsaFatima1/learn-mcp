import { env } from "cloudflare:workers";
import { forTenant, type SqlRow, type TenantRef } from "./db";
import { embed, embedBatch } from "./embeddings";
import { EMBEDDING_DIMENSIONS, toVectorLiteral } from "./embeddings-core";
import { splitIntoPassages } from "./passages";
export { splitIntoPassages } from "./passages";

export type Tenant = Pick<TenantRef, "orgId" | "tier" | "databaseBinding">;

export type Passage = {
  documentId: string;
  document: string;
  line: number;
  content: string;
  sourceUri: string | null;
};

/** A retrieved passage with similarity + citation. */
export type CitedPassage = Passage & {
  similarity: number;
  /** Stable citation string, e.g. `documentId:line`. */
  citation: string;
};

export type RetrievalResult = {
  query: string;
  orgId: string;
  abstained: boolean;
  threshold: number;
  passages: CitedPassage[];
  message: string;
};

export const DEFAULT_RETRIEVAL_LIMIT = 3;
export const MAX_RETRIEVAL_LIMIT = 10;
// Real @cf/baai/bge-m3 measured on the Stockroom policy corpus:
// answerable top-1 = 0.737-0.866, relevant top-3 >= 0.515, off-topic abstain max = 0.433.
// Default 0.45 sits in the measured gap; override with RETRIEVAL_THRESHOLD env or tool input.
export const DEFAULT_RETRIEVAL_THRESHOLD = 0.45;

export const ABSTAIN_MESSAGE =
  "No sufficiently relevant policy was found in your company's documents. The policies do not cover this; say so and do not invent an answer.";

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_RETRIEVAL_LIMIT;
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_RETRIEVAL_LIMIT);
}

function clampThreshold(threshold: number | undefined): number {
  if (threshold === undefined || !Number.isFinite(threshold)) return DEFAULT_RETRIEVAL_THRESHOLD;
  return Math.min(Math.max(threshold, 0), 1);
}

/** Optional configured relevance threshold (RETRIEVAL_THRESHOLD); tool input overrides it. */
function configuredThreshold(): number | undefined {
  const raw = (env as unknown as { RETRIEVAL_THRESHOLD?: string | number }).RETRIEVAL_THRESHOLD;
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

export function citationOf(p: Passage): string {
  return `${p.documentId}:${p.line}`;
}

/** Pure ranking, mirrors pgvector cosine ordering; used by retrieval eval + tests. */
export function rankPassages(
  queryVector: number[],
  passages: Array<Passage & { embedding?: number[] }>,
  opts: { limit?: number; threshold?: number; cosine?: (a: number[], b: number[]) => number },
): CitedPassage[] {
  const limit = clampLimit(opts.limit);
  const threshold = clampThreshold(opts.threshold ?? configuredThreshold());
  const cosine = opts.cosine ?? defaultCosine;
  return passages
    .filter((p) => Array.isArray(p.embedding) && p.embedding.length === EMBEDDING_DIMENSIONS)
    .map((p) => {
      const similarity = cosine(queryVector, p.embedding as number[]);
      return toCited(p, similarity);
    })
    .filter((p) => p.similarity >= threshold)
    .sort((a, b) => b.similarity - a.similarity || a.documentId.localeCompare(b.documentId) || a.line - b.line)
    .slice(0, limit);
}

function defaultCosine(a: number[], b: number[]): number {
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

function toCited(p: Passage, similarity: number): CitedPassage {
  return {
    documentId: p.documentId,
    document: p.document,
    line: p.line,
    content: p.content,
    sourceUri: p.sourceUri ?? null,
    similarity,
    citation: citationOf(p),
  };
}

/**
 * Tenant-scoped semantic search over policy passages.
 * Tenant comes ONLY from server-side context; query runs inside forTenant (app.tenant_id set);
 * RLS + org filter both apply; SQL is parameterized; same model embeds query + passages.
 */
export async function searchSalesPolicy(
  tenant: Tenant,
  query: string,
  opts: { limit?: number; threshold?: number } = {},
): Promise<RetrievalResult> {
  const trimmed = (query ?? "").trim();
  if (trimmed.length === 0) throw new Error("Query must not be empty.");
  const limit = clampLimit(opts.limit);
  const threshold = clampThreshold(opts.threshold ?? configuredThreshold());

  const queryVector = await embed(trimmed);
  const literal = toVectorLiteral(queryVector);

  return forTenant(tenant, async (sql) => {
    const rows = await sql<SqlRow & { document_id: string; title: string; line: number; content: string; source_uri: string | null; similarity: number }>(
      `
        SELECT p.document_id, d.title, p.line, p.content, d.source_uri,
               (1 - (p.embedding <=> $2::vector)) AS similarity
        FROM policy_passages p
        JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
        WHERE p.org_id = $1
          AND p.embedding IS NOT NULL
        ORDER BY p.embedding <=> $2::vector ASC
        LIMIT $3
      `,
      [tenant.orgId, literal, limit],
    );

    const passages: CitedPassage[] = rows
      .map((r) => {
        const documentId = String(r.document_id);
        const line = Number(r.line);
        const similarity = Number(r.similarity);
        return {
          documentId,
          document: String(r.title),
          line,
          content: String(r.content),
          sourceUri: r.source_uri ? String(r.source_uri) : null,
          similarity,
          citation: `${documentId}:${line}`,
        };
      })
      .filter((p) => Number.isFinite(p.similarity) && p.similarity >= threshold);

    const abstained = passages.length === 0;
    return {
      query: trimmed,
      orgId: tenant.orgId,
      abstained,
      threshold,
      passages,
      message: abstained ? ABSTAIN_MESSAGE : `Found ${passages.length} relevant passage(s); cite each source.`,
    };
  });
}

export type FoundProduct = {
  productId: string;
  productName: string;
  description: string | null;
  similarity: number;
  citation: string;
};

/** Tenant-scoped semantic search over product descriptions. */
export async function findProducts(
  tenant: Tenant,
  query: string,
  opts: { limit?: number; threshold?: number } = {},
): Promise<{ query: string; orgId: string; products: FoundProduct[]; abstained: boolean; threshold: number }> {
  const trimmed = (query ?? "").trim();
  if (trimmed.length === 0) throw new Error("Query must not be empty.");
  const limit = clampLimit(opts.limit);
  const threshold = clampThreshold(opts.threshold ?? configuredThreshold());

  const queryVector = await embed(trimmed);
  const literal = toVectorLiteral(queryVector);

  return forTenant(tenant, async (sql) => {
    const rows = await sql<SqlRow & { product_id: string; product_name: string; product_description: string | null; similarity: number }>(
      `
        SELECT product_id, product_name, product_description,
               (1 - (description_embedding <=> $2::vector)) AS similarity
        FROM products
        WHERE org_id = $1
          AND description_embedding IS NOT NULL
        ORDER BY description_embedding <=> $2::vector ASC
        LIMIT $3
      `,
      [tenant.orgId, literal, limit],
    );
    const products: FoundProduct[] = rows
      .map((r) => {
        const productId = String(r.product_id);
        return {
          productId,
          productName: String(r.product_name),
          description: r.product_description ? String(r.product_description) : null,
          similarity: Number(r.similarity),
          citation: `product:${productId}`,
        };
      })
      .filter((p) => Number.isFinite(p.similarity) && p.similarity >= threshold);
    return { query: trimmed, orgId: tenant.orgId, products, abstained: products.length === 0, threshold };
  });
}

export type AddPolicyDocumentInput = {
  documentId: string;
  title: string;
  content: string;
  sourceUri?: string | null;
};

/** Admin-only (checked by caller). One transaction: replace previous version, insert doc + embedded passages. */
export async function addPolicyDocument(tenant: Tenant, input: AddPolicyDocumentInput): Promise<{ documentId: string; passages: number }> {
  const documentId = (input.documentId ?? "").trim();
  const title = (input.title ?? "").trim();
  const content = (input.content ?? "").trim();
  if (!documentId) throw new Error("documentId is required.");
  if (!title) throw new Error("title is required.");
  if (!content) throw new Error("content is required.");

  const split = splitIntoPassages(content);
  if (split.length === 0) throw new Error("Document produced no passages.");
  if (split.length > 500) throw new Error("Document is too large: more than 500 passages.");
  if (content.length > 200_000) throw new Error("Document is too large.");

  // Embed OUTSIDE the transaction; if embedding fails, nothing is written.
  const embeddings = await embedBatch(split.map((p) => p.content));
  const rows = split.map((p, i) => ({
    line: p.line,
    content: p.content,
    embedding: toVectorLiteral(embeddings[i]),
  }));

  await forTenant(tenant, async (sql) => {
    // Replace previous version of this document for THIS company only, atomically.
    await sql(`DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2`, [tenant.orgId, documentId]);
    await sql(
      `INSERT INTO policy_documents (org_id, document_id, title, source_uri, updated_at) VALUES ($1,$2,$3,$4, now())`,
      [tenant.orgId, documentId, title, input.sourceUri ?? null],
    );
    for (const r of rows) {
      await sql(
        `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, updated_at)
         VALUES ($1,$2,$3,$4,$5::vector, now())`,
        [tenant.orgId, documentId, r.line, r.content, r.embedding],
      );
    }
  });

  return { documentId, passages: rows.length };
}
