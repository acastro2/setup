import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import type { EventName, HarnessEvent, ToolName, ToolResultInfo } from "../types.ts"

type Obj = Record<string, any>

const BUILTIN_OPENCODE = new Set(["shell", "edit", "write", "read", "subagent", "execute"])

export function claudeToolName(name: string): ToolName {
  switch (name) {
    case "Bash":
      return "shell"
    case "Edit":
    case "MultiEdit":
      return "edit"
    case "Write":
      return "write"
    case "Read":
      return "read"
    case "Agent":
    case "Task":
      return "subagent"
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  if (mcp) return `mcp:${mcp[1]}:${mcp[2]}`
  return name.toLowerCase()
}

export function opencodeToolName(name: string): ToolName {
  if (name === "patch") return "edit"
  if (BUILTIN_OPENCODE.has(name)) return name
  // MCP tools are named <server>_<tool>. shortcut: any other name with "_" counts as MCP.
  const i = name.indexOf("_")
  if (i > 0) return `mcp:${name.slice(0, i)}:${name.slice(i + 1)}`
  return name.toLowerCase()
}

// The files an OpenCode patch touches, from its text (`*** Add File: p`, `*** Update File: p`, `*** Delete File: p`,
// `*** Move to: p`). A content line starts with " ", "+" or "-", so a header only counts at the start of a line.
const PATCH_HEADER = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/

export function patchPaths(text: unknown): string[] {
  if (typeof text !== "string") return []
  const paths: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const m = PATCH_HEADER.exec(line)
    if (m?.[1] && !paths.includes(m[1])) paths.push(m[1])
  }
  return paths
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined
}

function compact<T extends Obj>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]
  return o
}

/** Normalize a tool input by canonical tool name. `cwd` fills shell.cwd. */
function normalizeInput(tool: ToolName, raw: Obj, cwd: string, opencode: boolean): Record<string, unknown> {
  switch (tool) {
    case "shell":
      return compact({
        command: str(raw.command) ?? "",
        cwd: str(raw.cwd) ?? str(raw.workdir) ?? cwd,
        // A backgrounded process must be registered so session.end can kill it (Phase 5).
        run_in_background: raw.run_in_background === true || raw.background === true ? true : undefined,
        background: raw.background === true ? true : undefined,
        timeout: typeof raw.timeout === "number" && Number.isFinite(raw.timeout) ? raw.timeout : undefined,
      })
    case "edit":
    case "write":
    case "read":
      return compact({
        path: str(opencode ? (raw.filePath ?? raw.path) : (raw.file_path ?? raw.path)) ?? "",
        content: str(raw.content) ?? str(raw.new_string) ?? str(raw.newString),
      })
    case "subagent":
      return compact({
        prompt: str(raw.prompt) ?? "",
        model: str(raw.model),
        agent: str(opencode ? raw.agent : (raw.subagent_type ?? raw.agent)),
        sessionID: str(raw.sessionID), // a follow-up to a running worker (OpenCode)
        run_in_background: raw.run_in_background === true ? true : undefined, // Claude Code background agent
      })
    case "subtask":
      return compact({
        prompt: str(raw.task) ?? "",
        model: str(raw.model),
      })
    case "execute":
      return compact({
        code: str(raw.code) ?? "",
      })
    default:
      return raw
  }
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)

// Bounded coding evidence metadata from an OpenCode 2.7 result ({ output, metadata }) and status.
function opencodeResultInfo(result: any, status: unknown): ToolResultInfo | undefined {
  const info: ToolResultInfo = {}
  if (typeof status === "string") info.status = status
  const res = result && typeof result === "object" ? result : {}
  const meta = res.metadata && typeof res.metadata === "object" ? res.metadata : {}
  const output = typeof result === "string" ? result : res.output
  if (typeof meta.name === "string") info.name = meta.name
  // Some plain text results carry only the native input id. Never ignore a conflicting result name.
  if (typeof output === "string" && output.trim()) {
    info.hasContent = true
    if (res.metadata === undefined) info.plainText = true
  }
  if (typeof meta.truncated === "boolean") info.truncated = meta.truncated
  if (output && typeof output === "object") {
    if (typeof output.content === "string" && output.content.trim()) info.hasContent = true
    if (typeof output.path === "string") info.path = output.path
    else if (typeof output.filePath === "string") info.path = output.filePath
    const offset = output.type === "text" ? num(output.offset) : undefined
    if (offset !== undefined) info.offset = offset
    if (output.next !== undefined || output.truncated === true || res.truncated === true) info.truncated = true
  }
  return Object.keys(info).length ? info : undefined
}

// Bounded coding evidence metadata from Claude PostToolUse tool_response.
function claudeResultInfo(response: any): ToolResultInfo | undefined {
  if (!response || typeof response !== "object") return undefined
  const info: ToolResultInfo = {}
  if (typeof response.success === "boolean") info.success = response.success
  if (typeof response.commandName === "string") info.name = response.commandName
  const file = response.file && typeof response.file === "object" ? response.file : null
  if (response.type === "text" && file) {
    if (response.truncated === true || file.truncated === true) info.truncated = true
    if (typeof file.filePath === "string") info.path = file.filePath
    const startLine = num(file.startLine)
    const totalLines = num(file.totalLines)
    if (startLine !== undefined) info.startLine = startLine
    if (totalLines !== undefined) info.totalLines = totalLines
    const numLines = num(file.numLines)
    if (typeof file.content === "string" && file.content.trim() && file.content.split("\n").length === numLines)
      info.hasContent = true
    if (numLines !== undefined) info.numLines = numLines
  }
  return Object.keys(info).length ? info : undefined
}

function flatten(v: unknown): string {
  if (v == null) return ""
  if (typeof v === "string") return v
  if (typeof v === "object") {
    const o = v as Obj
    if (typeof o.stdout === "string" || typeof o.stderr === "string") {
      return [o.stdout, o.stderr].filter((s) => typeof s === "string" && s).join("\n")
    }
    if (typeof o.output === "string") return o.output
  }
  return JSON.stringify(v)
}

export function fromClaude(name: EventName, stdin: any): HarnessEvent {
  const s: Obj = stdin ?? {}
  const cwd = str(s.cwd) ?? process.cwd()
  const ev: HarnessEvent = {
    v: 1,
    event: name,
    tool: "claude",
    session: str(s.session_id) ?? "",
    parentSession: null,
    cwd,
    time: Date.now(),
  }
  // Inside a subagent, hooks keep the parent's session_id and add agent_id. SubagentStop is mapped to `stop`.
  if (str(s.agent_id)) {
    ev.agentId = str(s.agent_id)
    ev.agentType = str(s.agent_type)
  }
  if (str(s.model)) ev.model = str(s.model)
  if (str(s.tool_use_id)) ev.callId = str(s.tool_use_id)
  if (name === "tool.before" || name === "tool.after") {
    const toolName = claudeToolName(str(s.tool_name) ?? "")
    ev.toolName = toolName
    ev.input = normalizeInput(toolName, s.tool_input ?? {}, cwd, false)
    if (name === "tool.after") {
      if (toolName === "read" || toolName === "skill") ev.resultInfo = claudeResultInfo(s.tool_response)
      ev.output = flatten(s.tool_response)
      // Verified on Claude Code 2.1.332: a background Agent answers with an object ({agentId, status: "async_launched"}),
      // and a background Bash with {backgroundTaskId, stdout: ""}. The id is the task_id TaskStop takes. Put it in the text.
      for (const key of ["agentId", "backgroundTaskId"]) {
        const id = str(s.tool_response?.[key])
        if (id) ev.output += `\n${key}: ${id}`
      }
      // shortcut: only an explicit is_error counts; a failed Bash may arrive as PostToolUseFailure instead.
      ev.failed = s.tool_response?.is_error === true
    }
  }
  if (name === "session.start" && str(s.source)) ev.source = str(s.source)
  if (name === "prompt") ev.prompt = str(s.prompt) ?? ""
  if (name === "stop") {
    ev.reply = str(s.last_assistant_message) ?? ""
    ev.stopActive = s.stop_hook_active === true
    if (s.buffered === true) ev.buffered = true
    // Subagent stops do not read transcripts; only bounded root Claude turns do.
    const visible = s.agent_id ? undefined : claudeTurnText(str(s.transcript_path))
    if (visible) ev.visibleText = visible
  }
  return ev
}

const TRANSCRIPT_TAIL_BYTES = 512_000

// Visible assistant text after the last real user prompt in a bounded tail of a regular Claude transcript.
// Tool results, sidechains and non-text blocks are hidden; a missing current prompt yields no coverage.
function claudeTurnText(path: string | undefined): string | undefined {
  if (!path) return undefined
  try {
    const st = lstatSync(path)
    if (!st.isFile() || st.size <= 0) return undefined
    const start = Math.max(0, st.size - TRANSCRIPT_TAIL_BYTES)
    const fd = openSync(path, "r")
    let raw = ""
    try {
      const cur = fstatSync(fd)
      const readStart = start > 0 ? start - 1 : 0 // one byte before the tail tells us if start is a line boundary
      const length = Math.max(0, Math.min(TRANSCRIPT_TAIL_BYTES + (start > 0 ? 1 : 0), cur.size - readStart))
      if (!length) return undefined
      const buf = Buffer.alloc(length)
      readSync(fd, buf, 0, length, readStart)
      raw = buf.toString("utf8")
      if (start > 0) {
        if (raw.startsWith("\r\n")) raw = raw.slice(2)
        else if (raw.startsWith("\n") || raw.startsWith("\r")) raw = raw.slice(1)
        else {
          const nl = raw.indexOf("\n")
          raw = nl >= 0 ? raw.slice(nl + 1) : ""
        }
      }
    } finally {
      closeSync(fd)
    }
    let lastUser = -1
    const parsed: any[] = []
    for (const line of raw.split(/\r?\n/).filter(Boolean)) {
      let d: any
      try {
        d = JSON.parse(line)
      } catch {
        // A malformed or truncated line means the visible turn cannot be trusted as complete.
        return undefined
      }
      if (!d || typeof d !== "object") return undefined
      parsed.push(d)
      if (d?.isSidechain === true) continue
      if (d?.type === "user") {
        const content = d?.message?.content
        const isReal =
          typeof content === "string"
            ? content.trim().length > 0
            : Array.isArray(content) && content.some((b: any) => b?.type === "text" && typeof b.text === "string")
        if (isReal) lastUser = parsed.length - 1
      }
    }
    if (lastUser < 0) return undefined
    const parts: string[] = []
    for (const d of parsed.slice(lastUser + 1)) {
      if (!d || d.isSidechain === true || d.type !== "assistant") continue
      const content = d?.message?.content
      if (typeof content === "string") {
        if (content.trim()) parts.push(content)
        continue
      }
      if (!Array.isArray(content)) continue
      for (const b of content) if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) parts.push(b.text)
    }
    return parts.length ? parts.join("\n\n") : undefined
  } catch {
    return undefined
  }
}

/**
 * OpenCode input is what the plugin collects from its hooks:
 * { sessionID, parentSession?, agentType?, cwd?, tool?, input?, result?, error?, failed?, prompt?, reply?, stopActive? }
 */
export function fromOpenCode(name: EventName, data: any): HarnessEvent {
  const d: Obj = data ?? {}
  const cwd = str(d.cwd) ?? process.cwd()
  const ev: HarnessEvent = {
    v: 1,
    event: name,
    tool: "opencode",
    session: str(d.sessionID) ?? "",
    parentSession: str(d.parentSession) ?? null,
    cwd,
    time: Date.now(),
  }
  if (str(d.agentType)) ev.agentType = str(d.agentType)
  if (str(d.model)) ev.model = str(d.model)
  if (str(d.id)) ev.callId = str(d.id)
  if (name === "tool.before" || name === "tool.after") {
    const toolName = opencodeToolName(str(d.tool) ?? "")
    ev.toolName = toolName
    ev.input = normalizeInput(toolName, d.input ?? {}, cwd, true)
    if (name === "tool.after") {
      if (toolName === "read" || toolName === "skill") ev.resultInfo = opencodeResultInfo(d.result, d.status)
      ev.output = flatten(d.result?.output ?? d.result ?? d.error)
      ev.failed = d.failed === true || d.status === "error"
    }
  }
  if (name === "session.start" && str(d.source)) ev.source = str(d.source)
  if (name === "prompt") ev.prompt = str(d.prompt) ?? ""
  if (name === "stop") {
    ev.reply = str(d.reply) ?? ""
    ev.stopActive = d.stopActive === true
    const visible = str(d.visibleText)
    if (visible !== undefined && visible.length > 0) ev.visibleText = visible
    if (d.buffered === true) ev.buffered = true
  }
  return ev
}
