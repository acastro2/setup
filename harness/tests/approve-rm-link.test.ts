// Spec-first tests for approve_command `rm <abs-path>`: it runs with no tap ONLY for a dangling symlink under $HOME; every other rm is refused and deletes nothing.
// Source of every expected value: the objective's rules (Alex 2026-12-13), not the code. Real files and symlinks in temp dirs; only the Server seam is faked.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import type { judge } from "../src/judgment.ts"
import { openLedger } from "../src/ledger/db.ts"
import { seed } from "../src/ledger/registry.ts"
import { approveCommand } from "../src/worktree/command.ts"
import { spawnGit } from "../src/worktree/merge.ts"

let dir: string
let home: string
let outside: string
let db: Database
let savedHome: string | undefined

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-rm-link-"))
  home = join(dir, "home")
  outside = join(dir, "outside")
  mkdirSync(home)
  mkdirSync(outside)
  savedHome = process.env.HOME
  process.env.HOME = home
  process.env.HARNESS_STATE_DIR = join(dir, "state")
  delete process.env.HARNESS_DISABLE
  db = openLedger()
  seed(db)
})

afterEach(() => {
  db.close()
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_DISABLE
  rmSync(dir, { recursive: true, force: true })
})

function makeQuestionServer(): Server {
  return {
    getClientVersion: () => ({ name: "opencode", version: "1.0.0" }),
    getClientCapabilities: () => ({}),
  } as unknown as Server
}

const noJudge: typeof judge = async () => ({ matters: { value: 0.1, source: "jev" } })
const noGh = () => ({ code: 1, stdout: "", stderr: "" })

async function rm(command: string) {
  return approveCommand(makeQuestionServer(), db, { session: "s1", command }, noGh, spawnGit, noJudge)
}

// lstat sees the link itself, so a dangling link still counts as present.
function present(p: string): boolean {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

function expectRefused(out: Awaited<ReturnType<typeof rm>>) {
  expect(out.ok).toBe(false)
  expect(out.message.startsWith("Refused")).toBe(true)
}

test("Given a dangling symlink under $HOME, when rm <abs> is approved, then it runs on the first call with no question and the link is gone", async () => {
  const target = join(home, "gone-target")
  const link = join(home, "dangling")
  symlinkSync(target, link)
  expect(present(link)).toBe(true)
  expect(existsSync(target)).toBe(false)

  const out = await rm(`rm ${link}`)

  expect(out.ok).toBe(true)
  expect(out.needs_question).toBeFalsy()
  expect(out.questions).toBeUndefined()
  expect(present(link)).toBe(false)
  expect(present(target)).toBe(false)
})

test("Given a regular file under $HOME, when rm <abs> is approved, then it is refused and the file stays", async () => {
  const file = join(home, "plain.txt")
  writeFileSync(file, "keep\n")

  expectRefused(await rm(`rm ${file}`))

  expect(present(file)).toBe(true)
})

test("Given a live symlink under $HOME, when rm <abs> is approved, then it is refused and both link and target stay", async () => {
  const target = join(home, "real.txt")
  const link = join(home, "live")
  writeFileSync(target, "keep\n")
  symlinkSync(target, link)

  expectRefused(await rm(`rm ${link}`))

  expect(present(link)).toBe(true)
  expect(existsSync(target)).toBe(true)
})

test("Given a directory under $HOME, when rm <abs> is approved, then it is refused and the directory stays", async () => {
  const d = join(home, "adir")
  mkdirSync(d)

  expectRefused(await rm(`rm ${d}`))

  expect(present(d)).toBe(true)
})

test("Given a dangling symlink outside $HOME, when rm <abs> is approved, then it is refused and the link stays", async () => {
  const link = join(outside, "dangling")
  symlinkSync(join(outside, "gone-target"), link)

  expectRefused(await rm(`rm ${link}`))

  expect(present(link)).toBe(true)
})

test("Given a relative path to a dangling link, when rm is approved, then it is refused and the link stays", async () => {
  const link = join(home, "dangling")
  symlinkSync(join(home, "gone-target"), link)
  const prevCwd = process.cwd()
  process.chdir(home)
  try {
    expectRefused(await rm("rm dangling"))
  } finally {
    process.chdir(prevCwd)
  }

  expect(present(link)).toBe(true)
})

test("Given a dangling link under $HOME, when rm carries a flag (-f or -rf), then it is refused and the link stays", async () => {
  const link = join(home, "dangling")
  symlinkSync(join(home, "gone-target"), link)

  expectRefused(await rm(`rm -f ${link}`))
  expect(present(link)).toBe(true)
  expectRefused(await rm(`rm -rf ${link}`))
  expect(present(link)).toBe(true)
})

test("Given two dangling links under $HOME, when rm names both paths, then it is refused and both stay", async () => {
  const a = join(home, "dangling-a")
  const b = join(home, "dangling-b")
  symlinkSync(join(home, "gone-a"), a)
  symlinkSync(join(home, "gone-b"), b)

  expectRefused(await rm(`rm ${a} ${b}`))

  expect(present(a)).toBe(true)
  expect(present(b)).toBe(true)
})

test("Given a path with .. segments that resolves to a dangling link under $HOME, when rm <abs> is approved, then it is refused and the link stays", async () => {
  mkdirSync(join(home, "sub"))
  const link = join(home, "dangling")
  symlinkSync(join(home, "gone-target"), link)

  expectRefused(await rm(`rm ${home}/sub/../dangling`))

  expect(present(link)).toBe(true)
})

test("Given a path that does not exist, when rm <abs> is approved, then it is refused", async () => {
  expectRefused(await rm(`rm ${join(home, "nothing-here")}`))
})
