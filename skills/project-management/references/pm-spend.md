# 30-day AI spend report: `--spend`

Build a reconciled 30-day AI spend report in Ops Console HTML with `project-management/scripts/curator/render_spend.py`.
This ties local OpenCode and Claude Code logs to vendor console totals so leadership sees spend by repository and monorepo workstream on one scale.

## 1. Flow

```mermaid
flowchart LR
  OC[OpenCode SQLite] --> R[render_spend.py]
  CC[Claude Code JSONL] --> R
  L[curated.json config.spend] --> R
  VC[Vendor console totals] --> R
  R --> OUT[summary.json + HTML + brief.txt]
  OUT --> V[voice_check.py --register exec]
  V --> G{Exact-action authorization}
  G -->|private upload| P[Upload private artifact]
  G -->|not authorized| K[Hand Alex local HTML only]
  P --> S{Gate: share?}
  S -->|yes| SH[Update artifact to shared]
  S -->|no| KP[Keep private artifact]
```

## 2. CLI invocation

Run the script from the skills repo root or with its full path.

```bash
python3 project-management/scripts/curator/render_spend.py \
  --ledger project-management/curated.json \
  --since 2026-11-08 \
  --until 2026-12-07 \
  --claude-console 12000.00 \
  --cursor-console 6000.00 \
  --out-dir /tmp/opencode/spend-out
```

| Flag | Purpose |
|---|---|
| `--ledger <path>` | Path to gitignored `curated.json`. Reads `config.spend` and falls back to `config.brand`. |
| `--config <path>` | Standalone JSON config file. Overrides `--ledger` when both are passed. |
| `--opencode-db <path>` | Override OpenCode SQLite path. Default: `~/.local/share/opencode/opencode.db`. |
| `--claude-dir <path>` | Override Claude Code transcripts root. Default: `~/.claude/projects`. |
| `--from-json <path>` | Reuse an existing `summary.json` instead of scanning logs again. |
| `--since <YYYY-MM-DD>` | Inclusive UTC start date. Default: 29 days before `--until`. |
| `--until <YYYY-MM-DD>` | Inclusive UTC end date. Default: today UTC. |
| `--claude-console <float>` | Claude vendor billing console total in USD for the window. |
| `--cursor-console <float>` | Cursor vendor billing console total in USD for the window. |
| `--related-brief-url <url>` | Optional `http` or `https` URL to a related executive brief. |
| `--brand <preset-or-hex>` | Brand preset (`ops-orange` default) or `#RRGGBB` hex override. |
| `--out-dir <dir>` | Output directory for `summary.json`, `ai-spend-by-project.html`, and `brief.txt`. |
| `--out <path>` | Optional explicit output path for the HTML file. |

## 3. Configuration (`config.spend`)

Keep all org names, repo names, URLs, and personal names in gitignored `curated.json` under `config.spend`. Never store org-specific config in this repo.

| Key | Type | Default | Purpose |
|---|---|---|---|
| `monorepo` | string | `""` | Repo name to split into workstreams in Section 1 and Section 2. Empty skips Section 2. |
| `monorepo_default_bucket` | string | `"Main Branch & General Ops"` | Fallback bucket for unmatched monorepo sessions. |
| `monorepo_default_desc` | string | `"Direct main/HEAD sessions..."` | Description for the fallback monorepo bucket. |
| `projects` | object[] | `[]` | Rules `{"match", "name", "desc"}` mapping path substrings to display repos. |
| `workspace_root_suffixes` | string[] | `[]` | Path suffixes mapped to `"Workspace Root / Cross-Repo"`. |
| `monorepo_features` | object[] | `[]` | Ordered rules `{"name", "desc", "patterns": ["<regex>"]}` for monorepo attribution. |
| `brand` | string | `config.brand` or `"ops-orange"` | Preset name or `#RRGGBB` hex derived in OKLCH. |
| `portfolio_label` | string | `"Engineering Portfolio"` | Kicker label in the report hero. |
| `related_brief_url` | string | `""` | Optional `http` or `https` URL for the top bar button and footer link. |
| `related_brief_label` | string | `"Related Executive Brief"` | Button and link label for `related_brief_url`. |
| `non_cli_note` | string | `"non-CLI products and secondary-machine usage"` | Text describing non-CLI items in the console gap row. |
| `ask_status` | string | `"For visibility (no new approval needed)."` | Opening status line before the recommendation. |
| `recommendation` | string | `""` | Optional template supporting `{monorepo}`, `{hub_total}`, `{feature_count}`, `{top_feature}`, `{top_feature_total}`, `{ci_total}`, `{ci_outage_total}`, `{prune_total}`. |
| `why_now` | string | `""` | Optional template supporting `{total_spend}`, `{window_start_human}`, `{window_end_human}`, `{claude_console}`, `{cursor_console}`, `{local_other}`, `{gap_pct}`. |
| `actions` | string[] | `[]` | Action items with owner and date. |
| `script_command_note` | string | `python3 ~/.agents/skills/project-management/scripts/curator/render_spend.py --ledger ~/.agents/skills/project-management/curated.json` | Command shown in Methodology. |
| `ci_feature_names` | string[] | `[]` | Monorepo feature names summed into `{ci_total}`. |
| `group_totals` | object | `{}` | Map `{key: substring}` summed across matching monorepo features for prose templates. |

## 4. Invariants and verification

These rules hold on every run (decided 2026-12-07 during reviewer hardening):

- **Workstreams unit parity:** OpenCode child sessions collapse to their root session (`oc:<root_id>`). Both standalone repos and monorepo features count root OpenCode sessions plus Claude Code sessions (`cc:<session_id>`) under the `Workstreams` column.
- **Branch-bleed protection:** Claude Code monorepo sessions match their first three user prompts (stripping `<system-reminder>` tags and skipping command lines or `"continue"`) before falling back to `gitBranch`. Entries with `entrypoint == "opencode"` are excluded. Duplicate `requestId` records keep the highest output token count.
- **Single denominator:** `total_spend = claude_console + cursor_console + local_other` and `local_attributed = local_claude + local_cursor + local_other`. KPI cards, bar percentages, and Section 1 table rows all divide by `total_spend`.
- **Fail-closed validation:** Unsafe URL schemes (such as `javascript:`) and invalid hex brands exit with code `2`. All dynamic text is HTML-escaped.

Verify the script and prose before publishing:

1. Check executive voice on the generated `brief.txt`:
   ```bash
   python3 ~/.agents/skills/writing/scripts/voice_check.py /tmp/opencode/spend-out/brief.txt --register exec
   ```
   Expected result: `PASS` with `0` blockers.

## 5. Artifact publishing flow

Upload and sharing follow [exact-action authorization](../SKILL.md#exact-action-authorization): private upload (including a re-upload), sharing, and any draft are independent exact-action gates. When the private upload is not authorized, hand Alex the local `ai-spend-by-project.html` instead. Once authorized, publish the rendered HTML through the artifact store configured in `config.artifacts` inside gitignored `curated.json`:

1. **Upload `private` first.** With that exact upload authorized, upload `ai-spend-by-project.html` with `visibility_preview` (`private`).
2. **Hand Alex the private link.** Include the direct URL (or local file path when not uploaded), reconciled totals, and `voice_check.py` result.
3. **Share only on its own approval.** Change visibility to `visibility_publish` (`shared`) only when the exact share action is authorized.

## 6. What not to do

- **Never commit org config or vendor totals into this repo.** Keep `config.spend` in gitignored `curated.json` because this repository is public.
- **Never prorate the unattributed gap across projects.** Keep days outside local log capture and non-CLI usage in the `Unattributed / Console gap` row so every project total stays verified.
- **Never bypass exit code `2` validation.** Fix the URL, date, or brand value in config instead of editing `project-management/scripts/curator/render_spend.py`.
