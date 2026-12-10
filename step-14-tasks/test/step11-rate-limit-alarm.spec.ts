import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { tenantObjectName, type TenantContext } from "../src/tenant";

function getStub(tenant: TenantContext) {
  const name = tenantObjectName(tenant, "state");
  const id = env.USER_STATE.idFromName(name);
  return { name, id, stub: env.USER_STATE.get(id) };
}

describe("Step 11 exact per-user write rate limit (Durable Object)", () => {
  it("allows first 20 write calls and rejects the 21st with RATE_LIMITED info", async () => {
    const tenant: TenantContext = { userId: "rl-20", email: "rl@example.com", orgId: "org-rl", role: "member", tier: "shared" };
    const { stub } = getStub(tenant);
    const now = Date.now();
    const results = [] as any[];
    for (let i = 0; i < 21; i++) {
      results.push(await stub.checkAndConsumeWrite(now + i));
    }
    for (let i = 0; i < 20; i++) {
      expect(results[i].allowed).toBe(true);
      expect(results[i].limit).toBe(20);
      expect(results[i].remaining).toBe(20 - (i + 1));
    }
    expect(results[20].allowed).toBe(false);
    expect(results[20].limit).toBe(20);
    expect(results[20].remaining).toBe(0);
    expect(results[20].retryAfterSeconds).toBeGreaterThan(0);
    expect(typeof results[20].resetAt).toBe("string");
    expect(Date.parse(results[20].resetAt)).toBeGreaterThan(now);
  });

  it("resets after the rolling window passes", async () => {
    const tenant: TenantContext = { userId: "rl-reset", email: "rlr@example.com", orgId: "org-rl", role: "member", tier: "shared" };
    const { stub } = getStub(tenant);
    const base = 1_700_000_000_000;
    for (let i = 0; i < 20; i++) {
      const r = await stub.checkAndConsumeWrite(base + i);
      expect(r.allowed).toBe(true);
    }
    const blocked = await stub.checkAndConsumeWrite(base + 100);
    expect(blocked.allowed).toBe(false);

    // 61 seconds after the newest write (base+19), all 20 writes have rolled out.
    const afterWindow = base + 19 + 60_001;
    const allowedAgain = await stub.checkAndConsumeWrite(afterWindow);
    expect(allowedAgain.allowed).toBe(true);
    expect(allowedAgain.remaining).toBe(19);
  });

  it("two genuinely simultaneous requests cannot both bypass the limit at boundary (19 used)", async () => {
    const tenant: TenantContext = { userId: "rl-race", email: "race@example.com", orgId: "org-rl", role: "member", tier: "shared" };
    const { stub } = getStub(tenant);
    const now = 1_800_000_000_000;
    for (let i = 0; i < 19; i++) {
      const r = await stub.checkAndConsumeWrite(now + i);
      expect(r.allowed).toBe(true);
    }
    // Fire two genuinely simultaneous calls.
    const [a, b] = await Promise.all([
      stub.checkAndConsumeWrite(now + 100),
      stub.checkAndConsumeWrite(now + 100),
    ]);
    const allowed = [a, b].filter((r) => r.allowed);
    const denied = [a, b].filter((r) => !r.allowed);
    expect(allowed.length).toBe(1);
    expect(denied.length).toBe(1);
    expect(denied[0].retryAfterSeconds).toBeGreaterThan(0);

    // And total accepted in window is exactly 20.
    const third = await stub.checkAndConsumeWrite(now + 101);
    expect(third.allowed).toBe(false);
  });

  it("separate users have independent counters", async () => {
    const a: TenantContext = { userId: "rl-user-a", email: "a@example.com", orgId: "org-rl2", role: "member", tier: "shared" };
    const b: TenantContext = { userId: "rl-user-b", email: "b@example.com", orgId: "org-rl2", role: "member", tier: "shared" };
    const sa = getStub(a).stub;
    const sb = getStub(b).stub;
    const now = 1_900_000_000_000;
    for (let i = 0; i < 20; i++) expect((await sa.checkAndConsumeWrite(now + i)).allowed).toBe(true);
    expect((await sa.checkAndConsumeWrite(now + 21)).allowed).toBe(false);
    // B is unaffected.
    expect((await sb.checkAndConsumeWrite(now + 21)).allowed).toBe(true);
  });

  it("same user in different organizations has independent counters", async () => {
    const a: TenantContext = { userId: "same-user", email: "s@example.com", orgId: "org-rl-a", role: "member", tier: "shared" };
    const b: TenantContext = { userId: "same-user", email: "s@example.com", orgId: "org-rl-b", role: "member", tier: "shared" };
    const sa = getStub(a).stub;
    const sb = getStub(b).stub;
    const now = 2_000_000_000_000;
    for (let i = 0; i < 20; i++) expect((await sa.checkAndConsumeWrite(now + i)).allowed).toBe(true);
    expect((await sa.checkAndConsumeWrite(now + 21)).allowed).toBe(false);
    expect((await sb.checkAndConsumeWrite(now + 21)).allowed).toBe(true);
  });
});

describe("Step 11 draft alarm cleanup (Durable Object)", () => {
  it("schedules an alarm when a draft is modified and clears expired draft on alarm", async () => {
    const tenant: TenantContext = { userId: "alarm-1", email: "al@example.com", orgId: "org-alarm", role: "member", tier: "shared" };
    const { stub, id } = getStub(tenant);
    await stub.clearDraft();
    const draft = await stub.addDraftItem({ product_id: "prod-1", quantity: 1, customerId: "cust-1" });
    expect(draft.draftId).toBeTruthy();

    // Alarm should be scheduled.
    const alarmTime = await runInDurableObject(stub, async (instance: any, state: DurableObjectState) => {
      return await state.storage.getAlarm();
    });
    expect(typeof alarmTime).toBe("number");
    expect((alarmTime as number) > Date.now()).toBe(true);

    // Simulate expiry by moving updatedAt into the past and setting alarm to now-ish.
    await runInDurableObject(stub, async (_instance: any, state: DurableObjectState) => {
      const d = await state.storage.get("draft") as any;
      d.updatedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
      await state.storage.put("draft", d);
      await state.storage.setAlarm(Date.now() - 1000);
    });

    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    const after = await stub.viewDraft();
    expect(after.empty).toBe(true);
    expect(after.draft).toBeNull();

    const alarmAfter = await runInDurableObject(stub, async (_i: any, state: DurableObjectState) => state.storage.getAlarm());
    expect(alarmAfter).toBeNull();
  });

  it("updating draft refreshes alarm (active draft is not cleaned up)", async () => {
    const tenant: TenantContext = { userId: "alarm-2", email: "al2@example.com", orgId: "org-alarm", role: "member", tier: "shared" };
    const { stub } = getStub(tenant);
    await stub.clearDraft();
    await stub.addDraftItem({ product_id: "prod-1", quantity: 1 });

    const firstAlarm = await runInDurableObject(stub, async (_i: any, state: DurableObjectState) => state.storage.getAlarm()) as number;
    // Update draft later.
    await stub.addDraftItem({ product_id: "prod-2", quantity: 1 });
    const secondAlarm = await runInDurableObject(stub, async (_i: any, state: DurableObjectState) => state.storage.getAlarm()) as number;
    expect(secondAlarm).toBeGreaterThanOrEqual(firstAlarm);

    // Force alarm to fire now but draft is fresh (updatedAt just now) => should reschedule, not clear.
    await runInDurableObject(stub, async (_i: any, state: DurableObjectState) => {
      await state.storage.setAlarm(Date.now() - 1000);
    });
    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);
    const after = await stub.viewDraft();
    expect(after.empty).toBe(false);
    expect(after.draft?.items.length).toBe(2);
    const rescheduled = await runInDurableObject(stub, async (_i: any, state: DurableObjectState) => state.storage.getAlarm());
    expect(typeof rescheduled).toBe("number");
    expect((rescheduled as number) > Date.now()).toBe(true);
  });

  it("alarm on empty/no-draft state is safe (idempotent)", async () => {
    const tenant: TenantContext = { userId: "alarm-empty", email: "ale@example.com", orgId: "org-alarm", role: "member", tier: "shared" };
    const { stub } = getStub(tenant);
    await stub.clearDraft();
    // No alarm scheduled; runDurableObjectAlarm returns false when none.
    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(false);
    const after = await stub.viewDraft();
    expect(after.empty).toBe(true);
  });
});