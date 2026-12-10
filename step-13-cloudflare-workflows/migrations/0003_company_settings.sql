CREATE TABLE IF NOT EXISTS company_settings (
  org_id TEXT NOT NULL PRIMARY KEY REFERENCES organization(id) ON DELETE CASCADE,
  currency TEXT NOT NULL DEFAULT 'USD',
  fiscal_year_start INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start >= 1 AND fiscal_year_start <= 12),
  sales_threshold NUMERIC NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
