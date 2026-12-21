-- Per-session transfer between independent Den VM ledgers.
-- Source keeps the receipt preimage and transfer signing key local until release; the destination
-- stores only the hash commitment, the transfer verification key, and its own stage challenge key.
CREATE TABLE IF NOT EXISTS transfers_source (
  id                TEXT PRIMARY KEY,
  source_session_id TEXT NOT NULL REFERENCES sessions(id),
  token             TEXT NOT NULL,
  commitment        TEXT NOT NULL,
  preimage          TEXT NOT NULL,
  payload_json      TEXT NOT NULL CHECK (json_valid(payload_json)),
  worktree          TEXT,
  verify_key        TEXT NOT NULL,
  signing_key       TEXT NOT NULL,
  confirmation      TEXT,
  receipt_json      TEXT CHECK (receipt_json IS NULL OR json_valid(receipt_json)),
  state             TEXT NOT NULL CHECK (state IN ('prepared', 'released', 'cancelled')),
  created_at        INTEGER NOT NULL,
  released_at       INTEGER,
  cancelled_at      INTEGER
);

CREATE INDEX IF NOT EXISTS transfers_source_session ON transfers_source(source_session_id, state);

CREATE TABLE IF NOT EXISTS transfers_stage (
  id                      TEXT PRIMARY KEY,
  target_session_id       TEXT NOT NULL REFERENCES sessions(id),
  worktree                TEXT NOT NULL,
  commitment              TEXT NOT NULL,
  payload_json            TEXT NOT NULL CHECK (json_valid(payload_json)),
  verify_key              TEXT NOT NULL,
  challenge               TEXT NOT NULL,
  destination_key         TEXT NOT NULL,
  destination_private_key TEXT NOT NULL,
  state                   TEXT NOT NULL CHECK (state IN ('staged', 'activated')),
  created_at              INTEGER NOT NULL,
  activated_at            INTEGER,
  workstream_id           TEXT REFERENCES workstreams(id)
);

CREATE INDEX IF NOT EXISTS transfers_stage_session ON transfers_stage(target_session_id, state);

CREATE TABLE IF NOT EXISTS transfer_freezes (
  session_id  TEXT PRIMARY KEY REFERENCES sessions(id),
  transfer_id TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('source', 'destination')),
  created_at  INTEGER NOT NULL
);
