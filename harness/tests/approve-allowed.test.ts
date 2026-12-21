// approve_command must not ask Alex for a gh command the shell guard already allows (live 2026-12-02: gh pr create).
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { approveCommand } from "../src/worktree/command.ts"

let dir: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-approve-allowed-"))
  process.env.HARNESS_STATE_DIR = dir
  db = openLedger()
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

test("approve_command refuses gh commands the shell allows, and still gates a merge", async () => {
  const ran: string[][] = []
  const run = (args: string[]) =>
    args[1] === "checks"
      ? { code: 0, stdout: JSON.stringify([{ name: "ci", state: "SUCCESS", bucket: "pass" }]), stderr: "" }
      : args[1] === "view"
        ? { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main" }), stderr: "" }
        : (ran.push(args), { code: 0, stdout: "", stderr: "" })
  const create = await approveCommand(undefined, db, { session: "s1", command: "gh pr create -R a/b --base main --head x --title t --body-file /tmp/f" }, run as never)
  expect(create.ok).toBe(false)
  expect(create.message).toStartWith("Not needed")
  expect(create.needs_question).toBeUndefined()

  const merge = await approveCommand(undefined, db, { session: "s1", command: "gh pr merge 12 -R a/b --squash" }, run as never)
  expect(merge.message).not.toStartWith("Not needed")
  expect(ran).toEqual([])
})
