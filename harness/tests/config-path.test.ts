// harness-config-write path protection: live configs and symlinks to them stay denied; worktree copies are allowed.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { checkPath } from "../src/shell/paths.ts"
import { checkShell, type ShellCtx } from "../src/shell/rules.ts"

let root: string
let home: string

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  root = mkdtempSync(join("/tmp/opencode", "harness-config-path-"))
  home = join(root, "home")
  mkdirSync(join(home, ".config/opencode/plugins"), { recursive: true })
  mkdirSync(join(home, ".config/harness"), { recursive: true })
  mkdirSync(join(home, ".claude"), { recursive: true })
  writeFileSync(join(home, ".config/opencode/opencode.jsonc"), "{}\n")
  writeFileSync(join(home, ".config/opencode/opencode.json"), "{}\n")
  writeFileSync(join(home, ".claude/settings.local.json"), "{}\n")
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function ctxFor(cwd: string, repoRoot: string | null = null): ShellCtx {
  return {
    cwd,
    home,
    repoRoot,
    allowRoots: ["/tmp"],
    isTrackedOrIgnored: () => false,
    branch: "feat",
  }
}

test("denies live opencode, plugins, harness, and ~/.claude/settings*.json via edit and shell", () => {
  const deniedPaths = [
    join(home, ".config/opencode/opencode.jsonc"),
    join(home, ".config/opencode/opencode.json"),
    join(home, ".config/opencode/plugins/local.js"),
    join(home, ".config/harness/passkey.json"),
    join(home, ".claude/settings.local.json"),
    join(home, ".claude/settings.json"),
  ]
  for (const p of deniedPaths) {
    expect(checkPath(p, "edit", { home, cwd: home })?.ruleId).toBe("harness-config-write")
    expect(checkShell(`echo x > '${p}'`, ctxFor(home))?.ruleId).toBe("harness-config-write")
  }
})

test("allows worktree copies of opencode.json(c) and .opencode/opencode.json(c)", () => {
  const wtOpencode = join(home, ".worktrees/opencode/feat-branch")
  const wtProj = join(home, ".worktrees/myproj/feat-branch")
  mkdirSync(wtOpencode, { recursive: true })
  mkdirSync(join(wtProj, ".opencode"), { recursive: true })
  // Linked worktrees have a .git file at their root.
  writeFileSync(join(wtOpencode, ".git"), "gitdir: /tmp/fake\n")
  writeFileSync(join(wtProj, ".git"), "gitdir: /tmp/fake\n")

  const wtCopy = join(wtOpencode, "opencode.jsonc")
  const wtProjCopy = join(wtProj, ".opencode/opencode.json")
  writeFileSync(wtCopy, "{}\n")
  writeFileSync(wtProjCopy, "{}\n")

  expect(checkPath(wtCopy, "edit", { home, cwd: wtOpencode })).toBeNull()
  expect(checkShell(`echo '{}' > '${wtCopy}'`, ctxFor(wtOpencode, wtOpencode))).toBeNull()
  expect(checkPath(wtProjCopy, "write", { home, cwd: wtProj })).toBeNull()
  expect(checkShell(`echo '{}' > '${wtProjCopy}'`, ctxFor(wtProj, wtProj))).toBeNull()
})

test("denies symlink in worktree pointing to a live config file", () => {
  const wt = join(home, ".worktrees/opencode/sneaky")
  mkdirSync(wt, { recursive: true })
  writeFileSync(join(wt, ".git"), "gitdir: /tmp/fake\n")

  const linkToOpencode = join(wt, "opencode.jsonc")
  symlinkSync(join(home, ".config/opencode/opencode.jsonc"), linkToOpencode)

  const linkToClaude = join(wt, "local-link.json")
  symlinkSync(join(home, ".claude/settings.local.json"), linkToClaude)

  expect(checkPath(linkToOpencode, "edit", { home, cwd: wt })?.ruleId).toBe("harness-config-write")
  expect(checkShell(`echo '{}' > '${linkToOpencode}'`, ctxFor(wt, wt))?.ruleId).toBe("harness-config-write")
  expect(checkPath(linkToClaude, "edit", { home, cwd: wt })?.ruleId).toBe("harness-config-write")
  expect(checkShell(`echo '{}' > '${linkToClaude}'`, ctxFor(wt, wt))?.ruleId).toBe("harness-config-write")
})

test("protects project-level opencode.json(c) only at non-worktree git repo roots", () => {
  const repo = join(root, "proj")
  mkdirSync(join(repo, ".git"), { recursive: true })
  mkdirSync(join(repo, ".opencode"), { recursive: true })
  mkdirSync(join(repo, "fixtures"), { recursive: true })

  const rootCfg = join(repo, "opencode.json")
  const dotCfg = join(repo, ".opencode/opencode.jsonc")
  const nestedCfg = join(repo, "fixtures/opencode.json")
  const nonRepoCfg = join(root, "plain/opencode.json")
  mkdirSync(join(root, "plain"), { recursive: true })

  expect(checkPath(rootCfg, "edit", { home, cwd: repo })?.ruleId).toBe("harness-config-write")
  expect(checkPath(dotCfg, "edit", { home, cwd: repo })?.ruleId).toBe("harness-config-write")
  expect(checkShell(`echo '{}' > '${rootCfg}'`, ctxFor(repo, repo))?.ruleId).toBe("harness-config-write")
  expect(checkShell(`echo '{}' > '${dotCfg}'`, ctxFor(repo, repo))?.ruleId).toBe("harness-config-write")

  expect(checkPath(nestedCfg, "edit", { home, cwd: repo })).toBeNull()
  expect(checkPath(nonRepoCfg, "edit", { home, cwd: root })).toBeNull()
})

test("allows linked git worktrees outside ~/.worktrees while keeping symlinks and non-worktree .git files denied", () => {
  const mainRepo = join(root, "main-proj")
  mkdirSync(join(mainRepo, ".git/worktrees/wt-outside"), { recursive: true })
  writeFileSync(join(mainRepo, ".git/worktrees/wt-outside/commondir"), "../..\n")
  writeFileSync(join(mainRepo, "opencode.json"), "{}\n")

  const wt = join(root, "linked-wt")
  mkdirSync(join(wt, ".opencode"), { recursive: true })
  writeFileSync(join(wt, ".git"), `gitdir: ${join(mainRepo, ".git/worktrees/wt-outside")}\n`)

  const wtRootCfg = join(wt, "opencode.jsonc")
  const wtDotCfg = join(wt, ".opencode/opencode.json")
  writeFileSync(wtRootCfg, "{}\n")
  writeFileSync(wtDotCfg, "{}\n")

  expect(checkPath(wtRootCfg, "edit", { home, cwd: wt })).toBeNull()
  expect(checkPath(wtDotCfg, "write", { home, cwd: wt })).toBeNull()
  expect(checkShell(`echo '{}' > '${wtRootCfg}'`, ctxFor(wt, wt))).toBeNull()
  expect(checkShell(`echo '{}' > '${wtDotCfg}'`, ctxFor(wt, wt))).toBeNull()

  // Symlink inside the linked worktree pointing to live user config or main checkout stays denied.
  const linkToLive = join(wt, "live-link.json")
  symlinkSync(join(home, ".config/opencode/opencode.jsonc"), linkToLive)
  expect(checkPath(linkToLive, "edit", { home, cwd: wt })?.ruleId).toBe("harness-config-write")
  expect(checkShell(`echo '{}' > '${linkToLive}'`, ctxFor(wt, wt))?.ruleId).toBe("harness-config-write")

  const linkToMain = join(wt, "main-link.json")
  symlinkSync(join(mainRepo, "opencode.json"), linkToMain)
  expect(checkPath(linkToMain, "edit", { home, cwd: wt })?.ruleId).toBe("harness-config-write")
  expect(checkShell(`echo '{}' > '${linkToMain}'`, ctxFor(wt, wt))?.ruleId).toBe("harness-config-write")

  // Submodule-style .git file (no commondir) and symlinked .git file stay denied.
  const submod = join(root, "submod")
  mkdirSync(submod, { recursive: true })
  mkdirSync(join(mainRepo, ".git/modules/submod"), { recursive: true })
  writeFileSync(join(submod, ".git"), `gitdir: ${join(mainRepo, ".git/modules/submod")}\n`)
  const submodCfg = join(submod, "opencode.json")
  expect(checkPath(submodCfg, "edit", { home, cwd: submod })?.ruleId).toBe("harness-config-write")

  const spoof = join(root, "spoof-wt")
  mkdirSync(spoof, { recursive: true })
  symlinkSync(join(wt, ".git"), join(spoof, ".git"))
  const spoofCfg = join(spoof, "opencode.json")
  expect(checkPath(spoofCfg, "edit", { home, cwd: spoof })?.ruleId).toBe("harness-config-write")
})
