// Spec-first tests for the `deploy-auto` rule: approve_command auto-approves a prod GitHub deployment only when every no-impact condition holds.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import type { judge } from "../src/judgment.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { seed, setMode } from "../src/ledger/registry.ts"
import { approveCommand } from "../src/worktree/command.ts"
import type { Gh } from "../src/worktree/merge.ts"

const BT_REPO = "ChamberlainGroup-myQ-Shared/bt-hub"
const RUN = 9001

let dir: string
let db: Database

function openFresh() {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-deploy-auto-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  db = openLedger()
  seed(db)
}

function closeFresh() {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_DISABLE
  rmSync(dir, { recursive: true, force: true })
}

beforeEach(openFresh)
afterEach(closeFresh)

function makeQuestionServer(): Server {
  return {
    getClientVersion: () => ({ name: "opencode", version: "1.0.0" }),
    getClientCapabilities: () => ({}),
  } as unknown as Server
}

interface Job {
  id: number
  name: string
  conclusion: string | null
  log?: string
}

interface Scenario {
  repo: string
  env: string
  jobs: Job[]
  p: number
  source: "jev" | "fallback"
  priorAuto: number
  command?: string // full approve command; defaults to the happy-path command
  totalCount?: number // what the API reports; defaults to jobs.length (a full page)
}

const plan = (a: number, c: number, d: number) => `2026-12-12T10:00:02.0000000Z \x1b[1mPlan: ${a} to add, ${c} to change, ${d} to destroy.\x1b[0m`

// Dev plans sum to 3 add / 1 change / 0 destroy (two jobs, so the sum rule is covered). Prod plan equals it.
function scenario(): Scenario {
  return {
    repo: BT_REPO,
    env: "tf-production",
    p: 0.2, // boundary: p <= 0.20 passes
    source: "jev",
    priorAuto: 9, // boundary: 9 prior auto-approvals in the last hour still pass
    jobs: [
      { id: 201, name: "dev / development / plan - BUILDER-TOOLS - development-us-east-2", conclusion: "success", log: plan(2, 1, 0) },
      { id: 202, name: "dev / development / changes - BUILDER-TOOLS - development", conclusion: "success", log: plan(1, 0, 0) },
      { id: 203, name: "dev / development / apply - BUILDER-TOOLS - development-us-east-2", conclusion: "success", log: "Apply complete!" },
      { id: 301, name: "production / production / plan - BUILDER-TOOLS - production-us-east-2", conclusion: "success", log: plan(3, 1, 0) },
      { id: 302, name: "production / production / apply - BUILDER-TOOLS - production-us-east-2", conclusion: null },
    ],
  }
}

const job = (s: Scenario, id: number) => s.jobs.find((j) => j.id === id)!

function makeGh(s: Scenario, calls: string[][]): Gh {
  const base = `repos/${s.repo}`
  return (args) => {
    calls.push(args)
    if (args[0] === "auth") return { code: 1, stdout: "", stderr: "" }
    // Match an endpoint with or without a query string (the jobs call may add ?per_page=100).
    const ep = args[0] === "api" ? (args.slice(1).find((a) => a.startsWith("repos/")) ?? "").split("?")[0]! : ""
    const ok = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" })
    if (ep === `${base}/actions/runs/${RUN}/pending_deployments`) {
      return args.includes("-f") || args.includes("-F") ? ok([{ id: 1 }]) : ok([{ environment: { id: 12, name: s.env } }])
    }
    if (ep === `${base}/actions/runs/${RUN}`) return ok({ head_branch: "main", head_sha: "abc1234567", pull_requests: [88] })
    if (ep === `${base}/actions/runs/${RUN}/jobs`) return ok({ total_count: s.totalCount ?? s.jobs.length, jobs: s.jobs.map(({ id, name, conclusion }) => ({ id, name, conclusion })) })
    const logs = /\/actions\/jobs\/(\d+)\/logs$/.exec(ep)
    if (logs) {
      if (!args.includes("--allow-escape-sequences")) return { code: 1, stdout: "", stderr: "response contains escape sequences" }
      return { code: 0, stdout: s.jobs.find((j) => j.id === Number(logs[1]))?.log ?? "", stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "view") return ok({ title: "Add queue", files: [{ path: "infra/sqs.tf" }] })
    return { code: 0, stdout: "{}", stderr: "" }
  }
}

const fakeJudge = (s: Scenario): typeof judge => async () => ({ matters: { value: s.p, source: s.source } })

const deployCmd = (repo: string) =>
  `gh api repos/${repo}/actions/runs/${RUN}/pending_deployments -f state=approved -F 'environment_ids[]=12'`

// `gh api [-X POST] <endpoint> <fields...>`; the happy command is `-f state=approved -F 'environment_ids[]=12'`.
const cmdWith = (repo: string, flags: string, env = "-F 'environment_ids[]=12'") =>
  `gh api ${flags.startsWith("-X") ? flags + " " : ""}repos/${repo}/actions/runs/${RUN}/pending_deployments ${flags.startsWith("-X") ? "" : flags + " "}${env}`

function rows(event: string): Array<{ outcome: string | null; rule_id: string | null; data: Record<string, any> }> {
  const r = db.query("select outcome, rule_id, data_json from journal where event = ? order by seq asc").all(event) as Array<{
    outcome: string | null
    rule_id: string | null
    data_json: string
  }>
  return r.map((x) => ({ outcome: x.outcome, rule_id: x.rule_id, data: JSON.parse(x.data_json) }))
}

// Rows written by this run only, so seeded history does not count.
const autoRows = () => rows("deploy.auto").filter((r) => r.data.run_id === RUN)

const posts = (calls: string[][]) => calls.filter((a) => a[0] === "api" && a.some((x) => x.endsWith("/pending_deployments")) && (a.includes("-f") || a.includes("-F")))

function seedPriorAuto(n: number) {
  upsertSession(db, { id: "prior", tool: "unknown" })
  for (let i = 0; i < n; i++) append(db, { session_id: "prior", event: "deploy.auto", outcome: "allow", data: { run_id: 1000 + i } })
}

async function run(s: Scenario) {
  seedPriorAuto(s.priorAuto)
  const calls: string[][] = []
  const out = await approveCommand(makeQuestionServer(), db, { session: "s1", command: s.command ?? deployCmd(s.repo) }, makeGh(s, calls), undefined, fakeJudge(s))
  return { out, calls }
}

test("Given a BT prod deploy with a successful dev apply, equal summed plan counts, destroy 0, Jev p=0.20, and 9 prior auto-approvals, When approve_command runs, Then it approves without asking and journals the audit rows", async () => {
  const { out, calls } = await run(scenario())

  expect(out.ok).toBe(true)
  expect(out.needs_question).toBeUndefined()
  expect(out.message).toContain("Auto-approved")

  const post = posts(calls)
  expect(post).toHaveLength(1)
  expect(post[0]!.join(" ")).toContain(`repos/${BT_REPO}/actions/runs/${RUN}/pending_deployments`)
  expect(post[0]!.join(" ")).toContain("state=approved")
  expect(post[0]!.join(" ")).toContain("environment_ids[]=12")

  const auto = autoRows()
  expect(auto).toHaveLength(1)
  expect(auto[0]!.rule_id).toBe("deploy-auto")
  expect(auto[0]!.data.repo).toBe(BT_REPO)
  // Counts come from the logs: dev 2+1 add, 1+0 change, 0 destroy; prod equals dev. Key names `dev` and `prod` are the contract's "dev counts / prod counts".
  expect(JSON.stringify(auto[0]!.data.dev)).toMatch(/3/)
  expect(auto[0]!.data.prod).toEqual(auto[0]!.data.dev)

  expect(rows("command.approved").filter((r) => r.data.auto === true)).toHaveLength(1)
})

// One row per rule 1-8. All rows skip auto-deploy and ask Alex (including Jev >= 0.80, which warns and asks).
const SKIPS: Array<{ rule: string; change: (s: Scenario) => void }> = [
  { rule: "1 not a Builder Tools repo", change: (s) => (s.repo = "acme/infra") },
  { rule: "2 environment is not prod", change: (s) => (s.env = "staging") },
  { rule: "3 dev apply failed", change: (s) => (job(s, 203).conclusion = "failure") },
  { rule: "3 dev apply missing", change: (s) => (s.jobs = s.jobs.filter((j) => j.id !== 203)) },
  { rule: "4 no prod plan in logs", change: (s) => (job(s, 301).log = "Initializing provider plugins...") },
  { rule: "4 no dev plan in logs", change: (s) => (s.jobs = s.jobs.filter((j) => j.id !== 201 && j.id !== 202)) },
  { rule: "5 prod destroys a resource (dev matches)", change: (s) => { job(s, 301).log = plan(3, 1, 1); job(s, 202).log = plan(1, 0, 1) } },
  { rule: "5 prod replaces a resource with zero destroys", change: (s) => (job(s, 301).log = `# aws_sqs_queue.q must be replaced\n${plan(3, 1, 0)}`) },
  { rule: "6 prod counts differ from dev", change: (s) => (job(s, 301).log = plan(4, 1, 0)) },
  { rule: "7 Jev score above 0.20", change: (s) => (s.p = 0.35) },
  { rule: "7 Jev fallback", change: (s) => (s.source = "fallback") },
  { rule: "7 Jev warns at 0.90", change: (s) => (s.p = 0.9) },
  { rule: "8 hourly cap reached (10 prior)", change: (s) => (s.priorAuto = 10) },
  // Plan evidence must be complete and unambiguous. Each row keeps dev/prod plans that match, so only the evidence gap differs.
  { rule: "evidence: extra plan job Plan_prod_eu (not classified as prod) destroys 9", change: (s) => s.jobs.push({ id: 401, name: "Plan_prod_eu", conclusion: "success", log: plan(0, 0, 9) }) },
  { rule: "evidence: prod plan job failed but printed a matching plan", change: (s) => (job(s, 301).conclusion = "failure") },
  { rule: "evidence: dev plan job cancelled but printed a matching plan", change: (s) => (job(s, 201).conclusion = "cancelled") },
  {
    rule: "evidence: one job 'Plan dev and prod' is the only plan job",
    change: (s) => (s.jobs = [{ id: 501, name: "Plan dev and prod", conclusion: "success", log: plan(3, 1, 0) }, job(s, 203), job(s, 302)]),
  },
  // Command shape: everything else holds (happy-path fixture), only the gh api arguments differ.
  { rule: "command shape: --hostname points at another host", change: (s) => (s.command = `${deployCmd(s.repo)} --hostname ghe.evil.com`) },
  { rule: "command shape: state=rejected then state=approved", change: (s) => (s.command = cmdWith(s.repo, "-f state=rejected -f state=approved")) },
  { rule: "command shape: state=approved then state=rejected", change: (s) => (s.command = cmdWith(s.repo, "-f state=approved -f state=rejected")) },
  { rule: "command shape: no state field (-X POST with environment_ids only)", change: (s) => (s.command = cmdWith(s.repo, "-X POST", "-F 'environment_ids[]=12'")) },
  { rule: "command shape: state=foo", change: (s) => (s.command = cmdWith(s.repo, "-f state=foo")) },
  { rule: "command shape: extra -H header", change: (s) => (s.command = `${deployCmd(s.repo)} -H 'X-Foo: bar'`) },
  {
    rule: "evidence: jobs payload says 31 total but returns 30",
    change: (s) => {
      for (let i = 0; i < 25; i++) s.jobs.push({ id: 600 + i, name: `lint-${i}`, conclusion: "success" })
      s.totalCount = 31
    },
  },
]

for (const c of SKIPS) {
  test(`Given ${c.rule}, When approve_command runs, Then it asks Alex, runs no POST, and journals why it skipped`, async () => {
    const s = scenario()
    c.change(s)
    const { out, calls } = await run(s)

    expect(posts(calls)).toHaveLength(0)
    expect(autoRows()).toHaveLength(0)
    expect(out.ok).toBe(false)
    expect(out.needs_question).toBe(true)
    expect(out.questions![0]!.question).toContain("🟡 AUTO:")
    const skipped = rows("deploy.auto_skipped")
    expect(skipped).toHaveLength(1)
    expect(typeof skipped[0]!.data.reason).toBe("string")
    expect(String(skipped[0]!.data.reason).length).toBeGreaterThan(0)
  })
}

test("Given the happy fixture and an extra -f comment field with -X POST, When approve_command runs, Then it still auto-approves and sends every original field", async () => {
  const s = scenario()
  s.command = `gh api -X POST repos/${BT_REPO}/actions/runs/${RUN}/pending_deployments -f state=approved -f comment=ok -F 'environment_ids[]=12'`
  const { out, calls } = await run(s)

  expect(out.ok).toBe(true)
  expect(out.needs_question).toBeUndefined()
  const post = posts(calls)
  expect(post).toHaveLength(1)
  expect(post[0]!.join(" ")).toContain("state=approved")
  expect(post[0]!.join(" ")).toContain("comment=ok")
  expect(post[0]!.join(" ")).toContain("environment_ids[]=12")
  expect(autoRows()).toHaveLength(1)
})

test("Given all conditions hold, When the rule is advise, off, or disabled by env, Then Alex is asked and no deploy.auto row is written; advise journals the would-approve", async () => {
  const ask = async () => {
    const { out, calls } = await run({ ...scenario(), priorAuto: 0 })
    expect(out.ok).toBe(false)
    expect(out.needs_question).toBe(true)
    expect(posts(calls)).toHaveLength(0)
  }

  setMode(db, "deploy-auto", "advise")
  await ask()
  const eligible = rows("deploy.auto_eligible")
  expect(eligible).toHaveLength(1)
  expect(eligible[0]!.data.would_auto_approve).toBe(true)

  setMode(db, "deploy-auto", "off")
  await ask()
  setMode(db, "deploy-auto", "enforce")
  process.env.HARNESS_DISABLE = "deploy-auto"
  await ask()

  expect(rows("deploy.auto_eligible")).toHaveLength(1) // off and env-disabled added none
  expect(autoRows()).toHaveLength(0)
})
