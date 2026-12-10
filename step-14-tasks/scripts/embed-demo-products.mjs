#!/usr/bin/env node
/**
 * Backfill bge-m3 embeddings for this seed's demo products so `find_products`
 * (semantic search) can return them.
 *
 * Usage:
 *   node scripts/embed-demo-products.mjs --org <ORG_ID>
 *
 * - Uses the real Workers AI binding through wrangler's local platform proxy
 *   (wrangler OAuth; no token is read or printed), or the Workers AI REST API
 *   when CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are provided.
 * - Connects as step11_connector (NOBYPASSRLS) and sets the tenant context, so
 *   row-level security checks every read and write.
 * - Only updates `demo-prod-%` rows for the given org.
 */
import { execSync } from "node:child_process";
import { existsSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PROJECT = "delicate-thunder-06728916";
const BRANCH = process.env.SEED_BRANCH;
const DB = "neondb";
const ROLE = process.env.SEED_DB_ROLE || "step11_connector";
const EMBEDDING_MODEL = "@cf/baai/bge-m3";
const EMBEDDING_DIMENSIONS = 1024;

const args = process.argv.slice(2);
const i = args.indexOf("--org");
const ORG = (i >= 0 ? args[i + 1] : undefined) || process.env.SEED_ORG_ID;
const qi = args.indexOf("--query");
const QUERY = qi >= 0 ? args[qi + 1] : undefined;
if (!ORG) {
  console.error("Missing --org <ORG_ID>.");
  process.exit(2);
}

function getDbUrl() {
  if (!BRANCH && !process.env.STEP11_DB_URL) throw new Error("Set SEED_BRANCH (or STEP11_DB_URL) explicitly. Refusing to guess another step's branch.");
  if (process.env.STEP11_DB_URL && process.env.STEP11_DB_URL.startsWith("postgres")) return process.env.STEP11_DB_URL;
  const out = execSync(
    `npx -y neonctl connection-string ${BRANCH} --project-id ${PROJECT} --database-name ${DB} --role-name ${ROLE}`,
    { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
  ).trim();
  const line = out.split(/\r?\n/).find((l) => l.startsWith("postgres"));
  if (!line) throw new Error("Could not resolve the Step 11 Neon connection string (not printed).");
  return line;
}

function toVectorLiteral(vector) {
  if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS || !vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
    throw new Error("Unexpected embedding shape.");
  }
  return `[${vector.map((n) => n.toFixed(8)).join(",")}]`;
}

let proxy;
async function getAiBinding() {
  const cfg = join(ROOT, ".tmp-wrangler-ai.json");
  if (!existsSync(cfg)) {
    writeFileSync(cfg, JSON.stringify({
      name: "step-11-ai-temp",
      main: "src/index.ts",
      compatibility_date: "2026-11-29",
      compatibility_flags: ["nodejs_compat"],
      ai: { binding: "AI" },
    }));
  }
  const { getPlatformProxy } = await import("wrangler");
  proxy = await getPlatformProxy({ configPath: cfg });
  const ai = proxy.env.AI;
  if (!ai) throw new Error("Workers AI binding is not available through the local platform proxy.");
  return { ai, cfg };
}

async function embedBatch(texts) {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  let data;
  if (account && token) {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${EMBEDDING_MODEL}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ text: texts }),
    });
    if (!res.ok) throw new Error(`Workers AI REST failed with HTTP ${res.status}. No secrets are printed.`);
    const json = await res.json();
    data = json?.result?.data ?? json?.data;
  } else {
    const { ai } = await getAiBinding();
    const result = await ai.run(EMBEDDING_MODEL, { text: texts });
    data = result?.data ?? result?.result?.data;
  }
  if (!Array.isArray(data) || data.length !== texts.length) throw new Error("Unexpected Workers AI embedding response shape.");
  return data;
}

const client = new Client({ connectionString: getDbUrl() });
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG]);
  const { rows } = await client.query(
    `SELECT product_id, product_name, product_description FROM products
     WHERE product_id LIKE 'demo-prod-%' ORDER BY product_id`,
  );
  if (rows.length === 0) {
    await client.query("ROLLBACK");
    console.log(JSON.stringify({ ok: false, error: "No demo products for this tenant.", org: ORG }));
    process.exit(2);
  }
  const texts = rows.map((r) => `${r.product_name ?? ""} ${r.product_description ?? ""}`.trim());
  const vectors = await embedBatch(texts);
  for (let n = 0; n < rows.length; n += 1) {
    await client.query(
      `UPDATE products SET description_embedding = $3::vector
       WHERE org_id = $1 AND product_id = $2`,
      [ORG, rows[n].product_id, toVectorLiteral(vectors[n])],
    );
  }
  await client.query("COMMIT");

  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG]);
  const check = await client.query(
    `SELECT count(*)::int AS total,
            count(description_embedding)::int AS embedded
     FROM products WHERE product_id LIKE 'demo-prod-%'`,
  );
  await client.query("ROLLBACK");

  let search = null;
  if (QUERY) {
    const [qv] = await embedBatch([QUERY]);
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG]);
    const found = await client.query(
      `SELECT product_id, product_name,
              round((1 - (description_embedding <=> $2::vector))::numeric, 4)::text AS similarity
       FROM products
       WHERE org_id = $1 AND description_embedding IS NOT NULL
       ORDER BY description_embedding <=> $2::vector ASC
       LIMIT 3`,
      [ORG, toVectorLiteral(qv)],
    );
    await client.query("ROLLBACK");
    search = { query: QUERY, results: found.rows };
  }

  console.log(JSON.stringify({ ok: true, org: ORG, model: EMBEDDING_MODEL, ...check.rows[0], search }));
} catch (e) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
  if (proxy) await proxy.dispose().catch(() => {});
  const cfg = join(ROOT, ".tmp-wrangler-ai.json");
  if (existsSync(cfg)) unlinkSync(cfg);
}
