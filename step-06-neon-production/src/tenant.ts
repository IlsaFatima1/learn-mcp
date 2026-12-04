import { env } from "cloudflare:workers";

export type TenantContext = {
  userId: string;
  email?: string;
  orgId: string;
  role: "admin" | "member";
};

/**
 * Look up the caller's current company and role in D1 on every request. The
 * token only proves who the user is; membership and role are authoritative in
 * the database, so a removal or demotion takes effect on the next call.
 */
export async function getTenantContext(userId: string, email?: string): Promise<TenantContext> {
  const row = await env.DB.prepare(
    "SELECT organizationId, role FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1",
  )
    .bind(userId)
    .first<{ organizationId: string; role: string }>();

  if (!row) {
    throw new Error(`No company membership found for user ${userId}.`);
  }

  return {
    userId,
    email,
    orgId: row.organizationId,
    role: row.role === "owner" ? "admin" : (row.role as "admin" | "member"),
  };
}