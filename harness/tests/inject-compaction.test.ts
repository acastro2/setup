// Regression guard: a compaction drops the `coding` skill from the agent's context, so the harness must stop
// counting it as loaded and must be able to remind again. Events enter as the OpenCode plugin sends them.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fromOpenCode } from "../src/adapters/normalize.ts"
import { closeCore, decide } from "../src/core.ts"
import type { EventName } from "../src/types.ts"

const REMINDER = "load the `coding` skill"

let dir: string

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-inject-compaction-"))
  process.env.HARNESS_STATE_DIR = join(dir, "state")
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
  closeCore()
})

afterEach(() => {
  closeCore()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_JUDGE
  rmSync(dir, { recursive: true, force: true })
})

const send = (name: EventName, data: Record<string, unknown>) =>
  decide(fromOpenCode(name, { sessionID: "s_root", cwd: dir, ...data }))

// One OpenCode tool call. The reminder, when there is one, rides on tool.after.
async function call(tool: string, input: Record<string, unknown>): Promise<string> {
  expect((await send("tool.before", { tool, input })).outcome).not.toBe("deny")
  const after = await send("tool.after", { tool, input, status: "completed", result: { output: "ok" } })
  return after.context ?? ""
}

const loadCoding = () => call("skill", { id: "coding" })
const editCode = () => call("edit", { filePath: join(dir, "work", "a.ts") })
// What the plugin sends when a compaction ends.
const compact = () => send("session.start", { source: "compact" })

test("Given coding loaded in a session with no state to restore, when it compacts and code is edited, then the coding reminder is sent", async () => {
  await loadCoding()
  await compact()

  expect(await editCode()).toContain(REMINDER)
})

test("Given the reminder already fired, when the session compacts and code is edited twice, then it fires once more and only once", async () => {
  expect(await editCode()).toContain(REMINDER)
  expect(await editCode()).not.toContain(REMINDER)

  await compact()

  expect(await editCode()).toContain(REMINDER)
  expect(await editCode()).not.toContain(REMINDER)
})

test("Given coding loaded and no compaction, when code is edited, then no reminder is sent", async () => {
  await loadCoding()

  expect(await editCode()).not.toContain(REMINDER)
})

test("Given a compaction, when coding is loaded again and code is edited, then no reminder is sent", async () => {
  await loadCoding()
  await compact()
  await loadCoding()

  expect(await editCode()).not.toContain(REMINDER)
})
