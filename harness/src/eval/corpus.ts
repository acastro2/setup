// Replay corpus: one JSONL line per real tool call, read from the raw transcripts of Claude Code and OpenCode.
// Read-only on both sources. Output goes to --out (default $HARNESS_STATE_DIR/replay/corpus-<date>.jsonl), never into the repo.
// Usage: bun src/eval/corpus.ts [--days 14] [--out <file>] [--claude <dir>] [--opencode <db>]
import { Database } from "bun:sqlite"
import { createReadStream, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { scrub } from "../ledger/journal.ts"

export interface CorpusCall {
  source: "claude" | "opencode"
  session: string
  cwd: string
  time: number // Unix ms
  tool: string // the host's own tool name: Bash, Edit, mcp__x__y / shell, edit, x_y
  input: Record<string, unknown>
  hadResult: boolean // the host recorded a result (a result may also be a hook denial: see errorType and resultHead)
  resultError: boolean
  errorType?: string // OpenCode only: state.error.type, e.g. permission.rejected
  resultHead?: string // first 240 chars of the result text, secrets scrubbed
}

const HEAD = 240

const asText = (v: unknown): string => {
  if (typeof v === "string") return v
  if (Array.isArray(v)) return v.map((b) => (typeof b?.text === "string" ? b.text : "")).join("")
  return v == null ? "" : JSON.stringify(v)
}
const head = (v: unknown): string => scrub(asText(v).slice(0, HEAD))

/** Pairs Claude Code `tool_use` blocks with the `tool_result` that follows in the same transcript file. */
export class ClaudeParser {
  private open = new Map<string, CorpusCall>()
  private done: CorpusCall[] = []
  constructor(private sinceMs: number) {}

  feed(line: string): void {
    if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) return
    let d: any
    try {
      d = JSON.parse(line)
    } catch {
      return
    }
    const content = d?.message?.content
    if (!Array.isArray(content)) return
    const time = Date.parse(d.timestamp ?? "")
    for (const b of content) {
      if (b?.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
        if (!(time >= this.sinceMs)) continue
        this.open.set(b.id, {
          source: "claude",
          session: String(d.sessionId ?? ""),
          cwd: String(d.cwd ?? ""),
          time,
          tool: b.name,
          input: b.input && typeof b.input === "object" ? b.input : {},
          hadResult: false,
          resultError: false,
        })
      } else if (b?.type === "tool_result" && typeof b.tool_use_id === "string") {
        const call = this.open.get(b.tool_use_id)
        if (!call) continue
        call.hadResult = true
        call.resultError = b.is_error === true
        call.resultHead = head(b.content)
        this.open.delete(b.tool_use_id)
        this.done.push(call)
      }
    }
  }

  /** Calls in file order. A tool_use with no result is kept with hadResult=false. */
  finish(): CorpusCall[] {
    const all = [...this.done, ...this.open.values()]
    this.open.clear()
    this.done = []
    return all
  }
}

export interface OpenCodePartRow {
  session_id: string
  time_created: number
  data: string
  directory: string | null
}

/** One OpenCode `session_part` row of type "tool" to a corpus call, or null when it is not one. */
export function parseOpenCodePart(row: OpenCodePartRow): CorpusCall | null {
  let d: any
  try {
    d = JSON.parse(row.data)
  } catch {
    return null
  }
  if (d?.type !== "tool" || typeof d.name !== "string") return null
  const st = d.state ?? {}
  const input: Record<string, unknown> = st.input && typeof st.input === "object" ? st.input : {}
  const status = st.status
  const hadResult = status === "completed" || status === "error"
  const exit = st.metadata?.exit
  const resultError = status === "error" || (typeof exit === "number" && exit !== 0)
  const call: CorpusCall = {
    source: "opencode",
    session: row.session_id,
    cwd: row.directory ?? "",
    time: row.time_created,
    tool: d.name,
    input,
    hadResult,
    resultError,
  }
  if (status === "error") {
    call.errorType = typeof st.error?.type === "string" ? st.error.type : undefined
    call.resultHead = head(st.error?.message ?? st.error)
  } else if (status === "completed") call.resultHead = head(st.content)
  return call
}

async function* lines(path: string): AsyncGenerator<string> {
  const rl = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity })
  for await (const l of rl) yield l
}

function* jsonlFiles(dir: string, sinceMs: number): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) yield* jsonlFiles(p, sinceMs)
    else if (e.name.endsWith(".jsonl") && statSync(p).mtimeMs >= sinceMs) yield p
  }
}

export async function extractClaude(dir: string, sinceMs: number): Promise<CorpusCall[]> {
  const out: CorpusCall[] = []
  for (const f of jsonlFiles(dir, sinceMs)) {
    const p = new ClaudeParser(sinceMs)
    for await (const l of lines(f)) p.feed(l)
    out.push(...p.finish())
  }
  return out
}

export function extractOpenCode(dbPath: string, sinceMs: number): CorpusCall[] {
  const db = new Database(dbPath, { readonly: true })
  db.exec("PRAGMA busy_timeout = 300")
  try {
    const rows = db
      .query(
        `select p.session_id, p.time_created, p.data, s.directory
         from session_part p join session_v2 s on s.id = p.session_id
         where p.type = 'tool' and p.time_created >= ? order by p.time_created`,
      )
      .all(sinceMs) as OpenCodePartRow[]
    return rows.flatMap((r) => parseOpenCodePart(r) ?? [])
  } finally {
    db.close()
  }
}

export const stateDir = () => process.env.HARNESS_STATE_DIR ?? join(homedir(), ".local", "state", "harness")

export async function buildCorpus(opts: {
  days: number
  claudeDir: string
  opencodeDb: string
  now?: number
}): Promise<CorpusCall[]> {
  const since = (opts.now ?? Date.now()) - opts.days * 86_400_000
  const all = [...(await extractClaude(opts.claudeDir, since)), ...extractOpenCode(opts.opencodeDb, since)]
  return all.sort((a, b) => a.time - b.time)
}

export function readCorpus(file: string): CorpusCall[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
}

const flag = (name: string, dflt?: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : dflt
}

if (import.meta.main) {
  const days = Number(flag("days", "14"))
  const out = flag("out") ?? join(stateDir(), "replay", `corpus-${new Date().toISOString().slice(0, 10)}.jsonl`)
  const calls = await buildCorpus({
    days,
    claudeDir: flag("claude", join(homedir(), ".claude", "projects"))!,
    opencodeDb: flag("opencode", join(homedir(), ".local", "share", "opencode", "opencode.db"))!,
  })
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, calls.map((c) => JSON.stringify(c)).join("\n") + "\n", { mode: 0o600 })
  const by: Record<string, number> = {}
  for (const c of calls) by[c.source] = (by[c.source] ?? 0) + 1
  console.log(
    JSON.stringify({
      out,
      days,
      total: calls.length,
      bySource: by,
      withResult: calls.filter((c) => c.hadResult).length,
    }),
  )
}
