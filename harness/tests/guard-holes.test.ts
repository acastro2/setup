import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fromClaude } from "../src/adapters/normalize.ts"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { seed, setMode } from "../src/ledger/registry.ts"

let dir: string
let db: Database
let prevStateDir: string | undefined
let prevDisable: string | undefined

beforeEach(() => {
  prevStateDir = process.env.HARNESS_STATE_DIR
  prevDisable = process.env.HARNESS_DISABLE
  dir = mkdtempSync(join(existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir(), "harness-holes-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  db = openLedger()
  seed(db)
})

afterEach(() => {
  closeCore()
  db.close()
  if (prevStateDir === undefined) delete process.env.HARNESS_STATE_DIR
  else process.env.HARNESS_STATE_DIR = prevStateDir
  if (prevDisable === undefined) delete process.env.HARNESS_DISABLE
  else process.env.HARNESS_DISABLE = prevDisable
  rmSync(dir, { recursive: true, force: true })
})

test("advise-mode shell rule does not hide a later enforced rule", async () => {
  setMode(db, "harness-self", "advise")
  setMode(db, "recursive-delete", "enforce")

  const blocked = await decide({
    v: 1,
    event: "tool.before",
    tool: "opencode",
    session: "s-holes",
    cwd: "/tmp",
    time: Date.now(),
    toolName: "shell",
    input: { command: "sudo rm -rf /home/u/Developer/repos", cwd: "/tmp" },
  })
  expect(blocked.outcome).toBe("deny")
  expect(blocked.ruleId).toBe("recursive-delete")

  const advised = await decide({
    v: 1,
    event: "tool.before",
    tool: "opencode",
    session: "s-holes",
    cwd: "/tmp",
    time: Date.now(),
    toolName: "shell",
    input: { command: "sudo ls", cwd: "/tmp" },
  })
  expect(advised.outcome).toBe("allow")
  expect(advised.ruleId).toBe("harness-self")
})

test("page-port denies webfetch to the harness page port", async () => {
  const blocked = await decide(
    fromClaude("tool.before", {
      session_id: "s-holes",
      cwd: "/tmp",
      tool_name: "WebFetch",
      tool_input: { url: "http://127.0.0.1:4317/api/status", prompt: "read status" },
    }),
  )
  expect(blocked.outcome).toBe("deny")
  expect(blocked.ruleId).toBe("page-port")

  const safe = await decide(
    fromClaude("tool.before", {
      session_id: "s-holes",
      cwd: "/tmp",
      tool_name: "WebFetch",
      tool_input: { url: "https://example.com", prompt: "read docs" },
    }),
  )
  expect(safe.outcome).toBe("allow")
})
