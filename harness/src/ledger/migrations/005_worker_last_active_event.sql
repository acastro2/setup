-- The event of that activity, because staleWorkers skips a worker whose last row was a stop ("it finished").
-- One statement per file: the runner tolerates a duplicate ADD COLUMN but runs no later statement in that file.
ALTER TABLE workers ADD COLUMN last_active_event TEXT;
