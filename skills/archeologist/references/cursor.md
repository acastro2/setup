# SOURCE H: Cursor sessions, CLI and IDE (CURRENT, PRIMARY)

## Contents

- Storage layout and line schema
- H1: candidate-session triage
- H2: full-text search with provenance
- H3: session listing (CLI and IDE)
- H4: reading a session in order
- H5: tool calls
- Pitfalls
- Citation format

Work done in **Cursor**, the `cursor-agent` CLI and the Cursor IDE agent, is the third current
coding store after Claude Code and OpenCode. Read-only: never write to `~/.cursor/` or the IDE
database. Open the database with `sqlite3 -safe -readonly`; the IDE holds it open and a write lock
can corrupt it. Layout verified 2026-11-11 on `cursor-agent` 2026.11.11.

Scope rules in [SKILL.md](../SKILL.md#scope-comes-first) come first. Search only the permitted
project folders, exclusions, and date window; the whole transcript glob is allowed only when
scope permits it.

## Storage layout

- **Transcripts, both CLI and IDE:**
  `~/.cursor/projects/<encoded-cwd>/agent-transcripts/<uuid>/<uuid>.jsonl`. `<encoded-cwd>` is
  the absolute path with `/` as `-`, without the leading dash
  (`/Users/<user>/Developer` → `Users-<user>-Developer`); long paths are cut and end in a short
  hash (`...-Library-CloudStorage-1a2b3c4`). It is lossy, so do not decode it to a path; take the real
  cwd from H3. A window with no folder writes to `empty-window/`. This is
  the one readable store for both clients: on 2026-11-11 it held 12 of 14 CLI chats and 4 of 7
  IDE composers (the rest were empty drafts).
- **CLI chat index:** `~/.cursor/chats/<hash>/<uuid>/meta.json` →
  `{"createdAtMs", "updatedAtMs", "cwd", "hasConversation"}`. `store.db` beside it is a blob
  store; do not parse it, because the transcript has the same text.
- **IDE chat index:** `~/Library/Application Support/Cursor/User/globalStorage/state.vscdb`,
  table `composerHeaders` (`composerId`, `workspaceId`, `createdAt`, `lastUpdatedAt` epoch-ms,
  `isArchived`, `isSubagent`, `value` JSON with `.name` = chat title). The workspace folder is in
  `~/Library/Application Support/Cursor/User/workspaceStorage/<workspaceId>/workspace.json`
  (`.folder`, a `file://` URI).

## Line schema

| Line | Shape |
|---|---|
| user turn | `{"role":"user","message":{"content":[{"type":"text","text":"<timestamp>Wednesday, Nov 11, 2026, 11:11 AM (UTC-6)</timestamp>\n<user_query>…</user_query>"}]}}` |
| assistant turn | `{"role":"assistant","message":{"content":[{"type":"text","text":…} or {"type":"tool_use","name":…,"input":{…}}]}}` |
| turn end | `{"type":"turn_ended","status":"success"}` (no `role`) |

- **Only user turns carry a time**, inside the `<timestamp>` tag, in local time with the UTC
  offset. Every user turn had one on 2026-11-11 (34 of 34). Assistant turns have none: date
  them by the user turn before them.
- **No tool results.** The transcript keeps the tool call (`tool_use`), never what the tool
  returned. A claim that rests on a tool's output cannot be quoted from here.
- The session id is the `<uuid>` in the file name. The file has no header line.

Resume: `cursor-agent --resume <uuid>` (CLI chats). IDE chats open from the IDE's chat history.

## Strategy H1: Triage

Use H3 first. Set `ROOT` to one verified, permitted project transcript folder. The examples
in H1, H2, H4 and H5 assume all turns in their input are permitted. Do not run a folder
search for a named session. If any file is excluded, use only approved file paths.

For a window, select candidate files by mtime, including older sessions still active.
Stream each candidate in order. Read each user turn's `<timestamp>` with its UTC offset
before matching text. Keep that turn and its replies only until the next user turn and
only if its timestamp is in range. Skip undated turns that cannot be placed. Apply the
text filters below to that stream, never to the original file or folder.

```bash
ROOT="${PROJECT_DIR:?set the permitted project folder}/agent-transcripts"
rg -l -i -g '*.jsonl' -g '!**/private-tmp-*/**' -g '!**/*slack-via-cursor*/**' \
  -F -- "$KEYWORD" "$ROOT"
```

## Strategy H2: Full-text content search (with provenance)

The id comes from the file name and the project from the folder, so use a loop, not `xargs`.
The filter is total: it skips `turn_ended` lines and non-text blocks.

```bash
KEYWORD="authentication"
for f in "${FILES[@]}"; do  # approved transcript paths only
  sid=$(basename "$f" .jsonl); proj=$(echo "$f" | sed -E 's#.*/projects/([^/]+)/agent-transcripts/.*#\1#')
  jq -rc --arg k "$KEYWORD" --arg sid "$sid" --arg p "$proj" '
    select(.role=="user" or .role=="assistant") | . as $l
    | (.message.content // [])[]
    | select(.type=="text" and ((.text // "") | ascii_downcase | contains($k|ascii_downcase)))
    | {sid:$sid, project:$p, role:$l.role,
       ts:((.text | capture("<timestamp>(?<t>[^<]+)</timestamp>").t) // null),
       snippet:(.text[0:200])}' "$f" 2>/dev/null
done | head -30
```

## Strategy H3: Session listing (uuid → cwd + start + title)

List only candidate IDs in scope. For CLI chats, pass the permitted `meta.json` paths
in `META` after filtering IDs, paths and exclusions. Match the real `cwd` before using
the transcript. For a window, select by activity as in H1, not just the creation date.

```bash
for m in "${META[@]}"; do
  jq -rc --arg id "$(basename "$(dirname "$m")")" --arg cwd "${CWD_SCOPE:-}" '
    select((.cwd // "") | test("slack-via-cursor|(^|/)private-tmp-|^/private/tmp/") | not)
    | select($cwd == "" or .cwd == $cwd)
    | {sid:$id, cwd, created:(.createdAtMs/1000|todate)}' "$m"
done | sort
```

For IDE chats, use `sqlite3 -safe -readonly` on the index above. Select only `composerId`,
`workspaceId` and times for permitted candidates (`isArchived=0 AND isSubagent=0`).
Resolve the workspace folder and check exclusions before reading the title or transcript.
If you cannot establish scope, report the gap instead of listing all chats.

## Strategy H4: Read a session in order

```bash
F="${ROOT:?}/${SID:?}/${SID}.jsonl"  # exact approved UUID from H3
jq -r 'select(.role) | . as $l | (.message.content // [])[] | select(.type=="text")
  | "[\($l.role)] \(.text)\n---"' "$F" | head -200
```

## Strategy H5: Tool calls (what the agent tried to do)

```bash
jq -rc 'select(.role=="assistant") | .message.content[] | select(.type=="tool_use")
  | {tool:.name, input:(.input|tostring|.[0:160])}' "$F"
```

## Pitfalls

- **Skip scratch and bridge sessions.** `private-tmp-*` project folders are scratch runs started
  from other agents. Any folder or cwd containing `slack-via-cursor` holds chats from the retired
  Slack bridge (`Users-<user>-local-share-slack-via-cursor`): the bridge script is deleted, but its
  old chats remain and are not Alex's work.
- `empty-window/` is real work in an IDE window with no folder open; do not skip it.
- The IDE flushes the transcript while a chat runs. A file can be newer than its
  `lastUpdatedAt`, so select by file mtime and filter turns by their `<timestamp>`.

## Citation format

Cite as: `Cursor: <uuid> (cwd: /path, YYYY-MM-DD)` — add `CLI` or `IDE` when you know it.
