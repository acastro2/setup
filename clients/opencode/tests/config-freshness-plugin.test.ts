import { afterEach, beforeEach, expect, test } from "bun:test"
import { spawnSync, execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import plugin from "../plugins/config-freshness.ts"
import { readStatus } from "../scripts/config-freshness.mjs"

const REAL_GIT = execFileSync("which", ["git"], { encoding: "utf8" }).trim()

function git(cwd: string, args: string[]) {
  const r = spawnSync(REAL_GIT, args, { cwd, encoding: "utf8" })
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`)
  return r
}

function makeRepo(root: string, name: string) {
  const remote = path.join(root, `${name}-remote.git`)
  const seed = path.join(root, `${name}-seed`)
  const local = path.join(root, `${name}-local`)
  git(root, ["init", "--bare", "-q", remote])
  git(root, ["init", "-q", "-b", "main", seed])
  git(seed, ["config", "user.email", "freshness@example.com"])
  git(seed, ["config", "user.name", "Freshness Test"])
  writeFileSync(path.join(seed, "README.md"), `${name} initial\n`)
  git(seed, ["add", "."])
  git(seed, ["commit", "-qm", "init"])
  git(seed, ["remote", "add", "origin", remote])
  git(seed, ["push", "-q", "-u", "origin", "main"])
  git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"])
  git(root, ["clone", "-q", `file://${remote}`, local])
  git(local, ["config", "user.email", "freshness@example.com"])
  git(local, ["config", "user.name", "Freshness Test"])
  return { remote, seed, local }
}

function pushFile(repo: { seed: string }, file: string, content: string) {
  writeFileSync(path.join(repo.seed, file), content)
  git(repo.seed, ["add", "."])
  git(repo.seed, ["commit", "-qm", "remote change"])
  git(repo.seed, ["push", "-q", "origin", "main"])
}

function wrapperGit(root: string, body: string) {
  const dir = path.join(root, "fakebin")
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "git")
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return dir
}

type MockCtx = {
  ctx: any
  state: {
    promptHook: ((input: any, extra?: any) => any) | null
    commands: Map<string, any>
    synthetic: { sessionID: string; text: string }[]
    subscribeOpts: any
    location: string
  }
  events: ReturnType<typeof makeEventStream>
}

function makeEventStream(initial: any[] = []) {
  const queue = [...initial]
  const waiters: (() => void)[] = []
  let ended = false
  return {
    push(event: any) {
      queue.push(event)
      for (const w of waiters.splice(0)) w()
    },
    end() {
      ended = true
      for (const w of waiters.splice(0)) w()
    },
    async *iterable(signal?: AbortSignal) {
      let i = 0
      while (true) {
        if (signal?.aborted) return
        if (i < queue.length) {
          yield queue[i++]
          continue
        }
        if (ended) return
        await new Promise<void>((resolve) => {
          const onAbort = () => resolve()
          signal?.addEventListener("abort", onAbort, { once: true })
          waiters.push(() => {
            signal?.removeEventListener("abort", onAbort)
            resolve()
          })
        })
      }
    },
  }
}

function makeCtx(root: string, initialEvents: any[] = []): MockCtx {
  const events = makeEventStream(initialEvents)
  const state: MockCtx["state"] = {
    promptHook: null,
    commands: new Map(),
    synthetic: [],
    subscribeOpts: null,
    location: root,
  }
  const ctx = {
    location: { directory: root },
    session: {
      hook: (name: string, cb: any) => {
        if (name === "prompt") state.promptHook = cb
        return Promise.resolve({ dispose: async () => {} })
      },
      synthetic: async (input: any) => {
        state.synthetic.push({ sessionID: input.sessionID, text: input.text })
      },
    },
    command: {
      transform: async (cb: any) => {
        cb({ add: (def: any) => state.commands.set(def.name, def) })
      },
    },
    event: {
      subscribe: (opts: any) => {
        state.subscribeOpts = opts
        return events.iterable(opts.signal)
      },
    },
  }
  return { ctx, state, events }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error("waitFor timed out")
}

const ENV_KEYS = [
  "OPENCODE_FRESHNESS_CONFIG_REPO",
  "OPENCODE_FRESHNESS_SKILLS_REPO",
  "OPENCODE_FRESHNESS_STATE_DIR",
  "OPENCODE_FRESHNESS_INTERVAL_SECONDS",
  "OPENCODE_FRESHNESS_MAX_SECONDS",
  "OPENCODE_FRESHNESS_NOTIFY",
  "PATH",
]

let savedEnv: Record<string, string | undefined> = {}
let root = ""

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "freshness-plugin-"))
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  if (root) rmSync(root, { recursive: true, force: true })
})

function setEnv(configRepo: string, skillsRepo: string, stateDir: string, extra: Record<string, string> = {}) {
  process.env.OPENCODE_FRESHNESS_CONFIG_REPO = configRepo
  process.env.OPENCODE_FRESHNESS_SKILLS_REPO = skillsRepo
  process.env.OPENCODE_FRESHNESS_STATE_DIR = stateDir
  process.env.OPENCODE_FRESHNESS_INTERVAL_SECONDS = "600"
  process.env.OPENCODE_FRESHNESS_MAX_SECONDS = "15"
  delete process.env.OPENCODE_FRESHNESS_NOTIFY
  for (const [k, v] of Object.entries(extra)) process.env[k] = v
}

test("setup returns without awaiting network; prompt hook returns fast; notice once per session signature", async () => {
  const config = makeRepo(root, "config")
  const skills = makeRepo(root, "skills")
  pushFile(config, "remote.txt", "remote\n")
  const stateDir = path.join(root, "state")
  const fakebin = wrapperGit(root, `if [ "$1" = "fetch" ]; then sleep 0.3; fi\nexec "${REAL_GIT}" "$@"`)
  setEnv(config.local, skills.local, stateDir, { PATH: `${fakebin}:${process.env.PATH}` })
  const { ctx, state } = makeCtx(root)

  const setupStart = Date.now()
  const cleanup = await plugin.setup(ctx)
  expect(Date.now() - setupStart).toBeLessThan(250)
  expect(typeof state.promptHook).toBe("function")

  const hookStart = Date.now()
  state.promptHook!({ sessionID: "ses_root" })
  expect(Date.now() - hookStart).toBeLessThan(80)

  await waitFor(() => state.synthetic.length >= 1)
  expect(state.synthetic[0].sessionID).toBe("ses_root")
  expect(state.synthetic[0].text).toMatch(/config updated/i)
  expect(state.synthetic[0].text).toMatch(/NOT confirmed fresh/i)
  expect(existsSync(path.join(config.local, "remote.txt"))).toBe(true)

  state.promptHook!({ sessionID: "ses_root" })
  await new Promise((r) => setTimeout(r, 150))
  expect(state.synthetic.length).toBe(1)
  await cleanup?.()
})

test("session.created triggers check for root sessions and skips child sessions", async () => {
  const config = makeRepo(root, "config")
  const skills = makeRepo(root, "skills")
  pushFile(config, "remote.txt", "remote\n")
  const stateDir = path.join(root, "state")
  setEnv(config.local, skills.local, stateDir)
  const events = [
    { type: "session.created", location: { directory: root }, data: { sessionID: "ses_root" } },
    { type: "session.created", location: { directory: root }, data: { sessionID: "ses_child", parentID: "ses_root" } },
  ]
  const { ctx, state } = makeCtx(root, events)
  const cleanup = await plugin.setup(ctx)
  expect(state.subscribeOpts.types).toEqual(["session.created"])

  await waitFor(() => state.synthetic.length >= 1)
  expect(state.synthetic[0].sessionID).toBe("ses_root")
  expect(state.synthetic.some((s) => s.sessionID === "ses_child")).toBe(false)

  state.promptHook!({ sessionID: "ses_child" })
  await new Promise((r) => setTimeout(r, 100))
  expect(state.synthetic.some((s) => s.sessionID === "ses_child")).toBe(false)
  await cleanup?.()
})

test("/freshness status reads cached status; /freshness forces an update", async () => {
  const config = makeRepo(root, "config")
  const skills = makeRepo(root, "skills")
  const stateDir = path.join(root, "state")
  mkdirSync(stateDir, { recursive: true })
  const cached = {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    lastAttemptAt: new Date().toISOString(),
    nextAllowedAt: new Date(Date.now() + 600_000).toISOString(),
    failureCount: 0,
    repos: [
      {
        name: "config",
        path: config.local,
        branch: "main",
        state: "up-to-date",
        dirty: false,
        ahead: 0,
        behind: 0,
        localSha: git(config.local, ["rev-parse", "HEAD"]).stdout.trim(),
        remoteSha: git(config.local, ["rev-parse", "HEAD"]).stdout.trim(),
        checkedAt: new Date().toISOString(),
      },
    ],
    summary: "config: up to date",
    signature: "cached",
    notable: false,
  }
  writeFileSync(path.join(stateDir, "status.json"), JSON.stringify(cached, null, 2))
  setEnv(config.local, skills.local, stateDir)
  const { ctx, state } = makeCtx(root)
  const cleanup = await plugin.setup(ctx)
  await new Promise((r) => setTimeout(r, 50))

  const command = state.commands.get("freshness")
  expect(command).toBeDefined()
  await command.execute({ sessionID: "ses_cmd", prompt: { text: "status" } })
  expect(state.synthetic.at(-1)!.text).toMatch(/checked up to date/i)

  pushFile(config, "forced.txt", "forced\n")
  await command.execute({ sessionID: "ses_cmd", prompt: { text: "" } })
  expect(state.synthetic.at(-1)!.text).toMatch(/updated/i)
  expect(state.synthetic.at(-1)!.text).toMatch(/NOT confirmed fresh/i)
  expect(existsSync(path.join(config.local, "forced.txt"))).toBe(true)
  const saved = await readStatus({ stateDir })
  expect(saved?.repos?.find((r: any) => r.name === "config")?.state).toBe("updated")
  await cleanup?.()
})

test("OPENCODE_FRESHNESS_NOTIFY=0 disables automatic notices", async () => {
  const config = makeRepo(root, "config")
  const skills = makeRepo(root, "skills")
  pushFile(config, "remote.txt", "remote\n")
  const stateDir = path.join(root, "state")
  setEnv(config.local, skills.local, stateDir, { OPENCODE_FRESHNESS_NOTIFY: "0" })
  const { ctx, state } = makeCtx(root)
  const cleanup = await plugin.setup(ctx)
  state.promptHook!({ sessionID: "ses_root" })
  await waitFor(() => existsSync(path.join(config.local, "remote.txt")))
  await new Promise((r) => setTimeout(r, 150))
  expect(state.synthetic.length).toBe(0)
  await cleanup?.()
})

test("cleanup aborts the event subscription and ignores late work", async () => {
  const config = makeRepo(root, "config")
  const skills = makeRepo(root, "skills")
  const stateDir = path.join(root, "state")
  setEnv(config.local, skills.local, stateDir)
  const { ctx, state } = makeCtx(root)
  const cleanup = await plugin.setup(ctx)
  expect(state.subscribeOpts.signal.aborted).toBe(false)
  await cleanup?.()
  expect(state.subscribeOpts.signal.aborted).toBe(true)
  state.promptHook!({ sessionID: "ses_after" })
  await new Promise((r) => setTimeout(r, 50))
  expect(state.synthetic.some((s) => s.sessionID === "ses_after")).toBe(false)
})
