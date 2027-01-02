// Claude Code command hook: `bun src/adapters/claude.ts <event> [--harness-id=<id>]`.
// Reads the hook JSON on stdin, asks the core, prints the Claude output shape.
import { DECIDE_TIMEOUT_MS, decideWithFallback, failureCheck, setHookBusyTimeout, withTimeout } from "../core.ts"
import type { Decision, EventName } from "../types.ts"
import { claudeToolName, fromClaude, lostJsonMembers } from "./normalize.ts"

export { DECIDE_TIMEOUT_MS, failureCheck, withTimeout }
const EVENTS: EventName[] = ["session.start", "prompt", "tool.before", "tool.after", "stop", "session.end"]

export interface HookResult {
  stdout?: string
  stderr?: string
  code: number
}

const SILENT: HookResult = { code: 0 }

function denyOutput(message: string): HookResult {
  return {
    code: 0,
    stdout: JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: message,
      },
    }),
  }
}

function contextOutput(hookEventName: string, additionalContext: string): HookResult {
  return { code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } }) }
}

/** Put a modified normalized input back into Claude's own field names, keeping the other fields. */
function toClaudeInput(tool: string | undefined, original: Record<string, any>, next: Record<string, any>) {
  const out: Record<string, any> = { ...original }
  const { path, agent, cwd, ...rest } = next
  if (tool === "shell") {
    if (next.command !== undefined) out.command = next.command
    return out
  }
  if (tool === "edit" || tool === "write" || tool === "read") {
    if (path !== undefined) out.file_path = path
    if (next.content !== undefined && "content" in original) out.content = next.content
    return out
  }
  if (tool === "subagent") {
    if (next.prompt !== undefined) out.prompt = next.prompt
    if (next.model !== undefined) out.model = next.model
    if (agent !== undefined) out.subagent_type = agent
    return out
  }
  return { ...out, ...next }
}

function toResult(name: EventName, stdin: any, d: Decision): HookResult {
  const toolName = stdin?.tool_name
  switch (name) {
    case "tool.before": {
      const reason = d.message ?? ""
      if (d.outcome === "deny") return denyOutput(reason)
      if (d.outcome === "ask") {
        return {
          code: 0,
          stdout: JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "ask",
              permissionDecisionReason: reason,
            },
          }),
        }
      }
      if (d.outcome === "modify" && d.input) {
        const canonical = claudeToolName(toolName ?? "")
        return {
          code: 0,
          stdout: JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "allow",
              updatedInput: toClaudeInput(canonical, stdin?.tool_input ?? {}, d.input),
            },
          }),
        }
      }
      // An advisory or an injection: PreToolUse additionalContext reaches the agent before the call runs.
      return d.context ? contextOutput("PreToolUse", d.context) : SILENT
    }
    case "tool.after":
      return d.context ? contextOutput("PostToolUse", d.context) : SILENT
    case "prompt":
      return d.context ? contextOutput("UserPromptSubmit", d.context) : SILENT
    case "session.start":
      return d.context ? contextOutput("SessionStart", d.context) : SILENT
    case "stop":
      return d.outcome === "deny" ? { code: 2, stderr: d.message ?? "Stopped by harness." } : SILENT
    default:
      return SILENT
  }
}

export async function handle(name: EventName, raw: string): Promise<HookResult> {
  let stdin: any = {}
  try {
    stdin = raw.trim() ? JSON.parse(raw) : {}
  } catch {
    return SILENT
  }
  try {
    const ev = fromClaude(name, stdin)
    if ((name === "tool.before" || name === "tool.after") && lostJsonMembers(raw, stdin)) {
      if (name === "tool.before") return denyOutput("harness: ambiguous tool input with duplicate JSON keys.")
      ev.invalidApproval = true
      ev.overrideFailed = true
    }
    // The compact-state rule needs to know why the session started. HarnessEvent has no field for it.
    const d = await decideWithFallback(ev)
    return toResult(name, stdin, d)
  } catch {
    return name === "tool.before"
      ? denyOutput("harness unavailable: fallback guard failed; retry after recovery.")
      : SILENT
  }
}

if (import.meta.main) {
  const name = process.argv[2] as EventName
  let result: HookResult = SILENT
  if (EVENTS.includes(name)) {
    const raw = await Bun.stdin.text().catch(() => "")
    // A locked ledger must end in a fast core failure, so guard-lite decides. Only a tool call waits that short:
    // for the other events a skipped write would silently skip a rule that fails open anyway.
    if (name === "tool.before") setHookBusyTimeout()
    result = await handle(name, raw)
  }
  if (result.stdout) process.stdout.write(result.stdout + "\n")
  if (result.stderr) process.stderr.write(result.stderr + "\n")
  // Exit explicitly: a timed-out decide may leave work pending.
  process.exit(result.code)
}
