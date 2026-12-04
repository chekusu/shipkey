-- Paired devices: phones running an approval app (devices.ts). A device has a key of its own (P-256, made on the
-- device) that signs its requests to /app/*; it can list what waits and receive pushes, never approve. A device is
-- paired by an approver's passkey signature that names its key.
CREATE TABLE devices (
  id TEXT PRIMARY KEY,                -- dv-<hex>: the first 20 hex characters of the SHA-256 of its public key
  name TEXT NOT NULL DEFAULT '',
  public_key TEXT NOT NULL UNIQUE,    -- SubjectPublicKeyInfo DER, base64url
  paired_by TEXT NOT NULL,            -- the approver whose passkey paired it
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  push_token TEXT,                    -- APNs device token (hex)
  push_environment TEXT,              -- production | development
  bundle_id TEXT                      -- the app the token belongs to: the push's topic
);
