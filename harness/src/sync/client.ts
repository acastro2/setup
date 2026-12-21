import type { Database } from "bun:sqlite"
import { randomUUID } from "node:crypto"
import { validateEndpoint, validateLedger, loadSyncConfig, type SyncConfig } from "./config.ts"
import {
  SYNC_MAX_BATCH_ROWS,
  SYNC_MAX_BODY_BYTES,
  SYNC_MAX_LOCAL_BYTES,
  SYNC_TABLES,
  validateBatch,
  type SyncAck,
  type SyncBatch,
  type SyncJournalRow,
  type SyncStateOp,
  type SyncTable,
} from "./protocol.ts"

export interface SyncSummary {
  ok: true
  batches: number
  journal: number
  state: number
  remaining: number
}

const ALLOWED = new Set<string>(SYNC_TABLES)

function getState(db: Database, key: string): string | null {
  const r = db.query("select value from sync_state where key = ?").get(key) as { value: string } | null
  return r ? r.value : null
}

function setState(db: Database, key: string, value: string): void {
  db.query("insert into sync_state(key, value) values(?, ?) on conflict(key) do update set value = excluded.value").run(
    key,
    value,
  )
}

function ensureStreamId(db: Database): string {
  const have = getState(db, "stream_id")
  if (have) return have
  const id = randomUUID()
  setState(db, "stream_id", id)
  return id
}

function stateTableExists(db: Database, table: string): boolean {
  return Boolean(db.query("select 1 as x from sqlite_master where type = 'table' and name = ?").get(table))
}

function rowForKey(db: Database, table: SyncTable, key: string): Record<string, unknown> | null {
  if (!ALLOWED.has(table) || !stateTableExists(db, table)) return null
  const row = db.query(`select * from "${table}" where id = ?`).get(key) as Record<string, unknown> | null
  if (!row) return null
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v]))
}

function pendingRows(db: Database, maxRows: number): Array<Record<string, any>> {
  return db
    .query("select seq, kind, table_name, row_key, op, payload_json from sync_outbox order by seq limit ?")
    .all(maxRows) as Array<Record<string, any>>
}

function buildBatch(
  db: Database,
  maxRows = SYNC_MAX_BATCH_ROWS,
  maxBytes = SYNC_MAX_LOCAL_BYTES,
): { batch: SyncBatch; outboxSeqs: number[]; streamId: string; maxSeq: number } | null {
  const streamId = ensureStreamId(db)
  const rows = pendingRows(db, maxRows)
  if (!rows.length) return null
  const journal: SyncJournalRow[] = []
  const state: SyncStateOp[] = []
  const outboxSeqs: number[] = []
  const maxRowBytes = SYNC_MAX_BODY_BYTES - 4096
  let bytes = 0
  let maxSeq = 0
  for (const r of rows) {
    const seq = Number(r.seq)
    let rowJson: string
    if (r.kind === "journal") {
      const p = JSON.parse(String(r.payload_json)) as Record<string, unknown>
      const j: SyncJournalRow = {
        outbox_seq: seq,
        seq: Number(p.seq),
        session_id: (p.session_id ?? null) as string | null,
        turn: p.turn == null ? null : Number(p.turn),
        time: Number(p.time),
        event: String(p.event),
        rule_id: (p.rule_id ?? null) as string | null,
        outcome: (p.outcome ?? null) as string | null,
        reason: (p.reason ?? null) as string | null,
        prompt_text: (p.prompt_text ?? null) as string | null,
        args_hash: (p.args_hash ?? null) as string | null,
        output_hash: (p.output_hash ?? null) as string | null,
        data_json: (p.data_json ?? null) as string | null,
        prev_hash: String(p.prev_hash),
        row_hash: String(p.row_hash),
      }
      rowJson = JSON.stringify(j)
      const size = Buffer.byteLength(rowJson)
      if (size > maxRowBytes)
        throw new Error(
          `sync outbox seq ${seq} journal row is ${size} bytes, exceeds the ${maxRowBytes}-byte row limit`,
        )
      if (outboxSeqs.length && bytes + size > maxBytes) break
      bytes += size
      journal.push(j)
    } else if (r.kind === "state") {
      const table = String(r.table_name) as SyncTable
      const key = String(r.row_key)
      const op = String(r.op)
      if (!ALLOWED.has(table)) {
        outboxSeqs.push(seq)
        maxSeq = seq
        continue
      }
      let row: Record<string, unknown> | null = null
      if (op === "upsert") row = rowForKey(db, table, key)
      const s: SyncStateOp = {
        outbox_seq: seq,
        table,
        key,
        op: row ? "upsert" : "delete",
        row,
      }
      rowJson = JSON.stringify(s)
      const size = Buffer.byteLength(rowJson)
      if (size > maxRowBytes)
        throw new Error(`sync outbox seq ${seq} state row is ${size} bytes, exceeds the ${maxRowBytes}-byte row limit`)
      if (outboxSeqs.length && bytes + size > maxBytes) break
      bytes += size
      state.push(s)
    } else {
      // Unknown outbox kind from a newer local writer: do not block the queue forever.
      outboxSeqs.push(seq)
      maxSeq = seq
      continue
    }
    outboxSeqs.push(seq)
    maxSeq = seq
    if (bytes >= maxBytes) break
  }
  if (!journal.length && !state.length && !outboxSeqs.length) return null
  const batch: SyncBatch = { stream_id: streamId, journal, state }
  const batchBytes = Buffer.byteLength(JSON.stringify(batch), "utf8")
  if (batchBytes > SYNC_MAX_BODY_BYTES) {
    throw new Error(`sync batch is ${batchBytes} bytes, exceeds the ${SYNC_MAX_BODY_BYTES}-byte body limit`)
  }
  return { batch, outboxSeqs, streamId, maxSeq }
}

export class SyncHttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = "SyncHttpError"
    this.status = status
  }
}

export async function pushBatch(cfg: SyncConfig, batch: SyncBatch, fetchImpl: typeof fetch = fetch): Promise<SyncAck> {
  const endpoint = validateEndpoint(cfg.endpoint)
  const ledger = validateLedger(cfg.ledger)
  const res = await fetchImpl(`${endpoint}/v1/ledgers/${encodeURIComponent(ledger)}/ingest`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${cfg.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(batch),
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {}
  if (!res.ok) {
    const msg =
      body && typeof body === "object" && typeof (body as any).error === "string"
        ? (body as any).error
        : text.slice(0, 300)
    throw new SyncHttpError(res.status, msg || `sync failed with HTTP ${res.status}`)
  }
  const ack = body as Partial<SyncAck>
  if (!ack || ack.ok !== true || typeof ack.ack_seq !== "number")
    throw new Error("sync server returned an invalid acknowledgement")
  return ack as SyncAck
}

export async function syncOnce(
  db: Database,
  opts: { fetchImpl?: typeof fetch; config?: SyncConfig; maxBatches?: number; now?: () => number } = {},
): Promise<SyncSummary> {
  const cfg = opts.config ?? loadSyncConfig()
  if (!cfg)
    throw new Error(
      "sync is not configured: run `harness sync setup --endpoint URL --machine NAME` and pipe the token on stdin",
    )
  const fetchImpl = opts.fetchImpl ?? fetch
  const now = opts.now ?? (() => Date.now())
  const maxBatches = opts.maxBatches ?? 1000
  let batches = 0
  let journal = 0
  let state = 0
  try {
    for (; batches < maxBatches; batches++) {
      const built = buildBatch(db)
      if (!built) break
      const err = validateBatch(built.batch)
      if (err) throw new Error(`local sync batch is invalid: ${err}`)
      const ack = await pushBatch(cfg, built.batch, fetchImpl)
      if (ack.ack_seq <= 0) throw new Error("sync server accepted no rows")
      db.transaction(() => {
        db.query("delete from sync_outbox where seq <= ?").run(ack.ack_seq)
        setState(db, "last_outbox_seq", String(ack.ack_seq))
        setState(db, "last_success_at", String(now()))
        setState(db, "last_error", "")
      }).immediate()
      journal += ack.journal_accepted ?? 0
      state += ack.state_accepted ?? 0
    }
  } catch (e) {
    try {
      setState(db, "last_error", e instanceof Error ? e.message : String(e))
    } catch {}
    throw e
  }
  const remaining = Number((db.query("select count(*) as n from sync_outbox").get() as { n: number }).n)
  return { ok: true, batches, journal, state, remaining }
}

export function syncStatus(db: Database): {
  configured: boolean
  endpoint?: string
  ledger?: string
  machine_id?: string
  stream_id?: string | null
  pending_journal: number
  pending_state: number
  last_outbox_seq: string | null
  last_success_at: string | null
  last_error: string | null
} {
  let cfg: SyncConfig | null = null
  let cfgError: string | null = null
  try {
    cfg = loadSyncConfig()
  } catch (e) {
    cfgError = e instanceof Error ? e.message : String(e)
  }
  const hasOutbox = Boolean(
    db.query("select 1 as x from sqlite_master where type = 'table' and name = 'sync_outbox'").get(),
  )
  const counts = hasOutbox
    ? (db.query("select kind, count(*) as n from sync_outbox group by kind").all() as Array<{
        kind: string
        n: number
      }>)
    : []
  const byKind = new Map(counts.map((r) => [r.kind, Number(r.n)]))
  const get = (key: string) => (hasOutbox ? getState(db, key) : null)
  return {
    configured: Boolean(cfg),
    ...(cfg ? { endpoint: cfg.endpoint, ledger: cfg.ledger, machine_id: cfg.machine_id } : {}),
    ...(cfgError ? { last_error: cfgError } : {}),
    stream_id: get("stream_id"),
    pending_journal: byKind.get("journal") ?? 0,
    pending_state: byKind.get("state") ?? 0,
    last_outbox_seq: get("last_outbox_seq"),
    last_success_at: get("last_success_at"),
    last_error: cfgError ?? get("last_error"),
  }
}
