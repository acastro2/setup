# Measured loop

Run a bounded modify → verify → keep/discard loop against one metric. Use the loop for "make this
number go up"; use goal mode for "finish this feature". The loop records a baseline and a measured
after for every change so a result is a number, not an opinion.

## Invariants

- Never push, publish, or deploy. Alex approves any publish.
- Work only in a clean, isolated git worktree, never in the main checkout. If the repo is dirty,
  warn once and create a worktree for the experiment. If this is not a git repo, stop.
- Bounded by default: 25 iterations. Override with `Iterations: N`; `Iterations: unlimited` is an
  explicit opt-in.
- Results go to `autoresearch/loop-{YYMMDD}-{HHMM}/` in the repo under test, never in this skill
  folder.
- Screen every derived command, and the first and every Verify and Guard command, before it runs:
  `bash ~/.agents/skills/research/scripts/orchestrate.sh screen-cmd "<command>"` must print `ok`.
  On `refuse`, stop and tell the user why. Never run an unscreened command.
- The Verify command, the Guard command, and their files are read-only. Never edit them to make a
  number pass.
- Revert only your own experiment commit with `git revert HEAD --no-edit` on a tie, a worse
  result, or an error. Never rewrite history and never revert work you did not make.

## Parse arguments

Extract from the request:

- `Goal:` what to improve.
- `Scope:` or `--scope` file globs the loop may change; everything else stays read-only.
- `Metric:` what to measure.
- `Direction:` `higher_is_better` (default) or `lower_is_better`.
- `Verify:` shell command that prints one number.
- `Guard:` optional safety command that must always pass.
- `Iterations:` or `--iterations` integer N (default 25); `unlimited` only when explicit.
- `--evals` mid-loop checkpoint every `floor(N / 3)` iterations (minimum 1; fixed 10 if unbounded),
  plus `evals-summary.md` at the end.
- `--evals-interval N` checkpoint frequency override.

## Setup when context is missing

If Goal, Scope, Metric, or Verify is missing, use one batched host decision call:

  Q1 (Goal): "What do you want to improve?"
  Q2 (Scope): "Which files?" — suggest globs from the project
  Q3 (Metric+Verify): "How to measure? Provide a shell command that outputs a number"
  Q4 (Guard): "Safety command that must always pass?" — test command, build command, or skip

If all are provided inline, skip setup and start.

## Preconditions

1. Confirm a git repo and create a clean isolated worktree for the experiment.
2. Warn once if the tree is dirty.
3. Check for stale lock files and a detached HEAD.
4. If Guard is set, screen it, then run it to establish the guard baseline.
5. Fail fast on a critical issue; warn on a non-critical one.

## Establish baseline (iteration 0)

1. Screen the Verify command, then run it and extract the numeric metric.
2. Create `autoresearch/loop-{YYMMDD}-{HHMM}/` before writing any TSV row.
3. Write the TSV header:
   `# metric_direction: {direction}\niteration\ttimestamp\tcommit\tmetric\tdelta\tguard\tguard-metric\tstatus\tdescription`
4. Append iteration 0 to the TSV:
   `0\t{timestamp}\t{commit}\t{metric}\t0.0\t{guard}\t-\tbaseline\tinitial state`

## Iteration loop

For each iteration from 1 to the bound (or unbounded only when opted in):

### Review

- Read the last 10–20 lines of the results TSV and `git log --oneline -20`.
- If the last iteration was kept, run `git diff HEAD~1` to see what improved the metric.
- Note what worked, what failed, and what is untried.

### Modify and commit

- Make ONE focused, atomic change inside Scope to improve the metric.
- Commit it with the `experiment: {description}` prefix and record the commit SHA.

### Verify and guard

- Screen and run Verify; extract the new metric and compute the delta.
- Screen and run Guard when configured. A guard failure discards the change regardless of metric.
- Re-check that every derived command was screened before it ran.

### Decide

- `keep`: metric improved in the correct direction and Guard passed.
- `discard`: metric tied or worsened; revert only this experiment commit.
- `crash`: Verify or Guard failed; revert only this experiment commit.
- `no-op`: no change made this iteration.
- `hook-blocked`: a git hook blocked the commit.
- `metric-error`: Verify output is not a valid number; revert only this experiment commit.

On any tie, worse result, or error, revert only your own experiment commit and continue within
the bound. On a `refuse`, stop the loop at once and tell the user why. Never edit checks, never
rewrite history, never push or deploy.

### Log and checkpoint

Append a TSV row: iteration, timestamp, commit (or `-`), metric, delta, guard status,
guard-metric, status, description. If `--evals` is set and the iteration is a multiple of the
interval, print the checkpoint line and analyze the TSV:

`--- Eval Checkpoint (iterations {X}-{Y}) ---`
`Metric: {start} → {end} ({delta}) | Kept: {n}/{total} | Trend: {up/flat/down}`
`{one-line recommendation}`
`---`

If three or more checkpoints are flat, recommend an early stop. At the loop end write the full
`evals-summary.md` in the output directory.

## Summary

After the bounded loop ends, ensure `results.tsv` holds every iteration including the baseline,
then print the total iterations, kept and discarded counts, starting metric → final metric,
improvement percent, and the three most effective changes. Stop.

## Files

- [orchestrate.sh](../scripts/orchestrate.sh) — the `screen-cmd` safety gate; one subcommand.
