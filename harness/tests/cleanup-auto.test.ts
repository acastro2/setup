// Spec-first tests for the `cleanup-auto` rule: approve_command auto-runs a cleanup only when nothing can be lost, and asks Alex otherwise.
// Source of every expected value: the cleanup-auto spec (Alex 2026-12-13). Git cases use real git against a bare "origin"; GitHub is a fake Gh.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import type { judge } from "../src/judgment.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { RULES, seed, setMode } from "../src/ledger/registry.ts"
import { approveCommand } from "../src/worktree/command.ts"
import { spawnGit, type Gh } from "../src/worktree/merge.ts"

const ENV_KEYS = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "HARNESS_NO_GH"]

let dir: string
let db: Database
let savedEnv: Record<string, string | undefined>

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-cleanup-auto-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  delete process.env.HARNESS_NO_GH
  Object.assign(process.env, {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  })
  db = openLedger()
  seed(db)
})

afterEach(() => {
  db.close()
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_DISABLE
  rmSync(dir, { recursive: true, force: true })
})

function makeQuestionServer(): Server {
  return {
    getClientVersion: () => ({ name: "opencode", version: "1.0.0" }),
    getClientCapabilities: () => ({}),
  } as unknown as Server
}

function makeElicitServer(seen: string[]): Server {
  return {
    getClientVersion: () => ({ name: "other-client", version: "1.0.0" }),
    getClientCapabilities: () => ({ elicitation: { form: {} } }),
    elicitInput: async (params: { message: string }) => {
      seen.push(params.message)
      return { action: "accept", content: { confirm: true } }
    },
  } as unknown as Server
}

const noJudge: typeof judge = async () => ({ matters: { value: 0.1, source: "jev" } })

// ---------- real git world: a bare origin whose path looks like github.com/o/bt-x.git, plus a clone ----------

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function commit(cwd: string, file: string, content: string, msg: string): string {
  writeFileSync(join(cwd, file), content)
  git(cwd, "add", "-A")
  git(cwd, "commit", "-q", "-m", msg)
  return git(cwd, "rev-parse", "HEAD")
}

interface World {
  origin: string
  clone: string
}

function world(): World {
  const origin = join(dir, "github.com", "o", "bt-x.git")
  mkdirSync(dirname(origin), { recursive: true })
  expect(Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main", origin]).exitCode).toBe(0)
  const clone = join(dir, "clone")
  mkdirSync(clone)
  git(clone, "init", "-q", "-b", "main")
  git(clone, "remote", "add", "origin", origin)
  writeFileSync(join(clone, ".gitignore"), "node_modules/\n.env\n")
  commit(clone, "README.md", "base\n", "base")
  git(clone, "push", "-q", "-u", "origin", "main")
  git(clone, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
  return { origin, clone }
}

// A branch with n commits off main; the clone stays on main afterwards. Returns the tip.
function mkBranch(w: World, name: string, n = 1): string {
  git(w.clone, "checkout", "-q", "-b", name, "main")
  let tip = ""
  for (let i = 0; i < n; i++) tip = commit(w.clone, `${name}-${i}.txt`, `${name} ${i}\n`, `${name} ${i}`)
  git(w.clone, "checkout", "-q", "main")
  return tip
}

const branchExists = (w: World, name: string) => Bun.spawnSync(["git", "-C", w.clone, "show-ref", "--verify", "--quiet", `refs/heads/${name}`]).exitCode === 0

// ---------- fake GitHub (only the Gh seam): merged PRs for `gh pr list`; everything else is a no-op ----------

interface Hub {
  merged: Array<{ number: number; head: string; oid: string }>
}

const hub = (over: Partial<Hub> = {}): Hub => ({ merged: [], ...over })

function makeGh(h: Hub): Gh {
  return (args) => {
    if (args[0] === "auth") return { code: 1, stdout: "", stderr: "" }
    if (args[0] === "pr" && args[1] === "list") {
      const i = args.findIndex((a) => a === "--head" || a === "-H")
      const head = i >= 0 ? args[i + 1] : undefined
      const list = h.merged.filter((m) => !head || m.head === head)
      return { code: 0, stdout: JSON.stringify(list.map((m) => ({ number: m.number, state: "MERGED", headRefName: m.head, headRefOid: m.oid, mergedAt: "2026-12-01T00:00:00Z" }))), stderr: "" }
    }
    return { code: 0, stdout: "{}", stderr: "" }
  }
}

// ---------- journal helpers ----------

function rows(event: string) {
  const r = db.query("select outcome, rule_id, session_id, data_json from journal where event = ? order by seq asc").all(event) as Array<{
    outcome: string | null
    rule_id: string | null
    session_id: string
    data_json: string
  }>
  return r.filter((x) => x.session_id === "s1").map((x) => ({ outcome: x.outcome, rule_id: x.rule_id, data: JSON.parse(x.data_json) as Record<string, any> }))
}

function seedAuto(n: number, ageMs = 0) {
  upsertSession(db, { id: "prior", tool: "unknown" })
  for (let i = 0; i < n; i++) append(db, { session_id: "prior", event: "cleanup.auto", outcome: "allow", time: Date.now() - ageMs, data: { kind: "branch-delete" } })
}

type Out = Awaited<ReturnType<typeof approveCommand>>

async function approve(command: string, h: Hub, server: Server = makeQuestionServer()) {
  const out = await approveCommand(server, db, { session: "s1", command }, makeGh(h), spawnGit, noJudge)
  return { out }
}

function expectAuto(out: Out) {
  expect(out.ok).toBe(true)
  expect(out.needs_question).toBeFalsy()
  expect(out.questions).toBeUndefined()
  const auto = rows("cleanup.auto")
  expect(auto).toHaveLength(1)
  expect(auto[0]!.rule_id).toBe("cleanup-auto")
  expect(auto[0]!.data.kind).toBeTruthy()
  expect(auto[0]!.data.proof).toBeTruthy()
  expect(rows("cleanup.auto_skipped")).toHaveLength(0)
}

function expectAsk(out: Out, reason?: string) {
  expect(out.ok).toBe(false)
  expect(out.needs_question).toBe(true)
  expect(out.questions![0]!.question).toContain("🟡 AUTO:")
  expect(rows("cleanup.auto")).toHaveLength(0)
  const skipped = rows("cleanup.auto_skipped")
  expect(skipped).toHaveLength(1)
  expect(typeof skipped[0]!.data.reason).toBe("string")
  expect(String(skipped[0]!.data.reason).length).toBeGreaterThan(0)
  if (reason) expect(skipped[0]!.data.reason).toBe(reason)
}

// ---------- registry ----------

test("Given the harness registry, When rules are listed, Then cleanup-auto is a tool.before worktree rule that defaults to enforce", () => {
  const r = RULES.find((x) => x.id === "cleanup-auto")
  expect(r).toMatchObject({ event: "tool.before", module: "worktree", default_mode: "enforce" })
})

// ---------- 1. git branch -D ----------

const branchCmd = (w: World, b: string) => `git -C ${w.clone} branch -D ${b}`

const BRANCH_AUTO: Array<{ name: string; setup: (w: World) => { h: Hub; b: string } }> = [
  {
    name: "a branch fast-forward merged into origin's default",
    setup: (w) => {
      mkBranch(w, "ff", 2)
      git(w.clone, "merge", "-q", "--ff-only", "ff")
      git(w.clone, "push", "-q", "origin", "main")
      return { h: hub(), b: "ff" }
    },
  },
  {
    name: "a two-commit branch squash-merged, with a merged PR whose headRefOid is the tip",
    setup: (w) => {
      const tip = mkBranch(w, "sq", 2)
      git(w.clone, "merge", "-q", "--squash", "sq")
      writeFileSync(join(w.clone, "README.md"), "edited while squashing\n") // the squash commit differs from the branch diff, so only the PR can prove the merge
      git(w.clone, "add", "-A")
      git(w.clone, "commit", "-q", "-m", "squash sq")
      git(w.clone, "push", "-q", "origin", "main")
      return { h: hub({ merged: [{ number: 9, head: "sq", oid: tip }] }), b: "sq" }
    },
  },
  {
    name: "an unmerged branch that origin has at the same tip",
    setup: (w) => {
      mkBranch(w, "pushed", 1)
      git(w.clone, "push", "-q", "origin", "pushed")
      return { h: hub(), b: "pushed" }
    },
  },
  {
    name: "an unmerged local branch that is behind its origin copy (its tip is an ancestor of origin's tip)",
    setup: (w) => {
      mkBranch(w, "behind", 2)
      git(w.clone, "push", "-q", "origin", "behind")
      git(w.clone, "branch", "-f", "behind", "behind~1")
      return { h: hub(), b: "behind" }
    },
  },
]

for (const c of BRANCH_AUTO) {
  test(`Given ${c.name}, When approve_command runs branch -D, Then the branch is deleted with no question and one cleanup.auto row`, async () => {
    const w = world()
    const { h, b } = c.setup(w)
    const { out } = await approve(branchCmd(w, b), h)

    expectAuto(out)
    expect(branchExists(w, b)).toBe(false)
  })
}

const BRANCH_ASK: Array<{ name: string; setup: (w: World) => { h: Hub; b: string } }> = [
  {
    name: "a local-only branch with an unpushed commit",
    setup: (w) => {
      mkBranch(w, "local", 1)
      return { h: hub(), b: "local" }
    },
  },
  {
    name: "a branch whose origin copy was deleted (stale origin/<b> tracking ref remains) and was never merged",
    setup: (w) => {
      mkBranch(w, "gone", 1)
      git(w.clone, "push", "-q", "origin", "gone")
      git(w.origin, "update-ref", "-d", "refs/heads/gone")
      git(w.clone, "rev-parse", "--verify", "refs/remotes/origin/gone") // the stale ref is really there
      return { h: hub(), b: "gone" }
    },
  },
]

for (const c of BRANCH_ASK) {
  test(`Given ${c.name}, When approve_command runs branch -D, Then it asks Alex, deletes nothing, and journals auto_skipped`, async () => {
    const w = world()
    const { h, b } = c.setup(w)
    const { out } = await approve(branchCmd(w, b), h)

    expectAsk(out)
    expect(branchExists(w, b)).toBe(true)
  })
}

// ---------- 2. git worktree remove --force ----------

interface Wt {
  w: World
  path: string
}

// A worktree on its own branch with one commit; `push` decides whether origin has that commit.
function mkWt(name: string, push = true): Wt {
  const w = world()
  const path = join(dir, `wt-${name}`)
  git(w.clone, "worktree", "add", "-q", "-b", name, path, "main")
  commit(path, `${name}.txt`, "work\n", `${name} work`)
  if (push) git(path, "push", "-q", "origin", name)
  return { w, path }
}

const wtCmd = (t: Wt) => `git -C ${t.w.clone} worktree remove --force ${t.path}`

test("Given a clean worktree except an ignored node_modules/ dir, and HEAD pushed to origin, When approve_command runs worktree remove --force, Then the worktree is removed with no question and one cleanup.auto row", async () => {
  const t = mkWt("clean")
  mkdirSync(join(t.path, "node_modules", "pkg"), { recursive: true })
  writeFileSync(join(t.path, "node_modules", "pkg", "index.js"), "x\n")
  const { out } = await approve(wtCmd(t), hub())

  expectAuto(out)
  expect(existsSync(t.path)).toBe(false)
})

// Holes where git's own status hides data that `worktree remove --force` would still delete. HEAD is pushed in every row, so only the hole matters.
function addSubmodule(path: string) {
  const sub = join(dir, "sub")
  mkdirSync(sub)
  git(sub, "init", "-q", "-b", "main")
  commit(sub, "s.txt", "s\n", "sub")
  git(path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "libs/sub")
  git(path, "commit", "-q", "-m", "add submodule")
  git(path, "push", "-q", "origin", "dirty")
  expect(git(path, "status", "--porcelain")).toBe("") // the worktree looks clean
}

test("Given a clean worktree with a pristine submodule at the recorded commit, When approve_command runs worktree remove --force, Then it is removed with no question", async () => {
  const t = mkWt("dirty")
  addSubmodule(t.path)
  const { out } = await approve(wtCmd(t), hub())

  expectAuto(out)
  expect(existsSync(t.path)).toBe(false)
})

test("Given a worktree with a modified file inside its submodule, When approve_command runs worktree remove --force, Then it asks Alex and keeps the worktree", async () => {
  const t = mkWt("dirty")
  addSubmodule(t.path)
  writeFileSync(join(t.path, "libs/sub/s.txt"), "changed\n")
  const { out } = await approve(wtCmd(t), hub())

  expectAsk(out, "worktree_dirty")
  expect(existsSync(t.path)).toBe(true)
})

test("Given a clean worktree whose HEAD was fast-forward merged into origin's default but never pushed on its own branch, When approve_command runs worktree remove --force, Then it is removed with no question", async () => {
  const t = mkWt("merged", false)
  git(t.w.clone, "merge", "-q", "--ff-only", "merged")
  git(t.w.clone, "push", "-q", "origin", "main")
  const { out } = await approve(wtCmd(t), hub())

  expectAuto(out)
  expect(existsSync(t.path)).toBe(false)
})

const WT_ASK: Array<{ rule: string; push?: boolean; dirty: (path: string, t: Wt) => void; reason?: string; keeps?: string }> = [
  {
    rule: "status.showUntrackedFiles=no in the repo config and an untracked precious.txt (status looks clean)",
    keeps: "precious.txt",
    dirty: (p, t) => {
      git(t.w.clone, "config", "status.showUntrackedFiles", "no")
      writeFileSync(join(p, "precious.txt"), "irreplaceable\n")
      expect(git(p, "status", "--porcelain")).toBe("")
    },
  },
  {
    rule: "an ignored cfg/.env inside a subdirectory (git collapses it to `!! cfg/`)",
    keeps: "cfg/.env",
    reason: "ignored_dir_not_build_output",
    dirty: (p) => {
      mkdirSync(join(p, "cfg"))
      writeFileSync(join(p, "cfg", ".env"), "SECRET=1\n")
      expect(git(p, "status", "--porcelain", "--ignored")).toBe("!! cfg/")
    },
  },
  { rule: "a modified tracked file", dirty: (p) => writeFileSync(join(p, "README.md"), "changed\n"), reason: "worktree_dirty" },
  { rule: "an untracked file", dirty: (p) => writeFileSync(join(p, "new.txt"), "n\n"), reason: "worktree_dirty" },
  { rule: "an ignored .env file", dirty: (p) => writeFileSync(join(p, ".env"), "SECRET=1\n"), reason: "ignored_file" },
  { rule: "a clean tree whose HEAD commit is not on origin and not merged", push: false, dirty: () => {}, reason: "head_unpushed" },
]

for (const c of WT_ASK) {
  test(`Given ${c.rule}, When approve_command runs worktree remove --force, Then it asks Alex, removes nothing, and journals auto_skipped`, async () => {
    const t = mkWt("dirty", c.push ?? true)
    c.dirty(t.path, t)
    const { out } = await approve(wtCmd(t), hub())
    if (c.keeps) expect(existsSync(join(t.path, c.keeps))).toBe(true)

    expectAsk(out, c.reason)
    expect(existsSync(t.path)).toBe(true)
  })
}

// ---------- modes, cap, other clients, other commands ----------

// An ff-merged branch: auto-eligible when the rule is on.
function eligibleBranch(name: string) {
  const w = world()
  mkBranch(w, name, 1)
  git(w.clone, "merge", "-q", "--ff-only", name)
  git(w.clone, "push", "-q", "origin", "main")
  return w
}

test("Given an auto-eligible branch delete, When the rule is advise, off, or disabled by env, Then Alex is asked and nothing runs; advise journals one auto_eligible row and the others journal no cleanup.* row", async () => {
  const w = eligibleBranch("m")
  const asked = async () => {
    const { out } = await approve(branchCmd(w, "m"), hub())
    expect(out.ok).toBe(false)
    expect(out.needs_question).toBe(true)
    expect(branchExists(w, "m")).toBe(true)
    return out
  }
  const count = () => ["cleanup.auto", "cleanup.auto_skipped", "cleanup.auto_eligible"].map((e) => rows(e).length)

  setMode(db, "cleanup-auto", "advise")
  await asked()
  const eligible = rows("cleanup.auto_eligible")
  expect(eligible).toHaveLength(1)
  expect(eligible[0]!.data.would_auto).toBe(true)
  expect(count()).toEqual([0, 0, 1])

  setMode(db, "cleanup-auto", "off")
  const off = await asked()
  expect(off.questions![0]!.question).not.toContain("AUTO")
  process.env.HARNESS_DISABLE = "cleanup-auto"
  setMode(db, "cleanup-auto", "enforce")
  await asked()
  expect(count()).toEqual([0, 0, 1]) // off and env-disabled added nothing
})

test("Given 30 cleanup.auto rows in the last hour, When an auto-eligible cleanup arrives, Then it asks with reason hourly_cap and runs nothing", async () => {
  const w = eligibleBranch("cap")
  seedAuto(30)
  const { out } = await approve(branchCmd(w, "cap"), hub())

  expectAsk(out, "hourly_cap")
  expect(branchExists(w, "cap")).toBe(true)
})

test("Given 30 cleanup.auto rows in the last hour, When an auto-eligible worktree removal arrives, Then it asks with reason hourly_cap and removes nothing", async () => {
  const t = mkWt("capwt")
  seedAuto(30)
  const { out } = await approve(wtCmd(t), hub())

  expectAsk(out, "hourly_cap")
  expect(existsSync(t.path)).toBe(true)
})

test("Given 29 cleanup.auto rows in the last hour and 40 older than an hour, When an auto-eligible cleanup arrives, Then it still runs automatically", async () => {
  const w = eligibleBranch("cap")
  seedAuto(29)
  seedAuto(40, 2 * 3600_000)
  const { out } = await approve(branchCmd(w, "cap"), hub())

  expect(out.ok).toBe(true)
  expect(out.needs_question).toBeFalsy()
  expect(branchExists(w, "cap")).toBe(false)
  expect((db.query("select count(*) c from journal where event = 'cleanup.auto' and session_id = 's1'").get() as { c: number }).c).toBe(1)
})

test("Given an elicitation-only client, When one cleanup is provable and one is not, Then the first runs with no elicitation and the second elicits once with the AUTO line", async () => {
  const w = eligibleBranch("ok")
  mkBranch(w, "risky", 1)
  const seen: string[] = []

  const auto = await approve(branchCmd(w, "ok"), hub(), makeElicitServer(seen))
  expectAuto(auto.out)
  expect(seen).toHaveLength(0)
  expect(branchExists(w, "ok")).toBe(false)

  const asked = await approve(branchCmd(w, "risky"), hub(), makeElicitServer(seen))
  expect(seen).toHaveLength(1)
  expect(seen[0]).toContain("🟡 AUTO:")
  expect(asked.out.ok).toBe(true) // Alex accepted the elicitation
  expect(branchExists(w, "risky")).toBe(false)
  expect(rows("cleanup.auto")).toHaveLength(1)
  expect(rows("cleanup.auto_skipped")).toHaveLength(1)
})

test("Given a gh pr merge (not a cleanup), When approve_command runs, Then it asks as before: no AUTO line and no cleanup.* rows", async () => {
  const gh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") return { code: 0, stdout: JSON.stringify([{ name: "test", state: "SUCCESS", bucket: "pass", workflow: "CI" }]), stderr: "" }
    if (args[0] === "pr" && args[1] === "view") return { code: 0, stdout: JSON.stringify({ title: "Fix", files: [{ path: "src/a.ts" }] }), stderr: "" }
    return { code: 0, stdout: "", stderr: "" }
  }
  const out = await approveCommand(makeQuestionServer(), db, { session: "s1", command: "gh pr merge https://github.com/acme/app/pull/412 --squash" }, gh, spawnGit, noJudge)

  expect(out.needs_question).toBe(true)
  expect(out.questions![0]!.question).not.toContain("AUTO")
  expect(["cleanup.auto", "cleanup.auto_skipped", "cleanup.auto_eligible"].flatMap((e) => rows(e))).toHaveLength(0)
})
