-- Tailscale auth keys of grants, so revoking deletes them (a revoked environment cannot enrol new nodes).
ALTER TABLE grants ADD COLUMN ts_key_id TEXT;
ALTER TABLE grants ADD COLUMN ts_deleted_at INTEGER;
-- Credentials minted for an answer that was never given (the claim lost a race): recorded before they are deleted, so a
-- failed delete is retried by the sweep instead of leaking.
CREATE TABLE orphans (
  kind TEXT NOT NULL,                 -- cloudflare | tailscale
  id TEXT NOT NULL,
  account_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);
