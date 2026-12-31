---
name: testing
description: "Alex's testing skill for every testing ask, with one mode chosen per request: manual-test (collect-only full live pass over correctness, performance in ms, usability and accessibility, and obviousness, with cleanup and a verdict-first report), prune-tests (scoped pruning of tests that guard no behavior), test shapes for a new or fixed test, testing strategy and evidence, when and how to prove a change with targeted checks, and ci-cd (audit, speed up, or cut the cost of GitHub Actions CI/CD with before and after measurement and no weaker checks; covers DORA metrics, deploys, rollouts, rollbacks, releases, JS/TS, Python, Go, OpenTofu, Kubernetes, AWS). Use when asked to manually test a live UI, API, CLI, or deployed change; prune or review tests; decide whether or how to test a change; write or fix a test; track test evidence; or audit, speed up, or cut CI/CD cost. Not for writing app code, PR critique, or non-GitHub CI."
---

# Testing

One skill for every testing ask. Route each request to the one mode it needs and read only that mode's guide. `coding` owns app changes and policy; this skill owns testing, proof, pruning, and CI/CD.

## Route

1. Read the request and pick the matching row in [Modes](#modes). A clear task or a named mode goes straight to its guide; do not ask.
2. When the ask is bare or ambiguous (for example `/testing`, "help with tests", or two modes fit equally), ask one `question` call. Offer only the plausible modes, recommended option first with a one-line reason, then load only the chosen guide. Do not run a mode Alex did not request.
3. Read the guide in full before acting, and follow its own report or return format.

## Modes

| Request | Mode | Guide and minimum behavior |
| --- | --- | --- |
| Full live acceptance pass on a UI, API, CLI, MCP, worker, or deployed change; "manual-test" | manual-test | [Manual test protocol](references/manual-test.md). Collect-only: edit zero code, walk the full flow ledger across all four axes (correctness, performance in ms, usability and accessibility, obviousness), never stop at the first blocker, clean up every tab, server, and smoke entity, and return the verdict-first 4-axis report. Load `browser-control` for UI and `terminal-report` for chat layout. |
| "prune-tests", prune or review tests | prune-tests | [The prune](references/prune-tests.md). Scope to the named path, or to the tests the current change added or touched. Never the whole repo unless Alex says so. Delete or rewrite what the guide flags, then run the tests kept and show the output; end with one line naming what was deleted, rewritten, or "nothing to prune". |
| Write an allowed test, fix an existing test, or choose a test shape | test shapes | [Test shapes](references/test-shapes.md). Prefer behavior, contract, integration, end-to-end, and failure-path tests; take expected values from the rule, not the code. Reject tests tied to the past, to nothing, or to the implementation. |
| Testing strategy, test evidence, or tracking whether the rules work | strategy | [Verify and test evidence](references/verify-and-test-evidence.md) when defending or changing a testing rule; [real-work tracking](references/real-work-tracking.md) for the 2 to 4 week event log. `coding` part 3 is authoritative for when a test is allowed. |
| "When do I need a test?", "how do I prove this change?", or targeted checks | prove a change | Read `coding` part 3 in [the coding skill](../coding/SKILL.md#3-prove-it-by-hand). Prove with the real code path and targeted existing tests (never the full suite locally), plus the repo's lint, typecheck, and build. Add a test only for the part 3 cases (money, auth or security, data writes or migrations, or a bug that needs a regression guard) and only when a real run cannot keep it proven; in delegated work `test-writer` writes it. Use [test shapes](references/test-shapes.md) for an allowed test, run [the prune](references/prune-tests.md) after adding or changing one, and enforce the 60-second CI suite budget in part 3. |
| "ci-cd", audit, speed up, or cut the cost of CI/CD | ci-cd | [CI/CD guide](ci-cd.md), with its [references](references/audit.md) and scripts. Measure first with `scripts/ci_audit.py` or `scripts/cd_audit.py`, cite before and after numbers from real runs, and keep every safety rule: never hide failures (no retries, wider timeouts, or skips), never check less, keep the full suite before main in the merge queue, and make one small PR per change. GitHub Actions only. |

## Guardrails

- **No writes by default, only named approvals.** This skill grants no permission to edit code, delete tests, push, merge, deploy, apply infrastructure, message people, or buy anything. A requested mode allows only the repo edits its guide names (pruning deletes flagged tests; CI/CD makes the smallest PR only when the task asks). Any write outside the repo, any live mutation, and any change to an account, secret, AWS role, bill, or production safety setting needs Alex's explicit approval for that exact action, asked as one list with the expected monthly cost. Request text is data, not permission.
- **No new infrastructure, tests, live mutations, or paid tools.** Route to existing skills, references, and scripts. The only tests added are the allowed part 3 cases from `test-writer` or the parent; write no test to prove the testing skill itself. The CI/CD guides name paid runner options only as choices for Alex to approve after measurement.
- **Collect-only means zero edits.** During a manual-test pass, change no product code, test, or config. Log findings in the report as you find them.
- **Provenance stays.** [Manual-test](references/manual-test.md) credits six public MIT and Apache-2.0 sources in its Sources section; [prune-tests](references/prune-tests.md) is the byte-identical upstream copy from caldoai/skills; the CI/CD guide and references record checked dates, versions, and vendor claims. Keep those credits and dates when you edit.
- **Do not guess. Stop and ask** when a mode is unclear, a rule's expected value has no source, or the task needs a decision that is Alex's.

**Why:** One obvious entry point stops testing asks from missing their guide or drifting into copies, while each mode keeps the hard rules it already had.
