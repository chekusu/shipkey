-- Key pools (src/pools.ts): the pools the gateway reads, and the changes agents propose and the owner approves.

-- The pools now, and the signed document last made from them (what the gateway's POOL_STORE holds). Never a key:
-- members name the gateway secret their key is in.
CREATE TABLE pool_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL,         -- +1 for every approved change
  pools TEXT NOT NULL,              -- JSON, as the gateway's POOLS
  envelope TEXT,                    -- {"doc", "sig"}: what is written to the store
  updated_at INTEGER NOT NULL,
  updated_by TEXT,
  written_at INTEGER                -- last successful write to the store
);
INSERT INTO pool_state (id, version, pools, updated_at) VALUES (1, 0, '{}', 0);

CREATE TABLE pool_changes (
  id TEXT PRIMARY KEY,              -- pc-<hex>
  code TEXT NOT NULL UNIQUE,        -- the check code in the approval link
  change TEXT NOT NULL,             -- canonical JSON: {op: add|set|remove, pool, ...}
  change_hash TEXT NOT NULL,        -- sha256 of change: what the passkey signs
  note TEXT NOT NULL DEFAULT '',
  requested_by TEXT NOT NULL,       -- the environment whose gateway token asked
  status TEXT NOT NULL,             -- pending | approved | rejected | lapsed
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by TEXT,
  version INTEGER,                  -- the pool_state version it produced
  error TEXT
);
CREATE INDEX pool_changes_status ON pool_changes (status, expires_at);
