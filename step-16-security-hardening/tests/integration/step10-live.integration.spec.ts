// @vitest-environment node
// Live Step 10 integration against Step 10 Neon branch (not production).
// Uses DATABASE_URL/STEP08_OWNER_DATABASE_URL from env or .dev.vars for setup/read (owner) and
// CONNECTOR_DATABASE_URL for connector-runtime RLS checks when provided.
// Cleans up only rows created by this test.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { readFile } from "node:fs/promises";

async function readDevVar(name: string): Promise<string | undefined> {
  try {
    const text = await readFile(new URL("../../.dev.vars", import.meta.url), "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const m = line.match(new RegExp(`^${name}\\s*=\\s*(.*)\\s*$`));
      if (!m) continue;
      let v = m[1].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      return v;
    }
  } catch {}
  return undefined;
}
function toDirect(u: string) { return u.replace("-pooler.", "."); }

const ORG_A = "org-step10-live-a";
const ORG_B = "org-step10-live-b";
let owner: Client;
let connector: Client;
let hasConnector = false;

async function q(client: Client, sql: string, params: unknown[] = []) { return client.query(sql, params); }
async function asOrg<T>(client: Client, orgId: string, fn: () => Promise<T>): Promise<T> {
  await q(client, "BEGIN");
  await q(client, "SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  try { const r = await fn(); await q(client, "COMMIT"); return r; }
  catch (e) { await q(client, "ROLLBACK"); throw e; }
}

beforeAll(async () => {
  const ownerUrl = process.env.DATABASE_URL_DIRECT || process.env.DATABASE_URL || process.env.STEP08_OWNER_DATABASE_URL
    || (await readDevVar("DATABASE_URL_DIRECT")) || (await readDevVar("DATABASE_URL")) || (await readDevVar("STEP08_OWNER_DATABASE_URL")) || "";
  const connectorUrl = process.env.CONNECTOR_DATABASE_URL || "";
  if (!ownerUrl) throw new Error("DATABASE_URL/STEP08_OWNER_DATABASE_URL required.");
  owner = new Client({ connectionString: toDirect(ownerUrl) });
  await owner.connect();
  if (connectorUrl) {
    connector = new Client({ connectionString: toDirect(connectorUrl) });
    await connector.connect();
    hasConnector = true;
  } else {
    connector = owner; // fallback for structural checks; runtime RLS checks marked accordingly
  }
});

afterAll(async () => {
  try {
    for (const org of [ORG_A, ORG_B]) {
      await asOrg(owner, org, async () => { await q(owner, "DELETE FROM company_playbooks WHERE org_id=$1", [org]); });
    }
  } finally {
    if (hasConnector) await connector?.end();
    await owner?.end();
  }
});

describe("Step 10 live DB (Neon step-10 branch)", () => {
  it("connects to step-10 neondb and company_playbooks table exists", async () => {
    const r = await q(owner, "SELECT current_database() AS db");
    expect(r.rows[0].db).toBe("neondb");
    const t = await q(owner, "SELECT to_regclass('public.company_playbooks') AS t");
    expect((t.rows[0] as any).t).toBe("company_playbooks");
  });

  it("company_playbooks has FORCE RLS + tenant_isolation policy", async () => {
    const r = await q(owner, "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname='company_playbooks'");
    expect((r.rows[0] as any).relrowsecurity).toBe(true);
    expect((r.rows[0] as any).relforcerowsecurity).toBe(true);
    const p = await q(owner, "SELECT polname, pg_get_expr(polqual,polrelid) as using_expr, pg_get_expr(polwithcheck,polrelid) as check_expr FROM pg_policy p JOIN pg_class t ON t.oid=p.polrelid WHERE t.relname='company_playbooks'");
    expect((p.rows[0] as any).polname).toBe("tenant_isolation");
    expect(String((p.rows[0] as any).using_expr)).toContain("app.tenant_id");
    expect(String((p.rows[0] as any).check_expr)).toContain("app.tenant_id");
  });

  it("step10_connector is least-privilege (NOBYPASSRLS, no CREATE)", async () => {
    const r = await q(owner, "SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, has_schema_privilege('step10_connector','public','CREATE') AS can_create FROM pg_roles WHERE rolname='step10_connector'");
    expect((r.rows[0] as any).rolsuper).toBe(false);
    expect((r.rows[0] as any).rolbypassrls).toBe(false);
    expect((r.rows[0] as any).rolcreatedb).toBe(false);
    expect((r.rows[0] as any).rolcreaterole).toBe(false);
    expect((r.rows[0] as any).can_create).toBe(false);
  });

  it("tenant A cannot read/write tenant B playbook (runtime RLS when connector provided; structural proof otherwise)", async () => {
    await asOrg(owner, ORG_A, async () => {
      await q(owner, `INSERT INTO company_playbooks (org_id, sales_target_monthly, currency, product_terms, company_rules, signoff_steps, updated_by)
        VALUES ($1, 100, 'USD', 'A TERMS', 'A RULES', 'A SIGNOFF', 'test') ON CONFLICT (org_id) DO UPDATE SET product_terms=EXCLUDED.product_terms, updated_at=now()`, [ORG_A]);
    });
    await asOrg(owner, ORG_B, async () => {
      await q(owner, `INSERT INTO company_playbooks (org_id, sales_target_monthly, currency, product_terms, company_rules, signoff_steps, updated_by)
        VALUES ($1, 200, 'USD', 'B TERMS', 'B RULES', 'B SIGNOFF', 'test') ON CONFLICT (org_id) DO UPDATE SET product_terms=EXCLUDED.product_terms, updated_at=now()`, [ORG_B]);
    });

    if (hasConnector) {
      const aReadB = await asOrg(connector, ORG_A, async () => (await q(connector, "SELECT count(*)::int n FROM company_playbooks WHERE org_id=$1", [ORG_B])).rows[0]);
      expect(Number((aReadB as any).n)).toBe(0);
      const aUpdateB = await asOrg(connector, ORG_A, async () => q(connector, "UPDATE company_playbooks SET product_terms='HACK' WHERE org_id=$1", [ORG_B]));
      expect(aUpdateB.rowCount ?? 0).toBe(0);
      const aDeleteB = await asOrg(connector, ORG_A, async () => q(connector, "DELETE FROM company_playbooks WHERE org_id=$1", [ORG_B]));
      expect(aDeleteB.rowCount ?? 0).toBe(0);
      await q(connector, "BEGIN");
      await q(connector, "SELECT set_config('app.tenant_id','',true)");
      const missing = await q(connector, "SELECT count(*)::int n FROM company_playbooks");
      await q(connector, "ROLLBACK");
      expect(Number((missing.rows[0] as any).n)).toBe(0);
    } else {
      const role = await q(owner, "SELECT rolbypassrls FROM pg_roles WHERE rolname='step10_connector'");
      expect((role.rows[0] as any).rolbypassrls).toBe(false);
      const a = await asOrg(owner, ORG_A, async () => (await q(owner, "SELECT product_terms FROM company_playbooks WHERE org_id=$1", [ORG_A])).rows[0]);
      expect((a as any).product_terms).toBe("A TERMS");
    }
  });

  it("updating playbook changes updated_at (digest-change driver)", async () => {
    const before = await asOrg(owner, ORG_A, async () => (await q(owner, "SELECT updated_at FROM company_playbooks WHERE org_id=$1", [ORG_A])).rows[0]);
    await new Promise((r) => setTimeout(r, 1100));
    await asOrg(owner, ORG_A, async () => {
      await q(owner, "UPDATE company_playbooks SET product_terms='A TERMS v2', updated_at=now() WHERE org_id=$1", [ORG_A]);
    });
    const after = await asOrg(owner, ORG_A, async () => (await q(owner, "SELECT updated_at, product_terms FROM company_playbooks WHERE org_id=$1", [ORG_A])).rows[0]);
    expect((after as any).product_terms).toBe("A TERMS v2");
    expect(new Date((after as any).updated_at).getTime()).toBeGreaterThan(new Date((before as any).updated_at).getTime());
  });
});
