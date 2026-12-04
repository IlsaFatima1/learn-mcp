import { Client } from "pg";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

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
    // .dev.vars is optional
  }
  return undefined;
}

function toDirectConnectionString(connectionString) {
  return connectionString.replace("-pooler.", ".");
}

async function resolveUrl(...names) {
  for (const name of names) {
    const v = process.env[name] ?? (await readDevVar(name));
    if (v) return v;
  }
  return undefined;
}

async function getTenantDatabaseUrls() {
  const raw = process.env.TENANT_DATABASE_URLS ?? (await readDevVar("TENANT_DATABASE_URLS"));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map((item, i) => {
        if (typeof item === "string") return { name: `tenant-${i + 1}`, url: item };
        if (item && typeof item === "object" && typeof item.url === "string") {
          return { name: String(item.name ?? `tenant-${i + 1}`), url: item.url };
        }
        throw new Error("Invalid TENANT_DATABASE_URLS entry.");
      });
    }
  } catch (e) {
    throw new Error("TENANT_DATABASE_URLS must be valid JSON array of URLs or {name,url} objects. No values are printed.");
  }
  return [];
}

async function migrateOne(name, databaseUrl) {
  const connectionString = toDirectConnectionString(databaseUrl);
  const client = new Client({ connectionString });
  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort((a, b) => a.localeCompare(b));
  try {
    await client.connect();
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text NOT NULL PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    for (const file of files) {
      const applied = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [file]);
      if (applied.rowCount && applied.rowCount > 0) {
        console.log(`[${name}] Skipping already applied migration: ${file}`);
        continue;
      }
      const sql = (await readFile(`${migrationsDir}${file}`, "utf8")).replace(/^\uFEFF/, "");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING", [file]);
        await client.query("COMMIT");
        console.log(`[${name}] Applied migration: ${file}`);
      } catch (error) {
        await client.query("ROLLBACK");
        console.error(`[${name}] Migration failed: ${file}`);
        throw error;
      }
    }
  } finally {
    await client.end();
  }
}

const sharedUrl = await resolveUrl("DATABASE_URL_DIRECT", "DATABASE_URL_UNPOOLED", "DATABASE_URL");
if (!sharedUrl) {
  throw new Error("DATABASE_URL_DIRECT, DATABASE_URL_UNPOOLED, or DATABASE_URL must be set. No connection value is printed.");
}

const targets = [{ name: "shared", url: sharedUrl }, ...(await getTenantDatabaseUrls())];
for (const target of targets) {
  console.log(`Migrating ${target.name}...`);
  await migrateOne(target.name, target.url);
}
console.log(`Migrations complete for ${targets.length} database(s).`);
