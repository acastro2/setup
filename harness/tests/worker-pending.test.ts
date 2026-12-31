// Two background workers with the same acceptance commands must each keep their own workers row, bound to
// its own checkout. A worker's verify runs every check its contract names, and nothing else.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { upsertSession } from "../src/ledger/journal.ts"
import { CONTRACT, CONTRACT_MARKER } from "../src/policies/spawn.ts"
import { parseWorkerAcceptance } from "../src/policies/worker.ts"
import type { HarnessEvent } from "../src/types.ts"

const TMP_ROOT = "/tmp/opencode"
let dir: string

beforeEach(() => {
  mkdirSync(TMP_ROOT, { recursive: true })
  dir = mkdtempSync(`${TMP_ROOT}/harness-pending-`)
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  closeCore()
})

afterEach(() => {
  closeCore()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

const prompt = `OBJECTIVE: run check\nAC-1: check passes\nACCEPTANCE:\n\`bun test\`\n\n${CONTRACT_MARKER}`

const spawnEvent = (over: Partial<HarnessEvent>): HarnessEvent => ({
  v: 1,
  event: "tool.before",
  tool: "opencode",
  session: "ses_parent",
  cwd: dir,
  time: Date.now(),
  toolName: "subagent",
  input: { agent: "general", model: "cursor/gemini-4-hydrogen", prompt },
  ...over,
})

test("two background spawns with the same acceptance keep distinct worker_session_id rows", async () => {
  const t0 = Date.now()
  await decide(spawnEvent({ event: "tool.before", time: t0 }))
  await decide(spawnEvent({ event: "tool.after", time: t0 + 1, output: "Started in the background.\nsessionID: ses_worker_1", failed: false }))

  await decide(spawnEvent({ event: "tool.before", time: t0 + 2 }))
  await decide(spawnEvent({ event: "tool.after", time: t0 + 3, output: "Started in the background.\nsessionID: ses_worker_2", failed: false }))

  const db = openLedger()
  try {
    const rows = db.query("select worker_session_id from workers where parent_session_id = ? order by id").all("ses_parent") as {
      worker_session_id: string | null
    }[]
    expect(rows.map((r) => r.worker_session_id)).toEqual(["ses_worker_1", "ses_worker_2"])
  } finally {
    db.close()
  }
})

const CHECK_A = "bun test a.test.ts"
const CHECK_B = "bun test b.test.ts"
const TWO_BULLETS = `- \`${CHECK_A}\`\n- \`${CHECK_B}\``
const checksPrompt = (acceptance: string, gap = "\n\n") =>
  `OBJECTIVE: run checks\nAC-1: both checks pass\nACCEPTANCE:\n${acceptance}${gap}${CONTRACT}`

// Spawn once and read back what the worker's verify will run.
async function spawnChecks(text: string) {
  const input = { agent: "general", model: "cursor/gemini-4-hydrogen", prompt: text }
  const decision = await decide(spawnEvent({ input }))
  const db = openLedger()
  try {
    const rows = db.query("select acceptance from workers").all() as { acceptance: string | null }[]
    return { decision, recorded: rows.map((r) => parseWorkerAcceptance(r.acceptance).commands) }
  } finally {
    db.close()
  }
}

test("given two listed checks, when the worker is spawned, then both are recorded for its verify", async () => {
  const { decision, recorded } = await spawnChecks(checksPrompt(TWO_BULLETS))

  expect(decision.outcome).not.toBe("deny")
  expect(recorded).toEqual([[CHECK_A, CHECK_B]])
})

test.each([
  ["AC bullets separated by a blank line", `- AC-1: \`${CHECK_A}\`\n\n- AC-2: \`${CHECK_B}\``],
  ["unbulleted AC-n: lines", `AC-1: \`${CHECK_A}\`\nAC-2: \`${CHECK_B}\``],
  ["two backticked commands on one line", `- \`${CHECK_A}\` and \`${CHECK_B}\``],
  ["descriptive labels before plain commands", `- files exist → ${CHECK_A}\n- sizes match → ${CHECK_B}`],
])("given %s, when the worker is spawned, then both are recorded for its verify", async (_shape, acceptance) => {
  const { decision, recorded } = await spawnChecks(checksPrompt(acceptance))

  expect(decision.outcome).not.toBe("deny")
  expect(recorded).toEqual([[CHECK_A, CHECK_B]])
})

test.each([
  ["one criterion arrowed to two runnable checks", `- AC-1 -> \`${CHECK_A}\` -> \`${CHECK_B}\``],
  ["a shell group as the criterion label", "AC-1: (bun test a && bun test b) -> `bun check`"],
  ["a shell group as the result", "AC-1 -> `bun check` -> (bun test a && bun test b)"],
  ["a shell group after 'expected'", "AC-1 -> `bun check` -> expected (test -f package.json && test -d src)"],
  ["a shell group with a fallback after 'expected'", "AC-1 -> `test -d .` -> expected (test -f required && test -d src) || exit 1"],
  ["a wrapped exit status as the label before the check", "AC-1: command exit 0 -> `test -d .`"],
])("given %s, when the worker is spawned, then it is refused as ambiguous", async (_shape, acceptance) => {
  const { decision, recorded } = await spawnChecks(checksPrompt(acceptance))

  expect(decision.outcome).toBe("deny")
  expect(decision.message).toMatch(/ambig/i)
  expect(recorded).toEqual([])
})

test.each(["exit code 0", "exit status 0", "exit 0;", "command exit 0"])(
  "given only `%s` as the check, when the worker is spawned, then it is refused and no command is recorded",
  async (status) => {
    const { decision, recorded } = await spawnChecks(checksPrompt(`AC-1 -> \`${status}\``))

    expect(decision.outcome).toBe("deny")
    expect(recorded).toEqual([])
  },
)

test("given a check that expects an exit status, when the worker is spawned, then only the check is recorded", async () => {
  const { decision, recorded } = await spawnChecks(checksPrompt("AC-1 -> `bun check` -> exit status 0"))

  expect(decision.outcome).not.toBe("deny")
  expect(recorded).toEqual([["bun check"]])
})

test.each(["(test -f package.json && test -d src)", "(test -d . && test ! -f absent) || exit 1"])(
  "given the quoted shell group `%s` as the check, when the worker is spawned, then it is recorded verbatim as one command",
  async (check) => {
    const { decision, recorded } = await spawnChecks(checksPrompt(`AC-1 -> \`${check}\` -> expected exit status 0`))

    expect(decision.outcome).not.toBe("deny")
    expect(recorded).toEqual([[check]])
  },
)

test("given a plain check with a quoted arrow, when the worker is spawned, then the whole command is recorded", async () => {
  const check = 'bun test a.test.ts -t "input -> output" && test -f result'
  const { decision, recorded } = await spawnChecks(checksPrompt(`- ${check}`))

  expect(decision.outcome).not.toBe("deny")
  expect(recorded).toEqual([[check]])
})

test("given the worker contract right under ACCEPTANCE, when the worker is spawned, then its prose adds no check", async () => {
  const { decision, recorded } = await spawnChecks(checksPrompt(TWO_BULLETS, "\n"))

  expect(decision.outcome).not.toBe("deny")
  expect(recorded).toEqual([[CHECK_A, CHECK_B]])
})

test("given identical checks in two worktrees, when launch replies arrive reversed, then each child keeps its tree", async () => {
  const trees = { a: `${dir}/tree-a`, b: `${dir}/tree-b` }
  const setup = openLedger()
  try {
    upsertSession(setup, { id: "ses_parent", tool: "opencode", cwd: dir })
    const register = setup.query(
      "insert into worktrees(id, session_id, repo, path, branch, state, created_at) values(?, 'ses_parent', 'repo', ?, ?, 'active', ?)",
    )
    for (const [name, path] of Object.entries(trees)) {
      mkdirSync(path)
      register.run(`wt_${name}`, path, name, Date.now())
    }
  } finally {
    setup.close()
  }
  const launch = (tree: string) => ({
    agent: "general",
    model: "cursor/gemini-4-hydrogen",
    prompt: `OBJECTIVE: run check\nWORKTREE: ${tree}\nAC-1: check passes\nACCEPTANCE:\n\`bun test\`\n\n${CONTRACT_MARKER}`,
  })
  const t0 = Date.now()
  const reply = (tree: string, child: string, time: number) => {
    const output = `Started in the background.\nsessionID: ${child}`
    return decide(spawnEvent({ event: "tool.after", time, input: launch(tree), output, failed: false }))
  }

  await decide(spawnEvent({ time: t0, input: launch(trees.a) }))
  await decide(spawnEvent({ time: t0 + 1, input: launch(trees.b) }))
  await reply(trees.b, "ses_child_b", t0 + 2)
  await reply(trees.a, "ses_child_a", t0 + 3)

  const db = openLedger()
  try {
    const bound = db
      .query(
        "select w.worker_session_id child, t.path tree from workers w join worktrees t on t.id = w.worktree_id order by child",
      )
      .all()
    expect(bound).toEqual([
      { child: "ses_child_a", tree: trees.a },
      { child: "ses_child_b", tree: trees.b },
    ])
  } finally {
    db.close()
  }
})
