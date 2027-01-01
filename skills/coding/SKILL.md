---
name: coding
description: "Use for codebase discovery and change impact, even before any edit. Trace callers and dependencies, map what breaks across packages, or plan a migration. For broad discovery, read the shared swarm protocol before planning. A single lookup stays direct. Load before writing, changing or reviewing code (including UI, accessibility, Terraform and OpenTofu), opening a PR or editing its body. Part 3 governs adding, keeping and pruning tests. Use testing for evidence, writing for PR text and reviewer for critique. Public lookups go to research."
license: MIT
---

# Coding

How I code, from the first line to the PR. `AGENTS.md` and `CLAUDE.md` make every coding session load this file before it changes code or opens a PR. Follow the repo's own rules too. If they conflict with this file, stop and ask instead of guessing.

```mermaid
flowchart LR
  R[1. Read the code] --> S[2. Smallest change that holds]
  S --> P[3. Manual proof]
  P --> F[4. Finish: review, PR]
  D[5. By domain: Terraform, web UI] -.adds rules to.-> S
```

The rules apply to every language. A domain reference adds to them; it never overrides them.

## 1. Read first

- **Read the input and the code before you write.** The spec or ticket if there is one, `CONTEXT.md`, the ADRs in the area you change, the repo's `AGENTS.md`, and the code around the change.
- **Start a build from a spec only when I say so.** Planning and questions are fine before that. If the work is more than a small change and has no spec, say so and offer a short one.
- **Do not fix problems outside the slice.** Report them. If the slice is too big for one session, stop and say so.
- **Broad read-only discovery:** a request to cover many distinct areas (for example, every caller and convention for an API across 20 repos, or a large repo-wide map) uses the shared [read-only swarm protocol](../prompting/references/swarm.md): split read-only lanes by module, service, or caller group, then one `smart` synthesis. Discovery only: no worktree, no edits. Implementation keeps its worktree lanes, and the parent keeps `test-writer` and `verifier`. A narrow lookup (one function, one file) stays direct.

**Why:** a build from memory of the chat builds what you remember, not what I asked for. Scope creep is how a slice stops being demoable.

## 2. Make the smallest change that holds

- **List what the change must reach:** every caller, fixture, config entry and export. For a bug, fix the root cause once, in the shared code.
- **Take the first option that fully works:**
  1. Does it need to exist? Skip features nobody asked for, and name them in one line.
  2. Is it in this codebase already? Use it the way the code around it does.
  3. Does the standard library or the platform have it? Use it, unless the project has its own.
  4. Does an installed dependency do it? Use it. Never add a dependency for a few lines.
  5. Otherwise write the minimum code that works. One line, if a reader gets it at a glance.
- **Be lazy about the solution, never about the change.** Finish every part the reach list names. Code you move keeps its error handling and validation.
- **Never cut:** validation at trust boundaries, error handling that prevents data loss, security, accessibility, or anything I asked for.
- **Between options of the same size, take the one that is right on edge cases.** Deletion beats addition.
- **Mark a shortcut with a known limit:** `shortcut: <the limit>, <when to upgrade>`.
- **Comment only the why.** Never narrate what the code says.
- **Inject every dependency, even with one implementation and zero tests.** Wire real clients, clocks, randomness, configuration and I/O at the application entry point. Pass them in as arguments, functions or constructor parameters. A caller must be able to replace or mock each collaborator without editing the logic or patching globals. Use existing project conventions. Do not add a framework or wrap pure values just for injection.

**Why:** every line we add is a line we maintain. Ponytail measured these rules on 39 agentic tasks: 53% less code, 26% less cost, same hidden checks passed. That benchmark is the author's own.

Adapted from [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail/blob/ebd8654/skills/ponytail/SKILL.md) (MIT, `ebd8654`).

## 3. Prove it by hand

Every result reports its proof in a **MANUAL PROOF** block; a delegated worker returns the bounded proof bundle in [the worker contract](references/contract.md):

- **The command you ran and its real output.** Run the real code path: the CLI, the service, the script on real input. For UI, a screenshot from a browser. "It should work" is not proof.
- **What you skipped or did not check,** in one or two lines, and the risk I must know.
- **If you cannot run it,** mark it "not run", say why, and give the exact command and the output you expect. Never claim a run you did not see.
- **A change that touches a real environment is proven only in that environment.** IaC, IAM, network, security groups, ingress or nginx, auth, cookies, secrets, or a deploy: apply it to dev and run the user flow end to end through the real path. Paste that output in the PR as **Live proof (dev)**. A green `tofu plan`, unit tests, mocks or CI do not prove it. If you cannot reach dev, write "not run in dev" in the PR title and body, and say so in your reply.
- **Never wait more than 60 seconds for proof.** Do not sleep, poll in a loop, or watch CI or a deploy. Prove the change yourself with the fastest real check: one direct call, one targeted run. Start long work in the background and do other work meanwhile. When the proof itself takes over 60 seconds, make it faster (a narrower check, a cache, a shard) and say so in the PR.
- **Prove the outcome the user asked for, not the config.** "Dan can open Meter" is proven by Dan's own request in the logs or a live call that succeeds, not by reading that his user exists and a code line grants a role. Before you say "no change needed", look at the real failure first: the request, its log line, its status code.
- **Map every gate before the first release step.** List each step from code to the user outcome: merge, each apply gate, tag, each deploy gate, the roll, the check. Send the approvals I must give together, and start the next step the moment one finishes. Never discover the next gate after the last one passed.
- **When a live run fails, find every blocker before you fix one.** Keep going down the flow to the end: read each next hop, run the AWS IAM policy simulator for every action the flow calls, and check AWS limits (10 tags per resource, description characters, rule priorities, body sizes). Then ship one fix PR for all of them, and prove it with the same full run. Never ship one PR per blocker.
- **For full live acceptance passes (UI, API, CLI, or post-deploy Dev/Prod), follow [the manual test protocol](../testing/references/manual-test.md).** It enforces collect-only discovery across correctness, performance in ms, usability/a11y, and obviousness, with cleanup and a verdict-first report.

Tests:

- **Prove the change by real execution first.** Run the real code path and show it works. Then show nothing else broke: run the existing tests the change touches, and the lint, typecheck and build the repo has. A throwaway script, a spike, a config value or a rename needs only the run.
- **Run only the existing tests the change touches. Never the full suite locally.** Name the files or filter by test name. CI runs the full suite: on a PR, read its result and report it.
- **Add or keep an automated test only if you can show all three:**
  1. **A concrete, meaningful failure.** Name the failure a user or operator would hit and the wrong result.
  2. **Why competent reasoning and ordinary direct validation miss it.** A careful reading, the real code path, or a targeted run must not already settle it.
  3. **An independent expected result or source, not the implementation.** The expected value comes from the spec or the rule, not the code. A test that repeats the code's logic confirms the same mistake and fails on safe refactors.

  Risk categories, bug fixes, coverage targets and TDD do not qualify or disqualify a test. A single export can miss corruption where buffers split a multibyte character. Checking every split against an independent UTF-8 conformance fixture adds value. Copying a pricing formula into its test does not: both can make the same mistake.

- **Decide without asking me.** Use `testing` to reason, check manually or assess [test shapes](../testing/references/test-shapes.md). If a check fails or the expected result has no independent source, skip the proposed test. In an authorized prune, remove or rewrite only passing tests that fail this rule. Report gaps outside scope. A review authorizes no edits.
- **The full test suite of any repository must finish in under 60 seconds of CI wall clock,** shards included. Read the time from the last CI run before you add a test. If the suite takes 60 seconds or more, add no test: report it as a Blocker with the measured time, and propose the fix (prune, isolate, or shard; use the `testing` skill's [CI/CD guide](../testing/ci-cd.md) only when editing CI workflows). Do not delete tests yourself to get under the budget.
- **When an existing test fails, check the code first.** Change an expectation only if the rule changed. Cite that rule. Otherwise report an unexplained failure; a builder returns `blocked`. Never delete, skip, weaken or alter a failing test to get green. Never special-case a test's input.
- **Use an independent writer only for test edits.** Builders can run tests, never edit them. Give the writer the objective, rule and public entry point, not the builder's solution. Show each new or rewritten test fail on the base or a deliberately broken rule and pass on fixed code. No test-first requirement or approval of the test boundary. Follow [the worker contract](references/contract.md) for `TESTS-CHANGED:` and verification.

**Why:** a run is a signal the agent did not write itself. In one week (2026-11-27 to 12-03) product repos needed 72 fix PRs after changes shipped as working: 39 were real-environment facts that plans and mocks cannot see (IAM, security groups, AWS limits), 11 were mocks that skipped the real path, and one dev flow took 17 fix PRs, one blocker each. A suite over 60 seconds stops being run, so every test added to it is a cost nobody checks. A test derived from the agent's own code holds the same reading of the task as the code, so it confirms the error. Evidence (read only when defending or changing a rule in part 3): [verify and test evidence](../testing/references/verify-and-test-evidence.md).

## 4. Finish

- **For tests added or touched,** have the independent writer apply part 3 before [the prune checklist](../testing/references/prune-tests.md). A surviving mutation alone is not grounds for removal. Examples do not authorize production code changes. Rerun affected checks and report what the writer deleted or rewrote, or "nothing to prune".
- **For a big or risky change, have a fresh context review the diff.** Big or risky: more than one file, more than about 20 changed lines, or auth, money, data, infrastructure or security. Give a subagent the spec and the diff, not this conversation, and have it load `reviewer`. Without subagents, load `reviewer` yourself.
- **For a smaller change, write one line each for spec, standards and production risk.** Skip the review for a throwaway script, a config value or a rename.
- **Check the diff for test cheating:** an edited or deleted existing test without a named changed rule or authorized prune, a new skip, or code that special-cases a test's input.
- **Fix every Blocker and Should-fix you can.** Bring the rest to me through the host decision tool bound in the global asking rule; a cancelled or failed question is not consent to a choice.
- **Before you write any PR body, read [the PR description standards](../writing/references/pr-description.md) in full, in this session, every time.** This applies to `gh pr create` and to `gh pr edit --body*`, for root sessions and workers alike, and whether or not you use a structured `--body-file`. A summary of it, your memory of it, or this line is not a read. The `pr-body` harness gate admits a structured `--body-file` or a legacy session path signal, but that allow is not proof of reading: never infer a read from an allow. Then follow the standards end to end: gather the facts, use [the template](../writing/references/pr-description-template.md) and [the diagram patterns](../diagrams/references/pr-description-diagrams.md), write the body to a file, post it with `--body-file`, and run the render check it gives.
- **Docs ship with the code, in the same PR.** Never open a PR that only holds docs, ADRs, or Canon files ahead of code unless I ask or there is no code (a typo, a dead link). Write the ADR, the Canon change, and the doc update while you build, and put them in the PR with the code they describe. Follow [the docs standards](../writing/references/docs.md).
- **The testing references above live in the `testing` skill.** You can read and use them directly; `/testing` is the entry point for reasoning from evidence, manual-test, prune-tests, test shapes, proof, and CI/CD. `coding` part 3 stays the only rule for adding, keeping and pruning tests.

**Why:** a finding I make after you report done costs a whole extra round. A reviewer that saw only the spec caught more seeded faults than the builder's own check ([arXiv 2610.28667](https://arxiv.org/abs/2610.28667)). A reader must understand a PR before the diff, and a body from memory gets a number wrong. From 2026-11-13 to 12-04, 26 of 48 sessions that opened a PR never read the standards, and 11 of the 13 worker PRs were among them.

## 5. By domain

Load **only** the reference row that matches your current step, right before you start that step. Do not glob `references/` or read other rows ahead of time. A matched row is not optional; tasks outside these rows need only parts 1 to 4. Do not read the testing evidence references, `reviewer`, or the [CI/CD guide](../testing/ci-cd.md) unless you are defending or changing a rule in part 3, executing a diff review, or editing CI workflows.

| Current step | You must read |
| --- | --- |
| Writing or changing Terraform or OpenTofu code, its tooling, or its CI | [Terraform and OpenTofu standards](references/terraform-opentofu.md) |
| Writing or reviewing Web UI code: HTML, CSS, components, pages, forms | [Web interface standards](references/web-interface.md) |
| Choosing or reviewing the look of a UI, deck, chart, or illustration | [Visual design](../visual-design/SKILL.md) |
| Opening a PR, writing its body, or changing its body | [PR description standards](../writing/references/pr-description.md), with its [template](../writing/references/pr-description-template.md) and [diagram patterns](../diagrams/references/pr-description-diagrams.md) |
| Designing, judging, or writing a test, or fixing an existing one | [Test shapes](../testing/references/test-shapes.md) |
| Finishing a change that added or changed tests | [The prune](../testing/references/prune-tests.md) |
| Running a full manual test pass on a live UI, API, CLI, or deploy | [Manual test protocol](../testing/references/manual-test.md) |
| Defending or changing a rule in part 3 | [Verify and test evidence](../testing/references/verify-and-test-evidence.md), [real-work tracking](../testing/references/real-work-tracking.md) |
| Writing or updating repo docs (README, specs, ADRs, runbooks, references) | [Docs standards](../writing/references/docs.md) |

Load only the other applicable skill the work also needs, once: [writing](../writing/SKILL.md) for shared words and UI copy (never private replies), [diagrams](../diagrams/SKILL.md) for relationships, docs, and flows, and [visual-design](../visual-design/SKILL.md) for looks with product identity first. Do not load back a skill that sent the work here, do not loop, and skip these for backend design with no writing or visual need.
