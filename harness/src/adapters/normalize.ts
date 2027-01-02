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

// For valid JSON each member has one colon outside string literals. Parsing can
// discard duplicate members, but cannot add any. Escapes and key order are immaterial.
export function lostJsonMembers(raw: string, parsed: unknown): boolean {
  const members = (s: string) => s.replace(/"(?:\\.|[^"\\])*"/g, "").split(":").length - 1
  return members(raw) !== members(JSON.stringify(parsed))
}

function questionObject(value: any): any {
  if (typeof value !== "string" || !value.trimStart().startsWith("{")) return value
  try {
    const parsed = JSON.parse(value)
    return lostJsonMembers(value, parsed) ? { failed: true } : parsed
  } catch {
    return { failed: true }
  }
}

function failedEnvelope(value: any): boolean {
  value = questionObject(value)
  return (
    value?.cancelled === true ||
    value?.canceled === true ||
    value?.declined === true ||
    value?.rejected === true ||
    value?.dismissed === true ||
    value?.failed === true ||
    value?.is_error === true ||
    value?.isError === true ||
    value?.success === false ||
    value?.ok === false ||
    value?.interrupted === true ||
    value?.timedOut === true ||
    value?.timed_out === true ||
    [value?.exitCode, value?.exit_code, value?.exit].some((code) => code != null && code !== 0 && code !== "0") ||
    value?.aborted === true ||
    !!value?.error ||
    (value?.status != null && !["success", "completed"].includes(value.status))
  )
}

// A host can report failure on the event, its result, or nested result metadata.
function failedAction(raw: any, depth = 0): boolean {
  if (raw == null) return false
  if (depth > 6) return true
  const item = questionObject(raw)
  if (failedEnvelope(item)) return true
  if (!item || typeof item !== "object") return false
  if (Array.isArray(item)) return item.some((v) => failedAction(v, depth + 1))
  return ["tool_response", "result", "metadata", "output", "content", "text"].some((k) =>
    failedAction(item[k], depth + 1),
  )
}

// Unknown fields, even booleans, make an approval ambiguous. Use one schema
// for object and serialized results; never infer consent from a flag name.
const approvalFields = new Set([
  "answers",
  "metadata",
  "content",
  "text",
  "output",
  "result",
  "tool_response",
  "type",
  "title",
  "status",
  "cancelled",
  "canceled",
  "failed",
  "error",
  "is_error",
  "isError",
  "aborted",
  "success",
])
const claudeFields = new Set(["questions", "annotations"])
// Only transport fields may sit beside the result. A second response or timeout
// outside the tool result is not evidence of an explicit choice.
const hostFields = {
  claude: new Set([
    "session_id",
    "tool_use_id",
    "tool_name",
    "tool_input",
    "cwd",
    "transcript_path",
    "permission_mode",
    "hook_event_name",
    "agent_id",
    "agent_type",
    "model",
  ]),
  opencode: new Set([
    "sessionID",
    "id",
    "tool",
    "input",
    "rawInput",
    "rawTool",
    "cwd",
    "parentSession",
    "agentType",
    "model",
  ]),
}

// Preserve evidence from every host envelope, including metadata outside the flattened output.
function approvalEvidence(ev: HarnessEvent, event: any): void {
  const qs = ev.input?.questions
  if (!Array.isArray(qs) || qs.length !== 1 || typeof qs[0]?.question !== "string") return
  const key = qs[0].question
  const copies: string[] = []
  const texts: string[] = []
  const inspect = (raw: any, depth: number, field?: string): boolean => {
    if (raw == null) return true
    if (depth > 6) return false
    const item = questionObject(raw)
    if (failedEnvelope(item)) return false
    if (typeof item === "string") {
      if (ev.tool !== "opencode") return false
      texts.push(item)
      return true
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) return false
    if (
      Object.keys(item).some((k) => {
        if (k === "tool_response") return ev.tool !== "claude" || depth !== 0
        if (claudeFields.has(k)) return field !== "tool_response"
        if (approvalFields.has(k)) return false
        if (depth === 0) return !hostFields[ev.tool === "claude" ? "claude" : "opencode"].has(k)
        return true
      })
    )
      return false
    if (item.type != null && item.type !== "text") return false
    if (item.hook_event_name != null && item.hook_event_name !== "PostToolUse") return false
    for (const k of ["cancelled", "canceled", "failed", "is_error", "isError", "aborted"]) {
      if (item[k] != null && item[k] !== false) return false
    }
    if (item.success != null && item.success !== true) return false
    if (item.text != null) {
      if (typeof item.text !== "string" || !inspect(item.text, depth + 1)) return false
      if (item.text.trimStart().startsWith("{")) texts.push(item.text)
    }
    if (
      item.title != null &&
      (typeof item.title !== "string" ||
        !/^(?:(?:Asked |Answered )?(?:1 )?questions?(?: answered)?|Allow once)?$/i.test(item.title))
    )
      return false
    if (item.annotations != null) {
      if (ev.tool !== "claude" || typeof item.annotations !== "object" || Array.isArray(item.annotations)) return false
      for (const [question, annotation] of Object.entries(item.annotations)) {
        if (question !== key || !annotation || typeof annotation !== "object" || Array.isArray(annotation)) return false
        for (const [field, value] of Object.entries(annotation)) {
          if (field === "unanswered" && value === false) continue
          if (field === "notes" && (value == null || value === "")) continue
          return false
        }
      }
    }
    if (item.content != null) {
      if (ev.tool !== "opencode" || !Array.isArray(item.content)) return false
      if (item.content.length) {
        if (item.content.some((b: any) => b?.type !== "text" || typeof b.text !== "string" || !inspect(b, depth + 1)))
          return false
        if (item.content.length !== 1) return false
      }
    }
    if (Object.hasOwn(item, "answers")) {
      const a = item.answers
      if (ev.tool === "claude") {
        if (!a || Object.keys(a).length !== 1 || typeof a[key] !== "string") return false
        copies.push(a[key])
      } else {
        if (
          !Array.isArray(a) ||
          a.length !== 1 ||
          !Array.isArray(a[0]) ||
          a[0].length !== 1 ||
          typeof a[0][0] !== "string"
        )
          return false
        copies.push(a[0][0])
      }
    }
    return ["metadata", "result", "output", "tool_response"].every((k) => inspect(item[k], depth + 1, k))
  }
  ev.invalidApproval = !inspect(event, 0)
  ev.answerCopies = copies
  ev.answerTexts = texts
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
    ...(!str(s.cwd)?.startsWith("/") ? { inferredCwd: true } : {}),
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
    if (typeof s.tool_name === "string" && s.tool_name) ev.rawTool = s.tool_name
    if (s.tool_input && typeof s.tool_input === "object" && !Array.isArray(s.tool_input))
      ev.rawInput = s.tool_input as Record<string, unknown>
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
      ev.failed = s.tool_response?.is_error === true || s.hook_event_name === "PostToolUseFailure"
      ev.overrideFailed = failedAction(s)
      if (toolName === "askuserquestion") {
        approvalEvidence(ev, s)
      }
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
    ...(!str(d.cwd)?.startsWith("/") ? { inferredCwd: true } : {}),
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
    if (str(d.rawTool)) ev.rawTool = str(d.rawTool)
    if (d.rawInput && typeof d.rawInput === "object" && !Array.isArray(d.rawInput))
      ev.rawInput = d.rawInput as Record<string, unknown>
    if (name === "tool.after") {
      if (toolName === "read" || toolName === "skill") ev.resultInfo = opencodeResultInfo(d.result, d.status)
      ev.output = flatten(d.result?.output ?? d.result ?? d.error)
      ev.failed = d.failed === true || d.status === "error"
      ev.overrideFailed = failedAction(d)
      if (toolName === "question") approvalEvidence(ev, d)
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
