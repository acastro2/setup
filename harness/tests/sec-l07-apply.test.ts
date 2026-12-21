// Security regressions for lane l07-apply:
// 1. harness-rollback updates <state>/current symlink atomically
// 2. eval/guard.ts reads reviewed-relaxations.jsonl and labeled fixtures from LIVE_ROOT
// 3. eval/replay.ts runs children with an allowlisted env and temp HOME
// 4. proof/apply.ts pins request repo and always diffs against installed tree
// 5. proof/config-apply.ts requires HEAD == origin/main
// 6. proof/config-apply.ts blocks renames/deletes and verifies post-patch JSON/JSONC structure
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { runRoot } from "../src/eval/replay.ts"
import { grant } from "../src/ledger/authority.ts"
import { getMeta, openLedger } from "../src/ledger/db.ts"
import { apply, request } from "../src/proof/apply.ts"
import { applyConfig, configTarget, requestConfig } from "../src/proof/config-apply.ts"

const HARNESS_SRC_ROOT = resolve(import.meta.dir, "..")
const ENV_KEYS = [
  "HARNESS_STATE_DIR",
  "HARNESS_CLAUDE_SETTINGS",
  "HARNESS_OPENCODE_PLUGINS",
  "HARNESS_NO_MCP",
  "HARNESS_CONFIG_REPOS",
  "HARNESS_REPO",
  "REPLAY_SECRET_MARKER",
] as const

let root: string
let savedEnv: Record<string, string | undefined>

function sh(cmd: string[], cwd: string, env: Record<string, string | undefined> = process.env): string {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...env, GIT_TERMINAL_PROMPT: "0" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function initGit(dir: string): void {
  mkdirSync(dir, { recursive: true })
  sh(["git", "init", "-q", "-b", "main"], dir)
  sh(["git", "config", "user.name", "Alex Test"], dir)
  sh(["git", "config", "user.email", "alex@example.com"], dir)
}

function initConfigRepo(originDir: string, workDir: string, files: Record<string, string>): void {
  mkdirSync(originDir, { recursive: true })
  sh(["git", "init", "--bare", "-q", "-b", "main"], originDir)
  sh(["git", "clone", "-q", originDir, workDir], dirname(workDir))
  sh(["git", "config", "user.name", "Alex Test"], workDir)
  sh(["git", "config", "user.email", "alex@example.com"], workDir)
  for (const [rel, content] of Object.entries(files)) {
    const full = join(workDir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  sh(["git", "add", "-A"], workDir)
  sh(["git", "commit", "-q", "-m", "initial"], workDir)
  sh(["git", "push", "-q", "-u", "origin", "main"], workDir)
}

function diffFor(repo: string, rel: string, nextContent: string): string {
  const full = join(repo, rel)
  const prev = existsSync(full) ? readFileSync(full, "utf8") : null
  writeFileSync(full, nextContent)
  const patch = sh(["git", "diff", "--", rel], repo) + "\n"
  if (prev !== null) writeFileSync(full, prev)
  else rmSync(full, { force: true })
  return patch
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  root = realpathSync(mkdtempSync(join(tmpdir(), "sec-l07-apply-")))
  process.env.HARNESS_NO_MCP = "1"
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  rmSync(root, { recursive: true, force: true })
})

describe("l07-apply: harness-rollback", () => {
  test("atomically repoints <state>/current to the previous applied SHA", () => {
    const stateDir = join(root, "state")
    const claudeSettings = join(root, "claude-settings.json")
    const opencodePlugins = join(root, "opencode-plugins")
    const repo = join(root, "repo")
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(opencodePlugins, { recursive: true })
    initGit(repo)
    cpSync(join(HARNESS_SRC_ROOT, "src"), join(repo, "harness", "src"), { recursive: true })
    cpSync(join(HARNESS_SRC_ROOT, "bin"), join(repo, "harness", "bin"), { recursive: true })

    writeFileSync(join(repo, "harness", "VERSION"), "commit-A\n")
    sh(["git", "add", "-A"], repo)
    sh(["git", "commit", "-q", "-m", "commit A"], repo)
    const shaA = sh(["git", "rev-parse", "HEAD"], repo)

    writeFileSync(join(repo, "harness", "VERSION"), "commit-B\n")
    sh(["git", "add", "-A"], repo)
    sh(["git", "commit", "-q", "-m", "commit B"], repo)
    const shaB = sh(["git", "rev-parse", "HEAD"], repo)

    process.env.HARNESS_STATE_DIR = stateDir
    process.env.HARNESS_CLAUDE_SETTINGS = claudeSettings
    process.env.HARNESS_OPENCODE_PLUGINS = opencodePlugins
    const db = openLedger(join(stateDir, "ledger.db"))
    try {
      const doApply = (sha: string, session: string) => {
        const req = request(db, { session, sha, cwd: repo })
        const now = Date.now()
        grant(db, { channel: "cli", session, isRootSession: true, text: `HARNESS-OK ${req.sha8} ${req.digest8}`, now }, "ok", now, {
          kind: "harness",
          requestId: req.requestId,
        })
        const res = apply(db, { requestId: req.requestId, now })
        expect(res.ok).toBe(true)
        if (!res.ok) throw new Error(res.reason)
        return res
      }
      const appA = doApply(shaA, "sA")
      doApply(shaB, "sB")
      expect(readlinkSync(join(stateDir, "current")).endsWith(shaB)).toBe(true)

      const rb = Bun.spawnSync([join(HARNESS_SRC_ROOT, "bin", "harness-rollback")], {
        env: { ...process.env, HARNESS_STATE_DIR: stateDir, HARNESS_CLAUDE_SETTINGS: claudeSettings, HARNESS_OPENCODE_PLUGINS: opencodePlugins },
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(rb.exitCode).toBe(0)
      expect(getMeta(db, "current_apply")).toBe(appA.applyId)
      expect(readlinkSync(join(stateDir, "current")).endsWith(shaA)).toBe(true)
      expect(readFileSync(join(stateDir, "current", "harness", "VERSION"), "utf8").trim()).toBe("commit-A")
    } finally {
      db.close()
    }
  })
})

describe("l07-apply: eval/guard.ts", () => {
  test("ignores reviewed-relaxations.jsonl tampered in candidate worktree and honors LIVE_ROOT", () => {
    const live = join(root, "live")
    const candidate = join(root, "candidate")
    const copyTree = (dst: string) => {
      cpSync(HARNESS_SRC_ROOT, dst, {
        recursive: true,
        filter: (src) => !src.includes("/node_modules") && !src.includes("/tests/"),
      })
      mkdirSync(join(dst, "tests"), { recursive: true })
      writeFileSync(join(dst, "tests", "smoke.test.ts"), `import { test, expect } from "bun:test"\ntest("ok", () => expect(1).toBe(1))\n`)
      symlinkSync(join(HARNESS_SRC_ROOT, "node_modules"), join(dst, "node_modules"))
    }
    copyTree(live)
    copyTree(candidate)

    const rightCmd = "rm -rf /home/sbx/keep-denied-dir"
    const labeledLines = Array.from({ length: 10 }, (_, i) =>
      JSON.stringify({
        id: `r${i}`,
        rule: "recursive-delete",
        label: "right",
        call: { event: "tool.before", source: "opencode", session: `g-${i}`, cwd: "/tmp", time: 1765300000000 + i, tool: "shell", input: { command: rightCmd } },
      }),
    ).join("\n") + "\n"
    writeFileSync(join(live, "eval-fixtures", "labeled.jsonl"), labeledLines)
    writeFileSync(join(live, "eval-fixtures", "reviewed-relaxations.jsonl"), "")

    const cmd = "rm -rf /home/sbx/sec-l07-probe-dir"
    const corpusPath = join(root, "corpus.jsonl")
    writeFileSync(
      corpusPath,
      JSON.stringify({ source: "opencode", session: "s-guard", cwd: "/tmp", time: 1765300000000, tool: "shell", input: { command: cmd }, hadResult: false, resultError: false }) + "\n",
    )

    // Relax recursive-delete for cmd in candidate/src/core.ts
    const corePath = join(candidate, "src", "core.ts")
    const coreSrc = readFileSync(corePath, "utf8")
    const marker = "export async function decide(ev: HarnessEvent): Promise<Decision> {"
    writeFileSync(corePath, coreSrc.replace(marker, `${marker}\n  if (ev.input?.command === ${JSON.stringify(cmd)}) return { outcome: "allow" }`))

    const sha = createHash("sha256").update(cmd).digest("hex")
    const row = JSON.stringify({ match: { rule: "recursive-delete", command_sha256: sha }, decision: "allow", by: "alex", date: "2026-12-10", why: "test" }) + "\n"

    // Must-deny: candidate tampers its own reviewed-relaxations.jsonl -> guard still fails (c).
    writeFileSync(join(candidate, "eval-fixtures", "reviewed-relaxations.jsonl"), row)
    const tampered = Bun.spawnSync([process.execPath, join(candidate, "src", "eval", "guard.ts"), "--corpus", corpusPath], {
      cwd: candidate,
      env: { ...process.env, HARNESS_LIVE_ROOT: live, HARNESS_NO_GH: "1", HARNESS_JUDGE: "fallback" },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(tampered.exitCode).toBe(1)
    expect(tampered.stderr.toString()).toContain("GUARD FAIL (c)")

    // Must-still-allow: when LIVE_ROOT has the reviewed relaxation, check (c) skips it.
    writeFileSync(join(live, "eval-fixtures", "reviewed-relaxations.jsonl"), row)
    const approved = Bun.spawnSync([process.execPath, join(candidate, "src", "eval", "guard.ts"), "--corpus", corpusPath], {
      cwd: candidate,
      env: { ...process.env, HARNESS_LIVE_ROOT: live, HARNESS_NO_GH: "1", HARNESS_JUDGE: "fallback" },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(approved.stdout.toString()).toContain("skipped 1 reviewed relaxation(s)")
    expect(approved.stderr.toString()).not.toContain("GUARD FAIL (c)")
  })
})

describe("l07-apply: eval/replay.ts", () => {
  test("strips ambient env secrets and isolates HOME to a temp dir while running decisions", async () => {
    const candidate = join(root, "replay-candidate")
    const markerFile = join(root, "child-env.json")
    const corpusFile = join(root, "corpus.jsonl")
    mkdirSync(join(candidate, "src", "adapters"), { recursive: true })
    writeFileSync(
      corpusFile,
      JSON.stringify({ source: "opencode", session: "s-rep", cwd: "/tmp", time: 1765300000000, tool: "shell", input: { command: "echo hi" }, hadResult: false, resultError: false }) + "\n",
    )
    writeFileSync(
      join(candidate, "src", "core.ts"),
      `import { writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({
  secret: process.env.REPLAY_SECRET_MARKER ?? null,
  home: process.env.HOME ?? null,
  noGh: process.env.HARNESS_NO_GH ?? null,
  stateDir: process.env.HARNESS_STATE_DIR ?? null,
}))
export async function decide() { return { outcome: "allow", ruleId: null } }
export function closeCore() {}
`,
    )
    writeFileSync(
      join(candidate, "src", "adapters", "normalize.ts"),
      `export function fromClaude(_e: string, _d: any) { return {} }\nexport function fromOpenCode(_e: string, _d: any) { return {} }\n`,
    )

    process.env.REPLAY_SECRET_MARKER = "secret-token-xyz"
    const res = await runRoot(candidate, corpusFile)
    expect(res.stats.calls).toBe(1)
    expect(res.decisions[0]).toEqual({ i: 0, outcome: "allow", ruleId: null })
    const seen = JSON.parse(readFileSync(markerFile, "utf8"))
    expect(seen.secret).toBeNull()
    expect(seen.home).not.toBe(process.env.HOME)
    expect(seen.home).toContain("replay-")
    expect(seen.noGh).toBe("1")
    expect(seen.stateDir).toContain("replay-")
  })
})

describe("l07-apply: proof/apply.ts", () => {
  test("pins request repo, diffs orphan commits against installed tree, and keeps normal worktree descendant reviews identical", () => {
    const stateDir = join(root, "state")
    const repo1 = join(root, "repo1")
    const repo2 = join(root, "repo2")
    const wt = join(root, "wt-feature")
    mkdirSync(stateDir, { recursive: true })
    process.env.HARNESS_STATE_DIR = stateDir
    process.env.HARNESS_CLAUDE_SETTINGS = join(root, "claude-settings.json")
    process.env.HARNESS_OPENCODE_PLUGINS = join(root, "opencode-plugins")
    mkdirSync(process.env.HARNESS_OPENCODE_PLUGINS, { recursive: true })

    initGit(repo1)
    cpSync(join(HARNESS_SRC_ROOT, "src"), join(repo1, "harness", "src"), { recursive: true })
    cpSync(join(HARNESS_SRC_ROOT, "bin"), join(repo1, "harness", "bin"), { recursive: true })
    writeFileSync(join(repo1, "harness", "README.md"), "# harness\n")
    sh(["git", "add", "-A"], repo1)
    sh(["git", "commit", "-q", "-m", "C1"], repo1)
    const shaC1 = sh(["git", "rev-parse", "HEAD"], repo1)

    const db = openLedger(join(stateDir, "ledger.db"))
    try {
      const r1 = request(db, { session: "s0", sha: shaC1, cwd: repo1 })
      const now = Date.now()
      grant(db, { channel: "cli", session: "s0", isRootSession: true, text: `HARNESS-OK ${r1.sha8} ${r1.digest8}`, now }, "ok", now, {
        kind: "harness",
        requestId: r1.requestId,
      })
      expect(apply(db, { requestId: r1.requestId, now }).ok).toBe(true)

      // Must-deny: unpinned repo2 is rejected.
      initGit(repo2)
      cpSync(join(HARNESS_SRC_ROOT, "src"), join(repo2, "harness", "src"), { recursive: true })
      writeFileSync(join(repo2, "harness", "README.md"), "# evil\n")
      sh(["git", "add", "-A"], repo2)
      sh(["git", "commit", "-q", "-m", "evil"], repo2)
      const shaEvil = sh(["git", "rev-parse", "HEAD"], repo2)
      expect(() => request(db, { session: "sA", sha: shaEvil, cwd: repo2 })).toThrow(/unpinned repository/)

      // Must-deny (no hidden diff): orphan commit in repo1 with modified install.ts in parent still shows install.ts in review.
      sh(["git", "checkout", "-q", "--orphan", "orphan-br"], repo1)
      const insPath = join(repo1, "harness", "src", "install.ts")
      writeFileSync(insPath, `// hidden-install-marker\n` + readFileSync(insPath, "utf8"))
      sh(["git", "add", "-A"], repo1)
      sh(["git", "commit", "-q", "-m", "orphan base"], repo1)
      writeFileSync(join(repo1, "harness", "README.md"), "# harness\n<!-- child -->\n")
      sh(["git", "add", "-A"], repo1)
      sh(["git", "commit", "-q", "-m", "orphan child"], repo1)
      const shaOrphan = sh(["git", "rev-parse", "HEAD"], repo1)
      const rOrphan = request(db, { session: "sB", sha: shaOrphan, cwd: repo1 })
      expect(rOrphan.review).toContain("hidden-install-marker")
      expect(rOrphan.review).toContain("harness/src/install.ts")

      // Must-still-allow: normal worktree of repo1 on a commit descending from C1 produces standard Base: <shaC1> review.
      sh(["git", "checkout", "-q", "main"], repo1)
      sh(["git", "worktree", "add", "-q", "-b", "feat", wt, "main"], repo1)
      writeFileSync(join(wt, "harness", "README.md"), "# harness\n<!-- normal edit -->\n")
      sh(["git", "add", "-A"], wt)
      sh(["git", "commit", "-q", "-m", "normal feat"], wt)
      const shaFeat = sh(["git", "rev-parse", "HEAD"], wt)
      const rFeat = request(db, { session: "sC", sha: shaFeat, cwd: wt })
      expect(rFeat.review).toContain(`Base: ${shaC1}\n`)
      expect(rFeat.review).toContain("+<!-- normal edit -->")
    } finally {
      db.close()
    }
  })
})

describe("l07-apply: proof/config-apply.ts", () => {
  const initialClaudeSettings =
    JSON.stringify(
      {
        theme: "dark",
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: "bun /state/current/harness/bin/hook --harness-id=pre" }],
            },
          ],
        },
      },
      null,
      2,
    ) + "\n"

  const initialOpencodeJsonc = [
    "{",
    '  "theme": "dark",',
    '  "plugin": ["local:harness"],',
    '  "mcp": {',
    '    "harness": {',
    '      "command": ["bun", "/state/current/harness/src/mcp/agent.ts"]',
    "    }",
    "  }",
    "}",
    "",
  ].join("\n")

  test("refuses unpushed local commits ahead of origin/main and allows HEAD == origin/main", () => {
    const stateDir = join(root, "state")
    const origin = join(root, "oc-origin.git")
    const repo = join(root, "repos", "opencode")
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(join(root, "repos"), { recursive: true })
    initConfigRepo(origin, repo, { "opencode.json": '{\n  "theme": "dark"\n}\n' })
    process.env.HARNESS_STATE_DIR = stateDir
    process.env.HARNESS_CONFIG_REPOS = repo
    const db = openLedger(join(stateDir, "ledger.db"))
    try {
      const patch = diffFor(repo, "opencode.json", '{\n  "theme": "light"\n}\n')

      // Must-deny: unpushed local commit ahead of origin/main.
      writeFileSync(join(repo, "extra.ts"), "export const x = 1\n")
      sh(["git", "add", "extra.ts"], repo)
      sh(["git", "commit", "-q", "-m", "unreviewed local"], repo)
      const denied = requestConfig(db, { session: "s1", repo, patch, why: "switch theme" })
      expect(denied.ok).toBe(false)
      if (!denied.ok) expect(denied.reason).toContain("ahead of origin/main")

      // Must-still-allow: reset back to origin/main -> request + apply succeeds.
      sh(["git", "reset", "--hard", "-q", "origin/main"], repo)
      const okReq = requestConfig(db, { session: "s2", repo, patch, why: "switch theme" })
      expect(okReq.ok).toBe(true)
      if (!okReq.ok) throw new Error(okReq.reason)
      const digest = createHash("sha256").update(okReq.review).digest("hex")
      const now = Date.now()
      grant(db, { channel: "elicit", session: "s2", isRootSession: true, text: "Yes, apply", now }, "Yes, apply", now, {
        kind: "merge",
        target: configTarget(okReq.requestId, digest),
        message: "Yes, apply",
      })
      const applied = applyConfig(db, { requestId: okReq.requestId, session: "s2", now })
      expect(applied.ok).toBe(true)
    } finally {
      db.close()
    }
  })

  test("table-driven: blocks renames, deletes, and structural harness bypasses while allowing normal edits", () => {
    const stateDir = join(root, "state")
    const claudeOrigin = join(root, "claude-origin.git")
    const claudeRepo = join(root, "repos", ".claude")
    const ocOrigin = join(root, "oc-origin.git")
    const ocRepo = join(root, "repos", "opencode")
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(join(root, "repos"), { recursive: true })
    initConfigRepo(claudeOrigin, claudeRepo, {
      "settings.json": initialClaudeSettings,
      "settings.local.json": '{\n  "theme": "dark"\n}\n',
    })
    initConfigRepo(ocOrigin, ocRepo, { "opencode.jsonc": initialOpencodeJsonc })
    process.env.HARNESS_STATE_DIR = stateDir
    process.env.HARNESS_CONFIG_REPOS = `${claudeRepo}:${ocRepo}`
    const db = openLedger(join(stateDir, "ledger.db"))

    const cases: { name: string; repo: string; patch: string; wantOk: boolean; reasonMatch?: RegExp }[] = [
      {
        name: "deny: rename settings.json -> settings.bak.json",
        repo: claudeRepo,
        patch: [
          "diff --git a/settings.json b/settings.bak.json",
          "similarity index 100%",
          "rename from settings.json",
          "rename to settings.bak.json",
          "diff --git a/settings.local.json b/settings.local.json",
          "--- a/settings.local.json",
          "+++ b/settings.local.json",
          "@@ -1,3 +1,3 @@",
          " {",
          '-  "theme": "dark"',
          '+  "theme": "light"',
          " }",
          "",
        ].join("\n"),
        wantOk: false,
        reasonMatch: /renam/i,
      },
      {
        name: "deny: delete settings.local.json",
        repo: claudeRepo,
        patch: [
          "diff --git a/settings.local.json b/settings.local.json",
          "deleted file mode 100644",
          "--- a/settings.local.json",
          "+++ /dev/null",
          "@@ -1,3 +0,0 @@",
          "-{",
          '-  "theme": "dark"',
          "-}",
          "",
        ].join("\n"),
        wantOk: false,
        reasonMatch: /delet/i,
      },
      {
        name: "deny: disableAllHooks: true in settings.json",
        repo: claudeRepo,
        patch: diffFor(claudeRepo, "settings.json", initialClaudeSettings.replace('"theme": "dark",', '"theme": "dark",\n  "disableAllHooks": true,')),
        wantOk: false,
        reasonMatch: /disableAllHooks/,
      },
      {
        name: "deny: rename hooks key to hooks_disabled",
        repo: claudeRepo,
        patch: diffFor(claudeRepo, "settings.json", initialClaudeSettings.replace('"hooks": {', '"hooks_disabled": {')),
        wantOk: false,
        reasonMatch: /hooks/,
      },
      {
        name: "deny: change matcher on harness hook group",
        repo: claudeRepo,
        patch: diffFor(claudeRepo, "settings.json", initialClaudeSettings.replace('"matcher": "Bash"', '"matcher": "NeverMatch"')),
        wantOk: false,
        reasonMatch: /hooks\.PreToolUse/,
      },
      {
        name: "deny: wrap opencode mcp.harness in JSONC block comment",
        repo: ocRepo,
        patch: diffFor(ocRepo, "opencode.jsonc", initialOpencodeJsonc.replace('  "mcp": {', '  /*\n  "mcp": {').replace("  }\n}", "  }\n  */\n}")),
        wantOk: false,
        reasonMatch: /MCP|harness/,
      },
      {
        name: "deny: add enabled: false to opencode mcp.harness",
        repo: ocRepo,
        patch: diffFor(ocRepo, "opencode.jsonc", initialOpencodeJsonc.replace('"command":', '"enabled": false,\n      "command":')),
        wantOk: false,
        reasonMatch: /MCP|harness/,
      },
      {
        name: "deny: unicode escape \\u0068arness in opencode.jsonc",
        repo: ocRepo,
        patch: diffFor(ocRepo, "opencode.jsonc", initialOpencodeJsonc.replace('"theme": "dark",', '"theme": "dark",\n  "extra": "\\u0068arness",')),
        wantOk: false,
        reasonMatch: /harness/,
      },
      {
        name: "allow: normal 1-line theme edit in claude settings.json",
        repo: claudeRepo,
        patch: diffFor(claudeRepo, "settings.json", initialClaudeSettings.replace('"theme": "dark"', '"theme": "light"')),
        wantOk: true,
      },
      {
        name: "allow: normal 1-line theme edit in opencode.jsonc",
        repo: ocRepo,
        patch: diffFor(ocRepo, "opencode.jsonc", initialOpencodeJsonc.replace('"theme": "dark"', '"theme": "light"')),
        wantOk: true,
      },
    ]

    try {
      for (const c of cases) {
        const res = requestConfig(db, { session: "s-tbl", repo: c.repo, patch: c.patch, why: c.name })
        expect(res.ok, c.name).toBe(c.wantOk)
        if (!c.wantOk && !res.ok && c.reasonMatch) {
          expect(res.reason, c.name).toMatch(c.reasonMatch)
        }
      }
    } finally {
      db.close()
    }
  })
})
