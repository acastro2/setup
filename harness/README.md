# harness

The harness enforces coding, safety, and workflow rules in code across Claude Code and OpenCode through one `decide(event)` core.
Prose rules drift and fail silently when sessions grow long, so the harness intercepts every tool call, prompt, and stop event and records every decision in an append-only SQLite ledger.

Design history lives in `docs/specs/harness-evolution.md`. Safety targets, invariants, and open host gaps live in `docs/specs/harness-safety.md`.

## 1. Overview and why

Both Claude Code hooks and the OpenCode plugin translate host events into one `HarnessEvent` shape (`harness/src/types.ts`) and call `decide(event)` (`harness/src/core.ts`).
Every call appends one hash-chained row to `~/.local/state/harness/ledger.db`.
Agents use the `harness` MCP server (`harness/src/mcp/agent.ts`) for explicit actions such as creating worktrees, verifying diffs, requesting approvals, and messaging other sessions.
A local background service (`harness-serve`) runs the dashboard on `127.0.0.1:4317` and executes 12 scheduled jobs.

## 2. Architecture

```mermaid
flowchart LR
  Host[Claude hooks / OpenCode plugin] --> Norm[normalize.ts]
  Norm --> Core[core.ts decide]
  Host -.core error / missing bun.-> Lite[bin/hook + guard-lite.ts]
  Core --> Pol[policies + shell guard]
  Core --> DB[(ledger.db WAL)]
  Lite -.read-only.-> DB
  MCP[MCP server agent.ts] --> DB
  Serve[harness-serve] --> DB
  Serve --> Jobs[jobs + waker]
```

## 3. Layout

| Path | Holds |
| --- | --- |
| `harness/src/core.ts` | `decide(event)` entry point; routes events through policies, injections, and journal append |
| `harness/src/types.ts` | `HarnessEvent`, `Decision`, and `HostTool` interface types |
| `harness/src/turn.ts` | Maps host tool names to normalized kinds (`shell`, `write`, `edit`, `read`, `subagent`, `question`) |
| `harness/src/judgment.ts` | Typed Jev judgment wrapper used by approval gates, `wrap_up`, and `stop-finish` |
| `harness/src/manifest.ts` | Single list of Claude Code hooks and the OpenCode plugin entry |
| `harness/src/install.ts` | Writes Claude Code `settings.json` hooks and OpenCode plugin shim from `manifest.ts` |
| `harness/src/cli.ts` | Terminal CLI for `harness requests`, `harness approve <sha8>` (TTY + Touch ID), `harness open [--hours N] [--dry-run]`, and `harness transfer <prepare|stage|release|activate|cancel|lease-status|renew|reclaim> ...` |
| `harness/src/open/chats.ts` | Opens in-progress OpenCode root chats as Rex tabs in `opencode-chats`, sorted by roster status (waiting first) |
| `harness/guard-lite.ts` | Pure fail-closed fallback guard for `tool.before` when the core fails or locks |
| `harness/src/adapters/` | `claude.ts`, `opencode-plugin.ts`, and `normalize.ts` |
| `harness/src/shell/` | Structural shell parser (`parse.ts`, including `cdDir`), GitHub command classifier (`gh.ts`), rule checks (`rules.ts`), path matching (`paths.ts`), context (`ctx.ts`) |
| `harness/src/policies/` | Policy modules for guards, stops, workers, prompts, cgroups, janitor, wrap-up, commit authorship, and inter-agent messages |
| `harness/src/ledger/` | SQLite open/migrate (`db.ts`), hash-chained `journal.ts`, `registry.ts`, `authority.ts`, `integrity.ts`, `killaudit.ts`, `ulid.ts`, and migrations `001` to `021` |
| `harness/src/mcp/` | Stdio MCP server (`agent.ts`), fixed ledger reports (`query.ts`), `roster.ts`, and approval offers (`confirm.ts`) |
| `harness/src/proof/` | `verify.ts`, `run-verify.ts`, `bundle.ts`, `gate.ts`, `snapshot.ts`, `apply.ts`, and `config-apply.ts`. During worker verify, `verify.ts` restores base test files and drops undeclared test files added at head unless listed in `TESTS-CHANGED`. A green worker verdict (except `docs only`) ends with a `Next:` line that tells the parent to spawn the read-only `verifier` agent (`~/.config/opencode/agents/verifier.md`) with only the OBJECTIVE, ACCEPTANCE and worktree path; `wrap_up` enforces this as a gate unless `no_verifier_reason` is given. |
| `harness/src/worktree/` | `lifecycle.ts` (`worktree_new`, `workstream_update`, `keep_process`, `land`), `command.ts` (`approve_command`), `merge.ts`, `handoff.ts` |
| `harness/src/waker/` | `waker.ts`, `conflicts.ts`, and `deliver.ts` (OpenCode synthetic wake + Claude inbox) |
| `harness/src/jobs/` | Scheduler (`jobs.ts`) and job modules (`sweep.ts`, `lease.ts`, `canary.ts`, `miner.ts`, `gate-report.ts`, `cost.ts`) |
| `harness/src/serve/` | HTTP/HTTPS dashboard server (`main.ts`, `server.ts`, `auth.ts`, `actions.ts`, `snapshot.ts`, `resources.ts`, `tls.ts`, `approvals.ts`) |
| `harness/src/cost/` | Token usage reader (`usage.ts`) and model price table loader (`price.ts`) |
| `harness/src/eval/` | `guard.ts` (safety eval), `replay.ts` (decision diff), `corpus.ts`, `score.ts`, `daily.ts`, `destructive.ts` |
| `harness/ui/` | Dashboard web app (`ui/app/`) and office scene (`ui/office/`) |
| `harness/bin/` | Shell wrappers: `hook`, `harness`, `harness-rollback`, `harness-service`, `harness-serve-run`, `harness-tls`, `touchid.swift` |
| `harness/eval-fixtures/` | Labeled guard fixtures (`labeled.jsonl`, `labeled-v2.jsonl`), `reviewed-relaxations.jsonl`, `prices.json` |
| `harness/tests/` | One Bun test, `setup.test.ts`, the repo's happy-path E2E |

`harness/tests/setup.test.ts` is the repo's only test. `mise run test` runs it through `mise-tasks/test`, which sets `SETUP_TEST_SCOPE=repo` and runs the whole path: isolated harness requests, then compiled `setup apply` to an isolated temporary home, client and skill links, and `kb import` of `Evidence`. A bare `bun test` from `harness/` with `SETUP_TEST_SCOPE` unset runs only the isolated harness requests step of the same test, because the installed harness archive contains only `harness/`. The test is one success path; it does not check failure or safety cases. CI's `harness` job runs it once.

## 4. Rules

`harness/src/ledger/registry.ts` defines the rules and their default modes.

| Rule ID | Event(s) | Module | Default | What it does | Why |
| --- | --- | --- | --- | --- | --- |
| `recursive-delete` | `tool.before` | `destructive` | `enforce` | Denies recursive delete outside temp dirs or safe targets | Stops accidental deletion of repo or home files |
| `merge-in-shell` | `tool.before` | `destructive` | `enforce` | Denies `gh` merge, PR approve, and deploy approve in shell | Forces human approval through `approve_command` |
| `destructive-git` | `tool.before` | `destructive` | `enforce` | Denies force push, hard reset, and unmerged branch or worktree delete | Prevents silent loss of commits and dirty worktrees |
| `opaque-exec` | `tool.before` | `destructive` | `enforce` | Denies pipe-to-shell, `eval`, and unparsed dynamic execution | Stops shell guards from being bypassed by hidden commands |
| `local-iac` | `tool.before` | `shell` | `enforce` | Denies local `tofu` and `terraform` runs | Prevents heavy IaC runs from stalling the Mac |
| `github-delete` | `tool.before` | `shell` | `enforce` | Denies dangerous GitHub DELETE calls in shell | Routes destructive GitHub API deletes through `approve_command` |
| `pr-stack` | `tool.before` | `shell` | `enforce` | Denies unstacked `gh pr create` to `main` in `bt-hub` when changed units overlap an open PR | Prevents competing PRs on the same service |
| `long-wait` | `tool.before` | `shell` | `enforce` | Denies foreground `sleep > 60` s, `--watch`, `gh run watch`, and `tail -f` | Keeps sessions moving instead of blocking |
| `poll-loop` | `tool.before` | `poll` | `enforce` | Denies root polling loops (3rd poll in 10 min) and loop sleeps `>= 30` s | Stops root sessions from burning tokens on poll loops |
| `push-gate` | `tool.before` | `worker` | `enforce` | Checks that a green `verify` bundle covers pushes to the default branch | Prevents unverified code from landing on main |
| `pr-body` | `tool.before` | `prbody` | `enforce` | Structured `--body-file` or legacy session path signal before `gh pr create`/`edit`; logs exact native reads as `data.pr_read` (observation only) | Keeps PR bodies consistent and factual; the legacy signal is not proof |
| `ledger-write` | `tool.before` | `authority` | `enforce` | Denies writes to `~/.local/state/harness/ledger.db` and unsafe `sqlite3` reads | Protects audit integrity and grant tokens |
| `harness-self` | `tool.before` | `authority` | `enforce` | Denies direct edits to applied harness code and agent runs of `harness approve` | Prevents an agent from modifying or approving its own guard |
| `harness-config-write` | `tool.before` | `authority` | `enforce` | Denies direct edits to live `~/.config/opencode` and `~/.claude` configs | Forces live config changes through `config_request` and `config_apply` |
| `main-checkout-write` | `tool.before` | `worktree` | `enforce` | Denies writes inside the main checkout of a git repo | Isolates parallel sessions in worktrees |
| `auto-merge` | `tool.before` | `worktree` | `enforce` | Jev fail-closed auto-merge on allowlisted repos with green CI; dependency manifests, lockfiles, and Dockerfiles always require a human tap on every repo (`bt-*` included) | Removes manual merge taps for safe allowlisted PRs while keeping runtime dependency and container changes human-reviewed |
| `deploy-auto` | `tool.before` | `worktree` | `enforce` | Auto-approves `tf-production` when same-run dev apply passed and prod plan matches dev | Speeds up matching dev-to-prod Terraform rolls |
| `cleanup-auto` | `tool.before` | `worktree` | `enforce` | Removes merged or pushed branches and clean, recoverable worktrees without a prompt. Rechecks ownership and the target after fetch. | A clean parent can hide local submodule history. Explicit cleanup, land and sweep use the same [recovery checks](../docs/specs/harness-safety.md). |
| `mcp-session` | `tool.before` | `mcp` | `enforce` | Binds MCP calls to the real session ID | Stops one session from borrowing another session's grant |
| `inject-prompting` | `prompt` | `contracts` | `inject` | Reminds the parent how to brief a worker | Keeps the active inputs with the task |
| `prompt-contract` | `stop` | `contracts` | `advise` | Flags missing or incomplete previews | Does not force another reply |
| `scout-isolation` | `tool.before` | `contracts` | `enforce` | Blocks native scouts for private or strict checks of supplied records | Use the same-host helper with only the allowed fields |
| `strict-output` | `stop` | `contracts` | `enforce` | Checks the full visible turn before release only when the host buffers it | Reports extra text without a second reply on streaming hosts |
| `jev-confidence` | `stop` | `contracts` | `enforce` | Keeps invalid or uncertain choices from driving a retry | A missing number is not certainty |
| `jev-quality` | `tool.before` | `contracts` | `advise` | Flags suspect questions and choices | The caller checks the evidence |
| `jev-repeat` | `tool.after` | `contracts` | `advise` | Compares repeated judgments with the first result | A retry can cross the cutoff |
| `stop-proof` | `stop` | `stop` | `enforce` | Denies stop when code changed with no observed run output | Ensures done means shown, not claimed |
| `stop-links` | `stop` | `stop` | `enforce` | Checks a direct link per outward target. Matches known IDs first, then checks the link type when the ID is unknown. | One link cannot cover two different changes. See the [limits and hook check](../docs/specs/harness-safety.md). |
| `stop-finish` | `stop` | `stop` | `enforce` | Pauses for human input or a live worker. After a production proof refusal, five reminders without progress are enough. | Ending a retry loop does not mark work complete. |
| `spawn-model` | `tool.before` | `worker` | `enforce` | Denies `subagent` and `subtask` spawns with no explicit `model`, except a new OpenCode `general` call with one valid `ROLE:` line that matches its lookup agent through trusted `ctx.agent.list()` in provider, id and variant (fails closed when missing, ambiguous or mismatched), and pinned non-general subagents that resolve their configured pin | Stops workers from inheriting expensive default models under OpenCode 2.7 precedence (override > agent > inherited) |
| `spawn-acceptance` | `tool.before` | `worker` | `enforce` | Requires numbered criteria and a complete, unambiguous `ACCEPTANCE:` block for coding workers; adds `HARNESS-CONTRACT v1` when absent (modify on Claude Code, deny message on OpenCode); marker alone passes | Rejects unclear checks before work starts |
| `spawn-lane` | `tool.before` | `worker` | `enforce` | Restricts `subagent` and `subtask` spawns from a worker to the cheap lane | Stops nested workers from escalating spend |
| `round-cap` | `tool.before` | `worker` | `enforce` | Denies a subagent follow-up (`sessionID` set) after 3 `red`/`partial` verify bundles (`infra` excluded) unless `OVERRIDE-ROUND-CAP: <reason>` is in the prompt | Caps runaway verify-repair loops and hands stuck work to Alex |
| `workstream-cap` | `tool.before` | `worker` | `enforce` | Denies the 9th new `general`/`general-purpose` subagent spawn since the latest `prompt` or `question.answered` row (ignores `sessionID` follow-ups and non-general agents) | Stops unbounded worker fan-out without checking in with Alex |
| `new-surface` | `tool.before` | `newsurface` | `enforce` | Denies `write`/`edit` into untracked `services/<name>/`, `apps/<name>/`, `.sre/tf/<name>/`, `terraform/<name>/`, or `infra/<name>/` directories until a `question.answered` row exists after the latest `prompt` | Prevents inventing new services, apps, or IaC stacks without approval |
| `egress` | `tool.before` | `egress` | `advise` | Logs outbound network calls outside the allowlist (`*.myqlocal.com` included) in `egress.warning` rows without blocking | Gives visibility into external calls without blocking legitimate APIs |
| `page-port` | `tool.before` | `pageport` | `enforce` | Denies agent shell calls targeting the local dashboard port (`4317`/`4316`) | Keeps the human dashboard off-limits to agents |
| `turn-budget` | `tool.before` | `turnbudget` | `inject` | Warns a root turn once at 80% and 100% of its tool-call budget | Nudges long root turns to delegate or stop |
| `context-ceiling` | `tool.before` | `contextceiling` | `off` | Off by default; when enabled, warns at 400k tokens and denies work tools at 550k (`+100k` per new prompt) | OpenCode `background_compaction` + `compact-state` handle long sessions without forcing fresh sessions |
| `compact-state` | `session.start` | `compact` | `inject` | Restores todos, workstream (objective and `non_goals`), worktree, and kept processes after compaction; warns to update `HANDOFF.md` and start a fresh session at 10+ prior compactions | Prevents context loss and scope drift across compactions |
| `inject-ui` | `tool.before`, `tool.after` | `inject` | `inject` | Advisory reminder on the first UI file edit in a session; points at the `coding` web UI reference and `visual-design` as the rule owners | Points the agent at the UI rule owners before or right after a UI edit |
| `worker-skills` | `tool.before` | `workerskills` | `enforce` | Blocks every tool of an OpenCode child until its role skills are loaded: `general` needs `coding` and `testing`, `verifier` also needs `reviewer`. Only the child's own completed `skill` call or whole read of the installed `SKILL.md` counts. Compaction resets it. Root, Claude and other roles are not affected (`harness/src/policies/worker-skills.ts`) | Only 7 of 44 verifiers loaded a skill when the rule was advice |
| `inject-coding` | `tool.before`, `tool.after` | `inject` | `inject` | Advisory reminder on the first code edit in a session (and first tool call for `general` coding workers); points at `coding` as the rule owner; credit needs the actor's own successful `tool.after` (exact skill id `coding` or a whole installed `SKILL.md` read), isolated by Claude `agent_id` and reset by compaction | Reminds the agent to load coding rules before or right after a code edit and after a compaction drops them |
| `stale-worker` | `tool.after`, `prompt`, `waker` | `staleworker` | `inject` | Alerts parent sessions when a background worker goes silent or finishes | Keeps parents from forgetting running workers |
| `worker-runtime` | `tool.after`, `prompt` | `staleworker` | `inject` | Injects once at 15 min to any running worker and once at 30 min to its parent | Stops long-running subagents of any kind from drifting unnoticed |

### Rule modes and overrides

Each rule runs in one of four modes: `enforce` (denies matching calls), `advise` (journals the hit and allows), `inject` (attaches context text and allows), or `off` (skips the rule).

- **Auto-demotion:** Marking a send-back false (`markWrong()` in `harness/src/ledger/registry.ts`) increments `wrong_today`. On the 3rd false hit in one UTC day (`wrong_today >= 3`), the rule automatically flips to `advise`.
- **Environment override:** Setting `HARNESS_DISABLE=rule-a,rule-b` turns those rule IDs off for that process.
- **Root-prompt switches (`harness/src/ledger/authority.ts`):** Alex can type `harness off` (sets `harness_off=1`; allows all calls while still journaling), `harness on` (clears kill switch), `harness on <rule>` (re-enables one rule and resets `wrong_today = 0`), `harness wrong` (marks the latest send-back false), or `harness rollback` as the first line of a root prompt.

## 5. Fail-closed design and `guard-lite.ts`

Pre-tool hooks fail closed so a missing binary or locked ledger never drops core safety rules.

- **`harness/bin/hook`:** POSIX `/bin/sh` wrapper used by Claude Code `PreToolUse` entries (`onFailure: "block"` in `harness/src/manifest.ts`). If `bun` is missing, the script is missing, or the script exits with a code other than `0` or `2`, `bin/hook` prints a `PreToolUse` deny JSON payload and exits `2`.
- **`HOOK_BUSY_MS` (300 ms):** Hooks set `PRAGMA busy_timeout = 300` (`harness/src/ledger/db.ts`) so a writer lock causes a fast core error instead of a 5-second stall.
- **`harness/guard-lite.ts`:** Runs as a standalone Claude Code `PreToolUse` hook and as the adapter fallback (`liteCheck` / `unavailableCheck`) when `decide()` throws. It enforces the destructive shell rules with no ledger at all, reads `ledger.db` read-only with a 300 ms timeout for `ledger-write`, `harness-self`, `harness-config-write`, `page-port`, and `main-checkout-write` (defaulting to `enforce` if unreadable), and denies pushes to the default branch when the core is unavailable.
- **Fail-open hooks:** `stop`, `prompt`, `session.start`, `session.end`, and `tool.after` run with `onFailure: "continue"` so a broken harness never traps a live session.
- **Known host gap (`b2`):** If Claude Code sends `SIGKILL` to a timed-out hook process, the host allows the tool call. Tracked in `docs/specs/harness-safety.md`.

## 6. Shell and path guard (`harness/src/shell/`)

`harness/src/shell/parse.ts` parses shell lines into commands, arguments, redirections, pipelines, and `cd` directories without executing anything. `harness/src/shell/rules.ts` and `harness/src/shell/paths.ts` evaluate those parsed commands.

- **`harness-config-write`:** Protects live config roots (`~/.config/opencode`, `~/.claude`, and non-worktree git repo roots) by resolving symlinks and checking both shell redirections/commands and file-edit paths. Linked git worktrees (regular `.git` file whose `gitdir:` has `commondir`) are allowed alongside `<home>/.worktrees/`, while live configs, symlinks to live configs or main checkouts, submodules, and symlinked `.git` files stay denied.
- **`destructive-git`:** Allows safe cleanups (`git worktree remove` without `--force`, `git worktree prune`, `git branch -d`, and `git push origin --delete <branch>` when `provenMerged` confirms the branch is already merged into the default branch). Denies force pushes, hard resets, and force deletes unless routed through `approve_command`.
- **`opaque-exec`:** Denies `curl | sh`, `eval`, base64-decoded pipes, and dynamic command substitution that hides the real command from the parser.
- **Read-only ledger reads (`ledger-write`):** Allows `sqlite3 -readonly -safe ~/.local/state/harness/ledger.db "<query>"` when both flags are present; denies `-init`, `-unsafe-testing`, and any write or non-readonly access.
- **`local-iac`:** Denies `tofu` and `terraform` commands in local shells.
- **`long-wait` and `poll-loop`:** Denies foreground `sleep > 60` s, `--watch`, `gh run watch`, `tail -f`, loop sleeps `>= 30` s, and a third poll of the same target within 10 minutes in a root session. A denied attempt does not extend that window. `git fetch` distinguishes the checkout, remote and refs. `cd repo && git fetch` and `git -C repo fetch` count against the same checkout. `gh run list` distinguishes the repository, workflow and branch. The harness uses the command directory unless `-R` or `--repo` names the repository. Changing output flags does not reset the count.
- **`pr-body`:** Denies `gh pr create` and `gh pr edit --body*` unless a structured `--body-file` admits the command or a legacy session path signal is present. The legacy signal is any `read` or `shell` journal row for the session whose bounded `data_json` contains `writing/references/pr-description.md`; old forward paths such as `coding/references/pr-description.md` do not match. It is unchanged and not proof: a shell mention or sibling such as `pr-description.md.bak` also matches. The structured check reads the file at check time, before the command runs: a structured file already on disk (1 to 65,536 bytes) admits; missing, empty, oversized, unstructured or unresolved files fail closed. A same-command `cat`/`tee` heredoc admits when its exact path appears twice, the writer comes before the flag, and the body is structured; a matched unstructured heredoc fails closed even with a structured file on disk. Exact native reads log `data.pr_read` (section 11), observation only; admission stays unchanged. `--draft`, a mermaid fence, or `voice_check.py` alone do not count.

## 7. Authority, grants, and approval flows

Command, harness and config grants are single-use rows in the `tokens` table (`harness/src/ledger/authority.ts`), bound to a journal `grant` row via `grant_seq`.
`holds()` verifies the join to `journal` so a row inserted behind the guard's back is never honored.
Question-tool and MCP elicitation grants expire in 2 minutes (`ELICIT_GRANT_TTL_MS`); CLI, dashboard passkey, and typed-line grants expire in 30 minutes (`GRANT_TTL_MS`).

1. **`approve_command` (`harness/src/worktree/command.ts`):** Accepts one built-in `gh` command (no aliases, no extensions, no shell metacharacters) that the shell guard denies, or `git -C <abs-repo> branch -D <branch>` / `git -C <abs-repo> worktree remove --force <abs-path>`. It also accepts `rm <abs-path>` for a dangling symlink under `$HOME` and deletes it on the first call with no tap; every other `rm` is refused. A merge or PR approval with any failing check is refused first, with no Jev call and no question: red CI is the agent's to fix (read the failing log, fix or rerun a flake once, ask again when no check fails). Pending checks still go to Jev, because `--auto` and the merge queue wait for them. Before asking Alex, Jev gates (`ci.gate`, `deploy.gate`, `review.gate`) evaluate CI state, deploy plans, or PR risk (`p >= 0.80` refuses, `p <= 0.20` passes, middle warns `Jev unsure`). For branch runs with no attached `pull_requests` (such as `push` or `workflow_dispatch` on `main`), `deploy.gate` finds the newest earlier run of the same workflow on the same branch whose prod apply job succeeded (`apply` + `prod`/`production`) and judges the plan against all merged PRs in `prevSha..headSha` and the union of their files, falling back to single-PR resolution when no prior prod apply exists or a GitHub API lookup fails. For up to 5 resolved PRs (newest first), `deploy.gate` also fetches PR bodies, per-file `+/-` counts, and removed/added IaC resource/module headers from `gh pr diff` (capped under 30,000 chars) so Jev can verify planned destroys against actual PR removals. The approval prompt shows `Why:` first and `What:` directly under it (verified GitHub PR title, author, and diff stats on merges, ahead of any optional `what` argument, sanitized to one line of at most 300 chars). On Claude Code and OpenCode, the first call returns a question-tool offer (`questions`); after Alex picks Yes, the second call consumes the 2-minute token and executes the argv directly without a shell. Other MCP clients use elicitation in one call.
2. **`harness_request` -> `harness_apply` (`harness/src/proof/apply.ts`):** `harness_request` diffs the target 40-char commit SHA against main and journals the review text. `harness_apply` checks for a valid `harness` token (asking via question tool or elicitation if missing), extracts the commit's `harness/` tree into `~/.local/state/harness/applied/<sha>`, flips the `~/.local/state/harness/current` symlink, runs the applied tree's `install.ts`, loads `RULES` from the applied tree via `appliedRules()` to seed new rules and raise untouched defaults, and restarts `harness-serve`. Fallbacks when question/elicitation is unavailable: `harness approve <sha8>` in a TTY (with Touch ID on macOS), dashboard WebAuthn passkey, or typed `HARNESS-OK <sha8> <digest8>` in a root prompt.
3. **`config_request` -> `config_apply` (`harness/src/proof/config-apply.ts`):** Proposes a git unified diff for `opencode.json`/`opencode.jsonc` at the root of `~/.config/opencode` or `settings*.json` at the root of `~/.claude`. Refuses any diff touching other files, containing `harness` on added/removed lines, targeting dirty files, or on a repo behind `origin/main`. On Alex's approval via question tool or elicitation, `config_apply` applies the patch, commits, and pushes to `origin HEAD:main`.

### Approve one blocked action

Alex chose one approval per verifiable action on 2027-01-01. This keeps the rule on for every other call.
`harness/src/policies/override.ts` offers **Approve once** only when it can show and recheck the action, target, rule and risk.
`harness/src/policies/override-targets.ts` parses the action and target and verifies target state; `harness/src/policies/override.ts` keeps the approval lifecycle and audit rows together.

| Rule | What Alex can approve |
| --- | --- |
| `push-gate` | One `origin` push to `main` or `master`. Check the push URL, resolved commit, last known branch tip and proof verdict. This does not turn a partial verdict green. |
| `long-wait`, `poll-loop` | A literal wait or a supported read with a known target. |
| `main-checkout-write`, `new-surface` | One file when the host supplies the full edit or write. A path alone is not enough. |
| `round-cap` | One follow-up to the named worker with the same arguments and failed checks. |

In the root session, pass the exact `questions` array from the denial to `question` or `AskUserQuestion` within 10 minutes. Never answer it for Alex.
Only **Approve once** permits a retry. Repeat the same call on the same host within 2 minutes. A failed attempt still spends the approval.
If the target changes, another rule blocks the call, or the host cannot show the full action, stop. Do not disable the guard.
The approval system, `guard-lite`, host permissions and `approve_command` stay separate.

Check the session journal for `override.offer`, `override.approved` and one `override.spend` per receipt. A refusal or cancellation must have no spend. `override.result` requires a matching host call ID.
From `harness/`, run `bun src/eval/guard.ts --fixture labeled-v2.jsonl`. Expect `GUARD OK`. This checks existing denials, not human approval.

## 8. Ledger and storage (`harness/src/ledger/`)

`ledger.db` runs in `WAL` mode (`PRAGMA synchronous = NORMAL`, `PRAGMA foreign_keys = ON`, `PRAGMA auto_vacuum = INCREMENTAL` on creation).
Every `journal` row stores `prev_hash` and `row_hash` (`harness/src/ledger/journal.ts`).
`verifyChain()` validates the full hash chain; `integrity()` checks that every token has a matching `grant` journal row and every bundle matches its stored digest.

Core tables from `001_init.sql` (17 tables, plus 4 journal views `sendbacks`, `nudges`, `corrections`, `egress`):
`schema_meta`, `sessions`, `rules`, `journal`, `requests`, `tokens`, `applies`, `page_auth`, `processes`, `snapshots`, `workstreams`, `workstream_steps`, `workers`, `bundles`, `worktrees`, `watches`, `jobs`.

Migrations are forward-only SQL files in `harness/src/ledger/migrations/`:

| Migration | Change |
| --- | --- |
| `001_init.sql` | Creates the 17 tables, 4 views, and initial indexes (3 on `journal`, 1 on `worktrees`, 1 on `watches`) |
| `002_workstream_objective.sql` | Adds `workstreams.objective` |
| `003_hot_indexes.sql` | Adds 3 `journal` indexes (`session_turn`, `session_event_time`, `session_rule`) and `processes_session_id` |
| `004_worker_last_active.sql` | Adds `workers.last_active_at` |
| `005_worker_last_active_event.sql` | Adds `workers.last_active_event` |
| `006_worker_session_index.sql` | Adds `workers_session(worker_session_id)` |
| `007_token_target.sql` | Adds `tokens.target` for scoped grants |
| `008_non_journal_indexes.sql` | Keeps `journal` fixed at 7 indexes (including primary/unique) and adds 5 non-journal indexes (`bundles_head_sha`, `workers_parent`, `worktrees_session_state`, `workstreams_owner_updated`, `workstream_steps_ws_pos`) |
| `009_worker_cost_usd.sql` | Adds `workers.cost_usd` |
| `010_worker_duration_ms.sql` | Adds `workers.duration_ms` |
| `011_worker_finished_at.sql` | Adds `workers.finished_at` |
| `012_worker_tokens_json.sql` | Adds `workers.tokens_json` (JSON-validated) |
| `013_worker_complexity.sql` | Adds `workers.complexity` |
| `014_worker_task_kind.sql` | Adds `workers.task_kind` |
| `015_worker_retry_of.sql` | Adds `workers.retry_of_worker_id` |
| `016_worker_outcomes_view.sql` | Adds `workers_retry_of` index and `worker_outcomes` view joining workers, worktrees, latest bundles, and journal |
| `017_den_transfer.sql` | Adds `transfers_source`, `transfers_stage`, and `transfer_freezes` for per-session transfer between independent Den VM ledgers, including local transfer signing keys, destination challenges, and the bound release confirmation |
| `018_den_lease.sql` | Adds `transfer_leases` with one 15-minute ownership lease per activated destination session, its current epoch, expiry time, and renewal/reclaim timestamps |
| `019_worker_agent.sql` | Adds nullable `workers.agent` so every subagent spawn records its agent name |
| `020_sync.sql` | Adds `sync_state`, `sync_outbox`, triggers for journal and state tables, and initial backfill for cloud sync |
| `021_workstream_nongoals.sql` | Adds `workstreams.non_goals` for explicit non-goals injected on compaction and checked on stop |

`sweepTick()` (`harness/src/jobs/sweep.ts`) runs `PRAGMA analysis_limit = 1000; PRAGMA optimize;` every 30 minutes to keep query planner stats current without blocking hooks.

## 9. MCP server (`harness/src/mcp/agent.ts`)

The stdio MCP server exposes 19 tools.
`HARNESS_SESSION` overrides any `session` argument so a model cannot spoof another session ID (`mcp-session`).
On every `list_tools` and `call_tool` request, `liveTools()` resolves `~/.local/state/harness/current/harness/src/mcp/agent.ts` so long-lived sessions run newly applied code without restarting; a 5-second poller sends `tools/list_changed` when `current` moves.
`harness_request` and `harness_apply` spawn a fresh `bun` process (`viaFresh`) so they never run with stale in-memory imports.

### Self-evaluation report

Use `harness_query(report="self_eval")` to separate proof for a user request from a session wrap-up.
The `goals` field measures time to proof. `totals` still describes sessions, not user success.
Use `days` to set the window (1 to 90, default 14) and `limit` for session rows (1 to 200, default 50).

`task_contracts` reports preview gaps, strict reply errors, blocked scout calls and Jev observations.
Check coverage before comparing runs. A missing transcript is not a clean reply. A `null` count means no measurement.
The report counts explicit user corrections (`harness.wrong`), not guesses from later prompts.
`false_positives_by_rule` groups those reports by rule. It is not an error rate.
The ratios use completed sessions with `verified` evidence. The token average also needs recorded token use.

The harness compares each repeated Jev request with its first valid result in the same turn.
Reordering options makes a different request. A change from 0.80 to 0.72 crosses the Choice threshold.
A label below 0.80 cannot trigger a retry on its own. Other stop checks still run.

```mermaid
flowchart LR
    A[Supplied records] -->|Explicit exclusions or strict reply| B[Isolated scout helper]
    A -->|Ordinary check| C[Native scout allowed]
    B -->|Result| D[Parent checks answer]
    C -->|Result| D
```

The parent selects the allowed fields. The helper cannot detect every secret in free text.
An instruction to end with a specific line does not require the entire reply to be one value.
For example, “check the code that reads private rows” supplies no rows. A repository scout can do that work.
“Check A=3 and B=5, but do not send my label to the scout” requires the isolated helper.

Each eligible user prompt starts a goal. The next user prompt or the report cutoff closes its evidence window.
Internal notices do not split a goal. Trials under `.agents/skill-workspace` stay in session totals but not goal counts.
The report skips replies that were still in progress at the cutoff. It reads each final verifier answer as one message.
It ignores `PASS` and `FAIL` inside Markdown quotes and code, even across lines.
The same rule applies to HTML `<q>`, `<blockquote>`, `<pre>` and `<code>` elements.
The whole verdict must fit in one goal. The time of proof is when the last part of the verdict arrives.

| Field in `goals` | Meaning |
|---|---|
| `started` | User prompts in eligible sessions, including requests without proof |
| `successes` | Goals with verified or merged evidence in their own window |
| `failed`, `unknown` | Negative evidence, or not enough evidence to decide |
| `median_ms`, `p90_ms` | Time from the prompt to the first valid proof for successful goals, or `null` if none succeeded |

These are estimates. A correction can look like a new goal. A merge or verifier answer does not prove that the user received the result.
Read the time numbers with `failed` and `unknown`. A short time among successes can hide many unfinished goals.

```mermaid
flowchart LR
  S[Top-level session in window] -->|has wrap_up| D[Completed]
  S -->|no wrap_up| I[Incomplete]
  S --> E{hard evidence}
  E -->|green bundle + rerun + verifier PASS after it| V[verified]
  E -->|gh pr merge state MERGED| M[merged]
  E -->|last bundle not green, later FAIL, or newer failed evidence| F[failed]
  E -->|anything else| U[unknown]
  S --> T[skip if /tmp, /private/tmp, /var/folders, /private/var, no tools, or spawned subagent]
```

What counts:
- A session must be a top-level session started in the window. It must have at least one prompt and one tool call. Root sessions under `/tmp`, `/private/tmp`, `/var/folders`, and `/private/var` and spawned subagent sessions are skipped.
- A session is complete when it called `wrap_up`. A wrap-up is never success evidence by itself.
- `evidence` on each session row is `verified`, `merged`, `failed`, or `unknown`:
  - `verified`: the last bundle is green with at least one rerun command. A verifier child must then answer `VERDICT: PASS` in an assistant message. The report ignores user text, blockquotes, fenced code and verdict templates. The newest verdict wins, so a later pass can still hide a failure in another lane. Without the OpenCode database there is no verifier or token evidence.
  - `merged`: a `command.done` row for a `gh pr merge` command reports exit 0 with state `MERGED` (or no state, except `--auto`, `--disable-auto`, and `--help` count only with a recorded `MERGED` state). A queued auto-merge or a failed command is not a success.
  - `failed`: the last non-infrastructure bundle is not green, or the latest verifier verdict is `FAIL`. An `infra` bundle cannot prove or disprove a goal.
  - Between a merged PR and a failure, the newest evidence wins: a failure newer than the merge is `failed`, and a merge at or after the failure is `merged`.
  - `unknown`: no proof or only half of it (wrap-up only, green bundle with no rerun command, no verifier PASS after the bundle, or a PASS before the bundle).
- `totals.successes` counts `verified` plus `merged` session rows. `by_day` and `by_tool` buckets carry the same `successes`, `weighted_tokens`, and `weighted_per_success`.
- `weighted_tokens` is `input + 1.25*cache write + 0.1*cache read + 5*(output + reasoning)` over the OpenCode `session_message` assistant token counts of the root session and its descendant children. Claude-tool sessions have no token data, so their `weighted_tokens` is 0.
- `weighted_per_success` is `weighted_tokens` divided by the number of successes that have token data (`weighted_tokens > 0`), or `null` when none has token data. A success with no token data still counts in `successes`. It covers all sessions in the bucket, including sessions that did not succeed.
- Reverts are not checked: a merged or verified session later reverted still counts as success.
- Turns and cost come from the latest wrap-up. If an OpenCode session has no wrap-up cost, the report uses its current OpenCode session tree cost.
- `by_day` and `by_tool` group the same numbers by day and by tool. Median and p90 turns and cost cover completed sessions only.
- `totals.cost_usd.known_sessions` says how many sessions had a known cost.

### Verifier snapshots

An allowed `verifier` spawn records `verifier.spawned` with `worktree`, `head`, and `snapshot` when the prompt names a worktree (via `parseWorktree`).
`snapshot` is a commit of the exact tree the verifier will judge: HEAD plus uncommitted and untracked non-ignored files, built in a temporary git index under a 5 s timeout. It is kept by a local ref `refs/harness/verified/<sha>` and changes no branch, index, working tree, or other ref. A prompt with no worktree line gets no `worktree`, `head`, or `snapshot`: the spawn never falls back to the parent's cwd. A non-git folder or any git failure or timeout records the spawn without a snapshot and never blocks it. `refs/harness/verified/*` are local objects and refs: a `git push --mirror` would publish them.

Implementation: `harness/src/eval/self.ts`, wired in `harness/src/mcp/query.ts` and `harness/src/mcp/agent.ts`.
Check the report with `harness_query(report="self_eval")`.

### Authorship report

`harness_query(report="authorship")` summarizes agent commit authorship from `commit.created` journal rows.
Use `days` (1 to 90, default 14) and `limit` (1 to 200, default 50).

How it works:
- On every shell `tool.before` running `git commit` (including `git -C <dir> commit`, `git commit -m`, `git commit --amend`; skipping `--dry-run`/`--help`), `harness/src/policies/authorship.ts` snapshots `HEAD` via read-only `git rev-parse` (2000 ms timeout). On `tool.after`, only when `HEAD` changed, it appends one `commit.created` journal row (`{sha, repo, branch, session_id, model, agent, parent_session_id}`) and writes the same compact JSON as a commit note under `refs/notes/harness`.
- Note write failures append `commit.note_failed` (`outcome: "warn"`) and never fail or block the commit. Own format on purpose: `git-ai` owns `refs/notes/ai` with a line-level format; the harness never writes there.
- Output rows group by `(model, agent)` with `commits`, `sessions`, and `commits_touched_by_later_fix` (commits whose changed files via `git diff-tree` overlap a later `commit.created` in the same repo within the window, capped at the 200 newest commits; repos missing on disk are skipped cleanly).

| Tool | Purpose |
| --- | --- |
| `worktree_new` | Creates a git worktree at `~/.worktrees/<repo>/<name>` from `origin/HEAD` and records it |
| `workstream_update` | Updates title, one-line objective, `non_goals`, state, and ordered steps in the live handoff |
| `keep_process` | Marks a PID to survive (`keep=true`) or die with (`keep=false`) session end |
| `harness_status` | Returns kill switch, all 37 rule modes, open grants, live sessions, `chainOk`, and `integrity` |
| `harness_query` | Fixed read-only reports (`verdicts`, `rule_hits`, `session`, `shipped`, `self_eval`, `status`, `authorship`), text scrubbed |
| `wrapups` | Read-only alias over `harness_query(report='shipped')` with optional `target_session` filter |
| `verify` | Runs acceptance commands against a clean diff and records a signed proof `bundle` |
| `harness_request` | Builds and journals a review for a 40-char harness commit SHA |
| `harness_apply` | Applies an approved harness commit to `applied/<sha>`, flips `current`, and restarts `harness-serve` |
| `config_request` | Validates and journals a unified diff for live `~/.config/opencode` or `~/.claude` config |
| `config_apply` | Applies an approved config diff, commits, and pushes to `origin HEAD:main` |
| `jobs_status` | Lists all 12 scheduled jobs with schedule, `last_run_at`, and `last_result` |
| `job_run_now` | Journals a `job.requested` row so `harness-serve` runs that job within ~10 s |
| `approve_command` | Runs a shell-denied `gh` command or force git branch/worktree delete after Alex approves, or deletes a dangling symlink under `$HOME` via `rm <abs-path>` with no tap |
| `wrap_up` | Verifies production proof and committed docs, closes workstreams, and records `session.wrapup` |
| `status_report` | On-demand status (done, in progress, live subagents, next, blocked); refuses once when 2+ unblocked next steps have no lanes; records `session.status` |
| `agents` | Read-only roster of root sessions with status, repo, active branch, summary, and active workers |
| `open_chats` | Opens every in-progress OpenCode root chat as its own Rex tab in `opencode-chats`, sorted by roster status (waiting first) |
| `agent_message` | Sends a short scrubbed note (1 to 1500 chars) to an active peer session |

## 10. Agent roster, inter-agent messaging, and waker

`src/waker/conflicts.ts` checks each branch against its base even when the branch has no work of its own.
It skips peer overlap notices only when Git confirms a clean worktree with no commits ahead of that base.
If either check fails, the branch stays in the comparison.

- **`agents` (`harness/src/mcp/roster.ts`):** Lists root sessions seen in the window (default 24 h). It excludes stale branches and `off` workers. The summary uses the objective, next step and last tool call, not a model.
  - An ended session or 30 minutes of inactivity means `off`. An unanswered question means `waiting`. Work within two minutes means `working` unless the worker stopped, failed or was interrupted. Otherwise the status is `idle`.
  - If OpenCode misses a failure or interruption, the roster checks the host’s last outcome for that child and parent. Newer activity takes priority. Check with the `agents` tool while a child runs.
- **`open_chats` / `harness open` (`harness/src/open/chats.ts`):** Opens every in-progress OpenCode chat in Rex session `opencode-chats` (one tab per chat) and leaves `opencode.db` and `ledger.db` read-only. In-progress means a root session, not archived, updated in the last N hours (1 to 720, default 24), and not already open locally or the caller's own session. Idle, off, or unknown chats are checked with Jev and skipped into `skipped_completed` when finished (`done_p >= 0.60`) unless `include_completed=true`, while `waiting`, `working`, and open-question chats always open. "Open locally" means a `opencode -s <id>` process, or a live pid in `~/.cache/opencode/open-sessions/<pid>.json`, which the `open-sessions` TUI plugin in `~/.config/opencode` writes for plain `opencode` TUIs. Tabs sort by roster status (`waiting`, `working`, `idle`, `off`, `unknown`), then most recently updated. A tab opens in the session's own directory, else its active worktree, else `$HOME`. Tab labels (`tabLabel`) match the `rex-opencode-tab-label` plugin in `~/.config/opencode`: the title's leading emoji, then `?` when the chat has an open question, then 3 lowercase hyphen words, for example `🔧 ? fix-flaky-bt`.
- **`status_report` (`harness/src/policies/status.ts`):** Any session (root or worker) may call it: Alex through `/status-report` (`~/.config/opencode/commands/status-report.md`), or an agent on its own at a milestone or before a long wait. The agent passes `summary` (max 300 chars), `done[{what, link?}]`, `in_progress[]`, `next[{what, blocked_by?}]`, `blocked[{what, owner}]`, `not_parallel_reason?` and `note_for_agents?` (max 1500). The harness adds the open workstream objective and its not-done steps, live workers (session, agent, model, OpenCode title read from `opencode.db` read-only), live unkept processes, and session-tree cost. Parallel gate: when 2+ `next` items have no `blocked_by`, the session has 0 live workers, and `not_parallel_reason` is empty, it refuses with a nudge to start lanes and journals `status.refused` (`data.gate = "parallel"`). On success it journals one `session.status` row (the validated fields plus worker ids) and returns Markdown whose first line is `📊 STATUS: <summary>`. It never closes workstreams or silences nudges. Other agents read it with `harness_query report=status target_session=<id>` (newest row, `limit` for more) or without `target_session` (newest row per session in `days`). `harness_query` clips strings to 600 chars, so a longer `note_for_agents` is stored in full but read back clipped.
- **`agent_message` (`harness/src/policies/agentmsg.ts`):** Only root sessions may send; self-sends and `off` targets are refused. Limits: 30 messages per sender per hour, max 10 queued per target, max 1500 chars. The delivered header carries the sender's full session id (`[from <id> · repo]`), so the target replies with `agent_message(to=<id>)`. Refuses grant or control phrases (`HARNESS-OK`, `MERGE-OK`, `harness off/on/wrong/rollback/approve`). For `idle` targets, delivers directly through `Deliver` (10 s timeout) and falls back to the queue if delivery fails. For busy targets, queues the message and drains it as injected context (`Message from another agent (not from Alex):`) on the target's next `prompt`, `tool.after`, or `stop`.
- **Waker delivery (`harness/src/waker/deliver.ts`):** Wakes OpenCode sessions via `opencode api post /api/session/<id>/synthetic` (`delivery: "steer"`, 10 s timeout). For Claude Code sessions (which lack a wake API), appends to `~/.local/state/harness/inbox/<session>.txt`, which `takeInbox()` injects on the next `prompt` or `session.start`.

## 11. Verification, wrap-up, and process/resource control

### Model selection and coding load evidence

- **Configured model for OpenCode `general`:** A new OpenCode `general` subagent call may omit `model` only with exactly one valid `ROLE: manual|workhorse|strong` line. `ROLE` is purpose, not a model switch: `manual` and `workhorse` check `general`, and `strong` checks `blog_writer`. `general` is the only builder; `babysitter` only watches CI and PRs and is never a lookup or builder. The plugin reads current `ctx.agent.list()` (never tool input) and allows the call only when exactly one `general` and exactly one lookup entry are present and match in provider, id and variant. Missing, duplicate, malformed, ambiguous, invalid or mismatched data denies (`spawn-model`). Explicit `model`, follow-ups (`sessionID`), `subtask` and Claude calls keep their existing paths; pinned non-general subagents omit `model` and resolve their configured pin. The effective model is checked by `spawn-lane` and recorded on the `workers` row. Native OpenCode 2.7 precedence is override > agent > inherited.
- **Limit:** If `ctx.agent.list()` is missing, throws, or lacks the lookup agent, the call is denied; there is no fallback model.
- **Coding load evidence:** `inject-coding` credits only the actor's own successful `tool.after` (OpenCode 2.7 `status: "completed"` result shape; Claude PostToolUse): exact id `coding` for the skill, or a read of the installed `~/.agents/skills/coding/SKILL.md` (input path or resolved target) with complete page coverage. Failed, partial, unknown, wrong-path/id, attempts, and call-id mismatches give no credit. Claude `agent_id` isolates load, reminder and tracked-worker identity; compaction resets credit. Evidence is bounded metadata (`data.coding`) and advisory only.
- **Limit:** If the host sends no `tool.after`/PostToolUse success result metadata (missing hooks or missing result fields), load stays unknown and the reminder can repeat; a denied or failed call is never credit.
- **PR read evidence:** `classifyPrRead` records `data.pr_read` only for native reads of `~/.agents/skills/writing/references/pr-description.md`, `~/.claude/skills/writing/references/pr-description.md` or their resolved targets. Shell mentions and other files get no record. The record holds `host`, `tool`, `kind`, `credit` and, when available, `call_hash`. Only a successful, complete read gets `kind: whole` and `credit: true`. A start, failed, partial or unknown read earns no credit. Admission still uses the legacy signal or a structured `--body-file` (section 6).
- **Pairing:** Credit in `data.coding` and `data.pr_read` requires a matching start on the same host, session and actor since that host's last compaction. Compaction clears credit but does not make a used call ID valid again. Without an ID, adjacent starts are ambiguous and an entire repeated pair looks like a fresh call. A read completion with a changed or missing path consumes a matching start without credit. `coding_spent` and `pr_read_spent` record only the host, tool and optional call ID hash. Old records without a host cannot earn credit, so the coding reminder can appear again.
- **Limit (PR read):** Missing `tool.after` result metadata leaves the state unknown, and a legacy `read`/`shell` mention alone can still open the `pr-body` gate; `pr_read` never closes that gap and is not proof.
- **Check:** reload the OpenCode plugin (fresh plugin instance) before a live check so the running session uses the new adapter.

### Hook timing, contract delivery, and proof bundle

- **Hook timing:** Claude Code runs `PreToolUse` (`tool.before`) and `PostToolUse` (`tool.after`); OpenCode runs `execute.before` and `execute.after`. `inject-coding` and `inject-ui` send an advisory reminder before the edit on Claude Code and on the call's `tool.after` result on OpenCode, where there is no before-context channel on an allow. Load and PR-read evidence need both hooks and result metadata; a missing hook or field leaves the state unknown, never credit. `pr-body` runs on `tool.before` before the command runs.
- **Contract delivery:** `spawn-acceptance` checks the numbered criteria and `ACCEPTANCE:` commands for coding workers. For the footer it checks only for `HARNESS-CONTRACT v1`, not the full text or `SKILL:` line. Without the marker, Claude Code appends the contract and OpenCode denies the call. Append the full applied footer on the first OpenCode dispatch. Builders inject dependencies even without tests. They can use `testing` to reason and check behavior, but cannot edit tests. Only an independent writer changes tests under `coding` part 3. There is no test-first step. The parent commits and pushes. `workers.acceptance` stores the commands at spawn. `verify` restores base tests except declared changes, drops undeclared new tests and runs the commands.
- **Proof bundle:** Both worker profiles (`clients/opencode/agents/general.md`, `clients/claude/agents/general.md`) return one bounded bundle in order: STATUS, FILES, ACCEPTANCE, RED→GREEN, NOT RUN, NEEDS PARENT, MANUAL PROOF, SUMMARY, KNOWN_GAPS. Put each fact once: MANUAL PROOF is any run or screenshot not already in ACCEPTANCE, SUMMARY is one line, and KNOWN_GAPS holds gaps not already in NOT RUN or NEEDS PARENT, with out-of-scope findings under an optional `LATER:` label. Footer fields are instruction, not proof; the harness does not parse them.

### Worker checks and checkout identity

Give each coding worker an absolute `WORKTREE:` path. Register the checkout with `worktree_new` first.
The harness matches a reply by parent, agent, registered worktree and checks, not by arrival order.
Two unregistered directories have no distinct worktree IDs.

Use one mapping per line. Put the full shell command in backticks. Write expected output after `-> expected`.
Use a short result such as `0 failures` or `exit status 0`. Put the exit status after the check, never in its place or as its label.
Keep the shell group and its fallback inside one pair of backticks: `(test -f package.json && test -d src) || exit 1`.

```text
AC-1: Worker replies keep their checkout.
AC-2: Each user prompt has its own proof window.
ACCEPTANCE:
- AC-1 -> `mise run test` -> expected exit status 0
- AC-2 -> `git diff --check` -> expected exit status 0
```

`harness/src/policies/acceptance.ts` reads the checks for both `spawn.ts` and `worker.ts`.
Blank lines do not end the list. `HARNESS-CONTRACT` ends it. Plain command lists still work.
For an older entry such as `- files exist → test -f package.json`, the harness runs only `test -f package.json`.
If you map checks by number, map every declared criterion.
The harness rejects a competing command or shell group in the label or result field, even after `expected`.
An explicit `ACCEPTANCE:` block takes priority over the words “read-only” in a `general` task.

- **All subagents tracked (`workers`, `harness/src/policies/worker.ts`, `harness/src/policies/staleworker.ts`):** Every new subagent spawn (`general`, `verifier`, `scout`, `explore`, `babysitter`, `test-writer`, read-only prompts) records a `workers` row with `workers.agent` (migration `019_worker_agent.sql`) and binds its background `worker_session_id`. That gives every subagent the shared worker lifecycle guards: `stale-worker` idle nudges and abort, focus/no-write nudges, `poll-loop` worker exemption, parent `session.end` process cleanup, `wrap_up` live-worker checks, and `worker-runtime` wall-clock nudges (once at 15 min to the worker: `"You have run 15 min. Finish: report what you have, say what is left."`; once at 30 min to the parent with worker ID, agent, model, and elapsed minutes). An OpenCode `session.execution.failed` or `session.execution.interrupted` event for a child records a terminal journal row and marks the worker ended without verification, a stop send-back or a synthetic message; transient `shutdown`/`superseded` interruptions are ignored when the session is already continuing. When a trusted event was missed, suspected live or stale OpenCode children get one batched read-only check of host `session_v2` (`HARNESS_OPENCODE_DB` or default `~/.local/share/opencode/opencode.db`): it needs the parent match, `idle_outcome` failed or interrupted, `time_idle >= time_busy`, and `time_idle` not older than the worker's last activity. Unknown, missing or stale-negative data stays conservative. The roster also reads those terminal events and newer OpenCode `last_active_event` values, so failed children leave `working` and newer activity resumes them. Code-change contract rules stay `general`-only (and non-read-only): `spawn-acceptance` deny and `HARNESS-CONTRACT` delivery (`spawn.ts`), worker `inject-coding` (`inject.ts`), git/test-hash baseline capture, and detached `verify` (`startVerify` / `verifyFinishedWorker` in `worker.ts`).
- **`verify` (`harness/src/proof/verify.ts`):** Resolves the default base from `origin/main` (fallback `origin/HEAD` / `origin/master`), and falls back to that merge-base (`effective_base_sha`) when a recorded base is missing from the repo. Reuses the worktree's provisioned dependencies (`node_modules` at any depth, `.venv*`, and their bin dirs on `PATH`) for the exact commit being verified. Checks test file hashes against base to flag tampered tests unless exact paths are declared under `TESTS-CHANGED:`. Takes the `docs only` green shortcut for `.md`-only diffs only when no acceptance commands are given; when commands are given, it runs them. Runs each acceptance command with a 10-minute timeout, rejects trivial commands (`true`, `echo`) or modified runner configs as `partial`, classifies failures as `infra` (not `red`, never `green`) when every failing command fails only due to a missing tool or module in the verify environment, and stores a digest-checked `bundle` row. When a green verdict has a base commit and a changed non-doc, non-test file, it also runs the caller's non-trivial acceptance commands on a detached `base` worktree (changed tests copied from head, total cap 120 s, `HARNESS_BASE_CHECK_TIMEOUT_MS` overrides the cap for tests); if every one also passes on base, it adds an `old-code check: all N acceptance command(s) also pass...` warning to `known_gaps` and records `did.base_check` (`passes`, `discriminates`, `timeout`, `error`, or `skipped`), never blocking green.
- **`wrap_up` (`harness/src/policies/wrapup.ts`):** Root sessions only. Refuses while live workers or unkept processes exist. Refuses after a green `worker.verified` row in this session unless a `verifier` subagent was spawned after it (`verifier.spawned`, recorded in `harness/src/policies/table.ts` with the judged worktree, its `head`, and a kept `snapshot` commit under `refs/harness/verified/`) or `no_verifier_reason` is given. Runs a Jev outcome check on `proof` (rejects local-only, PR-only, or dev-only claims) and a docs gate against `writing/references/docs.md` (every listed doc must be committed and on origin, unless `no_docs_reason` is given). Closes open workstreams, writes `session.wrapup`, and silences non-safety nudges until the next prompt. The returned terminal overview is compact: the `🏁 WRAPPED UP:` marker + summary, a single `Proof:` line (line breaks collapsed), one bullet per shipped item (links and no-link reasons kept), and plain `Open:` / `Later:` lines only when present (all owners and kept process details included). `harness_query report=shipped` (or `harness_wrapups`) returns only summary, shipped links, proof, cost when available, open, and later — not docs or scores. For docs, scores, and the full record, read the journaled `session.wrapup` row with `harness_query report=session target_session=<id>`.
- **`stop-finish` (`harness/src/policies/stop.ts`):** Only a successful `session.wrapup` in this turn marks real root work complete. Empty replies, announced steps, false waits and workstream labels do not count as proof. A pending question, approval or live worker pauses the reminder.
  - A quoted command or dry run alone does not count as work. A real commit or push in the same shell call still counts. See [the disposable hook checks](../docs/specs/harness-safety.md).
  - After a refusal, fix the missing docs, get an independent verdict or collect live proof. If the same check fails again, compare its result and change the next step. Do not repeat the command unchanged.
  - If `wrap_up` rejects production proof, `stop-finish` sends at most five reminders without new activity. It then logs advice instead of restarting the agent. Submitting the same rejected proof again does not reset the count. Different proof, another tool, a prompt, an answered question or a wake resets it. Stopping does not record `session.wrapup`, accept the proof or change other checks.
  - Other real work still has no reminder limit. The normal five-reminder limit applies outside real root work. Claude children share the parent’s session ID but cannot wrap up its work. A named Claude `verifier` child skips `stop-finish` entirely. Finished read-only research alone needs no wrap-up. Edits, commits, pushes, proof bundles and unknown worker roles still count.
  - `harness/src/adapters/opencode-plugin.ts` reads visible text from the current execution. It keeps links across text parts and after compaction. An earlier reply cannot fill an empty one. The adapter claims each host event once and checks ownership again before sending a reminder.
- **`round-cap` (`harness/src/policies/roundcap.ts`):** Denies a subagent follow-up (`input.sessionID` set) when the worker already has 3 `red` or `partial` verify bundles (`infra` excluded), unless the prompt includes `OVERRIDE-ROUND-CAP: <reason>` (allowed and journaled as `roundcap.override`).
- **`workstream-cap` (`harness/src/policies/workstreamcap.ts`):** Denies the 9th new `general` / `general-purpose` subagent spawn since the latest `prompt` or `question.answered` journal row in the session. Steering follow-ups (`sessionID` set) and non-general agents (`babysitter`, `verifier`, `ask-claude`, `advisor-astra`, `explore`, `scout`, `test-writer`) are neither counted nor blocked.
- **`new-surface` (`harness/src/policies/newsurface.ts`):** Denies `write` or `edit` into an untracked top-level surface directory (`services/<name>/`, `apps/<name>/`, `.sre/tf/<name>/`, `terraform/<name>/`, `infra/<name>/` where `git ls-files -- <surface>/<name>` returns 0 tracked files) unless the session has a `question.answered` row after the latest `prompt`. Already-tracked directories, non-matching paths, and paths outside git repos are allowed.
- **Workstream `non_goals` and compaction reset (`021_workstream_nongoals.sql`, `harness/src/policies/compact.ts`, `harness/src/policies/stop.ts`):** `workstream_update` persists `non_goals` to `workstreams.non_goals`, `renderLive()` lists `- Non-goals: ...` in `HANDOFF.live.md`, `compactState()` injects `Non-goals (do not build): ...` under the workstream objective (and appends a reset warning to update `HANDOFF.md` and start a fresh session once the session has 10+ `compact-state` rows), and `stop.ts` includes `Non-goals: ...` in the `GOAL_GAP_Q` state.
- **Cgroup caps (`harness/src/policies/cgroup.ts`):** Places agent sessions under `<user-manager>/harness-agents/harness-<pid>/`. Machine parent budget: `(nproc - 2)` cores, 80% `MemTotal`, 8192 pids. Per-session cap: fair CPU share (no `cpu.max`), 8 GiB `memory.max`, 4096 `pids.max`. Falls back to flat 2-core / 6 GiB / 512-pid caps if the parent group cannot be created.
- **Janitor (`harness/src/policies/janitor.ts`):** Kills test/build runs (`vitest`, `jest`, `esbuild`, `webpack`, `tsc`, `pytest`) in live session trees at 60 s tree CPU time or 10 min wall time, orphaned test/build runs past 10 min wall time, and orphaned dev servers (`vite`, `nodemon`, `playwright-mcp`) past 30 min wall time. Skips `keep_process` trees and harness scripts.
- **Process lifecycle (`harness/src/policies/processes.ts`, `harness/src/ledger/killaudit.ts`):** Unkept session processes and background worker processes are terminated on `session.end`. `keep_process(keep=true)` exempts a PID and records it for the handoff; kills are audited via `killaudit.ts`.

### Repo handoff guidance

The standalone `handoff` skill is retired. A root session gets a short `Repo handoff: <relative filename>` instruction when the repo has a regular `HANDOFF.md` at its root or, if not, in `docs/`. It names the file only: it never reads or injects its contents, never writes or creates files, and ignores a symlink that resolves outside the checkout.

Claude gets it on session start, OpenCode on its first prompt, and both after compaction. It does not appear on later ordinary prompts, in workers or subagents, when no file exists, or when the harness is disabled. Existing rules, state, compaction restore, and live handoff behavior are unchanged.

- **Check before work:** Read the file, take its `Updated:` HEAD and status, and compare with the repo: `git log --oneline <sha>..HEAD`, `git status --short`, branch and PR state, uncommitted files, and running processes (`lsof -i :<port>`, `ps -p <pid>`). Fix a false claim before work and say so in one line; the repo wins over the file.
- **Write at every milestone, direction change, Alex decision that changes the next session, or before leaving a process running.** Re-read the file just before writing. Edit only your own workstream block and your own rows in `## Running processes` and `## Pointers`; leave other workstreams alone even when stale and report stale blocks to Alex. Update `Updated:` with the current `HEAD` and short reason.
- **Shape and limits:** `# HANDOFF: <repo>`, `Updated: <YYYY-MM-DD HH:MM TZ>, HEAD <short sha> (<reason>)`, and one `## <workstream>` block per stream with `State:` (what works, what is half done, branch, PR, checked date and command or "not re-checked") and `Next:` (at most 3 items with exact commands or paths). `Blockers:` and `Gotchas and dead ends:` are optional. Keep each block to 400 words or less, rewrite it to current truth instead of appending, and delete a finished workstream block and its merged PR pointers.
- **Running processes:** name, port, PID, start time, workstream, and kill command. Remove the row when killed. If the repo has no handoff file, put the same line in the final reply.
- **Do not put in the file:** decisions (link the ADR; dead ends go under Gotchas), history (git owns it), or anything a fresh session finds in seconds. Never add secrets or tokens. Private names (employers, ticket keys, people, account IDs) only when the repo is confirmed private with `gh repo view --json visibility`; if the command cannot run or returns unknown, fail closed and omit them.
- **File rules:** root first, then `docs/HANDOFF.md`; never create a second copy. Do not create one unless Alex asks; then use the root file.
- **Live handoff:** `.harness/HANDOFF.live.md` in each worktree is rendered read-only by the harness (`renderLive`/`writeLive`). Agents read it to see other sessions' worktrees and update their own entry only with `workstream_update`, never by editing the file.

### Retry trial (`HARNESS_RETRY_TRIAL`)

When a general worker's verify verdict is `red` or `partial`, the harness assigns a retry arm so we can measure whether a fresh worker beats a follow-up (2026-12-29).
`harness/src/proof/retry-trial.ts` picks the arm from a stable hash of the worker id (about 50/50). `harness/src/proof/run-verify.ts` delivers it.

| Arm | Message to the parent |
| --- | --- |
| `same` | Today's message, unchanged |
| `fresh` | Today's message plus: do not follow up that session; spawn a new general worker in the same worktree with the failing command output and a one-line diagnosis, and put `RETRY_OF: <worker id>` in its prompt |

Green and `infra` verdicts get no arm. A retry worker (`workers.retry_of_worker_id` set) gets `same`, so fresh chains never form.
Each assignment appends one `retry.arm` journal row on the parent session with `data = {workerId, arm}`. A journal error never blocks delivery.
Set `HARNESS_RETRY_TRIAL=off` to disable the trial: no arm, no instruction, no `retry.arm` row.

A worker gets one arm only. The retry is a new worker with `retry_of_worker_id` set (the `fresh` path), or a
follow-up that verifies the same worker again (the `same` path). The first `worker.verified` row after the arm is
the failed verdict itself, so the query skips it. `retried` counts arms with a retry of either kind. `green`
counts those whose last retry verdict is green.

```bash
sqlite3 -readonly -safe ~/.local/state/harness/ledger.db "
with arms as (
  select seq, json_extract(data_json, '$.arm') arm, json_extract(data_json, '$.workerId') w
  from journal where event = 'retry.arm'
   -- a retry worker is always 'same' without a random draw, so it is not part of the comparison
   and json_extract(data_json, '$.workerId') not in (select id from workers where retry_of_worker_id is not null)
), seen as (
  select a.w, v.seq, json_extract(v.data_json, '$.verdict') verdict,
         row_number() over (partition by a.w order by v.seq) n
  from arms a join journal v on v.event = 'worker.verified' and v.seq > a.seq
   and json_extract(v.data_json, '$.workerId') = a.w
), retries as (
  select w, seq, verdict from seen where n > 1
  union all
  select a.w, v.seq, json_extract(v.data_json, '$.verdict')
  from arms a join workers r on r.retry_of_worker_id = a.w
  join journal v on v.event = 'worker.verified' and json_extract(v.data_json, '$.workerId') = r.id
), last as (
  select w, verdict, max(seq) from retries group by w
)
select arm, count(*) assigned, count(last.w) retried, coalesce(sum(last.verdict = 'green'), 0) green
from arms left join last on last.w = arms.w
group by arm;"
```

## 12. Dashboard (`harness/src/serve/`, `harness/ui/`) and scheduled jobs (`harness/src/jobs/`)

`harness-serve` binds `127.0.0.1:4317` (default `4316` on macOS) and redirects `127.0.0.1` to `localhost` so WebAuthn passkeys work.
When `harness-tls` has issued a `mkcert` cert under `~/.config/harness/tls/`, the server runs HTTPS.
The UI (`harness/ui/app/` and `harness/ui/office/`) streams snapshots over SSE (`/api/events`) and exposes authenticated read/action endpoints (`/api/snapshot`, `/api/journal`, `/api/approvals`, `/api/action/<name>`). Working views: Inbox, Approvals (`#/approvals` — read-only history of approved, declined, and auto-approved decisions with reasons), Sessions, Worktrees, Proof bundles, Rules, Journal, Changes, Jobs, and Machine. High-risk actions require a fresh passkey tap.

PR watches record failed notices in `watches.last_state` separately from the last PR state.
The waker retries pending notices before it reads GitHub, even after a merge or close.
It waits at least a minute between retry batches and stops on acknowledgment or watch expiry (24 hours from creation).
An acknowledged notice does not repeat. A new head that fails the same check gets a new notice.

`startJobs()` (`harness/src/jobs/jobs.ts`) runs 12 built-in cron jobs (local timezone) and polls every 10 s for `job_run_now` requests and missed-schedule catch-up:

| Job | Schedule | Purpose |
| --- | --- | --- |
| `prune` | `0 3 * * *` | Prunes `journal` rows older than 14 days and runs `PRAGMA incremental_vacuum` |
| `waker` | `*/2 * * * *` | Polls open watches (PR merges, stalls, conflicts) and wakes owning sessions |
| `janitor` | `*/2 * * * *` | Kills runaway or orphaned test/build/dev processes |
| `sweep` | `*/30 * * * *` | Closes sessions idle `>= 6` h, removes clean pushed orphan worktrees, and runs `PRAGMA optimize` |
| `lease` | `*/5 * * * *` | Renews current unexpired unfrozen Den destination leases; marks overdue leases expired without reviving them |
| `sync` | `* * * * *` | Pushes pending `sync_outbox` journal and state batches to the cloud Worker when configured |
| `conflicts` | `*/5 * * * *` | Checks active worktrees for merge conflicts against the default branch (`checkConflicts`) |
| `correction-miner` | `0 9 * * 1` | Mines weekly `correction` rows and root-session anomalies (`>= 10` compactions, `>= 15` spawns, or `>= USD 50`), skips rules whose latest `harness/EXPERIENCE.md` entry is `rejected` within 14 days, and verifies proposals in a sandbox (eval test + whole-corpus and canary-seed replay from the trusted harness against a clean `origin/main` worktree, `<= 5` flips, no lost safety call or rule mode, no edit outside replayed files, no owner word not already in `harness/`) before committing to local branch `harness/miner-<date>` and writing the private report `miner-<date>.md`; it never pushes or calls `gh` |
| `canary` | `0 10 * * 1` | Runs bypass probes against the active guard rules, then asks the deny-all `text-only` agent for new test lines; a missing judge judgement or a failed model step is reported as `error:` |
| `gate-report` | `0 18 * * 5` | Writes weekly gate stats, 72 h GitHub outcomes, and nudge rate to `$HARNESS_STATE_DIR/reports/gate-YYYY-MM-DD.md` |
| `cost-daily` | `*/30 * * * *` | Prices OpenCode `claude-agent` and Claude Code tokens from `eval-fixtures/prices.json`; alerts once at USD 200/day |
| `cost-weekly` | `0 8 * * 1` | Writes weekly Monday spend report to `$HARNESS_STATE_DIR/reports/cost-YYYY-MM-DD.md` |

The miner and canary model calls run `opencode run --agent text-only` with no sandbox wrapper: the `text-only` agent denies every tool, and any tool event in the JSON stream fails the call. Only proposed code runs in the sandbox (`src/jobs/sandbox.ts`): on macOS `sandbox-exec` denies network, mach lookups, apple events and writes outside the temp dir, closes every dot folder in the home except what git, bun and the rules read, closes `.env` files, blocks signals to other processes, and allows exec only for bun and git; on Linux `bwrap` gives a read-only root with empty `/tmp`, `/var/tmp`, `/run` and home dot folders, its own process list and no network, then adds back what the code must read and may write (it cannot hide `.env` files by name or limit which programs run). If the sandbox is unavailable, or no usable corpus exists, the proposal is not verified, the miner writes the private report with every reason, deletes any empty branch, and reports `error:`; a rejected proposal is in the report with its edits and the test output; otherwise it keeps only verified proposals on the local branch for Alex to review and push.

## 13. CLI, binaries, and install

### Report local results on GitHub

When the harness sees a successful GitHub branch push, it reports local verification on the pushed commit.
No setup per repo is needed. These statuses do not replace CI or change merge rules.

Run the harness `verify` tool from a clean checkout before pushing. Sign in to `gh` on github.com with permission to write commit statuses.
Every repo gets `local/verification` if the ledger has eligible results for that SHA. The latest eligible rerun of each exact command counts. Any unresolved failure means `failure`, even if another command passed. A failure wins a tie in one run.

`harness/src/proof/report-status.ts` checks the proof digest. It uses only clean root runs with actual reruns and a green or red verdict.
Worker runs, snapshots, shortcuts, trivial-only runs, partial results and infrastructure errors do not count.
Only fixed status names and states go in a POST. No command, path or log goes to GitHub.

`harness/src/proof/auto-status.ts` needs a live foreground shell result with a call ID and one standard Git update line.
It skips events over 30 seconds old, commands over 4,096 characters and output over 65,536 characters. Reporting stops above 500 non-worker bundles for one SHA rather than dropping older failures.
Use a separate `git push`, `git push -u origin branch` or `git -C /path/to/worktree push origin HEAD:main`.
The hook supports a literal `cd dir && git push`, named remotes and simple branch names. It checks the single push URL against Git's `To` line. It skips credentials in URLs, other hosts, dry runs, deletions, multiple refs, quiet or ambiguous output, replay and `HARNESS_NO_GH=1`.
The hook captures the SHA before worktree cleanup. A background process checks the exact branch tip on github.com before posting. A mismatch, missing proof or failed request cannot fail the push. Check the commit on GitHub if a status is missing.

`acastro2/setup` also gets these named statuses. Run each command alone or list only commands from this table. An earlier command can change the verification checkout.

| Command | GitHub status |
| --- | --- |
| `mise run check` | `local/check` |
| `mise run test` | `local/test` |
| `./mise-tasks/check lang-check` | `local/lang-check` |

Repeated or ambiguous commands get no named status. For a manual check or retry in a clean `acastro2/setup` checkout:

1. Run `bun harness/bin/harness.ts report-status`. Expect a local preview with the SHA and eligible results, or a nonzero exit if none qualify. This makes no GitHub request.
2. Run `bun harness/bin/harness.ts report-status --publish` only to publish again. GitHub must show `HEAD` at a branch tip. Expect `Published` and a result per status. If a request fails, earlier posts may still have succeeded.

### Entry points

| Entry point | Purpose |
| --- | --- |
| `harness/bin/harness` | Runs `harness/dist/cli.aot` via `--aot-program-file` when compiled, else `harness/src/cli.ts`: `harness requests` (read-only), `harness approve <sha8>` (requires `/dev/tty`, typed digest, and Touch ID on macOS), `harness open [--hours N] [--dry-run]` (opens in-progress OpenCode chats as Rex tabs, waiting first; no TTY needed), and `harness transfer <prepare|stage|release|activate|cancel|lease-status|renew|reclaim> ...` (prints clean JSON to stdout) |
| `harness/bin/harness-rollback` | Out-of-band rollback to the previous verified `applied/<sha>` tree without depending on installed hooks |
| `harness/bin/harness-service` | Installs, uninstalls, or checks the `harness-serve` user service (`systemd --user` on Linux, LaunchAgent on macOS) |
| `harness/bin/harness-serve-run` | Execs `bun` against `~/.local/state/harness/current/harness/dist/serve.aot` (`--aot-program-file`) when compiled, else `src/serve/main.ts`, so `harness_apply` takes effect on restart |
| `harness/bin/harness-tls` | Issues or checks the `mkcert` localhost TLS certificate in `~/.config/harness/tls/` |
| `harness/bin/hook` | POSIX `/bin/sh` fail-closed wrapper for Claude Code `PreToolUse` hooks (accepts `--aot-program-file <file.aot>` or `<script.ts>`) |
| `harness/src/compile.ts` | Compiles `guard-lite.ts`, `src/adapters/claude.ts`, `src/cli.ts`, `src/mcp/agent.ts`, and `src/serve/main.ts` to `harness/dist/*.aot` with Bun 1.5.0 (`--no-compile-runtime --compile-in-place`); run automatically during `harness_apply` |
| `harness/src/install.ts` | Writes Claude Code hook entries (using `--aot-program-file dist/*.aot` when present, else `.ts`) and the OpenCode plugin shim (`opencode-plugin.ts` stays `.ts`) from `harness/src/manifest.ts` |

`harness/src/install.ts` updates OpenCode V2 `mcp.servers.harness.command` (and V1 `mcp.harness.command`) using `{env:HOME}` so `opencode.jsonc` stays portable across macOS and Linux.

## 14. Verification, evals, and what not to do

Run targeted checks from `harness/` (run `bun install` inside a fresh worktree's `harness/` folder first):

```bash
# Type-check, lint, format-check, and compile AOT entrypoints (Bun 1.5.0)
bun check && bun lint && bun fmt --check
bun src/compile.ts

# Run the one happy-path E2E test (sets SETUP_TEST_SCOPE=repo for the whole path)
../mise-tasks/test

# Run the autoresearch safety guard against the v2 labeled fixture
bun src/eval/guard.ts --fixture labeled-v2.jsonl

# Compare guard decisions against recent journal history before harness_request
bun src/eval/replay.ts diff

# Read the live ledger safely without taking a write lock
sqlite3 -readonly -safe ~/.local/state/harness/ledger.db "select id, mode, wrong_today from rules order by id;"
```

### Load and conflict stress (`harness/src/eval/stress.ts`)

The stress script measures hook load and conflict-job background work in temp HOME and ledger directories. It never touches the live ledger.

```bash
cd harness && bun src/eval/stress.ts
# Compare the 100-tick conflict scenario against a clean base checkout (read-only on that checkout)
cd harness && bun src/eval/stress.ts --compare /path/to/clean-base
```

Output:
- One line per process level and root, labeled `base` and `current` when `--compare` is given: `1`, `8`, and `32` processes run `100` `core.decide` `tool.before` calls each, with a fixed harmless read/shell mix and a shared fresh temp ledger per level. It prints successful `n` out of calls, `calls/s` for successful calls only, `p50`, `p95`, `p99` in ms, `errors`, journal `rows`, journal chain state, and wall seconds. Each child gets a 30 s timeout and refuses to run without the driver's temp HOME and ledger env.
- `conflict base` and `conflict new`: fetch counts by worktree path, sends by session owner, and journal rows for `worktree.sync_failed` and `conflict.overlap` over 100 fake-clock ticks (5 min each). The scenario uses ULID-sized worktree IDs and `ses_` session IDs: a dead worktree with a healthy sibling in the same repo (dead first), and a separate overlapped pair with one reachable and one unreachable owner.
- `sync reset`, `retry 24h`, and `overlap change`: checks that a successful sync resets the failure count, that the dead worktree and unreachable overlap owner retry after 24 h, and that changed files or a changed owner notify again.
- Exit 0 means 0 errors, all expected journal rows present, a valid journal chain, and the conflict limits below. Any error or journal loss exits nonzero. Temp dirs are removed.

Limits (2026-12-29, `harness/src/waker/conflicts.ts`):

| Rule | Limit |
| --- | --- |
| Dead worktree fetch retry | At most 5 failed sync attempts per worktree in 24 h, with a 1 h cooldown between attempts. A successful sync resets the count. Healthy worktrees are fetched once per repo per tick, and a failed fetch is not cached for the repo. |
| Overlap notice per owner | One notice per reachable owner per pair, file set, and owner while unchanged. |
| Unreachable overlap owner | Retry after a 1 h cooldown, at most 5 attempts per pair, file set, and owner in 24 h. |
| Overlap change | Changed files or a changed owner sends a new notice. |
| Overlap state | Loaded lazily only after a branch conflict, with one indexed `journal(event, time)` query over the last 30 days; state expires after 30 days. Keyed by `pair_hash` (sha256 of sorted worktree ids) and `files_hash` (sha256 of the sorted raw file list, so scrubbed paths compare equal), with the owner in the journal `session_id` column. No sync journal scan when there are no active worktrees. |

Verify: `cd harness && bun src/eval/stress.ts`.

### What not to do

- **Do not edit files in `/home/acastro20.guest/.agents/skills`.** `main-checkout-write` denies writes in the main checkout; create a worktree with `worktree_new`.
- **Do not touch `~/.local/state/harness/ledger.db` in probes or tests.** Always pass a temporary `HARNESS_STATE_DIR` so test data never enters the live hash chain.
- **Do not read `ledger.db` without `-readonly -safe`.** `ledger-write` denies plain `sqlite3` calls to prevent accidental writes or WAL lock contention.
- **Do not run `git apply`, pull, or reinstall `harness-serve` by hand.** Use `harness_request` and `harness_apply` so `current`, `rules`, and the service restart stay in sync.
- **Do not add tests.** This repo keeps one happy-path E2E, `harness/tests/setup.test.ts`; prove other changes by running the command or a probe.
- **Do not ask Alex to type `HARNESS-OK` when `harness_apply` works.** Call `harness_apply` directly so the host question tool or elicitation handles approval.

## 15. Security hardening (2026-12)

**Archive (2027-01-01):** the `harness/tests/*.test.ts` files named in this section were removed in the repo-wide switch to one happy-path test (`mise run test`). The guard code paths in the table remain; the test files no longer exist.

The `sec-fix-all` branch closes audit gaps across shell parsing, path checks, push gates, identity, adapters, approvals, apply/config-apply, jobs, and dashboard auth.
Each change keeps existing workflows working while failing closed when a guard cannot verify a target or caller.

```mermaid
flowchart LR
  Call[Tool call or MCP] --> Parse[Shell / path / Code Mode inspect]
  Parse --> Auth[nonRoot + state-bound grants]
  Auth --> Gate[push-gate / verify / apply checks]
  Gate --> Journal[Scrubbed ledger + untrusted CI fence]
```

| Area | What changed (deny or warning) | Safe alternative | Code and test |
| --- | --- | --- | --- |
| Dynamic command words | Unresolved variable or expansion in the command word (`${u:-rm}`, `env $c`, `/bin/$c`) fails `opaque-exec` (`The harness cannot see what this runs...`) when it hides a guarded or unresolvable command | Use a literal command name or path (`$(mise which bun)` remains allowed unless invoking a protected harness target) | `harness/src/shell/parse.ts`, `harness/tests/sec-l01-shell.test.ts` |
| `claude -p` / agent CLI streams | `claude`, `opencode`, or `codex` reading a prompt from a pipe, `< file`, or `<(...)` fails `opaque-exec` (`<prog> reads its prompt from ...`) when the stream is not literal | Pass the prompt as a literal inline argument | `harness/src/shell/parse.ts`, `harness/src/shell/rules.ts`, `harness/tests/sec-l01-shell.test.ts` |
| `~/.config/opencode/bin` | Direct shell or file writes to `~/.config/opencode/bin` (such as `jev-mcp`) fail `harness-config-write` (`This file is protected...`) | Manage config JSON via `config_request` / `config_apply` and binaries via their installer | `harness/src/shell/paths.ts`, `harness/src/shell/rules.ts`, `harness/tests/sec-l01-shell.test.ts`, `harness/tests/sec-l02-paths.test.ts` |
| Main `.git/*` and symlinks | Writes into the main checkout `.git/*`, `--git-dir`/`--work-tree`/`GIT_DIR`/`GIT_WORK_TREE` targeting a main checkout, symlinks into a main checkout or `ledger.db`, and symlinked `.harness/HANDOFF.live.md` are denied (`main-checkout-write` or `ledger-write`) | Create and work inside a linked worktree via `worktree_new` with normal paths | `harness/src/policies/worktree.ts`, `harness/src/shell/paths.ts`, `harness/src/worktree/handoff.ts`, `harness/tests/sec-l02-paths.test.ts` |
| Push gate and `verify` | `push-gate` (`Verify first: call verify; the harness needs a green bundle for this exact commit to land on main.`) checks all pushes, explicit refspecs, chained non-doc pushes, and denies `--all` / `--mirror`; `verify` uses structural `parse()` to mark trivial commands `partial`; `landOnPush` records `land` only when session-owned, non-dry-run, and remote matches `HEAD` | Run `verify` with real acceptance commands for `HEAD`, then push one target branch/refspec | `harness/src/proof/gate.ts`, `harness/src/proof/verify.ts`, `harness/src/core.ts`, `harness/tests/sec-l03-push.test.ts` |
| `approve_command` binding & `gh api` | Grants bind to target state (PR `headRefOid` + `--match-head-commit`, branch/worktree SHA, `--body-file` SHA-256), re-check the approval gate on execution, reject `gh api` `--input` / `@file` (`Refused: opaque file payloads...`), route `gh api .../merges` and GraphQL merges through gates, show verified PR metadata and optional `what` on a `What:` line directly under `Why:`, and strip control/ANSI/bidi chars from `reason` and `what` (max 300 chars each); stale state returns `Refused: target state changed while waiting for confirmation...` | Pass inline `-f` / `-F` fields to `gh api`, use `gh pr merge` through `approve_command`, and re-ask if the target changed | `harness/src/worktree/command.ts`, `harness/src/mcp/agent.ts`, `harness/tests/sec-l06-approve.test.ts` |
| `harness approve` on Linux | `harness approve <sha8>` is refused on non-macOS hosts (`Refused: harness approve requires macOS Touch ID and is disabled on this OS...`); TTY previews strip ANSI/control/bidi chars | Approve via `harness_apply` (question tool or elicitation), the dashboard passkey, or macOS `harness approve` | `harness/src/cli.ts`, `harness/tests/sec-l06-approve.test.ts` |
| `config_apply` repo and hook checks | Refuses config patches if `HEAD` is ahead of `origin/main`, if files are renamed/copied/deleted, or if post-patch JSON/JSONC sets `disableAllHooks: true`, `allowManagedHooksOnly: true`, or modifies harness hooks, plugins, or MCP entries | Push or reset the config repo so `HEAD` matches `origin/main` and patch only non-harness keys | `harness/src/proof/config-apply.ts`, `harness/tests/sec-l07-apply.test.ts` |
| Pinned apply, rollback, and evals | `harness_request` / `harness_apply` pin to the installed `git-common-dir` repo (`unpinned repository...`) and always diff against the installed tree; a stale stored `harness_repo` (missing or not a git repo) is treated as unset and overwritten on the next successful apply; `harness-rollback` swaps `<state>/current` and restarts `harness-serve`; `replay.ts` isolates child env (`HARNESS_NO_GH=1`, temp `HOME`); `guard.ts` loads fixtures from `LIVE_ROOT` | Run `harness_request` / `harness_apply` from worktrees of the pinned harness repository | `harness/src/proof/apply.ts`, `harness/bin/harness-rollback`, `harness/src/eval/replay.ts`, `harness/src/eval/guard.ts`, `harness/tests/sec-l07-apply.test.ts` |
| Root-only MCP and `nonRoot` | Shared `nonRoot()` covers `parentSession`, `agent_id`, `sessions`, `workers`, and in-flight tool rows; `ROOT_ONLY` tools (`harness_request`, `harness_apply`, `config_request`, `config_apply`, `approve_command`, `wrap_up`, `agent_message`) deny workers (`<tool> is only for root sessions...`); OpenCode plugin no longer mutates `input.session` before `guardMcp` | Return `NEEDS PARENT` from workers so the root session runs privileged MCP tools | `harness/src/policies/root.ts`, `harness/src/policies/mcp.ts`, `harness/src/adapters/opencode-plugin.ts`, `harness/tests/sec-l04-identity.test.ts` |
| Adapter fallbacks and Code Mode | `guard-lite.ts` and adapters fail closed when core is unavailable (`harness unavailable: harness MCP calls...`, `subagent spawns...`, `fallback guard failed...`); a forced `worktree_remove` is denied (`destructive-git`) at the tool-call boundary with the real arguments; Code Mode `execute` code is inspected only for shell commands, dashboard-port fetch (`page-port`), and GitHub deletes | Call `worktree_remove` without `force: true` and read state via `harness_status` | `harness/guard-lite.ts`, `harness/src/adapters/claude.ts`, `harness/src/adapters/opencode-plugin.ts`, `harness/src/policies/guard.ts`, `harness/tests/sec-l05-adapters.test.ts` |
| `keep_process`, `wrap_up`, waker, and journal | `keep_process` rejects ancestor PIDs, PIDs kept/owned by another session, or PIDs outside the session tree/folder; `wrap_up` allows doc paths only in session-registered repos (`Doc "..." repo (...) is not a repository registered for this session.`); `waker` wraps failed CI logs in an untrusted fence; `journal.ts` scrubs strings on write | Manage only PIDs started by the active session and commit docs inside a session repo/worktree | `harness/src/policies/processes.ts`, `harness/src/policies/wrapup.ts`, `harness/src/waker/waker.ts`, `harness/src/ledger/journal.ts`, `harness/tests/sec-l08-jobs.test.ts` |
| HTTPS cookies and `egress` advisories | Dashboard cookies add `; Secure` on HTTPS requests; `egress` (`advise` mode) warns on proxy/`--resolve`/`--connect-to` flags, bare public-TLD hosts, `Bearer`/PEM/assigned secret shapes, and outbound MCP calls (`browse_navigate`, `exa_*`, `webfetch`/`websearch`, `slack_*` writes, `m365`/`google` writes); `*.myqlocal.com` is allowlisted | Check `egress.warning` rows when sending data off-machine; local-only tools and `*.myqlocal.com` do not trigger egress | `harness/src/serve/auth.ts`, `harness/src/serve/server.ts`, `harness/src/policies/egress.ts`, `harness/tests/sec-l09-serve.test.ts` |
| `auto-merge` deps/Docker gate | `evaluateAutoMerge` treats dependency manifests, lockfiles, and Dockerfiles as sensitive on every repo (`bt-*` and `builder-hub` included, 2026-12-18) | Approve PRs touching manifests, lockfiles, or Dockerfiles with a human tap | `harness/src/worktree/auto-merge.ts`, `harness/tests/auto-merge.test.ts` |
| `verify` base `./verify` | `verify.ts` detects `repoVerify` from `base` (`repoVerifyAtRev`) and restores executable `verify` from `base` unless declared in `testsIntended` (2026-12-18) | Keep `./verify` in `base` so workers cannot weaken it on their branch | `harness/src/proof/verify.ts`, `harness/tests/verify-base.test.ts`, `harness/tests/proof.test.ts` |

`push-gate` also judges `gh api` calls that move or create a branch, force-update a branch, write a non-doc contents path, POST a repo merge, or run GraphQL `createCommitOnBranch` / `createRef` / `updateRef` / `updateRefs` / `mergeBranch`; it decodes and normalises paths, allows a variable write path only for a literal non-code resource, and requires the same green `verify` bundle as `git push` while pointing to `approve_command`.

## 16. Den VM session transfer

`harness transfer` moves one session's workstream between two independent Den VM ledgers without copying SQLite rows or any grant, permission, process, token, or approval. Each step prints one JSON object on stdout and errors go to stderr.

```mermaid
sequenceDiagram
  participant Src as Source VM ledger
  participant Den as Den coordinator
  participant Dst as Target VM ledger
  Src->>Den: prepare <session> <id> -> token, verification key, payload, worktree
  Note over Src: source prompt and tool calls are frozen
  Den->>Dst: stage <new-session> <id> <worktree> (prepare JSON stdin)
  Note over Dst: target is frozen; signed destination challenge returned
  Den->>Src: release <session> <id> (stage JSON stdin) -> signed JSON receipt
  Note over Src: verified challenge bound as single confirmation; source stays frozen
  Den->>Dst: activate <new-session> <id> (receipt JSON stdin)
  Note over Dst: signature and local staged identity checked, workstream restored, target unfrozen
```

- `prepare` requires an existing source session, selects the source session's single owned active worktree (refusing if it owns multiple), and builds a portable payload with only `title`, `objective`, and `steps`. It refuses when the source has an active worker, mints a transfer-specific Ed25519 signing key (private key stays on the source ledger), and stores a fresh random preimage locally with its hash commitment.
- `stage` reserves only a fresh new-session with no prior history or owner. A pending fresh import stays frozen even when the prepare is refused; an existing unrelated session is rejected without being frozen. One transfer ID per target is allowed. Stage returns a signed, persistent destination challenge bound to that ledger's random challenge and destination key, even when two destinations stage the same prepare with the same target session id.
- `release` requires the stage JSON on stdin and verifies it against the source commitment and verification key. The first valid stage binds the irreversible release to exactly one confirmation only while the source lease is transferable; a repeat call with the same confirmation returns the identical signed receipt even after lease expiry, and another confirmation is rejected. `cancel` reopens the source only before release without activating an expired owner; the destination stays frozen.
- `activate` requires the matching destination freeze for the transfer, checks the receipt signature with the transfer verification key stored at stage, requires the receipt destination key and challenge to match the local staged identity and commitment, restores the workstream, steps, and target worktree row on the target ledger, unfreezes only the activated target session, and creates its 900 s ownership lease with a fresh random epoch on `transfer_leases` (`018_den_lease.sql`).
- Lease commands print JSON `{state, epoch, expiresAt}` (`expiresAt` is Unix ms): `lease-status <session>`, `renew <session> <epoch>`, and `reclaim <session> <epoch>`. `lease-status` reports `active` only for the current unexpired unfrozen destination owner, `expired` for a row that is timed out or no longer the current owner (such as an earlier source after an onward move), and `none` only when no row exists. Renew extends an unexpired current lease to `now + 900000` ms and rejects stale epochs, frozen/released sources, and late renewal at or after expiry. Reclaim works only on the exact current destination at its stored epoch after expiry, and atomically rotates the epoch into a fresh 900 s lease. Local sessions with no lease row are never touched.
- Expiry blocks prompts and tools through `transferFreeze` in `harness/src/policies/transfer.ts`, and blocks `prepare` and the first `release` on the expired session. Cancel of a prepared transfer and a same-confirmation release retry stay allowed without reactivating the expired owner. The `lease` job in `harness/src/jobs/lease.ts` runs every 5 minutes through `startJobs()` / `harness-serve` (`*/5 * * * *`) and renews only current unexpired unfrozen destination leases. It marks overdue leases expired and never revives an expired owner.
- Prior freeze rules are preserved: `prepare` freezes the source, `stage` freezes a pending destination, `release` keeps the source frozen, and `cancel` reopens the source only before release. After an onward move or release, old sources and old epochs cannot renew, reclaim, or reopen.
- Recovery limits: leases are enforced only in each VM's own ledger with that VM's local clock. There is no offline global failover, no cross-VM lease arbitration, and no heartbeat or fencing token outside the ledger. If the owner VM is unavailable, another VM cannot reclaim its session because it has no matching lease row or epoch. If an owner is unreachable, the session stays blocked locally at expiry; recovery needs access to that destination ledger to reclaim the exact expired epoch (or an operator decision to stage a fresh transfer). An expired owner is not killed, and tools it started before expiry may still run. No two VMs coordinate clocks, so clock skew shifts the local expiry boundary.
- `runTransfer(args, input)` in `harness/src/transfer.ts` is the programmatic entry point. Enforcement runs through `decide()` in `harness/src/core.ts` via `transfer_freezes` and expired `transfer_leases` checks in `harness/src/policies/transfer.ts`, independent of the kill switch. The CLI validates argument counts, rejects malformed input, and bounds stdin to 256 KiB.

## 17. Cloud history sync

The harness syncs append-only journal rows and current state snapshots from every machine to one Cloudflare Durable Object in Alex's personal account. The local ledger stays the source of truth, so sync never blocks a tool call. No login or SSO is needed on machines: each machine uses one bearer token in `~/.config/harness/sync.json` (`0600`), mapped to a `machine_id` by a SHA-256 hash in Worker secret `SYNC_TOKENS`.

```mermaid
flowchart LR
  L[(ledger.db)] -->|triggers copy rows| O[(sync_outbox)]
  O --> J[harness serve sync job]
  J -->|POST /v1/ledgers/:ledger/ingest| W[Worker harness-sync]
  W --> D[(LedgerDO SQLite)]
```

- Local code: `harness/src/sync/protocol.ts`, `harness/src/sync/config.ts`, `harness/src/sync/client.ts`, `harness/src/sync/history.ts`, `harness/src/sync/export.ts`, migration `harness/src/ledger/migrations/020_sync.sql`, CLI `harness/src/cli.ts`, job in `harness/src/jobs/jobs.ts`.
- Cloud code: `harness/cloud/src/index.ts`, `harness/cloud/src/ledger-do.ts`, `harness/cloud/src/archive.ts`, `harness/cloud/src/auth.ts`, `harness/cloud/cloudflare.config.ts`, probe `harness/cloud/scripts/probe.ts`.
- Commands: `harness sync`, `harness sync status`, `harness sync export --out FILE`, `harness sync setup --endpoint URL [--ledger NAME] [--machine NAME]` (token on stdin), `harness history [--limit N] [--machine ID] [--event NAME] [--before MS] [--json]`.
- `harness history` and `harness sync export` use a read token from `HARNESS_READ_TOKEN` or `~/.config/harness/read-token` (`0600`); they never use the machine write token.
- The `sync` job runs every minute through `harness serve` and skips when no config exists. `prune` can delete local journal rows because the outbox keeps an unsynced copy.
- Size limits: the Worker ingest body limit is 6 MB (`SYNC_MAX_BODY_BYTES`). The client batches at most 500 outbox rows or about 900 KB, allows one larger row alone up to `SYNC_MAX_BODY_BYTES - 4096` (5,995,904 bytes), and throws with the outbox seq and size for a row over that hard limit or a batch over 6 MB. Journal writes cap non-verbatim `prompt_text`/`reason` and `data_json` at 200,000 UTF-8 bytes; `data_json` over the cap becomes `{truncated, bytes, sha256, preview}`. Verbatim rows are never truncated and throw before insert when the wire row would exceed 5,500,000 bytes.
- Ingest writes journal rows hot into the DO `journal` table with the stream cursor in one transaction. A retried batch returns `journal_duplicates`; a gap or fork returns 409 and writes nothing. Ingest does not write R2.
- When the hot table passes `ARCHIVE_MAX_ROWS` (default `500000`), `maybeArchive` moves the oldest rows to dated, never-rewritten R2 objects (`journal/<machine_id>/<stream_id>/<YYYY>/<MM>/<DD>/<first_seq>-<last_seq>.jsonl`). It calls `head` and skips an existing key. It deletes DO rows only after every put succeeds, with manifests inserted in the same transaction.
- Legacy manifests with the old 3-segment key `journal/<stream_id>/<first>-<last>.jsonl` rehydrate into the DO on each ingest (at most 20 per ingest, before archive). The R2 object is deleted only after the compact commit; a missing object keeps the manifest and records `archive_error`. `status` shows `legacy_batches_pending`.
- `history` reads hot rows with one indexed query and reads cold R2 objects only when needed, at most 20 newest manifests per request. `GET /v1/ledgers/:ledger/export` exports full journal rows or state rows with paging cursors.
- `harness sync export` pages every stream and all state into one JSONL file and checks each stream chain across pages.
- Deploy only from `harness/cloud`: `cf deploy`; set secrets `SYNC_TOKENS` and `READ_TOKENS` with `cf workers secrets update SYNC_TOKENS --worker harness-sync` and `cf workers secrets update READ_TOKENS --worker harness-sync`. Create the archive bucket with `cf r2 buckets create --name harness-sync-archive`.
- Live Worker: `https://harness-sync.alexandre-castro.workers.dev`.
- Spec: `docs/specs/harness-cloud-sync.md`. Local proof: `cd harness && bun cloud/scripts/probe.ts`.

Do not store Cloudflare account tokens or the bearer token in the repo or command history. Rotate a machine token by removing its hash from `SYNC_TOKENS` and redeploying the secret.
