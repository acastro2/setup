// Rules for verify when the rerun environment lacks dependencies (src/proof/verify.ts, bundle.ts, gate.ts).
// Source of the rules: the verify-infra brief. 32% of real red verdicts were env-only (`vite: not found`,
// `No module named 'boto3'`, `.venv/bin/python3: not found`, `hubctl: not found`, "recorded base is not in this repo").
// Owner: the harness. Money-adjacent: a verdict decides whether code may land, so a false green and a false red both cost.
//
//   AC-1 a dependency provisioned in the worktree is reused by the rerun          -> green
//   AC-2 a real assertion failure is never "infra"                                 -> red
//   AC-3 a tool or module missing in BOTH the worktree and verify                  -> infra
//   AC-4 one real failure plus one infra failure                                   -> red
//   AC-5 an infra bundle never satisfies the gates (push to main stays blocked)
//   AC-6 a recorded base that is not in the repo falls back to the merge-base with origin's default branch
//
// Public entry points used: verify(db, opts) in src/proof/verify.ts, bundleFor(db, sha, { preferGreen }) in
// src/proof/bundle.ts, pushGate(db, { cwd, command }) in src/proof/gate.ts, openLedger() in src/ledger/db.ts.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { bundleFor } from "../src/proof/bundle.ts"
import { pushGate } from "../src/proof/gate.ts"
import { TEST_GLOBS, verify } from "../src/proof/verify.ts"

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

// An untracked, git-ignored executable: what an installed dependency looks like.
function provision(rel: string, script: string): void {
  mkdirSync(dirname(join(repo, rel)), { recursive: true })
  writeFileSync(join(repo, rel), `#!/bin/sh\n${script}\n`)
  chmodSync(join(repo, rel), 0o755)
}

const sh = (cwd: string, command: string) => Bun.spawnSync(["sh", "-c", command], { cwd, stdout: "pipe", stderr: "pipe" }).exitCode
const ver = (o: Partial<Parameters<typeof verify>[1]> & { commands: string[] }) => verify(db, { session: "s1", cwd: repo, ...o })

// Fails the same way in the worktree and in verify: nothing named this exists anywhere.
const MISSING_TOOL = "definitely-not-installed-tool-7f3a --check"
const MISSING_MODULE = "python3 -c 'import definitely_not_installed_module_7f3a'"
const REAL_FAIL = 'test "$(cat f.txt)" = expected'

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-verify-infra-")))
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

describe("verify with a rerun environment that lacks dependencies", () => {
  test("AC-1: given deps installed in the worktree, when the acceptance calls them, then verify reuses them and is green", async () => {
    commit({ ".gitignore": "node_modules/\n.venv/\n", "apps/web/package.json": "{}\n", "a.txt": "a" })
    provision("node_modules/.bin/mytool", "echo tool-ok")
    provision("apps/web/node_modules/.bin/vite", "echo vite-ok") // a monorepo package two levels down
    provision(".venv/bin/python3", "echo py-ok")
    const commands = [
      'test "$(node_modules/.bin/mytool)" = tool-ok',
      'test "$(apps/web/node_modules/.bin/vite)" = vite-ok',
      'test "$(.venv/bin/python3)" = py-ok',
    ]
    for (const c of commands) expect(sh(repo, c)).toBe(0) // it passes in the worktree itself

    const b = await ver({ commands })
    expect(b.verified.reruns.map((r) => r.exit)).toEqual([0, 0, 0])
    expect(b.verdict).toBe("green")
  })

  test("AC-2: given a command that fails an assertion, when verify reruns it, then it is red and never infra", async () => {
    commit({ "f.txt": "actual", "a.txt": "a" })
    // The second failure prints "not found" as ordinary assertion text; it is still a real failure.
    for (const cmd of [REAL_FAIL, "echo 'AssertionError: user bob not found'; exit 1"]) {
      const b = await ver({ commands: [cmd] })
      expect(b.verified.reruns[0]!.exit).toBe(1)
      expect(b.verdict).toBe("red")
    }
  })

  test("AC-3: given a tool or module missing in the worktree and in verify, when verify reruns, then the verdict is infra", async () => {
    commit({ "a.txt": "a" })
    for (const cmd of [MISSING_TOOL, MISSING_MODULE]) {
      expect(sh(repo, cmd)).not.toBe(0) // missing in the worktree too
      const b = await ver({ commands: [cmd] })
      expect(b.verified.reruns[0]!.exit).not.toBe(0)
      expect(b.verdict as string).toBe("infra")
    }
  })

  test("AC-4: given one real failure and one infra failure in the same bundle, when verify reruns, then it is red", async () => {
    commit({ "f.txt": "actual", "a.txt": "a" })
    // The infra command comes first so "first failure decides" cannot pass by luck.
    const b = await ver({ commands: [MISSING_TOOL, REAL_FAIL] })
    expect(b.verified.reruns.every((r) => r.exit !== 0)).toBe(true)
    expect(b.verdict).toBe("red")
  })

  test("AC-5: given an infra bundle for HEAD, when a push to main is checked, then it is not green and the push stays blocked", async () => {
    commit({ "a.txt": "a" })
    g(repo, "switch", "-q", "-c", "feature")
    const head = commit({ "b.txt": "b" })
    const b = await ver({ commands: [MISSING_TOOL] })
    expect(b.verdict as string).toBe("infra") // precondition: the bundle really is infra

    expect(bundleFor(db, head, { preferGreen: true })?.verdict).not.toBe("green")
    expect(pushGate(db, { cwd: repo, command: "git push origin HEAD:main" })).toMatchObject({ ruleId: "push-gate" })
  })

  test("AC-6: given a recorded base that is not in the repo, when verify runs, then it uses the merge-base with origin's default branch and is not red for that", async () => {
    const origin = join(dir, "origin.git")
    mkdirSync(origin)
    g(origin, "init", "-q", "--bare", "-b", "main")
    commit({ "a.txt": "a", "tests/check.sh": "exit 0\n" })
    g(repo, "remote", "add", "origin", origin)
    g(repo, "push", "-q", "origin", "main")
    const fork = g(repo, "rev-parse", "HEAD")
    g(repo, "switch", "-q", "-c", "feature")
    commit({ "tests/check.sh": "exit 0 # touched\n", "b.txt": "b" })

    const b = await ver({ commands: ["sh tests/check.sh && test -f b.txt"], baseSha: "d".repeat(40), testGlobs: TEST_GLOBS })
    expect(b.verdict).toBe("green")
    expect(b.did.effective_base_sha).toBe(fork)
    expect(b.did.tests_changed).toEqual(["tests/check.sh"]) // only possible against the fork point
  })
})
