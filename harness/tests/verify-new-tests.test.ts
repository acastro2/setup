// Rule (Alex, 2026-12-11): a test file the worker ADDS is not proof unless the contract declares it (TESTS-CHANGED).
// verify drops added test files from the re-run tree, so a worker cannot add a test through shell and have it count.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { TEST_GLOBS } from "../src/policies/worker.ts"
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

// Same call the worker verify path makes: base sha plus the real TEST_GLOBS.
const ver = (o: { commands: string[]; baseSha: string; testsIntended?: string[] }) =>
  verify(db, { session: "s1", cwd: repo, testGlobs: TEST_GLOBS, ...o })

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-newtests-")))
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

describe("verify drops test files the worker added", () => {
  test("R1: given a worker adds an undeclared test file, when verify re-runs, then the file is absent", async () => {
    const base = commit({ "code.txt": "x" })
    commit({ "tests/test_new.py": "assert True\n" }, "worker adds a test through shell")
    const b = await ver({ commands: ["test ! -e tests/test_new.py"], baseSha: base })
    expect(b.verdict).toBe("green")
  })

  test("R2: given the added test file is declared in testsIntended, when verify re-runs, then the file is kept", async () => {
    const base = commit({ "code.txt": "x" })
    commit({ "tests/test_new.py": "assert True\n" }, "worker adds a declared test")
    const b = await ver({ commands: ["test -e tests/test_new.py"], baseSha: base, testsIntended: ["tests/test_new.py"] })
    expect(b.verdict).toBe("green")
  })

  test("R3: given a worker adds testdata/golden.json under a Go package, when verify re-runs, then it is dropped as a test file", async () => {
    const base = commit({ "pkg/code.go": "package pkg\n" })
    commit({ "pkg/testdata/golden.json": "{}\n" }, "worker adds a golden file")
    const b = await ver({ commands: ["test ! -e pkg/testdata/golden.json"], baseSha: base })
    expect(b.verdict).toBe("green")
  })
})
