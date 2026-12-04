import { neon } from "@neondatabase/serverless";
import { env } from "cloudflare:workers";

export type SqlRow = Record<string, unknown>;

export function getDatabaseUrl(): string {
  const workerEnv = env as { DATABASE_URL?: string };
  const databaseUrl = workerEnv.DATABASE_URL ?? process.env.DATABASE_URL;

  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not configured.");
  }

  return databaseUrl;
}

/**
 * Run a fixed, parameterized, read-only query. Step 05 never accepts arbitrary
 * SQL from the model; callers pass a hard-coded statement and bound parameters.
 */
export async function query<T = SqlRow>(text: string, params: readonly unknown[] = []): Promise<T[]> {
  const sql = neon(getDatabaseUrl());
  const rows = await sql.query(text, params as unknown[]);
  return rows as T[];
}
