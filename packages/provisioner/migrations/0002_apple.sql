-- The App Store part of a plan (src/appstore.ts): the normalized apple block a request carried, and the setup that
-- runs after its approval until every step is done (or 14 days pass).
ALTER TABLE requests ADD COLUMN apple TEXT;   -- JSON, part of the approved plan; NULL for token-only requests

CREATE TABLE apple_setups (
  request_id TEXT PRIMARY KEY,
  product TEXT NOT NULL,
  bundle_id TEXT NOT NULL,
  state TEXT NOT NULL,              -- waiting | done | failed
  steps TEXT NOT NULL,              -- JSON: bundleId, app, group, testers, hayabuild -> added | present | waiting | skipped | error: …
  app_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  next_at INTEGER NOT NULL,         -- the cron runs it again from then
  until_at INTEGER NOT NULL,        -- gives up then
  mailed TEXT                       -- the outcome last mailed, so a mail goes out only when it changes
);
CREATE INDEX apple_setups_due ON apple_setups (state, next_at);
