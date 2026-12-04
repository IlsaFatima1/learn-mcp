import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ensureTenantSchema, getTenantContext, tenantEnvelope, tenantKey, tenantObjectName } from "../src/tenant";
import { getDatabaseUrl, isAllowedDedicatedBindingName } from "../src/db";
import { AUTH_SCHEMA_SQL } from "../src/schema";

const indexSource = Object.values(import.meta.glob("../src/index.ts", { query: "?raw", import: "default", eager: true }) as Record<string,string>)[0] ?? "";
const dbSource = Object.values(import.meta.glob("../src/db.ts", { query: "?raw", import: "default", eager: true }) as Record<string,string>)[0] ?? "";
const tenantSource = Object.values(import.meta.glob("../src/tenant.ts", { query: "?raw", import: "default", eager: true }) as Record<string,string>)[0] ?? "";

async function setupD1() {
  const row = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='user'").first();
  if (!row) await env.DB.exec(AUTH_SCHEMA_SQL);
  await ensureTenantSchema();
}

describe("Step 07 tenant helpers", () => {
  it("tenantKey scopes by org", () => {
    expect(tenantKey({ orgId: "orgA" }, "settings")).toBe("org:orgA:settings");
    expect(tenantKey({ orgId: "orgA" }, "cache", "orders")).toBe("org:orgA:cache:orders");
  });

  it("tenantObjectName includes org and user", () => {
    expect(tenantObjectName({ orgId: "orgA", userId: "u1" })).toBe("org:orgA:user:u1:state");
    expect(tenantObjectName({ orgId: "orgA", userId: "u1" }, "draft")).toBe("org:orgA:user:u1:draft");
  });

  it("tenantEnvelope carries org, user, requestId", () => {
    expect(tenantEnvelope({ orgId: "orgA", userId: "u1" }, "req-1")).toEqual({ orgId: "orgA", userId: "u1", requestId: "req-1" });
  });
});

describe("Step 07 tenant context", () => {
  it("resolves role and tier from D1 membership and tenants table", async () => {
    await setupD1();
    await env.DB.prepare("INSERT OR IGNORE INTO user (id,name,email,emailVerified,createdAt,updatedAt) VALUES ('u1','A','a@example.com',1,datetime('now'),datetime('now'))").run();
    await env.DB.prepare("INSERT OR IGNORE INTO organization (id,name,slug,createdAt) VALUES ('orgA','A','a',datetime('now'))").run();
    await env.DB.prepare("INSERT OR IGNORE INTO member (id,organizationId,userId,role,createdAt) VALUES ('m1','orgA','u1','admin',datetime('now'))").run();
    await env.DB.prepare("INSERT OR REPLACE INTO tenants (org_id,tier,database_binding) VALUES ('orgA','shared',NULL)").run();
    const ctx = await getTenantContext("u1", "a@example.com");
    expect(ctx.orgId).toBe("orgA");
    expect(ctx.role).toBe("admin");
    expect(ctx.tier).toBe("shared");
  });

  it("denies removed member on next context resolution", async () => {
    await setupD1();
    await env.DB.prepare("INSERT OR IGNORE INTO user (id,name,email,emailVerified,createdAt,updatedAt) VALUES ('u2','B','b@example.com',1,datetime('now'),datetime('now'))").run();
    await env.DB.prepare("INSERT OR IGNORE INTO organization (id,name,slug,createdAt) VALUES ('orgB','B','b',datetime('now'))").run();
    await env.DB.prepare("INSERT OR IGNORE INTO member (id,organizationId,userId,role,createdAt) VALUES ('m2','orgB','u2','member',datetime('now'))").run();
    await env.DB.prepare("DELETE FROM member WHERE organizationId='orgB' AND userId='u2'").run();
    await expect(getTenantContext("u2")).rejects.toThrow(/No company membership/);
  });

  it("uses verified org claim when present and rejects non-membership", async () => {
    await setupD1();
    await env.DB.prepare("INSERT OR IGNORE INTO user (id,name,email,emailVerified,createdAt,updatedAt) VALUES ('u3','C','c@example.com',1,datetime('now'),datetime('now'))").run();
    await env.DB.prepare("INSERT OR IGNORE INTO organization (id,name,slug,createdAt) VALUES ('orgC1','C1','c1',datetime('now'))").run();
    await env.DB.prepare("INSERT OR IGNORE INTO organization (id,name,slug,createdAt) VALUES ('orgC2','C2','c2',datetime('now'))").run();
    await env.DB.prepare("INSERT OR IGNORE INTO member (id,organizationId,userId,role,createdAt) VALUES ('m3a','orgC1','u3','member',datetime('now'))").run();
    await env.DB.prepare("INSERT OR IGNORE INTO member (id,organizationId,userId,role,createdAt) VALUES ('m3b','orgC2','u3','admin',datetime('now'))").run();
    const ctx = await getTenantContext("u3", "c@example.com", { organizationId: "orgC2" });
    expect(ctx.orgId).toBe("orgC2");
    expect(ctx.role).toBe("admin");
    await expect(getTenantContext("u3", "c@example.com", { organizationId: "org-not-member" })).rejects.toThrow(/No company membership/);
  });

  it("fails closed when multiple memberships exist and no verified org claim is present", async () => {
    await setupD1();
    await env.DB.prepare("INSERT OR IGNORE INTO user (id,name,email,emailVerified,createdAt,updatedAt) VALUES ('u4','D','d@example.com',1,datetime('now'),datetime('now'))").run();
    await env.DB.prepare("INSERT OR IGNORE INTO organization (id,name,slug,createdAt) VALUES ('orgD1','D1','d1',datetime('now'))").run();
    await env.DB.prepare("INSERT OR IGNORE INTO organization (id,name,slug,createdAt) VALUES ('orgD2','D2','d2',datetime('now'))").run();
    await env.DB.prepare("INSERT OR IGNORE INTO member (id,organizationId,userId,role,createdAt) VALUES ('m4a','orgD1','u4','member',datetime('now'))").run();
    await env.DB.prepare("INSERT OR IGNORE INTO member (id,organizationId,userId,role,createdAt) VALUES ('m4b','orgD2','u4','member',datetime('now'))").run();
    await expect(getTenantContext("u4")).rejects.toThrow(/Multiple company memberships/);
  });
});

describe("Step 07 database binding allowlist", () => {
  it("rejects unexpected binding names", () => {
    expect(isAllowedDedicatedBindingName("DB")).toBe(false);
    expect(isAllowedDedicatedBindingName("SETTINGS_KV")).toBe(false);
    expect(isAllowedDedicatedBindingName("BETTER_AUTH_SECRET")).toBe(false);
    expect(isAllowedDedicatedBindingName("RANDOM_BINDING")).toBe(false);
    expect(isAllowedDedicatedBindingName("")).toBe(false);
  });

  it("allows explicitly configured Hyperdrive binding name by default", () => {
    expect(isAllowedDedicatedBindingName("HYPERDRIVE")).toBe(true);
  });

  it("fails safely for missing or invalid dedicated binding resolution", () => {
    expect(() => getDatabaseUrl({ orgId: "orgA", tier: "dedicated", databaseBinding: "DB" })).toThrow(/not allowed/);
    expect(() => getDatabaseUrl({ orgId: "orgA", tier: "dedicated", databaseBinding: "TENANT_DB_UNKNOWN" })).toThrow(/not allowed|not configured/);
  });
});

describe("Step 07 static architecture checks", () => {
  it("tenant router supports dedicated binding", () => {
    expect(dbSource).toContain("getDedicatedDatabaseUrl");
    expect(dbSource).toContain("databaseBinding");
    expect(dbSource).toContain("tier === \"dedicated\"");
  });

  it("no tool takes org_id or user_id as input", () => {
    // Only inspect inputSchema objects, not outputSchema/annotations.
    const blocks = indexSource.split("inputSchema:").slice(1);
    for (const block of blocks) {
      const end = block.search(/\n\s*(outputSchema|annotations|handler|async\s*\(|\},\s*\n\s*async)/);
      const inputOnly = end >= 0 ? block.slice(0, end) : block.slice(0, 400);
      expect(inputOnly).not.toMatch(/\borg_id\s*:/);
      expect(inputOnly).not.toMatch(/\borgId\s*:/);
      expect(inputOnly).not.toMatch(/\buser_id\s*:/);
      expect(inputOnly).not.toMatch(/\buserId\s*:/);
    }
  });

  it("registers required company tools", () => {
    for (const tool of ["list_my_companies","get_company_settings","update_company_settings","invite_member","remove_member","list_company_members"]) {
      expect(indexSource).toContain(`"${tool}"`);
    }
  });

  it("tenant context is resolved from token/membership, not tool input", () => {
    expect(tenantSource).toContain("getTenantContext");
    expect(tenantSource).toContain("member WHERE userId = ?");
    expect(indexSource).toContain("getTenantContext(userId, email, claims)");
  });
});
