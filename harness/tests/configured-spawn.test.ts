// Regression guard: an OpenCode `general` spawn with no `model` runs on general's configured model, so the harness must
// accept it when the contract's ROLE is that model, and only then. The host is synthetic; events enter through the plugin.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fromClaude } from "../src/adapters/normalize.ts"
import plugin from "../src/adapters/opencode-plugin.ts"
import { closeCore, decide } from "../src/core.ts"
import { CONTRACT } from "../src/policies/spawn.ts"

let dir: string
let dispose: (() => void) | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-confspawn-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  closeCore()
})

afterEach(() => {
  dispose?.()
  dispose = undefined
  closeCore()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

type Model = { providerID: string; id: string; variant?: string }
type Agent = { id: string; model?: Model }

const BUILD: Model = { providerID: "acme", id: "builder-9", variant: "deep" }
const OTHER: Model = { providerID: "acme", id: "thinker-2", variant: "deep" }
const agent = (id: string, model?: Model): Agent => ({ id, ...(model ? { model } : {}) })

// The plugin with a synthetic host. `agents` is read on every list() call. A session with a parent is a worker.
async function host(agents: Agent[] | (() => never), parentID?: string) {
  const hooks: Record<string, (e: any) => any> = {}
  const hook = async (name: string, fn: (e: any) => any) => void (hooks[name] = fn)
  dispose = await plugin.setup({
    location: { directory: dir },
    permission: { hook },
    tool: { hook },
    session: { hook, get: async () => (parentID ? { parentID } : {}), context: async () => [], synthetic: async () => {} },
    agent: {
      list: async () => ({ location: { directory: dir }, data: typeof agents === "function" ? agents() : agents }),
    },
    event: { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }) },
  } as any)

  // The deny message, or null when the call may run.
  const run = async (tool: string, input: Record<string, unknown>): Promise<string | null> => {
    try {
      await hooks["execute.before"]!({ tool, sessionID: "ses_spawn", id: "c1", input })
      return null
    } catch (err) {
      return (err as Error).message
    }
  }
  const spawn = (prompt: string, extra: Record<string, unknown> = {}) =>
    run("subagent", { agent: "general", description: "Add flag", prompt, ...extra })
  return { run, spawn }
}

const task = (role: string | null) =>
  [
    "OBJECTIVE: add the --json flag",
    ...(role ? [`ROLE: ${role}`] : []),
    "AC-1: --json prints JSON",
    "ACCEPTANCE:",
    "- bun test cli.test.ts",
  ].join("\n")
const prompt = (role: string | null) => `${task(role)}\n\n${CONTRACT}`

test("Given general has a configured model, when a workhorse spawn omits `model`, then it may run", async () => {
  const { spawn } = await host([agent("general", BUILD)])

  expect(await spawn(prompt("workhorse"))).toBeNull()
})

test.each([
  ["strong", "blog_writer"],
  ["manual", "babysitter"],
])("Given ROLE %s, when %s has general's model and variant, then it may run, until the host's variant differs", async (role, lookup) => {
  const agents = [agent("general", BUILD), agent(lookup, { ...BUILD })]
  const { spawn } = await host(agents)

  expect(await spawn(prompt(role))).toBeNull()

  agents[1] = agent(lookup, { ...BUILD, variant: "quick" })

  expect(await spawn(prompt(role))).toEqual(expect.stringMatching(/\bmodel\b/))
})

const unresolved: [string, Agent[] | (() => never), string | null, Record<string, unknown>?][] = [
  ["the contract has no ROLE", [agent("general", BUILD)], null],
  ["the ROLE is not an implementation role", [agent("general", BUILD), agent("smart", BUILD)], "smart"],
  ["the role's lookup agent has another model", [agent("general", BUILD), agent("blog_writer", OTHER)], "strong"],
  ["the role's lookup agent is missing", [agent("general", BUILD)], "manual"],
  [
    "the role's lookup agent is listed twice with different models",
    [agent("general", BUILD), agent("blog_writer", BUILD), agent("blog_writer", OTHER)],
    "strong",
  ],
  [
    "general has no configured model, whatever the call claims",
    [agent("general")],
    "workhorse",
    { configuredModel: BUILD, resolvedModel: "acme/builder-9#deep", agents: [agent("general", BUILD)] },
  ],
  [
    "the host cannot list its agents",
    () => {
      throw new Error("agent list unavailable")
    },
    "workhorse",
  ],
]

test.each(unresolved)("Given %s, when a spawn omits `model`, then it is denied", async (_, agents, role, extra) => {
  const { spawn } = await host(agents)

  expect(await spawn(prompt(role), extra)).toEqual(expect.stringMatching(/\bmodel\b/))
})

const HAIKU: Model = { providerID: "cursor", id: "claude-haiku-5-5", variant: "High" }

test("Given a worker spawns without `model`, then the configured model, variant included, must be on the cheap lane", async () => {
  const agents = [agent("general", HAIKU)]
  const { spawn } = await host(agents, "ses_root")

  expect(await spawn(prompt("workhorse"))).toBeNull()

  agents[0] = agent("general", { ...HAIKU, variant: "Medium" })

  expect(await spawn(prompt("workhorse"))).toEqual(expect.stringContaining("cheap lane"))
})

test("Given a worker names a model, then that model is judged, not the configured one", async () => {
  const agents = [agent("general", BUILD)]
  const { spawn } = await host(agents, "ses_root")

  expect(await spawn(prompt(null), { model: "cursor/claude-haiku-5-5#High" })).toBeNull()

  agents[0] = agent("general", HAIKU)

  expect(await spawn(prompt("workhorse"), { model: "acme/builder-9#deep" })).toEqual(expect.stringContaining("cheap lane"))
})

test("Given the configured model resolves, when the spawn lacks ACCEPTANCE or the worker contract, then it is denied for that", async () => {
  const { spawn } = await host([agent("general", BUILD)])

  expect(await spawn("OBJECTIVE: add the flag\nROLE: workhorse\nAC-1: it works")).toEqual(expect.stringContaining("Add an ACCEPTANCE: block"))
  expect(await spawn(task("workhorse"))).toEqual(expect.stringContaining("add this worker contract"))
})

test("Given a subtask or a Claude agent with a ROLE and no `model`, then it is denied: the fallback is for OpenCode subagents", async () => {
  const { run } = await host([agent("general", BUILD)])

  expect(await run("subtask", { task: prompt("workhorse") })).toEqual(expect.stringContaining("Set `model`"))

  const claude = await decide(
    fromClaude("tool.before", {
      session_id: "s_claude",
      cwd: dir,
      tool_name: "Agent",
      tool_input: { subagent_type: "general-purpose", prompt: prompt("workhorse") },
    }),
  )
  expect(claude).toMatchObject({ outcome: "deny", message: expect.stringContaining("Set `model`") })
})
