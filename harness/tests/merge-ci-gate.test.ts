// Pre-merge CI gate in approve_command: checks PR CI via Gh seam and asks Jev when red, pending, or missing.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import type { judge } from "../src/judgment.ts"
import { openLedger } from "../src/ledger/db.ts"
import { verifyChain } from "../src/ledger/journal.ts"
import { approveCommand } from "../src/worktree/command.ts"
import type { Gh } from "../src/worktree/merge.ts"

let dir: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-merge-ci-"))
  process.env.HARNESS_STATE_DIR = dir
  db = openLedger()
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

function makeElicitServer(onMessage: (msg: string) => void): Server {
  return {
    getClientVersion: () => ({ name: "other-client", version: "1.0.0" }),
    getClientCapabilities: () => ({ elicitation: { form: {} } }),
    elicitInput: async (params: { message: string }) => {
      onMessage(params.message)
      return { action: "accept", content: { confirm: true } }
    },
  } as unknown as Server
}

function makeQuestionServer(name = "opencode"): Server {
  return {
    getClientVersion: () => ({ name, version: "1.0.0" }),
    getClientCapabilities: () => ({}),
  } as unknown as Server
}

type CiGateRow = {
  outcome: string
  data: {
    pr: number
    repo: string | null
    failing: string[]
    pending: string[]
    none: boolean
    p: number | null
    decision: string
    unknown?: boolean
  }
}

function ciGateRows(): CiGateRow[] {
  const rows = db
    .query("select outcome, data_json from journal where event = 'ci.gate' order by seq asc")
    .all() as { outcome: string; data_json: string }[]
  return rows.map((r) => ({ outcome: r.outcome, data: JSON.parse(r.data_json) }))
}

test("all-green checks (pass/skipping) proceed unchanged with no CI line, no Jev call, and no ci.gate row", async () => {
  let shown: string | null = null
  let judgeCalls = 0
  const fakeJudge: typeof judge = async () => {
    judgeCalls++
    return { matters: { value: 0.9, source: "jev" } }
  }
  const fakeGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") {
      return {
        code: 0,
        stdout: JSON.stringify([
          { name: "unit", state: "SUCCESS", bucket: "pass", workflow: "CI" },
          { name: "docs-only", state: "SKIPPED", bucket: "skipping", workflow: "CI" },
        ]),
        stderr: "",
      }
    }
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ state: "MERGED", autoMergeRequest: null }), stderr: "" }
    }
    return { code: 0, stdout: "Merged", stderr: "" }
  }

  const out = await approveCommand(
    makeElicitServer((m) => (shown = m)),
    db,
    { session: "s1", command: "gh pr merge 929 -R o/r --squash" },
    fakeGh,
    undefined,
    fakeJudge,
  )

  expect(out.ok).toBe(true)
  expect(shown).not.toBeNull()
  expect(shown!).toContain("🟢 CI: OK")
  expect(judgeCalls).toBe(0)
  expect(ciGateRows()).toHaveLength(0)
  expect(verifyChain(db).ok).toBe(true)
})

test("red CI refuses before Jev, question or elicit, never runs gh merge, and journals ci.gate", async () => {
  let elicited = 0
  const mergeCalls: string[][] = []
  let seenQuestionId = ""
  let seenOpts: { timeoutMs?: number; failFast?: boolean } | undefined
  let seenState = ""

  const fakeJudge: typeof judge = async (qs, summary, opts) => {
    seenQuestionId = Object.keys(qs)[0] ?? ""
    seenOpts = opts
    seenState = summary
    return { matters: { value: 0.9, source: "jev" } }
  }
  const fakeGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") {
      return {
        code: 1,
        stdout: JSON.stringify([
          { name: "lint", state: "SUCCESS", bucket: "pass", workflow: "CI" },
          { name: "integration", state: "FAILURE", bucket: "fail", workflow: "CI" },
          { name: "smoke", state: "CANCELLED", bucket: "cancel", workflow: "CI" },
        ]),
        stderr: "",
      }
    }
    if (args[0] === "pr" && args[1] === "view") {
      return {
        code: 0,
        stdout: JSON.stringify({
          title: "Update auth middleware",
          files: [{ path: "src/auth.ts" }, { path: "src/routes.ts" }],
        }),
        stderr: "",
      }
    }
    mergeCalls.push(args)
    return { code: 0, stdout: "", stderr: "" }
  }

  // Question-tool client: refused, no offer created, no merge run.
  const qOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh pr merge 929 -R o/r --squash" },
    fakeGh,
    undefined,
    fakeJudge,
  )
  expect(qOut.ok).toBe(false)
  expect(qOut.needs_question).toBeUndefined()
  expect(qOut.questions).toBeUndefined()
  expect(qOut.message).toStartWith("Refused: CI is red on PR #929 (integration, smoke)")
  expect(qOut.message).toContain("Fix CI, do not ask Alex")
  expect(mergeCalls).toHaveLength(0)
  expect((db.query("select count(*) as n from journal where event = 'grant.offer'").get() as { n: number }).n).toBe(0)

  // Elicitation client: refused without prompting.
  const eOut = await approveCommand(
    makeElicitServer(() => {
      elicited++
    }),
    db,
    { session: "s1", command: "gh pr merge 929 -R o/r --squash" },
    fakeGh,
    undefined,
    fakeJudge,
  )
  expect(eOut.ok).toBe(false)
  expect(elicited).toBe(0)
  expect(mergeCalls).toHaveLength(0)

  // Red CI never reaches Jev: there is nothing to judge.
  expect(seenQuestionId).toBe("")
  expect(seenOpts).toBeUndefined()
  expect(seenState).toBe("")

  const rows = ciGateRows()
  expect(rows).toHaveLength(2)
  expect(rows[0]).toEqual({
    outcome: "deny",
    data: { pr: 929, repo: "o/r", failing: ["integration", "smoke"], pending: [], none: false, p: null, red: true, decision: "refuse" },
  })
  expect(verifyChain(db).ok).toBe(true)
})

test("pending checks + Jev 0.1 proceeds to question with 'unrelated', caps names at 5 and files at 60", async () => {
  let seenState = ""
  const fakeJudge: typeof judge = async (_qs, summary) => {
    seenState = summary
    return { matters: { value: 0.1, source: "jev" } }
  }
  const fakeGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") {
      return {
        code: 1,
        stdout: JSON.stringify([
          { name: "c1", state: "PENDING", bucket: "pending", workflow: "CI" },
          { name: "c2", state: "PENDING", bucket: "pending", workflow: "CI" },
          { name: "c3", state: "PENDING", bucket: "pending", workflow: "CI" },
          { name: "c4", state: "PENDING", bucket: "pending", workflow: "CI" },
          { name: "c5", state: "PENDING", bucket: "pending", workflow: "CI" },
          { name: "c6-overflow", state: "PENDING", bucket: "pending", workflow: "CI" },
        ]),
        stderr: "",
      }
    }
    if (args[0] === "pr" && args[1] === "view") {
      const files = Array.from({ length: 75 }, (_, i) => ({ path: `docs/f${i}.md` }))
      return { code: 0, stdout: JSON.stringify({ title: "Docs typo fix", files }), stderr: "" }
    }
    return { code: 0, stdout: "", stderr: "" }
  }

  const out = await approveCommand(
    makeQuestionServer("claude-code"),
    db,
    { session: "s1", command: "gh pr merge 1095 -R o/r --squash" },
    fakeGh,
    undefined,
    fakeJudge,
  )

  expect(out.ok).toBe(false)
  expect(out.needs_question).toBe(true)
  const q = out.questions![0]!.question
  expect(q.split("\n")[0]).toBe("🔀 WHAT: Merge o/r#1095 (SQUASH)")
  expect(q).toContain("🔵 CI: 6 running")
  expect(q).toContain("c1")
  expect(q).toContain("c5")
  expect(q).not.toContain("c6-overflow")
  expect(q).toContain("🟢 JEV: unrelated to this change (0.10)")

  const parsedState = JSON.parse(seenState)
  expect(parsedState.files).toHaveLength(60)

  const rows = ciGateRows()
  expect(rows).toHaveLength(1)
  expect(rows[0]!.data).toMatchObject({
    pr: 1095,
    repo: "o/r",
    failing: [],
    pending: ["c1", "c2", "c3", "c4", "c5", "c6-overflow"],
    none: false,
    p: 0.1,
    decision: "unrelated",
  })
  expect(verifyChain(db).ok).toBe(true)
})

test("no checks + Jev unavailable (real fallback) proceeds to question with 'unsure'", async () => {
  const prevJudge = process.env.HARNESS_JUDGE
  process.env.HARNESS_JUDGE = "fallback"
  try {
    const fakeGh: Gh = (args) => {
      if (args[0] === "pr" && args[1] === "checks") {
        return { code: 0, stdout: "[]", stderr: "" }
      }
      if (args[0] === "pr" && args[1] === "view") {
        return { code: 0, stdout: JSON.stringify({ title: "Add script", files: [{ path: "bin/run.sh" }] }), stderr: "" }
      }
      return { code: 0, stdout: "", stderr: "" }
    }

    const out = await approveCommand(
      makeQuestionServer("opencode"),
      db,
      { session: "s1", command: "gh pr merge 1092 -R o/r --squash" },
      fakeGh,
    )

    expect(out.ok).toBe(false)
    expect(out.needs_question).toBe(true)
    const q = out.questions![0]!.question
    expect(q.split("\n")[0]).toBe("🔀 WHAT: Merge o/r#1092 (SQUASH)")
    expect(q).toContain("🟡 CI: no checks ran")
    expect(q).toContain("🟡 JEV: unsure — check before you tap Yes (n/a)")

    const rows = ciGateRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.data).toMatchObject({
      pr: 1092,
      repo: "o/r",
      failing: [],
      pending: [],
      none: true,
      p: null,
      decision: "unsure",
    })
  } finally {
    if (prevJudge === undefined) delete process.env.HARNESS_JUDGE
    else process.env.HARNESS_JUDGE = prevJudge
  }
})

test("pending check + mid Jev (0.5) warns with score; gh error falls back to CI state unknown without crashing", async () => {
  // 1. Pending check + Jev 0.50 -> unsure with numeric p.
  const fakeJudge: typeof judge = async () => ({ matters: { value: 0.5, source: "jev" } })
  const pendingGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") {
      return { code: 8, stdout: JSON.stringify([{ name: "e2e", state: "PENDING", bucket: "pending", workflow: "CI" }]), stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ title: "Tune cache", files: [{ path: "src/cache.ts" }] }), stderr: "" }
    }
    return { code: 0, stdout: "", stderr: "" }
  }
  const midOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh pr merge 77 -R o/r --merge" },
    pendingGh,
    undefined,
    fakeJudge,
  )
  expect(midOut.needs_question).toBe(true)
  const midQ = midOut.questions![0]!.question
  expect(midQ.split("\n")[0]).toBe("🔀 WHAT: Merge o/r#77 (MERGE COMMIT)")
  expect(midQ).toContain("🔵 CI: 1 running (e2e)")
  expect(midQ).toContain("🟡 JEV: unsure — check before you tap Yes (0.50)")

  // 2. gh pr checks error -> CI state unknown (unsure path), never crashes, Jev not called.
  let judgeCalled = 0
  const errGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") {
      return { code: 1, stdout: "", stderr: "HTTP 502 Bad Gateway" }
    }
    return { code: 0, stdout: "", stderr: "" }
  }
  const errOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh pr merge 78 -R o/r --merge" },
    errGh,
    undefined,
    async () => {
      judgeCalled++
      return { matters: { value: 0.9, source: "jev" } }
    },
  )
  expect(errOut.needs_question).toBe(true)
  const errQ = errOut.questions![0]!.question
  expect(errQ.split("\n")[0]).toBe("🔀 WHAT: Merge o/r#78 (MERGE COMMIT)")
  expect(errQ).toContain("🟡 CI: state unknown")
  expect(errQ).toContain("🟡 JEV: unsure (n/a)")
  expect(judgeCalled).toBe(0)

  // 3. gh pr checks exit 1 with "no checks reported" -> treated as none: true (not unknown).
  const noChecksStderrGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") {
      return { code: 1, stdout: "", stderr: "no checks reported on the 'feat' branch\n" }
    }
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ title: "Hotfix", files: [{ path: "app.ts" }] }), stderr: "" }
    }
    return { code: 0, stdout: "", stderr: "" }
  }
  const ncOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh pr merge 79 -R o/r --merge" },
    noChecksStderrGh,
    undefined,
    fakeJudge,
  )
  expect(ncOut.needs_question).toBe(true)
  const rows = ciGateRows()
  expect(rows).toHaveLength(3)
  expect(rows[0]!.data).toMatchObject({ pr: 77, pending: ["e2e"], p: 0.5, decision: "unsure" })
  expect(rows[1]!.data).toMatchObject({ pr: 78, none: false, p: null, decision: "unsure", unknown: true })
  expect(rows[2]!.data).toMatchObject({ pr: 79, none: true, p: 0.5, decision: "unsure" })
  expect(verifyChain(db).ok).toBe(true)
})

// Rule: `--admin` bypasses branch protection, so a red or running check is a hard refuse. No Jev "unrelated" pass.
function adminGh(checks: { name: string; state: string; bucket: string }[], mergeCalls: string[][]): Gh {
  return (args) => {
    if (args[0] === "pr" && args[1] === "checks") {
      return { code: 1, stdout: JSON.stringify(checks.map((c) => ({ ...c, workflow: "CI" }))), stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ title: "Docs typo fix", files: [{ path: "docs/a.md" }] }), stderr: "" }
    }
    mergeCalls.push(args)
    return { code: 0, stdout: "Merged", stderr: "" }
  }
}

test("--admin + failing or pending check refuses with --auto hint and check name, never calls Jev, never merges", async () => {
  for (const check of [
    { name: "integration", state: "FAILURE", bucket: "fail" },
    { name: "e2e", state: "PENDING", bucket: "pending" },
  ]) {
    let judgeCalls = 0
    let elicited = 0
    const mergeCalls: string[][] = []
    const out = await approveCommand(
      makeElicitServer(() => {
        elicited++
      }),
      db,
      { session: "s1", command: "gh pr merge 929 -R o/r --squash --admin" },
      adminGh([{ name: "lint", state: "SUCCESS", bucket: "pass" }, check], mergeCalls),
      undefined,
      async () => {
        judgeCalls++
        return { matters: { value: 0.0, source: "jev" } }
      },
    )
    expect(out.ok).toBe(false)
    expect(out.message).toContain("Refused")
    expect(out.message).toContain("--auto")
    expect(out.message).toContain(check.name)
    expect(judgeCalls).toBe(0)
    expect(elicited).toBe(0)
    expect(mergeCalls).toHaveLength(0)
  }
})

test("same failing check without --admin is refused as red CI and never calls Jev; a pending check still goes to Jev", async () => {
  const mergeCalls: string[][] = []
  let judgeCalls = 0
  const red = await approveCommand(
    makeQuestionServer("claude-code"),
    db,
    { session: "s1", command: "gh pr merge 929 -R o/r --squash" },
    adminGh([{ name: "integration", state: "FAILURE", bucket: "fail" }], mergeCalls),
    undefined,
    async () => {
      judgeCalls++
      return { matters: { value: 0.1, source: "jev" } }
    },
  )
  expect(red.ok).toBe(false)
  expect(red.needs_question).toBeUndefined()
  expect(red.message).toStartWith("Refused: CI is red on PR #929 (integration)")
  expect(judgeCalls).toBe(0)
  expect(mergeCalls).toHaveLength(0)

  const pending = await approveCommand(
    makeQuestionServer("claude-code"),
    db,
    { session: "s1", command: "gh pr merge 929 -R o/r --squash --auto" },
    adminGh([{ name: "e2e", state: "PENDING", bucket: "pending" }], mergeCalls),
    undefined,
    async () => ({ matters: { value: 0.1, source: "jev" } }),
  )
  expect(pending.needs_question).toBe(true)
  expect(pending.questions![0]!.question).toContain("🟢 JEV: unrelated to this change (0.10)")
})

test("--admin + all checks green still proceeds", async () => {
  let shown: string | null = null
  const mergeCalls: string[][] = []
  const out = await approveCommand(
    makeElicitServer((m) => (shown = m)),
    db,
    { session: "s1", command: "gh pr merge 929 -R o/r --squash --admin" },
    adminGh([{ name: "lint", state: "SUCCESS", bucket: "pass" }], mergeCalls),
  )
  expect(out.ok).toBe(true)
  expect(shown!).toContain("🟢 CI: OK")
})
