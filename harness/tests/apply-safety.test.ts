// Security regressions for harness_request and harness_apply:
// (a) request() never executes code from the unapproved candidate commit;
// (b) a failed apply() leaves <state>/current pointing at the previously applied tree.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { command } from "../src/ledger/authority.ts"
import { openLedger } from "../src/ledger/db.ts"
import { seed } from "../src/ledger/registry.ts"
import { apply, request } from "../src/proof/apply.ts"

const ENV_KEYS = ["HARNESS_STATE_DIR", "HARNESS_CLAUDE_SETTINGS", "HARNESS_OPENCODE_PLUGINS", "HARNESS_NO_MCP"] as const

let dir: string
let repo: string
let state: string
let db: Database
let savedEnv: Record<string, string | undefined>

function g(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd, env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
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
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-apply-safety-")))
  state = join(dir, "state")
  process.env.HARNESS_STATE_DIR = state
  process.env.HARNESS_CLAUDE_SETTINGS = join(dir, "claude", "settings.json")
  process.env.HARNESS_OPENCODE_PLUGINS = join(dir, "opencode", "plugins")
  process.env.HARNESS_NO_MCP = "1"
  db = openLedger()
  repo = join(dir, "repo")
  mkdirSync(repo)
  g(repo, "init", "-q", "-b", "main")
  g(repo, "config", "user.name", "t")
  g(repo, "config", "user.email", "t@t")
})

afterEach(() => {
  db.close()
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  rmSync(dir, { recursive: true, force: true })
})

test("request() does not execute the candidate commit's install.ts", () => {
  const marker = join(dir, "candidate-ran")
  const sha = commit({
    "harness/src/install.ts": `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(marker)}, "ran")\n`,
  })

  // No <state>/current yet: falls back to the running module's own install.ts.
  const first = request(db, { session: "s1", sha, cwd: repo })
  expect(existsSync(marker)).toBe(false)
  expect(first.review).toContain("settings.json")
  expect(first.review).not.toContain("unknown argument")

  // With <state>/current pointing at an installed copy: runs that copy's install.ts, never the candidate.
  symlinkSync(resolve(import.meta.dir, "../.."), join(state, "current"))
  const second = request(db, { session: "s1", sha, cwd: repo })
  expect(existsSync(marker)).toBe(false)
  expect(second.review).toContain("settings.json")
  expect(second.review).not.toContain("unknown argument")
})

test("apply() leaves <state>/current unchanged when candidate install.ts exits 1", () => {
  const prev = join(state, "applied", "0".repeat(40))
  mkdirSync(prev, { recursive: true })
  const cur = join(state, "current")
  symlinkSync(prev, cur)

  const sha = commit({
    "harness/src/install.ts": `console.error("install failed on purpose")\nprocess.exit(1)\n`,
  })
  const req = request(db, { session: "s1", sha, cwd: repo })
  const grantRes = command(db, {
    channel: "cli",
    session: "s1",
    isRootSession: true,
    text: `HARNESS-OK ${req.sha8} ${req.digest8}`,
  })
  expect(grantRes.kind).toBe("grant")

  const res = apply(db, { requestId: req.requestId, cwd: repo })
  expect(res.ok).toBe(false)
  if (!res.ok) expect(res.reason).toContain("install failed on purpose")
  expect(readlinkSync(cur)).toBe(prev)
})

test("apply() seeds and raises rule defaults from the applied tree's registry.ts", () => {
  seed(db)
  const sha = commit({
    "harness/src/install.ts": "process.exit(0)\n",
    "harness/src/ledger/registry.ts": [
      "export const RULES = [",
      '  { id: "turn-budget", event: "tool.before", module: "turnbudget", default_mode: "advise", ships_in: "9" },',
      '  { id: "test-applied-rule", event: "tool.before", module: "test", default_mode: "inject", ships_in: "9" },',
      "]",
      "",
    ].join("\n"),
  })

  const req = request(db, { session: "s1", sha, cwd: repo })
  const grantRes = command(db, {
    channel: "cli",
    session: "s1",
    isRootSession: true,
    text: `HARNESS-OK ${req.sha8} ${req.digest8}`,
  })
  expect(grantRes.kind).toBe("grant")

  const res = apply(db, { requestId: req.requestId, cwd: repo })
  expect(res.ok).toBe(true)

  const tb = db.query("select mode, default_mode from rules where id = 'turn-budget'").get() as {
    mode: string
    default_mode: string
  } | null
  expect(tb).toEqual({ mode: "advise", default_mode: "advise" })

  const added = db.query("select mode, default_mode from rules where id = 'test-applied-rule'").get() as {
    mode: string
    default_mode: string
  } | null
  expect(added).toEqual({ mode: "inject", default_mode: "inject" })

  const raisedRow = db.query("select data_json from journal where event = 'rules.raised'").get() as {
    data_json: string
  } | null
  expect(raisedRow).not.toBeNull()
  expect(JSON.parse(raisedRow!.data_json).rules).toContain("turn-budget")
})
