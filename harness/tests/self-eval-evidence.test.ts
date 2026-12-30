// self_eval counts success from hard evidence only and costs it in weighted tokens.
// Source of the labels and the token formula: the cost-of-success synthesis (2026-12-29), section C.
// Event and row shapes are the ones the harness and OpenCode write today.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { selfEval } from "../src/eval/self.ts"
import { digestOf } from "../src/ledger/integrity.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"

const CWD = "/Users/tester/Developer/app"
const T0 = Date.now() - 3_600_000
const MIN = 60_000

let dir: string
let db: Database
let oc: Database
let n = 0

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-self-eval-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_OPENCODE_DB = join(dir, "opencode.db")
  db = openLedger()
  oc = new Database(join(dir, "opencode.db"), { create: true })
  oc.exec(`
    create table session_v2 (
      id text primary key, project_id text, parent_id text, slug text, directory text, title text, version text,
      agent text, model text, cost real default 0, tokens_input integer default 0, tokens_output integer default 0,
      tokens_reasoning integer default 0, tokens_cache_read integer default 0, tokens_cache_write integer default 0,
      time_created integer, time_updated integer);
    create table session_message (
      id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text);
    create table session_part (
      message_id text, session_id text, ordinal integer, type text, call_id text, time_created integer,
      time_updated integer, data text, primary key (message_id, ordinal));
  `)
})

afterEach(() => {
  oc.close()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_OPENCODE_DB
  rmSync(dir, { recursive: true, force: true })
})

// --- OpenCode side ---

const ocSession = (id: string, parent: string | null, agent: string, at: number, cwd = CWD) =>
  oc
    .query("insert into session_v2(id, parent_id, agent, directory, time_created, time_updated) values(?,?,?,?,?,?)")
    .run(id, parent, agent, cwd, at, at)

type Tokens = { input: number; output: number; reasoning: number; read: number; write: number }

function message(session: string, type: string, at: number, data: Record<string, unknown>): string {
  const id = `msg_${String(++n).padStart(6, "0")}`
  oc.query("insert into session_message values(?,?,?,?,?,?,?)").run(id, session, type, n, at, at, JSON.stringify(data))
  return id
}

function assistant(session: string, at: number, t: Partial<Tokens>, finish = "stop", text?: string): void {
  const id = message(session, "assistant", at, {
    time: { created: at, completed: at },
    model: { id: "sonnet", providerID: "claude-agent", variant: "medium" },
    content: [],
    finish,
    cost: 0,
    tokens: {
      input: t.input ?? 0,
      output: t.output ?? 0,
      reasoning: t.reasoning ?? 0,
      cache: { read: t.read ?? 0, write: t.write ?? 0 },
    },
  })
  if (text !== undefined) {
    oc.query("insert into session_part values(?,?,?,?,?,?,?,?)").run(
      id,
      session,
      0,
      "text",
      "",
      at,
      at,
      JSON.stringify({ type: "text", text }),
    )
  }
}

// --- ledger side ---

// A root session the report counts: one prompt and one tool call.
function root(id: string, cwd = CWD): void {
  upsertSession(db, { id, tool: "opencode", cwd })
  append(db, { session_id: id, time: T0, event: "prompt", prompt_text: "fix the login bug" })
  append(db, { session_id: id, time: T0, event: "tool.before", data: { tool: "shell" } })
  ocSession(id, null, "build", T0, cwd)
}

const wrapUp = (session: string) =>
  append(db, {
    session_id: session,
    time: T0 + 30 * MIN,
    event: "session.wrapup",
    data: { summary: "Shipped the fix", shipped: [{ what: "fix" }], proof: "live call returned 200", turn: 1 },
  })

function bundle(session: string, verdict: "green" | "red" | "partial", at: number, commands = ["bun test"]): void {
  const id = `bundle_${++n}`
  const row = {
    head_sha: "203e19a4f9410b05f3fb57e439fe4c145a465a43",
    verdict,
    did_json: "{}",
    works_json: JSON.stringify({ claimed: null, ui_proof: [] }),
    verified_json: JSON.stringify({
      clean: true,
      reruns: commands.map((command) => ({ command, exit: verdict === "green" ? 0 : 1, tail: "" })),
      verdict,
    }),
    summary: null,
    known_gaps: null,
  }
  const seq = append(db, {
    session_id: session,
    time: at,
    event: "bundle",
    outcome: verdict,
    data: { bundleId: id, verdict, head_sha: row.head_sha, digest: digestOf(row) },
  })
  db.query(
    `insert into bundles(id, session_id, journal_seq, head_sha, did_json, works_json, verified_json, verdict)
     values(?,?,?,?,?,?,?,?)`,
  ).run(id, session, seq, row.head_sha, row.did_json, row.works_json, row.verified_json, verdict)
}

// The exact answer shapes the verifier agent returns: a PASS still says "FAIL REPRO", a FAIL still lists PASS rows.
const PASS = `VERDICT: PASS

CHECKED:
- acceptance → \`bun test\` → exit 0 (45 pass, 0 fail)
FAIL REPRO: none
NOT CHECKED: none
LATER: none`
const BOLD_PASS = PASS.replace("VERDICT: PASS", "VERDICT: **PASS**")
const FAIL = `Checks are finished. AC-1 and AC-3 PASS, AC-2 does not.

VERDICT: FAIL

| AC | Verdict |
|---|---|
| AC-1 | PASS |
| AC-2 | **FAIL** |

FAIL REPRO: AC-2: \`bun run probe.ts\` → exit 1`

function verifier(parent: string, at: number, answer: string): void {
  const child = `ses_child_${++n}`
  append(db, { session_id: parent, time: at, event: "verifier.spawned", data: { agent: "verifier" } })
  ocSession(child, parent, "verifier", at)
  message(child, "user", at, { time: { created: at }, text: "VERIFY ONLY, do not implement." })
  assistant(child, at + 1000, {}, "tool-calls", "Running the probes. A FAIL or a PASS depends on probe 2.")
  assistant(child, at + 2000, {}, "stop", answer)
  message(child, "idle", at + 3000, { time: { created: at + 3000 }, outcome: "succeeded" })
}

function ghMerge(session: string, result: "MERGED" | "QUEUED/auto-merge enabled, not merged yet" | "failed"): void {
  const argv = ["gh", "pr", "merge", "41", "-R", "org/repo", "--squash"]
  const data = { command: argv.join(" "), argv, output: "", account: "default" }
  if (result === "failed") {
    append(db, { session_id: session, event: "command.failed", outcome: "deny", data: { ...data, code: 1 } })
  } else {
    const done = { ...data, code: 0, state: result }
    append(db, { session_id: session, event: "command.done", outcome: "allow", data: done })
  }
}

const report = () => selfEval(db, { days: 14, limit: 200 }, Date.now() + MIN) as any
const evidence = (r: any) => Object.fromEntries(r.sessions.map((s: any) => [s.session, s.evidence]))

// --- R1 ---

test("Given a green bundle with a rerun and a later verifier PASS, Then the session is verified, also after an earlier FAIL", () => {
  root("s_pass")
  bundle("s_pass", "green", T0 + MIN)
  verifier("s_pass", T0 + 2 * MIN, PASS)

  root("s_fixed")
  bundle("s_fixed", "green", T0 + MIN)
  verifier("s_fixed", T0 + 2 * MIN, FAIL)
  verifier("s_fixed", T0 + 3 * MIN, BOLD_PASS)

  const r = report()
  expect(evidence(r)).toEqual({ s_pass: "verified", s_fixed: "verified" })
  expect(r.totals.successes).toBe(2)
})

test("Given a later verifier FAIL or a last bundle that is not green, Then the session is failed", () => {
  root("s_overturned")
  bundle("s_overturned", "green", T0 + MIN)
  verifier("s_overturned", T0 + 2 * MIN, PASS)
  verifier("s_overturned", T0 + 3 * MIN, FAIL)

  root("s_red_last")
  bundle("s_red_last", "green", T0 + MIN)
  verifier("s_red_last", T0 + 2 * MIN, PASS)
  bundle("s_red_last", "red", T0 + 3 * MIN)

  root("s_partial_last")
  bundle("s_partial_last", "partial", T0 + MIN)

  const r = report()
  expect(evidence(r)).toEqual({ s_overturned: "failed", s_red_last: "failed", s_partial_last: "failed" })
  expect(r.totals.successes).toBe(0)
})

test("Given only a wrap-up, or half of the proof, Then the session is unknown and there is no cost per success", () => {
  root("s_wrapup_only")
  assistant("s_wrapup_only", T0, { input: 100 })
  wrapUp("s_wrapup_only")

  root("s_no_verifier")
  bundle("s_no_verifier", "green", T0 + MIN)
  wrapUp("s_no_verifier")

  root("s_no_command")
  bundle("s_no_command", "green", T0 + MIN, [])
  verifier("s_no_command", T0 + 2 * MIN, PASS)

  root("s_pass_is_older")
  verifier("s_pass_is_older", T0 + MIN, PASS)
  bundle("s_pass_is_older", "green", T0 + 2 * MIN)

  const r = report()
  expect(evidence(r)).toEqual({
    s_wrapup_only: "unknown",
    s_no_verifier: "unknown",
    s_no_command: "unknown",
    s_pass_is_older: "unknown",
  })
  expect(r.totals.successes).toBe(0)
  expect(r.totals.weighted_per_success).toBeNull()
})

test("Given a pull request merge, Then only one that really merged is a success", () => {
  root("s_merged")
  ghMerge("s_merged", "MERGED")
  root("s_queued")
  ghMerge("s_queued", "QUEUED/auto-merge enabled, not merged yet")
  root("s_refused")
  ghMerge("s_refused", "failed")

  const r = report()
  expect(evidence(r)).toEqual({ s_merged: "merged", s_queued: "unknown", s_refused: "unknown" })
  expect(r.totals.successes).toBe(1)
})

// --- R2 ---

test("Given token use in roots and a child, Then weighted tokens cover all of it and are divided by the successes", () => {
  root("s_a")
  ghMerge("s_a", "MERGED")
  // 1000 + 1.25*400 + 0.1*10000 + 5*(200+100) = 4000
  assistant("s_a", T0, { input: 1000, write: 400, read: 10_000, output: 200, reasoning: 100 }, "tool-calls")
  // 100 + 0.1*1000 = 200
  assistant("s_a", T0 + 1, { input: 100, read: 1000 })
  ocSession("s_a_child", "s_a", "general", T0)
  // 10 + 1.25*8 + 0.1*100 + 5*2 = 40
  assistant("s_a_child", T0 + 2, { input: 10, write: 8, read: 100, output: 2 })

  root("s_b")
  ghMerge("s_b", "MERGED")
  assistant("s_b", T0, { input: 260, output: 100 }) // 760

  root("s_c") // no success, but its spend is still part of the cost of a success
  wrapUp("s_c")
  assistant("s_c", T0, { input: 500, output: 100 }) // 1000

  const r = report()
  expect(r.totals.successes).toBe(2)
  expect(r.totals.weighted_tokens).toBeCloseTo(6000, 3)
  expect(r.totals.weighted_per_success).toBeCloseTo(3000, 3)
})

// --- R3 ---

test("Given root sessions under temp folders, Then they are left out of the rows and the cost", () => {
  root("s_real", "/Users/tester/Developer/tmp/var/folders")
  assistant("s_real", T0, { input: 7 })
  const temp = {
    s_tmp: "/tmp/probe",
    s_private_tmp: "/private/tmp/vprobe-1",
    s_var_folders: "/var/folders/2y/abc/T/opencode",
    s_private_var: "/private/var/folders/2y/abc/T/opencode",
  }
  for (const [id, cwd] of Object.entries(temp)) {
    root(id, cwd)
    assistant(id, T0, { input: 1000 })
  }

  const r = report()
  expect(r.sessions.map((s: any) => s.session)).toEqual(["s_real"])
  expect(r.totals.weighted_tokens).toBeCloseTo(7, 3)
})
