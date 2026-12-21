-- A workstream can record explicit non-goals: injected on compaction and checked on stop.
-- One statement only: the runner skips a duplicate column, so a ledger that already has it still opens.
ALTER TABLE workstreams ADD COLUMN non_goals TEXT;
