-- Password manager to gateway (src/vault.ts): one connected vault, what was last written from it, and key plans.

-- The connected vault. The service account's token is kept sealed to this deployment's configuration key and is
-- opened in memory for a sync; nothing here is a provider key.
CREATE TABLE vault (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  kind TEXT NOT NULL,               -- 1password | ...
  name TEXT NOT NULL,               -- the vault the service account reads
  items TEXT NOT NULL,              -- JSON [{item, field, secret}]: this field of that item is that gateway secret
  token TEXT NOT NULL,              -- sealed1...., under the name VAULT_TOKEN
  can_write INTEGER,                -- 1 once a value was stored there, 0 once storing was refused, NULL unknown
  connected_at INTEGER NOT NULL,
  connected_by TEXT NOT NULL,
  last_sync TEXT                    -- JSON {at, changed: [secret], failed: [{secret, reason}]}: names, never a value
);

-- What the gateway was last given, as a keyed digest: a sync writes a secret only when its value changed.
CREATE TABLE vault_values (
  secret TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  written_at INTEGER NOT NULL
);

-- Key plans the owner signed: this provider's key, kept in that item, rotated that often.
CREATE TABLE key_plans (
  id TEXT PRIMARY KEY,              -- kp-<hex>
  provider TEXT NOT NULL UNIQUE,
  key_name TEXT NOT NULL,
  secret TEXT NOT NULL,             -- the gateway secret it ends up in
  item TEXT NOT NULL,               -- the vault item that holds it (field "credential")
  rotate_days INTEGER,
  mode TEXT NOT NULL,               -- agent | manual
  status TEXT NOT NULL,             -- waiting | creating | active | failed
  detail TEXT,
  handoff TEXT,                     -- while waiting: where the owner signs in for the agent
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  last_rotated_at INTEGER,
  next_rotation_at INTEGER
);
CREATE INDEX key_plans_due ON key_plans (status, next_rotation_at);
