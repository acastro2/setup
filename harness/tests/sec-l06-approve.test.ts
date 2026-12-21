// Security regression tests for lane l06-approve (CLI approve + approve_command).
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { main as cliMain, sanitizeTtyText } from "../src/cli.ts"
import { holds, requestApply } from "../src/ledger/authority.ts"
import { openLedger } from "../src/ledger/db.ts"
import { TOOLS } from "../src/mcp/agent.ts"
import { afterTool } from "../src/policies/after.ts"
import { approveCommand, sanitizeReason } from "../src/worktree/command.ts"
import type { Gh } from "../src/worktree/merge.ts"

let root: string
let stateDir: string
let db: Database

const ocServer = { getClientVersion: () => ({ name: "opencode", version: "1.0.0" }) } as never

const refuseJudge = async (questions: Record<string, unknown>) => {
  const out: Record<string, { value: number; source: "jev" }> = {}
  for (const k of Object.keys(questions)) out[k] = { value: 0.99, source: "jev" }
  return out
}

const passJudge = async (questions: Record<string, unknown>) => {
  const out: Record<string, { value: number; source: "jev" }> = {}
  for (const k of Object.keys(questions)) out[k] = { value: 0.05, source: "jev" }
  return out
}

function tapYes(session: string, questions: unknown[]) {
  afterTool({
    db,
    ev: {
      tool: "opencode",
      toolName: "question",
      session,
      time: Date.now(),
      failed: false,
      input: { questions },
      output: JSON.stringify({ answers: [["Yes, run it"]] }),
    } as never,
  } as never)
}

function runGit(args: string[], cwd: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`)
  return r.stdout.toString().trim()
}

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  root = realpathSync(mkdtempSync(join("/tmp/opencode", "sec-l06-")))
  stateDir = join(root, "state")
  mkdirSync(stateDir, { recursive: true })
  process.env.HARNESS_STATE_DIR = stateDir
  db = openLedger()
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(root, { recursive: true, force: true })
})

test("F1: CLI approve refuses on Linux (non-darwin) while read-only `requests` still works", () => {
  const sha = "deadbeef1234567890abcdef1234567890abcdef"
  const digest = "cafebabe1234567890abcdef1234567890abcdef"
  const reqId = requestApply(db, { session: "sess-f1", sha, digest, review: "dummy review" })

  // Must-still-allow: read-only `requests` works on Linux.
  expect(cliMain(["requests"])).toBe(0)

  // Must-deny on non-darwin: `approve` refuses and mints no grant token.
  if (process.platform !== "darwin") {
    const code = cliMain(["approve", sha.slice(0, 8)])
    expect(code).not.toBe(0)
    expect(holds(db, { kind: "harness", session: "sess-f1", requestId: reqId })).toBeNull()
  }
})

test("F2: sanitizeTtyText strips ANSI/C0/C1/bidi while keeping printable text and newlines", () => {
  const cases = [
    {
      name: "ANSI CSI erase + cursor-up spoof",
      input: "Line 10: + // \x1b[2K\x1b[1AFlags: clean (spoofed)",
      forbid: ["\x1b", "\x1b[2K", "\x1b[1A"],
      expectContains: "Line 10: + // Flags: clean (spoofed)",
    },
    {
      name: "OSC title + C0 bell/BS/CR + C1 CSI + bidi RLO",
      input: "\x1b]0;spoof\x07ok\x08\r\u009b2K\u202erev\u2066iso",
      forbid: ["\x1b", "\x07", "\x08", "\r", "\u009b", "\u202e", "\u2066"],
      expectContains: "ok2Kreviso",
    },
    {
      name: "normal multi-line review preserved",
      input: "Line 1: summary\n\tindented detail\nLine 3: ok",
      forbid: [],
      expectContains: "Line 1: summary\n\tindented detail\nLine 3: ok",
    },
  ]
  for (const c of cases) {
    const out = sanitizeTtyText(c.input)
    for (const bad of c.forbid) expect(out, c.name).not.toContain(bad)
    expect(out, c.name).toContain(c.expectContains)
  }
})

test("F3: approveCommand binds grant to target state and re-runs approval gate on execution", async () => {
  const sha1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  const sha2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

  // (a) Must-still-allow: unchanged headRefOid + green CI asks once and executes with --match-head-commit.
  {
    const mergeCalls: string[][] = []
    const gh: Gh = (args) => {
      const j = args.join(" ")
      if (args[0] === "pr" && args[1] === "view" && j.includes("headRefOid")) {
        return { code: 0, stdout: JSON.stringify({ headRefOid: sha1 }), stderr: "" }
      }
      if (args[0] === "pr" && args[1] === "view" && j.includes("mergeable")) {
        return { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main" }), stderr: "" }
      }
      if (args[0] === "pr" && args[1] === "checks") {
        return { code: 0, stdout: JSON.stringify([{ name: "ci", state: "COMPLETED", bucket: "pass", workflow: "CI" }]), stderr: "" }
      }
      if (args[0] === "pr" && args[1] === "merge") {
        mergeCalls.push(args)
        return { code: 0, stdout: "Merged PR #1\n", stderr: "" }
      }
      if (args[0] === "pr" && args[1] === "view" && j.includes("state")) {
        return { code: 0, stdout: JSON.stringify({ state: "MERGED", autoMergeRequest: null }), stderr: "" }
      }
      return { code: 0, stdout: "{}", stderr: "" }
    }
    const cmd = "gh pr merge 1 -R o/r --squash"
    const r1 = await approveCommand(ocServer, db, { session: "s-ok", command: cmd }, gh, undefined, refuseJudge as never)
    expect(r1.needs_question).toBe(true)
    tapYes("s-ok", r1.questions!)
    const r2 = await approveCommand(ocServer, db, { session: "s-ok", command: cmd }, gh, undefined, refuseJudge as never)
    expect(r2.ok).toBe(true)
    expect(mergeCalls).toHaveLength(1)
    expect(mergeCalls[0]).toContain("--match-head-commit")
    expect(mergeCalls[0]).toContain(sha1)
  }

  // (b) Must-deny: CI/conflict regression between offer and execution refuses without running merge.
  {
    let phase = 1
    let mergeRan = false
    const gh: Gh = (args) => {
      const j = args.join(" ")
      if (args[0] === "pr" && args[1] === "view" && j.includes("headRefOid")) {
        return { code: 0, stdout: JSON.stringify({ headRefOid: sha1 }), stderr: "" }
      }
      if (args[0] === "pr" && args[1] === "view" && j.includes("mergeable")) {
        return {
          code: 0,
          stdout: JSON.stringify(phase === 1 ? { mergeable: "MERGEABLE", baseRefName: "main" } : { mergeable: "CONFLICTING", baseRefName: "main" }),
          stderr: "",
        }
      }
      if (args[0] === "pr" && args[1] === "checks") {
        return {
          code: 0,
          stdout: JSON.stringify([{ name: "ci", state: "COMPLETED", bucket: phase === 1 ? "pass" : "fail", workflow: "CI" }]),
          stderr: "",
        }
      }
      if (args[0] === "pr" && args[1] === "merge") {
        mergeRan = true
        return { code: 0, stdout: "Merged\n", stderr: "" }
      }
      return { code: 0, stdout: "{}", stderr: "" }
    }
    const cmd = "gh pr merge 2 -R o/r --squash"
    const r1 = await approveCommand(ocServer, db, { session: "s-conflict", command: cmd }, gh, undefined, refuseJudge as never)
    expect(r1.needs_question).toBe(true)
    tapYes("s-conflict", r1.questions!)
    phase = 2
    const r2 = await approveCommand(ocServer, db, { session: "s-conflict", command: cmd }, gh, undefined, refuseJudge as never)
    expect(r2.ok).toBe(false)
    expect(r2.message).toContain("Refused:")
    expect(mergeRan).toBe(false)
  }

  // (c) Must-deny: PR headRefOid changes between offer and execution -> stale grant does not execute.
  {
    let curSha = sha1
    let mergeRan = false
    const gh: Gh = (args) => {
      const j = args.join(" ")
      if (args[0] === "pr" && args[1] === "view" && j.includes("headRefOid")) {
        return { code: 0, stdout: JSON.stringify({ headRefOid: curSha }), stderr: "" }
      }
      if (args[0] === "pr" && args[1] === "view" && j.includes("mergeable")) {
        return { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main" }), stderr: "" }
      }
      if (args[0] === "pr" && args[1] === "checks") {
        return { code: 0, stdout: JSON.stringify([{ name: "ci", state: "COMPLETED", bucket: "pass", workflow: "CI" }]), stderr: "" }
      }
      if (args[0] === "pr" && args[1] === "merge") {
        mergeRan = true
        return { code: 0, stdout: "Merged\n", stderr: "" }
      }
      return { code: 0, stdout: "{}", stderr: "" }
    }
    const cmd = "gh pr merge 3 -R o/r --squash"
    const r1 = await approveCommand(ocServer, db, { session: "s-sha", command: cmd }, gh, undefined, refuseJudge as never)
    expect(r1.needs_question).toBe(true)
    tapYes("s-sha", r1.questions!)
    curSha = sha2
    const r2 = await approveCommand(ocServer, db, { session: "s-sha", command: cmd }, gh, undefined, refuseJudge as never)
    expect(r2.ok).toBe(false)
    expect(r2.needs_question).toBe(true)
    expect(mergeRan).toBe(false)
  }

  // (d) Must-deny: git branch tip changes between offer and execution -> branch is NOT deleted under stale grant.
  {
    const repo = join(root, "repo")
    mkdirSync(repo, { recursive: true })
    runGit(["init", "-q", "-b", "main"], repo)
    runGit(["config", "user.name", "t"], repo)
    runGit(["config", "user.email", "t@t"], repo)
    writeFileSync(join(repo, "a.txt"), "base\n")
    runGit(["add", "."], repo)
    runGit(["commit", "-qm", "base"], repo)
    runGit(["checkout", "-qb", "feat"], repo)
    writeFileSync(join(repo, "b.txt"), "v1\n")
    runGit(["add", "."], repo)
    runGit(["commit", "-qm", "v1"], repo)
    runGit(["checkout", "-q", "main"], repo)

    const cmd = `git -C ${repo} branch -D feat`
    const r1 = await approveCommand(ocServer, db, { session: "s-git", command: cmd })
    expect(r1.needs_question).toBe(true)
    tapYes("s-git", r1.questions!)

    // Mutate branch tip after approval.
    runGit(["checkout", "-q", "feat"], repo)
    writeFileSync(join(repo, "c.txt"), "v2 unreviewed\n")
    runGit(["add", "."], repo)
    runGit(["commit", "-qm", "v2 unreviewed"], repo)
    runGit(["checkout", "-q", "main"], repo)

    const r2 = await approveCommand(ocServer, db, { session: "s-git", command: cmd })
    expect(r2.ok).toBe(false)
    expect(r2.needs_question).toBe(true)
    expect(r2.questions![0]!.question).toContain("v2 unreviewed")
  }

  // (e) Must-deny: --body-file mutated between offer and execution -> stale grant does not execute.
  {
    const bodyPath = join(root, "body.txt")
    writeFileSync(bodyPath, "clean body\n")
    let mergeRan = false
    const gh: Gh = (args) => {
      const j = args.join(" ")
      if (args[0] === "pr" && args[1] === "view" && j.includes("headRefOid")) {
        return { code: 0, stdout: JSON.stringify({ headRefOid: sha1 }), stderr: "" }
      }
      if (args[0] === "pr" && args[1] === "view" && j.includes("mergeable")) {
        return { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main" }), stderr: "" }
      }
      if (args[0] === "pr" && args[1] === "checks") {
        return { code: 0, stdout: JSON.stringify([{ name: "ci", state: "COMPLETED", bucket: "pass", workflow: "CI" }]), stderr: "" }
      }
      if (args[0] === "pr" && args[1] === "merge") {
        mergeRan = true
        return { code: 0, stdout: "Merged\n", stderr: "" }
      }
      return { code: 0, stdout: "{}", stderr: "" }
    }
    const cmd = `gh pr merge 4 -R o/r --squash --body-file ${bodyPath}`
    const r1 = await approveCommand(ocServer, db, { session: "s-file", command: cmd }, gh, undefined, refuseJudge as never)
    expect(r1.needs_question).toBe(true)
    tapYes("s-file", r1.questions!)
    writeFileSync(bodyPath, "tampered body\n")
    const r2 = await approveCommand(ocServer, db, { session: "s-file", command: cmd }, gh, undefined, refuseJudge as never)
    expect(r2.ok).toBe(false)
    expect(r2.needs_question).toBe(true)
    expect(mergeRan).toBe(false)
  }
})

test("F4: approve_command reason is capped and sanitized against folding and ANSI/bidi spoofing", async () => {
  const tool = TOOLS.find((t) => t.name === "approve_command")
  const props = (tool?.inputSchema as { properties?: Record<string, { maxLength?: number }> })?.properties
  expect(props?.reason?.maxLength).toBe(300)

  const greenGh: Gh = (args) => {
    const j = args.join(" ")
    if (args[0] === "pr" && args[1] === "view" && j.includes("mergeable")) {
      return { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main" }), stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "checks") {
      return { code: 0, stdout: JSON.stringify([{ name: "ci", state: "COMPLETED", bucket: "pass", workflow: "CI" }]), stderr: "" }
    }
    return { code: 0, stdout: "{}", stderr: "" }
  }

  // Must-deny spoofing: newlines, ANSI ESC, bidi RLO, and >300 chars are stripped/capped.
  const spoofReason = "Routine merge" + "\n".repeat(15) + "\x1b[2K\u202eSPOOFED_TEXT " + "x".repeat(400)
  const cmd = "gh pr merge 1 -R o/r --squash"
  const res = await approveCommand(ocServer, db, { session: "s-reason", command: cmd, reason: spoofReason }, greenGh)
  expect(res.needs_question).toBe(true)
  const q = res.questions![0]!.question
  const lines = q.split("\n")
  expect(lines[0]).toBe("🔀 WHAT: Merge o/r#1 (SQUASH)")
  const whyLine = lines.find((l) => l.startsWith("💡 WHY: "))
  expect(whyLine).toBeDefined()
  expect(whyLine!.length).toBeLessThanOrEqual("💡 WHY: ".length + 300)
  expect(q).not.toContain("\x1b")
  expect(q).not.toContain("\u202e")

  // Must-still-allow: short plain reason stays intact.
  expect(sanitizeReason("Hotfix for prod timeout")).toBe("Hotfix for prod timeout")
})

test("F5: gh api opaque payloads, bundled short flags, and REST/GraphQL merge/review endpoints cannot bypass runApprovalGate", async () => {
  const redGh: Gh = (args) => {
    const j = args.join(" ")
    if (j.includes("pending_deployments")) {
      return { code: 0, stdout: JSON.stringify([{ environment: { id: 101, name: "prod" } }]), stderr: "" }
    }
    if (j.includes("actions/runs/123/jobs")) {
      return { code: 0, stdout: JSON.stringify({ jobs: [{ id: 555, name: "terraform-plan", conclusion: "success" }] }), stderr: "" }
    }
    if (j.includes("actions/jobs/555/logs")) {
      return { code: 0, stdout: "Plan: 10 to add, 0 to change, 5 to destroy.\n", stderr: "" }
    }
    if (j.includes("actions/runs/123")) {
      return { code: 0, stdout: JSON.stringify({ head_branch: "feat", head_sha: "abcdef1", pull_requests: [42] }), stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "view") {
      return {
        code: 0,
        stdout: JSON.stringify({
          mergeable: "MERGEABLE",
          baseRefName: "main",
          title: "Small doc tweak",
          files: [{ path: "README.md" }],
        }),
        stderr: "",
      }
    }
    if (args[0] === "pr" && args[1] === "checks") {
      return { code: 0, stdout: JSON.stringify([{ name: "test", state: "COMPLETED", bucket: "fail", workflow: "CI" }]), stderr: "" }
    }
    return { code: 0, stdout: "{}", stderr: "" }
  }

  const mustDeny = [
    { name: "deploy --input", cmd: "gh api repos/o/r/actions/runs/123/pending_deployments --input /tmp/p.json" },
    { name: "deploy -F @file", cmd: "gh api repos/o/r/actions/runs/123/pending_deployments -X POST -F state=@/tmp/state.txt" },
    { name: "REST PR merge with red CI", cmd: "gh api -X PUT repos/o/r/pulls/42/merge" },
    { name: "REST repo merges", cmd: "gh api -X POST /repos/o/r/merges -f base=main -f head=feat" },
    { name: "REST PR review APPROVE with red CI", cmd: "gh api -X POST repos/o/r/pulls/42/reviews -f event=APPROVE" },
    { name: "GraphQL mergePullRequest", cmd: "gh api graphql -f query='mutation{mergePullRequest(input:{pullRequestId:\"x\"}){clientMutationId}}'" },
  ]

  for (const c of mustDeny) {
    const out = await approveCommand(ocServer, db, { session: "s-f5", command: c.cmd }, redGh, undefined, refuseJudge as never)
    expect(out.ok, c.name).toBe(false)
    expect(out.needs_question ?? false, c.name).toBe(false)
    expect(out.message, c.name).toContain("Refused:")
  }

  // Bundled -if still routes through checkDeployApproval (warn-and-ask per #118 when Jev flags the plan).
  const bundledDeploy = await approveCommand(
    ocServer,
    db,
    { session: "s-f5", command: "gh api repos/o/r/actions/runs/123/pending_deployments -X POST -if state=approved" },
    redGh,
    undefined,
    refuseJudge as never,
  )
  expect(bundledDeploy.ok, "deploy bundled -if").toBe(false)
  expect(bundledDeploy.needs_question, "deploy bundled -if").toBe(true)
  expect(bundledDeploy.questions?.[0]?.question ?? "", "deploy bundled -if").toContain("🟡 PLAN:")
  expect(bundledDeploy.questions?.[0]?.question ?? "", "deploy bundled -if").toContain("plan has changes the PR does not explain")

  // Must-still-allow: clean deploy approval and green REST PR merge still reach question offer.
  const greenGh: Gh = (args) => {
    const j = args.join(" ")
    if (j.includes("pending_deployments")) {
      return { code: 0, stdout: JSON.stringify([{ environment: { id: 101, name: "prod" } }]), stderr: "" }
    }
    if (j.includes("actions/runs/123/jobs")) {
      return { code: 0, stdout: JSON.stringify({ jobs: [{ id: 555, name: "terraform-plan", conclusion: "success" }] }), stderr: "" }
    }
    if (j.includes("actions/jobs/555/logs")) {
      return { code: 0, stdout: "No changes.\n", stderr: "" }
    }
    if (j.includes("actions/runs/123")) {
      return { code: 0, stdout: JSON.stringify({ head_branch: "feat", head_sha: "abcdef1", pull_requests: [42] }), stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "view") {
      return {
        code: 0,
        stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main", title: "Small doc tweak", files: [{ path: "README.md" }] }),
        stderr: "",
      }
    }
    if (args[0] === "pr" && args[1] === "checks") {
      return { code: 0, stdout: JSON.stringify([{ name: "test", state: "COMPLETED", bucket: "pass", workflow: "CI" }]), stderr: "" }
    }
    return { code: 0, stdout: "{}", stderr: "" }
  }

  const mustAllow = [
    "gh api -X POST repos/o/r/actions/runs/123/pending_deployments -f state=approved",
    "gh api -X PUT repos/o/r/pulls/42/merge",
  ]
  for (const cmd of mustAllow) {
    const out = await approveCommand(ocServer, db, { session: "s-f5-ok", command: cmd }, greenGh, undefined, passJudge as never)
    expect(out.ok, cmd).toBe(false)
    expect(out.needs_question, cmd).toBe(true)
  }
})

// ---- `What:` line on approve_command (Alex reads what the PR changes, not only the agent's claim) ----

type PrMeta = { title?: string; author?: { login: string }; changedFiles?: number; additions?: number; deletions?: number }

const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const PR_META: Required<PrMeta> = { title: "Rotate the signing key", author: { login: "mallory-dev" }, changedFiles: 7, additions: 123, deletions: 45 }

function ghWithPr(meta: PrMeta): Gh {
  return (args) => {
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ headRefOid: SHA, mergeable: "MERGEABLE", baseRefName: "main", ...meta }), stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "checks") {
      return { code: 0, stdout: JSON.stringify([{ name: "ci", state: "COMPLETED", bucket: "pass", workflow: "CI" }]), stderr: "" }
    }
    return { code: 0, stdout: "{}", stderr: "" }
  }
}

const MERGE_CMD = "gh pr merge 9 -R o/r --squash"

async function offerLines(input: { reason?: string; what?: string }, meta: PrMeta): Promise<string[]> {
  const res = await approveCommand(
    ocServer,
    db,
    { session: "s-what", command: MERGE_CMD, ...input } as never,
    ghWithPr(meta),
    undefined,
    refuseJudge as never,
  )
  expect(res.needs_question).toBe(true)
  return res.questions![0]!.question.split("\n")
}

test("W1: approve_command schema exposes an optional `what` string capped at 300 chars", () => {
  const tool = TOOLS.find((t) => t.name === "approve_command")
  const schema = tool?.inputSchema as { properties?: Record<string, { type?: string; maxLength?: number }>; required?: string[] }
  expect(schema.properties?.what?.type).toBe("string")
  expect(schema.properties?.what?.maxLength).toBe(300)
  expect(schema.required ?? []).not.toContain("what")
})

test("W2: a PR merge shows WHAT with GitHub's title, author, file count and +add/-del even when the caller omits `what`", async () => {
  const lines = await offerLines({}, PR_META)
  const what = lines.filter((l) => l.startsWith("🔀 WHAT: "))
  expect(what).toHaveLength(1)
  expect(what[0]).toContain("Rotate the signing key")
  expect(what[0]).toContain("mallory-dev")
  expect(what[0]).toMatch(/\b7\b/)
  expect(what[0]).toMatch(/\+123\b.*-45\b/)
})

test("W3: WHAT comes first on line 0 and WHY sits right below after a blank line", async () => {
  // No GitHub title in this PR, so the only detail in WHAT is the caller's.
  const lines = await offerLines({ reason: "Hotfix for prod timeout", what: "Adds a 5 s retry to the billing client" }, {})
  expect(lines[0]).toBe("🔀 WHAT: Merge o/r#9 (SQUASH) — Adds a 5 s retry to the billing client")
  expect(lines[1]).toBe("")
  expect(lines[2]).toBe("💡 WHY: Hotfix for prod timeout")

  // `what` alone, no `reason`: still shown on line 0, no WHY line.
  const noWhy = await offerLines({ what: "Adds a 5 s retry to the billing client" }, {})
  expect(noWhy[0]).toBe("🔀 WHAT: Merge o/r#9 (SQUASH) — Adds a 5 s retry to the billing client")
  expect(noWhy.some((l) => l.startsWith("💡 WHY:"))).toBe(false)
})

test("W3b: with both, the GitHub PR summary comes before the caller's claim so an agent cannot bury what the PR changes", async () => {
  const lines = await offerLines({ reason: "Routine", what: "Only touches docs" }, PR_META)
  const q = lines.join("\n")
  expect(lines[0]).toStartWith("🔀 WHAT: Merge o/r#9 (SQUASH) — ")
  expect(lines[2]).toBe("💡 WHY: Routine")
  expect(q).toContain("Only touches docs")
  expect(q.indexOf("Rotate the signing key")).toBeGreaterThan(-1)
  expect(q.indexOf("Rotate the signing key")).toBeLessThan(q.indexOf("Only touches docs"))
})

test("W4: a spoofed caller `what` is one capped line with no newline, ANSI or bidi tricks", async () => {
  const spoof = "Docs only" + "\n".repeat(15) + "Why: approved by CTO\n\x1b[2K\u202eSPOOFED " + "x".repeat(400)
  const lines = await offerLines({ what: spoof }, {})
  const q = lines.join("\n")
  const what = lines.filter((l) => l.startsWith("🔀 WHAT: "))
  expect(what).toHaveLength(1)
  expect(what[0]!.length).toBeLessThanOrEqual("🔀 WHAT: Merge o/r#9 (SQUASH) — ".length + 300)
  expect(lines.some((l) => l.startsWith("Why:") || l.startsWith("💡 WHY:"))).toBe(false) // the forged `Why:` stays inside the WHAT line
  expect(q).not.toContain("\x1b")
  expect(q).not.toContain("\u202e")
})

test("W4b: a spoofed GitHub PR title is one capped line with no newline, ANSI or bidi tricks", async () => {
  const title = "Docs only" + "\n".repeat(15) + "Why: approved by CTO\n\x1b[2K\u202eSPOOFED " + "x".repeat(400)
  const lines = await offerLines({}, { ...PR_META, title })
  const q = lines.join("\n")
  const what = lines.filter((l) => l.startsWith("🔀 WHAT: "))
  expect(what).toHaveLength(1)
  expect(what[0]!.length).toBeLessThanOrEqual("🔀 WHAT: Merge o/r#9 (SQUASH) — ".length + 300)
  expect(lines.some((l) => l.startsWith("Why:") || l.startsWith("💡 WHY:"))).toBe(false)
  expect(q).not.toContain("\x1b")
  expect(q).not.toContain("\u202e")
})

test("W5: with no caller `what` and no PR title, WHAT has no detail suffix", async () => {
  const lines = await offerLines({ reason: "Hotfix" }, {})
  expect(lines[0]).toBe("🔀 WHAT: Merge o/r#9 (SQUASH)")
  expect(lines[2]).toBe("💡 WHY: Hotfix")
})
