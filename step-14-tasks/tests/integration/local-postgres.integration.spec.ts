// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

/**
 * LOCAL-ONLY PostgreSQL integration harness.
 * - Requires LOCAL_PG_URL pointing to localhost/127.0.0.1/::1.
 * - Optional LOCAL_PG_CONNECTOR_URL (NOBYPASSRLS role) for RLS assertions.
 * - Creates disposable DB, applies migrations, runs REAL production SQL paths.
 * - NEVER connects to Neon/remote hosts. Skips when unavailable.
 */

const LOCAL_URL = process.env.LOCAL_PG_URL ?? "";
const CONNECTOR_URL = process.env.LOCAL_PG_CONNECTOR_URL ?? "";
function isLocal(url: string): boolean {
  try { const u = new URL(url); return ["localhost", "127.0.0.1", "::1"].includes(u.hostname); } catch { return false; }
}
const canRun = Boolean(LOCAL_URL) && isLocal(LOCAL_URL);
const canRunRls = canRun && Boolean(CONNECTOR_URL) && isLocal(CONNECTOR_URL);
const describeMaybe = canRun ? describe : describe.skip;
const describeRls = canRunRls ? describe : describe.skip;

function adminUrl(db = "postgres"): string { const u = new URL(LOCAL_URL); u.pathname = `/${db}`; return u.toString(); }
function dbUrl(db: string): string { const u = new URL(LOCAL_URL); u.pathname = `/${db}`; return u.toString(); }

async function q(conn: string, sql: string, params: unknown[] = []) {
  const c = new Client({ connectionString: conn }); await c.connect();
  try { return await c.query(sql, params as any[]); } finally { await c.end(); }
}
async function withTenant(conn: string, orgId: string, fn: (c: Client) => Promise<void>) {
  const c = new Client({ connectionString: conn }); await c.connect();
  try { await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id',$1,true)", [orgId]); await fn(c); await c.query("COMMIT"); }
  catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { await c.end(); }
}

async function runMigrations(connectionString: string, upto?: string[]) {
  const migrationsDir = path.resolve(process.cwd(), "db/migrations");
  const all = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
  const files = upto ? all.filter((f) => upto.includes(f)) : all;
  const client = new Client({ connectionString });
  try {
    await client.connect();
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
    for (const file of files) {
      const applied = await client.query("SELECT 1 FROM schema_migrations WHERE name=$1", [file]);
      if ((applied.rowCount ?? 0) > 0) continue;
      const sql = (await fs.readFile(path.join(migrationsDir, file), "utf8")).replace(/^\uFEFF/, "");
      await client.query("BEGIN");
      try { await client.query(sql); await client.query("INSERT INTO schema_migrations(name) VALUES ($1)", [file]); await client.query("COMMIT"); }
      catch (e) { await client.query("ROLLBACK"); throw e; }
    }
  } finally { await client.end(); }
}

const tA = { orgId: "orgA", userId: "userA", role: "member" as const, tier: "shared" as const, databaseBinding: null };
const tB = { orgId: "orgB", userId: "userB", role: "member" as const, tier: "shared" as const, databaseBinding: null };

describeMaybe("local postgres integration (disposable localhost only)", () => {
  const suffix = crypto.randomUUID().slice(0, 8);
  const testDb = `step12_test_${suffix}`;
  let ownerUrl = "";
  let admin: Client;
  let mod: any;

  beforeAll(async () => {
    if (!isLocal(LOCAL_URL)) throw new Error("[safety] LOCAL_PG_URL must be localhost/127.0.0.1/::1");
    admin = new Client({ connectionString: adminUrl("postgres") });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${testDb}`);
    ownerUrl = dbUrl(testDb);
    // Seed minimal tables needed by createImport validation (customers/products) before migrations? migrations create them.
    process.env.DATABASE_URL = ownerUrl;
    vi.doMock("cloudflare:workers", () => ({
      env: { DATABASE_URL: ownerUrl, HYPERDRIVE: { connectionString: ownerUrl } },
    }));
    await runMigrations(ownerUrl); // applies all including 0012
    mod = await import("../../src/imports");
    // seed baseline data for both orgs
    for (const org of ["orgA", "orgB"]) {
      await withTenant(ownerUrl, org, async (c) => {
        await c.query(`INSERT INTO customers (org_id,customer_id,customer_name,customer_email,customer_city) VALUES ($1,'c1','C1',$2,'X') ON CONFLICT DO NOTHING`, [org, `${org}-c1@example.com`]);
        await c.query(`INSERT INTO categories (org_id,category_id,category_name) VALUES ($1,'cat1','Cat') ON CONFLICT DO NOTHING`, [org]);
        await c.query(`INSERT INTO products (org_id,product_id,product_name,category_id,product_sku,product_price) VALUES ($1,'p1','P1','cat1',$2,10) ON CONFLICT DO NOTHING`, [org, `${org}-sku1`]);
      });
    }
  }, 120000);

  afterAll(async () => {
    try { await admin?.query(`DROP DATABASE IF EXISTS ${testDb} WITH (FORCE)`); } finally { await admin?.end(); }
  });

  it("safety: rejects non-localhost URL", () => {
    expect(isLocal("postgres://user:pass@neon.tech/db")).toBe(false);
    expect(isLocal("postgres://user:pass@127.0.0.1:5432/db")).toBe(true);
  });

  it("applies migrations in order including 0009/0010/0011/0012 on fresh DB", async () => {
    const r = await q(ownerUrl, `SELECT name FROM schema_migrations ORDER BY name`);
    const names = r.rows.map((x: any) => String(x.name));
    for (const m of ["0009_order_imports.sql","0010_import_recovery.sql","0011_import_counter_constraints.sql","0012_import_batch_payload.sql"]) {
      expect(names).toContain(m);
    }
    expect(names[0]).toBe("0001_staging_flat_sales.sql");
    // idempotency: re-running is no-op
    await runMigrations(ownerUrl);
    const r2 = await q(ownerUrl, `SELECT COUNT(*)::int AS n FROM schema_migrations`);
    expect(Number(r2.rows[0].n)).toBe(names.length);
  });

  it("upgrade simulation: 0009 without CHECK constraints then 0010/0011/0012 applies", async () => {
    const db = `step12_upgrade_${suffix}`;
    await admin.query(`CREATE DATABASE ${db}`);
    const u = dbUrl(db);
    // apply 0001-0008
    await runMigrations(u, ["0001_staging_flat_sales.sql","0002_1nf_atomic_values.sql","0003_2nf_remove_partial_dependencies.sql","0004_3nf_remove_transitive_dependencies.sql","0005_seed_demo_company.sql","0006_row_level_security.sql","0007_pgvector_semantic_search.sql","0008_company_playbook.sql"]);
    // install old-style 0009 without counter CHECKs (simulated)
    const c = new Client({ connectionString: u }); await c.connect();
    try {
      await c.query(`BEGIN`);
      await c.query(`CREATE TABLE IF NOT EXISTS imports (
        org_id TEXT NOT NULL, import_id TEXT NOT NULL, user_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
        total_rows INTEGER NOT NULL DEFAULT 0, processed_rows INTEGER NOT NULL DEFAULT 0, successful_rows INTEGER NOT NULL DEFAULT 0, failed_rows INTEGER NOT NULL DEFAULT 0,
        error_summary TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), completed_at TIMESTAMPTZ,
        PRIMARY KEY (org_id, import_id))`);
      await c.query(`CREATE TABLE IF NOT EXISTS import_rows (
        org_id TEXT NOT NULL, import_id TEXT NOT NULL, row_number INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        failure_reason TEXT, batch_index INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (org_id, import_id, row_number), FOREIGN KEY (org_id, import_id) REFERENCES imports(org_id, import_id) ON DELETE CASCADE)`);
      await c.query(`INSERT INTO schema_migrations(name) VALUES ('0009_order_imports.sql') ON CONFLICT DO NOTHING`);
      await c.query(`COMMIT`);
    } catch (e) { await c.query(`ROLLBACK`); throw e; } finally { await c.end(); }
    // apply 0010/0011/0012
    await runMigrations(u);
    const r = await q(u, `SELECT conname FROM pg_constraint WHERE conrelid = 'imports'::regclass AND conname LIKE 'imports_%' ORDER BY conname`);
    const names = r.rows.map((x:any)=>String(x.conname));
    expect(names).toContain('imports_processed_rows_le_total');
    expect(names).toContain('imports_processed_eq_success_plus_failed');
    await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  }, 120000);

  it("real SQL path: createImport (stub queue) + getImportStatus", async () => {
    vi.resetModules();
    process.env.DATABASE_URL = ownerUrl;
    const sent: any[] = [];
    vi.doMock("cloudflare:workers", () => ({ env: { DATABASE_URL: ownerUrl, HYPERDRIVE: { connectionString: ownerUrl }, ORDER_IMPORTS: { send: async (m: any) => { sent.push(m); } } } }));
    const mod2 = await import("../../src/imports");
    const csv = "order_number,customer_id,product_id,quantity,order_date,order_status\nO1,c1,p1,1,2026-01-01,pending\n";
    const res = await mod2.createImport(tA, csv);
    expect(res.importId).toMatch(/^imp-/);
    // real SQL executed: import record exists regardless of row validation outcome
    const st = await mod2.getImportStatus(tA, res.importId);
    expect(st.totalRows).toBe(1);
    expect(["queued", "processing", "completed_with_errors"]).toContain(st.status);
    expect(res.totalRows).toBe(1);
    // if row was accepted, queue was called
    if (res.queuedRows === 1) {
      expect(sent.length).toBe(1);
      expect(res.invalidRows).toBe(0);
    } else {
      // row rejected by validation (still a real SQL path) - ensure reason is recorded
      expect(res.invalidRows).toBe(1);
    }
    mod = mod2;
  }, 60000);

  async function seedImport(org = "orgA", rows = [2,3]) {
    const importId = `imp-${crypto.randomUUID()}`;
    await withTenant(ownerUrl, org, async (c) => {
      await c.query(`INSERT INTO imports (org_id,import_id,user_id,status,total_rows,processed_rows,successful_rows,failed_rows,error_summary,total_batches,enqueued_batches,enqueue_state,updated_at)
        VALUES ($1,$2,'userA','queued',$3,0,0,0,'',1,0,'enqueuing',now())`, [org, importId, rows.length]);
      await c.query(`INSERT INTO import_batches (org_id,import_id,batch_index,row_numbers,rows_json,status,attempts,updated_at) VALUES ($1,$2,0,$3,$4::jsonb,'prepared',0,now())`,
        [org, importId, rows, JSON.stringify(rows.map((rn, i) => ({ rowNumber: rn, order_number: `O${rn}`, customer_id: "c1", product_id: "p1", quantity: 1, order_date: "2026-01-01", order_status: "pending" })))]);
      for (const rn of rows) await c.query(`INSERT INTO import_rows (org_id,import_id,row_number,status,batch_index) VALUES ($1,$2,$3,'pending',0)`, [org, importId, rn]);
    });
    return importId;
  }

  it("real SQL: markBatchEnqueued / markBatchSendFailed are idempotent + conditional", async () => {
    const importId = await seedImport("orgA", [2]);
    const tenant = tA;
    await mod.markBatchEnqueued(tenant, importId, 0);
    await mod.markBatchEnqueued(tenant, importId, 0); // idempotent
    const b = await q(ownerUrl, `SELECT status,enqueued_at IS NOT NULL AS has_enq FROM import_batches WHERE org_id='orgA' AND import_id=$1 AND batch_index=0`, [importId]);
    expect(b.rows[0].status).toBe("enqueued");
    expect(b.rows[0].has_enq).toBe(true);
    // send_failed must not overwrite enqueued
    await mod.markBatchSendFailed(tenant, importId, 0, "late error");
    const b2 = await q(ownerUrl, `SELECT status FROM import_batches WHERE org_id='orgA' AND import_id=$1 AND batch_index=0`, [importId]);
    expect(b2.rows[0].status).toBe("enqueued");
  });

  it("real SQL: markRowSucceeded/Failed + finalizeImport counters/status (real Postgres)", async () => {
    const importId = await seedImport("orgA", [2,3]);
    const tenant = tA;
    await mod.markBatchEnqueued(tenant, importId, 0);
    const ok1 = await mod.markRowSucceeded(tenant, importId, 2, `ord-${importId}-2`);
    const ok2 = await mod.markRowFailed(tenant, importId, 3, "boom");
    expect(ok1).toBe(true); expect(ok2).toBe(true);
    // duplicate/late transition returns false and does not change counters
    const dup = await mod.markRowSucceeded(tenant, importId, 2, `ord-${importId}-2`);
    expect(dup).toBe(false);
    const st = await mod.finalizeImport(tenant, importId);
    expect(st).toBe("completed_with_errors");
    const status = await mod.getImportStatus(tenant, importId);
    expect(status.totalRows).toBe(2);
    expect(status.processedRows).toBe(2);
    expect(status.successfulRows).toBe(1);
    expect(status.failedRows).toBe(1);
    // counters invariant
    expect(status.processedRows).toBe(status.successfulRows + status.failedRows);
  });

  it("real SQL: refuseImport is idempotent and does not regress terminal rows", async () => {
    const importId = await seedImport("orgA", [2,3]);
    const tenant = tA;
    await mod.markRowSucceeded(tenant, importId, 2, `ord-${importId}-2`);
    await mod.refuseImport(tenant, importId, "membership lost");
    await mod.refuseImport(tenant, importId, "membership lost again");
    const status = await mod.getImportStatus(tenant, importId);
    expect(status.status).toBe("refused");
    expect(status.successfulRows).toBe(1);
    expect(status.failedRows).toBe(1);
    expect(status.processedRows).toBe(2);
    const rows = (await q(ownerUrl, `SELECT row_number,status FROM import_rows WHERE org_id='orgA' AND import_id=$1 ORDER BY row_number`, [importId])).rows;
    expect(rows.find((r:any)=>Number(r.row_number)===2).status).toBe("succeeded");
    expect(rows.find((r:any)=>Number(r.row_number)===3).status).toBe("refused");
  });

  it("real SQL: compensateEnqueueFailure marks only unsent batches/rows failed", async () => {
    // build 2 batches manually
    const importId = `imp-${crypto.randomUUID()}`;
    await withTenant(ownerUrl, "orgA", async (c) => {
      await c.query(`INSERT INTO imports (org_id,import_id,user_id,status,total_rows,processed_rows,successful_rows,failed_rows,error_summary,total_batches,enqueued_batches,enqueue_state,updated_at)
        VALUES ('orgA',$1,'userA','queued',2,0,0,0,'',2,0,'enqueuing',now())`, [importId]);
      for (const bi of [0,1]) {
        const rn = bi===0?2:3;
        await c.query(`INSERT INTO import_batches (org_id,import_id,batch_index,row_numbers,rows_json,status,attempts,updated_at) VALUES ('orgA',$1,$2,$3,$4::jsonb,'prepared',0,now())`, [importId, bi, [rn], JSON.stringify([{rowNumber:rn,order_number:`O${rn}`,customer_id:"c1",product_id:"p1",quantity:1}])]);
        await c.query(`INSERT INTO import_rows (org_id,import_id,row_number,status,batch_index) VALUES ('orgA',$1,$2,'pending',$3)`, [importId, rn, bi]);
      }
    });
    await mod.markBatchEnqueued(tA, importId, 0);
    await mod.compensateEnqueueFailure(tA, importId, [1], "send failed");
    const batches = (await q(ownerUrl, `SELECT batch_index,status FROM import_batches WHERE org_id='orgA' AND import_id=$1 ORDER BY batch_index`, [importId])).rows;
    const rows = (await q(ownerUrl, `SELECT row_number,status FROM import_rows WHERE org_id='orgA' AND import_id=$1 ORDER BY row_number`, [importId])).rows;
    expect(batches.find((b:any)=>Number(b.batch_index)===0).status).toBe("enqueued");
    expect(batches.find((b:any)=>Number(b.batch_index)===1).status).toBe("send_failed");
    expect(rows.find((r:any)=>Number(r.row_number)===2).status).toBe("pending");
    expect(rows.find((r:any)=>Number(r.row_number)===3).status).toBe("failed");
    const status = await mod.getImportStatus(tA, importId);
    expect(status.failedRows).toBe(1);
    expect(status.processedRows).toBe(1);
  });

  it("real SQL: reconcileImport re-enqueues prepared batch and marks enqueued (stub queue)", async () => {
    vi.resetModules();
    process.env.DATABASE_URL = ownerUrl;
    const sent: any[] = [];
    vi.doMock("cloudflare:workers", () => ({ env: { DATABASE_URL: ownerUrl, HYPERDRIVE: { connectionString: ownerUrl }, ORDER_IMPORTS: { send: async (m: any) => { sent.push(m); } } } }));
    const m2 = await import("../../src/imports");
    mod = m2;
    const importId = await seedImport("orgA", [2,3]);
    // leave as prepared (crash window)
    const res = await m2.reconcileImport(tA, importId, { staleMs: 0, leaseMs: 60000, limitBatches: 10, leaseOwner: "test" });
    expect(["reenqueued","finalized"]).toContain(res.action);
    const batches = (await q(ownerUrl, `SELECT status FROM import_batches WHERE org_id='orgA' AND import_id=$1`, [importId])).rows;
    expect(batches.every((b:any)=>b.status==='enqueued')).toBe(true);
    expect(sent.length).toBeGreaterThan(0);
  }, 60000);

  it("real SQL: batch lease claim/takeover", async () => {
    const importId = await seedImport("orgA", [2]);
    const ok1 = await mod.claimBatchLease(tA, importId, 0, "worker-a", 60000);
    expect(ok1).toBe(true);
    // same owner can reclaim
    const ok2 = await mod.claimBatchLease(tA, importId, 0, "worker-a", 60000);
    expect(ok2).toBe(true);
    // different owner cannot claim while lease active
    const ok3 = await mod.claimBatchLease(tA, importId, 0, "worker-b", 60000);
    expect(ok3).toBe(false);
    // expire lease, takeover allowed
    await q(ownerUrl, `UPDATE import_batches SET lease_until = now() - interval '1 second' WHERE org_id='orgA' AND import_id=$1 AND batch_index=0`, [importId]);
    const ok4 = await mod.claimBatchLease(tA, importId, 0, "worker-b", 60000);
    expect(ok4).toBe(true);
  });

  it("concurrency: two consumers process different rows of same import (no lost updates)", async () => {
    const importId = await seedImport("orgA", [2,3]);
    await mod.markBatchEnqueued(tA, importId, 0);
    // run concurrently; FOR UPDATE serializes them
    await Promise.all([
      mod.markRowSucceeded(tA, importId, 2, `ord-${importId}-2`),
      mod.markRowSucceeded(tA, importId, 3, `ord-${importId}-3`),
    ]);
    await mod.finalizeImport(tA, importId);
    const status = await mod.getImportStatus(tA, importId);
    expect(status.processedRows).toBe(2);
    expect(status.successfulRows).toBe(2);
    expect(status.failedRows).toBe(0);
    expect(status.status).toBe("completed");
  });

  it("concurrency: compensation vs consumer success serialized by import lock (no lost update)", async () => {
    // two batches; enqueued batch row processed concurrently with compensation of unsent batch
    const importId = `imp-${crypto.randomUUID()}`;
    await withTenant(ownerUrl, "orgA", async (c) => {
      await c.query(`INSERT INTO imports (org_id,import_id,user_id,status,total_rows,processed_rows,successful_rows,failed_rows,error_summary,total_batches,enqueued_batches,enqueue_state,updated_at)
        VALUES ('orgA',$1,'userA','queued',2,0,0,0,'',2,0,'enqueuing',now())`, [importId]);
      for (const bi of [0,1]) {
        const rn = bi===0?2:3;
        await c.query(`INSERT INTO import_batches (org_id,import_id,batch_index,row_numbers,rows_json,status,attempts,updated_at) VALUES ('orgA',$1,$2,$3,$4::jsonb,'prepared',0,now())`, [importId, bi, [rn], JSON.stringify([{rowNumber:rn,order_number:`O${rn}`,customer_id:"c1",product_id:"p1",quantity:1}])]);
        await c.query(`INSERT INTO import_rows (org_id,import_id,row_number,status,batch_index) VALUES ('orgA',$1,$2,'pending',$3)`, [importId, rn, bi]);
      }
    });
    await mod.markBatchEnqueued(tA, importId, 0);
    // hold import lock to force deterministic ordering
    const lock = new Client({ connectionString: ownerUrl }); await lock.connect();
    await lock.query('BEGIN'); await lock.query("SELECT set_config('app.tenant_id','orgA',true)");
    await lock.query(`SELECT import_id FROM imports WHERE org_id='orgA' AND import_id=$1 FOR UPDATE`, [importId]);
    const pComp = mod.compensateEnqueueFailure(tA, importId, [1], "send failed");
    const pSucc = mod.markRowSucceeded(tA, importId, 2, `ord-${importId}-2`);
    // release after a tick so both are blocked
    await new Promise(r=>setTimeout(r,100));
    await lock.query('COMMIT'); await lock.end();
    await Promise.all([pComp, pSucc]);
    const status = await mod.getImportStatus(tA, importId);
    const rows = (await q(ownerUrl, `SELECT row_number,status FROM import_rows WHERE org_id='orgA' AND import_id=$1 ORDER BY row_number`, [importId])).rows;
    expect(rows.find((r:any)=>Number(r.row_number)===2).status).toBe('succeeded');
    expect(rows.find((r:any)=>Number(r.row_number)===3).status).toBe('failed');
    expect(status.processedRows).toBe(2);
    expect(status.successfulRows).toBe(1);
    expect(status.failedRows).toBe(1);
  }, 30000);

  it("concurrency: finalize races with last consumer (serialized)", async () => {
    const importId = await seedImport("orgA", [2,3]);
    await mod.markBatchEnqueued(tA, importId, 0);
    await mod.markRowSucceeded(tA, importId, 2, `ord-${importId}-2`);
    // hold lock so finalize waits for last row update
    const lock = new Client({ connectionString: ownerUrl }); await lock.connect();
    await lock.query('BEGIN'); await lock.query("SELECT set_config('app.tenant_id','orgA',true)");
    await lock.query(`SELECT import_id FROM imports WHERE org_id='orgA' AND import_id=$1 FOR UPDATE`, [importId]);
    const pLast = mod.markRowSucceeded(tA, importId, 3, `ord-${importId}-3`);
    const pFin = mod.finalizeImport(tA, importId);
    await new Promise(r=>setTimeout(r,100));
    await lock.query('COMMIT'); await lock.end();
    await Promise.all([pLast, pFin]);
    // finalize again to ensure terminal
    await mod.finalizeImport(tA, importId);
    const status = await mod.getImportStatus(tA, importId);
    expect(status.processedRows).toBe(2);
    expect(status.successfulRows).toBe(2);
    expect(status.status).toBe('completed');
  }, 30000);

  it("concurrency: refuseImport races with consumer processing (no counter drift)", async () => {
    const importId = await seedImport("orgA", [2,3]);
    await mod.markBatchEnqueued(tA, importId, 0);
    const lock = new Client({ connectionString: ownerUrl }); await lock.connect();
    await lock.query('BEGIN'); await lock.query("SELECT set_config('app.tenant_id','orgA',true)");
    await lock.query(`SELECT import_id FROM imports WHERE org_id='orgA' AND import_id=$1 FOR UPDATE`, [importId]);
    const pRef = mod.refuseImport(tA, importId, "membership lost");
    const pSucc = mod.markRowSucceeded(tA, importId, 2, `ord-${importId}-2`);
    await new Promise(r=>setTimeout(r,100));
    await lock.query('COMMIT'); await lock.end();
    await Promise.allSettled([pRef, pSucc]);
    const status = await mod.getImportStatus(tA, importId);
    const rows = (await q(ownerUrl, `SELECT status FROM import_rows WHERE org_id='orgA' AND import_id=$1 ORDER BY row_number`, [importId])).rows;
    const statuses = rows.map((r:any)=>r.status);
    // either row2 succeeded before refuse, or refused; but no double-count
    expect(status.processedRows).toBe(status.successfulRows + status.failedRows);
    expect(status.processedRows).toBeLessThanOrEqual(status.totalRows);
    expect(status.status).toBe('refused');
    // row 3 must be refused
    expect(statuses).toContain('refused');
  }, 30000);

  it("concurrency: two concurrent reconcileImport calls target same batch (deterministic barrier)", async () => {
    vi.resetModules();
    process.env.DATABASE_URL = ownerUrl;
    const sent: any[] = [];
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
    let sendEnteredResolve!: () => void;
    const sendEntered = new Promise<void>((resolve) => { sendEnteredResolve = resolve; });
    let sendCalls = 0;
    const controlledSend = async (msg: any) => {
      sendCalls += 1;
      if (sendCalls === 1) {
        sendEnteredResolve(); // deterministic signal: A is inside send, holding import/batch lease
        await sendGate;
      }
      sent.push(msg);
    };
    vi.doMock("cloudflare:workers", () => ({ env: { DATABASE_URL: ownerUrl, HYPERDRIVE: { connectionString: ownerUrl }, ORDER_IMPORTS: { send: controlledSend } } }));
    const m2 = await import("../../src/imports");

    const importId = await seedImport("orgA", [2,3]); // prepared batch, stale
    // Start reconciler A; it will claim import lease + batch lease then block in controlledSend.
    const pA = m2.reconcileImport(tA, importId, { staleMs: 0, leaseMs: 60000, limitBatches: 10, leaseOwner: "reconciler-A", send: controlledSend, requestId: "rA", userId: "userA" });
    await sendEntered; // deterministic barrier (no sleep): A is blocked in send.
    expect(sendCalls).toBe(1);

    // While A holds import lease and is blocked mid-send, start reconciler B on same import/batch.
    const pB = m2.reconcileImport(tA, importId, { staleMs: 0, leaseMs: 60000, limitBatches: 10, leaseOwner: "reconciler-B", send: async (msg: any) => { sent.push(msg); }, requestId: "rB", userId: "userA" });
    const resB = await pB; // B should not be able to take over active lease
    expect(resB.action).toBe("lease_busy");
    expect(resB.batchesReenqueued).toBe(0);

    // Release A; it should complete and mark batch enqueued once.
    releaseSend();
    const resA = await pA;
    expect(["reenqueued","finalized"]).toContain(resA.action);

    // Verify no duplicate enqueue/checkpoint drift.
    const batches = (await q(ownerUrl, `SELECT batch_index,status FROM import_batches WHERE org_id='orgA' AND import_id=$1`, [importId])).rows;
    expect(batches.length).toBe(1);
    expect(batches[0].status).toBe("enqueued");
    const imp = (await q(ownerUrl, `SELECT status,total_rows,processed_rows,successful_rows,failed_rows,enqueued_batches FROM imports WHERE org_id='orgA' AND import_id=$1`, [importId])).rows[0] as any;
    expect(Number(imp.enqueued_batches)).toBe(1);
    expect(Number(imp.processed_rows)).toBe(Number(imp.successful_rows) + Number(imp.failed_rows));
    expect(Number(imp.processed_rows)).toBeLessThanOrEqual(Number(imp.total_rows));

    // A second reconcile after completion/enqueue should be a no-op (no duplicate re-enqueue).
    // Lease should have been released by reconciler-A (owner-checked) so C is not blocked.
    const resC = await m2.reconcileImport(tA, importId, { staleMs: 0, leaseMs: 60000, limitBatches: 10, leaseOwner: "reconciler-C", send: async (msg: any) => { sent.push({ dup: true, ...msg }); }, requestId: "rC", userId: "userA" });
    expect(["skipped","finalized"]).toContain(resC.action);
    expect(sent.filter((m:any)=>m.dup).length).toBe(0);
    mod = m2;
  }, 30000);

  it("lease lifecycle: owner-checked release + mismatch + expiry takeover (real SQL)", async () => {
    const importId = await seedImport("orgA", [2]);
    // claim by A
    const claimedA = await mod.claimImportLease(tA, importId, "owner-a", 60000);
    expect(claimedA).toBe(true);
    // B cannot release A's lease
    const relB = await mod.releaseImportLease(tA, importId, "owner-b");
    expect(relB).toBe(false);
    const afterB = (await q(ownerUrl, `SELECT lease_owner FROM imports WHERE org_id='orgA' AND import_id=$1`, [importId])).rows[0] as any;
    expect(afterB.lease_owner).toBe("owner-a");
    // A can release
    const relA = await mod.releaseImportLease(tA, importId, "owner-a");
    expect(relA).toBe(true);
    const afterA = (await q(ownerUrl, `SELECT lease_owner, lease_until FROM imports WHERE org_id='orgA' AND import_id=$1`, [importId])).rows[0] as any;
    expect(afterA.lease_owner).toBeNull();
    expect(afterA.lease_until).toBeNull();

    // expiry takeover: claim with short/expired lease, then different owner claims
    const claimedC = await mod.claimImportLease(tA, importId, "owner-c", 60000);
    expect(claimedC).toBe(true);
    await q(ownerUrl, `UPDATE imports SET lease_until = now() - interval '1 second' WHERE org_id='orgA' AND import_id=$1`, [importId]);
    const claimedD = await mod.claimImportLease(tA, importId, "owner-d", 60000);
    expect(claimedD).toBe(true);
    const owner = (await q(ownerUrl, `SELECT lease_owner FROM imports WHERE org_id='orgA' AND import_id=$1`, [importId])).rows[0] as any;
    expect(owner.lease_owner).toBe("owner-d");
  });

  it("lease lifecycle: batch lease owner mismatch cannot release; reconcile releases on failure path", async () => {
    const importId = await seedImport("orgA", [2]);
    const claimed = await mod.claimBatchLease(tA, importId, 0, "worker-a", 60000);
    expect(claimed).toBe(true);
    expect(await mod.releaseBatchLease(tA, importId, 0, "worker-b")).toBe(false);
    expect(await mod.releaseBatchLease(tA, importId, 0, "worker-a")).toBe(true);
    const row = (await q(ownerUrl, `SELECT lease_owner FROM import_batches WHERE org_id='orgA' AND import_id=$1 AND batch_index=0`, [importId])).rows[0] as any;
    expect(row.lease_owner).toBeNull();

    // reconcile failure path releases import+batch leases
    vi.resetModules();
    process.env.DATABASE_URL = ownerUrl;
    vi.doMock("cloudflare:workers", () => ({ env: { DATABASE_URL: ownerUrl, HYPERDRIVE: { connectionString: ownerUrl }, ORDER_IMPORTS: { send: async () => { throw new Error("boom"); } } } }));
    const m2 = await import("../../src/imports");
    const res = await m2.reconcileImport(tA, importId, { staleMs: 0, leaseMs: 60000, limitBatches: 10, leaseOwner: "reconciler-fail", send: async () => { throw new Error("boom"); }, requestId: "rf", userId: "userA" });
    expect(res.action).toBe("skipped");
    expect(res.batchesFailed).toBe(1);
    const imp = (await q(ownerUrl, `SELECT lease_owner, lease_until FROM imports WHERE org_id='orgA' AND import_id=$1`, [importId])).rows[0] as any;
    expect(imp.lease_owner).toBeNull();
    const b = (await q(ownerUrl, `SELECT lease_owner FROM import_batches WHERE org_id='orgA' AND import_id=$1 AND batch_index=0`, [importId])).rows[0] as any;
    expect(b.lease_owner).toBeNull();
    mod = m2;
  }, 30000);
});

describeRls("local postgres RLS (NOBYPASSRLS connector)", () => {
  const suffix = crypto.randomUUID().slice(0, 8);
  const testDb = `step12_rls_${suffix}`;
  let ownerUrl = "";
  let connector = "";
  let admin: Client;
  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl("postgres") }); await admin.connect();
    await admin.query(`CREATE DATABASE ${testDb}`);
    ownerUrl = dbUrl(testDb);
    const cu = new URL(CONNECTOR_URL); cu.pathname = `/${testDb}`; connector = cu.toString();
    await runMigrations(ownerUrl);
    // grant connector on all tables
    const c = new Client({ connectionString: ownerUrl }); await c.connect();
    try {
      await c.query(`GRANT USAGE ON SCHEMA public TO step12_connector`);
      await c.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO step12_connector`);
      await c.query(`GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO step12_connector`);
      // seed
      await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id','orgA',true)");
      await c.query(`INSERT INTO imports (org_id,import_id,user_id,status,total_rows,processed_rows,successful_rows,failed_rows,error_summary,total_batches,enqueued_batches,enqueue_state,updated_at) VALUES ('orgA','imp-a','u1','queued',1,0,0,0,'',1,0,'enqueuing',now())`);
      await c.query(`INSERT INTO import_batches (org_id,import_id,batch_index,row_numbers,rows_json,status,attempts,updated_at) VALUES ('orgA','imp-a',0,ARRAY[2],'[]'::jsonb,'prepared',0,now())`);
      await c.query(`INSERT INTO import_rows (org_id,import_id,row_number,status,batch_index) VALUES ('orgA','imp-a',2,'pending',0)`);
      await c.query("COMMIT");
      await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id','orgB',true)");
      await c.query(`INSERT INTO imports (org_id,import_id,user_id,status,total_rows,processed_rows,successful_rows,failed_rows,error_summary,total_batches,enqueued_batches,enqueue_state,updated_at) VALUES ('orgB','imp-b','u2','queued',1,0,0,0,'',1,0,'enqueuing',now())`);
      await c.query("COMMIT");
    } finally { await c.end(); }
  }, 120000);
  afterAll(async () => { try { await admin?.query(`DROP DATABASE IF EXISTS ${testDb} WITH (FORCE)`); } finally { await admin?.end(); } });

  it("tenant A cannot read tenant B imports/rows/batches", async () => {
    const c = new Client({ connectionString: connector }); await c.connect();
    try {
      await c.query('BEGIN'); await c.query("SELECT set_config('app.tenant_id','orgA',true)");
      const imp = await c.query(`SELECT import_id FROM imports`);
      const rows = await c.query(`SELECT row_number FROM import_rows`);
      const batches = await c.query(`SELECT batch_index FROM import_batches`);
      await c.query('COMMIT');
      expect(imp.rows.map((r:any)=>r.import_id)).toEqual(['imp-a']);
      expect(rows.rows.length).toBe(1);
      expect(batches.rows.length).toBe(1);
    } finally { await c.end(); }
  });

  it("tenant A cannot update tenant B batches/rows", async () => {
    const c = new Client({ connectionString: connector }); await c.connect();
    try {
      await c.query('BEGIN'); await c.query("SELECT set_config('app.tenant_id','orgA',true)");
      const upBatch = await c.query(`UPDATE import_batches SET status='send_failed' WHERE org_id='orgB' AND import_id='imp-b'`);
      const upRow = await c.query(`UPDATE import_rows SET status='succeeded' WHERE org_id='orgB'`);
      await c.query('ROLLBACK');
      expect(upBatch.rowCount).toBe(0);
      expect(upRow.rowCount).toBe(0);
    } finally { await c.end(); }
  });

  it("missing tenant context returns no tenant data", async () => {
    const c = new Client({ connectionString: connector }); await c.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.tenant_id','',true)");
      const imp = await c.query(`SELECT import_id FROM imports`);
      const rows = await c.query(`SELECT row_number FROM import_rows`);
      const batches = await c.query(`SELECT batch_index FROM import_batches`);
      await c.query('ROLLBACK');
      expect(imp.rows.length).toBe(0);
      expect(rows.rows.length).toBe(0);
      expect(batches.rows.length).toBe(0);
    } finally { await c.end(); }
  });
});

if (!canRun) {
  console.warn("BLOCKED: local Postgres integration tests not run. Set LOCAL_PG_URL to localhost/127.0.0.1/::1 Postgres URL (disposable DB). Optional LOCAL_PG_CONNECTOR_URL for RLS.");
}
if (canRun && !canRunRls) {
  console.warn("NOTE: RLS connector tests skipped (set LOCAL_PG_CONNECTOR_URL to a NOBYPASSRLS local role).");
}
