// OpenCode V2 plugin. Hooks: permission evaluate (tool.before), execute.after (tool.after),
// session prompt, and the bus event session.execution.succeeded (stop).
import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve, sep } from "node:path"
import {
  claimHostExecution,
  closeCore,
  DECIDE_TIMEOUT_MS,
  decideWithFallback,
  noteHostExecutionEnd,
  setHookBusyTimeout,
} from "../core.ts"
import type { AgentModelInfo, Decision, EventName, HarnessEvent } from "../types.ts"
import { fromOpenCode, patchPaths } from "./normalize.ts"
import {
  checkResetTrial,
  noteResetCompactionEnded,
  noteResetCompactionFailed,
  type ResetTrigger,
} from "./reset-trial.ts"

const HOT_RELOAD_THROTTLE_MS = 1000

const ASK_PREFIX = "Ask Alex with the question tool, then retry."

const EXECUTION_TERMINAL: Record<string, "failed" | "interrupted"> = {
  "session.execution.failed": "failed",
  "session.execution.interrupted": "interrupted",
}
const INTERRUPT_REASONS = new Set(["user", "shutdown", "superseded", "inactivity"])

// Only the parts of the V2 plugin context this plugin uses.
type Ctx = {
  location?: { directory?: string }
  permission: { hook: (name: "evaluate", fn: (e: any) => any) => Promise<unknown> }
  tool: { hook: (name: "execute.before" | "execute.after", fn: (e: any) => any) => Promise<unknown> }
  session: {
    hook: (name: "prompt", fn: (e: any) => any) => Promise<unknown>
    get: (input: { sessionID: string }) => Promise<any>
    context: (input: { sessionID: string }) => Promise<any[]>
    synthetic: (input: { sessionID: string; text: string }) => Promise<unknown>
    compact: (input: { sessionID: string }) => Promise<unknown>
  }
  agent?: { list: () => Promise<any> }
  event: {
    subscribe: (options?: {
      signal?: AbortSignal
    }) => AsyncIterable<{ id?: string; type?: string; created?: number; location?: { directory?: string }; data?: any }>
  }
}

function messageParts(m: any): string[] {
  const contentParts: string[] = []
  if (typeof m?.content === "string") {
    if (m.content.trim()) contentParts.push(m.content.trim())
  } else if (Array.isArray(m?.content)) {
    for (const p of m.content)
      if (p?.type === "text" && typeof p.text === "string" && p.text.trim()) contentParts.push(p.text.trim())
  }
  if (contentParts.length) return contentParts
  return typeof m?.text === "string" && m.text.trim() ? [m.text.trim()] : []
}

function isUserMessage(m: any): boolean {
  return m?.type === "user" || m?.role === "user"
}

function isAssistantMessage(m: any): boolean {
  return m?.type === "assistant" || m?.role === "assistant"
}

function isCompactionMessage(m: any): boolean {
  return m?.type === "compaction" || m?.role === "compaction"
}

function isIdleMessage(m: any): boolean {
  return m?.type === "idle" || m?.role === "idle"
}

// One current-turn read for visible text and the current execution reply. Native v2.7 text and content
// parts are both read. A turn starts after the last user message or compaction; a trailing idle stays part
// of the last reply, while an earlier idle or synthetic input separates executions. No prior-turn reply
// fallback; reasoning, tool, synthetic and summary parts stay hidden.
function currentTurnText(messages: any[]): { reply: string; visibleText: string } {
  if (!Array.isArray(messages)) return { reply: "", visibleText: "" }
  let end = messages.length - 1
  // Only the final idle closes this execution. Two idles in a row mean no reply this time.
  if (isIdleMessage(messages[end])) end--
  if (end < 0) return { reply: "", visibleText: "" }
  let boundary = -1
  for (let i = end; i >= 0; i--) {
    const m = messages[i]
    if (isUserMessage(m) || isCompactionMessage(m)) {
      boundary = i
      break
    }
  }
  if (boundary < 0) return { reply: "", visibleText: "" }
  const visible: string[] = []
  let reply = ""
  for (const m of messages.slice(boundary + 1, end + 1)) {
    // A wake can arrive without an idle marker. Keep the visible turn but never reuse its answer.
    if (isIdleMessage(m) || m?.type === "synthetic" || m?.role === "synthetic") {
      reply = ""
      continue
    }
    if (!isAssistantMessage(m)) continue
    const parts = messageParts(m)
    visible.push(...parts)
    if (parts.length) reply = parts.join("\n\n")
  }
  return { reply, visibleText: visible.join("\n\n") }
}

export default {
  id: "harness",
  async setup(ctx: Ctx) {
    // bun:sqlite blocks OpenCode's event loop while it waits for a lock. A short wait turns a locked ledger into a fast
    // core failure, and decideWithFallback then applies the pure guard rules.
    setHookBusyTimeout()

    // Hot-reload active core module when ~/.local/state/harness/current flips on harness_apply.
    // Enabled only when loaded from an applied tree or explicitly via HARNESS_PLUGIN_HOT_RELOAD=1, so unit tests
    // running from a worktree do not redirect to the live applied state.
    let activeDecide: (ev: HarnessEvent) => Promise<Decision> = decideWithFallback
    let activeCloseCore = closeCore

    const resolveAppliedShaDir = (appliedRoot: string): string => {
      let selfPath = import.meta.path
      try {
        selfPath = realpathSync(selfPath)
      } catch {}
      let root = resolve(appliedRoot)
      try {
        root = realpathSync(root)
      } catch {}
      const prefix = root.endsWith(sep) ? root : `${root}${sep}`
      if (!selfPath.startsWith(prefix)) return ""
      const sha = selfPath.slice(prefix.length).split(sep)[0]
      return sha ? join(root, sha) : ""
    }

    const initialStateDir = process.env.HARNESS_STATE_DIR ?? join(homedir(), ".local", "state", "harness")
    const loadedFromApplied = resolveAppliedShaDir(join(initialStateDir, "applied"))
    let loadedDir = loadedFromApplied
    let lastCheck = 0
    let syncing: Promise<void> | null = null

    async function syncCurrent(): Promise<void> {
      const envHotReload = process.env.HARNESS_PLUGIN_HOT_RELOAD === "1"
      if (!envHotReload && !loadedFromApplied) return
      const now = Date.now()
      const throttle = envHotReload ? 0 : HOT_RELOAD_THROTTLE_MS
      if (throttle > 0 && now - lastCheck < throttle) return
      lastCheck = now
      if (syncing) return syncing
      syncing = (async () => {
        try {
          const stateDir = process.env.HARNESS_STATE_DIR ?? join(homedir(), ".local", "state", "harness")
          const currentLink = join(stateDir, "current")
          const target = realpathSync(currentLink)
          if (target === loadedDir) return

          const coreMod = await import(join(target, "harness", "src", "core.ts"))
          const nextDecide: ((ev: HarnessEvent) => Promise<Decision>) | null =
            typeof coreMod?.decideWithFallback === "function"
              ? coreMod.decideWithFallback
              : typeof coreMod?.decide === "function"
                ? (ev: HarnessEvent) => decideWithFallback(ev, DECIDE_TIMEOUT_MS, coreMod.decide)
                : null
          if (!nextDecide) return

          if (typeof coreMod?.setHookBusyTimeout === "function") coreMod.setHookBusyTimeout()

          const prevClose = activeCloseCore
          activeDecide = nextDecide
          activeCloseCore = typeof coreMod.closeCore === "function" ? coreMod.closeCore : () => {}
          loadedDir = target
          // Defer closing the previous module's SQLite handle until any in-flight decide() finishes or times out.
          const t = setTimeout(() => {
            try {
              prevClose()
            } catch {}
          }, DECIDE_TIMEOUT_MS + 1000)
          t.unref?.()
        } catch {}
      })()
      try {
        await syncing
      } finally {
        syncing = null
      }
    }

    const controller = new AbortController()
    const cwd = ctx.location?.directory ?? process.cwd()
    const sentBack = new Set<string>()
    const metas = new Map<string, { parent: string | null; agent: string | null }>()
    const epochs = new Map<string, number>()
    const bumpEpoch = (sessionID: string) => {
      if (sessionID) epochs.set(sessionID, (epochs.get(sessionID) ?? 0) + 1)
    }

    const timestamp = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null)

    // Fresh host view: ownership plus the latest execution outcome and timing. Host API fields verified:
    // outcome, time.busy and time.idle (flat session_v2 names are accepted as fallbacks).
    async function hostState(sessionID: string): Promise<{
      owned: boolean
      outcome: string
      busy: number | null
      idle: number | null
    }> {
      const here = ctx.location?.directory
      let info: any
      try {
        info = await ctx.session.get({ sessionID })
      } catch {}
      const dir = info?.location?.directory ?? info?.directory
      const owned = !here || (dir !== undefined && dir === here)
      const raw = info?.outcome ?? info?.idleOutcome ?? info?.idle_outcome
      const outcome = typeof raw === "string" ? raw.trim().toLowerCase() : ""
      const busy = timestamp(info?.time?.busy ?? info?.time_busy)
      const idle = timestamp(info?.time?.idle ?? info?.time_idle)
      return { owned, outcome, busy, idle }
    }

    // Read ownership fresh on every check so a moved session is not answered by its old location.
    async function ownsSession(sessionID: string): Promise<boolean> {
      return (await hostState(sessionID)).owned
    }

    // Cache per-session metadata to avoid a host read on every tool call; terminal events read it fresh.
    async function sessionMeta(
      sessionID: string,
      fresh = false,
    ): Promise<{ parent: string | null; agent: string | null }> {
      if (!sessionID) return { parent: null, agent: null }
      if (!fresh) {
        const hit = metas.get(sessionID)
        if (hit) return hit
      }
      try {
        const info = await ctx.session.get({ sessionID })
        if (!info) return { parent: null, agent: null }
        const meta = {
          parent: info.parentID ?? info.parentSessionID ?? info.parent?.id ?? null,
          agent: typeof info.agent === "string" && info.agent ? info.agent : null,
        }
        metas.set(sessionID, meta)
        return meta
      } catch {
        return { parent: null, agent: null }
      }
    }

    // Trusted current model data for configured-model spawns. Read from the host on every call, never from tool input.
    async function listAgentModels(): Promise<AgentModelInfo[] | undefined> {
      try {
        const res = await ctx.agent?.list?.()
        const raw = Array.isArray(res) ? res : res?.data
        if (!Array.isArray(raw)) return undefined
        const out: AgentModelInfo[] = []
        for (const a of raw) {
          if (!a || typeof a.id !== "string") continue
          const m = a.model
          let model: AgentModelInfo["model"] = null
          if (m && typeof m === "object") {
            const hasVariant = Object.hasOwn(m, "variant") && m.variant !== undefined
            const ok =
              typeof m.providerID === "string" &&
              m.providerID.trim() !== "" &&
              typeof m.id === "string" &&
              m.id.trim() !== "" &&
              (!hasVariant || (typeof m.variant === "string" && m.variant.trim() !== ""))
            if (ok)
              model = {
                providerID: m.providerID,
                id: m.id,
                ...(hasVariant ? { variant: m.variant } : {}),
              }
          }
          out.push({ id: a.id, model })
        }
        return out
      } catch {
        return undefined
      }
    }

    // The trusted agent list is only read for a new OpenCode general call that may use ROLE-based selection.
    const needsAgentModels = (tool: unknown, input: Record<string, unknown>): boolean =>
      tool === "subagent" &&
      input.agent === "general" &&
      input.model === undefined &&
      !(typeof input.sessionID === "string" && input.sessionID) &&
      /^\s*ROLE\s*:/m.test(String(input.prompt ?? ""))

    async function ask(
      name: EventName,
      data: Record<string, unknown>,
      extra: Partial<HarnessEvent> = {},
    ): Promise<Decision> {
      await syncCurrent()
      const sessionID = String(data.sessionID ?? "")
      const meta = await sessionMeta(sessionID)
      const ev: HarnessEvent = {
        ...fromOpenCode(name, {
          cwd: ctx.location?.directory,
          ...data,
          parentSession: meta.parent,
          agentType: meta.agent ?? undefined,
        }),
        ...extra,
      }
      return activeDecide(ev)
    }

    // The permission event shows no arguments for subagent and MCP calls (seen live 2026-11-25), so their
    // rules run in execute.before below, which sees the real input.
    const argsHidden = (action: unknown) =>
      typeof action === "string" && !["shell", "edit", "write", "read", "patch"].includes(action)

    // tool.before context (egress warns) has no return channel on an allow, so it waits here and goes out
    // with that call's execute.after result. By call id when the host gives one; else by session and tool name.
    const PENDING_TTL_MS = 60_000
    type Pending = { tool: string; text: string; at: number }
    const byCall = new Map<string, Pending>()
    const bySession = new Map<string, Pending[]>()
    function stash(e: any, tool: string, text: string | undefined) {
      if (!text) return
      const p = { tool, text, at: Date.now() }
      if (e.id) byCall.set(String(e.id), p)
      else if (e.sessionID) bySession.set(e.sessionID, [...(bySession.get(e.sessionID) ?? []), p])
    }
    function take(e: any): string[] {
      const cutoff = Date.now() - PENDING_TTL_MS
      for (const [k, p] of byCall) if (p.at < cutoff) byCall.delete(k)
      for (const [k, list] of bySession) {
        const live = list.filter((p) => p.at >= cutoff)
        if (live.length) bySession.set(k, live)
        else bySession.delete(k)
      }
      const out: string[] = []
      const id = e.id ? String(e.id) : ""
      const hit = id ? byCall.get(id) : undefined
      if (hit) {
        byCall.delete(id)
        out.push(hit.text)
      }
      const list = bySession.get(e.sessionID)
      const i = list ? list.findIndex((p) => p.tool === e.tool) : -1
      if (list && i >= 0) {
        out.push(list[i]!.text)
        list.splice(i, 1)
        if (!list.length) bySession.delete(e.sessionID)
      }
      return out
    }

    // The permission event lists a shell command as its parsed sub-commands, with the `cd X &&` prefix dropped (opencode
    // 2.4.2: resources = commands.map(c => c.resource), or [command]). Reading resources[0] let `echo a && rm -rf X` pass
    // (live bypass, 2026-11-29). So the whole command is guarded in execute.before, where input.command and input.workdir
    // are raw. This evaluate check is the second line: it checks every piece and the pieces joined.
    const isShellTool = (t: unknown) => t === "shell" || t === "bash" || t === "Bash"
    const RAW_TTL_MS = 60_000
    const rawSeen = new Map<string, { command: string; callId?: string; exact: boolean; at: number }[]>()
    function markRaw(sessionID: string, command: string, callId: string | undefined, exact: boolean) {
      const cutoff = Date.now() - RAW_TTL_MS
      const live = (rawSeen.get(sessionID) ?? []).filter((r) => r.at >= cutoff).slice(-49)
      rawSeen.set(sessionID, [...live, { command, callId: callId || undefined, exact, at: Date.now() }])
    }
    // True when this exact call ID or exact raw command was already judged by execute.before with its workdir.
    // Never match loose substrings: a dangerous command inside an earlier quoted string or comment must not pass.
    function coveredByRaw(sessionID: string, pieces: string[], callId?: string): boolean {
      const cutoff = Date.now() - RAW_TTL_MS
      const live = (rawSeen.get(sessionID) ?? []).filter((r) => r.at >= cutoff)
      const same = callId && live.findLast((r) => r.callId === callId)
      if (same) return !same.exact || (pieces.length === 1 && same.command === pieces[0])
      if (pieces.length !== 1 || callId) return false
      return live.some((r) => !r.exact && r.command === pieces[0])
    }
    // Edit coverage is separate from shell and never matches by a path value alone: same session, host call ID,
    // action and exact resource path list only, so another call or an added/changed path is always checked.
    const editSeen = new Map<string, { callId: string; action: string; paths: string[]; at: number }[]>()
    function markRawEdit(sessionID: string, action: string, paths: string[], callId?: string) {
      if (!sessionID || !callId || !action || !paths.length) return
      const cutoff = Date.now() - RAW_TTL_MS
      const live = (editSeen.get(sessionID) ?? []).filter((r) => r.at >= cutoff).slice(-49)
      editSeen.set(sessionID, [...live, { callId, action, paths: [...paths], at: Date.now() }])
    }
    function coveredByEdit(sessionID: string, action: string, pieces: string[], callId?: string): boolean {
      if (!sessionID || !callId || !action || !pieces.length) return false
      const cutoff = Date.now() - RAW_TTL_MS
      const live = (editSeen.get(sessionID) ?? []).filter((r) => r.at >= cutoff)
      return live.some(
        (r) =>
          r.callId === callId &&
          r.action === action &&
          r.paths.length === pieces.length &&
          r.paths.every((p, i) => p === pieces[i]),
      )
    }

    // Context reset trial work is background only: it never delays or changes a hook decision.
    const WRAPUP_TOOLS = new Set(["harness_wrap_up", "harness_wrapup", "wrap_up"])
    const resetTriggerFor = (e: any): ResetTrigger => {
      if (e.status === "error" || e.error) return "none"
      return typeof e.tool === "string" && WRAPUP_TOOLS.has(e.tool) ? "wrapup" : "none"
    }
    const resetTrial = (sessionID: string, trigger: ResetTrigger) => {
      if (!sessionID || typeof ctx.session.compact !== "function") return
      void (async () => {
        try {
          if (!(await ownsSession(sessionID))) return
          const meta = await sessionMeta(sessionID)
          if (meta.parent) return
          await checkResetTrial({
            sessionID,
            trigger,
            compact: (input) => ctx.session.compact(input),
          })
        } catch {}
      })()
    }
    const noteReset = (sessionID: string, ended: boolean) => {
      if (!sessionID) return
      void (async () => {
        try {
          if (!(await ownsSession(sessionID))) return
          const meta = await sessionMeta(sessionID)
          if (meta.parent) return
          if (ended) noteResetCompactionEnded(sessionID)
          else noteResetCompactionFailed(sessionID)
        } catch {}
      })()
    }

    await ctx.permission.hook("evaluate", async (e: any) => {
      if (argsHidden(e.action)) return
      const strs: string[] = (Array.isArray(e.resources) ? e.resources : []).filter(
        (r: unknown) => typeof r === "string",
      )
      const shell = e.action === "shell"
      const editAction = e.action === "edit" || e.action === "write"
      const evalCallId = e.source?.id ? String(e.source.id) : e.id
      const evalSession = String(e.sessionID ?? "")
      const evalId = evalCallId ? String(evalCallId) : undefined
      // The evaluate event has no id of its own: the tool call's id is in source.id (opencode 2.6.7).
      if (shell && coveredByRaw(evalSession, strs, evalId)) return
      if (editAction && coveredByEdit(evalSession, String(e.action), strs, evalId)) return
      // Every resource is checked, never only the first. For a shell call the joined text is checked too.
      const targets = shell && strs.length > 1 ? [strs.join("\n"), ...strs] : strs
      const inputs: Record<string, unknown>[] = shell
        ? targets.map((command) => ({ command }))
        : ["edit", "write", "read", "patch"].includes(e.action)
          ? targets.map((filePath) => ({ filePath }))
          : [{ resources: e.resources }]
      if (!inputs.length) inputs.push(shell ? { command: undefined } : { filePath: undefined })
      const contexts: string[] = []
      const callId = evalCallId
      for (const input of inputs) {
        const d = await ask("tool.before", { sessionID: e.sessionID, tool: e.action, input, id: callId })
        if (d.outcome === "deny") {
          e.effect = "deny"
          e.message = d.message ?? ""
          return
        }
        if (d.outcome === "ask") {
          e.effect = "deny"
          e.message = d.message ? `${ASK_PREFIX} ${d.message}` : ASK_PREFIX
          return
        }
        if (d.context && !contexts.includes(d.context)) contexts.push(d.context)
      }
      stash(e, String(e.action), contexts.join("\n") || undefined)
    })

    // The raw shell command, with its workdir, before it runs. A thrown error stops the call (as for MCP tools below).
    async function guardRawShell(e: any) {
      const input = e.input && typeof e.input === "object" ? e.input : {}
      const command: unknown = typeof input.command === "string" ? input.command : input.cmd
      if (typeof command !== "string") return // nothing to read: the evaluate check still sees the pieces
      const dir = typeof input.workdir === "string" && input.workdir ? resolve(cwd, input.workdir) : cwd
      const shellInput: Record<string, unknown> = { command, workdir: dir }
      if (typeof input.timeout === "number" && Number.isFinite(input.timeout)) shellInput.timeout = input.timeout
      if (input.background === true) shellInput.background = true
      if (input.run_in_background === true) shellInput.run_in_background = true
      const callId = e.id ? String(e.id) : undefined
      const d = await ask("tool.before", {
        sessionID: e.sessionID,
        tool: "shell",
        input: shellInput,
        rawInput: e.input,
        rawTool: e.tool,
        id: callId,
      })
      if (d.outcome === "deny") throw new Error(d.message ?? "Blocked by the harness.")
      if (d.outcome === "ask") throw new Error(d.message ? `${ASK_PREFIX} ${d.message}` : ASK_PREFIX)
      markRaw(String(e.sessionID), command, callId, !!d.ruleId)
      stash(e, "shell", d.context)
    }

    // Raw edit/write input, with complete host arguments, before it runs. The evaluate event only sees resource paths.
    async function guardRawEdit(e: any) {
      const input = e.input && typeof e.input === "object" ? e.input : {}
      const callId = e.id ? String(e.id) : undefined
      const d = await ask("tool.before", {
        sessionID: e.sessionID,
        tool: e.tool,
        input,
        rawInput: input,
        rawTool: e.tool,
        id: callId,
      })
      if (d.outcome === "deny") throw new Error(d.message ?? "Blocked by the harness.")
      if (d.outcome === "ask") throw new Error(d.message ? `${ASK_PREFIX} ${d.message}` : ASK_PREFIX)
      const rawPath =
        typeof input.filePath === "string" ? input.filePath : typeof input.path === "string" ? input.path : ""
      if (rawPath) {
        const sessionID = String(e.sessionID)
        const action = String(e.tool)
        markRawEdit(sessionID, action, [rawPath], callId)
        const abs = resolve(cwd, rawPath)
        if (abs !== rawPath) markRawEdit(sessionID, action, [abs], callId)
        try {
          const real = realpathSync(abs)
          if (real !== abs) markRawEdit(sessionID, action, [real], callId)
        } catch {
          // A new file has no real path yet. Check any other spelling in evaluate.
        }
      }
      stash(e, String(e.tool), d.context)
    }

    // The raw patch text, before it runs. Every file it adds, updates, deletes or moves to gets the path rules; one deny stops
    // the whole patch. evaluate sees the same files in `resources`, but only as the host resolved them.
    const isPatchTool = (t: unknown) => t === "patch" || t === "apply_patch"
    async function guardRawPatch(e: any) {
      const input = e.input && typeof e.input === "object" ? e.input : {}
      for (const path of patchPaths(input.patchText ?? input.patch)) {
        const d = await ask("tool.before", { sessionID: e.sessionID, tool: "edit", input: { filePath: path } })
        if (d.outcome === "deny") throw new Error(d.message ?? "Blocked by the harness.")
        if (d.outcome === "ask") throw new Error(d.message ? `${ASK_PREFIX} ${d.message}` : ASK_PREFIX)
      }
    }

    // The permission event carries no MCP arguments, so the session binding happens here (D29):
    // every call to the harness MCP server gets the caller's real session, whatever the model wrote.
    await ctx.tool.hook("execute.before", async (e: any) => {
      if (typeof e.tool !== "string" || !e.sessionID) return
      if (isShellTool(e.tool)) return guardRawShell(e)
      if (e.tool === "edit" || e.tool === "write") return guardRawEdit(e)
      if (isPatchTool(e.tool)) return guardRawPatch(e)
      if (!argsHidden(e.tool)) return
      const input = e.input && typeof e.input === "object" ? e.input : {}
      if (
        e.tool.startsWith("harness_") &&
        (input.session === undefined || input.session === null || input.session === "")
      ) {
        input.session = e.sessionID // fill when omitted; never overwrite a caller-supplied session so guardMcp denies mismatches
        e.input = input
      }
      const extra: Partial<HarnessEvent> = needsAgentModels(e.tool, input)
        ? { agentModels: await listAgentModels() }
        : {}
      const d = await ask(
        "tool.before",
        { sessionID: e.sessionID, tool: e.tool, input, rawInput: input, rawTool: e.tool, id: e.id },
        extra,
      )
      // OpenCode cannot change the input here; a thrown error stops the call and the agent reads the message.
      if (d.outcome === "deny") throw new Error(d.message ?? "Blocked by the harness.")
      if (d.outcome === "ask") throw new Error(d.message ? `${ASK_PREFIX} ${d.message}` : ASK_PREFIX)
      stash(e, e.tool, d.context)
    })

    await ctx.tool.hook("execute.after", async (e: any) => {
      const texts = take(e)
      try {
        const d = await ask("tool.after", {
          sessionID: e.sessionID,
          id: e.id,
          tool: e.tool,
          input: e.input,
          rawTool: e.tool,
          rawInput: e.input,
          result: e.result,
          metadata: e.metadata,
          cancelled: e.cancelled,
          canceled: e.canceled,
          failed: e.failed,
          status: e.status,
          error: e.error,
        })
        if (d.context) texts.push(d.context)
      } catch {}
      resetTrial(e.sessionID, resetTriggerFor(e))
      if (!texts.length || !e.result) return
      if (!Array.isArray(e.result.content)) e.result.content = []
      for (const text of texts) e.result.content.push({ type: "text", text })
    })

    await ctx.session.hook("prompt", async (e: any) => {
      bumpEpoch(e.sessionID)
      try {
        const d = await ask("prompt", { sessionID: e.sessionID, prompt: e.prompt?.text ?? "" })
        if (d.context) await ctx.session.synthetic({ sessionID: e.sessionID, text: d.context })
      } catch {}
      resetTrial(e.sessionID, "prompt")
    })

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          const type = event?.type
          const terminalOutcome = EXECUTION_TERMINAL[type ?? ""]
          if (
            type !== "session.execution.succeeded" &&
            !terminalOutcome &&
            type !== "session.compaction.ended" &&
            type !== "session.compaction.failed" &&
            type !== "session.synthetic" &&
            type !== "session.step.ended"
          )
            continue
          // One plugin instance loads per location: only the owner answers.
          if (event.location?.directory && event.location.directory !== ctx.location?.directory) continue
          const sessionID: string | undefined =
            typeof event.data?.sessionID === "string" ? event.data.sessionID : undefined
          if (!sessionID) continue
          // One stop per actual host execution: require both event.id and data.sessionID.
          const executionId = typeof event.id === "string" ? event.id.trim() : ""
          if ((type === "session.execution.succeeded" || terminalOutcome) && !executionId) continue
          // Stop events carry no location, and every loaded instance sees every session on the service.
          // Answer only for sessions that live in this instance's location.
          const initial = await hostState(sessionID)
          if (!initial.owned) continue
          const created = timestamp(event.created)
          // Trusted failed/interrupted child execution: end its worker liveness without a stop decision,
          // verification or synthetic message. Dedupe duplicate subscriptions by event id.
          if (terminalOutcome) {
            if (created != null && initial.busy != null && initial.busy > created) continue
            if (!claimHostExecution(sessionID, executionId)) continue
            bumpEpoch(sessionID)
            const meta = await sessionMeta(sessionID, true)
            const when = created ?? Date.now()
            const rawReason = typeof event.data?.reason === "string" ? event.data.reason : undefined
            const reason = rawReason && INTERRUPT_REASONS.has(rawReason) ? rawReason : undefined
            try {
              noteHostExecutionEnd(sessionID, terminalOutcome, when, reason, meta.parent)
            } catch {}
            continue
          }
          // A finished compaction (verified in the V2 OpenAPI event schemas: data.sessionID, reason auto|manual):
          // put the session state back from the ledger. There is no return channel here, so it goes in as synthetic text.
          if (type === "session.compaction.ended") {
            noteReset(sessionID, true)
            try {
              const d = await ask("session.start", { sessionID, source: "compact" })
              if (d.context) await ctx.session.synthetic({ sessionID, text: d.context })
            } catch {}
            continue
          }
          if (type === "session.compaction.failed") {
            noteReset(sessionID, false)
            continue
          }
          if (type === "session.synthetic" || type === "session.step.ended") {
            resetTrial(sessionID, "none")
            continue
          }
          const epoch = epochs.get(sessionID) ?? 0
          // A stop changes worker liveness. Check before recording it, and again after the judge
          // before sending anything: the session can move, resume or be cancelled during either await.
          const currentSuccess = async () => {
            const host = await hostState(sessionID)
            if (!host.owned || controller.signal.aborted || (epochs.get(sessionID) ?? 0) !== epoch) return false
            if (host.outcome === "failed" || host.outcome === "interrupted") return false
            if (host.busy != null && host.idle != null && host.busy > host.idle) return false
            return created == null || ((host.busy ?? 0) <= created && (host.idle ?? 0) <= created)
          }
          try {
            let reply = ""
            let visibleText = ""
            try {
              const turnText = currentTurnText(await ctx.session.context({ sessionID }))
              reply = turnText.reply
              visibleText = turnText.visibleText
            } catch {}
            if (!(await currentSuccess()) || !claimHostExecution(sessionID, executionId)) continue
            const d = await ask("stop", {
              sessionID,
              reply,
              ...(visibleText ? { visibleText } : {}),
              stopActive: sentBack.has(sessionID),
            })
            if (d.outcome === "deny" && d.message) {
              if (!(await currentSuccess())) continue
              sentBack.add(sessionID)
              await ctx.session.synthetic({ sessionID, text: d.message })
            } else {
              sentBack.delete(sessionID)
            }
          } catch {}
          resetTrial(sessionID, "none")
        }
      } catch (error) {
        if (!controller.signal.aborted) console.error("[harness] event stream stopped", error)
      }
    })()

    return () => controller.abort()
  },
}
