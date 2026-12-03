-- Minted credentials to clean up: a Cloudflare token stays listed (and counts against the account's limit) until it
-- is deleted, so the tokens of expired and revoked grants are deleted by the scheduled sweep.
ALTER TABLE grants ADD COLUMN cf_token_id TEXT;
ALTER TABLE grants ADD COLUMN cf_account_id TEXT;
ALTER TABLE grants ADD COLUMN cf_deleted_at INTEGER;
-- Whether the owner was mailed about this request: sent | off | not_sent_anonymous | failed_<status>.
ALTER TABLE grants ADD COLUMN notified TEXT;
CREATE INDEX grants_cf_cleanup ON grants (cf_deleted_at, expires_at) WHERE cf_token_id IS NOT NULL;
