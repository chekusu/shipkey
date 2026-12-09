-- The deploy part of a plan (src/deploy.ts): the Workers Hayabuild deploys the product to, and the setup that runs after
-- the approval until each Worker exists with its secrets and the zones are found (or 14 days pass). Its outcome
-- (the Workers' and zones' ids) is what the signed deploy rules are made of.
ALTER TABLE requests ADD COLUMN deploy TEXT;   -- the canonical deploy spec (JSON); NULL when the request has none

CREATE TABLE deploy_setups (
  request_id TEXT PRIMARY KEY,
  product TEXT NOT NULL,
  state TEXT NOT NULL,              -- waiting | done | failed
  steps TEXT NOT NULL,              -- JSON: <worker>, <worker>:secrets, zones -> created | present | added N | found | waiting: … | error: …
  resolved TEXT NOT NULL,           -- JSON: {workers: {name: id}, zones: {name: id}}
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  next_at INTEGER NOT NULL,         -- the cron runs it again from then
  until_at INTEGER NOT NULL,        -- gives up then
  mailed TEXT                       -- the outcome last mailed
);
CREATE INDEX deploy_setups_due ON deploy_setups (state, next_at);
