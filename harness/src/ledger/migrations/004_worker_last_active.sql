-- A worker's last activity, stored on the worker row. staleWorkers() scanned the parent's journal for every
-- worker on every tool.after and prompt: ~32 ms per call with 21 workers (measured 2026-11-30). One write per
-- journal row turns that scan into a read of this column. Written by append() in ledger/journal.ts.
ALTER TABLE workers ADD COLUMN last_active_at INTEGER;
