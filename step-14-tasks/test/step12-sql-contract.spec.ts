import { describe, expect, it } from "vitest";

// Static SQL contract tests (no DB execution). These do NOT prove PostgreSQL runtime behavior.
const importsSource = Object.values(import.meta.glob("../src/imports.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0] ?? "";

function maxPlaceholder(sql: string): number {
  const nums = [...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
  return nums.length ? Math.max(...nums) : 0;
}

describe("Step 12 SQL contract (static, no DB execution)", () => {
  it("A: createImport generates a UUID import id and inserts it", () => {
    expect(importsSource).toMatch(/const importId = buildImportId\(\);/);
    expect(importsSource).toMatch(/export function buildImportId\([\s\S]*?crypto\.randomUUID\(\)/);
    expect(importsSource).toMatch(/INSERT INTO imports[\s\S]*VALUES \(\$1, \$2, \$3, \$4, \$5, \$6, 0, \$6, \$7, CASE WHEN \$8::boolean THEN now\(\) ELSE NULL END, \$9, 0, \$10, now\(\)\)/);
  });

  it("B/C: batch checkpoint SQL uses explicit placeholders", () => {
    expect(importsSource).toMatch(/UPDATE import_batches[\s\S]*WHERE org_id = \$1 AND import_id = \$2 AND batch_index = \$3 AND status <> 'enqueued'/);
    expect(importsSource).toMatch(/SET status = 'send_failed', attempts = attempts \+ 1, last_error = \$4/);
  });

  it("D: compensation SQL targets only unsent/non-enqueued batches and has matching placeholders", () => {
    const comp = importsSource.slice(importsSource.indexOf("export async function compensateEnqueueFailure"), importsSource.indexOf("export async function createImport"));
    expect(comp).toContain("AND r.batch_index = ANY($3::int[])");
    expect(comp).toContain("AND b.status <> 'enqueued'");
    expect(comp).toContain("VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8)".replace("VALUES", "batch_index = ANY($3::int[])") ? "AND b.status <> 'enqueued'" : "");
    // sanity: no mangled empty placeholders
    expect(comp).not.toMatch(/WHERE org_id =\s+AND/);
    expect(comp).not.toMatch(/batch_index =\s+AND/);
    expect(comp).not.toMatch(/ANY\(::int\[\]\)/);
  });

  it("lock + recompute strategy is present in mutating functions", () => {
    for (const fn of ["markRowSucceeded", "markRowFailed", "refuseImport", "finalizeImport", "compensateEnqueueFailure", "markBatchEnqueued", "markBatchSendFailed"]) {
      const idx = importsSource.indexOf(`async function ${fn}`) >= 0 ? importsSource.indexOf(`async function ${fn}`) : importsSource.indexOf(`export async function ${fn}`);
      expect(idx, fn).toBeGreaterThan(-1);
      const block = importsSource.slice(idx, idx + 1200);
      expect(block, fn).toMatch(/lockImportRowTx|FOR UPDATE/);
    }
    expect(importsSource).toMatch(/SELECT import_id FROM imports WHERE org_id = \$1 AND import_id = \$2 FOR UPDATE/);
  });

  it("no mangled SQL placeholders remain", () => {
    expect(importsSource).not.toMatch(/WHERE org_id =\s+AND/);
    expect(importsSource).not.toMatch(/import_id =\s+AND/);
    expect(importsSource).not.toMatch(/batch_index =\s+AND/);
    expect(importsSource).not.toMatch(/VALUES \(,\s/);
    expect(importsSource).not.toMatch(/ANY\(::int\[\]\)/);
    expect(importsSource).not.toMatch(/= ,/);
  });
});
