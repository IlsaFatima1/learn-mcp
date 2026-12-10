import { env } from "cloudflare:workers";

/**
 * Staging-only failure injection for Step 12 queue tests.
 *
 * It is OFF unless ALL of these are true:
 *  - IMPORT_TEST_MODE === "1"
 *  - IMPORT_TEST_ORG_ID matches the message's verified org
 *  - the import id starts with IMPORT_TEST_IMPORT_PREFIX (default "imp-test-")
 *  - the specific injection flag is set
 *
 * Production must never set these variables. No authentication, tenant or RLS
 * check is skipped when an injection fires; it only makes the operation fail.
 */
export type TestInjectionKind = "transient" | "after-order" | "after-enqueue";

export type TestInjectionContext = { orgId: string; importId: string; batchIndex?: number };

export type TestConfig = {
  enabled: boolean;
  orgId: string;
  importPrefix: string;
  transient: boolean;
  failAfterOrder: boolean;
  failEnqueueAfterBatch: number | null;
};

export type InjectFn = (kind: TestInjectionKind, ctx: TestInjectionContext) => boolean;

export function readTestConfig(): TestConfig {
  const e = env as unknown as Record<string, unknown>;
  const rawBatch = e.IMPORT_TEST_FAIL_ENQUEUE_AFTER_BATCH;
  const parsedBatch = typeof rawBatch === "string" && /^\d+$/.test(rawBatch) ? Number(rawBatch) : null;
  return {
    enabled: e.IMPORT_TEST_MODE === "1",
    orgId: typeof e.IMPORT_TEST_ORG_ID === "string" ? e.IMPORT_TEST_ORG_ID : "",
    importPrefix: typeof e.IMPORT_TEST_IMPORT_PREFIX === "string" ? e.IMPORT_TEST_IMPORT_PREFIX : "imp-test-",
    transient: e.IMPORT_TEST_TRANSIENT === "1",
    failAfterOrder: e.IMPORT_TEST_FAIL_AFTER_ORDER === "1",
    failEnqueueAfterBatch: parsedBatch,
  };
}

export function shouldInject(
  kind: TestInjectionKind,
  ctx: TestInjectionContext,
  cfg: TestConfig = readTestConfig(),
): boolean {
  if (!cfg.enabled) return false;
  if (!cfg.orgId || ctx.orgId !== cfg.orgId) return false;
  if (!ctx.importId.startsWith(cfg.importPrefix)) return false;
  if (kind === "transient") return cfg.transient;
  if (kind === "after-order") return cfg.failAfterOrder;
  if (kind === "after-enqueue") return cfg.failEnqueueAfterBatch !== null && ctx.batchIndex === cfg.failEnqueueAfterBatch;
  return false;
}
