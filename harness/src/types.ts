// The one interface between the tools and the harness core (spec: Shape, Interface).
// Adapters translate each tool's hook format into HarnessEvent and a Decision back.

export type EventName = "tool.before" | "tool.after" | "prompt" | "stop" | "session.start" | "session.end"

export type HostTool = "claude" | "opencode"

// Canonical tool names. Adapters map: Claude Bash / OpenCode shell -> "shell";
// Edit, MultiEdit / edit, patch -> "edit"; Write / write -> "write"; Read / read -> "read";
// Agent, Task / subagent -> "subagent"; MCP tools -> "mcp:<server>:<tool>"; anything else as-is, lowercase.
export type ToolName = "shell" | "edit" | "write" | "read" | "subagent" | (string & {})

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

// Trusted model data the adapter read from the host at this call (never from tool input).
export interface AgentModelInfo {
  id: string
  model: ModelRef | null
}

// Bounded result metadata for coding-evidence classification. No result text or arguments.
export interface ToolResultInfo {
  status?: string
  success?: boolean
  name?: string
  path?: string
  startLine?: number
  numLines?: number
  totalLines?: number
  offset?: number
  plainText?: boolean
  truncated?: boolean
  hasContent?: boolean
}

export interface HarnessEvent {
  v: 1
  event: EventName
  tool: HostTool
  session: string
  parentSession?: string | null
  agentId?: string
  agentType?: string
  model?: string
  cwd: string
  time: number // Unix ms
  toolName?: ToolName
  // Normalized input. shell: { command, cwd? }. edit/write/read: { path, content? }.
  // subagent: { prompt, model?, agent? }. Other tools: the raw input.
  input?: Record<string, unknown>
  output?: string // tool.after only
  failed?: boolean // tool.after only
  callId?: string // host tool call id, when supplied
  // Original host tool name and arguments for exact one-time override binding. Never journaled raw.
  rawTool?: string
  rawInput?: Record<string, unknown>
  invalidApproval?: boolean
  inferredCwd?: boolean // process.cwd() is not evidence of the caller's directory
  overrideFailed?: boolean // cancellation or error in the host result
  answerCopies?: string[] // corroborating host answers, never journaled
  answerTexts?: string[] // visible answer text must agree with structured answers
  agentModels?: AgentModelInfo[] // trusted adapter lookup (OpenCode agent.list)
  resultInfo?: ToolResultInfo // tool.after only: bounded metadata from the host result shape
  prompt?: string // prompt only
  reply?: string // stop only: the last assistant message
  visibleText?: string // stop only: all visible assistant text in the current user turn, when the host supplies it
  buffered?: boolean // stop only: host holds the reply before display, so a format send-back can still change it
  stopActive?: boolean // stop only: the tool already sent the agent back this turn
  source?: string // session.start only: "startup", "resume", "clear" or "compact"
}

export type AgentFields = Pick<HarnessEvent, "agentId" | "agentType">

export type Outcome = "allow" | "deny" | "modify" | "ask"

export interface Decision {
  outcome: Outcome
  message?: string // shown to the agent on deny, ask and stop send-back
  input?: Record<string, unknown> // modify on tool.before: the replacement input
  context?: string // modify on tool.after, prompt or session.start: text added for the agent
  ruleId?: string
}

export const ALLOW: Decision = { outcome: "allow" }

// What every policy module exports. A policy returns null when it has nothing to say.
export type Policy = (ev: HarnessEvent) => Decision | null | Promise<Decision | null>
