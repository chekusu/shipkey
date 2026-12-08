-- Workload Authorization Grants (wag.ts): each accepted assertion's jti, kept until it expires so it is used once, and
-- the agents platforms have brought (one environment each), for the cap per registration and the nickname shown.
CREATE TABLE wag_assertions (
  registration TEXT NOT NULL,
  jti TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (registration, jti)
);
CREATE INDEX wag_assertions_expiry ON wag_assertions (expires_at);

CREATE TABLE wag_agents (
  env TEXT PRIMARY KEY,
  registration TEXT NOT NULL,
  sub TEXT NOT NULL,
  nickname TEXT,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE INDEX wag_agents_registration ON wag_agents (registration);
