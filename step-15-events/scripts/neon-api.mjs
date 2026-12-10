#!/usr/bin/env node
// Small Neon API helper for Step 15 setup. Reads the local neonctl OAuth
// credential file and never prints token values.
// Usage: node scripts/neon-api.mjs <command> [args]
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const API = "https://console.neon.tech/api/v2";

async function readCreds() {
  const path = join(homedir(), ".config", "neon", "credentials.json");
  const raw = JSON.parse(await readFile(path, "utf8"));
  return raw;
}

async function req(path, opts = {}) {
  const creds = await readCreds();
  const token = creds.access_token;
  if (!token) throw new Error("No Neon access token on disk.");
  const res = await fetch(`${API}${path}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(opts.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Neon API ${res.status}: ${text.slice(0, 400)}`);
  }
  return text ? JSON.parse(text) : {};
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "whoami") {
    const me = await req("/users/me");
    console.log(JSON.stringify({ id: me.id, email: me.email }, null, 2));
    return;
  }
  if (cmd === "projects") {
    const body = await req("/projects");
    for (const p of body.projects ?? []) {
      console.log(`${p.id}\t${p.name}\t${p.region_id}`);
    }
    return;
  }
  if (cmd === "branches") {
    const [projectId] = args;
    const body = await req(`/projects/${projectId}/branches`);
    for (const b of body.branches ?? []) {
      console.log(`${b.id}\t${b.name}\tdefault=${b.default}\tprimary=${b.primary}`);
    }
    return;
  }
  if (cmd === "create-branch") {
    const [projectId, name, parentId] = args;
    const body = await req(`/projects/${projectId}/branches`, {
      method: "POST",
      body: JSON.stringify({ branch: { name, parent_id: parentId || undefined } }),
    });
    console.log(JSON.stringify({ id: body.branch?.id, name: body.branch?.name }, null, 2));
    return;
  }
  if (cmd === "endpoints") {
    const [projectId] = args;
    const body = await req(`/projects/${projectId}/endpoints`);
    for (const e of body.endpoints ?? []) console.log(`${e.id}\t${e.branch_id}\t${e.type}\t${e.host}`);
    return;
  }
  if (cmd === "create-endpoint") {
    const [projectId, branchId] = args;
    const body = await req(`/projects/${projectId}/endpoints`, {
      method: "POST",
      body: JSON.stringify({ endpoint: { branch_id: branchId, type: "read_write" } }),
    });
    console.log(JSON.stringify({ id: body.endpoint?.id, host: body.endpoint?.host, type: body.endpoint?.type }, null, 2));
    return;
  }
  if (cmd === "create-role") {
    const [projectId, branchId, name] = args;
    const body = await req(`/projects/${projectId}/branches/${branchId}/roles`, {
      method: "POST",
      body: JSON.stringify({ role: { name } }),
    });
    console.log(JSON.stringify({ name: body.role?.name, created: true }, null, 2));
    return;
  }
  if (cmd === "roles") {
    const [projectId, branchId] = args;
    const body = await req(`/projects/${projectId}/branches/${branchId}/roles`);
    for (const r of body.roles ?? []) console.log(`${r.name}\t${r.protected ? "protected" : "app"}`);
    return;
  }
  if (cmd === "connection-string") {
    const [projectId, branchId, roleName, databaseName] = args;
    const qs = new URLSearchParams({ branch_id: branchId, pooler: "true" });
    if (roleName) qs.set("role_name", roleName);
    if (databaseName) qs.set("database_name", databaseName);
    const body = await req(`/projects/${projectId}/connection_uri?${qs.toString()}`);
    // Never print the value; write to a file path given as argv[6].
    const outPath = args[4];
    if (!outPath) throw new Error("Provide an output file path to receive the URI.");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(outPath, body.uri, "utf8");
    console.log(`Wrote connection URI to ${outPath} (value not printed).`);
    return;
  }
  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
