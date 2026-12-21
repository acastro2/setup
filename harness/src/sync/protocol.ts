// Shared wire format for harness cloud sync. Pure validation only, so the Worker and Bun client use one copy.
export const SYNC_TABLES = [
  "sessions",
  "rules",
  "requests",
  "applies",
  "workstreams",
  "workstream_steps",
  "workers",
  "bundles",
  "worktrees",
] as const

export type SyncTable = (typeof SYNC_TABLES)[number]

export interface SyncJournalRow {
  outbox_seq: number
  seq: number
  session_id: string | null
  turn: number | null
  time: number
  event: string
  rule_id: string | null
  outcome: string | null
  reason: string | null
  prompt_text: string | null
  args_hash: string | null
  output_hash: string | null
  data_json: string | null
  prev_hash: string
  row_hash: string
}

export interface SyncStateOp {
  outbox_seq: number
  table: SyncTable
  key: string
  op: "upsert" | "delete"
  row: Record<string, unknown> | null
}

export interface SyncBatch {
  stream_id: string
  journal: SyncJournalRow[]
  state: SyncStateOp[]
}

export interface SyncAck {
  ok: true
  ack_seq: number
  journal_accepted: number
  journal_duplicates: number
  state_accepted: number
  state_ignored: number
}

// Under the Durable Object SQLite 8 MB row limit, with room for one large journal row (for example a harness review diff).
export const SYNC_MAX_BODY_BYTES = 6_000_000
export const SYNC_MAX_BATCH_ROWS = 500
export const SYNC_MAX_LOCAL_BYTES = 900_000

const HEX64 = /^[0-9a-f]{64}$/i
const STREAM = /^[A-Za-z0-9_.:-]{1,128}$/
const TABLE = new Set<string>(SYNC_TABLES)

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v)
const isPosInt = (v: unknown): v is number => isInt(v) && v > 0
const isStr = (v: unknown): v is string => typeof v === "string"
const isNullableStr = (v: unknown): v is string | null => v === null || typeof v === "string"
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

function journalError(r: unknown): string | null {
  if (!isPlainObject(r)) return "journal row must be an object"
  if (!isPosInt(r.outbox_seq)) return "journal outbox_seq must be a positive integer"
  if (!isPosInt(r.seq)) return "journal seq must be a positive integer"
  if (!isNullableStr(r.session_id)) return "journal session_id must be string or null"
  if (!(r.turn === null || isInt(r.turn))) return "journal turn must be integer or null"
  if (!isInt(r.time)) return "journal time must be an integer"
  if (!isStr(r.event) || !r.event || r.event.length > 200) return "journal event must be a non-empty string"
  for (const k of ["rule_id", "outcome", "reason", "prompt_text", "args_hash", "output_hash", "data_json"] as const) {
    if (!isNullableStr(r[k])) return `journal ${k} must be string or null`
  }
  if (!isStr(r.prev_hash) || !r.prev_hash || r.prev_hash.length > 128)
    return "journal prev_hash must be a non-empty string"
  if (!isStr(r.row_hash) || !HEX64.test(r.row_hash)) return "journal row_hash must be a 64-char hex string"
  return null
}

function stateError(r: unknown): string | null {
  if (!isPlainObject(r)) return "state op must be an object"
  if (!isPosInt(r.outbox_seq)) return "state outbox_seq must be a positive integer"
  if (!isStr(r.table) || !TABLE.has(r.table)) return "state table is not allowed"
  if (!isStr(r.key) || !r.key || r.key.length > 500) return "state key must be a non-empty string"
  if (r.op !== "upsert" && r.op !== "delete") return "state op must be upsert or delete"
  if (r.op === "upsert" && !isPlainObject(r.row)) return "state upsert needs a row object"
  if (r.op === "delete" && r.row !== null) return "state delete needs row = null"
  return null
}

export function validateBatch(raw: unknown): string | null {
  if (!isPlainObject(raw)) return "body must be a JSON object"
  if (!isStr(raw.stream_id) || !STREAM.test(raw.stream_id)) return "stream_id is invalid"
  if (!Array.isArray(raw.journal)) return "journal must be an array"
  if (!Array.isArray(raw.state)) return "state must be an array"
  if (raw.journal.length + raw.state.length > SYNC_MAX_BATCH_ROWS * 2) return "batch has too many rows"
  for (const r of raw.journal) {
    const e = journalError(r)
    if (e) return e
  }
  for (const r of raw.state) {
    const e = stateError(r)
    if (e) return e
  }
  return null
}
