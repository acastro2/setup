-- append() updates the worker row by its session or its agent id on every row of that worker's life.
-- Without this index each of those updates scans the workers table.
CREATE INDEX IF NOT EXISTS workers_session ON workers(worker_session_id);
