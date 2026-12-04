-- Per-environment seal keys (manifest seal.keys with scope "env") are derived from the environment's name and this
-- number, which every revocation of the environment raises: a revoked environment's own seal keys are never issued
-- again, to it or to whoever takes its name next. No row means 0.
CREATE TABLE seal_epochs (
  env TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL,
  changed_at INTEGER NOT NULL
);
