#!/usr/bin/env node
/**
 * Step 15 helper: create the app connector role with NOBYPASSRLS.
 *
 * Neon API-created roles are BYPASSRLS, which defeats row-level security, so the
 * app role is created with plain SQL by the project owner instead. The password
 * is generated here, never printed, and written into a connection URI file.
 *
 * Usage:
 *   node scripts/setup-connector-role.mjs <owner-connection-uri-file> <connector-uri-out-file>
 */
import { Client } from "pg";
import { readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";

const [, , ownerFile, outFile] = process.argv;
if (!ownerFile || !outFile) {
  console.error("Usage: node scripts/setup-connector-role.mjs <owner-uri-file> <connector-uri-out-file>");
  process.exit(1);
}

const ownerUrl = (await readFile(ownerFile, "utf8")).trim();
const owner = new URL(ownerUrl);
const roleName = "step15_app";
const password = randomBytes(24).toString("base64url");

const client = new Client({ connectionString: ownerUrl });
await client.connect();
try {
  const exists = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [roleName]);
  if (exists.rowCount === 0) {
    // Build the DDL with a safely quoted literal; the password is a parameter.
    const ddl = await client.query("SELECT format('CREATE ROLE step15_app LOGIN NOBYPASSRLS PASSWORD %L', $1::text) AS sql", [password]);
    await client.query(ddl.rows[0].sql);
    console.log(`Created role ${roleName} (NOBYPASSRLS).`);
  } else {
    const ddl = await client.query("SELECT format('ALTER ROLE step15_app LOGIN NOBYPASSRLS PASSWORD %L', $1::text) AS sql", [password]);
    await client.query(ddl.rows[0].sql);
    console.log(`Updated role ${roleName} (NOBYPASSRLS).`);
  }
  await client.query("GRANT USAGE ON SCHEMA public TO step15_app");
  await client.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO step15_app");

  const uri = new URL(ownerUrl);
  uri.username = roleName;
  uri.password = password;
  await writeFile(outFile, uri.toString(), "utf8");
  console.log(`Wrote connector URI to ${outFile} (value not printed).`);
} finally {
  await client.end();
}
