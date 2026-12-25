import { DurableObject } from "cloudflare:workers"
import { validateBatch, type SyncBatch } from "../../src/sync/protocol.ts"
import { archiveGroups, selectNewest, type ArchiveRow } from "./archive.ts"

export interface Env {
  LEDGER: DurableObjectNamespace
  SYNC_TOKENS?: string
  READ_TOKENS?: string
  ARCHIVE?: R2Bucket
  ARCHIVE_MAX_ROWS?: string
}

class ConflictError extends Error {}

export interface HistoryFilters {
  limit?: number
  machine_id?: string
  event?: string
  before?: number
}

export interface ExportFilters {
  kind?: string
  machine_id?: string
  stream_id?: string
  after_seq?: number
  after?: string
  limit?: number
}

type ManifestRow = {
  machine_id: string
  stream_id: string
  first_seq: number
  last_seq: number
  first_time: number
  last_time: number
  row_count: number
  key: string
  last_hash: string
}

type HistoryRow = {
  machine_id: string
  stream_id: string
  local_seq: number
  session_id: string | null
  turn: number | null
  time: number
  event: string
  rule_id: string | null
  outcome: string | null
  reason: string | null
  prompt_text: string | null
  data_json: string | null
  row_hash: string
}

type FullJournalRow = ArchiveRow

function isLegacyKey(key: string): boolean {
  return key.split("/").length === 3
}

function encodeCursor(c: { m: string; t: string; k: string }): string {
  const bytes = new TextEncoder().encode(JSON.stringify(c))
  let bin = ""
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function decodeCursor(s: string): { m: string; t: string; k: string } | null {
  try {
    const b64 = s.replace(/-/g, "+").replace(/_/g, "/")
    const pad = b64 + "=".repeat((4 - (b64.length % 4)) % 4)
    const bin = atob(pad)
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0))
    const obj = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>
    if (obj && typeof obj.m === "string" && typeof obj.t === "string" && typeof obj.k === "string") {
      return { m: obj.m, t: obj.t, k: obj.k }
    }
    return null
  } catch {
    return null
  }
}

export class LedgerDO extends DurableObject<Env> {
  private sql: SqlStorage
  private lock: Promise<unknown> = Promise.resolve()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    ctx.blockConcurrencyWhile(async () => {
      try {
        this.ensureTables()
      } catch {
        // Row-write exhaustion can block DDL. Existing tables still serve reads.
      }
      try {
        this.initCounters()
      } catch {
        // Counters are an optimization; fall back to live counts if they cannot be stored.
      }
    })
  }

  private hasTable(name: string): boolean {
    return Boolean(this.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray()[0])
  }

  private hasIndex(name: string): boolean {
    return Boolean(this.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = ?", name).toArray()[0])
  }

  private ensureTables(): void {
    if (!this.hasTable("streams")) {
      this.sql.exec(`
        CREATE TABLE streams (
          machine_id   TEXT NOT NULL,
          stream_id    TEXT NOT NULL,
          last_seq     INTEGER,
          last_hash    TEXT,
          chain_anchor TEXT,
          last_seen    INTEGER NOT NULL,
          PRIMARY KEY (machine_id, stream_id)
        )
      `)
    }
    if (!this.hasTable("journal")) {
      this.sql.exec(`
        CREATE TABLE journal (
          machine_id   TEXT NOT NULL,
          stream_id    TEXT NOT NULL,
          local_seq    INTEGER NOT NULL,
          session_id   TEXT,
          turn         INTEGER,
          time         INTEGER NOT NULL,
          event        TEXT NOT NULL,
          rule_id      TEXT,
          outcome      TEXT,
          reason       TEXT,
          prompt_text  TEXT,
          args_hash    TEXT,
          output_hash  TEXT,
          data_json    TEXT,
          prev_hash    TEXT NOT NULL,
          row_hash     TEXT NOT NULL,
          received_at  INTEGER NOT NULL,
          PRIMARY KEY (machine_id, row_hash),
          UNIQUE (machine_id, stream_id, local_seq)
        )
      `)
    }
    if (!this.hasIndex("journal_time")) this.sql.exec("CREATE INDEX journal_time ON journal(time)")
    if (!this.hasIndex("journal_session")) this.sql.exec("CREATE INDEX journal_session ON journal(machine_id, session_id)")
    if (!this.hasIndex("journal_event")) this.sql.exec("CREATE INDEX journal_event ON journal(event)")
    if (!this.hasIndex("journal_stream_seq")) this.sql.exec("CREATE INDEX journal_stream_seq ON journal(machine_id, stream_id, local_seq)")
    if (!this.hasTable("journal_batches")) {
      this.sql.exec(`
        CREATE TABLE journal_batches (
          machine_id  TEXT NOT NULL,
          stream_id   TEXT NOT NULL,
          first_seq   INTEGER NOT NULL,
          last_seq    INTEGER NOT NULL,
          first_time  INTEGER NOT NULL,
          last_time   INTEGER NOT NULL,
          row_count   INTEGER NOT NULL,
          key         TEXT NOT NULL,
          last_hash   TEXT NOT NULL,
          received_at INTEGER NOT NULL,
          PRIMARY KEY (machine_id, stream_id, first_seq)
        )
      `)
    }
    if (!this.hasIndex("journal_batches_time")) this.sql.exec("CREATE INDEX journal_batches_time ON journal_batches(last_time)")
    if (!this.hasTable("state_rows")) {
      this.sql.exec(`
        CREATE TABLE state_rows (
          machine_id  TEXT NOT NULL,
          table_name  TEXT NOT NULL,
          row_key     TEXT NOT NULL,
          op_seq      INTEGER NOT NULL,
          deleted     INTEGER NOT NULL DEFAULT 0,
          row_json    TEXT,
          updated_at  INTEGER NOT NULL,
          PRIMARY KEY (machine_id, table_name, row_key)
        )
      `)
    }
    if (!this.hasIndex("state_rows_table")) this.sql.exec("CREATE INDEX state_rows_table ON state_rows(table_name, deleted)")
    if (!this.hasTable("meta")) this.sql.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
  }

  private metaMap(): Map<string, string> {
    if (!this.hasTable("meta")) return new Map()
    const rows = this.sql.exec("SELECT key, value FROM meta").toArray() as Array<{ key: string; value: string }>
    return new Map(rows.map((r) => [r.key, r.value]))
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value)
  }

  // Initialize cached row counters once so hot paths never count large tables.
  private initCounters(): void {
    if (!this.hasTable("meta")) return
    const m = this.metaMap()
    const missing: Record<string, string> = {}
    if (!m.has("hot_rows") && this.hasTable("journal")) {
      missing.hot_rows = String(Number((this.sql.exec("SELECT count(*) AS n FROM journal").toArray()[0] as { n: number }).n))
    }
    if ((!m.has("batch_count") || !m.has("batch_rows")) && this.hasTable("journal_batches")) {
      const row = this.sql.exec("SELECT count(*) AS n, coalesce(sum(row_count), 0) AS rows FROM journal_batches").toArray()[0] as {
        n: number
        rows: number
      }
      if (!m.has("batch_count")) missing.batch_count = String(Number(row.n))
      if (!m.has("batch_rows")) missing.batch_rows = String(Number(row.rows))
    }
    if (!m.has("state_live") && this.hasTable("state_rows")) {
      missing.state_live = String(Number((this.sql.exec("SELECT count(*) AS n FROM state_rows WHERE deleted = 0").toArray()[0] as { n: number }).n))
    }
    for (const [k, v] of Object.entries(missing)) this.setMeta(k, v)
  }

  private bumpMeta(key: string, delta: number): void {
    const row = this.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0] as { value: string } | undefined
    const next = Number(row?.value ?? "0") + delta
    this.setMeta(key, String(next))
  }

  // Legacy manifests (old key shape) stored rows in R2 without a DO copy. Move them
  // back hot before the next archive pass so history and export see one journal table.
  private async rehydrate(): Promise<void> {
    if (!this.env.ARCHIVE || !this.hasTable("journal_batches") || !this.hasTable("journal")) return
    let meta: Map<string, string>
    try {
      meta = this.metaMap()
    } catch {
      return
    }
    if (meta.get("legacy_done") === "1") return
    const candidates = this.sql
      .exec(
        `SELECT machine_id, stream_id, first_seq, last_seq, first_time, last_time, row_count, key, last_hash
         FROM journal_batches
         WHERE length(key) - length(replace(key, '/', '')) = 2
         ORDER BY first_time ASC, first_seq ASC LIMIT 20`,
      )
      .toArray() as unknown as ManifestRow[]
    if (!candidates.length) {
      try {
        this.setMeta("legacy_done", "1")
        this.setMeta("archive_error", "")
      } catch {}
      return
    }
    for (const m of candidates) {
      if (!isLegacyKey(m.key)) continue
      try {
        const obj = await this.env.ARCHIVE.get(m.key)
        if (!obj) {
          try {
            this.setMeta("archive_error", `legacy object missing: ${m.key}`)
          } catch {}
          continue
        }
        const text = await obj.text()
        const rows: ArchiveRow[] = []
        for (const line of text.split("\n")) {
          if (!line) continue
          let r: ArchiveRow
          try {
            r = JSON.parse(line) as ArchiveRow
          } catch {
            continue
          }
          if (!r || typeof r !== "object" || typeof r.local_seq !== "number") continue
          rows.push(r)
        }
        // The R2 object is deleted after this, so never accept a short or damaged read:
        // the object must hold exactly seq first..last once each, ending on the manifest hash,
        // with an unbroken hash chain, and no row may name another machine or stream.
        rows.sort((a, b) => a.local_seq - b.local_seq)
        const first = Number(m.first_seq)
        const shapeOk =
          rows.length === Number(m.row_count) &&
          rows.length === Number(m.last_seq) - first + 1 &&
          rows.every((r, i) => r.local_seq === first + i) &&
          rows.every((r) => (!r.machine_id || r.machine_id === m.machine_id) && (!r.stream_id || r.stream_id === m.stream_id)) &&
          rows.every((r, i) => typeof r.row_hash === "string" && (i === 0 || r.prev_hash === rows[i - 1]!.row_hash)) &&
          rows[rows.length - 1]?.row_hash === m.last_hash
        if (!shapeOk) {
          try {
            this.setMeta("archive_error", `legacy object ${m.key} does not match its manifest (${rows.length} rows, expected ${m.row_count})`)
          } catch {}
          continue
        }
        this.ctx.storage.transactionSync(() => {
          for (const r of rows) {
            this.sql.exec(
              `INSERT OR IGNORE INTO journal(machine_id, stream_id, local_seq, session_id, turn, time, event, rule_id, outcome, reason,
                 prompt_text, args_hash, output_hash, data_json, prev_hash, row_hash, received_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              m.machine_id,
              m.stream_id,
              r.local_seq,
              r.session_id ?? null,
              r.turn ?? null,
              r.time,
              r.event,
              r.rule_id ?? null,
              r.outcome ?? null,
              r.reason ?? null,
              r.prompt_text ?? null,
              r.args_hash ?? null,
              r.output_hash ?? null,
              r.data_json ?? null,
              r.prev_hash,
              r.row_hash,
              r.received_at ?? Date.now(),
            )
            // INSERT OR IGNORE hides a skipped row. A throw here rolls the whole batch back,
            // so the manifest and the R2 object stay.
            const got = this.sql
              .exec(
                "SELECT row_hash FROM journal WHERE machine_id = ? AND stream_id = ? AND local_seq = ?",
                m.machine_id,
                m.stream_id,
                r.local_seq,
              )
              .toArray()[0] as { row_hash: string } | undefined
            if (!got || got.row_hash !== r.row_hash) throw new Error(`legacy row seq ${r.local_seq} of ${m.key} is not in the journal`)
          }
          this.sql.exec(
            "DELETE FROM journal_batches WHERE machine_id = ? AND stream_id = ? AND first_seq = ?",
            m.machine_id,
            m.stream_id,
            m.first_seq,
          )
          this.bumpMeta("hot_rows", rows.length)
          this.bumpMeta("batch_count", -1)
          this.bumpMeta("batch_rows", -Number(m.row_count))
        })
        try {
          await this.env.ARCHIVE.delete(m.key)
        } catch (e) {
          try {
            this.setMeta("archive_error", e instanceof Error ? e.message : String(e))
          } catch {}
        }
      } catch (e) {
        try {
          this.setMeta("archive_error", e instanceof Error ? e.message : String(e))
        } catch {}
      }
    }
  }

  // Move the oldest hot journal rows to dated, never-rewritten R2 objects when the
  // hot table passes ARCHIVE_MAX_ROWS. Manifests and deletes commit together.
  private async maybeArchive(): Promise<void> {
    const max = Number(this.env.ARCHIVE_MAX_ROWS ?? "50000")
    if (!this.env.ARCHIVE || !Number.isFinite(max) || max <= 0) return
    if (!this.hasTable("journal")) return
    const meta = this.metaMap()
    let total = Number(meta.get("hot_rows") ?? "0")
    if (!meta.has("hot_rows")) {
      total = Number((this.sql.exec("SELECT count(*) AS n FROM journal").toArray()[0] as { n: number }).n)
      this.setMeta("hot_rows", String(total))
    }
    if (total <= max) return
    const take = Math.max(1, Math.min(5000, total - max))
    const rows = this.sql
      .exec(
        `SELECT machine_id, stream_id, local_seq, session_id, turn, time, event, rule_id, outcome, reason,
           prompt_text, args_hash, output_hash, data_json, prev_hash, row_hash, received_at
         FROM journal ORDER BY time ASC, local_seq ASC LIMIT ?`,
        take,
      )
      .toArray() as unknown as ArchiveRow[]
    if (!rows.length) return
    const groups = archiveGroups(rows)
    for (const g of groups) {
      const existing = await this.env.ARCHIVE.head(g.key)
      if (existing) continue
      await this.env.ARCHIVE.put(g.key, g.jsonl, { httpMetadata: { contentType: "application/x-ndjson" } })
    }
    const archivedBefore = Number(this.metaMap().get("archived_rows") ?? "0")
    const lastKey = groups[groups.length - 1]!.key
    this.ctx.storage.transactionSync(() => {
      const now = Date.now()
      let addedBatches = 0
      let addedRows = 0
      for (const g of groups) {
        const last = g.rows[g.rows.length - 1]!
        let firstTime = g.rows[0]!.time
        let lastTime = last.time
        for (const r of g.rows) {
          if (r.time < firstTime) firstTime = r.time
          if (r.time > lastTime) lastTime = r.time
        }
        const existed = Boolean(
          (
            this.sql
              .exec(
                "SELECT 1 AS x FROM journal_batches WHERE machine_id = ? AND stream_id = ? AND first_seq = ?",
                g.machine_id,
                g.stream_id,
                g.first_seq,
              )
              .toArray()[0] as { x: number } | undefined
          ),
        )
        this.sql.exec(
          `INSERT OR IGNORE INTO journal_batches(machine_id, stream_id, first_seq, last_seq, first_time, last_time, row_count, key, last_hash, received_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          g.machine_id,
          g.stream_id,
          g.first_seq,
          g.last_seq,
          firstTime,
          lastTime,
          g.rows.length,
          g.key,
          last.row_hash,
          now,
        )
        if (!existed) {
          addedBatches++
          addedRows += g.rows.length
        }
      }
      for (const r of rows) {
        this.sql.exec("DELETE FROM journal WHERE machine_id = ? AND row_hash = ?", r.machine_id, r.row_hash)
      }
      this.bumpMeta("hot_rows", -rows.length)
      this.bumpMeta("batch_count", addedBatches)
      this.bumpMeta("batch_rows", addedRows)
      this.setMeta("archived_rows", String(archivedBefore + rows.length))
      this.setMeta("last_archive_key", lastKey)
      if (this.metaMap().get("legacy_done") === "1") this.setMeta("archive_error", "")
    })
  }

  async ingest(machineId: string, raw: unknown): Promise<{ status: number; body: unknown }> {
    const err = validateBatch(raw)
    if (err) return { status: 400, body: { error: err } }
    const run = this.lock.then(() => this.doIngest(machineId, raw as SyncBatch))
    this.lock = run.catch(() => {})
    return run
  }

  private async doIngest(machineId: string, batch: SyncBatch): Promise<{ status: number; body: unknown }> {
    try {
      this.ensureTables()
    } catch (e) {
      return { status: 503, body: { error: e instanceof Error ? e.message : String(e) } }
    }
    try {
      try {
        await this.rehydrate()
      } catch (e) {
        try {
          this.setMeta("archive_error", e instanceof Error ? e.message : String(e))
        } catch {}
      }
      const result = this.ctx.storage.transactionSync(() => {
        const now = Date.now()
        let ackSeq = 0
        let accepted = 0
        let duplicates = 0
        let stateAccepted = 0
        let stateIgnored = 0
        for (const r of batch.journal) ackSeq = Math.max(ackSeq, r.outbox_seq)
        for (const op of batch.state) ackSeq = Math.max(ackSeq, op.outbox_seq)

        if (batch.journal.length) {
          const stream = this.sql
            .exec("SELECT last_seq, last_hash, chain_anchor FROM streams WHERE machine_id = ? AND stream_id = ?", machineId, batch.stream_id)
            .toArray()[0] as { last_seq: number | null; last_hash: string | null; chain_anchor: string | null } | undefined
          let lastSeq = stream?.last_seq ?? null
          let lastHash = stream?.last_hash ?? null
          let anchor = stream?.chain_anchor ?? null
          let previousBatchSeq = -Infinity
          for (const row of batch.journal) {
            if (row.seq <= previousBatchSeq) throw new ConflictError("journal seq is not strictly increasing")
            previousBatchSeq = row.seq
            const existing = this.sql
              .exec(
                "SELECT row_hash FROM journal WHERE machine_id = ? AND stream_id = ? AND local_seq = ?",
                machineId,
                batch.stream_id,
                row.seq,
              )
              .toArray()[0] as { row_hash: string } | undefined
            if (existing) {
              if (existing.row_hash !== row.row_hash) throw new ConflictError(`journal fork at seq ${row.seq}`)
              duplicates++
              continue
            }
            if (lastSeq !== null && row.seq <= lastSeq) {
              duplicates++
              continue
            }
            if (lastSeq !== null) {
              if (row.seq !== lastSeq + 1) throw new ConflictError(`journal gap: expected seq ${lastSeq + 1}, got ${row.seq}`)
              if (row.prev_hash !== lastHash) throw new ConflictError(`journal fork: prev_hash mismatch at seq ${row.seq}`)
            } else {
              anchor = row.prev_hash
            }
            this.sql.exec(
              `INSERT INTO journal(machine_id, stream_id, local_seq, session_id, turn, time, event, rule_id, outcome, reason,
                 prompt_text, args_hash, output_hash, data_json, prev_hash, row_hash, received_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              machineId,
              batch.stream_id,
              row.seq,
              row.session_id,
              row.turn,
              row.time,
              row.event,
              row.rule_id,
              row.outcome,
              row.reason,
              row.prompt_text,
              row.args_hash,
              row.output_hash,
              row.data_json,
              row.prev_hash,
              row.row_hash,
              now,
            )
            accepted++
            lastSeq = row.seq
            lastHash = row.row_hash
          }
          if (accepted > 0) {
            this.sql.exec(
              `INSERT INTO streams(machine_id, stream_id, last_seq, last_hash, chain_anchor, last_seen)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(machine_id, stream_id) DO UPDATE SET
                 last_seq = excluded.last_seq, last_hash = excluded.last_hash, last_seen = excluded.last_seen`,
              machineId,
              batch.stream_id,
              lastSeq,
              lastHash,
              anchor,
              now,
            )
          }
        }

        for (const op of batch.state) {
          const existing = this.sql
            .exec("SELECT op_seq, deleted FROM state_rows WHERE machine_id = ? AND table_name = ? AND row_key = ?", machineId, op.table, op.key)
            .toArray()[0] as { op_seq: number; deleted: number } | undefined
          if (existing && Number(existing.op_seq) >= op.outbox_seq) {
            stateIgnored++
            continue
          }
          const wasLive = Boolean(existing && Number(existing.deleted) === 0)
          const willLive = op.op !== "delete"
          const rowJson = op.op === "upsert" && op.row ? JSON.stringify(op.row) : null
          this.sql.exec(
            `INSERT INTO state_rows(machine_id, table_name, row_key, op_seq, deleted, row_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(machine_id, table_name, row_key) DO UPDATE SET
               op_seq = excluded.op_seq, deleted = excluded.deleted, row_json = excluded.row_json, updated_at = excluded.updated_at`,
            machineId,
            op.table,
            op.key,
            op.outbox_seq,
            op.op === "delete" ? 1 : 0,
            rowJson,
            now,
          )
          if (wasLive !== willLive) this.bumpMeta("state_live", willLive ? 1 : -1)
          stateAccepted++
        }

        if (accepted > 0) this.bumpMeta("hot_rows", accepted)
        return {
          ok: true as const,
          ack_seq: ackSeq,
          journal_accepted: accepted,
          journal_duplicates: duplicates,
          state_accepted: stateAccepted,
          state_ignored: stateIgnored,
        }
      })
      try {
        await this.maybeArchive()
      } catch (e) {
        try {
          this.setMeta("archive_error", e instanceof Error ? e.message : String(e))
        } catch {}
      }
      return { status: 200, body: result }
    } catch (e) {
      if (e instanceof ConflictError) return { status: 409, body: { error: e.message } }
      return { status: 503, body: { error: e instanceof Error ? e.message : String(e) } }
    }
  }

  async status(): Promise<{ status: number; body: unknown }> {
    try {
      const streams = this.hasTable("streams")
        ? this.sql.exec("SELECT machine_id, stream_id, last_seq, last_seen FROM streams ORDER BY last_seen DESC").toArray()
        : []
      const m = this.metaMap()
      const cached = (key: string, fallback: () => number): number => {
        const raw = m.get(key)
        if (raw !== undefined && Number.isFinite(Number(raw))) return Number(raw)
        return fallback()
      }
      const hot = cached("hot_rows", () => (this.hasTable("journal") ? Number((this.sql.exec("SELECT count(*) AS n FROM journal").toArray()[0] as { n: number }).n) : 0))
      const batches = {
        n: cached("batch_count", () => {
          if (!this.hasTable("journal_batches")) return 0
          return Number((this.sql.exec("SELECT count(*) AS n FROM journal_batches").toArray()[0] as { n: number }).n)
        }),
        rows: cached("batch_rows", () => {
          if (!this.hasTable("journal_batches")) return 0
          return Number((this.sql.exec("SELECT coalesce(sum(row_count), 0) AS rows FROM journal_batches").toArray()[0] as { rows: number }).rows)
        }),
      }
      const legacyBatches =
        m.get("legacy_done") === "1"
          ? 0
          : this.hasTable("journal_batches")
            ? Number(
                (
                  this.sql
                    .exec("SELECT count(*) AS n FROM journal_batches WHERE length(key) - length(replace(key, '/', '')) = 2")
                    .toArray()[0] as { n: number }
                ).n,
              )
            : 0
      const state = cached("state_live", () =>
        this.hasTable("state_rows")
          ? Number((this.sql.exec("SELECT count(*) AS n FROM state_rows WHERE deleted = 0").toArray()[0] as { n: number }).n)
          : 0,
      )
      const archiveError = m.get("archive_error")
      return {
        status: 200,
        body: {
          ok: true,
          streams,
          journal_rows: hot + Number(batches.rows),
          legacy_journal_rows: hot,
          batched_journal_rows: Number(batches.rows),
          journal_batches: Number(batches.n),
          legacy_batches_pending: legacyBatches,
          state_rows: state,
          archived_rows: Number(m.get("archived_rows") ?? "0"),
          ...(m.get("last_archive_key") ? { last_archive_key: m.get("last_archive_key") } : {}),
          ...(archiveError ? { archive_error: archiveError } : {}),
        },
      }
    } catch (e) {
      return { status: 503, body: { error: e instanceof Error ? e.message : String(e) } }
    }
  }

  async history(filters: HistoryFilters): Promise<{ status: number; body: unknown }> {
    const limit = filters.limit ?? 50
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { status: 400, body: { error: "limit must be 1 to 200" } }
    if (filters.machine_id && filters.machine_id.length > 128) return { status: 400, body: { error: "machine_id is too long" } }
    if (filters.event && filters.event.length > 200) return { status: 400, body: { error: "event is too long" } }
    if (filters.before !== undefined && (!Number.isSafeInteger(filters.before) || filters.before <= 0)) {
      return { status: 400, body: { error: "before must be a Unix ms timestamp" } }
    }
    try {
      const hot: HistoryRow[] = []
      if (this.hasTable("journal")) {
        const where: string[] = []
        const params: Array<string | number> = []
        if (filters.machine_id) {
          where.push("machine_id = ?")
          params.push(filters.machine_id)
        }
        if (filters.event) {
          where.push("event = ?")
          params.push(filters.event)
        }
        if (filters.before !== undefined) {
          where.push("time < ?")
          params.push(filters.before)
        }
        const sql = `SELECT machine_id, stream_id, local_seq, session_id, turn, time, event, rule_id, outcome, reason,
          prompt_text, data_json, row_hash
          FROM journal ${where.length ? "WHERE " + where.join(" AND ") : ""}
          ORDER BY time DESC, local_seq DESC LIMIT ?`
        params.push(limit)
        for (const r of this.sql.exec(sql, ...params).toArray()) hot.push(r as unknown as HistoryRow)
      }

      const merged = new Map<string, HistoryRow>()
      const add = (r: HistoryRow) => {
        const k = `${r.machine_id}|${r.stream_id}|${r.local_seq}`
        if (!merged.has(k)) merged.set(k, r)
      }
      for (const r of hot) add(r)

      const archive = this.env.ARCHIVE
      let capStopped = false
      let lastScanned: ManifestRow | null = null
      let scanned = 0
      if (archive && this.hasTable("journal_batches")) {
        let needCold = hot.length < limit
        let cutoff: number | null = null
        if (!needCold) {
          const oldestHot = hot[hot.length - 1]!
          cutoff = oldestHot.time
          const w: string[] = ["last_time > ?"]
          const p: Array<string | number> = [cutoff]
          if (filters.machine_id) {
            w.push("machine_id = ?")
            p.push(filters.machine_id)
          }
          if (filters.before !== undefined) {
            w.push("first_time < ?")
            p.push(filters.before)
          }
          const newer = this.sql
            .exec(`SELECT 1 AS x FROM journal_batches WHERE ${w.join(" AND ")} LIMIT 1`, ...p)
            .toArray()[0]
          needCold = Boolean(newer)
        }
        if (needCold) {
          const where: string[] = []
          const params: Array<string | number> = []
          if (filters.machine_id) {
            where.push("machine_id = ?")
            params.push(filters.machine_id)
          }
          if (filters.before !== undefined) {
            where.push("first_time < ?")
            params.push(filters.before)
          }
          if (cutoff !== null) {
            where.push("last_time > ?")
            params.push(cutoff)
          }
          const manifests = this.sql
            .exec(
              `SELECT machine_id, stream_id, first_seq, last_seq, first_time, last_time, row_count, key, last_hash
               FROM journal_batches ${where.length ? "WHERE " + where.join(" AND ") : ""}
               ORDER BY last_time DESC LIMIT 21`,
              ...params,
            )
            .toArray() as unknown as ManifestRow[]
          capStopped = manifests.length > 20
          const batch = manifests.slice(0, 20)
          for (let i = 0; i < batch.length; i++) {
            const next = batch[i + 1]
            if (next) {
              const cur = [...merged.values()].sort((a, b) => b.time - a.time || b.local_seq - a.local_seq)
              if (cur.length >= limit) {
                const oldestKept = cur[limit - 1]!
                if (next.last_time < oldestKept.time) break
              }
            }
            const m = batch[i]!
            scanned++
            lastScanned = m
            const obj = await archive.get(m.key)
            if (!obj) continue
            const text = await obj.text()
            for (const r of selectNewest(text, filters, limit)) {
              add({
                machine_id: r.machine_id,
                stream_id: r.stream_id,
                local_seq: r.local_seq,
                session_id: r.session_id,
                turn: r.turn,
                time: r.time,
                event: r.event,
                rule_id: r.rule_id,
                outcome: r.outcome,
                reason: r.reason,
                prompt_text: r.prompt_text,
                data_json: r.data_json,
                row_hash: r.row_hash,
              })
            }
          }
        }
      }

      const out = [...merged.values()].sort((a, b) => b.time - a.time || b.local_seq - a.local_seq).slice(0, limit)
      if (capStopped && out.length < limit && scanned > 0 && lastScanned) {
        return { status: 200, body: { ok: true, rows: out, next_before: lastScanned.first_time } }
      }
      const last = out[out.length - 1]
      return { status: 200, body: { ok: true, rows: out, next_before: last?.time ?? null } }
    } catch (e) {
      return { status: 503, body: { error: e instanceof Error ? e.message : String(e) } }
    }
  }

  async exportRows(filters: ExportFilters): Promise<{ status: number; body: unknown }> {
    const limit = filters.limit ?? 1000
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return { status: 400, body: { error: "limit must be 1 to 1000" } }
    try {
      if (filters.kind === "journal") {
        const machineId = filters.machine_id ?? ""
        const streamId = filters.stream_id ?? ""
        if (!machineId || !streamId) {
          const rows = !this.hasTable("streams")
            ? []
            : machineId
              ? this.sql
                  .exec(
                    "SELECT machine_id, stream_id, last_seq, last_seen FROM streams WHERE machine_id = ? ORDER BY machine_id, stream_id",
                    machineId,
                  )
                  .toArray()
              : this.sql.exec("SELECT machine_id, stream_id, last_seq, last_seen FROM streams ORDER BY machine_id, stream_id").toArray()
          return { status: 200, body: { ok: true, streams: rows } }
        }
        if (machineId.length > 128 || streamId.length > 128) return { status: 400, body: { error: "machine_id or stream_id is too long" } }
        const afterSeq = filters.after_seq ?? 0
        if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
          return { status: 400, body: { error: "after_seq must be a non-negative integer" } }
        }
        const map = new Map<number, FullJournalRow>()
        if (this.hasTable("journal")) {
          const hot = this.sql
            .exec(
              `SELECT machine_id, stream_id, local_seq, session_id, turn, time, event, rule_id, outcome, reason,
                 prompt_text, args_hash, output_hash, data_json, prev_hash, row_hash, received_at
               FROM journal WHERE machine_id = ? AND stream_id = ? AND local_seq > ? ORDER BY local_seq ASC LIMIT ?`,
              machineId,
              streamId,
              afterSeq,
              limit,
            )
            .toArray() as unknown as FullJournalRow[]
          for (const r of hot) map.set(Number(r.local_seq), r)
        }
        const archive = this.env.ARCHIVE
        if (archive && this.hasTable("journal_batches")) {
          const hotFull = map.size >= limit
          const threshold = hotFull ? Math.max(...[...map.keys()]) : null
          const manifests = this.sql
            .exec(
              `SELECT machine_id, stream_id, first_seq, last_seq, first_time, last_time, row_count, key, last_hash
               FROM journal_batches WHERE machine_id = ? AND stream_id = ? AND last_seq > ?
               ORDER BY first_seq ASC`,
              machineId,
              streamId,
              afterSeq,
            )
            .toArray() as unknown as ManifestRow[]
          let coldCount = 0
          for (const m of manifests) {
            if (coldCount >= limit) break
            if (threshold !== null && Number(m.first_seq) > threshold) break
            const obj = await archive.get(m.key)
            if (!obj) continue
            const text = await obj.text()
            for (const line of text.split("\n")) {
              if (!line) continue
              let r: ArchiveRow
              try {
                r = JSON.parse(line) as ArchiveRow
              } catch {
                continue
              }
              if (!r || typeof r !== "object") continue
              if (r.machine_id && r.machine_id !== machineId) continue
              if (r.stream_id && r.stream_id !== streamId) continue
              const seq = Number(r.local_seq)
              if (!Number.isSafeInteger(seq) || seq <= afterSeq) continue
              if (threshold !== null && seq > threshold) continue
              if (map.has(seq)) continue
              map.set(seq, {
                machine_id: r.machine_id || machineId,
                stream_id: r.stream_id || streamId,
                local_seq: seq,
                session_id: r.session_id ?? null,
                turn: r.turn ?? null,
                time: r.time,
                event: r.event,
                rule_id: r.rule_id ?? null,
                outcome: r.outcome ?? null,
                reason: r.reason ?? null,
                prompt_text: r.prompt_text ?? null,
                args_hash: r.args_hash ?? null,
                output_hash: r.output_hash ?? null,
                data_json: r.data_json ?? null,
                prev_hash: r.prev_hash,
                row_hash: r.row_hash,
                received_at: r.received_at ?? 0,
              })
              coldCount++
            }
          }
        }
        const out = [...map.values()].sort((a, b) => Number(a.local_seq) - Number(b.local_seq)).slice(0, limit)
        let nextAfterSeq: number | null = null
        if (out.length) {
          const lastSeq = Number(out[out.length - 1]!.local_seq)
          const hotMore =
            this.hasTable("journal") &&
            Boolean(
              this.sql
                .exec(
                  "SELECT 1 AS x FROM journal WHERE machine_id = ? AND stream_id = ? AND local_seq > ? LIMIT 1",
                  machineId,
                  streamId,
                  lastSeq,
                )
                .toArray()[0],
            )
          const coldMore =
            this.hasTable("journal_batches") &&
            Boolean(
              this.sql
                .exec(
                  "SELECT 1 AS x FROM journal_batches WHERE machine_id = ? AND stream_id = ? AND last_seq > ? LIMIT 1",
                  machineId,
                  streamId,
                  lastSeq,
                )
                .toArray()[0],
            )
          nextAfterSeq = hotMore || coldMore ? lastSeq : null
        }
        return { status: 200, body: { ok: true, rows: out, next_after_seq: nextAfterSeq } }
      }

      if (filters.kind === "state") {
        let cursor: { m: string; t: string; k: string } | null = null
        if (filters.after) {
          cursor = decodeCursor(filters.after)
          if (!cursor) return { status: 400, body: { error: "after cursor is invalid" } }
        }
        if (!this.hasTable("state_rows")) return { status: 200, body: { ok: true, rows: [], next_after: null } }
        const rows = (
          cursor
            ? this.sql
                .exec(
                  `SELECT machine_id, table_name, row_key, op_seq, deleted, row_json FROM state_rows
                   WHERE (machine_id > ? OR (machine_id = ? AND (table_name > ? OR (table_name = ? AND row_key > ?))))
                   ORDER BY machine_id ASC, table_name ASC, row_key ASC LIMIT ?`,
                  cursor.m,
                  cursor.m,
                  cursor.t,
                  cursor.t,
                  cursor.k,
                  limit + 1,
                )
                .toArray()
            : this.sql
                .exec(
                  `SELECT machine_id, table_name, row_key, op_seq, deleted, row_json FROM state_rows
                   ORDER BY machine_id ASC, table_name ASC, row_key ASC LIMIT ?`,
                  limit + 1,
                )
                .toArray()
        ) as Array<{ machine_id: string; table_name: string; row_key: string; op_seq: number; deleted: number; row_json: string | null }>
        const hasMore = rows.length > limit
        const page = rows.slice(0, limit)
        let nextAfter: string | null = null
        if (hasMore && page.length) {
          const last = page[page.length - 1]!
          nextAfter = encodeCursor({ m: last.machine_id, t: last.table_name, k: last.row_key })
        }
        return { status: 200, body: { ok: true, rows: page, next_after: nextAfter } }
      }

      return { status: 400, body: { error: "kind must be journal or state" } }
    } catch (e) {
      return { status: 503, body: { error: e instanceof Error ? e.message : String(e) } }
    }
  }
}
