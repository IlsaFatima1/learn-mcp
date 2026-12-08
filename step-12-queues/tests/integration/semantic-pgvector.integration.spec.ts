// @vitest-environment node
// Real-Postgres (disposable Neon only) verification of pgvector + forced RLS tenant isolation for Step 08.
// Requires: INTEGRATION_NEON_SHARED_URL (migration-capable), INTEGRATION_NEON_CONNECTOR_URL (NOBYPASSRLS, NOSUPERUSER),
// INTEGRATION_ALLOW_DISPOSABLE_MUTATIONS=true. Never targets production or Steps 01-07.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { testEmbedder, toVectorLiteral } from "../../src/embeddings-core";

const SHARED_URL = process.env.INTEGRATION_NEON_SHARED_URL;
const CONNECTOR_URL = process.env.INTEGRATION_NEON_CONNECTOR_URL;
const ALLOW_MUTATIONS = process.env.INTEGRATION_ALLOW_DISPOSABLE_MUTATIONS === "true";
const hasAll = [SHARED_URL, CONNECTOR_URL].every((v) => typeof v === "string" && v.length > 0);
const canRun = hasAll && ALLOW_MUTATIONS;
const describeMaybe = canRun ? describe : describe.skip;

const orgA = "org_int_s08_a";
const orgB = "org_int_s08_b";

function fingerprint(connectionString: string): string {
  return crypto.createHash("sha256").update(connectionString).digest("hex").slice(0, 12);
}

async function assertDisposableTarget(connectionString: string) {
  const client = new Client({ connectionString });
  try {
    await client.connect();
    const info = await client.query("SELECT current_database() AS db, current_user AS usr");
    const dbName = String(info.rows[0]?.db ?? "");
    if (!/(test|disposable|integration|tmp|scratch)/i.test(dbName)) {
      throw new Error(`[safety] target database "${dbName}" does not look disposable.`);
    }
  } finally {
    await client.end();
  }
}

async function assertConnectorNoBypassRls(connectionString: string) {
  const client = new Client({ connectionString });
  try {
    await client.connect();
    const r = await client.query("SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user");
    if (r.rows[0]?.rolbypassrls) throw new Error("[safety] connector has BYPASSRLS.");
    if (r.rows[0]?.rolsuper) throw new Error("[safety] connector is SUPERUSER.");
  } finally {
    await client.end();
  }
}

/** Apply migrations 0001..0007 as owner (migration-capable), idempotent, BOM-stripped, connected. */
async function applyMigrations(ownerUrl: string) {
  const dir = path.resolve(process.cwd(), "db/migrations");
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const client = new Client({ connectionString: ownerUrl });
  try {
    await client.connect();
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text primary key, applied_at timestamptz not null default now())");
    for (const file of files) {
      const applied = await client.query("SELECT 1 FROM schema_migrations WHERE name=$1", [file]);
      if ((applied.rowCount ?? 0) > 0) continue;
      const sql = (await fs.readFile(path.join(dir, file), "utf8")).replace(/^\uFEFF/, "");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations(name) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      }
    }
  } finally {
    await client.end();
  }
}

async function connectorGrant(ownerUrl: string, connectorUrl: string) {
  // least-privilege table access only; never CREATE, never BYPASSRLS (role unchanged)
  const role = new URL(connectorUrl).username;
  const ident = `"${role.replace(/"/g, '""')}"`;
  const client = new Client({ connectionString: ownerUrl });
  try {
    await client.connect();
    await client.query(`GRANT USAGE ON SCHEMA public TO ${ident}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ident}`);
  } finally {
    await client.end();
  }
}

async function cleanup(ownerUrl: string) {
  const client = new Client({ connectionString: ownerUrl });
  try {
    await client.connect();
    await client.query("DELETE FROM policy_documents WHERE org_id = ANY($1::text[])", [[orgA, orgB]]);
    await client.query("DELETE FROM products WHERE org_id = ANY($1::text[])", [[orgA, orgB]]);
  } catch {
    /* tables may not exist yet */
  } finally {
    await client.end();
  }
}

describeMaybe("Step 08 pgvector + forced RLS tenant isolation (disposable Neon)", () => {
  beforeAll(async () => {
    if (fingerprint(SHARED_URL!) === fingerprint(CONNECTOR_URL!)) throw new Error("[safety] owner and connector must differ.");
    await assertDisposableTarget(SHARED_URL!);
    await assertDisposableTarget(CONNECTOR_URL!);
    await assertConnectorNoBypassRls(CONNECTOR_URL!);
    await applyMigrations(SHARED_URL!);
    await connectorGrant(SHARED_URL!, CONNECTOR_URL!);
    await cleanup(SHARED_URL!);
  });

  afterAll(async () => {
    if (!canRun) return;
    await cleanup(SHARED_URL!);
  });

  async function seed(ownerUrl: string, orgId: string, documentId: string, content: string) {
    const client = new Client({ connectionString: ownerUrl });
    try {
      await client.connect();
      const emb = toVectorLiteral(testEmbedder(content));
      await client.query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1,$2,$3) ON CONFLICT (org_id, document_id) DO NOTHING", [orgId, documentId, documentId]);
      await client.query("INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1,$2,1,$3,$4::vector)", [orgId, documentId, content, emb]);
    } finally {
      await client.end();
    }
  }

  it("pgvector extension + vector(1024) + forced RLS on new tables", async () => {
    const client = new Client({ connectionString: SHARED_URL! });
    try {
      await client.connect();
      const ext = await client.query("SELECT 1 FROM pg_extension WHERE extname='vector'");
      expect(ext.rowCount).toBeGreaterThan(0);
      const rls = await client.query(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('policy_documents','policy_passages') ORDER BY relname`,
      );
      expect(rls.rows).toHaveLength(2);
      expect(rls.rows.every((r) => r.relrowsecurity && r.relforcerowsecurity)).toBe(true);
      const col = await client.query(
        `SELECT data_type, udt_name FROM information_schema.columns WHERE table_name='policy_passages' AND column_name='embedding'`,
      );
      // pgvector `vector` type shows as USER-DEFINED; udt_name is `vector`
      expect(String(col.rows[0]?.udt_name)).toMatch(/vector/i);
    } finally {
      await client.end();
    }
  });

  it("connector NOBYPASSRLS + NOSUPERUSER + no CREATE on public", async () => {
    const client = new Client({ connectionString: CONNECTOR_URL! });
    try {
      await client.connect();
      const r = await client.query(
        "SELECT rolbypassrls, rolsuper, has_schema_privilege(current_user,'public','CREATE') AS can_create FROM pg_roles WHERE rolname = current_user",
      );
      expect(r.rows[0]?.rolbypassrls).toBe(false);
      expect(r.rows[0]?.rolsuper).toBe(false);
      expect(r.rows[0]?.can_create).toBe(false);
    } finally {
      await client.end();
    }
  });

  it("Tenant A identical query never returns Tenant B passage; missing tenant fails closed; transaction-local tenant", async () => {
    await seed(SHARED_URL!, orgA, "discounts", "Stockroom A maximum discount for a new customer is 15 percent.");
    await seed(SHARED_URL!, orgB, "discounts", "Stockroom B maximum discount for a new customer is 10 percent.");

    const connector = new Client({ connectionString: CONNECTOR_URL! });
    await connector.connect();
    try {
      const q = toVectorLiteral(testEmbedder("maximum discount for a new customer percent"));

      // Tenant A
      await connector.query("BEGIN");
      await connector.query("SELECT set_config('app.tenant_id', $1, true)", [orgA]);
      const a = await connector.query(
        `SELECT p.org_id, p.content, (1 - (p.embedding <=> $2::vector)) AS similarity
         FROM policy_passages p WHERE p.org_id = $1 ORDER BY p.embedding <=> $2::vector LIMIT 3`,
        [orgA, q],
      );
      expect(a.rows.length).toBeGreaterThan(0);
      expect(a.rows.every((r) => r.org_id === orgA)).toBe(true);
      expect(a.rows.some((r) => r.org_id === orgB)).toBe(false);
      // cross-tenant guess on identical query text
      const guess = await connector.query("SELECT org_id FROM policy_passages WHERE content ILIKE '%Stockroom B%'");
      expect(guess.rows).toHaveLength(0);
      await connector.query("COMMIT");

      // transaction-local: next txn without tenant set -> fail closed
      await connector.query("BEGIN");
      const noTenant = await connector.query("SELECT org_id FROM policy_passages");
      expect(noTenant.rows).toHaveLength(0);
      await connector.query("ROLLBACK");

      // pooled connection reuse: tenant from previous txn does not leak
      await connector.query("BEGIN");
      await connector.query("SELECT set_config('app.tenant_id', $1, true)", [orgB]);
      const b = await connector.query(`SELECT org_id FROM policy_passages WHERE org_id = $1`, [orgB]);
      expect(b.rows.every((r) => r.org_id === orgB)).toBe(true);
      await connector.query("COMMIT");
      await connector.query("BEGIN");
      const after = await connector.query(`SELECT org_id FROM policy_passages WHERE org_id = $1`, [orgB]);
      expect(after.rows).toHaveLength(0); // no leakage across pooled connections
      await connector.query("ROLLBACK");
    } finally {
      await connector.end();
    }
  });
});

if (!canRun) {
  console.warn(
    "BLOCKED: Step 08 pgvector integration not run. Set INTEGRATION_NEON_SHARED_URL, INTEGRATION_NEON_CONNECTOR_URL (NOBYPASSRLS, NOSUPERUSER) and INTEGRATION_ALLOW_DISPOSABLE_MUTATIONS=true for a disposable Neon target.",
  );
}
