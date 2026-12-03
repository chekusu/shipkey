-- Provisioning requests: what an agent asked for, until it is approved with a passkey (or rejected, or lapses).
CREATE TABLE requests (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  product TEXT NOT NULL,
  worker TEXT NOT NULL,
  secret_name TEXT NOT NULL,
  providers TEXT NOT NULL,          -- JSON list
  days INTEGER NOT NULL,
  audience TEXT,                    -- "aud" of the token, fixed when asked (part of the approved plan)
  plan_hash TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  requested_by TEXT NOT NULL,       -- the environment whose grant token asked
  status TEXT NOT NULL,             -- pending | approved | rejected | failed | lapsed
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,      -- a pending request lapses then
  decided_at INTEGER,
  decided_by TEXT,
  token_gid TEXT,
  error TEXT
);
CREATE INDEX requests_pending ON requests (status, expires_at);

-- Product gateway tokens signed here: names only, never the token.
CREATE TABLE tokens (
  gid TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  product TEXT NOT NULL,
  worker TEXT NOT NULL,
  secret_name TEXT NOT NULL,
  providers TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  written_at INTEGER,               -- when the Worker secret was written
  revoked_at INTEGER,
  revoked_by TEXT
);
CREATE INDEX tokens_revoked ON tokens (revoked_at, expires_at);
CREATE INDEX tokens_target ON tokens (worker, secret_name);

-- One approval at a time per Worker and secret: two running at once would each revoke the other's token.
CREATE TABLE locks (
  target TEXT PRIMARY KEY,          -- <worker>/<secret name>
  request_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- One-time passkey challenges, bound to an action and its target.
CREATE TABLE challenges (
  challenge TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- What happened, by name: never a value.
CREATE TABLE audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  product TEXT,
  actor TEXT,
  detail TEXT
);
