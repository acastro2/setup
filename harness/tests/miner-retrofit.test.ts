// Spec tests for the miner retrofit (Harness² offline loop): anomaly trigger, offline verify gate, experience memory.
// Rules come from the task spec, not from the code. Namespace import so a missing export fails on the call, not on import.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { seed } from "../src/ledger/registry.ts"
import * as miner from "../src/jobs/miner.ts"

const NOW = Date.UTC(2026, 11, 18, 12)
const DAY = 86_400_000
const day = (ago: number) => new Date(NOW - ago * DAY).toISOString().slice(0, 10)

let dir: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync("/tmp/opencode/miner-retrofit-")
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  db = openLedger()
  seed(db)
})
afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_OPENCODE_DB
  rmSync(dir, { recursive: true, force: true })
})

const compactions = (session: string, n: number, ago = 1) => {
  for (let i = 0; i < n; i++) append(db, { session_id: session, event: "session.start", rule_id: "compact-state", outcome: "inject", time: NOW - ago * DAY + i })
}
const spawns = (session: string, n: number) => {
  for (let i = 0; i < n; i++) append(db, { session_id: session, event: "tool.before", rule_id: "workstream-cap", outcome: "allow", data: { workstream_cap_spawn: 1 }, time: NOW - DAY + i })
}

const PROPOSAL = (rule: string, file = "harness/src/x.ts") =>
  JSON.stringify({
    kind: "message",
    summary: `fix ${rule}`,
    edits: [{ file, find: "old", replace: "new" }],
    eval: { event: { event: "tool.before", toolName: "shell", input: { command: "ls" } }, expect: { outcome: "allow" } },
  })

test("collectAnomalies flags a root session at 10 compactions, 15 spawns or USD 50, and nothing below, stale or worker", () => {
  for (const id of ["c10", "c9", "stale", "sp15", "sp14", "cost50", "cost49", "worker", "wrk2"]) upsertSession(db, { id, tool: "opencode" })
  upsertSession(db, { id: "child", tool: "opencode", parent_session_id: "c10" })
  db.query("insert into workers(id, parent_session_id, worker_session_id) values('w1', 'c10', 'wrk2')").run()
  compactions("c10", 10)
  compactions("c9", 9)
  compactions("stale", 10, 8) // 8 days old: outside the 7-day window
  compactions("worker", 10)
  db.query("update sessions set parent_session_id = 'c10' where id = 'worker'").run() // subagent by parent link
  compactions("wrk2", 10) // subagent by the workers table
  spawns("sp15", 15)
  spawns("sp14", 14)
  append(db, { session_id: "cost50", event: "prompt", time: NOW - DAY })
  append(db, { session_id: "cost49", event: "prompt", time: NOW - DAY })

  const sessionCost = (s: string) => (s === "cost50" ? 50 : s === "cost49" ? 49.99 : null)
  const out = miner.collectAnomalies(db, NOW, { sessionCost })

  expect(out.map((a) => a.session).sort()).toEqual(["c10", "cost50", "sp15"])
  const by = (s: string) => out.find((a) => a.session === s)!
  expect(by("c10").compactions).toBe(10)
  expect(by("sp15").spawns).toBe(15)
  expect(by("cost50").costUsd).toBe(50)
  expect(by("c10").reasons.length).toBeGreaterThan(0)
})

test("runMiner proposes for session-anomaly when only an anomaly exists and there are 0 corrections", async () => {
  upsertSession(db, { id: "root1", tool: "opencode" })
  compactions("root1", 10)
  const printed: string[] = []
  const prompts: string[] = []
  const res = await miner.runMiner(db, {
    now: NOW,
    dry: true,
    judge: async () => ({}),
    print: (s) => printed.push(s),
    run: async (c) => (prompts.push(c.prompt), { text: PROPOSAL("session-anomaly"), cost: 0, model: "stub" }),
  })
  expect(prompts.length).toBe(1)
  expect(res).toBe("ok: dry run, 1 proposals")
  expect(printed.join("\n")).toContain("session-anomaly")
})

// Fake only the out-of-process seam (git and gh); the files, edits, verify gate and PR body are real.
function fakeRepo() {
  const calls: string[][] = []
  const seen = { src: {} as Record<string, string>, evals: [] as string[], body: "" }
  const files: Record<string, string> = { "a.ts": "old A", "b.ts": "old B", "c.ts": "old C" }
  const run = (argv: string[]) => {
    calls.push(argv)
    const [a, b] = argv
    if (a === "git" && b === "worktree" && argv[2] === "add") {
      const wt = argv[5]
      mkdirSync(join(wt, "harness", "src"), { recursive: true })
      for (const [f, t] of Object.entries(files)) writeFileSync(join(wt, "harness", "src", f), t)
    } else if (a === "git" && b === "add") {
      const wt = (calls.find((c) => c[2] === "add")!)[5]
      for (const f of Object.keys(files)) seen.src[f] = readFileSync(join(wt, "harness", "src", f), "utf8")
      const td = join(wt, "harness", "tests", "miner")
      seen.evals = existsSync(td) ? readdirSync(td) : []
    } else if (a === "gh" && b === "pr") {
      seen.body = readFileSync(argv[argv.indexOf("--body-file") + 1], "utf8")
      return { code: 0, out: "https://github.com/acastro2/alex-skills/pull/1" }
    } else if (a === "gh") return { code: 0, out: "tok" }
    return { code: 0, out: "" }
  }
  const proposal = (rule: string, file: string): miner.Proposal => ({
    rule_id: rule,
    kind: "message",
    summary: `fix ${rule}`,
    edits: [{ file: `harness/src/${file}`, find: "old", replace: "new" }],
    eval: { event: { event: "tool.before", toolName: "shell", input: { command: "ls" } }, expect: { outcome: "allow" } },
  })
  return { calls, seen, run, proposal }
}

test("publish keeps only proposals that verify: a failed check or more than 5 replay flips is reverted, skipped and not in the PR", () => {
  const r = fakeRepo()
  const plan: miner.Plan = {
    date: "2026-12-18",
    corrections: [],
    skipped: [],
    proposals: [r.proposal("rule-pass", "a.ts"), r.proposal("rule-fail", "b.ts"), r.proposal("rule-flip", "c.ts")],
  }
  const verify = (_wt: string, p: miner.Proposal) =>
    p.rule_id === "rule-pass"
      ? { ok: true, testOut: "A-TEST-OUT 1 pass", replayFlips: 5, replayOut: "A-REPLAY-OUT 5 flips" } // 5 = the limit, allowed
      : p.rule_id === "rule-fail"
        ? { ok: false, reason: "B-REASON", testOut: "B-OUT" }
        : { ok: true, testOut: "C-OUT", replayFlips: 6, replayOut: "C-REPLAY" }

  miner.publish(plan, { repo: "/tmp/none", run: r.run, verify } as miner.PublishDeps)

  expect(r.seen.src["a.ts"]).toBe("new A")
  expect(r.seen.src["b.ts"]).toBe("old B")
  expect(r.seen.src["c.ts"]).toBe("old C")
  expect(r.seen.evals.length).toBe(1)
  expect(r.seen.body).toContain("A-TEST-OUT 1 pass")
  expect(r.seen.body).toContain("A-REPLAY-OUT 5 flips")
  expect(r.seen.body).not.toContain("not yet run by the miner")
  expect(r.seen.body).toContain("rule-fail")
  expect(r.seen.body).toContain("B-REASON")
  expect(r.seen.body).toContain("rule-flip")

  // When nothing verifies, it throws and never pushes.
  const r2 = fakeRepo()
  const bad: miner.Plan = { date: "2026-12-18", corrections: [], skipped: [], proposals: [r2.proposal("rule-fail", "b.ts")] }
  expect(() => miner.publish(bad, { repo: "/tmp/none", run: r2.run, verify: () => ({ ok: false, reason: "no", testOut: "" }) } as miner.PublishDeps)).toThrow()
  expect(r2.calls.some((c) => c[0] === "git" && c[1] === "push")).toBe(false)
  expect(r2.calls.some((c) => c[0] === "gh" && c[1] === "pr")).toBe(false)
})

const EXP = [
  "## 2026-12-10 | long-wait | rejected",
  "- **cue:** CUE-ONE sleep in a loop",
  "- **lesson:** LESSON-ONE do not narrow the match",
  "- **evidence:** EVID-ONE PR 12",
  "",
].join("\n")

test("experience memory round-trips, appends to a file, and shows up in the proposal prompt", () => {
  const entries = miner.parseExperience(EXP)
  expect(entries.length).toBe(1)
  const text = miner.formatExperienceEntry(entries[0])
  for (const s of ["## 2026-12-10 | long-wait | rejected", "**cue:** CUE-ONE", "**lesson:** LESSON-ONE", "**evidence:** EVID-ONE"]) expect(text).toContain(s)

  const path = join(dir, "EXPERIENCE.md")
  miner.appendExperience(path, entries[0])
  miner.appendExperience(path, miner.parseExperience(EXP.replace("long-wait | rejected", "spawn-model | open").replace(/ONE/g, "TWO"))[0])
  const back = miner.readExperience(path)
  expect(back.length).toBe(2)
  expect(readFileSync(path, "utf8")).toContain("## 2026-12-10 | spawn-model | open")

  const c: miner.Correction = { seq: 1, time: NOW, text: "no, wrong", kind: "wrong", session: "s", rule_id: "long-wait" }
  const prompt = miner.proposalPrompt("long-wait", [c, c], "src", entries as any)
  expect(prompt).toContain("LESSON-ONE")
  expect(miner.proposalPrompt("long-wait", [c, c], "src")).not.toContain("LESSON-ONE")
})

test("runMiner skips a rule rejected within 14 days, and still proposes for one rejected 15 days ago", async () => {
  for (const rule of ["long-wait", "spawn-model"])
    for (let i = 0; i < 2; i++) append(db, { session_id: null, event: "harness.wrong", rule_id: rule, time: NOW - DAY + i })
  const path = join(dir, "EXPERIENCE.md")
  writeFileSync(
    path,
    ["long-wait", "spawn-model"]
      .map((r, i) => `## ${day(i ? 15 : 3)} | ${r} | rejected\n- **cue:** c\n- **lesson:** l\n- **evidence:** e\n`)
      .join("\n"),
  )
  const asked: string[] = []
  const plans: string[] = []
  await miner.runMiner(db, {
    now: NOW,
    dry: true,
    judge: async () => ({}),
    experiencePath: path,
    print: (s) => plans.push(s),
    run: async (c) => {
      const rule = /Rule "([^"]+)"/.exec(c.prompt)?.[1] ?? "?"
      asked.push(rule)
      return { text: PROPOSAL(rule), cost: 0, model: "stub" }
    },
  } as miner.MinerOpts)
  expect(asked).toEqual(["spawn-model"])
  expect(plans.join("\n")).toContain("skipped long-wait")
})

test("runMiner proposes for a rule rejected 5 days ago and re-adopted 2 days ago", async () => {
  for (let i = 0; i < 2; i++) append(db, { session_id: null, event: "harness.wrong", rule_id: "long-wait", time: NOW - DAY + i })
  const path = join(dir, "EXPERIENCE.md")
  writeFileSync(
    path,
    [
      `## ${day(5)} | long-wait | rejected\n- **cue:** c\n- **lesson:** l\n- **evidence:** e\n`,
      `## ${day(2)} | long-wait | adopted\n- **cue:** c\n- **lesson:** l\n- **evidence:** e\n`,
    ].join("\n"),
  )
  const asked: string[] = []
  const plans: string[] = []
  await miner.runMiner(db, {
    now: NOW,
    dry: true,
    judge: async () => ({}),
    experiencePath: path,
    print: (s) => plans.push(s),
    run: async (c) => {
      const rule = /Rule "([^"]+)"/.exec(c.prompt)?.[1] ?? "?"
      asked.push(rule)
      return { text: PROPOSAL(rule), cost: 0, model: "stub" }
    },
  } as miner.MinerOpts)
  expect(asked).toEqual(["long-wait"])
  expect(plans.join("\n")).not.toContain("skipped long-wait")
})

test("collectAnomalies with an unreadable OpenCode DB does not throw and logs one job.note for the run, not one per session", () => {
  process.env.HARNESS_OPENCODE_DB = join(dir, "missing-opencode.db")
  for (const id of ["r1", "r2"]) {
    upsertSession(db, { id, tool: "opencode" })
    compactions(id, 1)
  }
  let out: ReturnType<typeof miner.collectAnomalies> | undefined
  expect(() => (out = miner.collectAnomalies(db, NOW))).not.toThrow()
  expect(out).toEqual([])
  const notes = db.query("select reason, data_json from journal where event = 'job.note'").all() as { reason: string; data_json: string }[]
  expect(notes.length).toBe(1)
  expect(notes[0]!.reason).toBe("opencode-db-unavailable")
  expect(notes[0]!.data_json).toContain('"job":"correction-miner"')
})
