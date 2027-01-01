# SOURCE C: Snowflake Cortex CLI conversations (CURRENT)

Work done in the **Cortex CLI** (Snowflake / data-engineering tasks) is NOT in the Claude Code
transcripts. It lives under `~/.snowflake/cortex/`. Follow [scope first](../SKILL.md#scope-comes-first).
Use C3 to resolve permitted IDs and working directories before selecting `FILES`. For
a named session, select only that ID. Remove excluded paths and IDs before opening a
transcript. Keep sessions active in the window even if they started earlier.

## Storage layout

- `conversations/<uuid>.history.jsonl` -- the messages (one JSON object per line):
  `{content, id, role, user_sent_time}`. `role` is `user` / `assistant`. `content` is an ARRAY of
  blocks: `{type:"text", text}`, `{type:"tool_use", tool_use}`, `{type:"tool_result", tool_result}`.
  Chat text lives in the `text` blocks; `user_sent_time` is the timestamp.
- `conversations/<uuid>.json` -- per-session metadata: `working_directory`, `git_branch`,
  `git_root`, `created_at`, `session_id`, `subagent_name`/`subagent_type`. **The `title` is
  auto-generated junk** ("Chat for session: <uuid>") -- do NOT rely on it; use `working_directory`
  + `created_at` + content instead.
- `history` -- small global file of recent prompts (like CC `history.jsonl`).
- `thread_goals.sqlite` -- one table `thread_goals` (per-thread goals); small, query with sqlite3.
- Per-project plans: `<repo>/.cortex/plans/*.md` (e.g. `~/Developer/**/.cortex/plans/`), markdown
  with frontmatter (`session:`, `working_directory:`). The session UUID is the FILENAME stem.

## Strategy C1: Triage
Use only for whole permitted files. For a time window skip this step and use C2.

```bash
for f in "${FILES[@]}"; do rg -l -i -F -- "${KEYWORD:?}" "$f"; done
```

## Strategy C2: Full-text content search (with provenance)
Session id = the filename stem. Compare `user_sent_time` with bounds in the same
UTC ISO format. Normalize other offsets and precision first. Skip records that
cannot be dated in a window. Leave bounds empty only for unrestricted times.

```bash
for f in "${FILES[@]}"; do
    sid=$(basename "$f" .history.jsonl)
    [[ -z ${SESSION_ID:-} || $sid == "$SESSION_ID" ]] || continue
    [[ $sid != "${EXCLUDE:-}" ]] || continue
    jq -rc --arg k "${KEYWORD:?}" --arg sid "$sid" --arg lo "${SINCE:-}" --arg hi "${UNTIL:-}" '
      select(.role=="user" or .role=="assistant")
      | select(($lo=="" and $hi=="") or
               ((.user_sent_time|type)=="string" and ($lo=="" or .user_sent_time >= $lo)
                and ($hi=="" or .user_sent_time < $hi)))
      | . as $l | (.content // [])[]
      | select((.type // "")=="text"
               and ((.text // "") | ascii_downcase | contains($k|ascii_downcase)))
      | {sid:$sid, ts:$l.user_sent_time, role:$l.role, snippet:(.text[0:200])}' "$f"
done | head -30
```

## Strategy C3: Session metadata (map uuid -> project + date)
```bash
jq -rc '{sid:.session_id, cwd:.working_directory, branch:.git_branch, when:.created_at}' \
  "$HOME/.snowflake/cortex/conversations/${SID:?permitted UUID}.json"
```

## Strategy C4: Plans (per-repo)
`.cortex/` lives inside git repos, so use `--no-ignore --hidden` or a repo may gitignore it and
rg will silently skip it:
```bash
rg -l -i --no-ignore --hidden -F -- "${KEYWORD:?}" "${PLAN:?permitted plan path}"
```

## Strategy C5: Thread goals
```bash
sqlite3 -safe -readonly ~/.snowflake/cortex/thread_goals.sqlite '.schema thread_goals'
```
Bind the permitted thread IDs, exclusions and time bounds before selecting goal text.
Limit to 20 rows. If the schema cannot enforce the scope, report the gap.
