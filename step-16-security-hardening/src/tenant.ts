import { env } from "cloudflare:workers";
import { readScopes, type McpScope } from "./security";

export type TenantTier = "shared" | "dedicated";

export type TenantContext = {
  userId: string;
  email?: string;
  orgId: string;
  role: "admin" | "member";
  tier: TenantTier;
  databaseBinding?: string | null;
  /**
   * Tool scopes from the verified access token. Set on every HTTP request;
   * undefined only for in-process callers (unit tests, library use).
   */
  scopes?: McpScope[];
};

/** Carried with every background message, Workflow run, task and event. */
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};

export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (!ctx.orgId) throw new Error("Missing tenant context.");
  const clean = parts.filter((p) => p.length > 0).map((p) => encodeURIComponent(p));
  return [`org:${ctx.orgId}`, ...clean].join(":");
}

export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, name = "state"): string {
  if (!ctx.orgId || !ctx.userId) throw new Error("Missing tenant context.");
  return tenantKey(ctx, "user", ctx.userId, name);
}

export function tenantEnvelope(ctx: Pick<TenantContext, "orgId" | "userId">, requestId: string): TenantEnvelope {
  if (!ctx.orgId || !ctx.userId) throw new Error("Missing tenant context.");
  return { orgId: ctx.orgId, userId: ctx.userId, requestId };
}

/** Ensure tenant tables exist in shared D1. Idempotent. */
export async function ensureTenantSchema(): Promise<void> {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS tenants (
      org_id TEXT NOT NULL PRIMARY KEY REFERENCES organization(id) ON DELETE CASCADE,
      tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'dedicated')),
      database_binding TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
  ).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS tenants_tier_idx ON tenants (tier)").run();
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS company_settings (
      org_id TEXT NOT NULL PRIMARY KEY REFERENCES organization(id) ON DELETE CASCADE,
      currency TEXT NOT NULL DEFAULT 'USD',
      fiscal_year_start INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start >= 1 AND fiscal_year_start <= 12),
      sales_threshold NUMERIC NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
  ).run();
}

async function getTenantRouting(orgId: string): Promise<{ tier: TenantTier; databaseBinding: string | null }> {
  const row = await env.DB.prepare("SELECT tier, database_binding FROM tenants WHERE org_id = ?").bind(orgId).first<{ tier: string; database_binding: string | null }>();
  return {
    tier: row?.tier === "dedicated" ? "dedicated" : "shared",
    databaseBinding: row?.database_binding ?? null,
  };
}

function normalizeRole(role: string | undefined): "admin" | "member" {
  return role === "owner" || role === "admin" ? "admin" : "member";
}

function readVerifiedOrgClaim(claims: Record<string, unknown> | undefined): string | null {
  if (!claims) return null;
  for (const key of ["activeOrganizationId", "organizationId", "orgId", "org_id"]) {
    const value = claims[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/**
 * Resolve tenant context from the verified user. Company comes only from
 * verified token claims (if present) or from a single trusted D1 membership.
 * No tool input is trusted. Membership and role are re-checked on every request
 * so removal/demotion takes effect on the next call.
 */
export async function getTenantContext(
  userId: string,
  email?: string,
  verifiedClaims?: Record<string, unknown>,
): Promise<TenantContext> {
  const requestedOrgId = readVerifiedOrgClaim(verifiedClaims);
  // Scopes come only from the verified token claims; no scope input exists.
  const scopes = readScopes(verifiedClaims);

  if (requestedOrgId) {
    const row = await env.DB.prepare(
      "SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1",
    )
      .bind(userId, requestedOrgId)
      .first<{ organizationId: string; role: string }>();
    if (!row) {
      throw new Error("No company membership found for this verified organization.");
    }
    const routing = await getTenantRouting(row.organizationId);
    return {
      userId,
      email,
      orgId: row.organizationId,
      role: normalizeRole(row.role),
      tier: routing.tier,
      databaseBinding: routing.databaseBinding,
      scopes,
    };
  }

  const result = await env.DB.prepare(
    "SELECT organizationId, role FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 2",
  )
    .bind(userId)
    .all<{ organizationId: string; role: string }>();
  const rows = result.results ?? [];
  if (rows.length === 0) {
    throw new Error(`No company membership found for user ${userId}.`);
  }
  if (rows.length > 1) {
    throw new Error(
      "Multiple company memberships found and no verified organization claim was present in the access token. Reconnect selecting the company for this token.",
    );
  }

  const row = rows[0];
  const routing = await getTenantRouting(row.organizationId);
  return {
    userId,
    email,
    orgId: row.organizationId,
    role: normalizeRole(row.role),
    tier: routing.tier,
    databaseBinding: routing.databaseBinding,
    scopes,
  };
}
