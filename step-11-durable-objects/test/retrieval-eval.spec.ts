// Semantic retrieval evaluation. Deterministic, no network, no paid AI, no DB.
// `npm run eval:retrieval`. CI fails if found-in-top-three or correct-abstention drops.
import { describe, expect, it } from "vitest";
import retrieval from "../evals/retrieval.json";
import { EMBEDDING_DIMENSIONS, testEmbedder } from "../src/embeddings-core";
import { rankPassages, type Passage } from "../src/semantic";
import { splitIntoPassages } from "../src/passages";

const policyModules = import.meta.glob("../policies/**/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

type CorpusEntry = Passage & { embedding: number[]; orgId: string };

function buildCorpus(): CorpusEntry[] {
  const entries: CorpusEntry[] = [];
  for (const [path, raw] of Object.entries(policyModules)) {
    const parts = path.split("/");
    const file = parts[parts.length - 1];
    const orgId = parts[parts.length - 2] ?? "";
    const documentId = file.replace(/\.md$/, "");
    const titleMatch = raw.match(/^#\s+(.+)$/m);
    const document = titleMatch ? titleMatch[1].trim() : documentId;
    for (const p of splitIntoPassages(raw)) {
      entries.push({
        orgId,
        documentId,
        document,
        line: p.line,
        content: p.content,
        sourceUri: null,
        embedding: testEmbedder(p.content),
      });
    }
  }
  return entries;
}

const corpus = buildCorpus();
const THRESHOLD = typeof retrieval.threshold === "number" ? retrieval.threshold : 0.12;

type EvalQuestion = { id: string; orgId: string; query: string; expect: "abstain" | { documentId: string; line: number } };
const questions: EvalQuestion[] = retrieval.questions as EvalQuestion[];

describe("Step 08 retrieval evaluation (evals/retrieval.json, deterministic test embedder)", () => {
  it("test embedder produces EMBEDDING_DIMENSIONS-length finite vectors", () => {
    const v = testEmbedder("anything");
    expect(v).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(v.every((n) => Number.isFinite(n))).toBe(true);
  });

  it(`question set has ${questions.length} questions, six per company`, () => {
    expect(questions.length).toBe(12);
    const a = questions.filter((q) => q.orgId === "org-stockroom-a").length;
    const b = questions.filter((q) => q.orgId === "org-stockroom-b").length;
    expect(a).toBe(6);
    expect(b).toBe(6);
  });

  const stats = { found: 0, answerable: 0, abstainedCorrectly: 0, abstainTotal: 0 };

  for (const q of questions) {
    it(`${q.id}: ${q.query}`, () => {
      const scoped = corpus.filter((c) => c.orgId === q.orgId); // tenant scoping in eval too
      const queryVector = testEmbedder(q.query);
      const hits = rankPassages(queryVector, scoped, { limit: 3, threshold: THRESHOLD });

      if (q.expect === "abstain") {
        stats.abstainTotal += 1;
        const abstained = hits.length === 0;
        if (abstained) stats.abstainedCorrectly += 1;
        expect(abstained, `expected abstain; got hits ${JSON.stringify(hits.map((h) => h.citation))}`).toBe(true);
        // never return another company's passage
        expect(hits.every((h) => scoped.some((s) => s.documentId === h.documentId && s.line === h.line))).toBe(true);
      } else {
        stats.answerable += 1;
        const expectDoc = q.expect.documentId;
        const expectLine = q.expect.line;
        const inTop3 = hits.some((h) => h.documentId === expectDoc && h.line === expectLine);
        if (inTop3) stats.found += 1;
        // citation correctness: returned hits are real corpus rows in this company, correct document+line
        for (const h of hits) {
          expect(h.citation).toBe(`${h.documentId}:${h.line}`);
          expect(scoped.some((s) => s.documentId === h.documentId && s.line === h.line && s.content === h.content)).toBe(true);
        }
        expect(inTop3, `expected ${expectDoc}:${expectLine} in top3; got ${JSON.stringify(hits.map((h) => h.citation + "~" + h.similarity.toFixed(3)))}`).toBe(true);
      }
    });
  }

  it("reports found-in-top-three and correct abstention; fails if either drops", () => {
    const foundRatio = stats.answerable === 0 ? 1 : stats.found / stats.answerable;
    const abstainRatio = stats.abstainTotal === 0 ? 1 : stats.abstainedCorrectly / stats.abstainTotal;
    console.log(`[eval] found-in-top-three=${stats.found}/${stats.answerable}=${foundRatio.toFixed(3)} correct-abstention=${stats.abstainedCorrectly}/${stats.abstainTotal}=${abstainRatio.toFixed(3)} threshold=${THRESHOLD}`);
    expect(foundRatio).toBeGreaterThanOrEqual(1);
    expect(abstainRatio).toBeGreaterThanOrEqual(1);
  });
});
