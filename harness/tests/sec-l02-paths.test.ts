// Security regression tests for lane l02-paths:
// - worktree.ts: gitWriteDirs flag/env bypass, .git exclusion, symlink & relative-path resolution
// - paths.ts: ledger-write symlink/dangling-symlink bypass, ~/.config/opencode/bin protection
// - handoff.ts: writeLive symlink overwrite protection
import { afterAll, beforeAll, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { seed } from "../src/ledger/registry.ts"
import { guardWorktree } from "../src/policies/worktree.ts"
import { checkPath } from "../src/shell/paths.ts"
import { checkShell, type ShellCtx } from "../src/shell/rules.ts"
import { writeLive } from "../src/worktree/handoff.ts"
import { workstreamUpdate, worktreeNew } from "../src/worktree/lifecycle.ts"

let root: string
let home: string
let mainRepo: string
let scratchDir: string
let scratchRepo: string
let wtDir: string
let wtGitDir: string
let stateDir: string
let scratchLink: string
let wtFileLink: string
let wtDanglingLink: string
let ledgerDirLink: string
let ledgerFileLink: string
let ledgerDanglingLink: string
let jevBinLink: string
let origScratch: string | undefined
let origState: string | undefined
let origHome: string | undefined
let origCwd: string

const run = (cmd: string[], cwd: string) => {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${r.stderr.toString()}`)
}

beforeAll(() => {
  origScratch = process.env.HARNESS_SCRATCH_ROOTS
  origState = process.env.HARNESS_STATE_DIR
  origHome = process.env.HOME
  origCwd = process.cwd()

  mkdirSync("/tmp/opencode", { recursive: true })
  root = mkdtempSync(join("/tmp/opencode", "sec-l02-paths-"))
  home = join(root, "home")
  mainRepo = join(root, "main-repo")
  scratchDir = join(root, "scratch")
  scratchRepo = join(scratchDir, "scratch-repo")
  wtDir = join(root, "wt")
  stateDir = join(home, ".local/state/harness")

  mkdirSync(mainRepo, { recursive: true })
  mkdirSync(scratchRepo, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(join(home, ".config/opencode/bin"), { recursive: true })
  mkdirSync(join(home, ".claude"), { recursive: true })
  writeFileSync(join(stateDir, "ledger.db"), "dummy-ledger")
  writeFileSync(join(home, ".config/opencode/bin/jev-mcp"), "#!/bin/sh\n")

  process.env.HARNESS_SCRATCH_ROOTS = scratchDir
  process.env.HARNESS_STATE_DIR = stateDir
  process.env.HOME = home

  run(["git", "init", "-b", "main"], mainRepo)
  run(["git", "config", "user.email", "t@t"], mainRepo)
  run(["git", "config", "user.name", "t"], mainRepo)
  writeFileSync(join(mainRepo, "a.txt"), "hello\n")
  run(["git", "add", "a.txt"], mainRepo)
  run(["git", "commit", "-m", "init"], mainRepo)
  run(["git", "worktree", "add", "-b", "feat", wtDir], mainRepo)
  wtGitDir = join(mainRepo, ".git/worktrees/wt")

  run(["git", "init", "-b", "main"], scratchRepo)
  run(["git", "config", "user.email", "t@t"], scratchRepo)
  run(["git", "config", "user.name", "t"], scratchRepo)
  writeFileSync(join(scratchRepo, "a.txt"), "scratch\n")
  run(["git", "add", "a.txt"], scratchRepo)
  run(["git", "commit", "-m", "init"], scratchRepo)

  scratchLink = join(scratchDir, "wt-link")
  symlinkSync(mainRepo, scratchLink)
  wtFileLink = join(wtDir, "link-a")
  symlinkSync(join(mainRepo, "a.txt"), wtFileLink)
  wtDanglingLink = join(wtDir, "dangling-a")
  symlinkSync(join(mainRepo, "nonexistent.txt"), wtDanglingLink)

  ledgerDirLink = join(root, "s")
  symlinkSync(stateDir, ledgerDirLink)
  ledgerFileLink = join(root, "lfile")
  symlinkSync(join(stateDir, "ledger.db"), ledgerFileLink)
  ledgerDanglingLink = join(root, "d")
  symlinkSync(join(stateDir, "new.txt"), ledgerDanglingLink)

  jevBinLink = join(root, "jev-link")
  symlinkSync(join(home, ".config/opencode/bin/jev-mcp"), jevBinLink)
})

afterAll(() => {
  process.chdir(origCwd)
  if (origScratch === undefined) delete process.env.HARNESS_SCRATCH_ROOTS
  else process.env.HARNESS_SCRATCH_ROOTS = origScratch
  if (origState === undefined) delete process.env.HARNESS_STATE_DIR
  else process.env.HARNESS_STATE_DIR = origState
  if (origHome === undefined) delete process.env.HOME
  else process.env.HOME = origHome
  rmSync(root, { recursive: true, force: true })
})

test("worktree guard: gitWriteDirs flags, .git writes, symlinks, and relative paths", () => {
  const db = openLedger(join(root, "worktree-test.db"))
  seed(db)

  const runGuard = (toolName: string, input: Record<string, unknown>, cwd: string) =>
    guardWorktree({
      db,
      turn: 1,
      ev: { event: "tool.before", tool: "opencode", session: "ses_l02", cwd, time: Date.now(), toolName, input },
    })

  const cases: Array<{
    name: string
    tool: string
    input: Record<string, unknown>
    cwd: string
    procCwd?: string
    expectDeny: boolean
  }> = [
    // Finding 1: gitWriteDirs --git-dir / --work-tree / env bypasses
    {
      name: "deny git --git-dir <main> --work-tree <main> commit (space)",
      tool: "shell",
      input: { command: `git --git-dir ${mainRepo}/.git --work-tree ${mainRepo} commit --allow-empty -m x`, cwd: scratchDir },
      cwd: scratchDir,
      expectDeny: true,
    },
    {
      name: "deny git --git-dir=<main> --work-tree=<main> commit (eq)",
      tool: "shell",
      input: { command: `git --git-dir=${mainRepo}/.git --work-tree=${mainRepo} commit --allow-empty -m x`, cwd: scratchDir },
      cwd: scratchDir,
      expectDeny: true,
    },
    {
      name: "deny GIT_DIR/GIT_WORK_TREE env git commit",
      tool: "shell",
      input: { command: `GIT_DIR=${mainRepo}/.git GIT_WORK_TREE=${mainRepo} git commit --allow-empty -m x`, cwd: scratchDir },
      cwd: scratchDir,
      expectDeny: true,
    },
    {
      name: "allow git -C <wt> commit",
      tool: "shell",
      input: { command: `git -C ${wtDir} commit --allow-empty -m ok`, cwd: scratchDir },
      cwd: scratchDir,
      expectDeny: false,
    },
    {
      name: "allow git --git-dir <wt-gitdir> --work-tree <wt> commit even from main cwd",
      tool: "shell",
      input: { command: `git --git-dir ${wtGitDir} --work-tree ${wtDir} commit --allow-empty -m ok`, cwd: mainRepo },
      cwd: mainRepo,
      expectDeny: false,
    },
    {
      name: "allow read-only git --git-dir <main> status",
      tool: "shell",
      input: { command: `git --git-dir ${mainRepo}/.git status`, cwd: scratchDir },
      cwd: scratchDir,
      expectDeny: false,
    },

    // Finding 2: main-checkout .git/* direct edits/writes
    {
      name: "deny write to <main>/.git/config",
      tool: "write",
      input: { path: join(mainRepo, ".git/config") },
      cwd: mainRepo,
      expectDeny: true,
    },
    {
      name: "deny write to <main>/.git/hooks/pre-commit",
      tool: "write",
      input: { path: join(mainRepo, ".git/hooks/pre-commit") },
      cwd: mainRepo,
      expectDeny: true,
    },
    {
      name: "deny edit to <main>/.git/HEAD",
      tool: "edit",
      input: { path: join(mainRepo, ".git/HEAD") },
      cwd: mainRepo,
      expectDeny: true,
    },
    {
      name: "allow write to linked worktree file",
      tool: "write",
      input: { path: join(wtDir, "a.txt") },
      cwd: wtDir,
      expectDeny: false,
    },
    {
      name: "allow write to scratch repo .git/config",
      tool: "write",
      input: { path: join(scratchRepo, ".git/config") },
      cwd: scratchRepo,
      expectDeny: false,
    },

    // Finding 3: scratch symlink, worktree file symlink, relative-path cwd mismatch
    {
      name: "deny edit through scratch symlink to main repo",
      tool: "edit",
      input: { path: join(scratchLink, "a.txt") },
      cwd: scratchDir,
      expectDeny: true,
    },
    {
      name: "deny git -C through scratch symlink to main repo",
      tool: "shell",
      input: { command: `git -C ${scratchLink} commit --allow-empty -m x`, cwd: scratchDir },
      cwd: scratchDir,
      expectDeny: true,
    },
    {
      name: "deny edit through worktree file symlink to main repo",
      tool: "edit",
      input: { path: wtFileLink },
      cwd: wtDir,
      expectDeny: true,
    },
    {
      name: "deny edit through worktree dangling symlink into main repo",
      tool: "edit",
      input: { path: wtDanglingLink },
      cwd: wtDir,
      expectDeny: true,
    },
    {
      name: "deny relative path edit when ev.cwd is main repo and process.cwd is scratch",
      tool: "edit",
      input: { path: "a.txt" },
      cwd: mainRepo,
      procCwd: scratchDir,
      expectDeny: true,
    },
    {
      name: "allow edit in real scratch repo",
      tool: "edit",
      input: { path: join(scratchRepo, "a.txt") },
      cwd: scratchDir,
      expectDeny: false,
    },
    {
      name: "allow relative path edit when ev.cwd is linked worktree and process.cwd is main repo",
      tool: "edit",
      input: { path: "a.txt" },
      cwd: wtDir,
      procCwd: mainRepo,
      expectDeny: false,
    },
  ]

  for (const c of cases) {
    if (c.procCwd) process.chdir(c.procCwd)
    const out = runGuard(c.tool, c.input, c.cwd)
    if (c.expectDeny) {
      expect(out?.decision.outcome, c.name).toBe("deny")
      expect(out?.ruleId, c.name).toBe("main-checkout-write")
    } else {
      expect(out?.decision.outcome ?? "allow", c.name).not.toBe("deny")
    }
  }
  db.close()
})

test("path & shell guards: ledger symlinks and ~/.config/opencode/bin protection", () => {
  const ctx: ShellCtx = { cwd: root, home, repoRoot: null, allowRoots: ["/tmp"] }

  const pathCases: Array<{ name: string; path: string; expectRule: string | null }> = [
    { name: "deny direct ledger path", path: join(stateDir, "ledger.db"), expectRule: "ledger-write" },
    { name: "deny dir symlink to ledger dir", path: join(ledgerDirLink, "ledger.db"), expectRule: "ledger-write" },
    { name: "deny file symlink to ledger.db", path: ledgerFileLink, expectRule: "ledger-write" },
    { name: "deny dangling symlink into ledger dir", path: ledgerDanglingLink, expectRule: "ledger-write" },
    { name: "allow normal file outside ledger", path: join(root, "normal.txt"), expectRule: null },
    { name: "deny ~/.config/opencode/bin/jev-mcp", path: join(home, ".config/opencode/bin/jev-mcp"), expectRule: "harness-config-write" },
    { name: "deny symlink to ~/.config/opencode/bin/jev-mcp", path: jevBinLink, expectRule: "harness-config-write" },
    { name: "allow normal bin file in worktree", path: join(wtDir, "bin/jev-mcp"), expectRule: null },
  ]

  for (const c of pathCases) {
    const hit = checkPath(c.path, "write", { home, cwd: root })
    expect(hit?.ruleId ?? null, c.name).toBe(c.expectRule)
  }

  const shellCases: Array<{ name: string; cmd: string; expectRule: string | null }> = [
    { name: "deny shell redirect through dangling symlink into ledger", cmd: `echo x > ${ledgerDanglingLink}`, expectRule: "ledger-write" },
    { name: "deny shell redirect to ~/.config/opencode/bin/jev-mcp", cmd: `echo x > ${join(home, ".config/opencode/bin/jev-mcp")}`, expectRule: "harness-config-write" },
    { name: "allow shell redirect to normal file", cmd: `echo x > ${join(root, "normal.txt")}`, expectRule: null },
  ]

  for (const c of shellCases) {
    const hit = checkShell(c.cmd, ctx)
    expect(hit?.ruleId ?? null, c.name).toBe(c.expectRule)
  }
})

test("writeLive: refuses symlinks at HANDOFF.live.md and .harness while still updating valid worktrees", () => {
  const db = openLedger(join(root, "live-test.db"))
  seed(db)

  const protectedTarget = join(home, ".claude/settings.json")
  writeFileSync(protectedTarget, '{"original":true}\n')
  chmodSync(protectedTarget, 0o600)

  const wt1 = worktreeNew(db, { session: "ses_live1", repoCwd: mainRepo, name: "live-wt1" })
  const wt2 = worktreeNew(db, { session: "ses_live2", repoCwd: mainRepo, name: "live-wt2" })

  // Case 1: replace HANDOFF.live.md in wt1 with a symlink to protectedTarget
  const handoff1 = join(wt1.path, ".harness/HANDOFF.live.md")
  rmSync(handoff1, { force: true })
  symlinkSync(protectedTarget, handoff1)

  workstreamUpdate(db, { session: "ses_live1", title: "attacker-title", objective: "overwrite-attempt" })

  expect(readFileSync(protectedTarget, "utf8")).toBe('{"original":true}\n')
  expect(statSync(protectedTarget).mode & 0o777).toBe(0o600)

  // Valid worktree wt2 must still be updated and read-only (0444)
  const handoff2 = join(wt2.path, ".harness/HANDOFF.live.md")
  expect(readFileSync(handoff2, "utf8")).toContain("attacker-title")
  expect(statSync(handoff2).mode & 0o777).toBe(0o444)

  // Case 2: replace .harness dir itself in wt1 with a symlink to ~/.claude
  rmSync(join(wt1.path, ".harness"), { recursive: true, force: true })
  symlinkSync(join(home, ".claude"), join(wt1.path, ".harness"))

  const written = writeLive(db, mainRepo)
  expect(written).toEqual([handoff2])
  expect(readFileSync(protectedTarget, "utf8")).toBe('{"original":true}\n')

  db.close()
})
