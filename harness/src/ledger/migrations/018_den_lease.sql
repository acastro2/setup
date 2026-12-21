-- Expiring single-owner leases for transferred Den sessions.
-- One row per activated destination session. The epoch rotates only on explicit reclaim by the
-- exact expired owner. expires_at is Unix ms; expired or frozen leases can never renew.
CREATE TABLE IF NOT EXISTS transfer_leases (
  session_id   TEXT PRIMARY KEY REFERENCES sessions(id),
  transfer_id  TEXT NOT NULL,
  epoch        TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('active', 'expired')),
  expires_at   INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  renewed_at   INTEGER,
  reclaimed_at INTEGER
);

CREATE INDEX IF NOT EXISTS transfer_leases_expires ON transfer_leases(expires_at);
