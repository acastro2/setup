import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { validateEndpoint, validateLedger, type SyncConfig } from "./config.ts"

export interface ChainRow {
  local_seq: number
  prev_hash: string
  row_hash: string
}

export function checkChain(
  prev: { seq: number; row_hash: string } | null,
  rows: Array<{ local_seq: number; prev_hash: string; row_hash: string }>,
): string | null {
  let expectedSeq: number | null = prev ? prev.seq + 1 : null
  let prevHash: string | null = prev ? prev.row_hash : null
  for (const row of rows) {
    if (expectedSeq !== null && row.local_seq !== expectedSeq) {
      return `chain gap: expected seq ${expectedSeq}, got ${row.local_seq}`
    }
    if (prevHash !== null && row.prev_hash !== prevHash) {
      return `chain fork: prev_hash mismatch at seq ${row.local_seq}`
    }
    expectedSeq = row.local_seq + 1
    prevHash = row.row_hash
  }
  return null
}

export interface ExportResult {
  ok: true
  journal: number
  state: number
  streams: number
}

const PAGE_LIMIT = 500

export async function exportAll(
  cfg: Pick<SyncConfig, "endpoint" | "ledger">,
  readToken: string,
  outPath: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ExportResult> {
  const endpoint = validateEndpoint(cfg.endpoint)
  const ledger = validateLedger(cfg.ledger)
  const url = new URL(`${endpoint}/v1/ledgers/${encodeURIComponent(ledger)}/export`)

  const get = async (params: URLSearchParams): Promise<any> => {
    const target = new URL(url.toString())
    target.search = params.toString()
    const res = await fetchImpl(target.toString(), {
      method: "GET",
      headers: { authorization: `Bearer ${readToken}` },
      signal: AbortSignal.timeout(30_000),
    })
    const text = await res.text()
    let body: any = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {}
    if (!res.ok) {
      const msg = body && typeof body.error === "string" ? body.error : text.slice(0, 300)
      throw new Error(msg || `export failed with HTTP ${res.status}`)
    }
    if (!body || body.ok !== true) throw new Error("export server returned an invalid response")
    return body
  }

  const streamBody = await get(new URLSearchParams({ kind: "journal" }))
  if (!Array.isArray(streamBody.streams)) throw new Error("export server returned an invalid stream list")
  const streams = streamBody.streams as Array<{ machine_id: string; stream_id: string }>
  const lines: string[] = []
  let journalCount = 0
  let stateCount = 0

  for (const stream of streams) {
    let afterSeq = 0
    let prev: { seq: number; row_hash: string } | null = null
    for (;;) {
      const q = new URLSearchParams({
        kind: "journal",
        machine_id: stream.machine_id,
        stream_id: stream.stream_id,
        after_seq: String(afterSeq),
        limit: String(PAGE_LIMIT),
      })
      const body = await get(q)
      if (!Array.isArray(body.rows)) throw new Error("export server returned an invalid journal page")
      const rows = body.rows as Array<Record<string, any>>
      const err = checkChain(prev, rows as Array<{ local_seq: number; prev_hash: string; row_hash: string }>)
      if (err) throw new Error(`stream ${stream.stream_id}: ${err}`)
      for (const row of rows) {
        lines.push(JSON.stringify({ kind: "journal", ...row }))
        journalCount++
      }
      if (rows.length) {
        const last = rows[rows.length - 1]!
        prev = { seq: Number(last.local_seq), row_hash: String(last.row_hash) }
      }
      const next = body.next_after_seq
      if (next === null || next === undefined) break
      const nextSeq = Number(next)
      if (!Number.isSafeInteger(nextSeq) || nextSeq <= afterSeq) {
        throw new Error(`export paging did not advance after seq ${afterSeq}`)
      }
      afterSeq = nextSeq
    }
  }

  let after: string | null = null
  for (;;) {
    const q = new URLSearchParams({ kind: "state", limit: String(PAGE_LIMIT) })
    if (after) q.set("after", after)
    const body = await get(q)
    if (!Array.isArray(body.rows)) throw new Error("export server returned an invalid state page")
    for (const row of body.rows as Array<Record<string, unknown>>) {
      lines.push(JSON.stringify({ kind: "state", ...row }))
      stateCount++
    }
    const next = body.next_after
    if (next === null || next === undefined) break
    if (typeof next !== "string" || next === after) throw new Error("export state paging did not advance")
    after = next
  }

  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, lines.length ? lines.join("\n") + "\n" : "")
  return { ok: true, journal: journalCount, state: stateCount, streams: streams.length }
}
