import { validateEndpoint, validateLedger, type SyncConfig } from "./config.ts"

export interface HistoryRow {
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

export interface HistoryOptions {
  limit?: number
  machine_id?: string
  event?: string
  before?: number
  json?: boolean
}

export interface HistoryResult {
  ok: true
  rows: HistoryRow[]
  next_before: number | null
}

export function parseHistoryArgs(args: string[]): HistoryOptions {
  const opts: HistoryOptions = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    const val = () => {
      const v = args[++i]
      if (v === undefined) throw new Error(`harness history: ${a} needs a value`)
      return v
    }
    if (a === "--limit" || a.startsWith("--limit=")) {
      const raw = a === "--limit" ? val() : a.slice("--limit=".length)
      if (!/^\d+$/.test(raw)) throw new Error("harness history: --limit must be a whole number from 1 to 200")
      const n = Number(raw)
      if (n < 1 || n > 200) throw new Error("harness history: --limit must be a whole number from 1 to 200")
      opts.limit = n
    } else if (a === "--machine" || a.startsWith("--machine="))
      opts.machine_id = a === "--machine" ? val() : a.slice("--machine=".length)
    else if (a === "--event" || a.startsWith("--event="))
      opts.event = a === "--event" ? val() : a.slice("--event=".length)
    else if (a === "--before" || a.startsWith("--before=")) {
      const raw = a === "--before" ? val() : a.slice("--before=".length)
      if (!/^\d+$/.test(raw)) throw new Error("harness history: --before must be a Unix ms timestamp")
      opts.before = Number(raw)
    } else if (a === "--json") opts.json = true
    else throw new Error(`harness history: unknown argument: ${a}`)
  }
  if (opts.machine_id !== undefined && !opts.machine_id.trim())
    throw new Error("harness history: --machine must not be empty")
  if (opts.event !== undefined && !opts.event.trim()) throw new Error("harness history: --event must not be empty")
  return opts
}

export async function fetchHistory(
  cfg: Pick<SyncConfig, "endpoint" | "ledger">,
  readToken: string,
  opts: HistoryOptions = {},
  fetchImpl: typeof fetch = fetch,
): Promise<HistoryResult> {
  const endpoint = validateEndpoint(cfg.endpoint)
  const ledger = validateLedger(cfg.ledger)
  const q = new URLSearchParams()
  q.set("limit", String(opts.limit ?? 50))
  if (opts.machine_id) q.set("machine_id", opts.machine_id)
  if (opts.event) q.set("event", opts.event)
  if (opts.before !== undefined) q.set("before", String(opts.before))
  const res = await fetchImpl(`${endpoint}/v1/ledgers/${encodeURIComponent(ledger)}/history?${q.toString()}`, {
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
    throw new Error(msg || `history failed with HTTP ${res.status}`)
  }
  if (!body || body.ok !== true || !Array.isArray(body.rows))
    throw new Error("history server returned an invalid response")
  return { ok: true, rows: body.rows as HistoryRow[], next_before: body.next_before ?? null }
}

export function formatHistory(rows: HistoryRow[]): string {
  if (!rows.length) return "No history rows.\n"
  const lines = rows.map((r) => {
    const when = new Date(Number(r.time)).toISOString().replace("T", " ").slice(0, 19)
    const text = (r.prompt_text ?? r.reason ?? "").replace(/\s+/g, " ").trim().slice(0, 140)
    const bits = [when, r.machine_id, r.event, r.outcome ?? "", r.rule_id ?? "", text].filter((x) => x !== "")
    return bits.join("  ")
  })
  return lines.join("\n") + "\n"
}
