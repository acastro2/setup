// OpenCode V2 plugin. Hooks: permission evaluate (tool.before), execute.after (tool.after),
// session prompt, and the bus event session.execution.succeeded (stop).
import { realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve, sep } from "node:path"
import { closeCore, DECIDE_TIMEOUT_MS, decideWithFallback, setHookBusyTimeout } from "../core.ts"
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
    }) => AsyncIterable<{ type?: string; location?: { directory?: string }; data?: any }>
  }
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content.trim()
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const p of content) {
    if (p?.type === "text" && typeof p.text === "string" && p.text.trim()) parts.push(p.text.trim())
  }
  return parts.join("\n\n")
}

function isUserMessage(m: any): boolean {
  return m?.type === "user" || m?.role === "user"
}

function isAssistantMessage(m: any): boolean {
  return m?.type === "assistant" || m?.role === "assistant"
}

function hasUserText(content: unknown): boolean {
  if (typeof content === "string") return content.trim().length > 0
  if (!Array.isArray(content)) return false
  return content.some((p: any) => p?.type === "text" && typeof p.text === "string" && p.text.trim().length > 0)
}

// One current-turn read for reply and visible text. No prior-turn fallback, and string content is handled
// like text parts. Reasoning and tool parts stay hidden.
function currentTurnText(messages: any[]): { reply: string; visibleText: string } {
  if (!Array.isArray(messages)) return { reply: "", visibleText: "" }
  let lastUser = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!isUserMessage(m) || !hasUserText(m.content)) continue
    lastUser = i
    break
  }
  if (lastUser < 0) return { reply: "", visibleText: "" }
  const parts: string[] = []
  let reply = ""
  for (const m of messages.slice(lastUser + 1)) {
    if (!isAssistantMessage(m)) continue
    const text = messageText(m.content)
    if (!text) continue
    parts.push(text)
    reply = text
  }
  return { reply, visibleText: parts.length ? parts.join("\n\n") : "" }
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
    const metas = new Map<string, { parent: string | null; agent: string | null }>()
    const sentBack = new Set<string>()

    const owners = new Map<string, boolean>()
    async function ownsSession(sessionID: string): Promise<boolean> {
      const here = ctx.location?.directory
      if (!here) return true
      if (owners.has(sessionID)) return owners.get(sessionID)!
      let dir: string | undefined
      try {
        const info = await ctx.session.get({ sessionID })
        dir = info?.location?.directory ?? info?.directory
      } catch {}
      const mine = dir === undefined ? false : dir === here
      if (dir !== undefined) owners.set(sessionID, mine)
      return mine
    }

    async function sessionMeta(sessionID: string): Promise<{ parent: string | null; agent: string | null }> {
      if (!sessionID) return { parent: null, agent: null }
      const hit = metas.get(sessionID)
      if (hit) return hit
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
        ...fromOpenCode(name, { cwd, ...data, parentSession: meta.parent, agentType: meta.agent ?? undefined }),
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
    const rawSeen = new Map<string, { command: string; callId?: string; at: number }[]>()
    function markRaw(sessionID: string, command: string, callId?: string) {
      const cutoff = Date.now() - RAW_TTL_MS
      const live = (rawSeen.get(sessionID) ?? []).filter((r) => r.at >= cutoff).slice(-49)
      rawSeen.set(sessionID, [...live, { command, callId: callId || undefined, at: Date.now() }])
    }
    // True when this exact call ID or exact raw command was already judged by execute.before with its workdir.
    // Never match loose substrings: a dangerous command inside an earlier quoted string or comment must not pass.
    function coveredByRaw(sessionID: string, pieces: string[], callId?: string): boolean {
      const cutoff = Date.now() - RAW_TTL_MS
      const live = (rawSeen.get(sessionID) ?? []).filter((r) => r.at >= cutoff)
      if (callId && live.some((r) => r.callId === callId)) return true
      if (pieces.length !== 1) return false
      return live.some((r) => r.command === pieces[0])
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
      // The evaluate event has no id of its own: the tool call's id is in source.id (opencode 2.6.7).
      if (shell && coveredByRaw(String(e.sessionID ?? ""), strs, e.source?.id ? String(e.source.id) : undefined)) return
      // Every resource is checked, never only the first. For a shell call the joined text is checked too.
      const targets = shell && strs.length > 1 ? [strs.join("\n"), ...strs] : strs
      const inputs: Record<string, unknown>[] = shell
        ? targets.map((command) => ({ command }))
        : ["edit", "write", "read", "patch"].includes(e.action)
          ? targets.map((filePath) => ({ filePath }))
          : [{ resources: e.resources }]
      if (!inputs.length) inputs.push(shell ? { command: undefined } : { filePath: undefined })
      const contexts: string[] = []
      const callId = typeof e.source?.id === "string" ? e.source.id : e.id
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
      const d = await ask("tool.before", { sessionID: e.sessionID, tool: "shell", input: shellInput })
      if (d.outcome === "deny") throw new Error(d.message ?? "Blocked by the harness.")
      if (d.outcome === "ask") throw new Error(d.message ? `${ASK_PREFIX} ${d.message}` : ASK_PREFIX)
      markRaw(String(e.sessionID), command, callId)
      stash(e, "shell", d.context)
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
      const d = await ask("tool.before", { sessionID: e.sessionID, tool: e.tool, input, id: e.id }, extra)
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
          result: e.result,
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
          if (
            type !== "session.execution.succeeded" &&
            type !== "session.compaction.ended" &&
            type !== "session.compaction.failed" &&
            type !== "session.synthetic" &&
            type !== "session.step.ended"
          )
            continue
          // One plugin instance loads per location: only the owner answers.
          if (event.location?.directory && event.location.directory !== ctx.location?.directory) continue
          const sessionID: string | undefined = event.data?.sessionID
          if (!sessionID) continue
          // Stop events carry no location, and every loaded instance sees every session on the service.
          // Answer only for sessions that live in this instance's location.
          if (!(await ownsSession(sessionID))) continue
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
          try {
            let reply = ""
            let visibleText = ""
            try {
              const turnText = currentTurnText(await ctx.session.context({ sessionID }))
              reply = turnText.reply
              visibleText = turnText.visibleText
            } catch {}
            const d = await ask("stop", {
              sessionID,
              reply,
              ...(visibleText ? { visibleText } : {}),
              stopActive: sentBack.has(sessionID),
            })
            if (d.outcome === "deny" && d.message) {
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
