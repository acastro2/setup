-- Target string for scoped grants (`merge <repo>#<pr>`, `merge-admin <repo>#<pr>`, `review <repo>#<pr>`, `run <repo> <run_id>`).
-- One statement per file: the runner tolerates a duplicate ADD COLUMN but runs no later statement in that file.
ALTER TABLE tokens ADD COLUMN target TEXT;
