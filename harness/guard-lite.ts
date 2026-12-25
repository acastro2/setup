// Claude Code PreToolUse hook that runs with no healthy core: the pure guard rules, no judge, no network, and no write to the ledger.
// Reads {tool_name, tool_input, cwd} on stdin. Prints a deny decision, or nothing. It always exits 0: a broken guard must not block the session.
//
// What it decides (docs/specs/harness-safety.md, fail closed):
//   - the destructive shell rules, always, with no ledger at all;
//   - the pure rules ledger-write, harness-self, harness-config-write, page-port and main-checkout-write (git only).
//     They follow the ledger when it can be read (kill switch, a rule set to advise or off). When it cannot, they enforce.
// It never decides push-gate: that needs a bundle from the ledger. `unavailableCheck` adds a push to main on top of this set.
// The adapters (src/adapters/claude.ts, opencode-plugin.ts) call the same functions when the core throws.
import type { Database } from "bun:sqlite"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { claudeToolName } from "./src/adapters/normalize.ts"
import { checkShell } from "./src/shell/rules"
import { DESTRUCTIVE, shellCtx } from "./src/shell/ctx"
import { toolKind } from "./src/turn.ts"

export interface LiteCall {
  tool: "shell" | "edit" | "write" | "harness" | "subagent" | "browse" | "fetch" | "execute" | "mcp"
  toolName?: string
  command?: string
  path?: string
  input?: Record<string, unknown>
  cwd: string
  background?: boolean
  run_in_background?: boolean
}

export const PUSH_UNAVAILABLE = "harness unavailable: push after it recovers"
export const HARNESS_MCP_UNAVAILABLE = "harness unavailable: harness MCP calls are blocked until the core recovers."
export const SPAWN_UNAVAILABLE = "harness unavailable: subagent spawns are blocked until the core recovers."
export const FALLBACK_ERROR = "harness unavailable: fallback guard failed; retry after recovery."

/** The call a Claude Code PreToolUse payload describes, or null for a tool no pure rule covers. */
export function claudeCall(input: any): LiteCall | null {
  const cwd: string = typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd()
  const i = input?.tool_input
  if (input?.tool_name === "Bash" && typeof i?.command === "string") {
    const call: LiteCall = { tool: "shell", command: i.command, cwd }
    if (i.background === true) call.background = true
    if (i.run_in_background === true || i.background === true) call.run_in_background = true
    return call
  }
  if (input?.tool_name === "Write" && typeof i?.file_path === "string") return { tool: "write", path: i.file_path, cwd }
  if ((input?.tool_name === "Edit" || input?.tool_name === "MultiEdit") && typeof i?.file_path === "string") return { tool: "edit", path: i.file_path, cwd }
  if (typeof input?.tool_name === "string" && input.tool_name) {
    const canonical = claudeToolName(input.tool_name)
    const kind = toolKind(canonical)
    const rawInput = i && typeof i === "object" ? (i as Record<string, unknown>) : {}
    if (kind === "harness") return { tool: "harness", toolName: canonical, input: rawInput, cwd }
    if (kind === "subagent") return { tool: "subagent", toolName: canonical, input: rawInput, cwd }
    if (kind === "browse") return { tool: "browse", toolName: canonical, input: rawInput, cwd }
    if (kind === "fetch") return { tool: "fetch", toolName: canonical, input: rawInput, cwd }
  }
  return null
}

const ledgerFile = () => join(process.env.HARNESS_STATE_DIR ?? join(process.env.HOME || homedir(), ".local", "state", "harness"), "ledger.db")

// A read-only handle with a short wait, or null when the ledger cannot be read. A WAL reader is not blocked by a writer.
async function readLedger(): Promise<Database | null> {
  try {
    const { Database } = await import("bun:sqlite")
    const db = new Database(ledgerFile(), { readonly: true })
    db.exec("PRAGMA busy_timeout = 300")
    return db
  } catch {
    return null
  }
}

// What the policy modules see as env.db. mode() reads `rules` and `schema_meta`; without a readable ledger every rule enforces.
// The worktree guard registers a hand-made worktree (a write) when it does not know the folder: say it is known, so it never writes.
function liteDb(real: Database | null): Database {
  const query = (sql: string) => {
    if (/\bfrom worktrees\b/.test(sql)) return { get: () => ({ x: 1 }), all: () => [] }
    if (real) return real.query(sql)
    return { get: () => (/\bfrom rules\b/.test(sql) ? { mode: "enforce" } : null), all: () => [] }
  }
  return { query } as unknown as Database
}

/** The deny message of the first pure rule the call breaks, or null. Never throws. */
export async function liteCheck(call: LiteCall): Promise<string | null> {
  if (call.tool === "harness") return HARNESS_MCP_UNAVAILABLE
  if (call.tool === "subagent") {
    if (typeof call.input?.sessionID === "string" && call.input.sessionID) return null
    return SPAWN_UNAVAILABLE
  }
  try {
    if (call.tool === "shell" && typeof call.command === "string") {
      // The destructive rules never switch off here: no ledger read, no kill switch.
      const hit = checkShell(call.command, shellCtx(call.cwd, DESTRUCTIVE))
      if (hit) return hit.message
    }
  } catch {
    // a parser or git failure here must not hide the other rules
  }
  let real: Database | null = null
  try {
    real = await readLedger()
    const { pureGuardsFor } = await import("./src/policies/table.ts")
    const shell = call.tool === "shell"
    const passthrough =
      call.tool === "browse" || call.tool === "fetch" || call.tool === "execute" || call.tool === "mcp"
    const shellInput: Record<string, unknown> = { command: call.command, cwd: call.cwd }
    if (call.background === true) shellInput.background = true
    if (call.run_in_background === true || call.background === true) shellInput.run_in_background = true
    const fallbackName = call.tool === "fetch" ? "webfetch" : call.tool === "browse" ? "mcp:browse:eval" : call.tool
    const toolName = passthrough ? (call.toolName ?? fallbackName) : call.tool
    const input = shell ? shellInput : passthrough ? (call.input ?? {}) : { path: call.path }
    const ev: any = {
      v: 1,
      event: "tool.before",
      tool: "claude",
      session: "guard-lite",
      cwd: call.cwd,
      time: Date.now(),
      toolName,
      input,
    }
    const env = { db: liteDb(real), ev, turn: 0 }
    for (const guard of pureGuardsFor(toolKind(toolName))) {
      const out = guard.run(env)
      if (out?.decision.outcome === "deny") return out.decision.message ?? ""
    }
    return null
  } catch {
    return FALLBACK_ERROR
  } finally {
    try {
      real?.close()
    } catch {}
  }
}

// ---- a push to the default branch, for when the core cannot say whether a bundle covers it ----

const GIT_OPT_WITH_ARG = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"])
const PUSH_OPT_WITH_ARG = new Set(["--repo", "--receive-pack", "--exec", "-o", "--push-option"])

async function pushesToDefaultBranch(command: string, cwd: string): Promise<boolean> {
  if (!/\bpush\b/.test(command)) return false
  const { parse } = await import("./src/shell/parse.ts")
  const { cdDir } = await import("./src/shell/parse.ts")
  const git = (args: string[], dir: string): string => {
    const r = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "ignore" })
    return r.exitCode === 0 ? r.stdout.toString().trim() : ""
  }
  const P = parse(command)
  for (const [n, a] of P.commands.entries()) {
    if (a[0] !== "git") continue
    let dir = cdDir(P.dirs[n], cwd)
    let i = 1
    for (; i < a.length; i++) {
      if (a[i] === "-C" && a[i + 1] !== undefined) dir = resolve(dir, a[++i]!)
      else if (GIT_OPT_WITH_ARG.has(a[i]!)) i++
      else if (!a[i]!.startsWith("-")) break
    }
    if (a[i] !== "push") continue
    const pos: string[] = []
    let everything = false
    for (i++; i < a.length; i++) {
      const w = a[i]!
      if (w === "--all" || w === "--mirror") everything = true
      if (PUSH_OPT_WITH_ARG.has(w)) i++
      else if (!w.startsWith("-")) pos.push(w)
    }
    if (everything) return true
    const mains = new Set(["main", "master"])
    const def = git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], dir).replace(/^origin\//, "")
    if (def) mains.add(def)
    const current = git(["branch", "--show-current"], dir)
    // pos[0] is the remote. No refspec means the current branch.
    const target = (r: string) => {
      const dst = r.replace(/^\+/, "").split(":").pop()!
      return (dst === "HEAD" ? current : dst).replace(/^refs\/heads\//, "")
    }
    if ((pos.length > 1 ? pos.slice(1) : [current]).some((r) => mains.has(target(r)))) return true
  }
  return false
}

/** liteCheck plus a push to main, master or the default branch. For a core that cannot decide. Never throws. */
export async function unavailableCheck(call: LiteCall): Promise<string | null> {
  const lite = await liteCheck(call)
  if (lite !== null) return lite
  try {
    if (call.tool === "shell" && typeof call.command === "string" && (await pushesToDefaultBranch(call.command, call.cwd))) return PUSH_UNAVAILABLE
    if (call.tool === "execute" && typeof call.input?.code === "string" && call.input.code.trim()) {
      const { inspectExecute } = await import("./src/policies/guard.ts")
      for (const cmd of inspectExecute(call.input.code).commands) {
        if (await pushesToDefaultBranch(cmd, call.cwd)) return PUSH_UNAVAILABLE
      }
    }
  } catch {}
  return null
}

if (import.meta.main) {
  try {
    const call = claudeCall(JSON.parse(await Bun.stdin.text()))
    const message = call ? await liteCheck(call) : null
    if (message !== null) {
      console.log(
        JSON.stringify({
          hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: message },
        }),
      )
    }
  } catch {
    // allow
  }
}
