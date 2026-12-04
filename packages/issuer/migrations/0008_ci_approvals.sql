-- Deploy approvals: a CI rule with "approval": "passkey" hands out its Cloudflare token only for a commit an approver
-- said yes to with a passkey. One row per ask; an approval is for one rule and one commit, and buys one token.
CREATE TABLE ci_approvals (
  id TEXT PRIMARY KEY,                -- ca-<hex>: also what the approval page is opened with
  rule TEXT NOT NULL,
  rule_hash TEXT NOT NULL,            -- the rule as configured when asked: a changed rule needs a new approval
  repository TEXT NOT NULL,
  ref TEXT NOT NULL,
  sha TEXT NOT NULL,                  -- the commit the run checked out (GitHub's sha claim)
  workflow TEXT NOT NULL,
  run_id TEXT NOT NULL DEFAULT '',    -- the run that asked first
  actor TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,               -- pending | approved | used | rejected | lapsed
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,        -- pending: when the ask lapses; approved: when the unused approval lapses
  decided_by TEXT,
  decided_at INTEGER,
  used_at INTEGER,
  used_run TEXT,
  notified TEXT
);
-- One ask at a time per rule and commit: every run of that commit waits on, and then uses, the same one.
CREATE UNIQUE INDEX ci_approvals_live ON ci_approvals (rule, sha) WHERE status IN ('pending', 'approved');
CREATE INDEX ci_approvals_rule ON ci_approvals (rule, status, created_at);
