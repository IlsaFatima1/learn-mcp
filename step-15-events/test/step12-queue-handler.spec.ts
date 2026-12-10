import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

/**
 * Exercises the real exported `queue()` handler in the Workers runtime.
 * Malformed messages are acked without touching the database; a well-formed
 * message retries while the database is unreachable (transient failure).
 */
describe("Step 12 queue handler (Workers runtime)", () => {
  it("acks malformed messages instead of retrying them forever", async () => {
    const batch = createMessageBatch("learn-mcp-step-15-order-imports", [
      { id: "msg-bad-1", timestamp: Date.now(), attempts: 1, body: { not: "a message" } },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch, {}, ctx);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks).toContain("msg-bad-1");
    expect(result.retryMessages.map((m) => m.msgId)).not.toContain("msg-bad-1");
  });

  it("retries a well-formed message while the database is unreachable (transient)", async () => {
    const batch = createMessageBatch("learn-mcp-step-15-order-imports", [
      {
        id: "msg-db-down",
        timestamp: Date.now(),
        attempts: 1,
        body: {
          v: 1,
          importId: "imp-nonexistent",
          orgId: "org-nonexistent",
          userId: "user-nonexistent",
          requestId: "req-1",
          rows: [
            {
              rowNumber: 2,
              order_number: "ORD-1",
              customer_id: "cust-1",
              product_id: "prod-1",
              quantity: 1,
            },
          ],
        },
      },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch, {}, ctx);
    const result = await getQueueResult(batch, ctx);
    expect(result.retryMessages.map((m) => m.msgId)).toContain("msg-db-down");
  });

  it("acks a malformed Step 15 event message instead of retrying it forever", async () => {
    const batch = createMessageBatch("learn-mcp-step-15-events", [
      { id: "evt-bad-1", timestamp: Date.now(), attempts: 1, body: { not: "an event" } },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch, {}, ctx);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks).toContain("evt-bad-1");
  });

  it("acks Step 15 event dead-letter messages (the outbox row stays for recovery)", async () => {
    const batch = createMessageBatch("learn-mcp-step-15-events-dlq", [
      { id: "evt-dlq-1", timestamp: Date.now(), attempts: 4, body: { v: 1, orgId: "org-x", eventId: "evt_1" } },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch, {}, ctx);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks).toContain("evt-dlq-1");
  });

  it("acks malformed dead-letter messages", async () => {
    const batch = createMessageBatch("learn-mcp-step-15-order-imports-dlq", [
      { id: "msg-dlq-bad", timestamp: Date.now(), attempts: 4, body: "garbage" },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch, {}, ctx);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks).toContain("msg-dlq-bad");
  });
});
