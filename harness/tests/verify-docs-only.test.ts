// Rule (Alex, 2026-12-14): a docs-only diff does not skip the acceptance commands. On that day a commit went green
// as "docs only" while its `grep -q 'Status: blocked'` acceptance would have failed, and a wrong doc merged to main.
// With commands given, verify runs them on a docs-only diff. With none, the docs-only shortcut may stay green.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { verify } from "../src/proof/verify.ts"

let dir: string
let repo: string
let db: Database

function g(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`)
  return p.stdout.toString().trim()
}

function commit(files: Record<string, string>, msg = "c"): string {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, f)), { recursive: true })
    writeFileSync(join(repo, f), text)
  }
  g(repo, "add", "-A")
  g(repo, "commit", "-q", "-m", msg)
  return g(repo, "rev-parse", "HEAD")
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-docsonly-")))
  process.env.HARNESS_STATE_DIR = join(dir, "state")
  db = openLedger()
  repo = join(dir, "repo")
  mkdirSync(repo)
  g(repo, "init", "-q", "-b", "main")
  g(repo, "config", "user.name", "t")
  g(repo, "config", "user.email", "t@t")
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

describe("verify runs the acceptance commands on a docs-only diff", () => {
  test("R1: given a docs-only diff and an acceptance grep that misses, when verify runs, then the verdict is not green and the failing rerun is recorded", async () => {
    const base = commit({ "code.txt": "x" })
    commit({ "docs/plan.md": "Status: done\n" }, "docs only")
    const cmd = "grep -q 'Status: blocked' docs/plan.md"
    const b = await verify(db, { session: "s1", cwd: repo, commands: [cmd], baseSha: base })
    expect(b.verdict).not.toBe("green")
    const rerun = b.verified.reruns.find((r) => r.command === cmd)
    expect(rerun).toBeDefined()
    expect(rerun!.exit).not.toBe(0)
  })

  test("R2: given a docs-only diff and an acceptance grep that hits, when verify runs, then the verdict is green and the command is in reruns", async () => {
    const base = commit({ "code.txt": "x" })
    commit({ "docs/plan.md": "Status: done\n" }, "docs only")
    const cmd = "grep -q 'Status: done' docs/plan.md"
    const b = await verify(db, { session: "s1", cwd: repo, commands: [cmd], baseSha: base })
    expect(b.verdict).toBe("green")
    expect(b.verified.reruns.map((r) => [r.command, r.exit])).toEqual([[cmd, 0]])
  })
})
