/** Schema v75 (#161), interpolated into the main schema after `devices`. */
export const ENROLLMENT_SCHEMA_SQL = `
-- Reusable enrollment keys (schema version 75, #161): a limited-use,
-- expiring key that joins several computers. Only the hash is stored.
CREATE TABLE IF NOT EXISTS enrollment_keys (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  max_uses INTEGER NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0,
  revoked_at TEXT,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_enrollment_keys_hash ON enrollment_keys (key_hash);
ALTER TABLE devices ADD COLUMN IF NOT EXISTS enrollment_key_id TEXT;
`
