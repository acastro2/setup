// A verifier spawn keeps the exact tree it will judge, so a later report can say what was verified.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"

const S = "s_root"
let dir: string
let repo: string // the main checkout: where the root session runs
let wt: string // the linked worktree the verifier is sent to judge
let db: Database

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

const write = (path: string, text: string) => writeFileSync(join(wt, path), text)

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = realpathSync(mkdtempSync(join("/tmp/opencode", "harness-snapshot-")))
  process.env.HARNESS_STATE_DIR = join(dir, "state")
  process.env.HARNESS_OPENCODE_DB = join(dir, "missing-opencode.db")
  process.env.HARNESS_JUDGE = "fallback"

  repo = join(dir, "repo")
  wt = join(dir, "lane")
  mkdirSync(repo)
  git(repo, "init", "-q", "-b", "main")
  writeFileSync(join(repo, ".gitignore"), "ignored.log\n")
  for (const f of ["kept.txt", "edited.txt", "staged.txt", "removed.txt"]) writeFileSync(join(repo, f), "committed\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "base")
  git(repo, "worktree", "add", "-q", "-b", "lane", wt)

  write("edited.txt", "edited, not staged\n")
  write("staged.txt", "staged\n")
  git(wt, "add", "staged.txt")
  rmSync(join(wt, "removed.txt"))
  mkdirSync(join(wt, "new"))
  write("new/untracked.txt", "untracked\n")
  write("ignored.log", "secret noise\n")

  db = openLedger()
})

afterEach(() => {
  db.close()
  closeCore()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_OPENCODE_DB
  delete process.env.HARNESS_JUDGE
  rmSync(dir, { recursive: true, force: true })
})

const spawnVerifier = (worktreeLine: string) =>
  decide({
    v: 1,
    event: "tool.before",
    tool: "opencode",
    session: S,
    cwd: repo,
    time: Date.now(),
    toolName: "subagent",
    input: {
      agent: "verifier",
      model: "cursor/claude-sonnet-5-5#Medium",
      description: "Verify lane",
      prompt: `VERIFY ONLY, do not implement.\nOBJECTIVE: check the change\n${worktreeLine}\nAC-1: it works\nACCEPTANCE: true`,
    },
  })

const spawns = (): any[] =>
  (db.query("select data_json from journal where event = 'verifier.spawned' order by seq").all() as any[]).map((r) =>
    JSON.parse(r.data_json),
  )

// Every file of a commit with its content.
const tree = (commit: string): Record<string, string> =>
  Object.fromEntries(
    git(wt, "ls-tree", "-r", "--name-only", commit)
      .split("\n")
      .map((f) => [f, git(wt, "show", `${commit}:${f}`)]),
  )

const keptByHarnessRef = (commit: string) => git(wt, "for-each-ref", "--contains", commit, "refs/harness/") !== ""

// What the spawn must leave alone: HEAD, branches, index, status and file contents.
const repoState = () => ({
  head: git(wt, "rev-parse", "HEAD"),
  branch: git(wt, "symbolic-ref", "HEAD"),
  branches: git(repo, "for-each-ref", "refs/heads"),
  index: git(wt, "ls-files", "--stage"),
  status: git(wt, "status", "--porcelain", "--untracked-files=all", "--ignored"),
  files: ["kept.txt", "edited.txt", "staged.txt", "removed.txt", "new/untracked.txt", "ignored.log"].map((f) =>
    existsSync(join(wt, f)) ? readFileSync(join(wt, f), "utf8") : null,
  ),
})

test("Given uncommitted and untracked work, When a verifier spawns, Then a kept snapshot holds that tree and the repo is unchanged", async () => {
  const before = repoState()

  expect((await spawnVerifier(`WORKTREE: ${wt} (branch lane)`)).outcome).toBe("allow")

  const [data] = spawns()
  expect(data.snapshot).toMatch(/^[0-9a-f]{40,64}$/)
  expect(data.head).toBe(before.head)
  expect(realpathSync(data.worktree)).toBe(wt)
  expect(git(wt, "cat-file", "-t", data.snapshot)).toBe("commit")
  expect(tree(data.snapshot)).toEqual({
    ".gitignore": "ignored.log",
    "edited.txt": "edited, not staged",
    "kept.txt": "committed",
    "new/untracked.txt": "untracked",
    "staged.txt": "staged",
  })
  expect(keptByHarnessRef(data.snapshot)).toBe(true)
  expect(repoState()).toEqual(before)
})

test("Given a second round after a fix, When the verifier spawns again, Then both judged trees stay kept", async () => {
  await spawnVerifier(`WORKTREE: ${wt}`)
  write("edited.txt", "fixed after the first verdict\n")
  await spawnVerifier(`WORKTREE: ${wt}`)

  const [first, second] = spawns()
  expect(second.snapshot).toMatch(/^[0-9a-f]{40,64}$/)
  expect(tree(first.snapshot)["edited.txt"]).toBe("edited, not staged")
  expect(tree(second.snapshot)["edited.txt"]).toBe("fixed after the first verdict")
  expect(keptByHarnessRef(first.snapshot)).toBe(true)
  expect(keptByHarnessRef(second.snapshot)).toBe(true)
})

test("Given a folder that is not a git repo, When a verifier spawns, Then it is allowed and recorded without a snapshot", async () => {
  const plain = join(dir, "notes")
  mkdirSync(plain)

  expect((await spawnVerifier(`WORKTREE: ${plain} (not a git repo)`)).outcome).toBe("allow")
  expect((await spawnVerifier(`WORKTREE: ${wt}`)).outcome).toBe("allow")

  const [outside, inside] = spawns()
  expect(outside.agent).toBe("verifier")
  expect(outside.snapshot).toBeUndefined()
  expect(inside.snapshot).toMatch(/^[0-9a-f]{40,64}$/)
})
