import { Pool, neon } from "@neondatabase/serverless";
import { env } from "cloudflare:workers";

export type SqlRow = Record<string, unknown>;

type WorkerEnv = {
  DATABASE_URL?: string;
  HYPERDRIVE?: { connectionString: string };
};

export function getDatabaseUrl(): string {
  const workerEnv = env as WorkerEnv;
  const databaseUrl = workerEnv.HYPERDRIVE?.connectionString ?? workerEnv.DATABASE_URL ?? process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not configured.");
  }
  return databaseUrl;
}

let pool: Pool | undefined;
let poolUrl: string | undefined;

function getPool(): Pool {
  const url = getDatabaseUrl();
  if (!pool || poolUrl !== url) {
    pool = new Pool({ connectionString: url });
    poolUrl = url;
  }
  return pool;
}

/**
 * Run a fixed, parameterized, read-only query. Callers pass hard-coded SQL and
 * bound parameters. Never accept arbitrary SQL from the model.
 */
export async function query<T = SqlRow>(text: string, params: readonly unknown[] = []): Promise<T[]> {
  // Hyperdrive provides a pooled connection string; @neondatabase/serverless Pool
  // works over fetch/WebSocket in Workers. For simple reads we can use pool.query.
  const result = await getPool().query(text, params as unknown[]);
  return (result.rows ?? []) as T[];
}

/**
 * Run work inside a transaction with the tenant set for that transaction only.
 * set_config(..., true) is LOCAL to the transaction, so a pooled connection
 * never leaks the company to the next request.
 */
export async function forTenant<T>(orgId: string, fn: (sql: <R = SqlRow>(text: string, params?: readonly unknown[]) => Promise<R[]>) => Promise<T>): Promise<T> {
  if (!orgId) throw new Error("Missing tenant context.");
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const sql = async <R = SqlRow>(text: string, params: readonly unknown[] = []): Promise<R[]> => {
      const result = await client.query(text, params as unknown[]);
      return (result.rows ?? []) as R[];
    };
    const out = await fn(sql);
    await client.query("COMMIT");
    return out;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* ignore rollback failure */ }
    throw error;
  } finally {
    client.release();
  }
}

/** Run a read-only query inside a tenant transaction. */
export async function tenantQuery<T = SqlRow>(orgId: string, text: string, params: readonly unknown[] = []): Promise<T[]> {
  return forTenant(orgId, (sql) => sql<T>(text, params));
}

/** For schema introspection queries that are not tenant-scoped table data. */
export async function queryDirect<T = SqlRow>(text: string, params: readonly unknown[] = []): Promise<T[]> {
  const sql = neon(getDatabaseUrl());
  const rows = await sql.query(text, params as unknown[]);
  return rows as T[];
}
