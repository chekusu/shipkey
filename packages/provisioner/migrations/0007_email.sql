-- The brand-email part of a plan (src/brands.ts): the product's own sender and brand, and the setup that runs after the
-- approval until the sending domain is onboarded and the brand is in the store (or 14 days pass).
ALTER TABLE requests ADD COLUMN email TEXT;   -- the canonical email spec (JSON); NULL when the request has none

CREATE TABLE email_setups (
  request_id TEXT PRIMARY KEY,
  product TEXT NOT NULL,
  domain TEXT NOT NULL,
  state TEXT NOT NULL,              -- waiting | done | failed
  steps TEXT NOT NULL,              -- JSON: brand, sending, dns -> added | present | waiting | error: …
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  next_at INTEGER NOT NULL,         -- the cron runs it again from then
  until_at INTEGER NOT NULL,        -- gives up then
  mailed TEXT                       -- the outcome last mailed
);
CREATE INDEX email_setups_due ON email_setups (state, next_at);
