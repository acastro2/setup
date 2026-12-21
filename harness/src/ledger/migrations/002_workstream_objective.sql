-- A workstream gets a one-line objective: the reply opens with it, and the prompt hook injects it.
-- One statement only: the runner skips a duplicate column, so a ledger that already has it still opens.
ALTER TABLE workstreams ADD COLUMN objective TEXT;
