# Model routing and effort

This doc sets the model, effort variant, and fallback rule for every subagent call in this config.
It moves benchmark numbers and routing rationale out of `AGENTS.md` so the main rules stay short and one source holds the evidence.

Decisions recorded here use data from 2026-11-30 to 2026-12-07 and were updated on 2026-12-21 by `@acastro2`.

## How a call picks its model

```mermaid
flowchart TD
  A[Task needs a subagent] --> B{Hard decision?}
  B -->|yes| P[ask-claude + advisor-astra; fallback advisor or smart]
  B -->|no| C{Pinned role?}
  C -->|test-writer or verifier| T[Sonnet 5.5 High or Medium]
  C -->|babysitter or L1 1-file| H[Haiku 5.5 High]
  C -->|bugfix, L4-L5, auth/money/data/security behavior change, IaC risk, audit, debug| N[Neon Medium]
  C -->|other L2-L3, docs, discovery, default| G[Helium High]
  N -->|L4-L5 bugfix retry fails| NH[Neon High]
  G -->|Cursor down or errors, OpenCode Go| M[Muse Ember 1.1 high]
  H & N & T -->|Cursor down or errors| D[DeepSeek v4.1 Flash high; max only if listed and high failed]
```

## One config, two machines

Added on 2026-12-21 by `@acastro2`. One shared config runs on both work and home machines via `plugins/provider-profile.ts`. The plugin checks whether the `cursor` connection is active, so no per-machine config edit is needed.

- **Work (Cursor active):** keeps all Cursor pins from `opencode.jsonc` and `agents/*.md`.
- **Home (no Cursor):** uses the local Claude Code login (`~/.claude`, personal at home, corp at work) via `claude-agent` for the main agent and hard reasoning, and the single personal OpenCode Go account for builders (no corp OpenCode exists).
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

| Role or lane | Home override (`claude-agent` active) | Fallback (`claude-agent` inactive) |
|---|---|---|
| `build` (main) and default model | `claude-agent/sonnet#high` | `opencode-go/deepseek-v4.1-flash#high` |
| `verifier` | `claude-agent/sonnet#medium` | `opencode-go/deepseek-v4.1-flash#high` |
| `test-writer`, `advisor` | `claude-agent/sonnet#high` | `opencode-go/deepseek-v4.1-flash#high` |
| `smart` | `claude-agent/opus#high` | `opencode-go/deepseek-v4.1-flash#high` |
| `general`, `explore`, `scout`, `archeologist`, `gh_issue_creator`, `sharepoint`, `ad_dns_updater`, `ask-claude`, `babysitter` | `opencode-go/muse-ember-1.1#high` | `opencode-go/muse-ember-1.1#high` |
| `blog_writer` | `opencode-go/deepseek-v4.1-flash#high` | `opencode-go/deepseek-v4.1-flash#high` |
| `advisor-astra` | Keep `github-copilot` if active, else `opencode-go/deepseek-v4.1-flash#high` | Keep `github-copilot` if active, else `opencode-go/deepseek-v4.1-flash#high` |

### Personal Claude account at work

The work machine has the corp Claude login in `~/.claude`. To add the personal Claude account, sign in once in its own folder:

```bash
CLAUDE_CONFIG_DIR="$HOME/.claude-personal" claude auth login
```

Then pick `claude-agent/opus-personal`, `sonnet-personal`, `fable-personal`, or `haiku-personal` in `/models` when corp Claude credits run out. These aliases read `~/.claude-personal` (`settings.configDir` in `opencode.jsonc`). Each uses the rolling Claude Code model alias (`opus`, `sonnet`, `fable`, `haiku`), so it follows new Claude releases without a config edit. They are manual only: they do not change work pins, and OpenCode Go stays the first fallback when Cursor fails. The home machine uses `~/.claude` for its personal login, so the home profile removes these aliases from `/models`.

Verify both profiles from the config directory:

```sh
# Work profile (or active Cursor)
opencode --standalone debug agents
# Force home profile on a work machine
OPENCODE_PROFILE=home opencode --standalone debug agents
```

## Routing table

| Lane or role | Model and effort | When to use | Config file |
|---|---|---|---|
| Trivial: L1 | `cursor/claude-haiku-5-5#High` | 1-file mechanical edits and `babysitter` CI watch | `agents/babysitter.md` |
| Cheap: L2 to L3, default | `cursor/gemini-helium#High` | Simple or moderate non-bugfix tasks, mechanical edits, `scout`, `explore`, `archeologist`, routine docs, and pages or styling from existing content | `agents/general.md`, `agents/scout.md`, `agents/archeologist.md`, `opencode.jsonc` |
| Cheap on OpenCode Go | `opencode-go/muse-ember-1.1#high` | The cheap lane and Helium-pinned subagents on OpenCode Go (single personal account used on both work and home machines), or whenever Cursor is unavailable | `AGENTS.md`, `plugins/provider-profile.ts`, `opencode.jsonc` |
| Strong: initial | `cursor/gemini-4-neon#Medium` | Bugfixes, L4 to L5 multi-file features, behavior changes in auth, money, data, or security, IaC that changes resources, behavior, or prod risk, security audits, debugging, and retries after Haiku or Helium fail. Mechanical edits (dead-code deletes, renames, formatting, comments) stay in Cheap or inline even in those areas | `opencode.jsonc` |
| Strong: retry | `cursor/gemini-4-neon#High` | Only on retry after `#Medium` fails an L4 to L5 bugfix | `AGENTS.md` |
| Fallback: other lanes and roles | `opencode-go/deepseek-v4.1-flash#high` | On OpenCode Go (single personal account on both machines) when a `cursor/*` model is missing or fails, or when `claude-agent` is inactive at home. At work when Cursor is missing or fails, check the local model catalog first and use `opencode-go/muse-ember-1.1#high` for cheap/Helium lanes and `babysitter`, or `opencode-go/deepseek-v4.1-flash#high` for strong lanes, `verifier`, `test-writer`, `advisor`, `blog_writer`, and `smart` | `plugins/provider-profile.ts`, `opencode.jsonc` |
| Fallback: `#max` | `opencode-go/deepseek-v4.1-flash#max` | Only when `#high` fails to deliver, the local model catalog lists `#max`, and the call is an explicit work dispatch; never pass `#max` blind, and never substitute personal Claude automatically | `agents/smart.md` |
| Spec test author | `cursor/claude-sonnet-5-5#High` | `test-writer`, when `coding` part 3 allows a test | `agents/test-writer.md` |
| Independent verifier | `cursor/claude-sonnet-5-5#Medium` | `verifier`, after a green builder verdict except L1 trivial | `agents/verifier.md` |
| Adversarial advisor panel | `ask-claude` + `advisor-astra` | Hard unresolved choices; `ask-claude` uses `cursor/gemini-helium#High` (or `opencode-go/muse-ember-1.1#high` at home) to relay to Opus, `advisor-astra` uses `github-copilot/gpt-6.3-astra#high` | `agents/ask-claude.md`, `plugins/provider-profile.ts`, `opencode.jsonc` |
| Panel fallback | `advisor` or `smart` | `advisor` uses `cursor/claude-sonnet-5-5#High` (or `claude-agent/sonnet#high` at home) when Opus and Astra are unavailable; `smart` uses `cursor/gemini-4-neon#High` (or `claude-agent/opus#high` at home) when the panel is down | `opencode.jsonc`, `plugins/provider-profile.ts`, `agents/smart.md` |

## Benchmark evidence

Cursor models draw on the flat-rate Cursor plan instead of billing Opus tokens. OpenCode Go `opencode-go/deepseek-v4.1-flash` is the next flat-rate plan when Cursor is unavailable.

- **Neon `#Medium` vs `#High`, 2026-11-30 to 2026-12-07, 718 `general` runs:** `#Medium` beat `#High` on median duration, 7.5 min vs 15.2 min; nudges, 20% vs 38%; first-try green, 52.5% vs 44.5%; and ever-green rate, 74.7% vs 68.1%.
- **Neon L5 non-bugfix A/B, 2026-12-07:** `#Medium` passed 3/3 with 62% lower cost and 75% less time than `#High`. L5 bugfix runs on `#Medium` still needed `#High` on retry.
- **Neon `Extra High`, 2026-11-30 to 2026-12-07:** 27.7 min median and 49.3% ever-green. Do not use it.
- **Hydrogen `#High`, 2026-12-07, 509 runs:** 4.4 min median overall, 5.0 min and 61.2% first-try green on `general`, and 0 `#Medium` runs to justify lowering effort.
- **Hydrogen L2 to L3 A/B:** 6/6 pass on non-bugfix tasks at 17% lower cost than Neon, while Hydrogen failed an auth bugfix in A/B.
- **Haiku `#High` pilot:** `#High` keeps thinking on for L1 trivial edits and `babysitter` CI watches.
- **Claude test roles:** `verifier` and `test-writer` use Claude Sonnet 5.5 instead of Gemini so the judge and test author do not share blind spots with the Gemini builders.
- **Muse Ember 1.1 pricing:** `$0.07` input and `$0.35` output per million tokens on OpenCode Go, well below DeepSeek V4.1 Flash at `$0.15` / `$0.60`, so it is the cheap-lane fallback on the single personal OpenCode Go account used on both machines.

## Current state and invariants

- **Always pass `model` on `general` calls:** the harness rule `spawn-model` requires an explicit `model` on every `general` or `general-purpose` call.
- **Pinned subagents use frontmatter or `opencode.jsonc`:** `ask-claude`, `advisor-astra`, `advisor`, `verifier`, `babysitter`, `scout`, `explore`, `archeologist`, and `test-writer` omit `model` in normal calls. Pass `model` on `subagent` only to override the pin for fallback, because OpenCode V2 has no per-agent fallback field.
- **Child worker lane cap via `spawn-lane`:** a `general` worker may start its own subagents only on `cursor/claude-haiku-5-5#High`, `cursor/gemini-helium#High`, `opencode-go/muse-ember-1.1#high` when Cursor is unavailable, or `opencode-go/deepseek-v4.1-flash#high` as the non-cheap fallback, and only for files in its own allowlist.
- **Muse Ember 1.1 is Responses-only on OpenCode Go:** its catalog model uses `openai-responses`. `cursor-opencode-provider` 0.10.0 adds Cursor-only request options (`opencodeCompaction`, `opencodeHostAgent`, `opencodeSessionEditsDenied`) to every provider, and Responses rejects them. `plugin-extras/cursor-options-scope` strips those options for non-Cursor providers and is listed after `cursor-opencode-provider` in `opencode.jsonc`. Remove it when an npm release includes `oakimov/cursor-opencode-provider#307`. Verify: `opencode run --standalone --model 'opencode-go/muse-ember-1.1#high' "Reply with exactly OK"`.
- **Say why in one line:** state the effort variant you picked and why on every worker call, and state when you fell back to Muse Ember or DeepSeek and why.
- **Explicit model dispatch checks the local catalog first:** before an explicit `model` override, confirm the exact model ID and effort variant exist in the local model catalog. Never pass a blind `#max` on OpenCode Go DeepSeek; use `#max` only when the catalog lists it and `#high` failed to deliver. Never switch to a personal Claude model automatically.

## What not to do and why

- **Do not use the Auto router:** Auto sent both cheap and strong lanes to Haiku, which broke strong-lane tasks.
- **Do not send mechanical edits to Strong because of the file's topic:** a dead-resource delete, rename, formatting change, or comment edit in IaC, auth, money, data, or security with no logic change is Cheap (Helium) or inline. Strong is for changes to behavior, permissions, schema, resources, or prod risk.
- **Do not use Neon `Low` or `Extra High`, or `#High` on non-bugfix runs:** `#Medium` is faster and greener, and `Extra High` wastes time with worse outcomes.
- **Do not use Haiku `#Low`, `#Medium`, or `No Thinking`:** thinking must stay on with `#High` for tool discipline.
- **Do not send hard decisions to a builder:** builders optimize for shipping code, not questioning assumptions. Send hard choices to `ask-claude` + `advisor-astra`.
- **Do not let builders edit tests:** `opencode.jsonc` denies test file edits for `general`. Spawn `test-writer` before `general` when `coding` part 3 allows a test.
- **Do not force Muse Ember 1.1 to `openai-compatible`:** OpenCode Go serves it on `/responses` only. Use the Responses path and keep the Cursor-options shim until the plugin update ships.

## Verify

Run these commands to check loaded agent pins and prove which model a session used:

```sh
# Check loaded agent models and permissions
opencode debug agents

# Prove the model recorded for a subagent session
sqlite3 -readonly ~/.local/share/opencode/opencode.db "select model from session_v2 where id='<sessionID>'"
```
