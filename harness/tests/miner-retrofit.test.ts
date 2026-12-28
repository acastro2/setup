// Spec tests for the miner retrofit (Harness² offline loop): anomaly trigger, experience memory, the model call and
// the replay corpus. HOME is a temp folder in every test.
// Rules come from the task spec, not from the code. Namespace import so a missing export fails on the call, not on import.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { seed } from "../src/ledger/registry.ts"
import * as miner from "../src/jobs/miner.ts"

const NOW = Date.UTC(2026, 11, 18, 12)
const DAY = 86_400_000
const day = (ago: number) => new Date(NOW - ago * DAY).toISOString().slice(0, 10)

const realHome = process.env.HOME

let dir: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync("/tmp/opencode/miner-retrofit-")
  process.env.HOME = join(dir, "home")
  mkdirSync(process.env.HOME)
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  delete process.env.HARNESS_EVAL_CORPUS
  db = openLedger()
  seed(db)
})
afterEach(() => {
  db.close()
  process.env.HOME = realHome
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

const PROPOSAL = (rule: string, file = "harness/src/shell/x.ts") =>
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

// ---- the model call ----

test("Given a model call, When opencode runs, Then it uses the deny-all text-only agent and any tool event throws", async () => {
  const bin = join(dir, "bin")
  mkdirSync(bin)
  const argvLog = join(dir, "argv.txt")
  const stream = join(dir, "stream.jsonl")
  writeFileSync(join(bin, "opencode"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvLog}'\ncat '${stream}'\n`)
  chmodSync(join(bin, "opencode"), 0o755)
  const text = { type: "text", part: { type: "text", text: "hi" } }
  const tool = (state: object) => ({ type: "tool_use", part: { type: "tool", tool: "shell", state } })
  const table: [name: string, events: object[], answered: boolean][] = [
    ["text only", [text], true],
    ["a tool ran", [tool({ status: "completed", input: {}, output: "x" }), text], false],
    ["a tool was denied", [tool({ status: "error", input: {}, error: "denied" }), text], false],
  ]
  // A child process: PATH is read at start, and this test must never reach the installed opencode.
  const code = `const m = await import(${JSON.stringify(join(import.meta.dir, "..", "src", "jobs", "miner.ts"))})
try { console.log(JSON.stringify({ text: (await m.opencodeRunner({ prompt: "hi" })).text })) }
catch { console.log(JSON.stringify({ threw: true })) }`
  for (const [name, events, answered] of table) {
    writeFileSync(stream, events.map((e) => JSON.stringify(e)).join("\n") + "\n")
    const p = Bun.spawnSync([process.execPath, "-e", code], {
      cwd: dir,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: process.env.HOME!, HARNESS_STATE_DIR: dir, TMPDIR: dir },
    })
    expect([name, JSON.parse(p.stdout.toString())]).toEqual([name, answered ? { text: "hi" } : { threw: true }])
    const argv = readFileSync(argvLog, "utf8").split("\n")
    expect(argv[0]).toBe("run")
    expect(argv[argv.indexOf("--agent") + 1]).toBe("text-only")
    expect(argv[argv.indexOf("--format") + 1]).toBe("json")
  }

  const agent = readFileSync(join(import.meta.dir, "../../clients/opencode/agents/text-only.md"), "utf8")
  const meta = Bun.YAML.parse(agent.split(/^---$/m)[1]!) as { mode: string; permissions: unknown }
  expect(meta.mode).toBe("primary")
  expect(meta.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }])
})

// ---- the replay corpus ----

// A repo whose corpus builder writes one line to --out and then exits as told. The builder is the process boundary.
function corpusRepo(exit: number) {
  const repo = join(dir, `corpus-repo-${exit}`)
  const outs = join(dir, `outs-${exit}.txt`)
  mkdirSync(join(repo, "harness", "src", "eval"), { recursive: true })
  writeFileSync(
    join(repo, "harness", "src", "eval", "corpus.ts"),
    `import { appendFileSync, writeFileSync } from "node:fs"
const out = process.argv[process.argv.indexOf("--out") + 1]!
writeFileSync(out, '{"built":true}\\n')
appendFileSync(${JSON.stringify(outs)}, out + "\\n")
process.exit(${exit})
`,
  )
  return { repo, outs }
}

// Files in $HARNESS_STATE_DIR/replay, each with its modification time `ago` days before NOW.
function replayDir(files: Record<string, number>) {
  const at = join(dir, "replay")
  rmSync(at, { recursive: true, force: true })
  mkdirSync(at)
  for (const [name, ago] of Object.entries(files)) {
    writeFileSync(join(at, name), `kept ${name}\n`)
    utimesSync(join(at, name), new Date(NOW - ago * DAY), new Date(NOW - ago * DAY))
  }
  return { at, list: () => readdirSync(at).sort() }
}

test("Given only corpus files dated or modified in the future, When choosing a corpus, Then none is fresh", () => {
  const table: Record<string, number>[] = [{ [`corpus-${day(-1)}.jsonl`]: 30 }, { "corpus-baseline.jsonl": -1 }]
  for (const files of table) {
    replayDir(files)
    expect(miner.defaultCorpusPath(join(dir, "no-builder"), NOW)).toBeUndefined()
  }
})

test("Given only stale corpus files, When a new one is built, Then a failure keeps every file and success prunes only old dated ones", () => {
  const stale = { [`corpus-${day(10)}.jsonl`]: 10, "corpus-baseline.jsonl": 30, "baseline.jsonl": 30 }
  const names = Object.keys(stale).sort()

  const failed = replayDir(stale)
  expect(miner.defaultCorpusPath(corpusRepo(1).repo, NOW)).toBeUndefined()
  expect(failed.list()).toEqual(names)
  expect(names.map((n) => readFileSync(join(failed.at, n), "utf8"))).toEqual(names.map((n) => `kept ${n}\n`))

  const built = replayDir(stale)
  const { repo, outs } = corpusRepo(0)
  const path = miner.defaultCorpusPath(repo, NOW)!
  expect(path).toBe(join(built.at, `corpus-${day(0)}.jsonl`))
  expect(readFileSync(path, "utf8")).toBe('{"built":true}\n')
  expect(statSync(path).mode & 0o777).toBe(0o600)
  expect(readFileSync(outs, "utf8").trim()).not.toBe(path) // built aside, then renamed
  expect(built.list()).toEqual(["baseline.jsonl", "corpus-baseline.jsonl", `corpus-${day(0)}.jsonl`].sort())
})
