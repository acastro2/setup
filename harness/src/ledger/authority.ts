import type { Database } from "bun:sqlite"
import { getMeta, setMeta } from "./db.ts"
import { append, upsertSession } from "./journal.ts"
import { ulid } from "./ulid.ts"

export const GRANT_TTL_MS = 30 * 60 * 1000
// An elicited or question-tool Yes is spent by the next tool call, so its token lives 2 min.
// GRANT_TTL_MS stays the typed-line, CLI and page window.
export const ELICIT_GRANT_TTL_MS = 2 * 60 * 1000

export type Command =
  | { kind: "none" }
  | { kind: "grant"; grant: "merge" | "harness"; tokenId: string }
  | { kind: "switch"; action: "off" | "on" | "wrong" | "on-rule" | "rollback"; arg?: string }

export interface Channel {
  channel: "prompt" | "page" | "cli" | "question" | "elicit"
  session: string
  isRootSession: boolean
  text: string
  now?: number
}

const NONE: Command = { kind: "none" }
const HARNESS_OK = /^HARNESS-OK ([0-9a-f]{8}) ([0-9a-f]{8})$/
const SWITCH = /^harness (off|on|wrong|rollback)$/
const ON_RULE = /^harness on ([a-z][a-z0-9-]*)$/

export function isOff(db: Database): boolean {
  return getMeta(db, "harness_off") === "1"
}

export function grant(
  db: Database,
  ch: Channel,
  line: string,
  now: number,
  g: { kind: "merge" | "harness"; requestId?: string; target?: string; offerId?: string; message?: string },
): Command {
  if ((ch.channel === "prompt" || ch.channel === "question") && !ch.isRootSession) return NONE
  return db
    .transaction((): Command => {
      // Single use per offer: a second answer to the same grant.offer grants nothing.
      if (g.offerId) {
        const used = db
          .query(
            "select 1 as x from journal where event = 'grant' and json_extract(data_json, '$.offer_id') = ? limit 1",
          )
          .get(g.offerId)
        if (used) return NONE
      }
      upsertSession(db, { id: ch.session, tool: "unknown" })
      const ttl = ch.channel === "elicit" || ch.channel === "question" ? ELICIT_GRANT_TTL_MS : GRANT_TTL_MS
      const message = ch.channel === "elicit" ? (g.message ?? ch.text) : g.message
      const tokenId = ulid(now)
      const seq = append(db, {
        session_id: ch.session,
        event: "grant",
        outcome: "allow",
        prompt_text: line,
        data: {
          kind: g.kind,
          token_id: tokenId,
          pr: null,
          request_id: g.requestId ?? null,
          channel: ch.channel,
          ...(g.target !== undefined ? { target: g.target } : {}),
          ...(g.offerId !== undefined ? { offer_id: g.offerId } : {}),
          ...(message !== undefined ? { message } : {}),
        },
        time: now,
      })
      db.query(
        "insert into tokens(id, kind, session_id, grant_seq, request_id, pr, target, expires_at) values(?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(tokenId, g.kind, ch.session, seq, g.requestId ?? null, null, g.target ?? null, now + ttl)
      return { kind: "grant", grant: g.kind, tokenId }
    })
    .immediate()
}

function setKillSwitch(db: Database, ch: Channel, off: boolean, now: number): void {
  db.transaction(() => {
    upsertSession(db, { id: ch.session, tool: "unknown" })
    setMeta(db, "harness_off", off ? "1" : "0")
    append(db, {
      session_id: ch.session,
      event: off ? "harness.off" : "harness.on",
      data: { channel: ch.channel },
      time: now,
    })
  }).immediate()
}

// Only the first line counts, and only in a root session or on the page/cli. Everything else is none (D35).
export function command(db: Database, ch: Channel): Command {
  if (ch.channel === "elicit" || ch.channel === "question") return NONE
  if (ch.channel === "prompt" && !ch.isRootSession) return NONE
  const now = ch.now ?? Date.now()
  const line = ch.text.split(/\r?\n/, 1)[0].trim()

  const harness = HARNESS_OK.exec(line)
  if (harness) {
    const req = db
      .query(
        "select id from requests where state = 'open' and substr(sha, 1, 8) = ? and substr(digest, 1, 8) = ? order by created_at desc, id desc limit 1",
      )
      .get(harness[1], harness[2]) as { id: string } | null
    return req ? grant(db, ch, line, now, { kind: "harness", requestId: req.id }) : NONE
  }

  const onRule = ON_RULE.exec(line)
  if (onRule) return { kind: "switch", action: "on-rule", arg: onRule[1] }

  const sw = SWITCH.exec(line)
  if (!sw) return NONE
  const action = sw[1] as "off" | "on" | "wrong" | "rollback"
  if (action === "off" || action === "on") setKillSwitch(db, ch, action === "off", now)
  return { kind: "switch", action }
}

// A token counts only when its grant_seq points at the journal 'grant' row that names it (D70). A row inserted
// behind the guard's back has no such journal row, so it is never honoured.
const ACTIVE_GRANT_JOIN =
  "from tokens t join journal j on j.seq = t.grant_seq and j.event = 'grant' and json_extract(j.data_json, '$.token_id') = t.id"

// Harness tokens bind to the request (when requestId is given, else to the session).
// When target is given, it must match t.target exactly (no legacy null-target fallback).
export function holds(
  db: Database,
  q: { kind: "merge" | "harness"; session: string; requestId?: string; target?: string; now?: number },
): string | null {
  const target = q.target ?? null
  const row = db
    .query(
      `select t.id ${ACTIVE_GRANT_JOIN}
       where t.kind = ? and t.used_at is null and t.expires_at > ?
         and (? is null or t.target = ?)
         and (case when ? is null then t.session_id = ? else t.request_id = ? end)
       order by t.id desc limit 1`,
    )
    .get(q.kind, q.now ?? Date.now(), target, target, q.requestId ?? null, q.session, q.requestId ?? null) as {
    id: string
  } | null
  return row ? row.id : null
}

// Active D70-verified harness grants keyed by request_id -> latest expires_at.
export function activeHarnessGrants(db: Database, now = Date.now()): Map<string, number> {
  const rows = db
    .query(
      `select t.request_id, max(t.expires_at) as until ${ACTIVE_GRANT_JOIN}
       where t.kind = 'harness' and t.request_id is not null and t.used_at is null and t.expires_at > ?
       group by t.request_id`,
    )
    .all(now) as { request_id: string; until: number }[]
  return new Map(rows.map((g) => [g.request_id, g.until]))
}

// Active D70-verified merge grants keyed by `${pr}:${session_id}` -> latest expires_at.
export function activeMergeGrants(db: Database, now = Date.now()): Map<string, number> {
  const rows = db
    .query(
      `select t.pr, t.session_id, max(t.expires_at) as until ${ACTIVE_GRANT_JOIN}
       where t.kind = 'merge' and t.pr is not null and t.session_id is not null and t.used_at is null and t.expires_at > ?
       group by t.pr, t.session_id`,
    )
    .all(now) as { pr: number; session_id: string; until: number }[]
  return new Map(rows.map((g) => [`${g.pr}:${g.session_id}`, g.until]))
}

// True once. A second call, or an expired token, returns false.
export function consume(db: Database, tokenId: string, now: number = Date.now()): boolean {
  return (
    db.query("update tokens set used_at = ? where id = ? and used_at is null and expires_at > ?").run(now, tokenId, now)
      .changes === 1
  )
}

// The full review text goes on the journal row that review_seq points at, so the page can show what the digest covers.
export function requestApply(
  db: Database,
  r: { session: string; sha: string; digest: string; review?: string },
): string {
  return db
    .transaction(() => {
      upsertSession(db, { id: r.session, tool: "unknown" })
      const id = ulid()
      const now = Date.now()
      const seq = append(db, {
        session_id: r.session,
        event: "harness.request",
        prompt_text: r.review,
        verbatim: true,
        data: { request_id: id, sha: r.sha, digest: r.digest },
        time: now,
      })
      db.query(
        "insert into requests(id, session_id, sha, digest, review_seq, state, created_at) values(?, ?, ?, ?, ?, 'open', ?)",
      ).run(id, r.session, r.sha, r.digest, seq, now)
      return id
    })
    .immediate()
}
