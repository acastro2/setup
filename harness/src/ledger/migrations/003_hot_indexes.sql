-- Every hook call opens the ledger and asks the journal per session: max(turn), the last question, a rule's
-- first hit, the per-worker activity. journal_session_seq(session_id, seq) already limited those to one
-- session's rows, but a long session holds tens of thousands of them (23.5k measured), so each call walked
-- thousands of rows. These make the same questions seeks.
CREATE INDEX IF NOT EXISTS journal_session_turn ON journal(session_id, turn);
-- (session_id, event, time): the per-worker lookups seek a worker's life, not the session's whole history.
CREATE INDEX IF NOT EXISTS journal_session_event_time ON journal(session_id, event, time);
CREATE INDEX IF NOT EXISTS journal_session_rule ON journal(session_id, rule_id);
CREATE INDEX IF NOT EXISTS processes_session_id ON processes(session_id, id);
