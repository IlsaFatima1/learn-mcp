// Read-only role diagnostic. Prints no connection values.
// Usage: node scripts/roles.mjs
import { Client } from "pg";
import { readFile } from "node:fs/promises";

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

const url =
  process.env.DATABASE_URL_DIRECT ??
  (await readDevVar("DATABASE_URL_DIRECT")) ??
  process.env.DATABASE_URL ??
  (await readDevVar("DATABASE_URL"));

if (!url) {
  console.error("No DATABASE_URL or DATABASE_URL_DIRECT found in the environment or .dev.vars.");
  process.exit(1);
}

const client = new Client({ connectionString: url.replace("-pooler.", ".") });
await client.connect();
try {
  const me = await client.query(
    "SELECT current_user, session_user, rolsuper, rolcreaterole, rolbypassrls FROM pg_roles WHERE rolname = current_user",
  );
  console.log("current user:", me.rows[0]);

  const roles = await client.query(
    "SELECT rolname, rolsuper, rolcreaterole, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname LIKE 'step15%' OR rolname LIKE '%superuser%' ORDER BY rolname",
  );
  console.log("roles:", roles.rows);

  const members = await client.query(`
    SELECT r.rolname AS member, m.rolname AS granted_role, am.admin_option
    FROM pg_auth_members am
    JOIN pg_roles r ON r.oid = am.member
    JOIN pg_roles m ON m.oid = am.roleid
    WHERE r.rolname LIKE 'step15%' OR m.rolname LIKE '%superuser%'
    ORDER BY 1, 2`);
  console.log("memberships:", members.rows);

  const admin = await client.query(`
    SELECT m.rolname AS role, am.admin_option
    FROM pg_auth_members am
    JOIN pg_roles m ON m.oid = am.roleid
    WHERE am.member = (SELECT oid FROM pg_roles WHERE rolname = current_user)
    ORDER BY 1`);
  console.log("my admin options:", admin.rows);
} finally {
  await client.end();
}
