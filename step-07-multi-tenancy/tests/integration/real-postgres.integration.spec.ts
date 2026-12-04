// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const SHARED_URL = process.env.INTEGRATION_NEON_SHARED_URL;
const DEDICATED_URL = process.env.INTEGRATION_NEON_DEDICATED_URL;
const CONNECTOR_URL = process.env.INTEGRATION_NEON_CONNECTOR_URL; // least-privilege role, NOBYPASSRLS
const DEDICATED_CONNECTOR_URL = process.env.INTEGRATION_NEON_DEDICATED_CONNECTOR_URL ?? CONNECTOR_URL;
const ALLOW_MUTATIONS = process.env.INTEGRATION_ALLOW_DISPOSABLE_MUTATIONS === "true";

const required = [SHARED_URL, DEDICATED_URL, CONNECTOR_URL, DEDICATED_CONNECTOR_URL];
const hasAll = required.every((v) => typeof v === "string" && v.length > 0);
const canRun = hasAll && ALLOW_MUTATIONS;
const describeMaybe = canRun ? describe : describe.skip;

function fingerprint(connectionString: string): string {
  // Never print credentials. Fingerprint is for equality/safety checks only.
  return crypto.createHash("sha256").update(connectionString).digest("hex").slice(0, 12);
}

function redactTarget(connectionString: string): string {
  try {
    const u = new URL(connectionString);
    const db = u.pathname.replace(/^\//, "") || "<unknown-db>";
    return `${u.hostname}/${db}`;
  } catch {
    return "<invalid-url>";
  }
}

async function runMigrations(connectionString: string) {
  const migrationsDir = path.resolve(process.cwd(), "db/migrations");
  const files = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
  const client = new Client({ connectionString });
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
    for (const file of files) {
      const applied = await client.query("SELECT 1 FROM schema_migrations WHERE name=$1", [file]);
      if ((applied.rowCount ?? 0) > 0) continue;
      const sql = await fs.readFile(path.join(migrationsDir, file), "utf8");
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

async function assertDisposableTarget(name: string, connectionString: string) {
  console.log(`TMPPROBE assertDisposableTarget ${name} start`);
  const client = new Client({ connectionString });
  try {
    console.log(`TMPPROBE assertDisposableTarget ${name} before connect`);
    await client.connect();
    console.log(`TMPPROBE assertDisposableTarget ${name} connected`);
    const info = await client.query("SELECT current_database() AS current_database, current_user AS current_user, inet_server_addr()::text AS server_addr");
    console.log(`TMPPROBE assertDisposableTarget ${name} queried`);
    const row = info.rows[0];
    const dbName = String(row?.current_database ?? "");
    // Safety guard: refuse obvious non-disposable names. This is not perfect; operators must supply disposable DBs.
    if (!/(test|disposable|integration|tmp|scratch)/i.test(dbName)) {
      throw new Error(
        `[safety] ${name} target database name "${dbName}" does not look disposable. Use a disposable Neon branch/database with test/disposable/integration/tmp/scratch in its name.`,
      );
    }
    return { dbName, user: String(row?.current_user ?? "") };
  } finally {
    console.log(`TMPPROBE assertDisposableTarget ${name} before end`);
    await client.end();
    console.log(`TMPPROBE assertDisposableTarget ${name} after end`);
  }
}

async function assertConnectorNoBypassRls(name: string, connectionString: string) {
  console.log(`TMPPROBE assertConnectorNoBypassRls ${name} start`);
  const client = new Client({ connectionString });
  try {
    console.log(`TMPPROBE assertConnectorNoBypassRls ${name} before connect`);
    await client.connect();
    console.log(`TMPPROBE assertConnectorNoBypassRls ${name} connected`);
    const r = await client.query("SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = current_user");
    console.log(`TMPPROBE assertConnectorNoBypassRls ${name} queried`);
    const row = r.rows[0];
    if (!row) throw new Error(`[safety] ${name} could not read current_user role.`);
    if (row.rolbypassrls) throw new Error(`[safety] ${name} role has BYPASSRLS; use a least-privilege NOBYPASSRLS connector role.`);
    console.log(`TMPPROBE assertConnectorNoBypassRls ${name} ok`);
  } finally {
    console.log(`TMPPROBE assertConnectorNoBypassRls ${name} before end`);
    await client.end();
    console.log(`TMPPROBE assertConnectorNoBypassRls ${name} after end`);
  }
}

async function cleanupTestRows(connectionString: string, orgIds: string[]) {
  const client = new Client({ connectionString });
  try {
    await client.query("DELETE FROM order_items WHERE org_id = ANY($1::text[])", [orgIds]);
    await client.query("DELETE FROM orders WHERE org_id = ANY($1::text[])", [orgIds]);
    await client.query("DELETE FROM products WHERE org_id = ANY($1::text[])", [orgIds]);
    await client.query("DELETE FROM categories WHERE org_id = ANY($1::text[])", [orgIds]);
    await client.query("DELETE FROM customers WHERE org_id = ANY($1::text[])", [orgIds]);
  } finally {
    await client.end();
  }
}

describeMaybe("real postgres integration (disposable Neon only)", () => {
  const orgA = "org_int_rls_a";
  const orgB = "org_int_rls_b";
  const orgDedicated = "org_int_dedicated";

  beforeAll(async () => {
    console.log("TMPPROBE beforeAll start");
    if (fingerprint(SHARED_URL!) === fingerprint(DEDICATED_URL!)) {
      throw new Error("[safety] Shared and dedicated integration targets must be different disposable databases.");
    }
    console.log("TMPPROBE fp ok");
    const a = await assertDisposableTarget("shared", SHARED_URL!);
    console.log("TMPPROBE shared ok", JSON.stringify(a));
    const b = await assertDisposableTarget("dedicated", DEDICATED_URL!);
    console.log("TMPPROBE dedicated ok", JSON.stringify(b));
    const c = await assertConnectorNoBypassRls("shared connector", CONNECTOR_URL!);
    console.log("TMPPROBE shared connector ok");
    const d = await assertConnectorNoBypassRls("dedicated connector", DEDICATED_CONNECTOR_URL!);
    console.log("TMPPROBE dedicated connector ok");
  });

  afterAll(async () => {
    if (!canRun) return;
    await cleanupTestRows(SHARED_URL!, [orgA, orgB]);
    await cleanupTestRows(DEDICATED_URL!, [orgDedicated, orgA, orgB]);
  });

  it("runs migrations on shared and dedicated disposable databases", async () => {
    await runMigrations(SHARED_URL!);
    await runMigrations(DEDICATED_URL!);
    const shared = new Client({ connectionString: SHARED_URL! });
    const dedicated = new Client({ connectionString: DEDICATED_URL! });
    try {
      for (const client of [shared, dedicated]) {
        await client.connect();
        const r = await client.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
          `SELECT c.relrowsecurity, c.relforcerowsecurity
           FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
           WHERE n.nspname='public' AND c.relname='customers'`,
        );
        expect(r.rows[0]?.relrowsecurity).toBe(true);
        expect(r.rows[0]?.relforcerowsecurity).toBe(true);
      }
    } finally {
      await shared.end();
      await dedicated.end();
    }
  });

  it("enforces RLS with least-privilege connector role on shared DB", async () => {
    const owner = new Client({ connectionString: SHARED_URL! });
    const connector = new Client({ connectionString: CONNECTOR_URL! });
    await owner.connect();
    await connector.connect();
    try {
      await cleanupTestRows(SHARED_URL!, [orgA, orgB]);
      await owner.query(
        "INSERT INTO customers (org_id,customer_id,customer_name,customer_email,customer_city) VALUES ($1,'cA','A','a@ex.com','X'),($2,'cB','B','b@ex.com','Y')",
        [orgA, orgB],
      );

      await connector.query("BEGIN");
      await connector.query("SELECT set_config('app.tenant_id', $1, true)", [orgA]);
      const visible = await connector.query("SELECT org_id, customer_id FROM customers WHERE org_id IN ($1,$2) ORDER BY customer_id", [orgA, orgB]);
      expect(visible.rows).toHaveLength(1);
      expect(visible.rows[0]?.org_id).toBe(orgA);

      const guessed = await connector.query("SELECT org_id, customer_id FROM customers WHERE customer_id='cB'");
      expect(guessed.rows).toHaveLength(0);
      await connector.query("COMMIT");

      await connector.query("BEGIN");
      await connector.query("SELECT set_config('app.tenant_id', $1, true)", [orgA]);
      // Intentionally no application WHERE filter; RLS must still block other tenant rows.
      const noWhere = await connector.query("SELECT org_id, customer_id FROM customers");
      expect(noWhere.rows.length).toBeGreaterThan(0);
      expect(noWhere.rows.every((r) => r.org_id === orgA)).toBe(true);
      await connector.query("COMMIT");

      await connector.query("BEGIN");
      // No tenant set - fail closed
      const noTenant = await connector.query("SELECT org_id, customer_id FROM customers");
      expect(noTenant.rows).toHaveLength(0);
      await connector.query("ROLLBACK");
    } finally {
      await cleanupTestRows(SHARED_URL!, [orgA, orgB]);
      await connector.end();
      await owner.end();
    }
  });

  it("enforces RLS on dedicated disposable database with connector role", async () => {
    const owner = new Client({ connectionString: DEDICATED_URL! });
    const connector = new Client({ connectionString: DEDICATED_CONNECTOR_URL! });
    await owner.connect();
    await connector.connect();
    try {
      await cleanupTestRows(DEDICATED_URL!, [orgDedicated, orgA]);
      await owner.query(
        "INSERT INTO customers (org_id,customer_id,customer_name,customer_email,customer_city) VALUES ($1,'cd1','D','d@ex.com','Z'),($2,'ca1','A','a2@ex.com','X')",
        [orgDedicated, orgA],
      );
      await connector.query("BEGIN");
      await connector.query("SELECT set_config('app.tenant_id', $1, true)", [orgDedicated]);
      const visible = await connector.query("SELECT org_id, customer_id FROM customers");
      expect(visible.rows.length).toBeGreaterThan(0);
      expect(visible.rows.every((r) => r.org_id === orgDedicated)).toBe(true);
      await connector.query("COMMIT");
    } finally {
      await cleanupTestRows(DEDICATED_URL!, [orgDedicated, orgA]);
      await connector.end();
      await owner.end();
    }
  });
});

if (!hasAll) {
  console.warn(
    "BLOCKED: real Postgres integration tests not run. Missing required env var(s): INTEGRATION_NEON_SHARED_URL, INTEGRATION_NEON_DEDICATED_URL, INTEGRATION_NEON_CONNECTOR_URL. Optional: INTEGRATION_NEON_DEDICATED_CONNECTOR_URL.",
  );
} else if (!ALLOW_MUTATIONS) {
  console.warn(
    "BLOCKED: integration env vars are present but INTEGRATION_ALLOW_DISPOSABLE_MUTATIONS!=true. Refusing to run mutations. Set it only for disposable Neon test targets.",
  );
} else {
  console.warn(
    `Integration preflight: shared=${redactTarget(SHARED_URL!)} fp=${fingerprint(SHARED_URL!)} dedicated=${redactTarget(DEDICATED_URL!)} fp=${fingerprint(DEDICATED_URL!)} (values not printed)`,
  );
}
