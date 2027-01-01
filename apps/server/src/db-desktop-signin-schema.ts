/** Schema v76 (#162), interpolated into the main schema. Only a hash of the code is stored. */
export const DESKTOP_SIGNIN_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS desktop_signin_codes (
  code_hash    TEXT PRIMARY KEY,
  challenge    TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  org_id       TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  used_at      TEXT
);
`
