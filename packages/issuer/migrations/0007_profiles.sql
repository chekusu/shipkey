-- Manifest profiles: the profile a request asked for and an environment was approved for ('' is the manifest itself).
ALTER TABLE grants ADD COLUMN profile TEXT NOT NULL DEFAULT '';
ALTER TABLE env_keys ADD COLUMN profile TEXT NOT NULL DEFAULT '';
-- A new environment's request that came with an enrolment code the owner made: it waits with the known environments,
-- not in the strangers' queue.
ALTER TABLE grants ADD COLUMN enrolled INTEGER NOT NULL DEFAULT 0;
-- Enrolment codes: made on the approval page with a passkey, good for one request. Only the hash is stored.
CREATE TABLE enroll_codes (
  code_hash TEXT PRIMARY KEY,
  profile TEXT,                       -- when set, the request is for this profile
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  used_by TEXT                        -- the grant request that used it
);
