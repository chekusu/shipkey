-- Cloudflare tokens minted for CI runs (GitHub Actions OIDC): kept so the sweep deletes them once expired. Ids only.
CREATE TABLE ci_tokens (
  cf_token_id TEXT PRIMARY KEY,
  cf_account_id TEXT NOT NULL,
  rule TEXT NOT NULL,
  repository TEXT NOT NULL,
  run_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX ci_tokens_cleanup ON ci_tokens (deleted_at, expires_at);
-- OIDC tokens already exchanged at /ci/token (one Cloudflare token each); kept until they expire.
CREATE TABLE ci_used (
  jti TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
