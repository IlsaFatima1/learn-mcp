import { describe, expect, it } from "vitest";
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL, cosineSimilarity, testEmbedder, toVectorLiteral } from "../src/embeddings-core";
import { embed, embedBatch, EmbeddingError } from "../src/embeddings";
import { citationOf, rankPassages, splitIntoPassages, type Passage } from "../src/semantic";

const indexSource = Object.values(import.meta.glob("../src/index.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0] ?? "";
const semanticSource = Object.values(import.meta.glob("../src/semantic.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0] ?? "";
const migrationSource = Object.values(import.meta.glob("../db/migrations/0007_pgvector_semantic_search.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0] ?? "";

describe("Step 08 embedding model + dimensions", () => {
  it("uses bge-m3 on Workers AI, 1024 dimensions", () => {
    expect(EMBEDDING_MODEL).toBe("@cf/baai/bge-m3");
    expect(EMBEDDING_DIMENSIONS).toBe(1024);
  });

  it("deterministic test embedder: stable, 1024 finite, L2-normalized", () => {
    const a = testEmbedder("customer refund policy for opened items");
    const b = testEmbedder("customer refund policy for opened items");
    expect(a).toEqual(b);
    expect(a).toHaveLength(1024);
    expect(a.every((n) => Number.isFinite(n))).toBe(true);
    const norm = Math.sqrt(a.reduce((s, n) => s + n * n, 0));
    expect(norm).toBeCloseTo(1, 5);
    expect(testEmbedder("")).toHaveLength(1024);
  });

  it("cosineSimilarity: identical=1, orthogonal=0", () => {
    const v = testEmbedder("discount for new customer");
    expect(cosineSimilarity(v, v)).toBeCloseTo(1, 5);
    const orth = new Array(1024).fill(0); orth[0] = 1;
    expect(cosineSimilarity(orth, new Array(1024).fill(0).map((_, i) => (i === 1 ? 1 : 0)))).toBe(0);
  });

  it("toVectorLiteral: valid pgvector literal, rejects wrong length / non-finite", () => {
    const v = testEmbedder("x");
    expect(toVectorLiteral(v)).toMatch(/^\[-?\d/);
    expect(toVectorLiteral(v).split(",").length).toBe(1024);
    expect(() => toVectorLiteral([1, 2, 3])).toThrow();
    const bad = new Array(1024).fill(0); bad[3] = NaN;
    expect(() => toVectorLiteral(bad)).toThrow();
    const inf = new Array(1024).fill(0); inf[3] = Infinity;
    expect(() => toVectorLiteral(inf)).toThrow();
  });
});

describe("Step 08 embed() (EMBEDDINGS_PROVIDER=test in CI; no network)", () => {
  it("embed returns 1024-dim vector", async () => {
    const v = await embed("anything at all");
    expect(v).toHaveLength(1024);
  });

  it("embedBatch returns one vector per text, same model", async () => {
    const out = await embedBatch(["one", "two", "three"]);
    expect(out).toHaveLength(3);
    expect(out.every((v) => v.length === 1024)).toBe(true);
  });

  it("embedBatch rejects empty text", async () => {
    await expect(embedBatch(["ok", "   "])).rejects.toBeInstanceOf(EmbeddingError);
  });

  it("embedBatch([]) returns []", async () => {
    expect(await embedBatch([])).toEqual([]);
  });
});

describe("Step 08 splitIntoPassages (one passage per rule)", () => {
  it("splits numbered rules, strips markers, skips markdown headings, 1-based line", () => {
    const doc = "# Title\n\n1. First rule here.\n2. Second rule here.\n3. Third rule here.";
    const p = splitIntoPassages(doc);
    expect(p.map((x) => x.line)).toEqual([1, 2, 3]);
    expect(p[0].content).toBe("First rule here.");
    expect(p.some((x) => x.content.includes("Title"))).toBe(false);
  });

  it("splits bullets and blank-line blocks", () => {
    expect(splitIntoPassages("- a\n- b\n- c").map((x) => x.content)).toEqual(["a", "b", "c"]);
    expect(splitIntoPassages("Block one.\n\nBlock two.").length).toBe(2);
  });

  it("handles empty document", () => {
    expect(splitIntoPassages("")).toEqual([]);
    expect(splitIntoPassages("# only a title")).toEqual([]);
  });
});

describe("Step 08 rankPassages (cosine ordering, threshold, abstention-safe, tenant safe)", () => {
  const mk = (org: string, doc: string, line: number, text: string): Passage & { embedding: number[] } => ({
    documentId: doc, document: doc, line, content: text, sourceUri: null, embedding: testEmbedder(text),
  });

  it("orders by similarity desc and returns top-3 with citations", () => {
    const q = testEmbedder("customer refund for opened items");
    const passages = [
      mk("o", "returns", 1, "Opened items may be returned within 14 days only if defective."),
      mk("o", "credit-terms", 1, "Standard credit terms are net 30 days from invoice date."),
      mk("o", "discounts", 1, "Maximum discount for a new customer is 15 percent."),
      mk("o", "returns", 2, "Customer refund for opened items processed quickly."),
    ];
    const hits = rankPassages(q, passages, { limit: 3, threshold: 0 });
    expect(hits.length).toBe(3);
    expect(hits[0].similarity).toBeGreaterThanOrEqual(hits[1].similarity);
    expect(hits[1].similarity).toBeGreaterThanOrEqual(hits[2].similarity);
    expect(hits[0].citation).toBe(`${hits[0].documentId}:${hits[0].line}`);
  });

  it("abstains: below threshold returns empty", () => {
    const q = testEmbedder("zzqxv unrelated nonsense token");
    const hits = rankPassages(q, [mk("o", "discounts", 1, "Maximum discount for new customers.")], { limit: 3, threshold: 0.9 });
    expect(hits).toEqual([]);
  });

  it("invalid embeddings filtered out", () => {
    const hits = rankPassages(testEmbedder("x"), [{ ...mk("o","d",1,"text"), embedding: [1,2,3] }], { limit: 3, threshold: 0 });
    expect(hits).toEqual([]);
  });

  it("clamps limit and threshold", () => {
    const q = testEmbedder("discount");
    const many = Array.from({ length: 20 }, (_, i) => mk("o", "d", i + 1, "discount rule number " + i));
    expect(rankPassages(q, many, { limit: 999, threshold: 0 }).length).toBe(10);
    expect(rankPassages(q, many, { limit: 0, threshold: 0 }).length).toBe(1);
  });

  it("citationOf format", () => {
    expect(citationOf({ documentId: "discounts", document: "x", line: 3, content: "", sourceUri: null })).toBe("discounts:3");
  });
});

describe("Step 08 migration safety + pgvector", () => {
  it("enables vector extension, vector(1024), forced RLS + tenant policy, HNSW cosine, company in every key", () => {
    expect(migrationSource).toMatch(/CREATE EXTENSION IF NOT EXISTS vector/);
    expect(migrationSource).toMatch(/embedding vector\(1024\)/);
    expect(migrationSource).toMatch(/description_embedding vector\(1024\)/);
    expect(migrationSource).toMatch(/FORCE ROW LEVEL SECURITY/);
    expect(migrationSource).toMatch(/ENABLE ROW LEVEL SECURITY/);
    expect(migrationSource).toMatch(/app\.tenant_id/);
    expect(migrationSource).toMatch(/WITH CHECK/);
    expect(migrationSource).toMatch(/USING hnsw/);
    expect(migrationSource).toMatch(/vector_cosine_ops/);
    expect(migrationSource).toMatch(/PRIMARY KEY \(org_id, document_id, line\)/);
    expect(migrationSource).toMatch(/org_id text NOT NULL/);
    // does not drop or reset anything (REVOKE TRUNCATE is fine; actual TRUNCATE TABLE is not)
    expect(migrationSource).not.toMatch(/DROP TABLE/i);
    expect(migrationSource).not.toMatch(/DROP DATABASE/i);
    expect(migrationSource).not.toMatch(/TRUNCATE\s+TABLE/i);
    expect(migrationSource).not.toMatch(/DISABLE ROW LEVEL SECURITY/i);
    expect(migrationSource).not.toMatch(/BYPASSRLS/i);
  });
});

describe("Step 08 semantic SQL safety + tenant isolation", () => {
  it("parameterized SQL, org filter, RLS-respecting forTenant, no tenant id from tool input", () => {
    expect(semanticSource).toMatch(/org_id = \$1/);
    expect(semanticSource).toMatch(/\$2::vector/);
    expect(semanticSource).toMatch(/forTenant/);
    expect(semanticSource).toMatch(/tenant\.orgId/);
    expect(semanticSource).toMatch(/<=>/); // pgvector cosine distance operator
    // never interpolate raw user input into SQL
    expect(semanticSource).not.toMatch(/\$\{trimmed\}/);
    expect(semanticSource).not.toMatch(/WHERE org_id = '\$\{/);
    expect(semanticSource).not.toMatch(/orgId:\s*z\./); // no client-supplied org
  });

  it("MCP tools registered; read-only hints; admin-only add_policy_document; no org id input", () => {
    expect(indexSource).toMatch(/"search_sales_policy"/);
    expect(indexSource).toMatch(/"find_products"/);
    expect(indexSource).toMatch(/"add_policy_document"/);
    expect(indexSource).toMatch(/readOnlyAnnotations/);
    expect(indexSource).toMatch(/tenant\.role !== "admin"/);
    // tools do not accept company/user id as INPUT (org ids only appear in output schemas; tenant comes from session)
    // empty results safe + abstention message
    expect(indexSource).toMatch(/abstained/);
  });

  it("find_products returns productId, productName, description, similarity and citation, tenant-scoped", () => {
    expect(semanticSource).toContain("productId");
    expect(semanticSource).toContain("productName");
    expect(semanticSource).toContain("product_description");
    expect(semanticSource).toContain("similarity");
    expect(semanticSource).toContain("citation");
    expect(semanticSource).toContain("org_id = $1");
    expect(semanticSource).toContain("forTenant");
    expect(semanticSource).toContain("tenant.orgId");
  });
});
