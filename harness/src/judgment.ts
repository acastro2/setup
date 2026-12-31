// Judgment module (D52): one Jev call per decision point, a hard timeout, and a keyword fallback.
// Callers keep the thresholds (0.80) and journal `jev-unavailable` when any answer has source "fallback".
import { existsSync, lstatSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export interface Answer {
  value: number // noul: probability of yes; choice: confidence
  choice?: string // choice: selected key
  source: "jev" | "fallback"
  // Telemetry only when Jev returned a choice with a missing, nonnumeric or out-of-range confidence.
  // Never present on a valid answer; value is 0 so it can never be read as certain.
  invalidConfidence?: boolean
}

export const validChoiceConfidence = (c: unknown): c is number =>
  typeof c === "number" && Number.isFinite(c) && c >= 0 && c <= 1
export interface NoulQuestion {
  type?: "noul"
  q: string
  fallback: (summary: string) => number
}
export interface ChoiceQuestion {
  type: "choice"
  q: string
  criteria: Record<string, string>
  fallback: (summary: string) => string
}
export type Question = NoulQuestion | ChoiceQuestion

const DEFAULT_TIMEOUT_MS = 3000
const STATE_MAX = 1500

function jevPath(): string {
  return process.env.HARNESS_JEV_MCP ?? join(process.env.HOME || homedir(), ".config", "opencode", "bin", "jev-mcp")
}

// Refuse to spawn jev-mcp unless lstat confirms a regular file (not a symlink) owned by the current user
// and not writable by group or others.
export function verifyJevBinary(p: string): void {
  const st = lstatSync(p)
  if (!st.isFile()) throw new Error(`jev-mcp is not a regular file: ${p}`)
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(`jev-mcp is not owned by current user: ${p}`)
  }
  if ((st.mode & 0o022) !== 0) {
    throw new Error(`jev-mcp is group/other writable: ${p}`)
  }
}

// Minimal stdio MCP client: newline-delimited JSON-RPC, matched by id.
async function callJev(
  questions: Record<string, Question>,
  state: string,
  deadline: number,
  maxState = STATE_MAX,
): Promise<Record<string, { value: number; choice?: string; invalidConfidence?: boolean }>> {
  const bin = jevPath()
  verifyJevBinary(bin)
  const child = Bun.spawn([bin], { stdin: "pipe", stdout: "pipe", stderr: "ignore" })
  const left = () => Math.max(1, deadline - Date.now())
  const pending = new Map<number, (m: any) => void>()
  const failers = new Set<(e: Error) => void>()
  // A Jev that exits (no credential, crash) must fail the call now, not at the deadline.
  void child.exited.then((code) => {
    for (const f of failers) f(new Error(`jev exited with ${code}`))
  })
  let buf = ""
  const pump = (async () => {
    const dec = new TextDecoder()
    for await (const chunk of child.stdout as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true })
      let i: number
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        try {
          const m = JSON.parse(line)
          pending.get(m.id)?.(m)
        } catch {}
      }
    }
  })()
  const send = (msg: object) => {
    child.stdin.write(JSON.stringify(msg) + "\n")
    child.stdin.flush()
  }
  let n = 0
  const rpc = (method: string, params: object) =>
    new Promise<any>((resolve, reject) => {
      const id = ++n
      const t = setTimeout(() => reject(new Error(`jev ${method} timed out`)), left())
      const fail = (e: Error) => {
        clearTimeout(t)
        reject(e)
      }
      failers.add(fail)
      pending.set(id, (m) => {
        clearTimeout(t)
        failers.delete(fail)
        m.error ? reject(new Error(m.error.message ?? "jev error")) : resolve(m.result)
      })
      send({ jsonrpc: "2.0", id, method, params })
    })
  try {
    await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "harness", version: "1" },
    })
    send({ jsonrpc: "2.0", method: "notifications/initialized" })
    const tools = (await rpc("tools/list", {})).tools as { name: string }[]
    const tool = tools.find((t) => t.name === "ask_jev") ?? tools.find((t) => t.name.includes("ask_jev"))
    if (!tool) throw new Error("ask_jev not offered")
    const qs: Record<string, object> = {}
    for (const [id, q] of Object.entries(questions)) {
      qs[id] =
        q.type === "choice"
          ? { type: "choice", instructions: `Judging \`state\`: ${q.q}`, criteria: q.criteria }
          : { type: "noul", instructions: `Judging \`state\`: ${q.q}` }
    }
    const res = await rpc("tools/call", {
      name: tool.name,
      arguments: { state: state.slice(0, maxState), questions: qs },
    })
    if (res.isError) throw new Error(String(res.content?.[0]?.text ?? "jev failed").slice(0, 200))
    const answers = JSON.parse(res.content[0].text).answers as Record<
      string,
      { noul?: number; choice?: string; confidence?: number }
    >
    const out: Record<string, { value: number; choice?: string; invalidConfidence?: boolean }> = {}
    for (const [id, q] of Object.entries(questions)) {
      const a = answers?.[id]
      if (q.type === "choice") {
        if (typeof a?.choice === "string" && Object.prototype.hasOwnProperty.call(q.criteria, a.choice)) {
          const c = a.confidence
          out[id] = validChoiceConfidence(c)
            ? { value: c, choice: a.choice }
            : { value: 0, choice: a.choice, invalidConfidence: true }
        }
      } else {
        const v = a?.noul
        if (typeof v === "number" && v >= 0 && v <= 1) out[id] = { value: v }
      }
    }
    return out
  } finally {
    try {
      child.kill()
    } catch {}
    void pump.catch(() => {})
  }
}

// Circuit breaker for latency-critical callers (opts.failFast). Each hook is a new process, so the state is a file:
// its mtime is the time of the last Jev failure. While it is fresh, Jev is skipped and the fallbacks answer.
const BREAKER_MS = 15_000
const breakerFile = () =>
  join(process.env.HARNESS_STATE_DIR ?? join(process.env.HOME || homedir(), ".local", "state", "harness"), "jev-down")
const breakerOpen = (): boolean => {
  try {
    return Date.now() - statSync(breakerFile()).mtimeMs < BREAKER_MS
  } catch {
    return false
  }
}
function tripBreaker(): void {
  try {
    const f = breakerFile()
    mkdirSync(join(f, ".."), { recursive: true })
    if (existsSync(f)) utimesSync(f, new Date(), new Date())
    else writeFileSync(f, "")
  } catch {}
}
const clearBreaker = () => rmSync(breakerFile(), { force: true })

export async function judge(
  qs: Record<string, string> | Record<string, Question>,
  summary: string,
  opts: { timeoutMs?: number; failFast?: boolean; maxState?: number } = {},
): Promise<Record<string, Answer>> {
  const specs: Record<string, Question> = {}
  for (const [id, v] of Object.entries(qs)) specs[id] = typeof v === "string" ? { q: v, fallback: () => 0 } : v
  const ids = Object.keys(specs)
  const result: Record<string, Answer> = {}
  const fallback = (id: string) => {
    const spec = specs[id]!
    result[id] =
      spec.type === "choice"
        ? { value: 1, choice: spec.fallback(summary), source: "fallback" }
        : { value: spec.fallback(summary), source: "fallback" }
  }

  let jev: Record<string, { value: number; choice?: string; invalidConfidence?: boolean }> = {}
  if (ids.length && process.env.HARNESS_JUDGE !== "fallback" && !(opts.failFast && breakerOpen())) {
    const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      jev = await Promise.race([
        callJev(specs, summary, deadline, opts.maxState),
        new Promise<never>(
          (_, rej) => (timer = setTimeout(() => rej(new Error("jev timed out")), Math.max(1, deadline - Date.now()))),
        ),
      ])
      if (opts.failFast) clearBreaker()
    } catch {
      jev = {}
      if (opts.failFast) tripBreaker()
    } finally {
      clearTimeout(timer)
    }
  }
  for (const id of ids) {
    if (id in jev) result[id] = { ...jev[id]!, source: "jev" }
    else fallback(id)
  }
  return result
}
