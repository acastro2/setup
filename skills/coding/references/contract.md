# Worker contract

Read this file in full before you delegate a `general` coding worker. It owns the one-screen prompt, a complete example, and the shared verification, escalation, and nudge procedure.

- **Resolve product behavior before dispatch.** Use the spec and available evidence. Ask Alex through the host decision tool only for a product decision that is his. A missing source for a test expectation means skip the proposed test, not ask for an answer.
- **Keep it one screen.** A heavy spec cost 3.7x more for the same result ([source](https://medium.com/@kapecart91/my-own-workflow-for-claude-code-spec-tdd-verified-review-findings-541eb663ddd4)).
- **Keep an explicit `SKILL:` line with the real absolute path.** A worker does not load `coding` by itself. A paired test on 2026-12-29 (30 small edits, a cheap worker model) found 30 of 30 workers read it before the first edit with this line, and 0 of 30 without it. The harness does not enforce this line; the test shows a reading difference, not that the code got better.
- **Only the independent writer edits tests under `coding` part 3.** Use the host's `test-writer` role or pattern only for actual edits, including a scoped prune of passing tests. Give it the objective, rule and public entry point, never the builder's solution. Prove new or rewritten tests fail on the base or a deliberately broken rule and pass on fixed code. Builders may run tests, never edit them. **Why:** deriving the test from the builder's solution can repeat its error (UTBoost 2506.09289).
- **Use `testing` as needed.** Parents and workers can reason from evidence, combine manual and targeted checks, and design or assess written tests without asking. Separate observations, inference and checks not run. Full manual passes are collect-only. Stay within existing permissions.
- **Orchestrate; the worker builds.** You plan, write the contract, choose the role or model the host guide binds, and check proof. Do it inline only when the brief costs more than the diff: one file, about 20 lines, no new logic (config keys, rule text, renames, mechanical deletes). **Why:** delegation avoids spending the main model's tokens on flat-rate or cheaper plans; a strict contract bounds cheap workers; re-running acceptance checks prevents prose lies and replaces self-grading; separate spec-based tests and fresh verifiers catch blind spots the builder misses.
- **Swarm when the work splits; up to 30 lanes under stricter limits.** Follow `prompting`'s lane table, worktree, and one-PR consolidation rules. A typical build is 2-5 workers on disjoint files and worktrees. The 30 max parallel lanes is a ceiling under stricter host limits, including the harness workstream cap of 8 new `general` spawns per prompt or answered question ([`workstreamcap.ts`](../../../harness/src/policies/workstreamcap.ts)). Do not bypass the cap, treat it as a target, or ask for a larger budget. The broad read-only swarm is separate ([`swarm.md`](../../prompting/references/swarm.md)). On hosts that permit it, a worker may start its own workers only on the cheap lane the host guide permits, and only for files in its own allowlist; anything stronger goes back to the parent under `NEEDS PARENT` (enforced: `spawn-lane`). Claude workers never spawn. Git commands that need Alex's approval stay in the main thread. **Why:** parallel lanes save time only when they do not touch the same code, and a worktree per lane keeps lanes off each other's files.
- **Workers run in the background; the driver never polls.** Read each returned or idle notice and check its proof at once. Steer or nudge a worker through the host guide's binding, never with sleep or polling.
- **Prove the model; do not ask the worker.** A worker cannot tell which model it runs on. A startup listing or agent frontmatter pin alone is not proof. Read the model from the host's session row or result metadata; report it as unverified when the host cannot show it.

## Template

```text
OBJECTIVE: <one line>
SKILL: read `<absolute path>/coding/SKILL.md` in full before your first edit.
ROLE: <manual|workhorse|strong; new OpenCode general calls only; omit on Claude>
WORKTREE: <abs path> (branch <name>)
FILES ALLOWED: <exact paths, or "no test files">
TESTS-CHANGED: <repo-relative test files from the independent test writer, declared at dispatch if relevant, comma-separated; omit or "none">
MUST NOT CHANGE: <fixed interfaces, schemas, flags>
CRITERIA:
- AC-1: <rule, edge case, or invariant>
- AC-2: <rule, edge case, or exclusion>
OUT OF SCOPE: <explicit exclusions>
ACCEPTANCE:
- AC-1 -> `<exact command>` -> <expected result>
- AC-2 -> `<exact command>` -> <expected result>

<current contract footer appended on the first OpenCode dispatch, per the command below>
```

New OpenCode `general` calls add one `ROLE` line and omit `model` by default. Claude Code calls omit `ROLE` and set explicit `model` and `effort` on the Agent call. A follow-up to a running worker keeps its model and needs no `ROLE` line.

Get the contract footer that is actually applied, then append its full output last on the first OpenCode dispatch:

```bash
bun -e 'const {CONTRACT}=await import(process.env.HOME+"/.local/state/harness/current/harness/src/policies/acceptance.ts"); console.log(CONTRACT)'
```

The footer starts with the `HARNESS-CONTRACT v1` marker. `spawn-acceptance` requires an `ACCEPTANCE:` block with numbered `AC-n:` criteria. The harness only checks that marker: `spawn-acceptance` skips appending when it finds the marker anywhere in the prompt, and it does not check that the rest of the footer is there. Append the full output, never a stale copy and never the marker alone. On Claude Code, the `spawn-acceptance` hook appends that footer to the prompt itself.

## Example

OpenCode first dispatch. The command above prints the footer lines that go after `ACCEPTANCE:`:

```text
OBJECTIVE: Reject expired invite tokens in POST /invites/accept.
SKILL: read `/home/ubuntu/.agents/skills/coding/SKILL.md` in full before your first edit.
ROLE: strong
WORKTREE: /home/ubuntu/.worktrees/api/invite-ttl (branch fix/invite-ttl)
FILES ALLOWED: src/routes/invites.ts (no test files)
TESTS-CHANGED: tests/invites.test.ts
MUST NOT CHANGE: InviteResponse JSON shape; GET /invites/:id
CRITERIA:
- AC-1: Expired token (now > expiresAt) returns 410; now === expiresAt is valid.
- AC-2: Unknown token still returns 404 without DB writes.
OUT OF SCOPE: Cleanup cron, email templates.
ACCEPTANCE:
- AC-1 -> `bun run probe-invite.ts --expired` -> HTTP 410
- AC-2 -> `bun test tests/invites.test.ts` -> 0 fail

<append the full output of the command above>
```

The Claude Code example is the same prompt without `ROLE` and without the footer block: set `model` and `effort` on the Agent call, and let `spawn-acceptance` append the current contract.

## Shared procedure

1. **Before dispatch.** Read this file first; point the worker to it and the host guide. Give each builder one worktree, one file allowlist, fixed interfaces, numbered AC rules and one checked command per criterion. The writer can work before or after the builder. Declare any existing test changes under `TESTS-CHANGED:` at dispatch. For later edits, wait until protected verification finishes in that worktree, then rerun targeted checks on the final change. This protects the checkout, not a test-first schedule.
2. **While workers run.** Do not write files for them. Answer a `blocked` or `partial` worker with a decision you own and send it back; send decisions that are Alex's through the host decision tool, and hand out a next task only if it is part of the same objective.
3. **After a worker returns.** The harness records the acceptance commands at spawn and runs them at verify, restoring base test files and dropping undeclared test files. Read the diff once and reject any file outside the allowlist, a test not listed under `TESTS-CHANGED:`, weakened asserts, new skips, special-cased test inputs, or mocks of the code under test. A worker told to skip git gives no `git diff --stat`: run `git status` yourself before accepting "nothing changed". Trust acceptance output, not worker prose: only a real run counts as proof, and the contract text and the worker's proof bundle are claims until the harness verify passes.
4. **Then a fresh verifier, not you.** On the latest green verdict, except an L1 trivial one-file edit, spawn the verifier role or pattern the host guide names: read-only, and a different model family from the builder where the host offers one. Send only the objective, the full `ACCEPTANCE:` block including the AC rules and mapped commands, and the literal `WORKTREE: <absolute path>` line on its own line (the harness snapshots only the worktree that line names), never the builder's summary. Start it with `VERIFY ONLY, do not implement.` and no `HARNESS-CONTRACT` block (it tells workers to change code). Accept only a complete independent `PASS` from the verifier together with green acceptance commands; a launch, a failed or crashed run, or a missing or incomplete result does not count. Send its repro to the builder on `FAIL`. **Why:** a fresh verifier that saw only the spec caught 95.4% of seeded faults, against 85.1% for the builder's own check (arXiv 2610.28667). Correctness comes from a check the builder did not write, not from more tests.
5. **Escalate once, then follow the host guide.** Send a failure back with the real failing output, the file allowlist restated, and what done looks like (nudge with evidence). Retry once; if it fails again use the escalation path and model/effort rules in the host guide. Never a third identical try. Never change a model, effort, or role silently. Never weaken or silently skip checks or tests: when a base change invalidates or removes a mapped command, remap it to an equivalent command with equivalent proof and include the original failure output.
6. **Git writes stay with the parent.** Workers do not run `git add`, `commit`, `checkout`, `branch`, `stash`, or `reset`. The parent commits and pushes.

## Proof bundle

A worker returns one bounded proof bundle and no prose summary. Report each fact once: `MANUAL PROOF` is the extra run or screenshot not already in `ACCEPTANCE`, `SUMMARY` is one line, and `KNOWN_GAPS` lists gaps not already in `NOT RUN` or `NEEDS PARENT`. An out-of-scope finding is an optional `LATER:` label inside `KNOWN_GAPS`, not an extra section.

```text
STATUS: done | partial | blocked
FILES: <output of `git diff --stat`, or changed files if not a git repo>
ACCEPTANCE:
- <criterion> → `<command>` → exit <code>
  <last 10 lines of output>
RED→GREEN: <test name: failed on base or deliberately broken rule, passed after fix> | n/a
NOT RUN: <checks you did not run or could not check, and why> | none
NEEDS PARENT: <out-of-scope files, decisions, blockers> | none
MANUAL PROOF: <extra command you ran and its real output; for UI, a screenshot; write "see ACCEPTANCE" when it already shows it>
SUMMARY: <one line: what changed and why>
KNOWN_GAPS: <gaps not already in NOT RUN or NEEDS PARENT> | none
```

Never write a result you did not see. A command you did not run goes under `NOT RUN`.
