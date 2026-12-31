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

Order (original plan): 1 first. It is the cheapest, it removes a third of the reds, and phases 2 and 3 cannot be measured while false reds dominate. Phase 5's queries already exist in this spec and are used to check each phase. The report job ships with phase 1.

## Not in scope

Model routing (fixed in `AGENTS.md` on 2026-12-14). A heavier spec process: contracts stay one screen.
