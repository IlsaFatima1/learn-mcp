import { forTenant, tenantQuery, type SqlRow, type TenantRef } from "./db";

export type CompanyPlaybook = {
  orgId: string;
  salesTargetMonthly: number | null;
  salesTargetQuarterly: number | null;
  currency: string;
  productTerms: string;
  companyRules: string;
  signoffSteps: string;
  updatedAt: string;
  updatedBy: string;
};

type PlaybookRow = {
  org_id: string;
  sales_target_monthly: string | number | null;
  sales_target_quarterly: string | number | null;
  currency: string | null;
  product_terms: string | null;
  company_rules: string | null;
  signoff_steps: string | null;
  updated_at: string | Date | null;
  updated_by: string | null;
};

function numOrNull(v: string | number | null): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function toPlaybook(row: PlaybookRow | undefined, orgId: string): CompanyPlaybook {
  return {
    orgId,
    salesTargetMonthly: numOrNull(row?.sales_target_monthly ?? null),
    salesTargetQuarterly: numOrNull(row?.sales_target_quarterly ?? null),
    currency: (row?.currency ?? "USD").toString().slice(0, 8) || "USD",
    productTerms: (row?.product_terms ?? "").toString(),
    companyRules: (row?.company_rules ?? "").toString(),
    signoffSteps: (row?.signoff_steps ?? "").toString(),
    updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : "",
    updatedBy: (row?.updated_by ?? "").toString(),
  };
}

export async function getCompanyPlaybook(tenant: TenantRef): Promise<CompanyPlaybook> {
  const rows = await tenantQuery<PlaybookRow>(
    tenant,
    `SELECT org_id, sales_target_monthly, sales_target_quarterly, currency, product_terms, company_rules, signoff_steps, updated_at, updated_by
     FROM company_playbooks
     WHERE org_id = $1
     LIMIT 1`,
    [tenant.orgId],
  );
  return toPlaybook(rows[0], tenant.orgId);
}

export type PlaybookUpdate = {
  salesTargetMonthly: number | null;
  salesTargetQuarterly: number | null;
  currency: string;
  productTerms: string;
  companyRules: string;
  signoffSteps: string;
};

export async function updateCompanyPlaybook(
  tenant: TenantRef & { userId: string },
  input: PlaybookUpdate,
): Promise<CompanyPlaybook> {
  return forTenant(tenant, async (sql) => {
    const rows = await sql<PlaybookRow>(
      `INSERT INTO company_playbooks
        (org_id, sales_target_monthly, sales_target_quarterly, currency, product_terms, company_rules, signoff_steps, updated_at, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8)
       ON CONFLICT (org_id) DO UPDATE SET
         sales_target_monthly = EXCLUDED.sales_target_monthly,
         sales_target_quarterly = EXCLUDED.sales_target_quarterly,
         currency = EXCLUDED.currency,
         product_terms = EXCLUDED.product_terms,
         company_rules = EXCLUDED.company_rules,
         signoff_steps = EXCLUDED.signoff_steps,
         updated_at = now(),
         updated_by = EXCLUDED.updated_by
       RETURNING org_id, sales_target_monthly, sales_target_quarterly, currency, product_terms, company_rules, signoff_steps, updated_at, updated_by`,
      [
        tenant.orgId,
        input.salesTargetMonthly,
        input.salesTargetQuarterly,
        input.currency,
        input.productTerms,
        input.companyRules,
        input.signoffSteps,
        tenant.userId,
      ],
    );
    return toPlaybook(rows[0], tenant.orgId);
  });
}

/** Stable digest input for skill content change detection. */
export function playbookDigestInput(playbook: CompanyPlaybook): string {
  // Only data fields; updatedAt/updatedBy included so any change alters digest.
  return JSON.stringify({
    orgId: playbook.orgId,
    salesTargetMonthly: playbook.salesTargetMonthly,
    salesTargetQuarterly: playbook.salesTargetQuarterly,
    currency: playbook.currency,
    productTerms: playbook.productTerms,
    companyRules: playbook.companyRules,
    signoffSteps: playbook.signoffSteps,
    updatedAt: playbook.updatedAt,
  });
}