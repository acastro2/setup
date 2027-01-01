# SOURCE B: OpenCode history (CURRENT)

**Path**: `~/.local/share/opencode/opencode.db` (SQLite, large; read-only, time- and `LIMIT`-bounded).

Source B is current OpenCode history and primary for recent OpenCode work, including user and
assistant messages. Open queries with `sqlite3 -safe -readonly`; never write. Scope rules in
[SKILL.md](../SKILL.md#scope-comes-first) come first: apply session, path, exclusions, type,
and time before keyword matching and before any `LIMIT`. Also skip subagents
(`session_v2.parent_id IS NOT NULL`) unless the parent points at them, skip `*-smoke`,
`cctest`, and `/.gather/` directories, and never sort recent work by `time_archived` alone.

## Schema and safe bindings

`session_v2` columns: `id,title,parent_id,directory,agent,model,time_created,time_updated,time_archived`.
`session_message(id,seq,session_id,type,time_created,data)` holds user text where `type = 'user'`
at `json_extract(data, '$.text')`. `session_part(message_id,session_id,ordinal,type,time_created,data)`
holds assistant text where `type = 'text'` (drop `reasoning` and `tool`), ordered by
`time_created, ordinal`. Timestamps are epoch ms. On 2026-11-24 `claude-agent` assistant rows
had `content: []` in `session_message`, so read assistant text from `session_part`. Select
messages and parts by `time_created` first, then look up `session_v2` by exact `id`; a `LIKE`
join on the id hit the 120 s timeout twice (2026-10-14).

`.parameter set` evaluates its value as SQL, so never pass raw text to it. Encode every input
as hex with `od -v` and bind it as `CAST(X'<hex>' AS TEXT)`; `-v` keeps repeated bytes from
becoming `*`. Match literal keywords with `instr`, never `%` wildcards. `PATH_SCOPE` matches a
directory exactly or as a parent prefix. `EXCLUDE` is one literal exclusion: an exact session
id or a path substring. For several exclusions, add one exact-id or path predicate per extra
value before matching and `LIMIT`, then bind each; if the host cannot apply the full list
before reads, decline the scope as unsupported instead of running a partial list. Leave
`SINCE` and `UNTIL` blank only for an exact-session read (B4–B6). B1–B3 need both
bounds. Compare indexed times directly, not through optional `OR` filters. Time bounds are half-open
(`SINCE <= t < UNTIL`) at epoch ms, computed as
`CAST(round((julianday(ts) - 2440587.5) * 86400000) AS INTEGER)` so milliseconds are not
truncated by `strftime('%s', ...)`.

```bash
DB=~/.local/share/opencode/opencode.db
KEYWORD="authentication"; SINCE="2026-11-01"; UNTIL="2027-01-01"
SESSION_ID=""; PATH_SCOPE=""; EXCLUDE=""

hex() { printf '%s' "$1" | od -v -An -tx1 | tr -d ' \n'; }
bind() { printf "CAST(X'%s' AS TEXT)" "$(hex "$1")"; }
bq() {
  sqlite3 -safe -readonly \
    -cmd ".parameter set :kw \"$(bind "$KEYWORD")\"" \
    -cmd ".parameter set :id \"$(bind "$SESSION_ID")\"" \
    -cmd ".parameter set :path \"$(bind "$PATH_SCOPE")\"" \
    -cmd ".parameter set :exclude \"$(bind "$EXCLUDE")\"" \
    -cmd ".parameter set :since \"$(bind "$SINCE")\"" \
    -cmd ".parameter set :until \"$(bind "$UNTIL")\"" \
    "$DB" "$@"
}
```

## Strategy B1: Full-text search (primary)

Use a short window. Keep the [materialization boundary](https://www.sqlite.org/lang_with.html#materialization_hints)
so the keyword filter cannot parse JSON from excluded sessions.

```bash
bq <<'SQL'
WITH scoped AS MATERIALIZED (
SELECT s.id AS session_id, s.title, x.time_created, x.role, x.data
FROM (
  SELECT session_id, 'user' AS role, time_created, data
  FROM session_message WHERE type = 'user'
    AND time_created >= CAST(round((julianday(:since) - 2440587.5) * 86400000) AS INTEGER)
    AND time_created <  CAST(round((julianday(:until) - 2440587.5) * 86400000) AS INTEGER)
  UNION ALL
  SELECT session_id, 'assistant', time_created, data
  FROM session_part WHERE type = 'text'
    AND time_created >= CAST(round((julianday(:since) - 2440587.5) * 86400000) AS INTEGER)
    AND time_created <  CAST(round((julianday(:until) - 2440587.5) * 86400000) AS INTEGER)
) x
JOIN session_v2 s ON s.id = x.session_id
WHERE (:id = '' OR s.id = :id) AND (s.parent_id IS NULL OR :id = s.id)
  AND (:path = '' OR s.directory = :path OR substr(COALESCE(s.directory, ''), 1, length(:path) + 1) = :path || '/')
  AND (:exclude = '' OR (s.id <> :exclude AND instr(COALESCE(s.directory, ''), :exclude) = 0))
  AND instr(COALESCE(s.directory, ''), '-smoke') = 0
  AND instr(COALESCE(s.directory, ''), 'cctest') = 0
  AND instr(COALESCE(s.directory, '') || '/', '/.gather/') = 0
)
SELECT session_id, title, time_created, role, substr(json_extract(data, '$.text'), 1, 200) AS snippet
FROM scoped
WHERE instr(lower(json_extract(data, '$.text')), lower(:kw)) > 0
ORDER BY time_created DESC
LIMIT 30;
SQL
```

## Strategy B2: Session title search

```bash
bq <<'SQL'
SELECT s.id, s.title, s.directory, s.agent, s.model,
       datetime(s.time_updated / 1000, 'unixepoch') AS updated_utc
FROM session_v2 s
WHERE s.time_updated >= CAST(round((julianday(:since) - 2440587.5) * 86400000) AS INTEGER)
  AND s.time_updated <  CAST(round((julianday(:until) - 2440587.5) * 86400000) AS INTEGER)
  AND (:id = '' OR s.id = :id) AND (s.parent_id IS NULL OR :id = s.id)
  AND (:path = '' OR s.directory = :path OR substr(COALESCE(s.directory, ''), 1, length(:path) + 1) = :path || '/')
  AND (:exclude = '' OR (s.id <> :exclude AND instr(COALESCE(s.directory, ''), :exclude) = 0))
  AND instr(COALESCE(s.directory, ''), '-smoke') = 0
  AND instr(COALESCE(s.directory, ''), 'cctest') = 0
  AND instr(COALESCE(s.directory, '') || '/', '/.gather/') = 0
  AND instr(lower(COALESCE(s.title, '')), lower(:kw)) > 0
ORDER BY s.time_updated DESC
LIMIT 20;
SQL
```

## Strategy B3: Recent context (time-first)

```bash
bq <<'SQL'
SELECT s.id AS session_id, s.title, s.directory, s.agent, s.model,
       datetime(MAX(x.time_created) / 1000, 'unixepoch') AS last_message_utc
FROM (
  SELECT session_id, time_created FROM session_message WHERE type = 'user'
    AND time_created >= CAST(round((julianday(:since) - 2440587.5) * 86400000) AS INTEGER)
    AND time_created <  CAST(round((julianday(:until) - 2440587.5) * 86400000) AS INTEGER)
  UNION ALL
  SELECT session_id, time_created FROM session_part WHERE type = 'text'
    AND time_created >= CAST(round((julianday(:since) - 2440587.5) * 86400000) AS INTEGER)
    AND time_created <  CAST(round((julianday(:until) - 2440587.5) * 86400000) AS INTEGER)
) x
JOIN session_v2 s ON s.id = x.session_id
WHERE (:id = '' OR s.id = :id) AND (s.parent_id IS NULL OR :id = s.id)
  AND (:path = '' OR s.directory = :path OR substr(COALESCE(s.directory, ''), 1, length(:path) + 1) = :path || '/')
  AND (:exclude = '' OR (s.id <> :exclude AND instr(COALESCE(s.directory, ''), :exclude) = 0))
  AND instr(COALESCE(s.directory, ''), '-smoke') = 0
  AND instr(COALESCE(s.directory, ''), 'cctest') = 0
  AND instr(COALESCE(s.directory, '') || '/', '/.gather/') = 0
GROUP BY s.id
ORDER BY MAX(x.time_created) DESC
LIMIT 20;
SQL
```

## Strategy B4: Legacy message table (historical only)

Legacy `session`, `message`, and `todo` tables are stale (last row 2026-08). Use B4 and B5
only for a historical question with a nonempty `SESSION_ID`. They enforce that exact session
id and an exact-id `EXCLUDE`, but cannot enforce a date window, path, or path-like exclusion:
when the request names any of those, report `not searched — legacy tables cannot enforce <scope>`.
These queries return no rows when such a scope is bound. Verify columns
with `.schema`; read only JSON `text` fields and return a short snippet, never raw data.

```bash
bq <<'SQL'
WITH legacy AS (
  SELECT s.id AS session_id, s.title, s.time_archived,
         CASE WHEN json_valid(m.data)
              THEN CASE WHEN json_type(m.data, '$.text') = 'text'
                        THEN json_extract(m.data, '$.text') ELSE '' END
              ELSE '' END AS text
  FROM session s JOIN message m ON s.id = m.session_id
  WHERE s.id = :id AND :id <> ''
    AND (:exclude = '' OR (s.id <> :exclude AND instr(:exclude, '/') = 0))
)
SELECT session_id, title, substr(text, 1, 200) AS snippet,
       datetime(time_archived / 1000, 'unixepoch') AS archived_utc
FROM legacy
WHERE :since = '' AND :until = '' AND :path = ''
  AND text <> '' AND instr(lower(text), lower(:kw)) > 0
ORDER BY time_archived DESC
LIMIT 30;
SQL
```

## Strategy B5: Todos (legacy, historical only)

```bash
bq <<'SQL'
SELECT session_id, content, status, priority FROM todo
WHERE :since = '' AND :until = '' AND :path = ''
  AND session_id = :id AND :id <> ''
  AND (:exclude = '' OR (session_id <> :exclude AND instr(:exclude, '/') = 0))
  AND typeof(content) = 'text'
  AND instr(lower(content), lower(:kw)) > 0
ORDER BY priority DESC, status ASC LIMIT 20;
SQL
```

## Strategy B6: Exact session read (named session)

Set `SESSION_ID`. No keyword search and no `LIKE` on the id. Exact id, path, exclusions, and an
optional date window apply before rows; the metadata row is returned only when the window has
an authorized user or assistant text row. Page with the stable tuple
`(time_created, message_id, role, pos)` because assistant `ordinal` repeats per message; do not
assume `LIMIT 200` returned the whole session.

```bash
bq <<'SQL'
SELECT s.id, s.title, s.parent_id, s.directory, s.agent, s.model,
       datetime(s.time_created / 1000, 'unixepoch') AS created_utc,
       datetime(s.time_updated / 1000, 'unixepoch') AS updated_utc
FROM session_v2 s
WHERE s.id = :id AND :id <> ''
  AND (:path = '' OR s.directory = :path OR substr(COALESCE(s.directory, ''), 1, length(:path) + 1) = :path || '/')
  AND (:exclude = '' OR (s.id <> :exclude AND instr(COALESCE(s.directory, ''), :exclude) = 0))
  AND instr(COALESCE(s.directory, ''), '-smoke') = 0
  AND instr(COALESCE(s.directory, ''), 'cctest') = 0
  AND instr(COALESCE(s.directory, '') || '/', '/.gather/') = 0
  AND EXISTS (
    SELECT 1 FROM session_message m WHERE m.session_id = s.id AND m.type = 'user'
      AND (:since = '' OR m.time_created >= CAST(round((julianday(:since) - 2440587.5) * 86400000) AS INTEGER))
      AND (:until = '' OR m.time_created <  CAST(round((julianday(:until) - 2440587.5) * 86400000) AS INTEGER))
    UNION ALL
    SELECT 1 FROM session_part p WHERE p.session_id = s.id AND p.type = 'text'
      AND (:since = '' OR p.time_created >= CAST(round((julianday(:since) - 2440587.5) * 86400000) AS INTEGER))
      AND (:until = '' OR p.time_created <  CAST(round((julianday(:until) - 2440587.5) * 86400000) AS INTEGER))
  );

WITH scoped AS (
  SELECT s.id FROM session_v2 s
  WHERE s.id = :id AND :id <> ''
    AND (:path = '' OR s.directory = :path OR substr(COALESCE(s.directory, ''), 1, length(:path) + 1) = :path || '/')
    AND (:exclude = '' OR (s.id <> :exclude AND instr(COALESCE(s.directory, ''), :exclude) = 0))
    AND instr(COALESCE(s.directory, ''), '-smoke') = 0
    AND instr(COALESCE(s.directory, ''), 'cctest') = 0
    AND instr(COALESCE(s.directory, '') || '/', '/.gather/') = 0
), rows AS (
  SELECT 'user' AS role, m.id AS message_id, m.seq AS pos, m.time_created,
         json_extract(m.data, '$.text') AS text
  FROM scoped s JOIN session_message m ON m.session_id = s.id
  WHERE m.type = 'user'
    AND (:since = '' OR m.time_created >= CAST(round((julianday(:since) - 2440587.5) * 86400000) AS INTEGER))
    AND (:until = '' OR m.time_created <  CAST(round((julianday(:until) - 2440587.5) * 86400000) AS INTEGER))
  UNION ALL
  SELECT 'assistant', p.message_id, p.ordinal, p.time_created,
         json_extract(p.data, '$.text')
  FROM scoped s JOIN session_part p ON p.session_id = s.id
  WHERE p.type = 'text'
    AND (:since = '' OR p.time_created >= CAST(round((julianday(:since) - 2440587.5) * 86400000) AS INTEGER))
    AND (:until = '' OR p.time_created <  CAST(round((julianday(:until) - 2440587.5) * 86400000) AS INTEGER))
)
SELECT role, message_id, pos, time_created, datetime(time_created / 1000, 'unixepoch') AS at_utc, text
FROM rows ORDER BY time_created, message_id, role, pos LIMIT 200;
SQL
```
