-- Non-journal table indexes identified from live 795 MB ledger EXPLAIN QUERY PLAN analysis (2026-12-07).
-- Keeps journal at 7 indexes (no added hook write amplification) while eliminating full table scans on
-- bundles (140 MB), workers (28 MB), worktrees, workstreams, and workstream_steps.
CREATE INDEX IF NOT EXISTS bundles_head_sha ON bundles(head_sha, verdict);
CREATE INDEX IF NOT EXISTS workers_parent ON workers(parent_session_id);
CREATE INDEX IF NOT EXISTS worktrees_session_state ON worktrees(session_id, state);
CREATE INDEX IF NOT EXISTS workstreams_owner_updated ON workstreams(owner_session_id, updated_at);
CREATE INDEX IF NOT EXISTS workstream_steps_ws_pos ON workstream_steps(workstream_id, position);
