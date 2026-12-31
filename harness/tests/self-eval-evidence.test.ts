// self_eval counts success from hard evidence only and costs it in weighted tokens.
// Source of the labels and the token formula: the cost-of-success synthesis (2026-12-29), section C.
// Event and row shapes are the ones the harness and OpenCode write today.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { homedir } from "node:os"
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

const prompt = (session: string, at: number, text: string) =>
  append(db, { session_id: session, time: at, event: "prompt", prompt_text: text })

// A root session the report counts: one prompt and one tool call.
function root(id: string, cwd = CWD, text = "fix the login bug"): void {
  upsertSession(db, { id, tool: "opencode", cwd })
  db.query("update sessions set started_at = ? where id = ?").run(T0, id)
  prompt(id, T0, text)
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

function ghMerge(
  session: string,
  result: "MERGED" | "QUEUED/auto-merge enabled, not merged yet" | "failed",
  time?: number,
): void {
  const argv = ["gh", "pr", "merge", "41", "-R", "org/repo", "--squash"]
  const data = { command: argv.join(" "), argv, output: "", account: "default" }
  if (result === "failed") {
    append(db, { session_id: session, time, event: "command.failed", outcome: "deny", data: { ...data, code: 1 } })
  } else {
    const done = { ...data, code: 0, state: result }
    append(db, { session_id: session, time, event: "command.done", outcome: "allow", data: done })
  }
}

const report = (now = Date.now() + MIN) => selfEval(db, { days: 14, limit: 200 }, now) as any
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

// --- R4: one user prompt is one goal, proven only by its own evidence, as of the report's `until` ---

const goals = (started: number, successes: number, unknown: number, failed: number, ms: number | null) => ({
  started,
  successes,
  unknown,
  failed,
  median_ms: ms,
  p90_ms: ms,
})

test("Given a verifier PASS that is only quoted or only in the user brief, When the report runs, Then it proves nothing", () => {
  root("s_blockquote")
  bundle("s_blockquote", "green", T0 + MIN)
  verifier("s_blockquote", T0 + 2 * MIN, "I ran nothing. The worker wrote:\n\n> VERDICT: PASS")

  root("s_fenced")
  bundle("s_fenced", "green", T0 + MIN)
  verifier("s_fenced", T0 + 2 * MIN, "I ran nothing. The requested shape is:\n```\nVERDICT: PASS\n```")

  root("s_user_only")
  bundle("s_user_only", "green", T0 + MIN)
  append(db, { session_id: "s_user_only", time: T0 + 2 * MIN, event: "verifier.spawned", data: { agent: "verifier" } })
  ocSession("s_user_only_child", "s_user_only", "verifier", T0 + 2 * MIN)
  const brief = message("s_user_only_child", "user", T0 + 2 * MIN, { time: { created: T0 + 2 * MIN }, text: PASS })
  oc.query("insert into session_part values(?,?,?,?,?,?,?,?)").run(
    brief,
    "s_user_only_child",
    0,
    "text",
    "",
    T0 + 2 * MIN,
    T0 + 2 * MIN,
    JSON.stringify({ type: "text", text: PASS }),
  )
  assistant("s_user_only_child", T0 + 3 * MIN, {}, "tool-calls", "Still running the probes.")

  for (const verdict of ["PASS", "FAIL"]) {
    const quotes = {
      lazy: `> The worker wrote:\nVERDICT: ${verdict}\n\nI have not verified this.`,
      span: `The worker wrote \`\nVERDICT: ${verdict}\n\` and I cannot confirm it.`,
      html: `The worker wrote <code>\nVERDICT: ${verdict}\n</code> and I cannot confirm it.`,
      q: `The worker wrote <q>\n<!-- </q> -->\nVERDICT: ${verdict}\n</q> and I cannot confirm it.`,
      list: `- > Earlier answer:\n  VERDICT: ${verdict}\n\nI did not verify it.`,
      nested: `- Outer list item\n  - Inner list item\n    > Earlier answer:\n  VERDICT: ${verdict}\n\nI did not verify it.`,
    }
    for (const [shape, answer] of Object.entries(quotes)) {
      root(`s_${shape}_${verdict}`)
      bundle(`s_${shape}_${verdict}`, "green", T0 + MIN)
      verifier(`s_${shape}_${verdict}`, T0 + 2 * MIN, answer)
    }
  }

  const r = report()
  expect(evidence(r)).toEqual({
    s_blockquote: "unknown",
    s_fenced: "unknown",
    s_user_only: "unknown",
    s_lazy_PASS: "unknown",
    s_span_PASS: "unknown",
    s_html_PASS: "unknown",
    s_q_PASS: "unknown",
    s_list_PASS: "unknown",
    s_nested_PASS: "unknown",
    s_lazy_FAIL: "unknown",
    s_span_FAIL: "unknown",
    s_html_FAIL: "unknown",
    s_q_FAIL: "unknown",
    s_list_FAIL: "unknown",
    s_nested_FAIL: "unknown",
  })
  expect(r.goals).toEqual(goals(15, 0, 15, 0, null))
})

test("Given a final verifier answer in three text parts, When the report runs, Then only a verdict outside the code fence counts", () => {
  const answers = {
    s_split_quote: ["The requested shape is:\n```text\n", "VERDICT: PASS\n", "```\nI ran nothing."],
    s_list_quote: ["Only quoting the requested format:\n\n- ```text\n", "  VERDICT: PASS\n", "  ```\n\nI ran nothing."],
    s_split_real: ["I ran:\n```text\nbun test\n```\n", "VERDICT: PASS\n", "NOT CHECKED: none"],
    s_inline_ticks: ["```example: `test -f a` ```\n", "\n", "VERDICT: PASS"],
    s_inline_tag: ["Use the `<code>` tag.\n", "\n", "VERDICT: PASS"],
    s_pre_opener: ["<pre>\n```text\nVERDICT: FAIL\n", "</pre>\n\n", "VERDICT: PASS"],
  }
  for (const [session, parts] of Object.entries(answers)) {
    const child = `${session}_child`
    const at = T0 + 2 * MIN
    root(session)
    bundle(session, "green", T0 + MIN)
    append(db, { session_id: session, time: at, event: "verifier.spawned", data: { agent: "verifier" } })
    ocSession(child, session, "verifier", at)
    const id = message(child, "assistant", at, { time: { created: at, completed: at }, finish: "stop" })
    for (const [i, text] of parts.entries()) {
      const data = JSON.stringify({ type: "text", text })
      oc.query("insert into session_part values(?,?,?,?,?,?,?,?)").run(id, child, i, "text", "", at, at, data)
    }
  }

  expect(evidence(report())).toEqual({
    s_split_quote: "unknown",
    s_list_quote: "unknown",
    s_split_real: "verified",
    s_inline_ticks: "verified",
    s_inline_tag: "verified",
    s_pre_opener: "verified",
  })
})

test("Given a verdict split over two text parts, When the report runs, Then it proves only a goal that holds both, timed from the second", () => {
  for (const session of ["s_across_prompt", "s_one_goal"]) {
    const child = `${session}_child`
    root(session)
    bundle(session, "green", T0 + MIN)
    ocSession(child, session, "verifier", T0 + 2 * MIN)
    const id = message(child, "assistant", T0 + 2 * MIN, { finish: "stop" })
    for (const [i, text] of ["VERDICT: ", "PASS\n"].entries()) {
      const at = T0 + (i ? 4 : 2) * MIN
      const data = JSON.stringify({ type: "text", text })
      oc.query("insert into session_part values(?,?,?,?,?,?,?,?)").run(id, child, i, "text", "", at, at, data)
    }
  }
  prompt("s_across_prompt", T0 + 3 * MIN, "now fix the logout bug")

  expect(report().goals).toEqual(goals(3, 1, 2, 0, 4 * MIN))
})

test("Given a plain verifier PASS and a plain FAIL, When the report runs, Then one goal succeeds and one fails", () => {
  root("s_pass")
  bundle("s_pass", "green", T0 + MIN)
  verifier("s_pass", T0 + 2 * MIN, PASS) // the verdict text lands 2000 ms after the child starts

  root("s_fail")
  bundle("s_fail", "green", T0 + MIN)
  verifier("s_fail", T0 + 2 * MIN, FAIL)

  const r = report()
  expect(evidence(r)).toEqual({ s_pass: "verified", s_fail: "failed" })
  expect(r.goals).toEqual(goals(2, 1, 0, 1, 2 * MIN + 2000))
})

test("Given a proven goal and a later prompt with only a wrap-up, When the report runs, Then the first stays proven, timed to its first proof, and the second is unknown", () => {
  root("s_reopened")
  ghMerge("s_reopened", "MERGED", T0 + 4 * MIN)
  ghMerge("s_reopened", "MERGED", T0 + 6 * MIN)
  prompt("s_reopened", T0 + 10 * MIN, "now fix the logout bug")
  wrapUp("s_reopened") // at T0 + 30 min

  const r = report()
  expect(r.goals).toEqual(goals(2, 1, 1, 0, 4 * MIN))
  expect(r.totals).toMatchObject({ sessions: 1, completed: 1, successes: 1 })
})

test("Given a green bundle and PASS for the first goal, When only a new PASS follows the second prompt, Then the second goal is unknown", () => {
  root("s_reverified")
  bundle("s_reverified", "green", T0 + MIN)
  verifier("s_reverified", T0 + 2 * MIN, PASS)
  prompt("s_reverified", T0 + 10 * MIN, "now fix the logout bug")
  verifier("s_reverified", T0 + 12 * MIN, PASS)

  expect(report().goals).toEqual(goals(2, 1, 1, 0, 2 * MIN + 2000))
})

test("Given rows dated after until, When the report runs, Then they neither prove, fail, complete nor start a goal", () => {
  root("s_late_merge")
  ghMerge("s_late_merge", "MERGED", T0 + 6 * MIN)

  root("s_late_pass")
  bundle("s_late_pass", "green", T0 + MIN)
  verifier("s_late_pass", T0 + 6 * MIN, PASS)

  root("s_late_fail")
  bundle("s_late_fail", "green", T0 + MIN)
  verifier("s_late_fail", T0 + 2 * MIN, PASS)
  verifier("s_late_fail", T0 + 6 * MIN, FAIL)

  root("s_late_wrap")
  wrapUp("s_late_wrap") // at T0 + 30 min

  root("s_late_prompt")
  ghMerge("s_late_prompt", "MERGED", T0 + 2 * MIN + 2000)
  prompt("s_late_prompt", T0 + 6 * MIN, "now fix the logout bug")

  const r = report(T0 + 5 * MIN)
  expect(evidence(r)).toEqual({
    s_late_merge: "unknown",
    s_late_pass: "unknown",
    s_late_fail: "verified",
    s_late_wrap: "unknown",
    s_late_prompt: "merged",
  })
  expect(r.totals.completed).toBe(0)
  expect(r.goals).toEqual(goals(5, 2, 3, 0, 2 * MIN + 2000))
})

test("Given a verifier answer still being written at until, Then it proves nothing, and once complete only an unquoted verdict counts, timed from its text", () => {
  // Part times in minutes; the last number is when the message completed. until is minute 5.
  const answers: Record<string, { parts: [number, string][]; completed: number }> = {}
  for (const verdict of ["PASS", "FAIL"]) {
    answers[`s_quoted_${verdict}`] = {
      parts: [
        [4, "The previous answer was `\n"],
        [4, `VERDICT: ${verdict}\n`],
        [6, "` but I did not check it."],
      ],
      completed: 7,
    }
  }
  answers.s_real = {
    parts: [
      [4, "VERDICT: "],
      [4, "PASS\n"],
    ],
    completed: 6,
  }
  for (const [session, { parts, completed }] of Object.entries(answers)) {
    const child = `${session}_child`
    const created = T0 + 4 * MIN
    root(session)
    bundle(session, "green", T0 + MIN)
    ocSession(child, session, "verifier", created)
    const time = { created, completed: T0 + completed * MIN }
    const id = message(child, "assistant", created, { time, finish: "stop" })
    for (const [i, [minute, text]] of parts.entries()) {
      const at = T0 + minute * MIN
      const data = JSON.stringify({ type: "text", text })
      oc.query("insert into session_part values(?,?,?,?,?,?,?,?)").run(id, child, i, "text", "", at, at, data)
    }
  }

  const early = report(T0 + 5 * MIN)
  expect(evidence(early)).toEqual({ s_quoted_PASS: "unknown", s_quoted_FAIL: "unknown", s_real: "unknown" })
  expect(early.goals).toEqual(goals(3, 0, 3, 0, null))

  const late = report()
  expect(evidence(late)).toEqual({ s_quoted_PASS: "unknown", s_quoted_FAIL: "unknown", s_real: "verified" })
  expect(late.goals).toEqual(goals(3, 1, 2, 0, 4 * MIN))
})

test("Given internal notices, a subagent brief and a skill-workspace run, When the report runs, Then only the user's prompt is a goal, timed from that prompt", () => {
  root("s_user")
  prompt("s_user", T0 + 2 * MIN, "<background-result id=\"job_1\">done</background-result>")
  ghMerge("s_user", "MERGED", T0 + 4 * MIN)
  prompt("s_user", T0 + 5 * MIN, "Harness verified worker ses_1: green")
  prompt("s_user", T0 + 6 * MIN, "State restored after compaction: 1 open todo")
  prompt("s_user", T0 + 7 * MIN, "<system-reminder>continue</system-reminder>")

  root("s_brief", CWD, "OBJECTIVE: fix the login bug")
  ghMerge("s_brief", "MERGED", T0 + MIN)

  root("s_eval", join(process.env.HOME || homedir(), ".agents/skill-workspace/testing/evals/run-1"))
  ghMerge("s_eval", "MERGED", T0 + MIN)

  expect(report().goals).toEqual(goals(1, 1, 0, 0, 4 * MIN))
})
