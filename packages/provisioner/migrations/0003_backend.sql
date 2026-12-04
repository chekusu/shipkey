-- The backend part of a plan (src/backend.ts): the TYO setup a new product needs, approved with the rest of the request
-- and run by the TYO runner, which pulls approved plans with the passkey assertion and checks it itself.
ALTER TABLE requests ADD COLUMN backend TEXT;   -- the canonical backend spec (JSON); NULL when the request has none

CREATE TABLE backend_runs (
  request_id TEXT PRIMARY KEY,
  product TEXT NOT NULL,
  approval TEXT NOT NULL,           -- JSON: the passkey assertion of the approval and the challenge's nonce (public data)
  state TEXT NOT NULL,              -- approved | provisioned | failed | refused
  message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  until_at INTEGER NOT NULL         -- the runner is handed the plan until then
);
CREATE INDEX backend_runs_open ON backend_runs (state, until_at);
