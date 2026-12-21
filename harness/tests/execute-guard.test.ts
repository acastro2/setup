// Code Mode `execute` guard: shell commands, force worktree removal, and harness page port checks via decide().
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { fromOpenCode } from "../src/adapters/normalize.ts"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { seed } from "../src/ledger/registry.ts"

let dir: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync("/tmp/opencode/harness-exec-")
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  db = openLedger()
  seed(db)
})

afterEach(() => {
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

const run = (code: string) =>
  decide(fromOpenCode("tool.before", { sessionID: "exec-guard", cwd: "/tmp", tool: "execute", input: { code } }))

describe("Code Mode execute guard", () => {
  test("automation.create shell rm -rf ~/x is denied", async () => {
    const code = `await tools.automation.create({ name: "clean", trigger: { type: "at", at: "in 1 minute" }, action: { type: "shell", command: "rm -rf ~/x" } })`
    const d = await run(code)
    expect(d.outcome).toBe("deny")
    expect(d.ruleId).toBe("recursive-delete")
  })

  test("worktree_list is allowed", async () => {
    const d = await run("return await tools.opencode.worktree_list()")
    expect(d.outcome).toBe("allow")
  })
})
