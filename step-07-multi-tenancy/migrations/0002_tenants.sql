CREATE TABLE IF NOT EXISTS tenants (
  org_id TEXT NOT NULL PRIMARY KEY REFERENCES organization(id) ON DELETE CASCADE,
  tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'dedicated')),
  database_binding TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS tenants_tier_idx ON tenants (tier);
