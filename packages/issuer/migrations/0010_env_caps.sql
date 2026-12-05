-- Standing capabilities (manifest "capabilities", mode "standing"): approved once per environment and capability, so
-- the environment's other containers get them by themselves until renew_until, while the capability's manifest is the
-- approved one. Independent of env_keys: approving a capability never touches the environment key or its grant.
CREATE TABLE env_caps (
  env TEXT NOT NULL,
  cap TEXT NOT NULL,
  cap_hash TEXT NOT NULL,             -- manifestHash of the capability when approved
  renew_until INTEGER NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at INTEGER NOT NULL,
  PRIMARY KEY (env, cap)
);
