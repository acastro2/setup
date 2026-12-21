import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { openLedger } from "../src/ledger/db.ts"
import { approveCommand } from "../src/worktree/command.ts"
import type { Gh } from "../src/worktree/merge.ts"

let dir: string
let db: Database

beforeEach(() => {
  const base = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir()
  dir = mkdtempSync(join(base, "harness-ghread-"))
  process.env.HARNESS_STATE_DIR = dir
  db = openLedger()
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

interface Case {
  command: string
  refused?: true
  notNeeded?: true
  contains?: string[]
  notContains?: string[]
  account?: "acastro2" | null
  postMerge?: boolean
}

test("approve_command parses gh flags regardless of order, glued -R, host prefix, =bool, combined shorts, and refuses control/bidi chars", async () => {
  const cases: Case[] = [
    {
      command: "gh pr -R acastro2/alex-skills merge 5 --admin",
      contains: ["Merge acastro2/alex-skills#5", "ADMIN BYPASS"],
      account: "acastro2",
      postMerge: true,
    },
    {
      command: "gh pr merge 5 -Racastro2/alex-skills --admin",
      contains: ["Merge acastro2/alex-skills#5", "ADMIN BYPASS"],
      account: "acastro2",
      postMerge: true,
    },
    {
      command: "gh pr merge 5 --repo=github.com/acastro2/alex-skills --admin=true",
      contains: ["Merge acastro2/alex-skills#5", "ADMIN BYPASS"],
      account: "acastro2",
      postMerge: true,
    },
    {
      command: "gh pr merge 5 -R o/r --admin=false",
      contains: ["Merge o/r#5"],
      notContains: ["ADMIN BYPASS"],
      account: null,
      postMerge: true,
    },
    {
      command: "gh pr review 5 -R o/r --approve=true",
      contains: ["APPROVE", "o/r#5"],
      account: null,
    },
    {
      command: "gh pr review 5 -ab lgtm",
      contains: ["APPROVE", "#5"],
      account: null,
    },
    {
      command: "gh pr review 5 -R o/r --approve=false",
      notNeeded: true, // not an approval: the shell allows it, so approve_command sends it back
      account: null,
    },
    {
      command: 'gh pr merge 5 -b "\x1b[31mhi"',
      refused: true,
    },
    {
      command: 'gh pr merge 5 -b "ok\x08\u202eno"',
      refused: true,
    },
  ]

  let shown: string | null = null
  const fakeServer = {
    getClientVersion: () => ({ name: "other-client", version: "1.0.0" }),
    getClientCapabilities: () => ({ elicitation: { form: {} } }),
    elicitInput: async (params: { message: string }) => {
      shown = params.message
      return { action: "accept", content: { confirm: true } }
    },
  } as unknown as Server

  for (const c of cases) {
    shown = null
    const calls: { args: string[]; token?: string }[] = []
    const views: string[][] = []
    const fakeGh: Gh = (args, env) => {
    if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "ci", state: "SUCCESS", bucket: "pass", workflow: "CI" }]), stderr: "" } // the merge CI gate reads checks first; all green
    if (args[0] === "pr" && args[1] === "view" && /mergeable|headRefOid/.test(args.join(" "))) return { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main", headRefOid: "0123456789abcdef0123456789abcdef01234567" }), stderr: "" } // approve_command preflight read (b0b0bb1): mergeable, no conflicts
      if (args[0] === "auth") return { code: 0, stdout: "tok-acastro2\n", stderr: "" }
      if (args[0] === "pr" && args[1] === "view") {
        views.push(args)
        return { code: 0, stdout: JSON.stringify({ state: "MERGED", autoMergeRequest: null }), stderr: "" }
      }
      calls.push({ args, token: env?.GH_TOKEN })
      return { code: 0, stdout: "", stderr: "" }
    }

    const out = await approveCommand(fakeServer, db, { session: "s1", command: c.command }, fakeGh)
    if (c.notNeeded) {
      expect(out.ok, c.command).toBe(false)
      expect(out.message, c.command).toStartWith("Not needed")
      expect(shown, c.command).toBeNull()
      expect(calls, c.command).toHaveLength(0)
      continue
    }
    if (c.refused) {
      expect(out.ok, c.command).toBe(false)
      expect(out.message, c.command).toStartWith("Refused:")
      expect(shown, c.command).toBeNull()
      expect(calls, c.command).toHaveLength(0)
      continue
    }

    expect(out.ok, c.command).toBe(true)
    const firstLine = shown!.split("\n").find((l) => l && !/^(?:CI|Review|Plan):/.test(l))!
    for (const s of c.contains ?? []) expect(firstLine, c.command).toContain(s)
    for (const s of c.notContains ?? []) expect(firstLine, c.command).not.toContain(s)
    if (c.account === "acastro2") {
      expect(calls.at(-1)?.token, c.command).toBe("tok-acastro2")
      expect(out.message, c.command).toContain("as acastro2")
    } else {
      expect(calls.at(-1)?.token, c.command).toBeUndefined()
    }
    if (c.postMerge) {
      expect(views, c.command).toHaveLength(1)
      expect(views[0], c.command).toContain("5")
      expect(out.state, c.command).toBe("MERGED")
    }
  }
})
