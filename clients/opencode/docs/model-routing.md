# Model routing and effort

This doc sets the role, model, and effort variant for every subagent call in this config.
It moves benchmark numbers and routing rationale out of `AGENTS.md` so the main rules stay short and one source holds the evidence.

Decisions recorded here use data from 2026-11-30 to 2026-12-07 and were updated on 2026-12-21 by `@acastro2`.

## How a call picks its model

```mermaid
flowchart TD
  A["New OpenCode general call"] --> B{"Role for the work"}
  B -->|manual| M["ROLE: manual; lookup babysitter"]
  B -->|workhorse| W["ROLE: workhorse; lookup general"]
  B -->|strong| S["ROLE: strong; lookup blog_writer"]
  M & W & S --> R["ROLE_MAP: work or home model"]
  R --> N["Omit model; OpenCode 2.7 selects override > agent > inherited"]
  N --> V{"GET /api/agent general equals the lookup in provider, id, variant?"}
  V -->|yes| OK["Run on general"]
  V -->|no or missing| STOP["Stop; ask Alex for an explicit model"]
```

## One config, two machines

Added on 2026-12-21 by `@acastro2`. One shared config runs on both work and home machines via `plugins/provider-profile.ts`. The plugin checks whether the `cursor` connection is active, so no per-machine config edit is needed.

- **Work (Cursor active):** applies the work column of `ROLE_MAP` on top of the config pins for the six role agents; other agents keep their Cursor pins from `opencode.jsonc` and `agents/*.md`.
- **Home (no Cursor):** applies the home column of `ROLE_MAP` for the six role agents; the main agent, root default, `test-writer`, and `advisor` use the local Claude Code login (`~/.claude`) via `claude-agent` when active, else DeepSeek V4.1 Flash high; the single personal OpenCode Go account serves the rest. No personal Claude fallback.
- **Testing override:** set `OPENCODE_PROFILE=work` or `OPENCODE_PROFILE=home` to force either profile.

```mermaid
flowchart LR
  S[Startup] --> O{OPENCODE_PROFILE set?}
  O -->|work| W[Keep Cursor pins]
  O -->|home| H[Apply home overrides]
  O -->|unset| C{cursor active?}
  C -->|yes| W
  C -->|no| H
```

### Role map (single source: `ROLE_MAP` in `plugins/provider-profile.ts`)

| Role | Configured or lookup agent | Work | Home | Use |
|---|---|---|---|---|
| `manual` | `babysitter` (lookup for `general` model) | `cursor/claude-haiku-5-5#High` | `opencode-go/muse-ember-1.1#high` | Mechanical changes: renames, formatting, dead-code deletes, one-file mechanical edits, and the `babysitter` watch |
| `workhorse` | `general` (lookup for `general` model) | `cursor/gemini-4-neon#Medium` | `opencode-go/deepseek-v4.1-flash#high` | Routine implementation and moderate non-bugfix work |
| `strong` | `blog_writer` (lookup for `general` model) | `cursor/gemini-4-neon#Medium` | `opencode-go/deepseek-v4.1-flash#high` | Bug fixes, risky builds, L4 to L5 multi-file work, auth/money/data/security behavior changes, IaC risk, audits, debugging; `blog_writer` drafts and reviews |
| `smart` | `smart` (configured role) | `cursor/gemini-4-neon#High` | `openai/gpt-6.3-astra#high` | Hard advisory fallback and synthesis of validated reports, read-only |
| `scout` | `scout` (configured role) | `cursor/gemini-helium#High` | `opencode-go/muse-ember-1.1#high` | Read-only discovery, audits, independent evidence lanes |
| `verifier` | `verifier` (configured role) | `cursor/claude-sonnet-5-5#Medium` | `openai/gpt-6.3-astra#medium` | Independent check after a green builder verdict except L1 trivial |

The plugin applies the map after config pins in both profiles, so the map wins at runtime. Each role agent keeps its `agents/*.md` frontmatter pin as the fallback pin; keep that pin equal to the work model when you change a role.

`manual`, `workhorse`, and `strong` are the three `ROLE` values for a new OpenCode `general` implementation call; see `AGENTS.md` for the rule, lookup match and exceptions. Implementation always runs on `general`, never on the lookup agents `babysitter` or `blog_writer`. Keep the roles distinct even when two have the same model today. `verifier` and `smart` use their configured role.

| Other agents (not in the role map) | Home (`claude-agent` active) | Home fallback (`claude-agent` inactive) |
|---|---|---|
| `build` (main) and root default | `claude-agent/sonnet#high` | `opencode-go/deepseek-v4.1-flash#high` |
| `test-writer`, `advisor` | `claude-agent/sonnet#high` | `opencode-go/deepseek-v4.1-flash#high` |
| `explore`, `archeologist`, `gh_issue_creator`, `sharepoint`, `ad_dns_updater`, `ask-claude` | `opencode-go/muse-ember-1.1#high` | `opencode-go/muse-ember-1.1#high` |
| `advisor-astra` | Keep `github-copilot` if active, else `opencode-go/deepseek-v4.1-flash#high` | Keep `github-copilot` if active, else `opencode-go/deepseek-v4.1-flash#high` |

### How to change, check, and exceptions

- **Change a role:** edit one entry in `ROLE_MAP` in `plugins/provider-profile.ts` (`work`, `home`, `agents`), and keep the agent frontmatter pin in sync as the fallback pin. Change nothing in skills or prompts.
- **Check a role:** run `bun test clients/opencode/tests/provider-profile.test.ts`, then `opencode --standalone debug agents` for work and `OPENCODE_PROFILE=home opencode --standalone debug agents` for home. `GET /api/agent` returns the effective model for each agent. A single startup listing or frontmatter pin alone is not proof: config plugins and `ROLE_MAP` can rewrite the agent model at runtime. Prove the model the session used from its session row (see Verify).
- **Work catalog spelling and 1m-only exception:** the plugin resolves a role ref on the same provider only: exact or same-family model id (for example `gemini-4-neon` to `gemini-4-neon-1m`) and catalog variant casing. If the matched model has no effort variants, the effort is dropped, as with work accounts that list only `cursor/gemini-4-neon-1m`. A missing catalog model leaves the ref unchanged; the plugin never substitutes another provider. For an explicit override on that catalog, pass `cursor/gemini-4-neon-1m` without an effort suffix, only when Alex requests that specific model and variant.
- **Selected model unchanged:** the plugin never changes the model the user picks in `/models`; it only rewrites a Neon default when the catalog lists only `gemini-4-neon-1m`, as before.
- **Verifier, smart, and test gates unchanged:** `verifier` uses only the configured verifier role model (`cursor/claude-sonnet-5-5#Medium` on work, `openai/gpt-6.3-astra#medium` at home); `smart` uses only the configured smart role; `test-writer` and `advisor` keep their pins. Child workers keep the cheap-only `spawn-lane` cap below.
- **New OpenCode `general` calls:** record one `ROLE` line and omit `model` by default (rule in `AGENTS.md`). Use an explicit `model` only when Alex requests that specific model and variant, after checking the local catalog.

### Personal Claude account at work

The work machine has the corp Claude login in `~/.claude`. To add the personal Claude account, sign in once in its own folder:

```bash
CLAUDE_CONFIG_DIR="$HOME/.claude-personal" claude auth login
```

Then pick `claude-agent/opus-personal`, `sonnet-personal`, `fable-personal`, or `haiku-personal` in `/models` when corp Claude credits run out. These aliases read `~/.claude-personal` (`settings.configDir` in `opencode.jsonc`). Each uses the rolling Claude Code model alias (`opus`, `sonnet`, `fable`, `haiku`), so it follows new Claude releases without a config edit. They are manual only: they do not change work pins, are never selected automatically, and OpenCode Go stays the first fallback when Cursor fails on explicit request only. The home machine uses `~/.claude` for its personal login, so the home profile removes these aliases from `/models`.

Verify both profiles from the config directory:

```sh
# Work profile (or active Cursor)
opencode --standalone debug agents
# Force home profile on a work machine
OPENCODE_PROFILE=home opencode --standalone debug agents
```

## Routing table

| Role or agent | Work model | Home model | When to use | Config file |
|---|---|---|---|---|
| `manual` → lookup `babysitter` | `cursor/claude-haiku-5-5#High` | `opencode-go/muse-ember-1.1#high` | Mechanical changes: L1 1-file mechanical edits, renames, formatting, dead-code deletes; `babysitter` CI and PR watch | `ROLE_MAP`, `agents/babysitter.md` |
| `workhorse` → lookup `general` | `cursor/gemini-4-neon#Medium` | `opencode-go/deepseek-v4.1-flash#high` | Routine implementation and moderate non-bugfix `general` calls | `ROLE_MAP`, `agents/general.md` |
| `strong` → lookup `blog_writer` | `cursor/gemini-4-neon#Medium` | `opencode-go/deepseek-v4.1-flash#high` | Bug fixes and risky builds on `general` (L4 to L5 multi-file, auth/money/data/security behavior changes, IaC risk, audits, debugging); `blog_writer` drafts and reviews | `ROLE_MAP`, `agents/blog_writer.md` |
| `smart` → `smart` | `cursor/gemini-4-neon#High` | `openai/gpt-6.3-astra#high` | Hard advisory fallback and synthesis of validated reports, read-only | `ROLE_MAP`, `agents/smart.md` |
| `scout` → `scout` | `cursor/gemini-helium#High` | `opencode-go/muse-ember-1.1#high` | Read-only discovery, audits, independent evidence lanes | `ROLE_MAP`, `agents/scout.md` |
| `verifier` → `verifier` | `cursor/claude-sonnet-5-5#Medium` | `openai/gpt-6.3-astra#medium` | Independent check after a green builder verdict except L1 trivial | `ROLE_MAP`, `agents/verifier.md` |
| Other home pins | keep Cursor pins from `opencode.jsonc` and `agents/*.md` | See the other-agents table above | `explore`, `archeologist`, `ask-claude`, `advisor-astra`, `test-writer`, `advisor`, `build`, root default | `plugins/provider-profile.ts`, `opencode.jsonc` |
| Explicit request only: work fallback | `opencode-go/muse-ember-1.1#high` for `manual`/`scout`; `opencode-go/deepseek-v4.1-flash#high` for `workhorse`, `strong`, `verifier`, `blog_writer`, `smart` | n/a | Only when Alex explicitly requests that fallback for a call, a `cursor/*` model is missing or fails, and the local catalog lists it; never another provider automatically | `AGENTS.md`, `plugins/provider-profile.ts` |
| Explicit request only: `#max` | `opencode-go/deepseek-v4.1-flash#max` | n/a | Only when Alex requests it, `#high` fails to deliver, the catalog lists `#max`, and the call is an explicit work dispatch; never pass `#max` blind, and never substitute personal Claude automatically | `agents/smart.md` |
| Spec test author | `cursor/claude-sonnet-5-5#High` | `claude-agent/sonnet#high` (or DeepSeek high when inactive) | `test-writer`, when `coding` part 3 allows a test | `agents/test-writer.md` |
| Adversarial advisor panel | `ask-claude` + `advisor-astra` | `ask-claude` on `opencode-go/muse-ember-1.1#high`; `advisor-astra` keeps `github-copilot` if active else DeepSeek high | Hard unresolved choices; `ask-claude` uses `cursor/gemini-helium#High` to relay to Opus, `advisor-astra` uses `github-copilot/gpt-6.3-astra#high` | `agents/ask-claude.md`, `plugins/provider-profile.ts`, `opencode.jsonc` |
| Panel fallback | `advisor` or `smart` | `advisor` on `claude-agent/sonnet#high` when active else DeepSeek high; `smart` as in the role map | When Opus and Astra are unavailable or the panel is down | `ROLE_MAP`, `opencode.jsonc`, `agents/smart.md` |

## Benchmark evidence

Cursor models draw on the flat-rate Cursor plan instead of billing Opus tokens. OpenCode Go `opencode-go/deepseek-v4.1-flash` is the next flat-rate plan when Cursor is unavailable.

- **Neon `#Medium` vs `#High`, 2026-11-30 to 2026-12-07, 718 `general` runs:** `#Medium` beat `#High` on median duration, 7.5 min vs 15.2 min; nudges, 20% vs 38%; first-try green, 52.5% vs 44.5%; and ever-green rate, 74.7% vs 68.1%.
- **Neon L5 non-bugfix A/B, 2026-12-07:** `#Medium` passed 3/3 with 62% lower cost and 75% less time than `#High`. L5 bugfix runs on `#Medium` still needed `#High` on retry.
- **Neon `Extra High`, 2026-11-30 to 2026-12-07:** 27.7 min median and 49.3% ever-green. Do not use it.
- **Hydrogen `#High`, 2026-12-07, 509 runs:** 4.4 min median overall, 5.0 min and 61.2% first-try green on `general`, and 0 `#Medium` runs to justify lowering effort.
- **Hydrogen L2 to L3 A/B:** 6/6 pass on non-bugfix tasks at 17% lower cost than Neon, while Hydrogen failed an auth bugfix in A/B.
- **Haiku `#High` pilot:** `#High` keeps thinking on for L1 trivial edits and `babysitter` CI watches.
- **Non-Gemini test roles:** `verifier` and `test-writer` avoid Gemini so the judge and test author do not share blind spots with the Gemini builders: work uses Claude Sonnet 5.5 for both; home `verifier` uses GPT-6.3 Astra and `test-writer` uses Claude Sonnet.
- **Muse Ember 1.1 pricing:** `$0.07` input and `$0.35` output per million tokens on OpenCode Go, well below DeepSeek V4.1 Flash at `$0.15` / `$0.60`, so it is the cheap-lane fallback on the single personal OpenCode Go account used on both machines.

## Current state and invariants

- **New OpenCode `general` calls record `ROLE` and omit `model` by default:** see the role rule above. Never build on a lookup agent and never fall back silently. The lookup agent is not the implementation owner; keep the roles distinct even when models match.
- **Pinned specialists, follow-ups, Claude, and subtask are separate:** pinned subagents (`ask-claude`, `advisor-astra`, `advisor`, `verifier`, `babysitter`, `scout`, `explore`, `archeologist`, `test-writer`) omit `model` in normal calls; `smart` and `verifier` use their configured role model and `test-writer` keeps its pin. A follow-up to a running worker (`sessionID`) keeps the worker's model and needs no new `ROLE` line. Claude Code `Agent`/`general-purpose` calls and OpenCode `subtask` still pass an explicit `model`. Do not override a pinned specialist for fallback. Frontmatter pins are fallback pins only; they are not proof of the runtime model.
- **Child worker lane cap via `spawn-lane`:** a `general` worker may start its own subagents only on `cursor/claude-haiku-5-5#High`, `cursor/gemini-helium#High`, `opencode-go/muse-ember-1.1#high` when Cursor is unavailable, or `opencode-go/deepseek-v4.1-flash#high` as the non-cheap fallback, and only for files in its own allowlist.
- **Muse Ember 1.1 is Responses-only on OpenCode Go:** its catalog model uses `openai-responses`. `cursor-opencode-provider` 0.10.0 adds Cursor-only request options (`opencodeCompaction`, `opencodeHostAgent`, `opencodeSessionEditsDenied`) to every provider, and Responses rejects them. `plugin-extras/cursor-options-scope` strips those options for non-Cursor providers and is listed after `cursor-opencode-provider` in `opencode.jsonc`. Remove it when an npm release includes `oakimov/cursor-opencode-provider#307`. Verify: `opencode run --standalone --model 'opencode-go/muse-ember-1.1#high' "Reply with exactly OK"`.
- **Say why in one line:** state the role and the effort variant you picked and why on every worker call. If a model is missing or mismatched, stop and ask Alex for an explicit model; do not fall back silently.
- **Explicit `model` only on request, and check the local catalog first:** pass an explicit `model` only when Alex requests that specific model and variant. Confirm the exact model ID and effort variant exist in the local model catalog. Never pass a blind `#max` on OpenCode Go DeepSeek; use `#max` only when the catalog lists it and `#high` failed to deliver. Never switch to a personal Claude model automatically.

## What not to do and why

- **Do not use the Auto router:** Auto sent both cheap and strong lanes to Haiku, which broke strong-lane tasks.
- **Do not send mechanical edits to a stronger role because of the file's topic:** a dead-resource delete, rename, formatting change, or comment edit in IaC, auth, money, data, or security with no logic change stays on `manual` or inline. `workhorse` is for routine implementation; `strong` is for bug fixes, risky builds, and changes to behavior, permissions, schema, resources, or prod risk.
- **Do not use Neon `Low` or `Extra High`, or `#High` on non-bugfix `general` runs:** `#Medium` is faster and greener, and `Extra High` wastes time with worse outcomes. `smart` stays on Neon `#High`.
- **Do not use Haiku `#Low`, `#Medium`, or `No Thinking`:** thinking must stay on with `#High` for tool discipline.
- **Do not send hard decisions to a builder:** builders optimize for shipping code, not questioning assumptions. Send hard choices to `ask-claude` + `advisor-astra`.
- **Do not let builders edit tests:** `opencode.jsonc` denies test file edits for `general`. Spawn `test-writer` before `general` when `coding` part 3 allows a test.
- **Do not force Muse Ember 1.1 to `openai-compatible`:** OpenCode Go serves it on `/responses` only. Use the Responses path and keep the Cursor-options shim until the plugin update ships.

## Verify

Run these commands to check loaded agent pins and prove which model a session used. A startup listing or agent frontmatter alone is not proof: config plugins and `ROLE_MAP` can rewrite the agent model at runtime, so read the session row for proof.

```sh
# Role map regression test
bun test clients/opencode/tests/provider-profile.test.ts

# Check loaded agent models and permissions (work and home)
opencode --standalone debug agents
OPENCODE_PROFILE=home opencode --standalone debug agents

# Prove the model recorded for a subagent session
sqlite3 -readonly ~/.local/share/opencode/opencode.db "select model from session_v2 where id='<sessionID>'"
```
