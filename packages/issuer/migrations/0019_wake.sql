-- The GitHub App that tells waiting sessions a request was decided (src/wake.ts). One row; its private key is stored
-- sealed to this deployment's configuration key (src/sealed.ts), so the database alone cannot use it.
CREATE TABLE wake_app (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  app_id INTEGER NOT NULL,
  slug TEXT NOT NULL,
  key_sealed TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
