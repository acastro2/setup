import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fromClaude, fromOpenCode } from "../src/adapters/normalize.ts"
import { closeCore, decide } from "../src/core.ts"
import { checkShell } from "../src/shell/rules.ts"
import type { HarnessEvent } from "../src/types.ts"

const LONG_WAIT_MSG =
  "Drive, don't wait: do not block more than 60 s. Run it in the background (shell background: true) and do other work, check back with one short read, or prove it a faster way (a direct API call, one targeted check). If it is slow by nature, fix what makes it slow."

let dir: string
let prevStateDir: string | undefined
let prevDisable: string | undefined

beforeEach(() => {
  prevStateDir = process.env.HARNESS_STATE_DIR
  prevDisable = process.env.HARNESS_DISABLE
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-long-wait-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
})

afterEach(() => {
  closeCore()
  if (prevStateDir === undefined) delete process.env.HARNESS_STATE_DIR
  else process.env.HARNESS_STATE_DIR = prevStateDir
  if (prevDisable === undefined) delete process.env.HARNESS_DISABLE
  else process.env.HARNESS_DISABLE = prevDisable
  rmSync(dir, { recursive: true, force: true })
})

const shellEv = (input: Record<string, unknown>): HarnessEvent => ({
  v: 1,
  event: "tool.before",
  tool: "opencode",
  session: "s-lw",
  cwd: "/tmp/opencode",
  time: Date.now(),
  toolName: "shell",
  input: { cwd: "/tmp/opencode", ...input },
})

test("long-wait reads the command, not the tool timeout (a cap), and allows background runs", async () => {
  // Replay 2026-12-04: 1024 of 1500 real calls set timeout 300000 on 1-second commands, so a timeout is no wait.
  const capOnly = await decide(shellEv({ command: "echo hi", timeout: 120_000 }))
  expect(capOnly.outcome).toBe("allow")

  const denied = await decide(shellEv({ command: "sleep 120" }))
  expect(denied.outcome).toBe("deny")
  expect(denied.ruleId).toBe("long-wait")
  expect(denied.message).toBe(LONG_WAIT_MSG)

  expect((await decide(shellEv({ command: "sleep 120", background: true }))).outcome).toBe("allow")
  expect((await decide(shellEv({ command: "sleep 120", run_in_background: true }))).outcome).toBe("allow")
})

test("long-wait respects background through fromOpenCode and fromClaude, and denies a foreground long sleep", async () => {
  const oc = (input: Record<string, unknown>) =>
    decide(fromOpenCode("tool.before", { sessionID: "s-oc", cwd: "/tmp/opencode", tool: "shell", input }))
  const cl = (tool_input: Record<string, unknown>) =>
    decide(fromClaude("tool.before", { session_id: "s-cl", cwd: "/tmp/opencode", tool_name: "Bash", tool_input }))

  expect((await oc({ command: "sleep 120", background: true })).outcome).toBe("allow")
  expect((await cl({ command: "sleep 120", run_in_background: true })).outcome).toBe("allow")
  const ocFg = await oc({ command: "sleep 120" })
  expect(ocFg.outcome).toBe("deny")
  expect(ocFg.ruleId).toBe("long-wait")
  const clFg = await cl({ command: "gh run watch 123" })
  expect(clFg.outcome).toBe("deny")
  expect(clFg.ruleId).toBe("long-wait")
  expect((await oc({ command: "bun test", timeout: 120_000 })).outcome).toBe("allow")
})

test("babysitter is denied on bounded Cursor background shell launcher while other agents remain allowed", async () => {
  const cursorBgWatch =
    "cursor_job='/tmp/j'\ncat >\"$cursor_job/command.sh\" <<'CURSOR_COMMAND_ab12'\ntimeout 1800 gh pr checks 1719 --repo o/r --watch --interval 30 --fail-fast\nCURSOR_COMMAND_ab12\ncursor_runner=$(command -v bash 2>/dev/null || true)\ncursor_own_group \"$cursor_job/launcher.log\" \"$cursor_runner\" \"$cursor_job/runner.sh\" \"$@\"\ncursor_deadline 10 start-expired\nwhile [ ! -f \"$cursor_job/ready\" ]; do sleep 0.05; done\nprintf '\\n__CURSOR_BACKGROUND_SHELL__%s:%s:%s\\n' a b c"
  const baseCtx = { cwd: "/tmp/opencode", home: "/home/test", allowRoots: ["/tmp/opencode"] }

  const denied = checkShell(cursorBgWatch, { ...baseCtx, agentType: "babysitter" })
  expect(denied?.ruleId).toBe("long-wait")
  expect(denied?.message).toContain("CallDynamicTool")
  expect(denied?.message).toContain("background: true")

  expect(checkShell(cursorBgWatch, baseCtx)).toBeNull()
  expect(checkShell(cursorBgWatch, { ...baseCtx, agentType: "general" })).toBeNull()

  const ev = fromOpenCode("tool.before", {
    sessionID: "s-bs",
    cwd: "/tmp/opencode",
    agentType: "babysitter",
    tool: "shell",
    input: { command: cursorBgWatch },
  })
  expect(ev.agentType).toBe("babysitter")
  const d = await decide(ev)
  expect(d.outcome).toBe("deny")
  expect(d.ruleId).toBe("long-wait")
  expect(d.message).toContain("CallDynamicTool")
})
