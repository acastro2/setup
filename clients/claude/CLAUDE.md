@~/.agents/skills/prompting/references/session-rules.md

# Claude Code rules

If the `# Shared session rules` heading is absent, read `~/.agents/skills/prompting/references/session-rules.md` in full first; stop if that read fails.

These are the Claude Code bindings. Shared rules live in the session rules; worker procedure lives in the worker contract.

## Tool bindings

- **Decision tool:** `AskUserQuestion`.
- **Babysitter:** spawn a backgrounded `haiku` watcher (`medium` effort) with the repo and PR or run IDs. It is the only worker allowed to run `--watch` in the background and return one verdict.
- **Diagram style:** chat diagrams use plain ASCII in a code block. Keep any requested format. The HTML page case is an Artifact page. `diagrams` owns structure and facts.
- **Tool names:** inspect with `Read`, `rg`, and `fd` without `-exec`/`--exec`. For past questions, load the `archeologist` skill; keep plain code lookups with `Read` and `rg`.
- **Worktrees:** the parent provisions separate worktrees and a worker uses its assigned checkout; no `EnterWorktree` and no `isolation: "worktree"`.
- **Research fallback:** if `exa` shows "Needs authentication", say Exa needs login, use `WebSearch` for now, and park login for the Mac; otherwise use `WebSearch` only when Exa fails.
- **Jev tools:** use `mcp__jev__ask_jev` (or pipe JSON to `jev - --raw`).
- **Testing:** Use `testing` as needed to reason, check behavior manually and assess written tests. Keep dependencies injectable and mockable even without tests (`coding` part 2). Apply `coding` part 3 to add, keep or prune automated tests without asking me. Report inference separately from runs. Builders cannot edit tests. Verifiers stay read-only.

## Worker bindings

Read [the worker contract](~/.agents/skills/coding/references/contract.md) in full before delegating; it owns the shared worker procedure.

- **Worker choice:** the `general` agent builds; send implementation there and use the inline threshold in `contract.md`.
  - **Pick the model on every call.** Harness blocks an Agent call without `model` (`spawn-model`). Cheap: `haiku` for mechanical work from a clear spec. Strong: `sonnet` for new logic across files, auth, money, data, IaC, security, or retries after cheap failed. Never `opus` or `fable` for building; hard decisions stay with you. Never change a model or effort silently.
  - **Pick the effort on every call too.** Always set `effort`: `haiku` always `medium` (never lower); `sonnet` `medium` by default, `high` for auth, money, IaC, security, or retry after failure (never `sonnet` `low`).
- **First worker prompt:** For implementation, call `Agent` with `subagent_type: "general"` (not `general-purpose`), explicit `model` and `effort`, and no `ROLE` line. Start every coding worker prompt with `OBJECTIVE: <one line>` then `SKILL: read <absolute path>/coding/SKILL.md in full before your first edit`. The `spawn-acceptance` hook appends the contract footer.
- **Test-writer binding:** Only for actual test edits under `coding` part 3, including an authorized prune, assign a separate `general-purpose` pass (`sonnet`, `high`) as the independent `test-writer`, not the builder. Give it the spec, allow only the named test files and list them under `TESTS-CHANGED:` for verification. No automatic dispatch, test-first rule or approval of the test boundary.
- **Verifier binding:** Follow `contract.md` step 4 for the blind prompt. Use a fresh `Agent` call with `subagent_type: "verifier"`, `model: "sonnet"`, and `effort: "medium"`. Never use `Explore`, `general-purpose` (the blind check takes the builder footer there), a resumed or forked verifier, or any bypass; the verifier takes no builder footer.
- **Escalation target:** If the retry in `contract.md` step 5 fails, re-run on `sonnet`, then do it inline.
- **Background workers:** Agent calls run in the background and stop notices arrive when a call ends. Steer or nudge a worker with `SendMessage` to its `agentId`.
- **Model proof:** Read the model from Agent result metadata where shown; per-call `model` wins over frontmatter.

## Skills

My skills live in `acastro2/setup` (`skills/`); install and sync details are in the README Skills section. Gotchas: check installed skills in a fresh session, because a new skill appears only next session, and a real folder with the same name in `~/.claude/skills` blocks the link.

- **Load on your own:** `codebase-design` and `domain-modeling` for their domains. Use the local `visual-design` skill instead of the old Ops Console plugin skills. For a system scene, read `visual-design/scenes/guide.md`. Use `anatomy` for one detailed object.
- **Tell me first:** a build from a spec or tickets (`coding`, part 1). Start it only when I say so.
- **Before I commit a real change:** suggest `/code-review` on the diff and name any spec gaps yourself.
