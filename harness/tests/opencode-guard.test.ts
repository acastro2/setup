// OpenCode splits a shell command into resources and drops a leading `cd`. The old plugin read resources[0] only
// (live bypass 2026-11-29: `echo probe-first && rm -rf X` ran). Kept small: the shapes above, on the OpenCode path.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/adapters/opencode-plugin.ts"
import { closeCore } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { seed } from "../src/ledger/registry.ts"

let dir: string
let db: Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-ocguard-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  db = openLedger()
  seed(db)
})

afterEach(() => {
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_PLUGIN_HOT_RELOAD
  rmSync(dir, { recursive: true, force: true })
})

async function load(directory = "/tmp") {
  const hooks: Record<string, (e: any) => any> = {}
  const hook = async (name: string, fn: (e: any) => any) => void (hooks[name] = fn)
  const dispose = await plugin.setup({
    location: { directory },
    permission: { hook },
    tool: { hook },
    session: { hook, get: async () => ({}), context: async () => [], synthetic: async () => {} },
    event: { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }) },
  } as any)
  return { hooks, dispose }
}

const HOME = process.env.HOME || homedir()
const RM = `rm -rf ${HOME}/Developer/zz-guard-probe-does-not-exist`

async function evaluate(action: string, resources: string[]) {
  const { hooks, dispose } = await load()
  const e: any = { sessionID: "oc-guard", action, resources }
  await hooks.evaluate(e)
  dispose()
  return e
}

async function raw(tool: string, input: Record<string, unknown>): Promise<string | null> {
  const { hooks, dispose } = await load()
  try {
    await hooks["execute.before"]({ tool, sessionID: "oc-guard", id: "c1", input })
    return null
  } catch (err) {
    return (err as Error).message
  } finally {
    dispose()
  }
}

describe("the OpenCode path denies the same shapes", () => {
  test("a harmless first piece does not hide a recursive delete", async () => {
    expect((await evaluate("shell", ["echo probe-first", RM])).effect).toBe("deny")
  })
  test("harmless pieces are allowed", async () => {
    expect((await evaluate("shell", ["git status", "ls"])).effect).toBeUndefined()
  })
  test("the raw command is guarded: echo a && rm -rf is denied", async () => {
    expect(await raw("shell", { command: `echo a && ${RM}` })).toContain("Recursive delete")
  })
  test("a config file second in a patch is denied", async () => {
    const patch = `*** Begin Patch\n*** Update File: /tmp/ok.txt\n@@\n-a\n+b\n*** Update File: ${join(HOME, ".claude", "settings.json")}\n@@\n-a\n+b\n*** End Patch`
    expect(await raw("patch", { patchText: patch })).not.toBeNull()
  })
  test("when the ledger cannot open, both paths fail closed", async () => {
    process.env.HARNESS_STATE_DIR = join(dir, "ledger.db", "no-such-dir")
    closeCore()
    expect((await evaluate("shell", ["echo probe-first", RM])).effect).toBe("deny")
    expect(await raw("shell", { command: `echo a && ${RM}` })).toContain("Recursive delete")
    expect((await evaluate("shell", ["git status", "ls"])).effect).toBeUndefined()
  })
  test("subtask with no model is denied by spawn-model", async () => {
    expect(await raw("subtask", { task: "summarize the diff" })).toContain("Set `model`")
  })
  test("subtask from a root session with an explicit model is allowed without ACCEPTANCE", async () => {
    expect(await raw("subtask", { task: "summarize the diff", model: "cursor/gemini-4-neon#Medium" })).toBeNull()
  })
  test("subtask from a worker session enforces spawn-lane (cheap lane only)", async () => {
    const now = Date.now()
    db.query("insert or replace into sessions(id, tool, parent_session_id, cwd, started_at) values(?, 'opencode', null, '/tmp', ?)").run("root-parent", now)
    db.query("insert or replace into sessions(id, tool, parent_session_id, cwd, started_at) values(?, 'opencode', ?, '/tmp', ?)").run("oc-guard", "root-parent", now)
    expect(await raw("subtask", { task: "nested work", model: "cursor/gemini-4-neon#Medium" })).toContain("cheap lane")
    expect(await raw("subtask", { task: "nested work", model: "cursor/gemini-4-hydrogen#High" })).toContain("cheap lane")
    expect(await raw("subtask", { task: "nested work", model: "cursor/gemini-helium#High" })).toBeNull()
  })
  test("hot-reloads active core when HARNESS_STATE_DIR/current flips without reloading the plugin", async () => {
    const v1 = join(dir, "applied", "v1")
    const v2 = join(dir, "applied", "v2")
    mkdirSync(join(v1, "harness", "src"), { recursive: true })
    mkdirSync(join(v2, "harness", "src"), { recursive: true })
    writeFileSync(
      join(v1, "harness", "src", "core.ts"),
      `export function closeCore() {}\nexport async function decide() { return { outcome: "allow", context: "hot-v1" } }\n`,
    )
    writeFileSync(
      join(v2, "harness", "src", "core.ts"),
      `export function closeCore() {}\nexport async function decide() { return { outcome: "allow", context: "hot-v2" } }\n`,
    )
    const current = join(dir, "current")
    symlinkSync(v1, current)
    process.env.HARNESS_PLUGIN_HOT_RELOAD = "1"

    const { hooks, dispose } = await load()
    try {
      const r1: any = { sessionID: "oc-hot", tool: "read", input: {}, result: { content: [] } }
      await hooks["execute.after"](r1)
      expect(r1.result.content.map((c: any) => c.text)).toContain("hot-v1")

      const nextLink = join(dir, "current.next")
      symlinkSync(v2, nextLink)
      renameSync(nextLink, current)

      const r2: any = { sessionID: "oc-hot", tool: "read", input: {}, result: { content: [] } }
      await hooks["execute.after"](r2)
      expect(r2.result.content.map((c: any) => c.text)).toContain("hot-v2")
    } finally {
      dispose()
    }
  })
})

// The permission event has no top-level id: the tool call is `source.id`. Reading `id` judged the pieces again, without
// the workdir, so a commit in a worktree was denied as a main-checkout write (OpenCode 2.6.7).
describe("a shell call is judged once, with its workdir", () => {
  const pieces = ["git add -A", "git commit -m fix"]
  const source = (id: string) => ({ type: "tool", messageID: "m1", id })
  const scratchRoots = process.env.HARNESS_SCRATCH_ROOTS
  let main: string
  let worktree: string

  beforeEach(() => {
    process.env.HARNESS_SCRATCH_ROOTS = join(dir, "scratch") // else the temp repo counts as scratch, never a main checkout
    main = join(dir, "main")
    worktree = join(dir, "wt")
    mkdirSync(main)
    const git = (...args: string[]) => {
      const c = ["user.name=t", "user.email=t@t", "commit.gpgsign=false", "core.hooksPath=/dev/null"]
      const r = Bun.spawnSync(["git", ...c.flatMap((v) => ["-c", v]), ...args], { cwd: main })
      if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    }
    git("init", "-b", "main")
    git("commit", "--allow-empty", "-m", "init")
    git("worktree", "add", "-b", "feat", worktree)
  })

  afterEach(() => {
    if (scratchRoots === undefined) delete process.env.HARNESS_SCRATCH_ROOTS
    else process.env.HARNESS_SCRATCH_ROOTS = scratchRoots
  })

  // One plugin instance for both hooks, as in OpenCode: execute.before allows call c1 in the worktree.
  async function allowedInWorktree() {
    const { hooks, dispose } = await load(main)
    const input = { command: pieces.join(" && "), workdir: worktree }
    await hooks["execute.before"]({ tool: "shell", sessionID: "oc-guard", id: "c1", input })
    const evaluate = async (resources: string[], from?: ReturnType<typeof source>) => {
      const e: any = { sessionID: "oc-guard", action: "shell", resources, source: from }
      await hooks.evaluate(e)
      return { effect: e.effect, message: e.message }
    }
    return { evaluate, dispose }
  }

  test("Given an allowed worktree commit, when evaluate asks about that call, then it is not denied", async () => {
    const { evaluate, dispose } = await allowedInWorktree()
    expect(await evaluate(pieces, source("c1"))).toEqual({ effect: undefined, message: undefined })
    dispose()
  })

  test("Given an allowed call, when evaluate asks about another call or none, then the pieces are judged", async () => {
    const { evaluate, dispose } = await allowedInWorktree()
    const denied = (why: string) => ({ effect: "deny", message: expect.stringContaining(why) })
    expect(await evaluate([pieces[0]!, RM], source("c2"))).toEqual(denied("Recursive delete"))
    expect(await evaluate([pieces[0]!, RM])).toEqual(denied("Recursive delete"))
    // The same pieces under another call are judged in the main checkout, so the skip above is what allows them.
    expect(await evaluate(pieces, source("c2"))).toEqual(denied("worktree_new"))
    dispose()
  })
})
