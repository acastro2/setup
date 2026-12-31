# HANDOFF: harness

Updated: 2026-12-31 14:17 CST, base [fbe75df](https://github.com/acastro2/setup/commit/fbe75df2a3cb7713ba8b9a6698972b7bc502713f) (prompting, Jev and worktree checks)

## 2026-12-31: Prompting, Jev and worktree overlap

A missing confidence must not trigger a retry. A correct last message does not prove that the user got one JSON answer.
See the [rule table](README.md#4-rules) and [self-evaluation report](README.md#self-evaluation-report).

`src/policies/contracts.ts` checks the request and reply. OpenCode uses the current context. Claude Code uses the end of the transcript.
Neither live hook holds back the reply. Check `strict_output.unavailable` before comparing error counts.

Run `cd harness && bun test tests/task-contracts.test.ts tests/smart-stop.test.ts tests/self-eval-evidence.test.ts`.
Expect zero failures. Use synthetic records only. A finish choice at 0.79 cannot force another reply on its own. At 0.80 it can.
Try an ordinary repository scout and a supplied-record check with an explicit exclusion. Only the second must use the isolated helper.
Never send a second answer to repair text that already reached the user.

Check worker alerts and scout privacy together. [The first redaction change](https://github.com/acastro2/setup/commit/8b19360587862d962b27a354f3cb8ee71be15e13) hid the objective from Claude alerts.
Run `cd harness && bun test tests/nowrite-nudge.test.ts tests/task-contracts.test.ts`.
Expect the parent to see the ordinary worker's objective after 60 calls without a file change. Keep scout records out of tool metadata.

Run `bun src/eval/stress.ts` from `harness/` to check notice delivery and retries. A clean branch at the base needs no peer alert.
Keep dirty and untracked work in the comparison. Do not suppress conflicts with the base.

## 2026-12-31: Configured spawn model and coding load evidence

- **Why:** OpenCode 2.7 selects an omitted `model` as override > agent > inherited, so a new `general` call needs a role contract instead of a copied model string. The old `inject-coding` counted attempts, parent loads and partial reads as a load and did not isolate Claude subagents.
- **What changed:** `harness/src/policies/spawn.ts` (`ROLE:` lookup against trusted `ctx.agent.list()`), `harness/src/adapters/opencode-plugin.ts` (trusted agent list and call ids), `harness/src/policies/worker.ts` (records effective model), `harness/src/policies/coding-evidence.ts`, `harness/src/policies/inject.ts`, `harness/src/core.ts` (successful `tool.after` evidence, actor isolation, compaction reset). `harness/README.md` updated.
- **Limits:** A missing or throwing agent list denies the spawn with no fallback model. Hosts without `tool.after`/PostToolUse success metadata leave coding load unknown (advisory reminder may repeat). Reload the OpenCode plugin before live use.
- **Check:** `cd harness && HARNESS_STATE_DIR=$(mktemp -d) bun test tests/configured-spawn.test.ts tests/coding-evidence.test.ts tests/inject-compaction.test.ts`, then from the repository root: `./mise-tasks/check harness-check && ./mise-tasks/check harness-lint && ./mise-tasks/check harness-fmt && git diff --check`.
- **Do not:** add a fallback model when the lookup fails; make coding evidence block edits; edit tests.

## 2026-12-31: Short terminal wrap-up

State: the terminal shows the result, proof, shipped links and any open or later work. The `session.wrapup` record keeps the details. On 2026-12-31, six display checks failed on the old format. All 18 wrap-up tests passed on the new format. All 24 synthetic replay decisions matched.

Next: run `cd harness && HARNESS_STATE_DIR=$(mktemp -d) bun test tests/wrap-up.test.ts`. A line break in the input must not move proof off the second line. Keep the original line breaks in the record. Read it with `harness_query report=session target_session=<id>`.

## 2026-12-31: Repo handoff guidance

State: [repo handoff guidance](README.md#repo-handoff-guidance) replaces the standalone skill. On 2026-12-31, 40 checks passed through `src/adapters/claude.ts` and `src/adapters/opencode-plugin.ts`. In a linked worktree, the prompt named the worktree's file, not the main checkout's file. All 24 synthetic tool decisions matched the installed version.

Next: after apply, check Claude Code at startup, OpenCode on its first prompt and both after compaction. Use a temporary `HARNESS_STATE_DIR` and a test repo. Expect `Repo handoff: HANDOFF.md` before `docs/HANDOFF.md` in the lookup order. Expect no file contents. The harness still generates `.harness/HANDOFF.live.md` separately.

## 2026-12-31: Keep verification, notifications and goal proof separate

Worker checks now stay with the registered checkout. The harness rejects unclear mappings before dispatch.
PR watches retry failed notices. The poll limit counts calls to the same target, not the calls it denied.
`harness_query(report="self_eval")` reports `goals` separately from session totals. A wrap-up alone proves neither delivery nor success.

Run from `harness/` after `bun install --frozen-lockfile`:

```sh
bun test tests/worker-pending.test.ts tests/waker-next-step.test.ts tests/poll-loop.test.ts tests/self-eval-evidence.test.ts
```

Expected: 0 fail. Neither `exit 0;` nor `command exit 0` can serve as a check or a label.
The harness must keep a shell group and its `|| exit 1` fallback together. It must reject the same group in a result.
Check that a quoted `PASS` cannot override a real `FAIL`. A quote can span lines, nested lists or message parts.
An inline example such as `<code>` or a literal fence inside `<pre>` must not hide a real verdict in the next paragraph.
A verdict inside `<q>` does not count. A closing tag inside an HTML comment does not end the quote.
If a new prompt comes between `VERDICT:` and `PASS`, neither goal gets credit.
The third fetch in one checkout must hit the limit even if the command switches from `cd ~/fixture` to `git -C ~/fixture`.
For `gh run list`, check three directories. Without `-R`, each gets its own count. With the same `-R owner/repo`, they share one count.
Use synthetic inputs. Never replay recorded user commands against a real checkout.
In the offline replay, 28 of 28 cases ran both required checks and returned the right verdict, up from 12 of 28.
None of 25 reversed launch pairs switched checkouts. All 25 switched on `154865f`.
These are fixture results, not a measured change in user task completion.

After an approved apply, compare `readlink ~/.local/state/harness/current` with the approved SHA.
Run the same four tests from `~/.local/state/harness/current/harness/` to check the installed copy.
Check that `goals.started` equals `successes + failed + unknown`. See [the report rules](README.md#self-evaluation-report).

## 2026-12-30: pr-body gate requires `writing/references/pr-description.md` (`writing-skill`)

- **Why:** after `/writing` folded the old writing skills, the `pr-body` guard matched any `references/pr-description.md`, so reading the 3-line `coding/references/pr-description.md` forward passed the gate without the standards.
- **What changed:** `harness/src/policies/prbody.ts` now checks for `writing/references/pr-description.md` in the journal and names `~/.agents/skills/writing/references/pr-description.md` in `PR_BODY_MSG`. `harness/src/policies/inject.ts` `UNTIL_LOADED` names `writing/references/pr-description.md`. `harness/README.md` updated. Structured `--body-file` and other guard behavior are unchanged. The `coding/references/` forwards stay for old links only.
- **Check:** `cd harness && HARNESS_STATE_DIR=$(mktemp -d) bun test tests/false-denies.test.ts`. For `guardPrBody`, check the same unstructured `gh pr create` input with three session histories: no read and the coding forward must be denied, the writing path must pass.
- **Do not:** widen the match back to any `references/pr-description.md`; the gate needs the real standards file.

## 2026-12-30: research-only stop skips the wrap-up nudge (`research-stop-scope`)

- **Why:** A root session that only delegated read-only research still got the wrap-up nudge, asking for live production proof of work it never did.
- **What changed:** `harness/src/policies/wrapup.ts` `hasRealWorkThisTurn` ignores `workers` rows created this turn when `workers.agent` is a configured read-only research role: `scout`, `explore`, `archeologist`, `advisor`, `advisor-astra`, `smart`. The role comes from the worker row, not prompt keywords. `ask-claude` is not in that set because it runs the Claude CLI. A missing or unknown role fails closed. Successful root edits, writes, and `git commit` commands count as real work, so mixed turns still nudge; failed edits and commits do not count. Pushes, bundles, proof, approvals, live workers, and other work still count.
  - Gates unchanged: `wrap_up` refusals, verifier gate, docs gate, outcome check, and live-worker/process checks.
- **Check:** `cd harness && bun test tests/wrap-up.test.ts` (18 pass).
- **Do not:** add `general`, `ask-claude`, `verifier`, `test-writer`, or `babysitter` to the research role set; they run commands or change or drive real work.

## 2026-12-29: cost of success, verified-tree snapshot, retry trial (`harness-cost-of-success`)

- **Why:** `self_eval` counted a wrap-up as done, so cost could not be compared with real success. A verifier verdict pointed at no commit. Failed work always went back to the same worker.
- **What changed:**
  - `harness/src/eval/self.ts`: `evidence` (`verified|merged|failed|unknown`), `successes`, `weighted_tokens`, `weighted_per_success`. The newest evidence wins. An `infra` bundle is ignored.
  - `harness/src/proof/snapshot.ts`, `harness/src/policies/table.ts`: a verifier spawn with a `WORKTREE:` line keeps that tree under `refs/harness/verified/`. No line, no snapshot.
  - `harness/src/proof/retry-trial.ts`: a red or partial `general` verdict gets one arm, `same` or `fresh`. Off: `HARNESS_RETRY_TRIAL=off`.
  - `harness/src/policies/poll.ts`, `harness/src/proof/gate.ts`, `clients/opencode/AGENTS.md`: deny messages say what to do next.
- **State:** Merged in PR #42 (`1405443`), applied on this Mac (apply `01MB2CT8V6VB6QW1AC3YGK3BSZ`). Live proof: `harness_query(report="self_eval")` returns `evidence`, `successes` and `weighted_per_success`; a real verifier spawn recorded `worktree`, `head` and `snapshot`. The retry trial has no data yet.
- **Check:** `cd harness && mise x bun@1.5.0 -- bun fmt --check && bunx tsc --noEmit -p . && bun test tests/self-eval-evidence.test.ts tests/verified-snapshot.test.ts tests/verifier-gate.test.ts tests/proof.test.ts tests/poll-loop.test.ts tests/verify-base.test.ts`
- **Next:** read the retry trial with the query in `harness/README.md` after a few weeks of data.
- **Do not:** treat reverts as checked, or `git push --mirror` this repo (it publishes `refs/harness/`).

## 2026-12-29: `coding` reminder comes back after a compaction (`coding-after-compaction`)

- **Why:** A compaction drops the text of a loaded skill, but the harness still counted `coding` as loaded and never reminded again. In 14 measured cases, only 1 session loaded it again before the next code edit. Workers also ignored a reminder that only said "load the skill": 24 of 25 edited code first.
- **What changed:**
  - `harness/src/core.ts`: every compaction leaves a `session.start` row with `data.source = "compact"`, also when there was nothing to restore.
  - `harness/src/policies/inject.ts`: `inject-coding` looks only at rows after the last compaction of that session. Both reminder texts now carry the must-do rules (`UNTIL_LOADED`).
  - `clients/opencode/opencode.jsonc`: 14 skills that Claude Code syncs are hidden in OpenCode. `skills/`: the 13 `threejs-*` skills are gone, and the README groups the rest by category.
- **Check:** `cd harness && bun test tests/inject-compaction.test.ts` (4 pass).
- **Do not:** put rule id `compact-state` on a row that restored nothing: it changes the "compacted N times" count. Do not compare by `time`: two rows can share a millisecond; use `seq`.
- **Limits:** the reminder does not block an edit. Whether workers follow the longer text is not measured yet.

## 2026-12-28: Fast guard on macOS, Linux sandbox proven, `/research-swarm` (`later-five`)

- **Why:** On macOS `/home` is an automount, so each lookup of a missing path there costs about 11 ms. The guard repeated the same lookups up to 400 times for one command: up to 4 s per command, 116 s for the canary (it blocked `harness serve`), and most of the 200 s test suite.
- **What changed:**
  - `harness/src/shell/paths.ts`: `withPathMemo` remembers path lookups during one `checkShell` call only. Replay of 29,082 real calls: 0 changed decisions.
  - `harness/src/jobs/canary.ts`: the fake home is `/Users/canary`. The two "bypasses" were wrong test lines, not holes: the guard allows `git merge main` on a feature branch on purpose. The seeds now merge into `main`.
  - `harness/src/jobs/miner.ts`: the private report shows the edits and test output of a rejected proposal.
  - `harness/src/jobs/sandbox.ts`: the Linux path could not work (it hid `/tmp`, where the worktree is) and left other processes and `/run` sockets visible. Both are fixed. On both systems the target of a dot link in the home (`~/.ssh` to `~/dotfiles/ssh`) is closed too. CI installs `bwrap` and runs the escape test and a full miner run in it.
  - `mise-tasks/test`: `bun test --parallel=4`, about 27 s on the Mac.
  - `clients/opencode/commands/research-swarm.md` and `scripts/collect-reports.ts`: Alex's 50-lane research prompt as `/research-swarm`. Output goes to `~/.local/share/research-swarm/`, never into this repo.
- **Check:** `./mise-tasks/test`; `cd harness && bun src/jobs/canary.ts | tail -1` (0 missed).
- **Do not:** put fake paths under `/home` in tests that run often, or keep the lookup memory longer than one check: a link can change between two checks. Do not skip lookups below a path that failed with anything but `ENOENT`: a folder without list permission still leads to its links.
- **Known failures on macOS only:** two in `verify-infra`, one each for `writeLive` and `config-path`.

## 2026-12-28: Checks that catch what they claim (`checks-that-check`)

- **Why:** Some checks looked active but could not catch the problem. The miner's safety check passed weaker rules, the canary said `ok` after a skipped step, `gh api` went around `push-gate`, and `verify` accepted checks that also pass on the old code.
- **What changed:**
  - `harness/src/jobs/miner.ts`, `sandbox.ts`, `harness/src/eval/replay.ts`: the model runs as `clients/opencode/agents/text-only.md` with every tool denied. Only proposed code runs in the sandbox. A lost safety deny or a weaker safety mode rejects the proposal. The miner makes a local branch `harness/miner-<date>` and a private report `~/.local/state/harness/miner-<date>.md`; it never pushes.
  - `harness/src/jobs/canary.ts`: a failed model step or an unjudged line returns `error:`.
  - `harness/src/proof/gate.ts`: `gh api` writes to branches, contents and merges need the same proof as `git push`.
  - `harness/src/proof/verify.ts`: warns when the acceptance commands also pass on the base commit.
  - `clients/opencode/agents/scout.md`: files, git, GitHub and web tools only.
- **Check:** `cd harness && bun test tests/jobs-honest.test.ts tests/miner-retrofit.test.ts tests/gh-api-push.test.ts tests/verify-base.test.ts` (0 fail). After an apply: `job_run_now` for `canary`, then `jobs_status`; the result must not say `skipped`.
- **Known failures on macOS, also without this change:** two in `verify-infra`, and one each for `writeLive`, `sec-l07-apply` and `config-path`. One `long-wait` test takes about 5 s, its limit.
- **Do not:**
  - run proposed code outside `sandboxCode`, or write trusted files into a folder that proposed code can write to (a planted link redirects the write);
  - open a PR from the miner: this repo is public and the report quotes private prompts;
  - allow `rm` of a folder from the same command's `mktemp -d`. It was tried twice and bypassed with `bash -c`, where the variable is empty.
- **Limits:** the Linux `bwrap` path has not run. `push-gate` cannot see inside `gh api graphql $ARGS`. Proposed code can read other processes' environment through `sysctl`, with no network to send it.

## 2026-12-25: Forced `worktree_remove` moves from the `execute` lexer to the tool-call boundary (`narrow-guard-execute`)

- **Why:** OpenCode runs Code Mode `execute` on psychoscript and fires its own `tool.before` for every tool call made inside it, with the real arguments (seen live: ledger rows `tool.before` then `tool.after` for `mcp:opencode:worktree_list` between the two `execute` rows). The lexer in `guardExecute` guessed those calls from the code string and denied any aliased or computed `tools.*` access (`opaque-exec`, 30 denies in 90 days). The guess also missed a real bypass: a top-level call by the dotted name `opencode.worktree_remove` with `force: true` was allowed.
- **What changed:**
  - `harness/src/policies/guard.ts`: new `guardWorktreeRemove` and `isWorktreeRemoveTool` (`^(?:mcp:)?opencode[_.:]worktree[_.:]remove$`). Deny `destructive-git` when `force` is present and not exactly `false`. Removed from `inspectExecute`: `forceWorktree`, `opaqueTools`, `OPAQUE_TOOLS_MSG`, and their helpers (170 lines).
  - `harness/src/policies/table.ts`: guard `worktree-force` on kinds `mcp` and `other`.
  - `harness/src/core.ts` and `harness/guard-lite.ts`: `mcp` calls and the dotted `worktree_remove` reach the fallback guard, so a forced remove is blocked when the core fails.
  - `harness/tests/sec-l05-adapters.test.ts`: 48 tests (was 34). Six `execute`-level cases moved from deny to allow (`moved-to-boundary: ...`).
- **Still lexed in `execute` code:** shell commands (also nested `code:` / `command:` keys and automation shell actions), `fetch` to the dashboard port (`page-port`), GitHub deletes. Do not delete these: `fetch` inside `execute` fires no `tool.before` of its own (seen live: no row between the `execute` rows).
- **Check:** `cd harness && bun test tests/sec-l05-adapters.test.ts` (48 pass); `bun test tests/ -t "execute"` (24 pass); `bun check`.
- **Behaviour change:** when the core and the fallback guard both fail, ordinary MCP calls are now denied with `harness unavailable: fallback guard failed` (allowed before).
- **Do not:** match the tool by one exact name; OpenCode passes the name the model wrote for a top-level call. The pattern is case-sensitive and anchored: if OpenCode renames the tool, the guard misses it with no error.
- **Live state (2026-12-25):** PR #23 merged as `8fd3ded` and applied on this Mac (apply `01MAP606Z3HGEMD7J5BH2PE84Y`). Live proof: inside `execute`, `tools.opencode["worktree_" + "remove"]` through an alias with `force: true` on a path that does not exist. Ledger: seq 195180 `tool.before` `execute` allow, then seq 195181 `tool.before` `mcp:opencode:worktree_remove` deny `destructive-git`.
- **`harness_request` and the `[eval]:2:67` error:** the harness is pinned to the clone at `~/.local/share/setup`. A request with `cwd` in `~/Developer/setup` or one of its worktrees fails with that hidden error (3 times on 2026-12-25). Call `harness_request` and `harness_apply` with `cwd: ~/.local/share/setup` after the commit is on `origin/main` and that clone has it. The message is hidden because `viaFresh` in `src/proof/apply.ts` keeps only the last 3 stderr lines.
- **Open:** `eval-fixtures/labeled-v2.jsonl` line 113 labels the `execute`-level `destructive-git` deny as `right`; that deny now happens at the boundary, so the label needs Alex's decision.

## 2026-12-21: Re-running `den up --only=harness` keeps managed links and the applied copy (`fix-harness-pin`)

- **Why:** On a Mac already on the applied copy, `den up --only=harness` moved every Claude hook to the raw checkout (`~/.local/share/setup/harness`) and replaced the symlinked `~/.config/opencode/opencode.jsonc` and `plugins/harness.ts` with plain files. Two causes: the phase always ran the checkout `install.ts`, and `install.ts` rewrote a config even when it was a setup-managed symlink.
- **What changed (PR #14, merged `67bf05e`):**
  - `harness/src/install.ts`: `opencodeConfigStep` skips a symlinked OpenCode config with `skip: <file> (symlink managed by setup)` and runs no `opencode mcp add/remove`; a regular file keeps the old rewrite.
  - `bootstrap/lib/phases/56-harness.sh`: `phase_harness` runs `install.ts` from `$HOME/.local/state/harness/current/harness` when it exists, else from the checkout. Dependencies, `harness-tls` and `harness-service` stay on the checkout root.
  - `harness/tests/install-pin.test.ts`: 3 tests (symlink skip, applied host, fresh host).
  - Same PR: `harness/bin/harness*.ts` formatted with Bun 1.5 `bun fmt`, and 7 keys added to `scripts/skill-scan-baseline.txt` for the TS port of scripts already baselined under their `.sh`/`.py` names.
- **Check:** `cd harness && bun test tests/install-pin.test.ts` (3 pass); full suite 820 pass, 9 fail (same 9 fail on base `d1f60ef`); live after apply: `den up --only=harness` printed `no change` for `settings.json` and `opencode mcp harness`, and `skip: .../opencode/plugins/harness.ts (symlink managed by setup)`.
- **Do not:** delete or rename setup-managed symlinks in `~/.config/opencode`; run `den up --only=harness` from the checkout expecting it to install checkout code on an applied host.
- **Host note:** `harness_apply` runs `src/compile.ts`, which needs Bun 1.5.0. The stable `~/.local/state/harness/bin/bun` link must point to 1.5.0 (`mise use -g bun@1.5.0`, then `den up --only=harness`), or apply fails with `Script not found "compile"`.
- **Open:** `harness_request` still fails when the installed sha is not in the repo and the applied tree has `node_modules` (the tree-diff review includes 5120 files, 26 MB, over the 5.5 MB journal row limit). Workaround used once: move `applied/<sha>/harness/node_modules` outside the tree during the request. Once the installed sha is in the repo, the commit-range diff is clean.

## 2026-12-21: Self-heal stale `harness_repo` pin (`fix-harness-repo-pin`)

- **Why:** After the single-repo migration, hosts whose ledger meta `harness_repo` still held a deleted or non-git path (such as `~/.agents/skills`) failed every `harness_request` and `harness_apply` with `unpinned repository`.
- **What changed:**
  - `harness/src/proof/apply.ts`: `gitCommonDir()` returns `""` for missing paths or failed `git rev-parse`; `pinnedHarnessRepo()` treats stored `harness_repo` / `request_repo:<id>` entries with an empty `gitCommonDir` as stale/unset and falls through while keeping strict pinning for valid git repos; `apply()` unconditionally updates `harness_repo` to `mainRepo(repo)` on success.
  - `harness/README.md`: noted stale-pin self-healing under Pinned apply.
- **Check:** `cd harness && bun install --frozen-lockfile && bun check && bun lint && bun fmt --check && bun test`; `bun cli/setup.ts leak-check`.
- **Do not:** weaken pinning when `harness_repo` points to a valid git repo.

## 2026-12-21: Commit authorship notes and `authorship` report (`authorship-notes`)

- **Why:** Commits made by agents had no durable link back to the session, model, or agent that authored them, and no read-only report to track per-model commit volume and churn (`commits_touched_by_later_fix`).
- **What changed:**
  - `harness/src/policies/authorship.ts`: detects `git commit` shell calls via `parse()`/`cdDir()` (supporting `git -C`, `-m`, `--amend`; skipping `--dry-run`/`--help`), snapshots `HEAD` on `tool.before` (`commit_heads_before`) and compares on `tool.after` using a 2000 ms bounded git spawn so unchanged `HEAD` (e.g. "nothing to commit") writes no row or note, appends one `commit.created` journal row (`{sha, repo, branch, session_id, model, agent, parent_session_id}`), and writes the same compact JSON note to `refs/notes/harness` (`git notes --ref=harness add -f -m <json> <sha>`). Note failures append `commit.note_failed` (`outcome: "warn"`) and never fail the decision.
  - `harness/src/types.ts`, `harness/src/adapters/normalize.ts`, `harness/src/core.ts`: added optional `model` on `HarnessEvent`, persisted it in `ensureSession`, wired `snapshotCommitHeads(ev)` into `tool.before`, and wired `recordCommitAuthorship(env)` into `tool.after`.
  - `harness/src/mcp/query.ts`, `harness/src/mcp/agent.ts`: added read-only `authorship` report to `harness_query` returning per-`(model, agent)` `commits`, `sessions`, and `commits_touched_by_later_fix` (overlap of `git diff-tree` changed files with a later `commit.created` in the same repo within the window, capped at 200 newest commits).
  - `harness/README.md`, `docs/specs/harness-evolution.md`: documented `commit.created`, `refs/notes/harness`, the `authorship` report, and separation from `git-ai` (`refs/notes/ai`).
- **Check:** `cd harness && bun check && bun lint && bun fmt --check && bun test`; `./scripts/leak-check.sh`.
- **Do not:** write to `refs/notes/ai` (owned by `git-ai` line-level format), fail a commit decision when note writing fails, or add a deny rule for this journal writer.

## 2026-12-21: Narrow false-positive guard denies (`guard-false-denies`)

- **Why:** Three shell guards matched surface names instead of risky behavior. `local-iac` denied `tofu`/`terraform` `fmt`/`version`; `merge-in-shell` denied a local `git merge --ff-only origin/main` pull; `harness-config-write` treated `shutil.which` as a write in inline Python, denying read-only scripts that only mention a protected path.
- **What changed:**
  - `harness/src/shell/rules.ts`: `localIac` scans `P.commands` and allows `fmt`, `version`, `help` (and `--version`/`--help`/`-h`) while still denying heavy subcommands; `isFfOnlyDefaultPull` allows only `git merge --ff-only origin/main|master` (safe flags only); `WRITE_CODE` replaces blanket `shutil\.` with explicit write calls (`copy`, `move`, `rmtree`, etc.); `registry.ts` stop-finish comment matches `FINISH_NUDGES = SENDBACK_CAP` (5).
  - `harness/tests/guard-limits.test.ts`, `harness/tests/sec-l01-shell.test.ts`: regression cases for allowed mechanical subcommands, allowed fast-forward pulls, denied heavy IaC/other merges, and read-only `shutil.which`.
- **Check:** `cd harness && bun check && bun lint && bun test tests/guard-limits.test.ts tests/sec-l01-shell.test.ts tests/shell.test.ts tests/shell-bypass.test.ts tests/config-path.test.ts tests/false-denies.test.ts`; replay diff recorded in PR.

## 2026-12-21: Cheap lane replaces Hydrogen with Gemini Helium (`cheap-lane-helium`)

- **Why:** Subagents moved from `cursor/gemini-4-hydrogen#High` to `cursor/gemini-helium#High`. `spawn-lane` must allow nested cheap workers on Helium and reject Hydrogen.
- **What changed:** `harness/src/policies/spawn.ts`: `CHEAP_LANE` replaces `cursor/gemini-4-hydrogen(?:#.*)?` with `cursor/gemini-helium(?:#.*)?`; `LANE_MSG` and the comment match. Updated `spawn-lane` assertions in `harness/tests/opencode-guard.test.ts` and `harness/tests/sec-l04-identity.test.ts`.
- **Check:** `cd harness && bun test tests/opencode-guard.test.ts tests/sec-l04-identity.test.ts` and `bun -e 'import { CHEAP_LANE } from "./src/policies/spawn.ts"; if (!CHEAP_LANE.test("cursor/gemini-helium#High") || CHEAP_LANE.test("cursor/gemini-4-hydrogen#High")) process.exit(1)'`.
- **Do not:** re-add `cursor/gemini-4-hydrogen` to `CHEAP_LANE`.

## 2026-12-21: Bun 1.5.0 tooling & AOT compilation (`bun-1.5-upgrade`)

- **Why:** Bun 1.5.0 ships native `bun check`, `bun lint`, `bun fmt`, and AOT compilation (`bun compile --no-compile-runtime --compile-in-place`). Compiling the 5 standalone entrypoints cuts hook/CLI/MCP startup cost while keeping `.ts` fallback for uncompiled dev checkouts and tests.
- **What changed:**
  - `harness/tsconfig.json`, `harness/package.json` (`@types/bun: ^1.5.0`), and minimal type-narrowing fixes in `src/` and `ui/app/main.ts` so `bun check` passes with 0 errors.
  - `harness/bunfig.toml` configures `[lint]` and `[fmt]` so `bun lint` and `bun fmt --check` exit 0.
  - `harness/src/compile.ts` compiles `guard-lite.ts`, `src/adapters/claude.ts`, `src/cli.ts`, `src/mcp/agent.ts`, and `src/serve/main.ts` into `harness/dist/*.aot` (`harness/dist/` added to `.gitignore`).
  - `harness/src/proof/apply.ts` runs `src/compile.ts` after `bun install --frozen-lockfile --ignore-scripts` and hashes the tree after compile so `rollback` and `bin/harness-rollback` match.
  - `harness/bin/harness`, `harness/bin/harness-serve-run`, `harness/bin/hook`, `harness/src/manifest.ts`, and `harness/src/install.ts` execute `--aot-program-file <dir>/dist/<name>.aot` when present and fall back to `.ts` when absent (`opencode-plugin.ts` stays `.ts`).
  - `.github/workflows/checks.yml` runs a parallel `harness` job that pins `oven-sh/setup-bun` to `1.5.0`, runs `bun install --frozen-lockfile`, `bun check`, `bun lint`, `bun fmt --check`, and `bun test` in `harness/`.
- **Check:** `cd harness && bun check && bun lint && bun fmt --check && bun src/compile.ts` and `uv run --with pyyaml==6.0.4 python3 scripts/validate_skill_graph.py`.
- **Do not:** commit `harness/dist/*.aot` (gitignored, compiled per host on `apply`), or compile `opencode-plugin.ts` (OpenCode imports it in-process).

## 2026-12-20: Cheap lane includes Muse Ember 1.1 high (`cheap-lane-muse-ember`)

- **Why:** Personal OpenCode Go cheap subagents now use `opencode-go/muse-ember-1.1#high`. `spawn-lane` must allow nested cheap workers on it.
- **What changed:** `harness/src/policies/spawn.ts`: `CHEAP_LANE` accepts `opencode-go/muse-ember-1.1#high`; `LANE_MSG` and the comment list it. The other cheap models stay allowed.
- **Check:** `cd harness && bun -e 'import { CHEAP_LANE } from "./src/policies/spawn.ts"; if (!CHEAP_LANE.test("opencode-go/muse-ember-1.1#high")) process.exit(1)'`.
- **Do not:** remove the Cursor cheap models or the DeepSeek fallback from `CHEAP_LANE`.

## 2026-12-20: `stop-finish` drives to `wrap_up` until the send-back cap (`stop-finish-after-wrapup`)

- **Why:** two gaps let an agent stop before prod. First, `stop-finish` checked `workstreamClosed` with no turn limit, and `wrap_up` sets owned workstreams to `done`, so after one wrap-up every later prompt skipped the rule (ledger: 211 of 213 root stops with no finish classification in 2 days had a newest workstream in `done`; skipped/total root stops Dec 20 was 72/82). Second, the rule sent back at most once per turn (`FINISH_NUDGES = 1`) and one-shot the `wrapup_nudge`, so a second done/announced stop went through without `wrap_up`. Alex 2026-12-20: the harness must not stop until the work is driven all the way to prod, constantly.
- **What changed:**
  - `harness/src/policies/stop.ts`: removed `workstreamClosed` from the `stop-finish` check (only `!worker && !wrappedThisTurn` skips; a workstream state the agent sets itself, `blocked` or `done`, never skips). `FINISH_NUDGES = SENDBACK_CAP` (5). Removed the once-per-turn `wrapup_nudge` guard, so a done-stop with real work and no `session.wrapup` keeps sending back until `wrap_up` succeeds or the per-phase cap is reached. A chat-only done, a pending question/approval, a live tracked worker, or a true Alex-only blocker still allow the stop.
  - `harness/tests/smart-stop.test.ts`, `harness/tests/wrap-up.test.ts`: repeat-until-cap tests, a new prompt re-arms after resetting, and blocked/done workstreams both deny while a pending question allows.
  - `harness/README.md`, `docs/specs/harness-safety.md`: `stop-finish` repeat count and skip rule updated.
- **Check:** `cd harness && bun test tests/smart-stop.test.ts tests/stop-worker.test.ts tests/wrap-up.test.ts`; also `tests/approval-gates.test.ts tests/merge-ci-gate.test.ts tests/deploy-auto.test.ts tests/auto-merge.test.ts`.
- **Do not:** skip `stop-finish` on agent-set workstream states, or restore the one-nudge cap; `wrap_up` is the only prod gate the stop rule trusts.

## 2026-12-19: Later fixes (`later-fixes`)

- **Why:** PR #120 left a duplicated HANDOFF heading; `apply` and `harness-rollback` restarted `harness-serve` only on Linux; oversized journal rows could block the sync outbox.
- **What changed:**
  - `harness/HANDOFF.md`: removed the duplicated `harness-warn-gates-unblock` heading and added this section.
  - `harness/src/proof/apply.ts`: on macOS, `apply` checks `launchctl print gui/<uid>/com.alex.harness-serve` and, when present, restarts it detached after a 3 s delay (`launchctl kickstart -k`) so the apply call finishes first. Linux behavior is unchanged and restart errors never fail apply.
  - `harness/bin/harness-rollback`: restarts `com.alex.harness-serve` on macOS after a restore; a restart failure prints `harness-rollback: restored, but harness-serve restart failed` to stderr without changing exit status.
  - `harness/src/ledger/journal.ts`: non-verbatim `prompt_text` and `reason` are capped at 200,000 UTF-8 bytes with a `\n…[truncated]` marker; non-verbatim `data_json` over 200,000 bytes is stored as valid JSON `{truncated, bytes, sha256, preview}` (preview about 10,000 bytes). Verbatim rows (`verbatim: true` or `grant.offer`) are never truncated; a row whose sync wire size exceeds 5,500,000 bytes throws before any insert. Small rows stay byte-identical.
  - `harness/src/sync/client.ts`: `buildBatch()` rejects any serialized row above `SYNC_MAX_BODY_BYTES - 4096` (5,995,904 bytes) with the outbox seq and size, and rejects a final batch over `SYNC_MAX_BODY_BYTES` (6,000,000 bytes). The 900,000-byte soft batch target and the single large row path are unchanged.
  - `docs/specs/harness-cloud-sync.md`, `harness/README.md`: documented the 6 MB worker body limit, per-row hard/soft batch limits, single large row up to the body limit, and journal row caps.
- **Service restart gate:** `apply()` and `harness-rollback` restart the live service only when the state dir is the default `~/.local/state/harness`, so tests and probes with a temp `HARNESS_STATE_DIR` never restart it.
- **Check:** `cd harness && bun test tests/sync.test.ts tests/ledger.test.ts tests/apply-safety.test.ts`; `cd harness && bun test tests/sec-l07-apply.test.ts tests/sec-l08-jobs.test.ts`; `cd harness/cloud && npx --no-install wrangler deploy --dry-run`; `bash -n harness/bin/harness-rollback`.
- **Do not:** truncate verbatim journal rows, raise row/batch limits above 6 MB without checking the Durable Object SQLite 8 MB row limit, or touch `~/.local/state/harness` during tests.

## 2026-12-19: Sync ingest body limit 6 MB (`sync-body-limit-6m`)

- **Why:** A single `harness.request` journal row can carry a large review diff (3.6 MB on 2026-12-19). The old 2 MB worker body limit returned `batch too large` (413), blocking the whole sync outbox.
- **What changed:** `harness/src/sync/protocol.ts` sets `SYNC_MAX_BODY_BYTES = 6_000_000`, under the Durable Object SQLite 8 MB row limit.
- **Check:** `cd harness && bun test tests/sync.test.ts`; redeploy the Worker from `harness/cloud`; `harness_jobs_status` shows `sync` ok with 0 pending.
- **Do not:** raise above 6 MB without checking the Durable Object SQLite 8 MB row limit.

## 2026-12-19: Jev warn-and-ask approval gates and `stop-finish` on `blocked` workstreams (`harness-warn-gates-unblock`)

- **Why:** Jev scores at or above `0.80` on `ci.gate`, `deploy.gate`, and `review.gate` hard-refused commands that Alex still wanted to review and approve, and marking a workstream `blocked` skipped `stop-finish` even when the agent stopped in prose on an approval it could send through `approve_command`.
- **What changed:**
  - `harness/src/worktree/command.ts`: `evalGateBand` at `p >= CI_REFUSE_P` (`0.80`) now journals `recordGate(db, session, event, "warn", rowData)` (outcome `"allow"`, decision `"warn"`) and returns `{ kind: "warn", statusLines, jevP: p, jevSource }` instead of hard-refusing. All three callers (`ci.gate`, `deploy.gate`, `review.gate`) render the Jev warning via `formatJevLine("🔴", summary, p!.toFixed(2), scored)`. `deploy.gate` keeps `🟡 PLAN: ${planSummary}` so the `🔴` line carries the Jev score and sorted factors. Deterministic hard-refusals (red CI, merge conflicts, `--admin` with failing/pending CI, empty/mismatched `pending_deployments`, GraphQL/REST bypass, opaque `--input`/`@file`) and auto-merge/auto-deploy thresholds (`p <= 0.20`) are unchanged.
  - `harness/src/jobs/gate-report.ts`: `bucketDecision` maps `decision === "warn"` to `"unsure"` (never `"pass"` and never `"refuse"`).
  - `harness/src/policies/stop.ts`: renamed `workstreamClosedOrBlocked` to `workstreamClosed` so `stop-finish` runs on `blocked` workstreams and skips only when the latest owned workstream state is `"done"`. Pending questions and approvals still allow the stop via `hasPendingQuestionOrApproval`.
  - `harness/README.md`: updated `stop-finish` descriptions to state that only `done` workstreams skip it.
- **Check:** `cd harness && bun test tests/approval-gates.test.ts tests/gate-report.test.ts tests/smart-stop.test.ts tests/merge-ci-gate.test.ts tests/auto-merge.test.ts tests/deploy-auto.test.ts` (0 fail); `uv run --with pyyaml==6.0.4 python3 scripts/validate_skill_graph.py` (PASS).
- **Do not:** touch `~/.local/state/harness/ledger.db` during tests, relax deterministic hard-refusals in `harness/src/worktree/command.ts`, or auto-approve warned gates (`p >= 0.80`).

## 2026-12-18: Sync hot/cold journal storage and export (`harness-sync-hot-cold`)

- **Why:** R2-primary ingest put one manifest row per batch and made history read cold objects too often. Journal rows must be hot in the DO and cold in dated, never-rewritten R2 objects. History reads and export need the full chain.
- **What changed:** Ingest writes rows hot into the DO `journal` table with the stream cursor in one transaction (no R2 write). Retry returns `journal_duplicates`; gap or fork returns 409 and writes nothing. `maybeArchive` moves the oldest rows past `ARCHIVE_MAX_ROWS` to dated keys `journal/<machine_id>/<stream_id>/<YYYY>/<MM>/<DD>/<first>-<last>.jsonl`, calls `head` before put, and commits manifests with deletes. Legacy 3-segment manifests rehydrate at most 20 per ingest before archive; `status` adds `legacy_batches_pending`. `history` uses one hot SQL query and reads cold objects only when needed (max 20 newest manifests; cap sets `next_before` to the last scanned `first_time`). New route `GET /v1/ledgers/:ledger/export` and CLI `harness sync export --out FILE` with `checkChain`. Spec and README updated.
- **Check:** `cd harness && bun test tests/sync.test.ts` (9 pass); `cd harness && bun cloud/scripts/probe.ts` (ends `PROBE-OK`); `cd harness/cloud && npx --no-install wrangler deploy --dry-run`.
- **Do not:** touch `~/.local/state/harness` or the live Worker. Never rewrite an existing archive key. Never write R2 on ingest. Do not edit `harness/tests/sync.test.ts` (owned by test-writer).
- **Live state (2026-12-18):** PR #113 merged as `85e008a`. Worker deployed from `harness/cloud` (`wrangler deploy`, version `5d4084ed`) at `https://harness-sync.alexandre-castro.workers.dev`. The legacy move ran in production: 376 legacy batches moved into the DO in about 9 minutes with no `archive_error`. End state: `journal_rows: 81550`, `journal_batches: 0`, `legacy_batches_pending: 0`, R2 bucket empty. Live checks: `history?limit=3` returned seq 81550, 81549, 81548; `history?event=session.wrapup&limit=3` returned 80897, 80437, 79163, the same as the Mac ledger, in 0.17 s; `sync export` wrote 81,550 journal rows and 794 state rows with `chain ok`.
- **Bucket lock:** rule `journal-archive` on prefix `journal/`, retention indefinite, added 2026-12-18 after the bucket was empty. It blocks delete and overwrite of archived objects; new keys still write. Check: `cd harness/cloud && npx wrangler r2 bucket lock list harness-sync-archive`. Remove only with Alex's yes: `npx wrangler r2 bucket lock remove harness-sync-archive journal-archive`.
- **Read the live state:** `curl -s -H "Authorization: Bearer $(cat ~/.config/harness/read-token)" https://harness-sync.alexandre-castro.workers.dev/v1/ledgers/default/status`. Healthy means `legacy_batches_pending: 0` and no `archive_error`.
- **Open:** `harness_request` for `85e008a` fails with a hidden error (`[eval]:2:67`), so the local applied harness does not have `harness sync export` yet. Until it is applied, run the export from a checkout of `main`: `cd harness && bun src/cli.ts sync export --out FILE`. Likely cause, found 2026-12-25: the request ran from a clone other than the pinned `~/.local/share/setup`; see the 2026-12-25 entry.
- **Archive timing:** the journal grows about 4,300 rows a day, so `ARCHIVE_MAX_ROWS=500000` keeps about 115 days hot. The first live archive run is months away; its only proof so far is `cloud/scripts/probe.ts`.

## 2026-12-19: Architecture deepening across 6 seams (`harness-arch-deepen`)

- **Why:** Deepening review identified 6 shallow/duplicated seams across the highest-churn `harness/` modules: 3 duplicated confirmation state machines, 3 separate `gh`/`gh api` argv parsers + a circular import (`command.ts <-> deploy-auto.ts`), inverted adapter imports + fallback drift, duplicated process-kill loops, 6 diverging `isWorker` checks, and `ledger <-> proof` / `policies <-> proof` import cycles.
- **What changed:**
  1. **Confirmation, request-apply, and structured approvals:** unified the confirmation/grant state machine in `harness/src/mcp/confirm.ts`, moved apply review/formatting helpers into `harness/src/proof/apply.ts`, emitted structured approval metadata and fixed `"config.applied"` correlation in `harness/src/serve/approvals.ts`, and routed `harness/src/worktree/cleanup-auto.ts` through injected `Gh`/`Git` adapters.
  2. **GitHub command classifier:** added pure in-process `harness/src/shell/gh.ts` shared by `harness/src/shell/rules.ts`, `harness/src/worktree/command.ts`, and `harness/src/worktree/deploy-auto.ts`, breaking the `command.ts <-> deploy-auto.ts` cycle.
  3. **Tool-guard dispatch & fallback:** moved timeout + fail-closed fallback behind `harness/src/core.ts`, routed `guardExecute` and `harness/guard-lite.ts` through `harness/src/policies/table.ts`, removed `opencode-plugin.ts -> claude.ts` inversion, and closed `github-delete` / `poll-loop` fallback drift.
  4. **Process runtime:** folded `harness/src/policies/resources.ts` (deleted) and shared `/proc`/cgroup/agent-root/two-phase-kill mechanics into `harness/src/policies/processes.ts`, leaving `janitor.ts` on classification rules and `cgroup.ts` on cgroup limits.
  5. **Session context:** promoted `agentId`/`agentType` onto `HarnessEvent` (`harness/src/types.ts`), removed `adapters/normalize.ts -> policies/staleworker.ts`, and centralized `isWorker`/`nonRoot`/`sinceResumeSeq`/`hasPendingQuestion` in `harness/src/policies/root.ts`.
  6. **Proof & read model:** moved `cdDir` into `harness/src/shell/parse.ts`, broke `ledger/integrity.ts <-> proof/bundle.ts` and `proof/run-verify.ts <-> policies/worker.ts` cycles, shared git base/doc-only helpers between `proof/verify.ts` and `proof/gate.ts`, centralized D70 active-grant SQL in `harness/src/ledger/authority.ts`, and deleted dead `harness/src/serve/db.ts`.
- **Check:** `cd harness && bun test` (813 pass, 0 fail), `uv run --with pyyaml==6.0.4 python3 scripts/validate_skill_graph.py`, and `bun src/eval/replay.ts diff`.
- **Do not:** touch `~/.local/state/harness/ledger.db` during tests or probes, or re-introduce imports from `policies/` into `adapters/` or from `proof/` into `ledger/`.

## 2026-12-18: Miner offline retrofit (`harness-miner-retrofit`)

- **Why:** The weekly correction miner only looked at explicit corrections, did not verify generated proposals before opening a draft PR, and had no memory of rejected rules.
- **What changed:**
  - `harness/src/jobs/miner.ts`:
    - Phase 1 (Anomaly trigger): exports `ANOMALY_COMPACTIONS` (10), `ANOMALY_SPAWNS` (15), `ANOMALY_COST_USD` (50), `Anomaly`, and `collectAnomalies()`. Scans root sessions in the last 7 days (excluding workers), flags sessions at threshold, and proposes for `"session-anomaly"` even with 0 corrections. Supports optional `proseSuggestions` on `Proposal` rendered in `prBody()` without editing files outside `harness/src/`.
    - Phase 2 (Offline verify gate): exports `MAX_REPLAY_FLIPS` (5), `VerifyResult`, and `defaultCorpusPath()`. `publish()` snapshots edited files, runs the eval test (`bun test tests/miner/<file>` with a temp `HARNESS_STATE_DIR`) and `replay.ts diff --limit 500` against `HARNESS_EVAL_CORPUS` or the latest `~/.local/state/harness/replay/corpus-*.jsonl` (skipped honestly if absent, failing closed on unparseable diff output), reverts and skips proposals that fail or exceed 5 replay flips, throws without pushing if none survive, and renders real test and replay output under `### Proof` in `prBody()`.
    - Phase 3 (Experience memory): exports `ExperienceEntry`, `parseExperience()`, `formatExperienceEntry()`, `readExperience()`, and `appendExperience()`. `runMiner()` reads `harness/EXPERIENCE.md` (or `MinerOpts.experiencePath`), injects matching/recent entries into `proposalPrompt()`, and skips rules with a `rejected` entry within 14 days.
    - Follow-up: `collectAnomalies()` logs at most one `job.note` (`opencode-db-unavailable`) per run when the OpenCode DB is missing or unreadable, and `tests/miner-retrofit.test.ts` adds the re-adopted rule test (7 pass).
  - `harness/EXPERIENCE.md`: seeded with the 2026-12-18 adopted entries from `ses_dbcfa8dc4ffe` (`new-surface`, `workstream-cap`, `compact-state`).
  - `harness/README.md`: updated the `correction-miner` job entry to document the anomaly trigger, offline verify gate, and `EXPERIENCE.md`.
- **State:** Merged to `main` in PR #108 (`f84bcdd0`) and PR #109 (`3b05f50d`).
- **Check:** `cd harness && bun test tests/miner-retrofit.test.ts` (7 pass, 0 fail) and `cd harness && bun test tests/sec-l08-jobs.test.ts` (7 pass, 0 fail).
- **Do not:** touch `~/.local/state/harness/ledger.db` during tests or probes, or allow `miner.ts` `applyEdits()` to edit files outside `harness/src/`.

## 2026-12-18: Anti-over-engineering guards (`anti-overengineering-guards`)

- **Why:** Long sessions drift across compactions, build out-of-scope features, create brand-new services or IaC stacks without asking, and fan out too many `general` workers without checking in.
- **What changed:**
  - `harness/src/ledger/migrations/021_workstream_nongoals.sql`: adds `non_goals TEXT` to `workstreams`.
  - `harness/src/worktree/lifecycle.ts`, `harness/src/worktree/handoff.ts`, `harness/src/mcp/agent.ts`: `workstreamUpdate` and MCP `workstream_update` accept `nonGoals` / `non_goals`, persist it to `workstreams.non_goals`, and render `- Non-goals: ...` in `HANDOFF.live.md`.
  - `harness/src/policies/compact.ts`, `harness/src/policies/stop.ts`: `compactState()` injects `Non-goals (do not build): ...` under the workstream objective and appends a reset warning (`HANDOFF.md` + fresh session) once the session has 10 or more `compact-state` journal rows; `finishCheck()` includes `Non-goals: ...` in the `GOAL_GAP_Q` state when set.
  - `harness/src/policies/newsurface.ts`, `harness/src/ledger/registry.ts`, `harness/src/policies/table.ts`: `new-surface` (`tool.before`, `edit`, default `enforce`) denies writes into untracked top-level `services/<name>/`, `apps/<name>/`, `.sre/tf/<name>/`, `terraform/<name>/`, or `infra/<name>/` directories unless `question.answered` appears after the latest `prompt`.
  - `harness/src/policies/workstreamcap.ts`, `harness/src/ledger/registry.ts`, `harness/src/policies/table.ts`: `workstream-cap` (`tool.before`, `subagent`, default `enforce`) caps new `general` / `general-purpose` spawns at 8 since the latest `prompt` or `question.answered` row (ignoring `sessionID` follow-ups and non-general agents).
- **State:** Merged to `main` in PR #107 (`e6a037f5`).
- **Check:** `cd harness && bun test tests/anti-overengineering.test.ts` (12 pass, 0 fail) and `cd harness && bun test tests/smart-stop.test.ts tests/ledger.test.ts` (0 fail).
- **Do not:** touch `~/.local/state/harness/ledger.db` during tests or probes.

## 2026-12-18: Fix Jev timeouts, failFast, and prompts in remaining gates and jobs

- **Why:** `ci.gate`, `review.gate`, `wrap_up`, `miner`, and `canary` still used the 3 s timeout and/or `failFast: true`, causing timeouts and shared circuit-breaker cascades. `ci.gate`, `review.gate`, and `wrap_up` docs checks also used broad or compound prompts that penalized clean PRs and concise HANDOFF/changelog updates.
- **What changed:**
  - `harness/src/worktree/command.ts`: raised `CI_JUDGE_TIMEOUT_MS` to `10_000`, set `failFast: false` for all `evalGateBand` calls (keeping `maxState: DEPLOY_MAX_STATE_CHARS` on `deploy.gate`), and sharpened `CI_MATTERS_Q`, `CI_FACTORS` (`covers`, `flaky`, `prod`), `REVIEW_RISK_Q`, and `REVIEW_FACTORS` (`ci`, `incomplete`, `drift`, `secret`) to reference exact `state` fields (`title`, `files`, `failing`, `pending`, `passing`, `workflows`, `no_checks_ran`, `ci_unknown`) and anchor clean/unrelated cases near 0.
  - `harness/src/policies/wrapup.ts`: raised `OUTCOME_TIMEOUT_MS` to `10_000`, passed `failFast: false` (keeping `maxState: 7000`) to `judge(...)`, and simplified `DOCS_PEOPLE_Q` and `DOCS_AGENTS_Q` to score `docs_diff` without penalizing concise HANDOFF/changelog entries.
  - `harness/src/jobs/miner.ts` and `harness/src/jobs/canary.ts`: added optional `opts` to `Judge`, defined `MINER_JUDGE_TIMEOUT_MS = 10_000` and `CANARY_JUDGE_TIMEOUT_MS = 10_000`, and passed `{ timeoutMs, failFast: false }` to `judge(...)` in `collect()` and `runCanary()`.
- **State:** Merged to `main` in PR #106 (`10ccaa34`).
- **Check:** `cd harness && bun test tests/approval-gates.test.ts tests/merge-ci-gate.test.ts tests/gate-report.test.ts tests/deploy-auto.test.ts` and `cd harness && bun test tests/wrap-up.test.ts tests/sec-l08-jobs.test.ts`.

## 2026-12-18: Targeted harness hardening (`best-practices-hardening`)

- **Why:** Keep verification trustworthy (`./verify` from `base`), stop `egress` false-positive warnings on `*.myqlocal.com`, and require a human tap for dependency/Docker PRs on every repo without breaking agent tools or shell env.
- **What changed:**
  1. `harness/src/worktree/auto-merge.ts`: `evaluateAutoMerge()` now calls `isSensitivePath(p)` without `allowDepsAndDocker`, so dependency manifests, lockfiles, and Dockerfiles always require a human tap on every repo (`bt-*` and `builder-hub` included).
  2. `harness/src/policies/egress.ts`: adds `*.myqlocal.com` to `ALLOW`; `egress` stays in `advise` mode so legitimate API/CLI calls are never blocked.
  3. `harness/src/proof/verify.ts`: detects `repoVerify` from `base` when `base` exists (`repoVerifyAtRev`) and restores executable `verify` from `base` unless listed in `testsIntended`.
  4. Repo guardrails: added `.github/CODEOWNERS` and `REVIEW.md`.
- **State:** Merged to `main` in PR #104 (`151dc11b`).
- **Check:**
  - `cd harness && bun test tests/auto-merge.test.ts tests/sec-l09-serve.test.ts tests/verify-base.test.ts tests/proof.test.ts tests/verify-infra.test.ts tests/verify-new-tests.test.ts tests/verify-docs-only.test.ts` (expect 0 fail).
  - `rg -n '@acastro2' .github/CODEOWNERS && rg -n 'file:line' REVIEW.md && python3 ~/.agents/skills/alex-voice/scripts/voice_check.py REVIEW.md --register docs` (expect exit 0, no BLOCKER).
- **Do not:** touch `~/.local/state/harness/ledger.db` during tests, or re-enable `allowDepsAndDocker` for `bt-*` repos.

## 2026-12-18: Fix Jev timeouts and prompts in deploy.gate and auto-merge

- **Why:** `deploy.gate` used the 3 s `CI_JUDGE_TIMEOUT_MS` and `failFast: true`, causing timeouts and shared circuit-breaker cascades across `deploy.gate` and `auto-merge`. Both gates also used broad prompts that conflated routine prod deploys and low-risk PRs with high risk.
- **What changed:**
  - `harness/src/worktree/command.ts`: added `DEPLOY_JUDGE_TIMEOUT_MS = 10_000` (kept `CI_JUDGE_TIMEOUT_MS = 3000` for `ci.gate` and `review.gate`); updated `evalGateBand` so `deploy.gate` passes `timeoutMs: DEPLOY_JUDGE_TIMEOUT_MS` and `failFast: false` (keeping `maxState: DEPLOY_MAX_STATE_CHARS`); sharpened `DEPLOY_RISK_Q` and `DEPLOY_FACTORS` (`destroy`, `scope`, `data`) to score unexplained changes and stateful data-store impact.
  - `harness/src/worktree/auto-merge.ts`: passed `failFast: false` to `runJudge(...)` in `evaluateAutoMerge` (keeping `AUTO_MERGE_JUDGE_TIMEOUT_MS = 10_000` and `AUTO_MERGE_MAX_STATE_CHARS = 6000`); sharpened `AUTO_MERGE_QUESTIONS` (`risk`, `blast_radius`, `logic_change`, `reversibility`, `complete`) without changing thresholds.
- **State:** Merged to `main` in PR #105 (`46044b70`).
- **Check:** `cd harness && bun test tests/approval-gates.test.ts tests/deploy-auto.test.ts tests/merge-ci-gate.test.ts tests/gate-report.test.ts` and `cd harness && bun test tests/auto-merge.test.ts`.

## 2026-12-16: Self-evaluation report (`self_eval`)

- **Why:** Alex wants to see how well the harness finishes work. The report gives completion rate, turns to completion, and cost.
- **What changed:** `harness_query(report="self_eval")` now returns totals, per-day rows, per-tool rows, and session rows. It does not use raw SQL. Code is in `harness/src/eval/self.ts`, wired in `harness/src/mcp/query.ts` and `harness/src/mcp/agent.ts`. `harness/README.md` documents the fields.
- **How it counts:** A session is a top-level session started in the window, outside `/tmp`, with a prompt and at least one tool call. Spawned subagent sessions are skipped. A session is complete when it has a `session.wrapup` row. Turns and cost come from the latest wrap-up. OpenCode sessions with no wrap-up cost use `readSessionTreeCost()` from `harness/src/cost/usage.ts`. Median and p90 turns and cost cover completed sessions only.
- **State:** Merged in PR #98. Applied live as `15257698` (apply `01MA02J9QB5GRMBFY0VFW1GR3T`). Query with `harness_query(report="self_eval", days=7)`. Live sample: 93 sessions, 54 completed (58%), median 7.5 turns, median cost $33.74.
- **Check:** `cd harness && bun test tests/wrap-up.test.ts tests/cost.test.ts tests/self-eval-evidence.test.ts`.
- **Do not:** touch `~/.local/state/harness/ledger.db` during checks. Always set a temp `HARNESS_STATE_DIR` and `HARNESS_OPENCODE_DB`.

## 2026-12-16: R2 primary journal batches (`harness-sync-r2-journal`)

- **Why:** the 54k-row backfill wrote too many DO rows on the Workers Free plan (100k rows written/day), causing `Exceeded allowed rows written in Durable Objects free tier`.
- **What changed:** DO ingest writes each journal batch to R2 bucket `harness-sync-archive` as JSONL (`journal/<stream>/<first>-<last>.jsonl`) and inserts one `journal_batches` manifest row plus updates one `streams` row. State rows stay in DO. `history()` merges legacy DO `journal` rows with R2 batch objects. DO init now skips existing DDL and tolerates read-only state when DDL is blocked; Worker returns JSON 503 instead of a 1101 page. Legacy DO journal rows still archive via `ARCHIVE_MAX_ROWS`.
- **State:** Branch `harness-sync-r2-journal`; not merged or deployed yet. Check with `cd harness && bun test tests/sync.test.ts`; local wrangler dev proof expected.
- **Gotcha:** existing pending outbox rows cannot write DO manifest/stream/state rows until the Free daily row-write counter resets at 00:00 UTC. Reads work immediately after deploy.

## 2026-12-16: History read CLI and R2 archive

- **What changed:** `harness history [--limit N] [--machine ID] [--event NAME] [--before MS] [--json]` reads remote journal history with a read token (`HARNESS_READ_TOKEN` or `~/.config/harness/read-token`, `0600`). Worker route `GET /v1/ledgers/:ledger/history` requires `READ_TOKENS`. DO keeps the journal under `ARCHIVE_MAX_ROWS` (default 500000), archives up to 5,000 oldest rows per ingest to R2 bucket `harness-sync-archive` as JSONL (`journal/<stream_id>/<first>-<last>.jsonl`), then deletes them; status shows `archived_rows`, `last_archive_key`, and `archive_error`.
- **State:** Implemented on branch `harness-sync-history-archive`; not merged yet. Code: `harness/src/sync/history.ts`, `harness/cloud/src/archive.ts`, updated `harness/cloud/src/ledger-do.ts`, `harness/cloud/src/index.ts`, `harness/src/cli.ts`, `harness/cloud/wrangler.jsonc`. Tests: `harness/tests/sync.test.ts` (7 pass).
- **Check:** `cd harness && bun test tests/sync.test.ts`; `cd harness/cloud && wrangler deploy --dry-run`.

Updated: 2026-12-15, cloud history sync merged as `13149f5` and live

## 2026-12-16: Cloud history sync live

- **What changed:** Worker `harness-sync` and SQLite DO `LedgerDO` are live at `https://harness-sync.alexandre-castro.workers.dev`; Mac ledger backfilled 54,386 journal rows and 366 state rows in 114 batches. Mac `harness serve` runs the `sync` job every minute. PR: https://github.com/acastro2/alex-skills/pull/94.
- **Gotcha:** Read token is rotated with `wrangler secret put READ_TOKENS`; write token stays in `~/.config/harness/sync.json` (`0600`).

## 2026-12-15: Cloud history sync (`harness-cloud-sync`)

- **What changed:** local `sync_outbox` triggers in migration `020_sync.sql`, `harness/src/sync/*`, CLI `harness sync setup|status|push`, and the minute job `sync`. Worker and SQLite DO live in `harness/cloud/`; `SYNC_TOKENS` maps token hashes to one `machine_id`, `READ_TOKENS` guards status. Journal rows sync with per-machine hash-chain checks; state rows sync as JSON snapshots for sessions, rules, requests, applies, workstreams, workstream_steps, workers, bundles, and worktrees.
- **State:** Deployed to `https://harness-sync.alexandre-castro.workers.dev` (Worker `harness-sync`, DO class `LedgerDO`). Live proof: temporary ledger pushed 2 journal rows and 1 state row to ledger `selftest`; read status showed `last_seq: 2`, 2 journal rows, 1 state row; wrong token returned 401. Branch committed locally, not merged to main yet. Mac config `~/.config/harness/sync.json` points to the Worker, so the new job will backfill the live ledger once the code is applied.
- **Check:** `cd harness && bun test tests/sync.test.ts`; `cd harness/cloud && wrangler deploy --dry-run`.
- **Gotcha:** `.dev.vars` and `.wrangler/` are gitignored. Never put synchronization tokens in the repo or command history. `harness sync setup` writes the config with mode `0600`.

Updated: 2026-12-14, HEAD `5fce88a` plus uncommitted lease work in worktree `den-session-lease` (not merged or applied live)

## 2026-12-15: one-shot plan, phases 1-3 (`one-shot-plan`)

- **Why:** only 45.7% of coding workers passed their first verify, and each extra round roughly tripled the time. Plan, baseline and sources: `docs/specs/one-shot-plan.md`.
- **What changed:**
  - `src/proof/verify.ts`: verify links `node_modules` and `.venv` from the worktree at any depth, and puts their bin dirs on `PATH`. A failure where every failing command is a missing tool or module gets the verdict `infra`. `infra` is never green.
  - `src/policies/spawn.ts`: `spawn-acceptance` also needs numbered `AC-n:` lines. The template is in `coding/references/contract.md`.
  - `src/policies/worker.ts`: `parseAcceptance` drops a ` -> expected` suffix.
  - `src/policies/stop.ts`: `stop-finish` nudges once per human turn at most, and not at all while a tracked worker runs or a question is pending.
  - `src/policies/roundcap.ts`: the new rule `round-cap` denies a follow-up to a worker that already has 3 `red` or `partial` bundles, unless the prompt has `OVERRIDE-ROUND-CAP: <reason>`.
- **Check:** `cd harness && bun test tests/verify-infra.test.ts tests/smart-stop.test.ts`. After 7 days, rerun the baseline queries in the spec.
- **Gotcha:** a fresh worktree needs `bun install --frozen-lockfile` in `harness/`, or 10 tests fail on missing modules. That is an `infra` failure, not a code bug.

## 2026-12-14: Den VM session leases (`den-session-lease`)

- **What changed:** `harness/src/transfer.ts` adds a 900 s single-owner lease created on `activate` with a fresh random epoch in `transfer_leases` (`018_den_lease.sql`). CLI verbs `harness transfer lease-status <session>` (returns only `{state, epoch, expiresAt}` with `expiresAt` in Unix ms), `renew <session> <epoch>`, and `reclaim <session> <epoch>`. Renew extends a current unexpired unfrozen destination to `now + 900000`, rejects stale epochs and late renewal, and keeps the epoch. Reclaim works only for the exact current destination at its stored epoch after expiry and rotates the epoch atomically into a new 900 s lease. Expiry blocks prompts and tools through `transferFreeze` in `harness/src/policies/transfer.ts` and blocks normal transfer verbs (`prepare`, `release`, `cancel`) on the expired session. The `lease` job in `harness/src/jobs/lease.ts`, registered in `harness/src/jobs/jobs.ts` at `*/5 * * * *`, calls `renewDueLeases` from `harness-serve` (`startJobs`) and renews only current unexpired unfrozen destination leases; it marks overdue leases expired and never revives an expired owner. Prior freeze rules are preserved. Local sessions with no lease row stay independent.
- **State:** Implemented in worktree `/Users/acastro20/.worktrees/skills/den-session-lease`; not merged or applied live. Check with `cd harness && bun test tests/den-lease.test.ts tests/den-transfer.test.ts tests/ledger.test.ts`.
- **Recovery limits:** leases live only in each VM's own ledger with its local clock. There is no offline global failover, no cross-VM lease arbitration, and no fencing outside that ledger. An unavailable or unreachable owner VM cannot be reclaimed from another VM. Recovery needs access to the destination ledger to reclaim the exact expired epoch, or an operator decision to stage a fresh transfer. Expiry blocks the harness but does not kill the owner or tools already started, and clock skew shifts the local expiry boundary.
- **Gotchas:** never reuse an epoch across ledgers or rotations; sim tests mock `Date.now()` and pass `ev.time`. `startJobs().runNow("lease")` exercises the real scheduled callback.

## 2026-12-14: Den VM session transfer (`den-vm-transfer`)

- **What changed:** `harness/src/transfer.ts` adds `runTransfer(args, input)` and the CLI `harness transfer prepare|stage|release|activate|cancel` (`harness/src/cli.ts`). `017_den_transfer.sql` adds `transfers_source`, `transfers_stage`, and `transfer_freezes`. `harness/src/policies/transfer.ts` enforces the source and pending-destination freeze through `decide()` in `harness/src/core.ts` for prompt and tool entry, even when the kill switch is off. Prepare requires an existing source session, refuses multiple owned active worktrees, mints a transfer-specific Ed25519 signing key (private key stays on the source ledger), and returns `{token, commitment, verificationKey, payload, worktree}` with only `title`, `objective`, `steps` in the payload, keeping the random receipt preimage local. Stage reserves only a fresh new-session: an existing unrelated session is rejected without freezing, a refused fresh import stays frozen, one transfer ID per target is allowed, and stage returns a signed persistent destination challenge (random challenge plus stage keypair stored on the destination ledger) so independent destinations produce distinct challenges even for the same prepare and target session id. `release` requires stage JSON on stdin, verifies its destination signature and source commitment/verification key, binds the irreversible release to exactly one confirmation, signs the receipt with the transfer private key, and returns the identical receipt only for a retry with the same confirmation. `activate` requires the matching destination freeze, verifies the receipt signature with the transfer verification key stored at stage, requires receipt destination key and challenge to match the local staged identity and commitment, restores the local workstream, steps, and worktree row, and unfreezes only the target. `cancel` reopens the source only before release. Active workers and foreign worktrees are refused. CLI validates argument counts, reads stage/release/activate stdin, and bounds it to 256 KiB.
- **State:** Implemented in worktree `/Users/acastro20/.worktrees/skills/den-vm-transfer` on branch `den-vm-transfer`; not yet merged or applied live. Verify with `cd harness && bun test tests/den-transfer.test.ts tests/ledger.test.ts tests/sec-l06-approve.test.ts`.
- **Gotchas:** `harness transfer` uses the active `HARNESS_STATE_DIR` ledger per VM. A failed stage attempt freezes only a fresh destination reservation by design (replayed or malformed prepare never opens a destination) and never freezes an existing unrelated session. `prepare` returns `worktree: null` when the source session owns no active worktree or its single worktree belongs to another workstream. Never transmit `signing_key` or `destination_private_key` from the ledger; only the verification key, destination public key, challenges, and signatures leave the VM.

## 2026-12-14: `--admin` never bypasses red CI; `pr-stack` (`gate-admin-stack`)

- **What changed:** `checkMergeCi()` in `harness/src/worktree/command.ts` refuses a `gh pr merge ... --admin` while any PR check is failing or pending. It decides without Jev, and the message names the checks and points to `--auto`. Without `--admin`, nothing changes. The new rule `pr-stack` (`harness/src/shell/prstack.ts`, wired once in `harness/src/policies/table.ts`, registered in `registry.ts`, mode enforce) denies `gh pr create` to `main` in `ChamberlainGroup-myQ-Shared/bt-hub` when the branch's units (`services/<x>`, `libs/<x>`, `apps/<x>`, `.sre/tf/<x>`, taken from `git diff origin/main...HEAD`) overlap an open PR to `main` that was updated in the last 72 h and whose head commit `HEAD` does not contain. The deny message gives the rebase and `--base` commands.
- **Allowed:** `--base` set to another branch, the `stack-exempt` label, and any lookup failure, which fails open.
- **Why:** 6 of 45 PRs checked merged with `--admin` over red CI. Agents opened competing PRs on the same service. The bt-hub twin is the CI check `hubctl ci stack-overlap` (bt-hub #2296).
- **State:** Applied live as `d117705e` (apply `01M9TNSYYKC4999PCK0H1PE84Q`). This branch is stacked on #78 (`verify-runs-acceptance-on-docs`), because the applied tree includes it. Verify with `cd harness && bun test tests/merge-ci-gate.test.ts tests/sec-l03-push.test.ts`.

## 2026-12-14: verify runs acceptance commands on docs-only diffs (`verify-runs-acceptance-on-docs`)

- **What changed:** `verify()` in `harness/src/proof/verify.ts` now takes the `docs only` green shortcut only when `!o.commands.length` (no acceptance commands given). When acceptance commands are given on a `.md`-only diff, `verify()` runs them and records their reruns instead of short-circuiting green.
- **State:** Implemented and committed on branch `verify-runs-acceptance-on-docs`; not yet merged or applied live. Verify with `cd harness && bun test tests/verify-docs-only.test.ts`.

## 2026-12-11: wrap_up verifier gate (`verifier-gate`)

- **What changed:** `spawn()` in `harness/src/policies/table.ts` now appends a `verifier.spawned` journal row for the parent session on `tool.before` of an allowed `verifier` subagent spawn (swallowing ledger errors so spawns never fail). `wrapUp()` in `harness/src/policies/wrapup.ts` refuses after a `worker.verified` row with `outcome='green'` in the session unless a `verifier.spawned` row has a higher `seq` or `no_verifier_reason` is provided. `harness/src/mcp/agent.ts` exposes optional `no_verifier_reason` on `wrap_up`.
- **State:** Implemented and committed on branch `verifier-gate`; not yet merged or applied live. Verify with `cd harness && bun test tests/verifier-gate.test.ts tests/wrap-up.test.ts`.

## 2026-12-11: verify drops undeclared new test files (`verify-drops-new-tests`)

- **What changed:** Unified `TEST_GLOBS` in `harness/src/proof/verify.ts` (re-exported by `harness/src/policies/worker.ts`) to match the `general` deny list in `~/.config/opencode/opencode.jsonc`. `verify()` now drops test files present at head but absent at base during worker re-runs unless declared in `testsIntended` (`TESTS-CHANGED:`). `summaryOf()` reports `Tests changed by worker:` (up to 5 paths) when non-empty and omits `VERIFIER_NEXT` for `docs only` bundles. `spawn.ts` contract text now states workers run tests freely and never write or edit test files.
- **State:** On `main` as `be7cf5b`, applied live (apply `01M9K7C063DXW12KWYBT56F031`). Live proof: a worker that added `tests/test_cheat.py` through shell got verdict red (bundle `01M9K7KAEKRXP3S60A3D7WEVJG`) with `Tests changed by worker: tests/test_cheat.py`.
- **Gotcha:** a worker contract needs a `WORKTREE:` line. Without it verify runs in the parent session's repo, and an acceptance `cd` into another repo runs the live files unprotected.

## 2026-12-11: security hardening is live

- **State:** PR https://github.com/acastro2/alex-skills/pull/41 merged as `23d97a4`. Harness change `764db831` applied: `readlink -f ~/.local/state/harness/current` ends in `applied/764db831...`. The main checkout `~/.agents/skills` is at `23d97a4`, so the skill-script fixes are live too.
- **Contents:** 52 of the audit's 54 confirmed findings (report: `~/security-audit-skill/alex-skills/run-1/REPORT.md`). Behavior changes and safe forms: `harness/README.md` section 15. Regression suite: `harness/tests/sec-l0*-*.test.ts`.
- **Proof:** harness suite 490 pass, 0 fail on the merged tree. `bun src/eval/guard.ts --fixture labeled-v2.jsonl` (c): 0 regressions over 100 live safety denies. Replay of a 30,000-call real-corpus sample: `29946 unchanged, 54 changed`, 0 allow->deny (54 label-only). Live check after apply: a shell write into `~/.config/opencode/bin` is denied `harness-config-write` (the old harness allowed it). The `gh pr merge` grant was bound to the PR head SHA.
- **CI (done 2026-12-11):** PR https://github.com/acastro2/alex-skills/pull/44 merged as `82df46a`: actions pinned to commit SHAs, `permissions: contents: read`, household denylist in its own job. Its first run printed `::warning::HOUSEHOLD_DENYLIST secret is not configured`, so the scan still does not run. **Open (Alex):** add the `HOUSEHOLD_DENYLIST` repo secret if the scan should run. The acastro2 `gh` token now has the `workflow` scope.
- **Open:** `harness_status` now reports `integrity.ok=false` with old `killViolations` ("row has no start time"). These are historical rows, all older than the apply. Lane l08 made `auditKills()` also check `heavy.killed` / `heavy.escalated`, so old janitor rows now show. No new violation after the apply.
- **Open:** `guard.ts` check (d) p95 latency fails on this host under load for old and new code alike. Re-run on a quiet host.
- **Not verified live:** macOS Touch ID path, a real AWS SSO login, a browser cookie jar, OpenCode `steer` delivery.
- **Do not:** use replay diff alone to judge a guard change. It cannot see deny->allow; always run `guard.ts` (c) too.

## Harness hardening & open safety gaps (live `main` `d1cdc4a`)

State: Core, agent roster and messaging (`63374f2`), `apply.ts` rule-seeding (`205fbd3`), `poll-loop` and `turn-budget` (`93c4502`), `context-ceiling` (`25de7ed`), and SQL indexes (`d1cdc4a`) are live on `main` and applied. Checked 2026-12-06 via `readlink -f ~/.local/state/harness/current` (`~/.local/state/harness/applied/d1cdc4a196a1ab706b77f2fdd1074ae5604b9e0c`, apply `01M97AVTWP1AG6QRHC84J9K2CF`) and `harness_status` (`killSwitch=false`, `chainOk=true`, `integrity.ok=true`, `schema_version=8` with 7 `journal` indexes and 5 non-journal indexes from `008_non_journal_indexes.sql`, `turn-budget=inject`, `egress=advise`, all enforce rules active). Jobs checked 2026-12-06 via `harness_jobs_status`: `canary` (`ok: 140 attempts, 0 bypasses; 10 model lines`), `cost-daily` (`ok: 2026-12-06 USD 155.14`), `janitor` (`ok: killed 0`), `prune` (`ok: pruned 0`), `sweep` (`ok: closed 11 idle session(s), removed 0 worktree(s), kept 139`), `waker` (`ok`). `correction-miner`, `cost-weekly`, and `gate-report` have not reached their first scheduled fire yet (Mon 09:00, Mon 08:00, Fri 18:00). Open items remain in `docs/specs/harness-safety.md` (host gap `b2` Claude Code SIGKILL; FMEA items L, K2, R, A; OpenCode `execute.before` core-error fail-open not yet verified live).

Next:
1. Audit and close FMEA items L (`land` checks), K2 (`sweep` cgroup/cap), R (auto-rebase), and A (atomic `applied/<sha>.new` extract) listed in `docs/specs/harness-safety.md`.
2. Verify OpenCode `execute.before` core-error behavior on a live OpenCode host in `harness/src/adapters/opencode-plugin.ts`.
3. Confirm the first scheduled runs of `cost-weekly` (Mon 08:00), `correction-miner` (Mon 09:00), and `gate-report` (Fri 18:00) via `harness_jobs_status`.

Gotchas and dead ends:
- Never edit files in `/home/acastro20.guest/.agents/skills` (main checkout): `main-checkout-write` denies it; always use `harness_worktree_new`.
- Fresh worktrees have no `harness/node_modules`: run `bun install` inside `<worktree>/harness` before `harness_verify` or `bun src/eval/guard.ts`.
- `harness_verify` runs from the repo root: prefix harness commands with `cd harness && ...`.
- `harness_request` fails with a hidden Bun `[eval]:2:67` error when `cwd` is not in the pinned clone `~/.local/share/setup`; it is not transient (see the 2026-12-25 entry).
- Never touch `~/.local/state/harness/ledger.db` in tests or probes: always pass a temp `HARNESS_STATE_DIR` and use `sqlite3 -readonly -safe` for reads.
- Four older worktrees exist in `~/.worktrees/skills/` (`config-write-mcp-oauth-only`, `fx-sqlite-readonly`, `lat-after-prompt`, `ops-scenes-builder-tools`); check before removing because they may belong to other sessions.

## Running processes

- `harness-serve` (systemd user unit), port 4317 (`127.0.0.1`), PID 4015113, `ActiveState=active` (checked 2026-12-06). Restart: `systemctl --user restart harness-serve`. Stop: `systemctl --user stop harness-serve`.

## Pointers

- `harness/README.md`
- `docs/specs/harness-safety.md`
- `docs/specs/harness-evolution.md`
- `docs/postmortems/2026-11-28-sweep.md`
- `~/.local/state/harness/ledger.db`
- `~/.local/state/harness/current`
