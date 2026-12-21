CREATE INDEX IF NOT EXISTS workers_retry_of ON workers(retry_of_worker_id);

CREATE VIEW IF NOT EXISTS worker_outcomes AS
SELECT
  w.id AS worker_id,
  w.parent_session_id,
  w.worker_session_id,
  w.worktree_id,
  wt.repo,
  wt.branch,
  w.model,
  w.complexity,
  w.task_kind,
  w.retry_of_worker_id,
  w.base_sha,
  w.cost_usd,
  w.duration_ms,
  w.tokens_json,
  w.finished_at,
  b.id AS bundle_id,
  b.head_sha,
  b.verdict,
  j.time AS verified_at
FROM workers w
LEFT JOIN worktrees wt ON wt.id = w.worktree_id
LEFT JOIN bundles b ON b.id = (
  SELECT b2.id
  FROM bundles b2
  WHERE b2.worker_id = w.id
  ORDER BY b2.id DESC
  LIMIT 1
)
LEFT JOIN journal j ON j.seq = b.journal_seq;
