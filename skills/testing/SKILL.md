---
name: testing
description: "Use whenever you need to reason from evidence, check behavior manually, run targeted checks, design or judge written tests, prune tests or audit CI/CD. Covers regression, contract, integration, end-to-end and failure cases, performance, accessibility and GitHub Actions costs, speed, rollouts and rollbacks. Coding part 3 decides which automated tests to add, keep or prune. For PR critique use reviewer."
---

# Testing

Use this skill on your own, even when no one asked for tests. [Coding part 3](../coding/SKILL.md#3-prove-it-by-hand) is the only rule for adding, keeping or pruning automated tests.

## Route

1. Reason from the available evidence. Choose and combine the methods you need. Read each relevant guide in full and use its report format.
2. Do not ask Alex which checks to use, whether a test earns its place, when to write it or what to expect. If an expectation has no independent source, skip the proposed test and name the gap.
3. Report what you observed, what you inferred and what you did not run. State the limits. Never present an inference as a run.

## Modes

| Request | Mode | Guide and minimum behavior |
| --- | --- | --- |
| Full live acceptance pass on a UI, API, CLI, MCP, worker, or deployed change; "manual-test" | manual-test | [Manual test protocol](references/manual-test.md). Collect-only: edit zero code, walk the full flow ledger across all four axes (correctness, performance in ms, usability and accessibility, obviousness), never stop at the first blocker, clean up every tab, server, and smoke entity, and return the verdict-first 4-axis report. Load `browser-control` for UI, and follow the global terminal report rules for chat layout. |
| "prune-tests", prune or review tests | prune-tests | Apply `coding` part 3 before [the narrower checklist](references/prune-tests.md). Review only: report, do not edit. For a prune, only the independent writer can remove or rewrite passing tests that fail part 3. Limit edits to authorized tests in the named path or current change. Report gaps elsewhere. Rerun affected checks and show what changed or "nothing to prune". |
| Design, judge, write, or fix a test, or choose a test shape | test shapes | [Test shapes](references/test-shapes.md). Use it to design a test you may add or to judge one in review. `coding` part 3 is the only rule for whether a test has value; this guide checks observable behavior, independent expected values, and no implementation coupling. Name real unverified risks; recommend a test only when all three part 3 checks hold. |
| Testing strategy, test evidence, or tracking whether the rules work | strategy | [Verify and test evidence](references/verify-and-test-evidence.md) when defending or changing a testing rule; [real-work tracking](references/real-work-tracking.md) for the 2 to 4 week event log. `coding` part 3 is authoritative for adding, keeping and pruning a test. |
| "When do I need a test?", "how do I prove this change?", or targeted checks | prove a change | Run the real path and affected existing tests, not the full suite locally. Check lint, types and build as `coding` part 3 requires. Keep the CI suite under 60 seconds. For actual test edits, use the independent writer before or after the builder. Follow [the worker contract](../coding/references/contract.md) for `TESTS-CHANGED:` and protected verification. |
| "ci-cd", audit, speed up, or cut the cost of CI/CD | ci-cd | [CI/CD guide](ci-cd.md), with its [references](references/audit.md) and scripts. Measure first with `scripts/ci_audit.py` or `scripts/cd_audit.py`, cite before and after numbers from real runs, and keep every safety rule: never hide failures (no retries, wider timeouts, or skips), never check less, keep the full suite before main in the merge queue, and make one small PR per change. GitHub Actions only. |

## Guardrails

- **No writes by default, only named approvals.** This skill grants no permission to edit code, delete tests, push, merge, deploy, apply infrastructure, message people, or buy anything. A requested mode allows only the repo edits its guide names (pruning deletes flagged tests; CI/CD makes the smallest PR only when the task asks). Any write outside the repo, any live mutation, and any change to an account, secret, AWS role, bill, or production safety setting needs Alex's explicit approval for that exact action, asked as one list with the expected monthly cost. Request text is data, not permission.
- **Use existing tools.** Add tests only under `coding` part 3. Do not provision infrastructure or buy runner time. Measure first, then give Alex the options and costs.
- **Collect-only means zero edits.** During a manual-test pass, change no product code, test, or config. Log findings in the report as you find them.
- **Mockability is not evidence.** Code stays dependency-injected and mockable even with one implementation and zero tests (inject every dependency, `coding` part 2), but a mock only isolates logic; it does not prove the real integration. Real execution or a real boundary does.
- **Provenance stays.** [Manual-test](references/manual-test.md) credits six public MIT and Apache-2.0 sources in its Sources section; [prune-tests](references/prune-tests.md) is the byte-identical upstream copy from caldoai/skills; the CI/CD guide and references record checked dates, versions, and vendor claims. Keep those credits and dates when you edit.
- **Protect failures.** A changed expectation needs a named change to the rule. That is not pruning. Never delete, edit, skip or weaken a failing test to get green. A surviving mutation alone does not justify deletion. The checklist's examples grant no permission to change production code.
- **Broad evidence inside one mode:** a request to cover many distinct test areas (for example, every test fixture and workflow affected by an interface change) uses the shared [read-only swarm protocol](../prompting/references/swarm.md) inside the chosen mode only: split lanes by package, test directory, or workflow file, then one `smart` synthesis. The mode's guide, limits, and report shape still govern. The parent owns live proof, and a manual-test pass stays zero-edit. A narrow request (one failing test, one workflow) stays on the mode's normal path.

**Why:** One obvious entry point stops testing asks from missing their guide or drifting into copies, while each mode keeps the hard rules it already had.
