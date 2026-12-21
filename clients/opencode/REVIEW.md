# Review standards

This file defines what blocks a change in this config repo and how every review reports findings.
It keeps security fences, harness contracts, and plugin loading intact without wasting review cycles on style nits.

Set on 2026-12-18 by `@acastro2`.

## Review flow

```mermaid
flowchart TD
  D[Read diff and changed files] --> B{Blocker present?}
  B -->|yes| E[Cite file:line and fail]
  B -->|no| S{Matches skip list?}
  S -->|yes| X[Ignore]
  S -->|no| N[Add up to 3 nits with file:line]
```

## Blockers

Any finding in this table fails the review and must be fixed before merge.

| Blocker | What to check | Repo files |
|---|---|---|
| Broken permission fences | Missing or weakened `.env*` read/edit denies, destructive git denies, root-session lockdown denies in global or `build` permissions, `agents.general` test-edit denies, or missing read-only `edit`/`subagent`/`shell` denies on read-only agents | `opencode.jsonc`, `agents/smart.md`, `agents/verifier.md`, `agents/ask-claude.md`, `agents/scout.md`, `agents/archeologist.md`, `agents/babysitter.md` |
| Secret leaks | Real API keys, tokens, cookies, or credentials in tracked files, or reading `.secrets/`, `service.json`, or `cookies.json` outside `{file:...}` or `{env:...}` references | `opencode.jsonc`, `.gitignore`, `bin/` |
| Config drift from `harness` | `agents.general.permissions` test globs out of sync with `TEST_GLOBS` in `proof/verify.ts`, `agents/general.md` cheap-lane models out of sync with `spawn-lane`, `AGENTS.md` routing rules out of sync with `docs/model-routing.md` or `agents/*.md`, or manual edits to `plugins/harness.ts` | `opencode.jsonc`, `agents/general.md`, `AGENTS.md`, `docs/model-routing.md`, `plugins/harness.ts` |
| Invalid JSONC | Syntax errors, trailing invalid tokens, or broken schema keys in config files | `opencode.jsonc`, `cli.json` |
| Broken plugin entrypoints | Missing entrypoint files under `plugins/` or `cli.json` `./...` paths (`./open-sessions`, `./rex-opencode-tab-label`), or local copies of published npm plugins in `plugins/` that load twice | `opencode.jsonc`, `cli.json`, `plugins/`, `docs/plugins.md` |

## Evidence rule

Every finding (blocker or nit) must include:

- Exact `file:line` location in the diff or target file.
- The concrete rule broken or command output that proves the defect.

Do not report vague concerns without a `file:line` reference.

## Skip list

Do not comment on items already covered by CI, formatters, or JSON schemas:

- Indentation, trailing commas allowed by JSONC, quote style, and whitespace formatting.
- Schema fields validated by `https://opencode.ai/config.json` or `https://opencode.ai/v2/cli.json`.
- Line wrapping or prose phrasing in Markdown outside `AGENTS.md` line-count limits or `alex-voice` blockers.

## Nit cap

Cap non-blocking nits at 3 per review (3-nit cap).
If you find more than 3 minor improvements, report only the top 3 by risk or clarity and stop.

## Verify

Run these commands locally before approving a config change:

```sh
# Confirm agent frontmatter and permissions load cleanly
opencode debug agents

# Check doc voice on added or edited docs
python3 ~/.agents/skills/alex-voice/scripts/voice_check.py <doc-file> --register docs
```
