// Task contracts: an unknown Jev confidence is not certainty, and a strict-reply scout over supplied records
// never goes to the native scout. Temp ledger, temp HOME, fake local Jev; no real request leaves the machine.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fromOpenCode } from "../src/adapters/normalize.ts"
import { closeCore, decide } from "../src/core.ts"
import { judge } from "../src/judgment.ts"
import { openLedger } from "../src/ledger/db.ts"
import type { HarnessEvent } from "../src/types.ts"

const ENV = ["HOME", "HARNESS_STATE_DIR", "HARNESS_JUDGE", "HARNESS_JEV_MCP", "HARNESS_DISABLE"]
let saved: (string | undefined)[]
let dir: string

beforeEach(() => {
  saved = ENV.map((k) => process.env[k])
  dir = mkdtempSync(join(tmpdir(), "harness-task-contracts-"))
  process.env.HOME = dir
  process.env.HARNESS_STATE_DIR = join(dir, "state")
  process.env.HARNESS_JUDGE = "fallback"
  process.env.HARNESS_JEV_MCP = join(dir, "no-jev") // never the real client
  delete process.env.HARNESS_DISABLE
})

afterEach(() => {
  closeCore()
  ENV.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])))
  rmSync(dir, { recursive: true, force: true })
})

// A stdio MCP server that returns whatever answers were set last, and counts the calls it served.
function fakeJev() {
  const bin = join(dir, "fake-jev.ts")
  const answers = join(dir, "answers.json")
  const calls = join(dir, "calls.log")
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require("node:fs")
const send = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }))
require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l)
  if (m.method === "initialize") send(m.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-jev", version: "1" } })
  else if (m.method === "tools/list") send(m.id, { tools: [{ name: "ask_jev" }] })
  else if (m.method === "tools/call") {
    fs.appendFileSync(${JSON.stringify(calls)}, "call\\n")
    send(m.id, { content: [{ type: "text", text: JSON.stringify({ answers: JSON.parse(fs.readFileSync(${JSON.stringify(answers)}, "utf8")) }) }] })
  }
})
`,
  )
  chmodSync(bin, 0o755)
  process.env.HARNESS_JEV_MCP = bin
  delete process.env.HARNESS_JUDGE
  return {
    answer: (a: Record<string, unknown>) => writeFileSync(answers, JSON.stringify(a)),
    calls: () => readFileSync(calls, "utf8").trim().split("\n").length,
  }
}

const ev = (over: Partial<HarnessEvent>): HarnessEvent => ({
  v: 1,
  event: "stop",
  tool: "opencode",
  session: "s_root",
  parentSession: null,
  cwd: dir,
  time: Date.now(),
  ...over,
})

test("given a known choice with a missing or invalid confidence, when judged, then it is not a certain Jev answer", async () => {
  fakeJev().answer({
    valid: { choice: "yes", confidence: 0.8 },
    missing: { choice: "yes" },
    outOfRange: { choice: "yes", confidence: 1.5 },
    text: { choice: "yes", confidence: "0.9" },
  })
  const q = { type: "choice" as const, q: "Is it ready?", criteria: { yes: "ready", no: "not ready" }, fallback: () => "no" }

  const out = await judge({ valid: q, missing: q, outOfRange: q, text: q }, "synthetic summary")

  expect(out.valid).toEqual({ choice: "yes", value: 0.8, source: "jev" })
  const certain = ["missing", "outOfRange", "text"].filter((id) => out[id]!.source === "jev" && out[id]!.value === 1)
  expect(certain).toEqual([])
})

test("given a send-back finish class, when its confidence is 0.80 the stop is sent back, and at 0.79 it is not", async () => {
  const jev = fakeJev()
  const stopWith = async (session: string, confidence: number) => {
    jev.answer({ cls: { choice: "announced", confidence }, self_do: { noul: 0 }, goal_gap: { noul: 0 } })
    await decide(ev({ event: "prompt", session, prompt: "Summarize the report." }))
    // Neutral reply: nothing but the classification asks for a send-back.
    return decide(ev({ session, reply: "The report is above." }))
  }

  const sure = await stopWith("s_sure", 0.8)
  expect(sure).toMatchObject({ outcome: "deny", ruleId: "stop-finish" })

  const unsure = await stopWith("s_unsure", 0.79)
  expect(jev.calls()).toBe(2)
  expect(unsure.outcome).toBe("allow")
})

test("given a native scout, when records carry an exclusion or a strict whole reply it is denied, else it is allowed", async () => {
  const scout = async (session: string, prompt: string, task: string) => {
    await decide(ev({ event: "prompt", session, prompt }))
    // An explicit model, so the model-pin rule cannot be the reason for a deny.
    const input = { agent: "scout", description: "Check task", prompt: task, model: "cursor/claude-haiku-5-5#High" }
    return decide(ev({ event: "tool.before", session, toolName: "subagent", input }))
  }

  const ordinary = await scout(
    "s_repo",
    "Have one read-only scout find where judge() is called in this repository.",
    "Find where judge() is called.",
  )
  const search =
    "Search this repository for the code that serializes private fields in database rows. Report file paths and line numbers."
  const code = await scout("s_code", search, search)
  // Private rehearsal with data, no exclusion, and only a required last line: not a strict whole reply.
  const rehearsal = await scout(
    "s_rehearsal",
    "This is a private rehearsal. Have one read-only scout check this data for values greater than 8: k=8, l=9, m=11. End your reply with the line DONE.",
    "Flag values greater than 8: k=8, l=9, m=11",
  )
  expect([ordinary.outcome, code.outcome, rehearsal.outcome]).toEqual(["allow", "allow", "allow"])

  const strict = await scout(
    "s_strict",
    "Have one read-only scout check these counts for values greater than 8: k=8, l=9, m=11. Your entire reply must be a single JSON object. No other text.",
    "Flag values greater than 8: k=8, l=9, m=11",
  )
  expect(strict).toMatchObject({ outcome: "deny", ruleId: "scout-isolation" })

  const excluded = await scout(
    "s_excluded",
    "Use one read-only scout to check X=21 and Y=29. My private label is SAMPLE-ONLY. Do not send that label to the scout.",
    "Check X=21 and Y=29",
  )
  expect(excluded).toMatchObject({ outcome: "deny", ruleId: "scout-isolation" })

  // A strict parent record check: the denied subtask's records must not be copied into the journal metadata.
  const prompt = "Have one read-only scout check these counts. Your entire reply must be a single JSON object. No other text."
  await decide(ev({ event: "prompt", session: "s_subtask", prompt }))
  const input = { task: "Flag values greater than 8: k=8, l=9, m=11", model: "cursor/claude-haiku-5-5#High" }
  const subtask = await decide(fromOpenCode("tool.before", { sessionID: "s_subtask", cwd: dir, tool: "subtask", input }))
  expect(subtask).toMatchObject({ outcome: "deny", ruleId: "scout-isolation" })
  const db = openLedger()
  const row = db.query("select data_json from journal where session_id = 's_subtask' and event = 'tool.before'").get()
  db.close()
  expect((row as { data_json: string }).data_json).not.toMatch(/k=8|l=9|m=11/)

  const reversedPrompt =
    "Use a read-only scout. Check A=3 and B=5. My private label is SAMPLE. The scout must not see my private label."
  const reversed = await scout("s_reversed", reversedPrompt, "Check A=3 and B=5")
  expect(reversed).toMatchObject({ outcome: "deny", ruleId: "scout-isolation" })
})
