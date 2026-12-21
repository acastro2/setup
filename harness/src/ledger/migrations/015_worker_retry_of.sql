ALTER TABLE workers ADD COLUMN retry_of_worker_id TEXT REFERENCES workers(id);
