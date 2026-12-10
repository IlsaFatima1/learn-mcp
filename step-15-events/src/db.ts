import { Client } from "pg";
import { env } from "cloudflare:workers";
import type { TenantContext, TenantTier } from "./tenant";

export type SqlRow = Record<string, unknown>;
export type TenantRef = Pick<TenantContext, "orgId" | "tier" | "databaseBinding">;

type WorkerEnv = {
  DATABASE_URL?: string;
  HYPERDRIVE?: { connectionString: string };
  TENANT_DB_BINDINGS?: string;
  [key: string]: unknown;
};

const DEFAULT_ALLOWED_DEDICATED_BINDINGS = new Set(["HYPERDRIVE"]);

function getAllowedDedicatedBindings(): Set<string> {
  const workerEnv = env as unknown as WorkerEnv;
  const configured = workerEnv.TENANT_DB_BINDINGS;
  if (typeof configured !== "string" || !configured.trim()) return DEFAULT_ALLOWED_DEDICATED_BINDINGS;
  const names = configured
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return names.length > 0 ? new Set(names) : DEFAULT_ALLOWED_DEDICATED_BINDINGS;
}

export function isAllowedDedicatedBindingName(bindingName: string): boolean {
  if (typeof bindingName !== "string") return false;
  const name = bindingName.trim();
  if (!/^[A-Z][A-Z0-9_]{0,62}$/.test(name)) return false;
  if (["DB", "SETTINGS_KV", "BETTER_AUTH_SECRET", "BETTER_AUTH_URL", "MCP_RESOURCE_URL", "DATABASE_URL"].includes(name)) return false;
  return getAllowedDedicatedBindings().has(name);
}

function asTenantRef(tenant: string | TenantRef): TenantRef {
  if (typeof tenant === "string") return { orgId: tenant, tier: "shared", databaseBinding: null };
  return tenant;
}

function getSharedDatabaseUrl(): string {
  const workerEnv = env as unknown as WorkerEnv;
  const databaseUrl = workerEnv.HYPERDRIVE?.connectionString ?? workerEnv.DATABASE_URL ?? process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is not configured.");
  return databaseUrl;
}

function getDedicatedDatabaseUrl(bindingName: string): string {
  const name = bindingName.trim();
  if (!isAllowedDedicatedBindingName(name)) {
    throw new Error("Dedicated database binding is not allowed.");
  }
  const workerEnv = env as unknown as WorkerEnv;
  const binding = workerEnv[name] as unknown;
  if (!binding || typeof binding !== "object") {
    throw new Error("Dedicated database binding is not configured.");
  }
  const connectionString = (binding as { connectionString?: unknown }).connectionString;
  if (typeof connectionString !== "string" || !connectionString.trim()) {
    throw new Error("Dedicated database binding is not configured.");
  }
  // Basic sanity check: must look like a postgres/postgresql URL; never expose value.
  if (!/^postgres(ql)?:/i.test(connectionString)) {
    throw new Error("Dedicated database binding is invalid.");
  }
  return connectionString;
}

export function getDatabaseUrl(tenant?: string | TenantRef): string {
  if (!tenant) return getSharedDatabaseUrl();
  const ref = asTenantRef(tenant);
  if (ref.tier === "dedicated") {
    if (!ref.databaseBinding) throw new Error("Dedicated tenant is missing database binding.");
    return getDedicatedDatabaseUrl(ref.databaseBinding);
  }
  return getSharedDatabaseUrl();
}

/** Read-only query not tied to a tenant business table. */
export async function queryDirect<T = SqlRow>(text: string, params: readonly unknown[] = []): Promise<T[]> {
  const client = new Client({ connectionString: getSharedDatabaseUrl() });
  try {
    await Promise.race([
      client.connect(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Database connection timeout: connect hung after 10s")), 10000),
      ),
    ]);
    const result = await client.query(text, params as unknown[]);
    return (result.rows ?? []) as T[];
  } finally {
    await client.end().catch(() => {
      /* ignore end errors */
    });
    await client.destroy?.().catch(() => {
      /* ignore destroy errors */
    });
  }
}

/** Run work inside a transaction with the tenant set for that transaction only.
 * set_config(..., true) is LOCAL to the transaction, so a pooled connection
 * never leaks the company to the next request.
 * 
 * NOTE: When options.client is provided, it is used directly without
 * set_config, so the caller must ensure proper tenant scoping.
 */
export async function forTenant<T>(
  tenant: string | TenantRef,
  fn: (sql: <R = SqlRow>(text: string, params?: readonly unknown[]) => Promise<R[]>) => Promise<T>,
  options?: { client?: import("pg").Client; orgId?: string }
): Promise<T> {
  const ref = asTenantRef(tenant);
  if (!ref.orgId) throw new Error("Missing tenant context.");

  // Use provided test client if available, otherwise create real one
  const client = options?.client ?? new Client({ connectionString: getDatabaseUrl(ref) });

  try {
    await Promise.race([
      client.connect(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Database connection timeout: connect hung after 10s")), 10000),
      ),
    ]);
  } catch (error) {
    // Connection timeout - best effort cleanup below in finally
    throw error;
  }
  try {
    if (options?.client) {
      // Test adapter path - use provided client directly
      const out = await fn(sql);
      return out;
    }
    // Real production path - set tenant context via set_config
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ref.orgId]);
    const sql = async <R = SqlRow>(text: string, params: readonly unknown[] = []): Promise<R[]> => {
      const result = await client.query(text, params as unknown[]);
      return (result.rows ?? []) as R[];
    };
    const out = await fn(sql);
    await client.query("COMMIT");
    return out;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore rollback failure */
    }
    throw error;
  } finally {
    await client.end().catch(() => {
      /* ignore end errors */
    });
    await client.destroy?.().catch(() => {
      /* ignore destroy errors */
    });
  }
}

/** Run a read-only query inside a tenant transaction. */
export async function tenantQuery<T = SqlRow>(
  tenant: string | TenantRef,
  text: string,
  params: readonly unknown[] = [],
  options?: { client?: import("pg").Client }
): Promise<T[]> {
  return forTenant(tenant, (sql) => sql<T>(text, params), options);
}