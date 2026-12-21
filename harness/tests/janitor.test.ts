// Janitor and cgroup cap (Alex 2026-11-30 / 2026-12-02): a test or build run using 60 s of CPU (or hung past
// 10 min wall) is killed and its agent is told once; sessions live under harness-agents/ with a machine budget
// and per-session 8 GiB / 4096 pids (no per-session cpu.max). The process table is injected so no test waits.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeCore } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { upsertSession } from "../src/ledger/journal.ts"
import { PARENT_GROUP, capSession, setAgentPid } from "../src/policies/cgroup.ts"
import { janitorTick, killedLine } from "../src/policies/janitor.ts"
import type { Sample } from "../src/policies/processes.ts"

let dir: string
let db: Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-janitor-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
  db = openLedger()
  upsertSession(db, { id: "s1", tool: "claude", cwd: "/tmp" })
  setAgentPid(db, "s1", ROOT)
})

afterEach(() => {
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_JUDGE
  delete process.env.HARNESS_CGROUP_ROOT
  rmSync(dir, { recursive: true, force: true })
})

// A fake process tree: the claude session root, a 90 s vitest, a 30 s vitest, and a vitest outside it.
const ROOT = 9100
const SLOW = 9200
const FAST = 9201
const CONTENDED = 9202
const HUNG = 9203
const OUTSIDE = 9400
// A true orphan (ppid 1) with no live session above it.
const ORPHAN_SLOW = 9500
const GITMSG = 9600
const GITMSG2 = 9601
const HARNESS = 9700
// `sh -c "npm ci; npx vitest run"` (seen live 2026-12-04): the wrapper's tree CPU holds the finished install.
const WRAP = 9800
const WRAP_CHILD = 9801
const WRAP2 = 9802
const WRAP2_CHILD = 9803
// A user's own terminal shell and dev server, outside any agent tree.
const USER_SHELL = 9900
const USER_VITE = 9901
const AGES: Record<number, number> = {
  [ROOT]: 500,
  [SLOW]: 90,
  [FAST]: 30,
  [CONTENDED]: 120,
  [HUNG]: 600,
  [OUTSIDE]: 90,
  [ORPHAN_SLOW]: 900,
  [GITMSG]: 900,
  [GITMSG2]: 900,
  [HARNESS]: 900,
  [USER_SHELL]: 3600,
  [USER_VITE]: 40 * 60,
}
const CPUS: Record<number, number> = {
  [WRAP]: 82,
  [WRAP_CHILD]: 20,
  [WRAP2]: 90,
  [WRAP2_CHILD]: 70,
  [CONTENDED]: 20,
  [HUNG]: 2,
}
const VITEST = "node /repo/node_modules/.bin/vitest run"
const VITE = "node /repo/node_modules/.bin/vite"
const CMDS: Record<number, string> = {
  [SLOW]: VITEST,
  [FAST]: VITEST,
  [CONTENDED]: VITEST,
  [HUNG]: VITEST,
  [OUTSIDE]: VITEST,
  [ORPHAN_SLOW]: VITEST,
  [GITMSG]: `zsh -c 'git add -A && git commit -q --amend -m "fix(registry): regenerate vitest fixtures"'`,
  // /proc joins argv with spaces, so a quoted message loses its quotes: a bare `&& vitest` here is message text.
  [GITMSG2]: "zsh -c cd /repo && git commit -q --amend -m fix && vitest run",
  [HARNESS]: "bun /home/u/.agents/skills/harness/src/eval/replay.ts diff",
  [WRAP]: "sh -c cd services/gui && npm ci --prefer-offline --silent; npx vitest run",
  [WRAP_CHILD]: VITEST,
  [WRAP2]: "sh -c cd services/gui && npm ci --prefer-offline --silent; npx vitest run",
  [WRAP2_CHILD]: VITEST,
  [USER_SHELL]: "zsh",
  [USER_VITE]: VITE,
}
const UID = typeof process.getuid === "function" ? process.getuid() : 0
const sample = (pid: number, ppid: number, comm = pid === ROOT ? "claude" : "node"): Sample => ({
  pid,
  ppid,
  rssKb: 0,
  cpu: 0,
  ageS: AGES[pid] ?? 0,
  comm,
  uid: UID,
})
const tree = (): Sample[] => [sample(ROOT, 1), sample(SLOW, ROOT), sample(FAST, ROOT), sample(OUTSIDE, 1)]
// A live root with only a fast run in it, plus true orphans (ppid 1): isolates the orphan kill and its (non-)announcement.
const lonely = (...pids: number[]): Sample[] => [sample(ROOT, 1), sample(FAST, ROOT), ...pids.map((p) => sample(p, 1))]
// Children of the live root: the matcher must still refuse a runner word that is only a git message.
const under = (...pids: number[]): Sample[] => [...tree(), ...pids.map((p) => sample(p, ROOT))]

// Run the janitor against the fake table; return the pids it signalled.
async function run(now = Date.now(), all: Sample[] = tree()): Promise<number[]> {
  const signalled: number[] = []
  await janitorTick(db, now, {
    all,
    ageS: (pid) => AGES[pid] ?? null,
    cpuS: (pid) => CPUS[pid] ?? AGES[pid] ?? null,
    cmd: (pid) => CMDS[pid] ?? "",
    cgroup: () => "",
    signal: (pid) => signalled.push(pid),
    escalateMs: 0,
  })
  return signalled
}

const killedRows = () => db.query("select session_id, data_json from journal where event = 'heavy.killed'").all() as { session_id: string | null; data_json: string }[]

test("a test run older than 60 s in a session tree is killed and journaled", async () => {
  const killed = await run()
  expect(killed).toContain(SLOW)
  const rows = killedRows()
  expect(rows.length).toBe(1)
  expect(rows[0]!.session_id).toBe("s1")
  expect(JSON.parse(rows[0]!.data_json).pid).toBe(SLOW)
})

test("a run of 30 s is left alone", async () => {
  expect(await run()).not.toContain(FAST)
})

test("a run outside every session tree is never killed", async () => {
  expect(await run()).not.toContain(OUTSIDE)
})

test("an orphaned test run past 10 min is killed with reason orphan and never told to a session", async () => {
  const now = Date.now()
  const killed = await run(now, lonely(ORPHAN_SLOW))
  expect(killed).toContain(ORPHAN_SLOW)
  const row = killedRows().find((r) => JSON.parse(r.data_json).pid === ORPHAN_SLOW)!
  expect(row.session_id).toBeNull()
  expect(JSON.parse(row.data_json).reason).toBe("orphan")
  expect(killedLine(db, "s1", now)).toBeNull() // an orphan has no session to tell
})

test("a vite dev server 40 min old under a user zsh is not killed while a session is live", async () => {
  const killed = await run(Date.now(), [sample(ROOT, 1), sample(FAST, ROOT), sample(USER_SHELL, 1, "zsh"), sample(USER_VITE, USER_SHELL)])
  expect(killed).not.toContain(USER_VITE)
  expect(killedRows()).toHaveLength(0)
})

test("a git commit line that names vitest is never matched, and the harness's own replay is never killed", async () => {
  // GITMSG and GITMSG2 are children of the live root, so the OLD matcher would kill them (age 900 s); the new one must not.
  const killed = await run(Date.now(), [...under(GITMSG, GITMSG2), sample(HARNESS, 1)])
  expect(killed).not.toContain(GITMSG)
  expect(killed).not.toContain(GITMSG2)
  expect(killed).not.toContain(HARNESS)
})

test("a contended run (120 s wall, 20 s CPU) survives, while a hung run (10 min wall, 2 s CPU) is killed", async () => {
  const now = Date.now()
  const killed = await run(now, [sample(ROOT, 1), sample(CONTENDED, ROOT), sample(HUNG, ROOT)])
  expect(killed).not.toContain(CONTENDED)
  expect(killed).toContain(HUNG)
  const d = JSON.parse(killedRows()[0]!.data_json)
  expect([d.pid, d.cpu, d.age, d.trigger]).toEqual([HUNG, 2, 600, "wall"])
  expect(killedLine(db, "s1", now)).toContain("ran 10 min")
})

test("moving a session out of the old flat group also moves the children left there (opencode-pty, seen live 2026-12-02)", () => {
  const root = mkdtempSync(join(tmpdir(), "harness-cgroup-"))
  try {
    const pid = 424242
    const flat = join(root, `harness-${pid}`)
    mkdirSync(flat, { recursive: true })
    writeFileSync(join(flat, "cgroup.procs"), "777\n")
    expect(capSession(pid, root).ok).toBe(true)
    // A real cgroup.procs takes one pid per write; this plain file keeps the last one, the child.
    expect(readFileSync(join(root, PARENT_GROUP, `harness-${pid}`, "cgroup.procs"), "utf8")).toBe("777")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a sh -c wrapper is not judged on its tree CPU (a chained npm ci counts there); its runner child is", async () => {
  const all = [sample(ROOT, 1), sample(WRAP, ROOT, "sh"), sample(WRAP_CHILD, WRAP), sample(WRAP2, ROOT, "sh"), sample(WRAP2_CHILD, WRAP2)]
  const killed = await run(Date.now(), all)
  expect(killed).not.toContain(WRAP)
  expect(killed).not.toContain(WRAP_CHILD)
  expect(killed).not.toContain(WRAP2)
  expect(killed).toContain(WRAP2_CHILD)
})

test("a 90 s CPU runner under run-verify.ts or with /harness-verify-* in cmdline is not killed", async () => {
  const VERIFY = 9950
  const VERIFY_CHILD = 9951
  const VERIFY_TMP = 9952
  const all = [
    sample(ROOT, 1),
    sample(VERIFY, ROOT, "bun"),
    sample(VERIFY_CHILD, VERIFY),
    sample(VERIFY_TMP, ROOT),
  ]
  const cmds: Record<number, string> = {
    [VERIFY]: "bun /home/u/.agents/skills/harness/src/proof/run-verify.ts --worktree /tmp/wt",
    [VERIFY_CHILD]: "node /repo/node_modules/.bin/vitest run",
    [VERIFY_TMP]: "node /tmp/harness-verify-abc123/node_modules/.bin/playwright test",
  }
  const signalled: number[] = []
  await janitorTick(db, Date.now(), {
    all,
    ageS: () => 90,
    cpuS: () => 90,
    cmd: (pid) => cmds[pid] ?? "",
    cgroup: () => "",
    signal: (pid) => signalled.push(pid),
    escalateMs: 0,
  })
  expect(signalled).toEqual([])
  expect(killedRows()).toHaveLength(0)
})
