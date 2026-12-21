// Security regression guards for lane l03-push: push-gate, verify, and landOnPush.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { seed } from "../src/ledger/registry.ts"
import { pushGate } from "../src/proof/gate.ts"
import { verify } from "../src/proof/verify.ts"
import { land, workstreamUpdate, worktreeNew } from "../src/worktree/lifecycle.ts"

let base: string
let bare: string
let repo: string
let nonGit: string
let db: Database
let prevHome: string | undefined
let prevState: string | undefined

function run(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function commit(cwd: string, files: Record<string, string>, msg = "c"): string {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, f)), { recursive: true })
    writeFileSync(join(cwd, f), text)
  }
  run(cwd, "add", "-A")
  run(cwd, "commit", "-q", "-m", msg)
  return run(cwd, "rev-parse", "HEAD")
}

async function decideShell(session: string, cwd: string, command: string, event: "tool.before" | "tool.after" = "tool.before") {
  return decide({
    v: 1,
    event,
    session,
    tool: "opencode",
    toolName: "shell",
    cwd,
    time: Date.now(),
    input: { command },
    ...(event === "tool.after" ? { failed: false, output: "ok" } : {}),
  })
}

beforeEach(() => {
  prevHome = process.env.HOME
  prevState = process.env.HARNESS_STATE_DIR
  base = realpathSync(mkdtempSync(join(tmpdir(), "harness-sec-l03-")))
  process.env.HOME = join(base, "home")
  process.env.HARNESS_STATE_DIR = join(base, "state")
  mkdirSync(process.env.HOME, { recursive: true })
  mkdirSync(process.env.HARNESS_STATE_DIR, { recursive: true })
  nonGit = join(base, "nongit")
  mkdirSync(nonGit, { recursive: true })

  bare = join(base, "bare.git")
  repo = join(base, "repo")
  run(base, "init", "--bare", "-q", "-b", "main", bare)
  run(base, "clone", "-q", bare, repo)
  run(repo, "config", "user.name", "t")
  run(repo, "config", "user.email", "t@t")
  commit(repo, { "README.md": "# init\n" }, "init")
  run(repo, "push", "-q", "-u", "origin", "main")
  run(repo, "remote", "set-head", "origin", "main")

  closeCore()
  db = openLedger()
  seed(db)
})

afterEach(() => {
  closeCore()
  db.close()
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  if (prevState === undefined) delete process.env.HARNESS_STATE_DIR
  else process.env.HARNESS_STATE_DIR = prevState
  rmSync(base, { recursive: true, force: true })
})

describe("l03-push: Finding 1 - landOnPush ownership, real push check, and ignored-file guard", () => {
  test("ignores dry-run, non-origin, short-circuited, and non-owner pushes; lands real owner push and holds .env", async () => {
    const wt = worktreeNew(db, { session: "sess-A", repoCwd: repo, name: "wt-a" })
    const ws = workstreamUpdate(db, { session: "sess-A", steps: { add: ["step owned by A"] } })
    const stepId = (ws.steps as any[])[0].id

    writeFileSync(join(repo, ".git", "info", "exclude"), ".harness/\n.env\n")
    commit(wt.path, { "README.md": "# doc update\n" }, "doc update")
    writeFileSync(join(wt.path, ".env"), "SECRET=dummy\n")

    const mustNotLand: Array<{ name: string; session: string; cmd: string }> = [
      { name: "dry-run by non-owner", session: "sess-B", cmd: `git -C ${wt.path} push --dry-run origin HEAD:main` },
      { name: "short -n by owner", session: "sess-A", cmd: `git -C ${wt.path} push -n origin HEAD:main` },
      { name: "non-origin remote by owner", session: "sess-A", cmd: `git -C ${wt.path} push ${bare} HEAD:main` },
      { name: "short-circuited push by owner", session: "sess-A", cmd: `false && git -C ${wt.path} push origin HEAD:main || true` },
      { name: "real push syntax by non-owner", session: "sess-B", cmd: `git -C ${wt.path} push origin HEAD:main` },
    ]

    for (const row of mustNotLand) {
      await decideShell(row.session, base, row.cmd, "tool.after")
      expect(existsSync(wt.path), row.name).toBe(true)
      expect(existsSync(join(wt.path, ".env")), row.name).toBe(true)
      const wtRow = db.query("select state from worktrees where id = ?").get(wt.id) as { state: string }
      const stepRow = db.query("select state from workstream_steps where id = ?").get(stepId) as { state: string }
      expect(wtRow.state, row.name).toBe("active")
      expect(stepRow.state, row.name).toBe("todo")
    }

    // Legitimate push by owner actually updates origin/main -> lands, marks step done, but holds worktree because .env exists.
    run(wt.path, "push", "-q", "origin", "HEAD:main")
    await decideShell("sess-A", base, `git -C ${wt.path} push origin HEAD:main`, "tool.after")
    expect(existsSync(wt.path)).toBe(true)
    expect(existsSync(join(wt.path, ".env"))).toBe(true)
    expect((db.query("select state from worktrees where id = ?").get(wt.id) as { state: string }).state).toBe("held")
    expect((db.query("select state from workstream_steps where id = ?").get(stepId) as { state: string }).state).toBe("done")

    // Without an ignored file, land() removes a clean worktree normally.
    const wt2 = worktreeNew(db, { session: "sess-A", repoCwd: repo, name: "wt-clean" })
    const sha2 = commit(wt2.path, { "README.md": "# clean\n" }, "clean")
    run(wt2.path, "push", "-q", "origin", "HEAD:main")
    const res = land(db, { worktreeId: wt2.id, pushedSha: sha2 })
    expect(res.state).toBe("removed")
    expect(existsSync(wt2.path)).toBe(false)
  })
})

describe("l03-push: Finding 2 - quoted/escaped git push bypasses raw-string prefilters", () => {
  test("denies quoted/escaped unverified push and allows verified push and non-push", async () => {
    commit(repo, { "src/app.ts": "export const x = 1\n" }, "unverified")

    const mustDeny = ['git p""ush origin main', "git p\\ush origin main", 'g""it push origin main']
    for (const cmd of mustDeny) {
      expect(pushGate(db, { cwd: repo, command: cmd }), cmd).toMatchObject({ ruleId: "push-gate" })
      expect((await decideShell("sess-1", repo, cmd)).outcome, cmd).toBe("deny")
    }

    // Non-push stays allowed.
    expect(pushGate(db, { cwd: repo, command: "git status" })).toBeNull()

    // Verified push stays allowed.
    expect((await verify(db, { session: "sess-1", cwd: repo, commands: ["test -f src/app.ts"] })).verdict).toBe("green")
    expect(pushGate(db, { cwd: repo, command: "git push origin main" })).toBeNull()
    expect((await decideShell("sess-1", repo, "git push origin main")).outcome).toBe("allow")
  })
})

describe("l03-push: Finding 3 - compound commands with multiple git push invocations", () => {
  test("checks every git push in a compound command", async () => {
    commit(repo, { "src/app.ts": "export const x = 1\n" }, "unverified")

    const mustDeny = [
      `git -C ${nonGit} push || true; git push origin main`,
      `git push origin --delete merged; git push origin main`,
    ]
    for (const cmd of mustDeny) {
      expect(pushGate(db, { cwd: repo, command: cmd }), cmd).toMatchObject({ ruleId: "push-gate" })
      expect((await decideShell("sess-1", repo, cmd)).outcome, cmd).toBe("deny")
    }

    // Pure remote delete is not blocked by push-gate (destructive-git owns deletes).
    expect(pushGate(db, { cwd: repo, command: "git push origin --delete merged" })).toBeNull()

    // Once verified, the compound command is allowed.
    expect((await verify(db, { session: "sess-1", cwd: repo, commands: ["test -f src/app.ts"] })).verdict).toBe("green")
    expect(pushGate(db, { cwd: repo, command: `git -C ${nonGit} push || true; git push origin main` })).toBeNull()
  })
})

describe("l03-push: Finding 4 - chained doc-only commit cannot smuggle unverified code or staged files", () => {
  test("denies chained doc commit over unverified prior commit or pre-staged code; allows genuinely doc-only", async () => {
    const wt = worktreeNew(db, { session: "sess-1", repoCwd: repo, name: "wt-doc" })

    // Legitimate: clean branch at origin/main + chained doc commit -> allowed.
    writeFileSync(join(wt.path, "README.md"), "# docs only\n")
    expect(pushGate(db, { cwd: wt.path, command: "git add README.md && git commit -m docs && git push origin HEAD:main" })).toBeNull()

    // Attack A: pre-staged non-doc file in index -> denied.
    mkdirSync(join(wt.path, "src"), { recursive: true })
    writeFileSync(join(wt.path, "src/staged.ts"), "export const s = 1\n")
    run(wt.path, "add", "src/staged.ts")
    expect(
      pushGate(db, { cwd: wt.path, command: "git add README.md && git commit -m docs && git push origin HEAD:main" }),
    ).toMatchObject({ ruleId: "push-gate" })

    // Attack B: prior unverified code commit ahead of origin/main -> denied.
    run(wt.path, "commit", "-q", "-m", "unverified code")
    writeFileSync(join(wt.path, "README.md"), "# docs after code\n")
    const bypassCmd = "git add README.md && git commit -m docs && git push origin HEAD:main"
    expect(pushGate(db, { cwd: wt.path, command: bypassCmd })).toMatchObject({ ruleId: "push-gate" })
    expect((await decideShell("sess-1", wt.path, bypassCmd)).outcome).toBe("deny")

    // Legitimate: once prior code commit is verified green, chained doc commit on top -> allowed.
    run(wt.path, "checkout", "--", "README.md")
    expect((await verify(db, { session: "sess-1", cwd: wt.path, commands: ["test -f src/staged.ts"] })).verdict).toBe("green")
    writeFileSync(join(wt.path, "README.md"), "# docs after verified code\n")
    expect(pushGate(db, { cwd: wt.path, command: bypassCmd })).toBeNull()
  })
})

describe("l03-push: Finding 5 - refspec source commit verification", () => {
  test("verifies the refspec source commit instead of HEAD and fails closed on --all/--mirror/unresolvable", async () => {
    run(repo, "checkout", "-q", "-b", "unverified")
    commit(repo, { "src/evil.ts": "export const evil = 1\n" }, "unverified code")
    run(repo, "checkout", "-q", "main")
    expect((await verify(db, { session: "sess-1", cwd: repo, commands: ["test -f README.md"] })).verdict).toBe("green")

    const mustDeny = [
      "git push origin unverified:main",
      "git push origin unverified",
      "git push origin --all",
      "git push origin --mirror",
      "git push origin does-not-exist:main",
    ]
    for (const cmd of mustDeny) {
      expect(pushGate(db, { cwd: repo, command: cmd }), cmd).toMatchObject({ ruleId: "push-gate" })
    }

    // Legitimate: pushing verified HEAD or verified main stays allowed.
    expect(pushGate(db, { cwd: repo, command: "git push origin HEAD:main" })).toBeNull()
    expect(pushGate(db, { cwd: repo, command: "git push origin main" })).toBeNull()
  })
})

describe("l03-push: Finding 6 - compound trivial acceptance commands in verify()", () => {
  test("rejects single and compound trivial commands as partial; keeps real commands green", async () => {
    commit(repo, { "src/app.ts": "export const x = 1\n" }, "code")

    const mustReject: string[][] = [
      ["true"],
      ["true && true"],
      [": ; echo hi | printf ok && exit 0"],
      ["cd . && true"],
      ["false || true"],
    ]
    for (const commands of mustReject) {
      const b = await verify(db, { session: "s1", cwd: repo, commands })
      expect(b.verdict, commands.join(" ; ")).toBe("partial")
      expect(b.verified.reason, commands.join(" ; ")).toBe("trivial acceptance")
    }
    expect(pushGate(db, { cwd: repo, command: "git push origin main" })).toMatchObject({ ruleId: "push-gate" })

    const mustAllow: string[][] = [["test -f src/app.ts"], ["echo ok && test -f src/app.ts"]]
    for (const commands of mustAllow) {
      const b = await verify(db, { session: "s1", cwd: repo, commands })
      expect(b.verdict, commands.join(" ; ")).toBe("green")
    }
    expect(pushGate(db, { cwd: repo, command: "git push origin main" })).toBeNull()
  })
})

// Rule `pr-stack` (spec: Alex, 2026-12-14). `gh pr create` in bt-hub with base main is denied when the branch's
// changed units (services/<x>, libs/<x>, apps/<x>, .sre/tf/<x>) overlap an open PR to main from another branch.
// Real git in a temp repo; `gh` is a fake script first on process.env.PATH that answers `pr list` and `pr view` from a JSON file.
// The rule must spawn gh with the current process.env (Bun resolves a bare `gh` from the start-up PATH otherwise).
// Real gh is walled off anyway: no token, empty config dir, and a dead proxy, so a miss can never reach GitHub.
describe("pr-stack: gh pr create must stack on an overlapping open PR", () => {
  const HEAD_REF = "feat/foo-base"
  const prevPath = process.env.PATH
  const WALL = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GH_CONFIG_DIR", "HTTPS_PROXY", "https_proxy", "ALL_PROXY"]
  const prevWall = Object.fromEntries(WALL.map((k) => [k, process.env[k]]))
  afterEach(() => {
    process.env.PATH = prevPath
    for (const k of WALL) {
      if (prevWall[k] === undefined) delete process.env[k]
      else process.env[k] = prevWall[k]
    }
    delete process.env.FAKE_GH_JSON
    delete process.env.FAKE_GH_FAIL
  })

  // Open PR #4821 (head feat/foo-base) touched services/foo/a.ts. This branch touches services/foo/b.ts: same unit.
  function scenario(opts: { headContainsOther: boolean }) {
    run(repo, "remote", "set-url", "origin", "https://github.com/ChamberlainGroup-myQ-Shared/bt-hub.git")
    run(repo, "checkout", "-q", "-b", HEAD_REF)
    const otherSha = commit(repo, { "services/foo/a.ts": "a\n" }, "other pr")
    run(repo, "checkout", "-q", "main")
    const wt = worktreeNew(db, { session: "sess-S", repoCwd: repo, name: "wt-stack" })
    if (opts.headContainsOther) run(wt.path, "merge", "-q", "--ff-only", otherSha)
    commit(wt.path, { "services/foo/b.ts": "b\n" }, "mine")

    const bin = join(base, "bin")
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, "gh"), `#!/bin/sh\n[ -n "$FAKE_GH_FAIL" ] && { echo "HTTP 502" >&2; exit 1; }\ncase "$1 $2" in\n  "pr list") cat "$FAKE_GH_JSON" ;;\n  "pr view") cat "$FAKE_GH_JSON.one" ;;\n  *) exit 1 ;;\nesac\n`)
    chmodSync(join(bin, "gh"), 0o755)
    const pr = { number: 4821, headRefName: HEAD_REF, headRefOid: otherSha, baseRefName: "main", labels: [], files: [{ path: "services/foo/a.ts" }] }
    writeFileSync(join(base, "prs.json"), JSON.stringify([pr]))
    writeFileSync(join(base, "prs.json.one"), JSON.stringify(pr))
    process.env.FAKE_GH_JSON = join(base, "prs.json")
    for (const k of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"]) process.env[k] = "none"
    process.env.GH_CONFIG_DIR = join(base, "ghcfg")
    process.env.HTTPS_PROXY = process.env.https_proxy = process.env.ALL_PROXY = "http://127.0.0.1:9"
    process.env.PATH = `${bin}:${prevPath ?? ""}`
    const body = join(base, "body.md")
    writeFileSync(body, "## Why\nx\n\n## What\ny\n")
    return (flags: string) => decideShell("sess-S", wt.path, `gh pr create --title t --body-file ${body} ${flags}`.trim())
  }

  test("denies a main-based PR whose unit overlaps open PR #4821, naming it and the stacking fix", async () => {
    const create = scenario({ headContainsOther: false })
    for (const flags of ["", "--base main"]) {
      const d = await create(flags)
      expect(d.outcome, flags).toBe("deny")
      expect(d.ruleId, flags).toBe("pr-stack")
      expect(d.message).toContain("4821")
      expect(d.message).toContain(HEAD_REF)
      expect(d.message).toContain(`git rebase --onto origin/${HEAD_REF} origin/main`)
      expect(d.message).toContain(`gh pr create --base ${HEAD_REF}`)
    }
  })

  test("allows the same overlap when the PR is stacked on the other branch (--base <headRef>)", async () => {
    const create = scenario({ headContainsOther: false })
    expect((await create(`--base ${HEAD_REF}`)).outcome).toBe("allow")
  })

  test("allows the overlap when HEAD already contains the other PR's head commit", async () => {
    const create = scenario({ headContainsOther: true })
    expect((await create("")).outcome).toBe("allow")
  })

  test("fails open when the gh lookup fails", async () => {
    const create = scenario({ headContainsOther: false })
    process.env.FAKE_GH_FAIL = "1"
    expect((await create("")).outcome).toBe("allow")
  })
})
