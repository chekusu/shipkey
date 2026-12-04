-- The domain part of a plan (src/domain.ts): a domain to register with Cloudflare Registrar at the price the passkey
-- approved, and what became of it. The registration is sent at most once per request (the row is inserted first).
ALTER TABLE requests ADD COLUMN domain TEXT;   -- the canonical domain spec (JSON); NULL when the request has none

CREATE TABLE domain_registrations (
  request_id TEXT PRIMARY KEY,
  product TEXT NOT NULL,
  name TEXT NOT NULL,
  state TEXT NOT NULL,              -- registering | registered | failed | action_required
  message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  until_at INTEGER NOT NULL,        -- stops polling then
  mailed TEXT                       -- the state last mailed
);
CREATE INDEX domain_registrations_open ON domain_registrations (state, updated_at);
