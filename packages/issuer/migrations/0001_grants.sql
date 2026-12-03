-- Grant requests and grants. Times are unix milliseconds. Secrets are never stored: the claim, the grant token and
-- environment keys only as SHA-256 hashes.
CREATE TABLE grants (
  id TEXT PRIMARY KEY,                -- cg-<hex>
  env TEXT NOT NULL,                  -- the environment it was granted to
  requested_env TEXT,                 -- the name asked for, when a free one was given instead
  note TEXT NOT NULL DEFAULT '',
  -- pending | approved | issued | rejected | revoked | lapsed | superseded
  status TEXT NOT NULL,
  anonymous INTEGER NOT NULL DEFAULT 0,     -- asked without an environment key or this environment's grant token
  manifest_hash TEXT NOT NULL,
  claim_hash TEXT NOT NULL,
  code TEXT NOT NULL,                 -- the check code the requester shows its owner
  code_failures INTEGER NOT NULL DEFAULT 0,
  requested_from TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  env_key TEXT,                       -- presented | issued
  renewed_from TEXT,                  -- previous grant id, or env-key
  approved_by TEXT,
  approved_at INTEGER,
  renew_until INTEGER,
  issued_at INTEGER,
  expires_at INTEGER,
  token_hash TEXT,
  read_scope TEXT,                    -- JSON: the manifest's read.keys when issued
  parts TEXT,                         -- JSON: what was issued (never values)
  ended_at INTEGER,
  ended_by TEXT
);
CREATE INDEX grants_status ON grants (status, created_at);
CREATE INDEX grants_env ON grants (env, status);
CREATE UNIQUE INDEX grants_token ON grants (token_hash) WHERE token_hash IS NOT NULL;

-- Environment keys: a new container of an approved environment presents its key and renews without a new approval
-- while renew_until has not passed and the manifest is the approved one.
CREATE TABLE env_keys (
  env TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  renew_until INTEGER NOT NULL,
  manifest_hash TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at INTEGER NOT NULL
);

-- Passkey challenges handed out and not yet used: one use each, a few minutes.
CREATE TABLE challenges (
  challenge TEXT PRIMARY KEY,         -- what the passkey signs: a hash of the action, the grant and the nonce
  nonce TEXT NOT NULL,
  action TEXT NOT NULL,               -- approve | reject | revoke
  grant_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
