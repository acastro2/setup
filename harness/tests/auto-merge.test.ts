// Secure Jev-based auto-merge gate in approve_command: hard Layer 1 guardrails, fail-closed Layer 2 Jev risk scoring, and --match-head-commit pinning.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import type { Answer, judge } from "../src/judgment.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession, verifyChain } from "../src/ledger/journal.ts"
import { seed, setMode } from "../src/ledger/registry.ts"
import {
  AUTO_MERGE_HOURLY_CAP,
  AUTO_MERGE_JUDGE_TIMEOUT_MS,
  AUTO_MERGE_MAX_FILES,
  AUTO_MERGE_MAX_LINES,
  AUTO_MERGE_MIN_COMPLETE,
  evaluateAutoMerge,
  isSensitivePath,
  withMatchHeadCommit,
} from "../src/worktree/auto-merge.ts"
import { approveCommand } from "../src/worktree/command.ts"
import type { Gh } from "../src/worktree/merge.ts"

const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567"
const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba98"
const BT_REPO = "ChamberlainGroup-myQ-Shared/bt-hub"
const SKILLS_REPO = "acastro2/alex-skills"

let dir: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-auto-merge-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  db = openLedger()
  seed(db)
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_DISABLE
  rmSync(dir, { recursive: true, force: true })
})

function makeQuestionServer(name = "opencode"): Server {
  return {
    getClientVersion: () => ({ name, version: "1.0.0" }),
    getClientCapabilities: () => ({}),
  } as unknown as Server
}

interface PrOverrides {
  state?: string
  isDraft?: boolean
  mergeable?: string
  baseRefName?: string
  headRefOid?: string
  authorLogin?: string
  title?: string
  additions?: number
  deletions?: number
  files?: Array<{ path: string }>
  diff?: string
  mergeQueue?: boolean
}

function makeFakeGh(overrides: PrOverrides = {}, calls: string[][] = []): Gh {
  const {
    state = "OPEN",
    isDraft = false,
    mergeable = "MERGEABLE",
    baseRefName = "main",
    headRefOid = HEAD_SHA,
    authorLogin = "alexandre-castro_myqops",
    title = "docs: tighten README wording",
    additions = 12,
    deletions = 4,
    files = [{ path: "docs/README.md" }],
    diff = "diff --git a/docs/README.md b/docs/README.md\n+Clarify install step.\n",
    mergeQueue = false,
  } = overrides

  return (args) => {
    calls.push(args)
    if (args[0] === "auth") {
      return { code: 1, stdout: "", stderr: "" }
    }
    if (args[0] === "api" && args[1] === "graphql") {
      return {
        code: 0,
        stdout: JSON.stringify({
          data: { repository: { mergeQueue: mergeQueue ? { id: "MQ_1" } : null } },
        }),
        stderr: "",
      }
    }
    if (args[0] === "pr" && args[1] === "checks") {
      return {
        code: 0,
        stdout: JSON.stringify([
          { name: "lint", state: "SUCCESS", bucket: "pass", workflow: "CI" },
          { name: "docs", state: "SKIPPED", bucket: "skipping", workflow: "CI" },
        ]),
        stderr: "",
      }
    }
    if (args[0] === "pr" && args[1] === "diff") {
      return { code: 0, stdout: diff, stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "view") {
      const jsonIdx = args.indexOf("--json")
      const fields = jsonIdx >= 0 ? args[jsonIdx + 1] ?? "" : ""
      if (fields === "state,autoMergeRequest") {
        return { code: 0, stdout: JSON.stringify({ state: "MERGED", autoMergeRequest: null }), stderr: "" }
      }
      if (fields === "mergeable,baseRefName") {
        return { code: 0, stdout: JSON.stringify({ mergeable, baseRefName }), stderr: "" }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          state,
          isDraft,
          mergeable,
          baseRefName,
          headRefOid,
          author: { login: authorLogin },
          title,
          additions,
          deletions,
          files,
        }),
        stderr: "",
      }
    }
    if (args[0] === "pr" && args[1] === "merge") {
      return { code: 0, stdout: "Merged", stderr: "" }
    }
    return { code: 0, stdout: "", stderr: "" }
  }
}

function makeLowRiskJudge(onCall?: (state: string) => void): typeof judge {
  return async (_qs, state) => {
    onCall?.(state)
    return {
      risk: { value: 0.08, source: "jev" },
      blast_radius: { value: 0.1, source: "jev" },
      logic_change: { value: 0.12, source: "jev" },
      reversibility: { value: 0.05, source: "jev" },
      complete: { value: 0.92, source: "jev" },
    }
  }
}

function journalEvents(event: string): Array<{ outcome: string | null; rule_id: string | null; data: Record<string, unknown> }> {
  const rows = db
    .query("select outcome, rule_id, data_json from journal where event = ? order by seq asc")
    .all(event) as Array<{ outcome: string | null; rule_id: string | null; data_json: string }>
  return rows.map((r) => ({ outcome: r.outcome, rule_id: r.rule_id, data: JSON.parse(r.data_json) }))
}

test("happy path: auto-merges allowlisted BT PR directly, pins --match-head-commit, and journals audit rows", async () => {
  const calls: string[][] = []
  let judgeState = ""
  const out = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s1", command: `gh pr merge 42 -R ${BT_REPO} --squash`, reason: "docs tweak" },
    makeFakeGh({}, calls),
    undefined,
    makeLowRiskJudge((s) => (judgeState = s)),
  )

  expect(out.ok).toBe(true)
  expect(out.needs_question).toBeUndefined()
  expect(out.message).toContain(`Auto-merged by Jev (risk 0.08, complete 0.92, head ${HEAD_SHA.slice(0, 7)}).`)

  const mergeCall = calls.find((a) => a[0] === "pr" && a[1] === "merge")
  expect(mergeCall).toBeDefined()
  expect(mergeCall).toContain("--match-head-commit")
  expect(mergeCall).toContain(HEAD_SHA)

  // State sent to Jev must carry bounded diff & metadata and never PR body/comments.
  const parsedState = JSON.parse(judgeState) as Record<string, unknown>
  expect(parsedState.repo).toBe(BT_REPO)
  expect(parsedState.body).toBeUndefined()
  expect(parsedState.comments).toBeUndefined()

  const autoRows = journalEvents("merge.auto")
  expect(autoRows).toHaveLength(1)
  expect(autoRows[0]!.rule_id).toBe("auto-merge")
  expect(autoRows[0]!.data).toMatchObject({ repo: BT_REPO, pr: 42, head_sha: HEAD_SHA, p: 0.08 })

  const approvedRows = journalEvents("command.approved")
  expect(approvedRows).toHaveLength(1)
  expect(approvedRows[0]!.data).toMatchObject({ auto: true, auto_p: 0.08, head_sha: HEAD_SHA })
  expect(verifyChain(db).ok).toBe(true)
})

test("--admin is allowed on Builder Tools repo with green CI, but falls back to asking Alex on acastro2/alex-skills", async () => {
  const btCalls: string[][] = []
  const btOut = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s1", command: `gh pr merge 10 -R ${BT_REPO} --squash --admin` },
    makeFakeGh({}, btCalls),
    undefined,
    makeLowRiskJudge(),
  )
  expect(btOut.ok).toBe(true)
  expect(btOut.needs_question).toBeUndefined()
  expect(btOut.message).toContain("Auto-merged by Jev")
  expect(btCalls.some((a) => a[0] === "pr" && a[1] === "merge" && a.includes("--admin"))).toBe(true)

  let skillsJudgeCalls = 0
  const skillsCalls: string[][] = []
  const skillsOut = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s1", command: `gh pr merge 11 -R ${SKILLS_REPO} --squash --admin` },
    makeFakeGh({ authorLogin: "acastro2" }, skillsCalls),
    undefined,
    makeLowRiskJudge(() => skillsJudgeCalls++),
  )
  expect(skillsOut.ok).toBe(false)
  expect(skillsOut.needs_question).toBe(true)
  expect(skillsJudgeCalls).toBe(0)
  expect(skillsCalls.some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false)

  const skipped = journalEvents("merge.auto_skipped")
  expect(skipped).toHaveLength(1)
  expect(skipped[0]!.data).toMatchObject({ repo: SKILLS_REPO, pr: 11, reason: "admin_not_allowed" })
})

test("Layer 1 hard rejections fall back to asking Alex without calling Jev", async () => {
  // 1. Non-allowlisted repo: zero extra gh calls and zero Jev calls.
  let judgeCalls = 0
  const otherCalls: string[][] = []
  const nonAllow = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s1", command: "gh pr merge 5 -R acme/app --squash" },
    makeFakeGh({}, otherCalls),
    undefined,
    makeLowRiskJudge(() => judgeCalls++),
  )
  expect(nonAllow.needs_question).toBe(true)
  expect(judgeCalls).toBe(0)
  expect(otherCalls.some((a) => a[0] === "pr" && a[1] === "diff")).toBe(false)
  // auto-merge's PR metadata read (isDraft,...); the approve_command head-SHA binding read is expected
  expect(otherCalls.some((a) => a[0] === "pr" && a[1] === "view" && a.join(" ").includes("isDraft"))).toBe(false)

  // 2. Sensitive paths (always blocked on BT_REPO)
  const sensitivePaths = [
    ".github/workflows/ci.yml",
    "infra/main.tf",
    "harness/src/core.ts",
    "src/auth/login.ts",
  ]
  for (const p of sensitivePaths) {
    expect(isSensitivePath(p)).toBe(true)
    const out = await approveCommand(
      makeQuestionServer(),
      db,
      { session: "s1", command: `gh pr merge 20 -R ${BT_REPO} --squash` },
      makeFakeGh({ files: [{ path: p }] }),
      undefined,
      makeLowRiskJudge(() => judgeCalls++),
    )
    expect(out.needs_question).toBe(true)
  }

  // Manifests/lockfiles/Dockerfiles are blocked on acastro2/alex-skills too (and on bt-*: see the deps/Docker test below)
  const skillsPkg = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s1", command: `gh pr merge 201 -R ${SKILLS_REPO} --squash` },
    makeFakeGh({ authorLogin: "acastro2", files: [{ path: "package.json" }] }),
    undefined,
    makeLowRiskJudge(() => judgeCalls++),
  )
  expect(skillsPkg.needs_question).toBe(true)

  // 3. Diff > 1000 lines
  const bigLines = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s1", command: `gh pr merge 21 -R ${BT_REPO} --squash` },
    makeFakeGh({ additions: 600, deletions: 401 }),
    undefined,
    makeLowRiskJudge(() => judgeCalls++),
  )
  expect(bigLines.needs_question).toBe(true)

  // 4. > 40 files
  const manyFiles = Array.from({ length: 41 }, (_, i) => ({ path: `docs/file-${i}.md` }))
  const tooMany = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s1", command: `gh pr merge 22 -R ${BT_REPO} --squash` },
    makeFakeGh({ files: manyFiles }),
    undefined,
    makeLowRiskJudge(() => judgeCalls++),
  )
  expect(tooMany.needs_question).toBe(true)

  // 5. Foreign author
  const foreign = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s1", command: `gh pr merge 23 -R ${BT_REPO} --squash` },
    makeFakeGh({ authorLogin: "dependabot[bot]" }),
    undefined,
    makeLowRiskJudge(() => judgeCalls++),
  )
  expect(foreign.needs_question).toBe(true)

  // 6. Draft PR
  const draft = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s1", command: `gh pr merge 24 -R ${BT_REPO} --squash` },
    makeFakeGh({ isDraft: true }),
    undefined,
    makeLowRiskJudge(() => judgeCalls++),
  )
  expect(draft.needs_question).toBe(true)

  // 7. Hourly cap (>= 15 merge.auto in last hour)
  upsertSession(db, { id: "s1", tool: "unknown" })
  for (let i = 0; i < 15; i++) {
    append(db, { session_id: "s1", event: "merge.auto", outcome: "allow", rule_id: "auto-merge", data: { pr: i + 1 } })
  }
  const capped = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s1", command: `gh pr merge 25 -R ${BT_REPO} --squash` },
    makeFakeGh(),
    undefined,
    makeLowRiskJudge(() => judgeCalls++),
  )
  expect(capped.needs_question).toBe(true)
  expect(judgeCalls).toBe(0)

  const reasons = journalEvents("merge.auto_skipped").map((r) => r.data.reason)
  expect(reasons).toContain("sensitive_path")
  expect(reasons).toContain("diff_too_large")
  expect(reasons).toContain("too_many_files")
  expect(reasons).toContain("author_not_allowed")
  expect(reasons).toContain("draft")
  expect(reasons).toContain("hourly_cap")
})

// Rule (Alex, 2026-12-18): dependency manifests, lockfiles and Dockerfiles change what runs in production,
// so a human taps for them on every repo, bt-* included.
const DEP_DOCKER_PATHS = [
  "package.json",
  "package-lock.json",
  "bun.lock",
  "go.mod",
  "Cargo.toml",
  "Dockerfile",
  "docker-compose.yml",
  "services/api/Dockerfile",
]

test.each(DEP_DOCKER_PATHS)("Given a bt-* PR that touches %s, when evaluated, then it is skipped as sensitive_path", async (path) => {
  expect(isSensitivePath(path)).toBe(true)
  for (const repo of [BT_REPO, "ChamberlainGroup-myQ-Shared/builder-hub"]) {
    const res = await evaluateAutoMerge(db, {
      session: "s-deps",
      repo,
      pr: "7",
      admin: false,
      run: makeFakeGh({ files: [{ path: "src/a.ts" }, { path }] }),
      runJudge: makeLowRiskJudge(),
    })
    expect(res).toEqual({ decision: "skip", reason: "sensitive_path" })
  }
})

test("Given a bt-* PR that touches only source files, when evaluated, then it is still approved", async () => {
  const res = await evaluateAutoMerge(db, {
    session: "s-deps-ok",
    repo: BT_REPO,
    pr: "8",
    admin: false,
    run: makeFakeGh({ files: [{ path: "src/a.ts" }, { path: "docs/README.md" }] }),
    runJudge: makeLowRiskJudge(),
  })
  expect(res.decision).toBe("approve")
})

test("tuned caps: BT 20 files / 500 lines, 5 prior merges, and complete = 0.65 all auto-merge", async () => {
  expect(AUTO_MERGE_HOURLY_CAP).toBe(15)
  expect(AUTO_MERGE_MAX_FILES).toBe(40)
  expect(AUTO_MERGE_MAX_LINES).toBe(1000)
  expect(AUTO_MERGE_MIN_COMPLETE).toBe(0.65)
  expect(AUTO_MERGE_JUDGE_TIMEOUT_MS).toBe(10_000)

  upsertSession(db, { id: "s-tuned", tool: "opencode" })
  for (let i = 0; i < 5; i++) {
    append(db, { session_id: "s-tuned", event: "merge.auto", outcome: "allow", rule_id: "auto-merge", data: { pr: i + 1 } })
  }

  const files = Array.from({ length: 20 }, (_, i) => ({ path: `src/mod-${i}.ts` }))
  const out = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s-tuned", command: `gh pr merge 88 -R ${BT_REPO} --squash` },
    makeFakeGh({ files, additions: 300, deletions: 200 }),
    undefined,
    async () => ({
      risk: { value: 0.08, source: "jev" },
      blast_radius: { value: 0.25, source: "jev" },
      logic_change: { value: 0.9, source: "jev" },
      reversibility: { value: 0.11, source: "jev" },
      complete: { value: 0.65, source: "jev" },
    }),
  )
  expect(out.ok).toBe(true)
  expect(out.needs_question).toBeUndefined()
  expect(out.message).toContain("complete 0.65")
})

test("Layer 2 fail-closed: fallback source, complete < 0.65, risk > 0.20, or blast_radius/reversibility > 0.30 falls back to asking Alex", async () => {
  const cases: Array<{ name: string; answers: Record<string, Answer>; expectedReason: string; expectIncompleteNote?: string }> = [
    {
      name: "fallback",
      answers: {
        risk: { value: 0.05, source: "fallback" },
        blast_radius: { value: 0.05, source: "jev" },
        logic_change: { value: 0.05, source: "jev" },
        reversibility: { value: 0.05, source: "jev" },
        complete: { value: 0.92, source: "jev" },
      },
      expectedReason: "jev_unsure",
    },
    {
      name: "complete_fallback",
      answers: {
        risk: { value: 0.05, source: "jev" },
        blast_radius: { value: 0.05, source: "jev" },
        logic_change: { value: 0.05, source: "jev" },
        reversibility: { value: 0.05, source: "jev" },
        complete: { value: 0.92, source: "fallback" },
      },
      expectedReason: "jev_unsure",
    },
    {
      name: "incomplete",
      answers: {
        risk: { value: 0.05, source: "jev" },
        blast_radius: { value: 0.05, source: "jev" },
        logic_change: { value: 0.05, source: "jev" },
        reversibility: { value: 0.05, source: "jev" },
        complete: { value: 0.45, source: "jev" },
      },
      expectedReason: "jev_incomplete",
      expectIncompleteNote: "🟡 JEV: skipped auto-merge — not sure this PR is complete (0.45)",
    },
    {
      name: "risk_high",
      answers: {
        risk: { value: 0.25, source: "jev" },
        blast_radius: { value: 0.1, source: "jev" },
        logic_change: { value: 0.1, source: "jev" },
        reversibility: { value: 0.1, source: "jev" },
        complete: { value: 0.92, source: "jev" },
      },
      expectedReason: "jev_risk",
    },
    {
      name: "factor_high",
      answers: {
        risk: { value: 0.1, source: "jev" },
        blast_radius: { value: 0.35, source: "jev" },
        logic_change: { value: 0.1, source: "jev" },
        reversibility: { value: 0.1, source: "jev" },
        complete: { value: 0.92, source: "jev" },
      },
      expectedReason: "jev_risk",
    },
  ]

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]!
    const calls: string[][] = []
    const out = await approveCommand(
      makeQuestionServer(),
      db,
      { session: "s1", command: `gh pr merge ${30 + i} -R ${BT_REPO} --squash` },
      makeFakeGh({}, calls),
      undefined,
      async () => c.answers,
    )
    expect(out.ok).toBe(false)
    expect(out.needs_question).toBe(true)
    expect(calls.some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false)
    if (c.expectIncompleteNote) {
      expect(out.questions![0]!.question).toContain(c.expectIncompleteNote)
    }
  }

  const skipped = journalEvents("merge.auto_skipped")
  expect(skipped.map((r) => r.data.reason)).toEqual(["jev_unsure", "jev_unsure", "jev_incomplete", "jev_risk", "jev_risk"])
  expect(skipped[2]!.data).toMatchObject({ reason: "jev_incomplete", complete: 0.45 })
})

test("open workstream objective is passed in Jev state while PR body and comments stay absent", async () => {
  upsertSession(db, { id: "s-obj", tool: "opencode" })
  db.query("insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'active', ?)").run(
    "ws-obj",
    "s-obj",
    BT_REPO,
    "Docs refresh",
    "Update install guide and wire CLI help text",
    Date.now(),
  )

  let judgeState = ""
  const out = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s-obj", command: `gh pr merge 45 -R ${BT_REPO} --squash` },
    makeFakeGh(),
    undefined,
    makeLowRiskJudge((s) => (judgeState = s)),
  )

  expect(out.ok).toBe(true)
  const parsedState = JSON.parse(judgeState) as Record<string, unknown>
  expect(parsedState.objective).toBe("Update install guide and wire CLI help text")
  expect(parsedState.body).toBeUndefined()
  expect(parsedState.comments).toBeUndefined()
})

test("advise mode journals merge.auto_eligible with would_auto_merge: true and still asks Alex", async () => {
  setMode(db, "auto-merge", "advise")
  const calls: string[][] = []
  const out = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s1", command: `gh pr merge 50 -R ${BT_REPO} --squash` },
    makeFakeGh({}, calls),
    undefined,
    makeLowRiskJudge(),
  )

  expect(out.ok).toBe(false)
  expect(out.needs_question).toBe(true)
  expect(calls.some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false)

  const eligible = journalEvents("merge.auto_eligible")
  expect(eligible).toHaveLength(1)
  expect(eligible[0]!.rule_id).toBe("auto-merge")
  expect(eligible[0]!.data).toMatchObject({ repo: BT_REPO, pr: 50, would_auto_merge: true, head_sha: HEAD_SHA, p: 0.08 })
})

test("off mode and HARNESS_DISABLE=auto-merge skip auto-merge completely and ask Alex", async () => {
  setMode(db, "auto-merge", "off")
  let judgeCalls = 0
  const offOut = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s1", command: `gh pr merge 60 -R ${BT_REPO} --squash` },
    makeFakeGh(),
    undefined,
    makeLowRiskJudge(() => judgeCalls++),
  )
  expect(offOut.needs_question).toBe(true)
  expect(judgeCalls).toBe(0)

  setMode(db, "auto-merge", "enforce")
  process.env.HARNESS_DISABLE = "auto-merge"
  const envOffOut = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s1", command: `gh pr merge 61 -R ${BT_REPO} --squash` },
    makeFakeGh(),
    undefined,
    makeLowRiskJudge(() => judgeCalls++),
  )
  expect(envOffOut.needs_question).toBe(true)
  expect(judgeCalls).toBe(0)
  expect(journalEvents("merge.auto")).toHaveLength(0)
  expect(journalEvents("merge.auto_eligible")).toHaveLength(0)
})

test("merge queue -d strip + auto-merge strips -d AND injects --match-head-commit before executing", async () => {
  const calls: string[][] = []
  const out = await approveCommand(
    makeQuestionServer(),
    db,
    { session: "s1", command: `gh pr merge 70 -R ${BT_REPO} --squash -d` },
    makeFakeGh({ mergeQueue: true }, calls),
    undefined,
    makeLowRiskJudge(),
  )

  expect(out.ok).toBe(true)
  expect(out.needs_question).toBeUndefined()
  expect(out.message).toContain("Auto-merged by Jev")

  const mergeCall = calls.find((a) => a[0] === "pr" && a[1] === "merge")
  expect(mergeCall).toBeDefined()
  expect(mergeCall).not.toContain("-d")
  expect(mergeCall).not.toContain("--delete-branch")
  expect(mergeCall).toContain("--match-head-commit")
  expect(mergeCall).toContain(HEAD_SHA)
})

test("withMatchHeadCommit refuses conflicting --match-head-commit and inserts before --", () => {
  expect(withMatchHeadCommit(["pr", "merge", "42", "--match-head-commit", OTHER_SHA], HEAD_SHA)).toBeNull()
  expect(withMatchHeadCommit(["pr", "merge", "42", `--match-head-commit=${HEAD_SHA}`], HEAD_SHA)).toEqual([
    "pr",
    "merge",
    "42",
    `--match-head-commit=${HEAD_SHA}`,
  ])
  expect(withMatchHeadCommit(["pr", "merge", "--squash", "--", "42"], HEAD_SHA)).toEqual([
    "pr",
    "merge",
    "--squash",
    "--match-head-commit",
    HEAD_SHA,
    "--",
    "42",
  ])
})
