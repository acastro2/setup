---
name: coding
description: "Alex's coding standards: read the code first, make the smallest change that holds, prove it by running it, avoid tests and prove the change by validation, add a test only when strictly necessary, review your own diff, run full live manual test passes, and write every PR description. References for Terraform and OpenTofu, web UI, and manual testing. Use before you write, change, or review code, including UI and accessibility reviews, when asked to manually test a live UI, API, CLI, or deploy end to end, and before you open a PR or change its body, or when asked to write or rewrite a PR description. Not for critiquing a PR: that is reviewer."
license: MIT
---

# Coding

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call
carries the whole round. The recommended option goes first, and its description carries the
why. Do not add a "type your own answer" option: the tool adds it. A decision with one
plausible answer is not a question, so decide it and say why. Where this skill defines its
own review or answer format, that format wins. If the host has no question tool, use
`❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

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
- **Put a seam only where the real dependency is outside the process or non-deterministic** (clock, network, filesystem, database, subprocess). Inject a dependency only when you need a second implementation. Construct everything else directly.

**Why:** every line we add is a line we maintain. Ponytail measured these rules on 39 agentic tasks: 53% less code, 26% less cost, same hidden checks passed. That benchmark is the author's own.

Adapted from [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail/blob/ebd8654/skills/ponytail/SKILL.md) (MIT, `ebd8654`).

## 3. Prove it by hand

Every result ends with a **MANUAL PROOF** block:

- **The command you ran and its real output.** Run the real code path: the CLI, the service, the script on real input. For UI, a screenshot from a browser. "It should work" is not proof.
- **What you skipped or did not check,** in one or two lines, and the risk I must know.
- **If you cannot run it,** mark it "not run", say why, and give the exact command and the output you expect. Never claim a run you did not see.
- **A change that touches a real environment is proven only in that environment.** IaC, IAM, network, security groups, ingress or nginx, auth, cookies, secrets, or a deploy: apply it to dev and run the user flow end to end through the real path. Paste that output in the PR as **Live proof (dev)**. A green `tofu plan`, unit tests, mocks or CI do not prove it. If you cannot reach dev, write "not run in dev" in the PR title and body, and say so in your reply.
- **Never wait more than 60 seconds for proof.** Do not sleep, poll in a loop, or watch CI or a deploy. Prove the change yourself with the fastest real check: one direct call, one targeted run. Start long work in the background and do other work meanwhile. When the proof itself takes over 60 seconds, make it faster (a narrower check, a cache, a shard) and say so in the PR.
- **Prove the outcome the user asked for, not the config.** "Dan can open Meter" is proven by Dan's own request in the logs or a live call that succeeds, not by reading that his user exists and a code line grants a role. Before you say "no change needed", look at the real failure first: the request, its log line, its status code.
- **Map every gate before the first release step.** List each step from code to the user outcome: merge, each apply gate, tag, each deploy gate, the roll, the check. Send the approvals I must give together, and start the next step the moment one finishes. Never discover the next gate after the last one passed.
- **When a live run fails, find every blocker before you fix one.** Keep going down the flow to the end: read each next hop, run the AWS IAM policy simulator for every action the flow calls, and check AWS limits (10 tags per resource, description characters, rule priorities, body sizes). Then ship one fix PR for all of them, and prove it with the same full run. Never ship one PR per blocker.
- **For full live acceptance passes (UI, API, CLI, or post-deploy Dev/Prod), follow [the manual test protocol](references/manual-test.md).** It enforces collect-only discovery across correctness, performance in ms, usability/a11y, and obviousness, with cleanup and a verdict-first report.

Tests:

- **Avoid tests. Prove the change by validation.** Run the real code path and show it works. Then show nothing else broke: run the existing tests the change touches, and the lint, typecheck and build the repo has. A throwaway script, a spike, a config value or a rename needs only the run.
- **Run only the existing tests the change touches. Never the full suite locally.** Name the files or filter by test name. CI runs the full suite: on a PR, read its result and report it.
- **Add a new test only when it is strictly necessary.** That is: the change touches money, auth or security, data writes or migrations, or it fixes a bug that needs a regression guard, and a run of the real code cannot prove the behavior or keep it proven. Nothing else gets a test: not other logic, not a helper, not coverage, not a snapshot of what the code does now. Take the expected values from the rule, not from the code. Read [test shapes](references/test-shapes.md) only when you write an allowed test or fix an existing one.
- **The full test suite of any repository must finish in under 60 seconds of CI wall clock,** shards included. Read the time from the last CI run before you add a test. If the suite takes 60 seconds or more, add no test: report it as a Blocker with the measured time, and propose the fix (prune, isolate, or shard; load `improve-cicd` only when editing CI workflows). Do not delete tests yourself to get under the budget.
- **When an existing test fails, the code is wrong until you show otherwise.** Change a test only when you can name the rule that changed and I agreed. If it looks wrong, stop and flag it; in delegated work return `blocked`. Never delete, skip or weaken a test to get green, and never special-case a test's input.
- **In delegated work,** the orchestrator writes any allowed test and agrees its seam with me. The worker writes no other test. Write every coding worker prompt to [the frozen one-screen contract](references/contract.md).

**Why:** a run is a signal the agent did not write itself. In one week (2026-11-27 to 12-03) product repos needed 72 fix PRs after changes shipped as working: 39 were real-environment facts that plans and mocks cannot see (IAM, security groups, AWS limits), 11 were mocks that skipped the real path, and one dev flow took 17 fix PRs, one blocker each. A suite over 60 seconds stops being run, so every test added to it is a cost nobody checks. A test derived from the agent's own code holds the same reading of the task as the code, so it confirms the error. Evidence (read only when defending or changing a rule in part 3): [verify and test evidence](references/verify-and-test-evidence.md).

## 4. Finish

- **If you added or changed tests, run [the prune](references/prune-tests.md) on them** and delete what it flags. Scope it to the change, never the whole repo. Say in one line: deleted, rewritten, or "nothing to prune".
- **For a big or risky change, have a fresh context review the diff.** Big or risky: more than one file, more than about 20 changed lines, or auth, money, data, infrastructure or security. Give a subagent the spec and the diff, not this conversation, and have it load `reviewer`. Without subagents, load `reviewer` yourself.
- **For a smaller change, write one line each for spec, standards and production risk.** Skip the review for a throwaway script, a config value or a rename.
- **Check the diff for test cheating:** an edited or deleted existing test, a new skip, or code that special-cases a test's input.
- **Fix every Blocker and Should-fix you can.** Bring the rest to me through the `question` tool.
- **Before you write any PR body, read [the PR description standards](references/pr-description.md) in full, in this session.** This applies to `gh pr create` and to `gh pr edit --body*`, for root sessions and workers alike. A summary of it, your memory of it, or this line is not a read. Then follow it end to end: gather the facts, use [the template](references/pr-description-template.md) and [the diagram patterns](references/pr-description-diagrams.md), write the body to a file, post it with `--body-file`, and run the render check it gives. The harness denies `gh pr create` and `gh pr edit --body*` until the file was read (rule `pr-body`).
- **The `pr-description`, `prune-tests`, and `manual-test` skills are manual-only.** Only Alex can call them. You cannot load them, so read the reference files above directly.

**Why:** a finding I make after you report done costs a whole extra round. A reviewer that saw only the spec caught more seeded faults than the builder's own check ([arXiv 2610.28667](https://arxiv.org/abs/2610.28667)). A reader must understand a PR before the diff, and a body from memory gets a number wrong. From 2026-11-13 to 12-04, 26 of 48 sessions that opened a PR never read the standards, and 11 of the 13 worker PRs were among them.

## 5. By domain

Load **only** the reference row that matches your current step, right before you start that step. Do not glob `references/` or read other rows ahead of time. A matched row is not optional; tasks outside these rows need only parts 1 to 4. Do not read `verify-and-test-evidence.md`, `reviewer`, or `improve-cicd` unless you are defending or changing a rule in part 3, executing a diff review, or editing CI workflows.

| Current step | You must read |
| --- | --- |
| Writing or changing Terraform or OpenTofu code, its tooling, or its CI | [Terraform and OpenTofu standards](references/terraform-opentofu.md) |
| Writing or reviewing Web UI code: HTML, CSS, components, pages, forms | [Web interface standards](references/web-interface.md) |
| Opening a PR, writing its body, or changing its body | [PR description standards](references/pr-description.md), with its [template](references/pr-description-template.md) and [diagram patterns](references/pr-description-diagrams.md) |
| Writing an allowed test, or fixing an existing one | [Test shapes](references/test-shapes.md) |
| Finishing a change that added or changed tests | [The prune](references/prune-tests.md) |
| Running a full manual test pass on a live UI, API, CLI, or deploy | [Manual test protocol](references/manual-test.md) |
| Defending or changing a rule in part 3 | [Verify and test evidence](references/verify-and-test-evidence.md), [real-work tracking](references/real-work-tracking.md) |
| Writing or updating repo docs (README, specs, ADRs, runbooks, references) | [Docs standards](references/docs.md) |
