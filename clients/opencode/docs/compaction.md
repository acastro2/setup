# Compaction and model windows

Sessions compact at OpenCode's native point: 85% of the model's window. We pin a window only where a provider reports the wrong one. The verifier runs on the `verifier` role in `plugins/provider-profile.ts`: `cursor/claude-sonnet-5-5#Medium` at work, `openai/gpt-6.3-astra#medium` at home.

Set on 2026-12-17. Commits: `8210f7c` (compaction), `af011d8` (verifier).

## How OpenCode picks the compaction point

```mermaid
flowchart LR
  W["window = min(limit.input, limit.context)"] --> B{"compaction.buffer set?"}
  B -->|no, our setup| N["compact at 85% of window"]
  B -->|"'55%' / 100000"| O["compact at window - buffer"]
```

- Read from the OpenCode 2.6.x binary (`yG`, `JW`): with no `buffer`, trigger = `window - max(15% of window, 16000)`.
- A `buffer` applies to every provider at once. Do not add one back: it moved Zen/Go and Claude too.

## What each provider gets

| Provider | Window OpenCode uses | Compacts at | Why |
|---|---|---|---|
| OpenCode Zen / Go | catalog value | 85% | Catalog is right. No overlay. |
| Cursor 300k models | 300k | 255k | Catalog is right. |
| Cursor `*-1m` (sonnet, opus, haiku, neon, hydrogen, helium, carbon) | pinned `limit.input` 530k | ~450k | A 1M window at 85% would wait until 850k. |
| `claude-agent` opus, sonnet, haiku | pinned `limit.context` 432k | ~367k | Same point as Claude Code's own "auto" compaction. The reported window flipped 1M → 432k on 2026-12-17; the pin holds it. |

Cost note: Sonnet 5.5 and Opus 5.5 have no long-context price tier. Cost grows linearly with context per step, so earlier compaction saves money at every size. Only Haiku 5.5 has a tier (5x over 100k prompt tokens).

## Verifier model

`agents/verifier.md` keeps `cursor/claude-sonnet-5-5#Medium` as its fallback pin; the `verifier` role in `plugins/provider-profile.ts` sets `cursor/claude-sonnet-5-5#Medium` on work and `openai/gpt-6.3-astra#medium` at home.

- `opencode-go/deepseek-v4.1-flash` ships in the catalog with package `openai/responses`, which the opencode-go gateway rejects on the first request (`opencodeCompaction: requires a native Responses target`). The `providers.opencode-go.models.deepseek-v4.1-flash` block in `opencode.jsonc` overrides its package to `openai-compatible`; the model works again at $0.15 / $0.60 per M tokens (half of `-fast`, $0.30 / $1.20). Verified 2026-12-17 with a one-word `opencode run` (`OK`). `verifier` stays on the `verifier` role: `cursor/claude-sonnet-5-5#Medium` on work and `openai/gpt-6.3-astra#medium` at home.
- An `agent.verifier.model` key in `opencode.jsonc` does not override the frontmatter. Change the `.md` file.

## Verify

```sh
# Windows the running server uses
opencode api get /api/model | python3 -I -c "import json,sys;[print(m['providerID'],m['id'],m.get('limit')) for m in json.load(sys.stdin)['data'] if m['providerID'] in ('cursor','claude-agent')]"
# Verifier model
opencode debug agents | grep -A3 '"verifier"'
# One tool call per model (flat-rate plans, ~5 s each)
opencode run --archived --auto -m cursor/claude-sonnet-5-5#Medium 'Use your shell tool to run: echo SMOKE-OK. Reply with the output only.'
```

## Known open issues

- Cursor background summaries fail with `HTTP 400 (POST null/Run)`. OpenCode then compacts in the foreground, mid-turn. Provider bug.
