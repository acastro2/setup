# Worker contract

Read this file in full before you delegate a `general` coding worker. It owns the one-screen prompt, a complete example, and the shared verification, escalation, and nudge procedure.

- **Ask unknown behavior before dispatch.** Never guess a rule, edge case, or threshold. Ask Alex through the host decision tool bound in the guide, then freeze the answer in the contract.
- **Keep it one screen.** A heavy spec cost 3.7x more for the same result ([source](https://medium.com/@kapecart91/my-own-workflow-for-claude-code-spec-tdd-verified-review-findings-541eb663ddd4)).
- **Keep an explicit `SKILL:` line with the real absolute path.** A worker does not load `coding` by itself. A paired test on 2026-12-29 (30 small edits, DeepSeek V4.1 Flash) found 30 of 30 workers read it before the first edit with this line, and 0 of 30 without it. The harness does not enforce this line; the test shows a reading difference, not that the code got better.
- **Write tests before the builder, only when `coding` part 3 allows a test.** The parent agrees the test seam with Alex first, then uses the host's `test-writer` role or pattern (on Claude Code, the `test-writer` pattern, not an agent ID) with the objective, the rule, and the public entry point. It proves the test red, proves broken-rule red, and prunes. Name its files under `TESTS-CHANGED:` in the builder contract so the harness keeps them. The builder may run those tests and never edits them.

## Template

```text
OBJECTIVE: <one line>
SKILL: read `<absolute path>/coding/SKILL.md` in full before your first edit.
ROLE: <manual|workhorse|strong; new OpenCode general calls only; omit on Claude>
WORKTREE: <abs path> (branch <name>)
FILES ALLOWED: <exact paths, or "no test files">
TESTS-CHANGED: <repo-relative test files from the host test-writer role or pattern, comma-separated; omit or "none">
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

1. **Before dispatch.** Read this file. When `coding` part 3 allows a test, agree the test seam with Alex first, then use the host's test-writer role or pattern first. Give each builder one worktree, one file allowlist, fixed interfaces, numbered AC rules, and one mapped command per criterion.
2. **While workers run.** Do not write files for them. Answer `blocked` or `partial` with a decision you own; send decisions that are Alex's through the host decision tool.
3. **After a worker returns.** The harness records the acceptance commands at spawn and runs them at verify, restoring base test files and dropping undeclared test files. Read the diff once and reject any file outside the allowlist, a test not listed under `TESTS-CHANGED:`, weakened asserts, new skips, special-cased test inputs, or mocks of the code under test. A worker told to skip git gives no `git diff --stat`: run `git status` yourself before accepting "nothing changed". Only a real run counts as proof; the contract text and the worker's proof bundle are claims until the harness verify passes.
4. **Then a fresh verifier, not you.** On a green verdict (except an L1 trivial one-file edit), spawn the verifier role or pattern the host guide names: read-only, and a different model family from the builder where the host offers one. Send only the objective, the full `ACCEPTANCE:` block including the AC rules and mapped commands, and the literal `WORKTREE: <absolute path>` line (the harness snapshots only the worktree that line names), never the builder's summary. Start it with `VERIFY ONLY, do not implement.` and no `HARNESS-CONTRACT` block (it tells workers to change code). Accept on `PASS`; send its repro to the builder on `FAIL`.
5. **Escalate once, then follow the host guide.** Send a failure back with the real failing output, the file allowlist restated, and what done looks like (nudge with evidence). Retry once; if it fails again use the escalation path and model/effort rules in the host guide. Never change a model, effort, or role silently.
6. **Git writes stay with the parent.** Workers do not run `git add`, `commit`, `checkout`, `branch`, `stash`, or `reset`. The parent commits and pushes.

## Proof bundle

A worker returns one bounded proof bundle and no prose summary. Report each fact once: `MANUAL PROOF` is the extra run or screenshot not already in `ACCEPTANCE`, `SUMMARY` is one line, and `KNOWN_GAPS` lists gaps not already in `NOT RUN` or `NEEDS PARENT`. An out-of-scope finding is an optional `LATER:` label inside `KNOWN_GAPS`, not an extra section.

```text
STATUS: done | partial | blocked
FILES: <output of `git diff --stat`, or changed files if not a git repo>
ACCEPTANCE:
- <criterion> → `<command>` → exit <code>
  <last 10 lines of output>
RED→GREEN: <test name: failed before, passed after> | n/a
NOT RUN: <checks you did not run or could not check, and why> | none
NEEDS PARENT: <out-of-scope files, decisions, blockers> | none
MANUAL PROOF: <extra command you ran and its real output; for UI, a screenshot; write "see ACCEPTANCE" when it already shows it>
SUMMARY: <one line: what changed and why>
KNOWN_GAPS: <gaps not already in NOT RUN or NEEDS PARENT> | none
```

Never write a result you did not see. A command you did not run goes under `NOT RUN`.
