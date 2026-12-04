-- Alerts mailed to the owner (a new environment approved, a renewal refused, cleanup that keeps failing, ...): one row
-- per alert key with the time it was last sent, so the same alert is not mailed again within its quiet time.
CREATE TABLE alerts (
  key TEXT PRIMARY KEY,
  sent_at INTEGER NOT NULL
);
-- One renewal per grant: finds the grants renewed from a given one.
CREATE INDEX grants_renewed_from ON grants (renewed_from) WHERE renewed_from IS NOT NULL;
