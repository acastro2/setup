-- Cloud sync outbox. Triggers copy every new journal row and every state change into sync_outbox
-- in the same transaction, so prune may delete old journal rows without losing unsynced history.

CREATE TABLE sync_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE sync_outbox (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind         TEXT NOT NULL CHECK (kind IN ('journal', 'state')),
  table_name   TEXT NOT NULL,
  row_key      TEXT NOT NULL,
  op           TEXT NOT NULL CHECK (op IN ('upsert', 'delete')),
  payload_json TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);

CREATE INDEX sync_outbox_kind_seq ON sync_outbox(kind, seq);

CREATE TRIGGER sync_journal_ai AFTER INSERT ON journal BEGIN
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('journal', 'journal', CAST(new.seq AS TEXT), 'upsert',
    json_object(
      'seq', new.seq, 'session_id', new.session_id, 'turn', new.turn, 'time', new.time,
      'event', new.event, 'rule_id', new.rule_id, 'outcome', new.outcome, 'reason', new.reason,
      'prompt_text', new.prompt_text, 'args_hash', new.args_hash, 'output_hash', new.output_hash,
      'data_json', new.data_json, 'prev_hash', new.prev_hash, 'row_hash', new.row_hash
    ),
    new.time);
END;

-- Every synced state table has a TEXT id primary key. A later change replaces the pending op for that key.
CREATE TRIGGER sync_sessions_ai AFTER INSERT ON sessions BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'sessions' AND row_key = new.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'sessions', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_sessions_au AFTER UPDATE ON sessions BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'sessions' AND row_key IN (old.id, new.id);
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'sessions', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_sessions_ad AFTER DELETE ON sessions BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'sessions' AND row_key = old.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'sessions', old.id, 'delete', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;

CREATE TRIGGER sync_rules_ai AFTER INSERT ON rules BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'rules' AND row_key = new.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'rules', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_rules_au AFTER UPDATE ON rules BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'rules' AND row_key IN (old.id, new.id);
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'rules', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_rules_ad AFTER DELETE ON rules BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'rules' AND row_key = old.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'rules', old.id, 'delete', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;

CREATE TRIGGER sync_requests_ai AFTER INSERT ON requests BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'requests' AND row_key = new.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'requests', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_requests_au AFTER UPDATE ON requests BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'requests' AND row_key IN (old.id, new.id);
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'requests', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_requests_ad AFTER DELETE ON requests BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'requests' AND row_key = old.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'requests', old.id, 'delete', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;

CREATE TRIGGER sync_applies_ai AFTER INSERT ON applies BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'applies' AND row_key = new.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'applies', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_applies_au AFTER UPDATE ON applies BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'applies' AND row_key IN (old.id, new.id);
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'applies', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_applies_ad AFTER DELETE ON applies BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'applies' AND row_key = old.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'applies', old.id, 'delete', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;

CREATE TRIGGER sync_workstreams_ai AFTER INSERT ON workstreams BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'workstreams' AND row_key = new.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'workstreams', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_workstreams_au AFTER UPDATE ON workstreams BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'workstreams' AND row_key IN (old.id, new.id);
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'workstreams', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_workstreams_ad AFTER DELETE ON workstreams BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'workstreams' AND row_key = old.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'workstreams', old.id, 'delete', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;

CREATE TRIGGER sync_workstream_steps_ai AFTER INSERT ON workstream_steps BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'workstream_steps' AND row_key = new.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'workstream_steps', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_workstream_steps_au AFTER UPDATE ON workstream_steps BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'workstream_steps' AND row_key IN (old.id, new.id);
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'workstream_steps', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_workstream_steps_ad AFTER DELETE ON workstream_steps BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'workstream_steps' AND row_key = old.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'workstream_steps', old.id, 'delete', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;

CREATE TRIGGER sync_workers_ai AFTER INSERT ON workers BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'workers' AND row_key = new.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'workers', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_workers_au AFTER UPDATE ON workers BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'workers' AND row_key IN (old.id, new.id);
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'workers', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_workers_ad AFTER DELETE ON workers BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'workers' AND row_key = old.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'workers', old.id, 'delete', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;

CREATE TRIGGER sync_bundles_ai AFTER INSERT ON bundles BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'bundles' AND row_key = new.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'bundles', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_bundles_au AFTER UPDATE ON bundles BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'bundles' AND row_key IN (old.id, new.id);
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'bundles', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_bundles_ad AFTER DELETE ON bundles BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'bundles' AND row_key = old.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'bundles', old.id, 'delete', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;

CREATE TRIGGER sync_worktrees_ai AFTER INSERT ON worktrees BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'worktrees' AND row_key = new.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'worktrees', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_worktrees_au AFTER UPDATE ON worktrees BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'worktrees' AND row_key IN (old.id, new.id);
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'worktrees', new.id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;
CREATE TRIGGER sync_worktrees_ad AFTER DELETE ON worktrees BEGIN
  DELETE FROM sync_outbox WHERE kind = 'state' AND table_name = 'worktrees' AND row_key = old.id;
  INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
  VALUES ('state', 'worktrees', old.id, 'delete', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
END;

-- Initial backfill: existing journal and state rows become pending outbox entries once.
INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
SELECT 'journal', 'journal', CAST(seq AS TEXT), 'upsert',
  json_object(
    'seq', seq, 'session_id', session_id, 'turn', turn, 'time', time,
    'event', event, 'rule_id', rule_id, 'outcome', outcome, 'reason', reason,
    'prompt_text', prompt_text, 'args_hash', args_hash, 'output_hash', output_hash,
    'data_json', data_json, 'prev_hash', prev_hash, 'row_hash', row_hash
  ),
  time
FROM journal ORDER BY seq;

INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
SELECT 'state', 'sessions', id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM sessions ORDER BY started_at, id;
INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
SELECT 'state', 'rules', id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM rules ORDER BY id;
INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
SELECT 'state', 'requests', id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM requests ORDER BY created_at, id;
INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
SELECT 'state', 'applies', id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM applies ORDER BY applied_at, id;
INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
SELECT 'state', 'workstreams', id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM workstreams ORDER BY updated_at, id;
INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
SELECT 'state', 'workstream_steps', id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM workstream_steps ORDER BY workstream_id, position, id;
INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
SELECT 'state', 'workers', id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM workers ORDER BY id;
INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
SELECT 'state', 'bundles', id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM bundles ORDER BY id;
INSERT INTO sync_outbox(kind, table_name, row_key, op, payload_json, created_at)
SELECT 'state', 'worktrees', id, 'upsert', '{}', CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM worktrees ORDER BY created_at, id;
