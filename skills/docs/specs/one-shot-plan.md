# One-shot plan: stop the build, verify, rework loop

Status: proposed 2026-12-15. Owner: Alex. Each phase is one objective, shipped and measured before the next.

## Why

Agents loop instead of finishing. The ledger (last 14 days, 1,290 coding workers, `sqlite3 -readonly -safe ~/.local/state/harness/ledger.db`) shows it:

| Metric | Baseline |
|---|---|
| First verify green | 45.7% (Hydrogen 59.0%, Neon 44.2%, DeepSeek 24.0%) |
| Red verdicts that failed only on the verify environment | 658 of 2,045 (32.2%) |
| Time per task, 1 / 2 / 3 / 4 verify rounds | 11.9 / 46.1 / 142.7 / 209.8 min |
| Cost per task, 1 / 2 / 3 / 4 rounds | USD 1.44 / 2.09 / 3.14 / 4.03 |
| `stop.sendback` denies | 5,235 (about 370 a day) |
| `verifier.spawned` per wrapped session | 9.1 average, 46 max |
| `wrap_up` refusals | 235 |

```mermaid
flowchart LR
  B[builder: its own run is green] --> V[verify reruns in fresh /tmp copy]
  V -->|no node_modules, .venv, vite, boto3, hubctl| R[false RED]
  R --> S[driver sends back] --> B
  V -->|real green| X[verifier]
  X -->|edge case the contract never named| S
  S -->|stop-finish keeps pushing| B
```

Each extra round roughly triples the time. The loop has three sources, in order of cost: false reds from verify, contracts that leave edge cases to guess, and stop rules that push instead of stop.

## What others found

- **Verify needs a provisioned environment, not just a clean checkout.** Codex, Jules and SWE-bench all install dependencies at setup and run acceptance against the exact candidate. A missing tool is an infrastructure error, never a rejected patch. ([Codex](https://openai.com/index/introducing-codex/), [Jules](https://jules.google/docs/changelog/2025-08-05/), [SWE-bench harness](https://github.com/SWE-bench/SWE-bench/blob/main/docs/reference/harness.md))
- **Freeze a small, testable contract before the first edit.** Spec-first with numbered acceptance criteria and invariants removed rework turns in a controlled run (2 to 0 rework turns, 19/20 to 20/20 hidden tests, -33% input tokens). ([E08 spec-first experiment](https://tappers.hashnode.dev/e08-spec-first-sdd), [GitHub Spec Kit](https://blog.github.com/ai-and-ml/generative-ai/spec-driven-development-with-ai-get-started-with-a-new-open-source-toolkit/)) A reviewer finding an unspecified edge case is a requirements change, not a builder failure.
- **Keep it small.** A heavy spec workflow cost 3.7x more for the same acceptance, and a vague ticket spent its whole budget on documents (0 of 8 tasks reached code). ([agentic-sdd-flow numbers](https://medium.com/@kapecart91/my-own-workflow-for-claude-code-spec-tdd-verified-review-findings-541eb663ddd4))
- **Give the verifier a narrow veto.** Block only on an agreed acceptance item or a high-severity regression, with a repro. Everything else goes to the backlog. Repair returns diminish: the first 3 to 4 repairs give most of the gain. ([Spec Kit converge](https://github.com/github/spec-kit/blob/main/docs/reference/agentic-sdd.md), [arXiv 2607.05197](https://arxiv.org/html/2607.05197), [ReVeal](https://arxiv.org/html/2506.11442v2))
- **Verify a finding before you fix it.** A false finding costs a whole round. One workflow checks every serious finding as "real or noise" before it reaches the fix loop, and stops after 5 rounds. ([agentic-sdd-flow](https://medium.com/@kapecart91/my-own-workflow-for-claude-code-spec-tdd-verified-review-findings-541eb663ddd4))
- **Stopping is a scheduler decision, not a prompt.** Green with evidence means stop. An actionable red with budget left gets one targeted repair. A repeated identical failure or an empty budget hands off. ([Anthropic long-running harnesses](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents), [Claude Code hooks](https://code.claude.com/docs/en/hooks-guide)) A sharp stop condition was 31% faster than "fix it until it works". ([47-run test](https://www.thedeepfeed.ai/posts/2026-06-08-loop-engineering-terminology-treadmill/))
- **Cap budgets outside the model.** A turn cap at the 75th percentile of past runs cut cost 24–68% with minimal solve-rate loss. Extensions granted only on progress cut another 12–24%. ([arXiv 2510.16786](https://arxiv.org/abs/2510.16786))
- **Fewer test runs inside the builder loop.** Prohibiting execution during repair changed success by 1.25 points (not significant) and saved 56–62% tokens. ([arXiv 2606.26978](https://arxiv.org/html/2606.26978)) The same DeepSeek model went from about 20 min to about 3 min per change with five prompt constraints. Two of them were "verify only what the change touches" and "ship once done". ([@M_NU11](https://x.com/M_NU11/status/2111528306189193576), a lead, not a measured study)
- **Fix the factory, not the PR.** One builder cut PR rework from 70% to 22% by updating the factory prompts after each review finding, instead of hand-fixing in chat. ([@skrasnoy](https://x.com/skrasnoy), a lead)
- **Measure first-pass and final-pass separately**, plus p50/p90 time to green and cost per merged PR. ([SWE-Search](https://doi.org/10.48550/arxiv.2410.20285), [METR](https://metr.org/blog/2025-07-10-early-2025-ai-experienced-os-dev-study/))

## Plan

| Phase | Change | Done when (measured on the ledger, 7 days after apply) |
|---|---|---|
| 1. Honest verify | Verify reuses the worker worktree's provisioned dependencies (`node_modules`, `.venv`, tool `PATH`) against the exact head commit, and fixes the "recorded base is not in this repo" case. A missing tool, module or path yields a new verdict `infra`. It is never sent back as a code defect. | `infra`-only reds ≤ 3% of verdicts (from 32%). First-verify green ≥ 58% (from 45.7%). A replay of the last 14 days' red bundles, with the new verify, turns the 658 env-only reds non-red. |
| 2. Frozen contract | The worker contract carries numbered criteria (`AC-1`, `AC-2`...), the invariants, the edge cases and the exclusions. The verifier may block only on an `AC-n` or a high-severity regression, with a repro. Other findings go to `Later:`. Changes `AGENTS.md`, `coding`, `verifier.md` and `spawn-acceptance` (the contract must have `AC-`). | First-verify green ≥ 70%. Rounds to green p90 ≤ 2. Verifier FAILs that cite no `AC-n` = 0. |
| 3. Stop as scheduler | `stop-finish` stops pushing once the objective is shipped, or is waiting on a named blocker. A repair loop stops after 3 rounds or 2 identical failures, and hands to Alex with the evidence. | `stop.sendback` ≤ 100 a day (from 370). Tasks with more than 3 rounds = 0 (from 55). |
| 4. Budgets | Per-role caps from our own p75 run time (builder, verifier, scout), with a warning and a checkpoint before the cap. The orchestrator extends only on a named blocker plus progress. Builds on `worker-runtime` (#85). | p90 worker time −40%. No drop in ever-green rate. |
| 5. Scoreboard | The weekly `gate-report` adds first-verify green, infra-red rate, rounds to green p50/p90, assignment to done p50/p90, cost per merged PR, and verifier FAILs by reason. | The report shows all baseline rows above, so each phase's effect is visible. |

Target correction for phase 3 (2026-12-15): the target is `stop-finish` send-backs ≤ 100 a day. `stop-proof` and `stop-links` are real gates and stay as they are; together they add about 85 a day.

## Shipped together (phases 1-3, 2026-12-15)

Alex chose to run phases 1 to 3 in parallel, as three lanes, each checked by its own verifier (all PASS).

| Phase | Measured before apply |
|---|---|
| 1 Honest verify | Replay of 1,966 real red bundles (14 days): 601 become `infra`. 10 random `infra` samples are all missing tools. 10 random still-red samples are all real failures. `infra` is never green: every verdict comparison in `harness/src` was checked. |
| 2 Frozen contract | `general` spawns with no `AC-n` line are denied. `parseAcceptance` now reads `cmd -> expected` as `cmd`: the old parse ran `->` as a shell redirect and caused a false red during this very change. |
| 3 Stop as scheduler | Replay of 7 days of real stops: `stop-finish` 1,931 → 622 (−68%, about 89 a day). `stop-proof` and `stop-links` unchanged. New rule `round-cap` denies a 4th repair round. |

Check again 7 days after apply with the baseline queries above, and record the result here.

## 7-day measurement (2026-12-15 03:18 to 2026-12-22 15:01 UTC)

Measured 7.49 days after harness apply `5d594c28` (`applied_at` 2026-12-15 03:18:09 UTC) using `sqlite3 -readonly -safe ~/.local/state/harness/ledger.db` (2,143 bundles total; 330 workers with first bundle in window, 414 worker bundles).

| Metric | Baseline (14d pre) | 7d after apply | Target | Status |
|---|---|---|---|---|
| First-verify green (overall) | 45.7% | 45.2% (149 / 330) | ≥ 58% (P1) / ≥ 70% (P2) | Missed |
| First-verify green (per model) | Hydrogen 59.0%, Neon 44.2%, DeepSeek 24.0% | DeepSeek 70.3% (64/91), Neon#Medium 37.7% (60/159), Hydrogen 37.7% (23/61), Helium 11.8% (2/17), Neon#High 0% (0/1), Haiku 0% (0/1) | ≥ 58% / ≥ 70% | Missed (DeepSeek hit) |
| Verdict share: `infra` vs `red` (all bundles, n = 2,143) | 32.2% env-only reds (658 / 2,045) | `green` 67.6% (1,448), `partial` 14.8% (317), `red` 14.0% (301), `infra` 3.6% (77); 25 of 301 reds still have env-error strings (1.2% of all) | `infra`-only ≤ 3% | Missed (3.6%; 10.4% on worker-only bundles, 43 / 414) |
| Rounds to green p50 / p90 | — | p50 = 1, p90 = 1 (n = 154 ever-green: 149 in 1 round, 5 in 2 rounds) | p90 ≤ 2 | Hit |
| Time per task, 1 / 2 / 3 / 4+ rounds | 11.9 / 46.1 / 142.7 / 209.8 min | 7.6 / 25.6 / 31.6 / 143.1 min (n = 275 / 35 / 13 / 7) | Improve (P4: p90 −40%) | Improved |
| Cost per task, 1 / 2 / 3 / 4+ rounds | USD 1.44 / 2.09 / 3.14 / 4.03 | USD 0.75 / 1.78 / 2.93 / 6.21 | — | Improved (1–3 rounds) |
| `stop.sendback` per day by rule | ~370 / day total | 163.5 / day total (1,224): `stop-finish` 128.6 / day (963), `stop-proof` 18.0 / day (135), `stop-links` 16.8 / day (126) | `stop-finish` ≤ 100 / day | Missed |
| `round-cap` denies | 0 (new rule) | 6 denies (4 sessions), 3 `OVERRIDE-ROUND-CAP` allows (2 sessions) | Active | Active |
| Tasks with > 3 rounds | 55 | 7 workers > 3 total bundles (4 with 4 `red` fail rounds, all Neon#Medium; 1 `green`×2/`partial`×2; 1 `green`×4; 1 `infra`×4); 7 of 193 worktrees > 3 total (3 with > 3 fail) | 0 | Missed |

### Why each missed target missed and next step

- **First-verify green (45.2% vs ≥ 58%/70%):** DeepSeek jumped to 70.3%, but Neon#Medium (37.7%), Hydrogen (37.7%), and Helium (11.8%, 13/17 red) dragged the average down; first-verify non-greens are 37.9% `red`, 9.7% `infra`, 7.3% `partial`. Next: audit why Helium/Neon acceptance commands fail on first verify (dirty worktree `clean:false` and missing temp scripts like `/tmp/opencode/.../parity.sh` show up in recent reds) and tighten pre-verify self-check or contract commands.
- **`infra` share (3.6% all / 10.4% worker vs ≤ 3%):** Top `infra` causes are missing `yaml` (19), `-m` parse artifact (9), and `.venv/bin/ruff,.venv/bin/python` (5), plus 25 `red` bundles still matching env-error strings. Next: install `PyYAML` on the host, fix `-m` in `classifyInfra`, and ensure worker worktrees provision `.venv` before verify.
- **`stop-finish` send-backs (128.6/day vs ≤ 100/day):** 633 of 963 `stop-finish` fires (65.7%) are `goal_gap` ("Unblocked work from the user request..."), followed by 135 `wrap_up` reminders and 102 "said what you will do next". Next: sample 20 `goal_gap` send-backs and tighten the `goal_gap` trigger so completed replies or blocked handoffs do not trip it.
- **Tasks with > 3 rounds (7 total / 4 fail-only vs 0):** The 4 `red,red,red,red` workers reached round 4 via `OVERRIDE-ROUND-CAP` (3 allows) or nudges before cap, and 1 worker looped 4× on `infra`. Next: require Alex approval (or drop `OVERRIDE-ROUND-CAP` self-override) and stop retrying unchanged `infra` verdicts.

Order (original plan): 1 first. It is the cheapest, it removes a third of the reds, and phases 2 and 3 cannot be measured while false reds dominate. Phase 5's queries already exist in this spec and are used to check each phase. The report job ships with phase 1.

## Not in scope

Model routing (fixed in `AGENTS.md` on 2026-12-14). A heavier spec process: contracts stay one screen.
