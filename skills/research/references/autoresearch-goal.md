---
description: Interactive measured-loop setup — collects the loop config, validates it, then runs it goal-driven
---

# Measured-loop goal wizard

Turn one request into a running, goal-driven measured loop: collect the config with the host decision
tool, validate it mechanically, set a goal, then run the loop in
[autoresearch-loop.md](autoresearch-loop.md). Read that file before starting the loop and follow
it exactly.

## 0. Parse first

If invocation text is empty, ask for every field in step 2. Otherwise extract what is present:
`Goal:`, `Scope:`, `Metric:` (with higher or lower), `Verify:`, `Guard:`, `Iterations:`, `Mode:`
(`goal-driven` or `one-shot`), `--evals`, and `--evals-interval N`. Treat leftover free text as
the Goal.

## 1. Preconditions (silent)

- `git rev-parse --git-dir` — if this is not a git repo, stop and tell the user the loop needs git.
- `git status --porcelain` — dirty tree: warn once and create a clean isolated worktree; never run
  in the main checkout.
- Scan for candidate answers: package.json scripts, Makefile, pyproject.toml, test, coverage, and
  bundle tooling. Use these as suggestion options.

## 2. Ask everything (ONE batched host decision call)

- **Goal** — what to improve; include the target number when there is one.
- **Scope** — files the loop may change (suggest 2–4 globs for this repo); everything else stays
  read-only.
- **Metric** — which number proves success, and which way is better.
- **Verify** — shell command that prints exactly one number (suggest the repo's own commands).
- **Guard** — optional command that must always pass: detected test command, detected build
  command, or none.
- **Iterations** — 10, 25, 50, or unlimited (default 25).
- **Mode** — "Goal-driven: keep going across turns until the metric is met (recommended)" or
  "One-shot: run now, stop after the iterations".

## 3. Validate (mechanical, before anything runs)

1. Scope resolves: `git ls-files <globs>` returns files. If not, ask for Scope once more.
2. Safety-screen Verify and Guard with the gate. Run it for every derived command, the first
   Verify, and every Guard:
   `bash ~/.agents/skills/research/scripts/orchestrate.sh screen-cmd "<verify-or-guard>"` returns `ok`.
   On `refuse`, stop and tell the user why. Never run an unscreened command.
3. Dry-run Verify once. It must print a single number. If not, show exactly what it printed, ask
   for a fixed command once, then stop if it still fails.
4. Show the assembled config as a short table. Verify and Guard files stay read-only; never edit
   checks to make a number pass.

## 4. Set the goal (goal-driven mode only)

Call `set_goal` with an objective containing, in order:

- the goal text,
- `Scope:` the whitelist,
- `Metric:` number and direction,
- `Verify:` the exact screened command,
- `Iterations:` the bound,
- "Never edit the verification command or its files."
- "Mark complete with `update_goal` (status complete) only when Verify prints the target and the TSV log shows it — cite the TSV path and the final Verify output as evidence. If the target is unreachable, close with status unmet and a concrete blocker."

Do not set budgets; the plugin's configured limits apply. If `set_goal` is refused because the
session is in Plan mode, stop and tell the user to switch to Build and re-run this request.

## 5. Run

Load the `research` skill (id `research`), read [autoresearch-loop.md](autoresearch-loop.md), and
run the loop: clean isolated worktree, baseline, then iterations — one focused change per
iteration, commit before verifying, keep or revert your own experiment only, TSV log. In
goal-driven mode the plugin auto-continues the session when it idles; keep working until the goal
closes. In one-shot mode, stop after the iterations, print the summary, and do not touch the goal
tools. Never push, publish, or deploy.

## Invariants

- Never push, publish, or deploy.
- Verify, Guard, and their artifacts are read-only.
- Stay inside Scope.
- Screen every derived command and every Verify and Guard; `refuse` stops.
- Bounded to 25 iterations by default; unlimited only when explicit.
- Revert only your own experiment on ties, worse results, or errors.
