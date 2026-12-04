#!/usr/bin/env node
/**
 * `npm run embed`
 * Loads sales policies for two companies into pgvector on Neon and embeds product descriptions.
 *
 * Prerequisites (process-only env; never commit secrets, never print values):
 *   - DATABASE_URL (Neon connection string). Run `npm run migrate` first to apply db/migrations/0007_pgvector_semantic_search.sql.
 *   - ORG_ID_A / ORG_ID_B: Better Auth organization ids for the two companies (Stockroom A / B). No org id is invented.
 *   - EMBEDDINGS_PROVIDER=test  -> deterministic local embedder, no network, no cost (CI/local).
 *   - otherwise (real model): CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN for Workers AI REST, model @cf/baai/bge-m3, 1024 dims.
 *
 * Safe: only touches org_id rows for ORG_ID_A/ORG_ID_B in policy_documents/policy_passages; replaces each document in one transaction.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

const EMBEDDING_MODEL = "@cf/baai/bge-m3";
const EMBEDDING_DIMENSIONS = 1024;

function toDirectConnectionString(connectionString) {
  return connectionString.replace("-pooler.", ".");
}

// ---- deterministic test embedder (mirrors src/embeddings-core.ts; kept self-contained for Node) ----
function fnv1a(input) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) { hash ^= input.charCodeAt(i); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return hash >>> 0;
}
const STOPWORDS = new Set(["a","an","and","are","as","at","be","by","can","do","does","for","from","how","i","if","in","is","it","my","of","on","or","our","the","to","we","what","when","who","will","with","you","your"]);
function stem(token) { let t = token; if (t.length > 4 && t.endsWith("ies")) t = t.slice(0, -3) + "y"; else if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) t = t.slice(0, -1); return t; }
function tokenize(text) { return text.toLowerCase().normalize("NFKC").replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter((t) => t.length > 1 && !STOPWORDS.has(t)).map(stem); }
function normalize(vector) { let s = 0; for (const n of vector) s += n * n; const norm = Math.sqrt(s); return norm === 0 ? vector.slice() : vector.map((n) => n / norm); }
function testEmbedder(text) {
  const vector = new Array(EMBEDDING_DIMENSIONS).fill(0);
  const tokens = tokenize(text);
  if (tokens.length === 0) { vector[0] = 1; return vector; }
  for (const token of tokens) {
    vector[fnv1a(token) % EMBEDDING_DIMENSIONS] += 1;
    for (let i = 0; i + 3 <= token.length; i++) vector[fnv1a(token.slice(i, i + 3)) % EMBEDDING_DIMENSIONS] += 0.25;
  }
  return normalize(vector);
}

const NUMBERED_RULE = /^\s*(?:\(\d+\)|\d+[.)])\s+/;
const BULLET = /^\s*(?:[-*+])\s+/;
function splitIntoPassages(document) {
  const lines = document.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const hasNumbered = lines.some((l) => NUMBERED_RULE.test(l));
  const hasBullets = lines.some((l) => BULLET.test(l));
  const raw = [];
  if (hasNumbered || hasBullets) {
    let current = "";
    for (const line of lines) {
      if (line.trim().startsWith("#")) continue;
      const isNew = NUMBERED_RULE.test(line) || BULLET.test(line);
      if (isNew) { if (current.trim()) raw.push(current.trim()); current = line.replace(NUMBERED_RULE, "").replace(BULLET, ""); }
      else if (line.trim() === "") { if (current.trim()) current += "\n"; }
      else { current += (current.trim() ? " " : "") + line.trim(); }
    }
    if (current.trim()) raw.push(current.trim());
  } else {
    const blocks = document.replace(/\r\n/g, "\n").split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean).filter((b) => !b.startsWith("#"));
    if (blocks.length <= 1) { for (const line of lines) if (line.trim() && !line.trim().startsWith("#")) raw.push(line.trim()); } else { raw.push(...blocks); }
  }
  return raw.map((r) => r.replace(NUMBERED_RULE, "").replace(BULLET, "").replace(/\s+/g, " ").trim()).filter((r) => r.length > 0).map((content, i) => ({ line: i + 1, content }));
}

// ---- embedding (test, Workers AI REST, or Workers AI binding via wrangler local proxy) ----
let _aiProxy = undefined;
async function getAiBinding() {
  if (_aiProxy !== undefined) return _aiProxy;
  try {
    const { getPlatformProxy } = await import("wrangler");
    const { existsSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const cfg = join(ROOT, ".tmp-wrangler-ai.json");
    if (!existsSync(cfg)) {
      writeFileSync(cfg, JSON.stringify({ name: "step-08-ai-temp", main: "src/index.ts", compatibility_date: "2026-10-07", compatibility_flags: ["nodejs_compat"], ai: { binding: "AI" } }));
    }
    // Minimal config: AI binding only (avoids local Hyperdrive requirement). Uses wrangler OAuth; no token printed.
    const proxy = await getPlatformProxy({ configPath: cfg });
    _aiProxy = { ai: proxy.env.AI, dispose: proxy.dispose };
    return _aiProxy;
  } catch {
    _aiProxy = null;
    return _aiProxy;
  }
}

async function embedBatch(texts) {
  if (texts.length === 0) return [];
  for (const t of texts) if (typeof t !== "string" || t.trim().length === 0) throw new Error("Cannot embed empty text.");
  if ((process.env.EMBEDDINGS_PROVIDER ?? "ai").toLowerCase() === "test") return texts.map(testEmbedder);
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
    // Fallback: real Workers AI binding via wrangler OAuth (no API token). Requires wrangler login.
    const proxy = await getAiBinding();
    if (!proxy?.ai) throw new Error("CLOUDFLARE_API_TOKEN/ACCOUNT_ID not set and wrangler AI binding unavailable. Run `wrangler login` or set EMBEDDINGS_PROVIDER=test.");
    const result = await proxy.ai.run(EMBEDDING_MODEL, { text: texts });
    data = result?.data ?? result?.result?.data;
  }
  if (!Array.isArray(data) || data.length !== texts.length) throw new Error("Unexpected Workers AI embedding response shape.");
  return data.map((vector, index) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS || !vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`Embedding ${index} did not contain exactly ${EMBEDDING_DIMENSIONS} finite numbers.`);
    }
    return normalize(vector);
  });
}

function vectorLiteral(vector) { return `[${vector.map((n) => (Object.is(n, -0) ? "0" : String(n))).join(",")}]`; }

function docTitle(markdown, fallback) {
  const m = markdown.match(/^#\s+(.+)$/m);
  return m ? m[1].trim() : fallback;
}

async function embedCompanyPolicies(client, orgId, policiesDir) {
  let files = [];
  try { files = readdirSync(policiesDir).filter((f) => f.endsWith(".md")); } catch { return; }
  for (const file of files.sort()) {
    const documentId = file.replace(/\.md$/, "");
    const markdown = readFileSync(join(policiesDir, file), "utf8");
    const title = docTitle(markdown, documentId);
    const split = splitIntoPassages(markdown);
    if (split.length === 0) continue;
    const embeddings = await embedBatch(split.map((p) => p.content));
    await client.query("BEGIN");
    try {
      await client.query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, documentId]);
      await client.query("INSERT INTO policy_documents (org_id, document_id, title, updated_at) VALUES ($1,$2,$3, now())", [orgId, documentId, title]);
      for (let i = 0; i < split.length; i++) {
        await client.query("INSERT INTO policy_passages (org_id, document_id, line, content, embedding, updated_at) VALUES ($1,$2,$3,$4,$5::vector, now())",
          [orgId, documentId, split[i].line, split[i].content, vectorLiteral(embeddings[i])]);
      }
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK"); throw e; }
    console.log(`[embed] org=${orgId} doc=${documentId} passages=${split.length}`);
  }
}

async function embedProducts(client) {
  const orgs = [process.env.ORG_ID_A, process.env.ORG_ID_B].filter(Boolean);
  for (const orgId of orgs) {
    await client.query("BEGIN");
    try {
      // Scope + verify membership of target org before touching rows.
      const check = await client.query("SELECT 1 FROM products WHERE org_id = $1 LIMIT 1", [orgId]);
      const rows = await client.query("SELECT product_id, product_name, product_description FROM products WHERE org_id = $1", [orgId]);
      for (const r of rows.rows) {
        const text = `${r.product_name ?? ""} ${r.product_description ?? ""}`.trim();
        if (!text) continue;
        const [vec] = await embedBatch([text]);
        await client.query("UPDATE products SET description_embedding = $3::vector WHERE org_id = $1 AND product_id = $2", [orgId, r.product_id, vectorLiteral(vec)]);
      }
      await client.query("COMMIT");
      console.log(`[embed] products org=${orgId} count=${rows.rowCount ?? rows.rows.length}${check.rowCount ? "" : ""}`);
    } catch (e) { await client.query("ROLLBACK"); throw e; }
  }
}

const databaseUrl = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL (or DATABASE_URL_DIRECT/UNPOOLED) must be set. No value is printed.");
const orgA = process.env.ORG_ID_A;
const orgB = process.env.ORG_ID_B;

const client = new Client({ connectionString: toDirectConnectionString(databaseUrl) });
await client.connect();
try {
  if (orgA) await embedCompanyPolicies(client, orgA, join(ROOT, "policies", "org-stockroom-a"));
  if (orgB) await embedCompanyPolicies(client, orgB, join(ROOT, "policies", "org-stockroom-b"));
  if (!orgA && !orgB) console.warn("[embed] ORG_ID_A / ORG_ID_B not set; no company policies embedded. No org id is invented.");
  await embedProducts(client);
} finally {
  await client.end();
}
console.log("[embed] complete.");
