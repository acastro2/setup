// Regression guard: the `coding` reminder was silenced by a load that never happened (a call that only started or
// failed, another skill, part of the file) and by another actor's load. Events have the shapes the two clients send.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fromClaude, fromOpenCode } from "../src/adapters/normalize.ts"
import { closeCore, decide } from "../src/core.ts"

const REMINDER = "load the `coding` skill"
const LINES = Array.from({ length: 60 }, (_, i) => `rule ${i + 1}`)

const realHome = process.env.HOME
let dir: string
let skillFile: string // the installed coding/SKILL.md, under a throwaway HOME

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-coding-evidence-"))
  process.env.HOME = join(dir, "home")
  process.env.HARNESS_STATE_DIR = join(dir, "state")
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
  const skillDir = join(dir, "home", ".agents", "skills", "coding")
  mkdirSync(skillDir, { recursive: true })
  skillFile = join(skillDir, "SKILL.md")
  writeFileSync(skillFile, LINES.join("\n"))
  closeCore()
})

afterEach(() => {
  closeCore()
  if (realHome === undefined) delete process.env.HOME
  else process.env.HOME = realHome
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_JUDGE
  rmSync(dir, { recursive: true, force: true })
})

// ---- OpenCode 2.7: execute.before, then execute.after with status and result ----

const ocSend = (name: "tool.before" | "tool.after" | "session.start", data: Record<string, unknown>) =>
  decide(fromOpenCode(name, { sessionID: "s_oc", cwd: dir, ...data }))

async function oc(tool: string, input: Record<string, unknown>, end: Record<string, unknown> | null) {
  await ocSend("tool.before", { tool, input })
  if (end) await ocSend("tool.after", { tool, input, ...end })
}

const ocFailed = { status: "error", error: { type: "tool.execution", message: "failed" } }

const ocSkillOk = () => ({
  status: "completed",
  result: { output: { directory: dir, content: "skill" }, metadata: { name: "coding", directory: dir } },
})

// Lines `first` to `last` of the skill file. `next` is absent when the page reaches the end of the file.
const ocPage = (first: number, last: number) => ({
  status: "completed",
  result: {
    output: {
      type: "text",
      offset: first,
      content: LINES.slice(first - 1, last).join("\n"),
      ...(last < LINES.length ? { next: last + 1 } : {}),
    },
    metadata: { truncated: last < LINES.length },
  },
})

async function ocEdit(): Promise<string> {
  const input = { path: join(dir, "work", "a.ts") }
  await ocSend("tool.before", { tool: "edit", input })
  const d = await ocSend("tool.after", { tool: "edit", input, status: "completed", result: { output: "ok" } })
  expect(d.outcome).toBe("allow")
  return d.context ?? ""
}

// ---- Claude Code: PreToolUse, then PostToolUse. A failed call gets no PostToolUse. ----

// `agent` is the subagent id: subagent hooks carry the parent's session_id plus agent_id.
const clHook = (name: "tool.before" | "tool.after", agent: string | null, fields: Record<string, unknown>) =>
  decide(
    fromClaude(name, {
      session_id: "s_cl",
      cwd: dir,
      ...(agent ? { agent_id: agent, agent_type: "general-purpose" } : {}),
      ...fields,
    }),
  )

async function cl(agent: string | null, tool: string, input: Record<string, unknown>, response?: unknown) {
  await clHook("tool.before", agent, { tool_name: tool, tool_input: input })
  if (response !== undefined)
    await clHook("tool.after", agent, { tool_name: tool, tool_input: input, tool_response: response })
}

const clSkillOk = { success: true, commandName: "coding" }

const clText = (numLines: number) => ({
  type: "text",
  file: {
    filePath: skillFile,
    content: LINES.slice(0, numLines).join("\n"),
    numLines,
    startLine: 1,
    totalLines: LINES.length,
  },
})

async function clEdit(agent: string | null = null): Promise<string> {
  const d = await clHook("tool.before", agent, {
    tool_name: "Edit",
    tool_input: { file_path: join(dir, "work", "a.ts"), old_string: "a", new_string: "b" },
  })
  expect(d.outcome).toBe("allow")
  return d.context ?? ""
}

const clCompact = () => decide(fromClaude("session.start", { session_id: "s_cl", cwd: dir, source: "compact" }))

// ---- A completed load counts ----

const ocCompact = () => ocSend("session.start", { source: "compact" })
const ocCall = { id: "call_1", tool: "skill", input: { id: "coding" } }

test.each([
  [
    "OpenCode starts and finishes a skill call after a compaction",
    async () => {
      await ocCompact()
      await ocSend("tool.before", ocCall)
      await ocSend("tool.after", { ...ocCall, ...ocSkillOk() })
    },
    ocEdit,
  ],
  ["OpenCode reads the whole installed file", () => oc("read", { path: skillFile }, ocPage(1, 60)), ocEdit],
  ["Claude invokes the coding skill", () => cl(null, "Skill", { skill: "coding" }, clSkillOk), clEdit],
  ["Claude reads the whole installed file", () => cl(null, "Read", { file_path: skillFile }, clText(60)), clEdit],
])("Given %s, when that actor edits code, then no reminder is sent", async (_, load, edit) => {
  await load()

  expect(await edit()).not.toContain(REMINDER)
})

// ---- Anything less does not ----

const notALoad: [string, () => Promise<unknown>, () => Promise<string>][] = [
  ["an OpenCode skill call that only started", () => oc("skill", { id: "coding" }, null), ocEdit],
  ["a failed OpenCode skill call", () => oc("skill", { id: "coding" }, ocFailed), ocEdit],
  [
    "a skill call that started before a compaction and finished after it",
    async () => {
      await ocSend("tool.before", ocCall)
      await ocCompact()
      await ocSend("tool.after", { ...ocCall, ...ocSkillOk() })
    },
    ocEdit,
  ],
  ["another skill whose id contains coding", () => oc("skill", { id: "vscode-coding-standards" }, ocSkillOk()), ocEdit],
  ["the first page of the file", () => oc("read", { path: skillFile, limit: 20 }, ocPage(1, 20)), ocEdit],
  ["the last page of the file", () => oc("read", { path: skillFile, offset: 41 }, ocPage(41, 60)), ocEdit],
  ["a failed read of the file", () => oc("read", { path: skillFile }, ocFailed), ocEdit],
  ["a read of another file, coding/SKILL.md.bak", () => oc("read", { path: `${skillFile}.bak` }, ocPage(1, 60)), ocEdit],
  ["a Claude skill call that only started (or failed)", () => cl(null, "Skill", { skill: "coding" }), clEdit],
  [
    "a Claude skill call that only names coding in its arguments",
    () => cl(null, "Skill", { skill: "writing", args: "coding" }, { success: true, commandName: "writing" }),
    clEdit,
  ],
  ["a Claude partial read", () => cl(null, "Read", { file_path: skillFile, limit: 20 }, clText(20)), clEdit],
  [
    "a Claude read whose answer does not show the lines read",
    () => cl(null, "Read", { file_path: skillFile }, { type: "file_unchanged", file: { filePath: skillFile } }),
    clEdit,
  ],
]

test.each(notALoad)("Given only %s, when code is edited, then the reminder is sent", async (_, attempt, edit) => {
  await attempt()

  expect(await edit()).toContain(REMINDER)
})

// ---- One actor's load is its own ----

test("Given two Claude subagents start loading and only one finishes, when each actor edits, then only that one is not reminded, until a compaction", async () => {
  await cl("sub_a", "Skill", { skill: "coding" })
  await cl("sub_b", "Skill", { skill: "coding" })
  await clHook("tool.after", "sub_b", { tool_name: "Skill", tool_input: { skill: "coding" }, tool_response: clSkillOk })

  expect(await clEdit("sub_b")).not.toContain(REMINDER)
  expect(await clEdit("sub_a")).toContain(REMINDER)
  // The reminder that sub_a got does not use up the root's.
  expect(await clEdit()).toContain(REMINDER)

  await clCompact()

  expect(await clEdit("sub_b")).toContain(REMINDER)
})
