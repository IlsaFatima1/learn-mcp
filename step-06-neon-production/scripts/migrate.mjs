import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Pool } from "@neondatabase/serverless";

const migrationsDir = fileURLToPath(new URL("../db/migrations/", import.meta.url));

async function readDevVar(name) {
  try {
    const text = await readFile(new URL("../.dev.vars", import.meta.url), "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const match = line.match(new RegExp(`^${name}\\s*=\\s*(.*)\\s*$`));
      if (!match) continue;
      let value = match[1].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      return value;
    }
  } catch {
    // .dev.vars is optional; environment variables are preferred.
  }
  return undefined;
}

function toDirectConnectionString(connectionString) {
  // Neon pooled hosts add -pooler. Migrations use a direct connection for DDL/transactions.
  return connectionString.replace("-pooler.", ".");
}

const databaseUrl =
  process.env.DATABASE_URL_DIRECT ??
  process.env.DATABASE_URL_UNPOOLED ??
  process.env.DATABASE_URL ??
  (await readDevVar("DATABASE_URL_DIRECT")) ??
  (await readDevVar("DATABASE_URL_UNPOOLED")) ??
  (await readDevVar("DATABASE_URL"));

if (!databaseUrl) {
  throw new Error("DATABASE_URL_DIRECT, DATABASE_URL_UNPOOLED, or DATABASE_URL must be set. No connection value is printed.");
}

const connectionString = toDirectConnectionString(databaseUrl);
const pool = new Pool({ connectionString });

const files = (await readdir(migrationsDir))
  .filter((name) => name.endsWith(".sql"))
  .sort((a, b) => a.localeCompare(b));

const client = await pool.connect();

try {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name text NOT NULL PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  for (const file of files) {
    const applied = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [file]);
    if (applied.rowCount && applied.rowCount > 0) {
      console.log(`Skipping already applied migration: ${file}`);
      continue;
    }

    const sql = await readFile(`${migrationsDir}${file}`, "utf8");

    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query(
        "INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING",
        [file],
      );
      await client.query("COMMIT");
      console.log(`Applied migration: ${file}`);
    } catch (error) {
      await client.query("ROLLBACK");
      console.error(`Migration failed: ${file}`);
      throw error;
    }
  }
} finally {
  client.release();
  await pool.end();
}
