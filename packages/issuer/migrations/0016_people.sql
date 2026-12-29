-- Several people at one issuer (people.ts). Who the people are and what they may approve is the deployment's
-- configuration (APPROVERS), never a table: these columns only say whose an environment, a request or a device is, by
-- the "person" of an APPROVERS entry. NULL is the owners', which is everything from before.
CREATE TABLE env_owners (
  env TEXT PRIMARY KEY,
  person TEXT NOT NULL,
  since INTEGER NOT NULL
);
CREATE INDEX env_owners_person ON env_owners (person);
ALTER TABLE grants ADD COLUMN person TEXT;
-- A member's "yes, this is mine and I want it" to a request that only an owner may approve.
ALTER TABLE grants ADD COLUMN confirmed_by TEXT;
ALTER TABLE grants ADD COLUMN confirmed_at INTEGER;
ALTER TABLE grants ADD COLUMN confirmed_caps TEXT;    -- JSON: the standing capabilities ticked then, or NULL
ALTER TABLE enroll_codes ADD COLUMN person TEXT;
ALTER TABLE devices ADD COLUMN person TEXT;
