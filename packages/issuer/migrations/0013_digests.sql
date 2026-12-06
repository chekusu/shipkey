-- The weekly digest (digest.ts): one row per week it was mailed for, keyed by that week's Monday (UTC), so it goes out
-- once however many scheduled runs see the day.
CREATE TABLE digests (
  week TEXT PRIMARY KEY,
  sent_at INTEGER NOT NULL,
  result TEXT NOT NULL
);
