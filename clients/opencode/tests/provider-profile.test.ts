// Regression: a work account can list cursor/gemini-4-neon-1m (no effort variants)
// and not cursor/gemini-4-neon, while the shared config pins gemini-4-neon.
// The host below follows @opencode/plugin's ModelEditor / AgentEditor: transforms
// replay over fresh state, and the config pins apply after user plugins.
import { afterEach, expect, test } from "bun:test"
import plugin from "../plugins/provider-profile.ts"

const savedProfile = process.env.OPENCODE_PROFILE
afterEach(() => {
  if (savedProfile === undefined) delete process.env.OPENCODE_PROFILE
  else process.env.OPENCODE_PROFILE = savedProfile
})

const model = (providerID: string, id: string, variants: string[] = []) => ({
  providerID,
  id,
  modelID: id,
  name: id,
  status: "active",
  enabled: true,
  variants: variants.map((v) => ({ id: v })),
})

const NEON = model("cursor", "gemini-4-neon", ["Low", "Medium", "High"])
const NEON_1M = model("cursor", "gemini-4-neon-1m")
// Listed next to Neon in every case, so a guess at a substitute has something to take.
const OTHERS = [
  model("cursor", "gemini-helium", ["High"]),
  model("cursor", "gemini-4-neon-fast"),
  model("claude-agent", "sonnet", ["medium", "high"]),
  model("claude-agent", "opus", ["high"]),
  model("claude-agent", "sonnet-personal", ["medium", "high"]),
  model("claude-agent", "opus-personal", ["high"]),
  model("opencode-go", "deepseek-v4.1-flash", ["high"]),
  model("opencode-go", "muse-ember-1.1", ["high"]),
]

const pin = (providerID: string, id: string, variant: string) => ({ providerID, id, variant })

// The pins in opencode.jsonc and agents/*.md.
const CONFIG_AGENTS = {
  build: pin("cursor", "gemini-4-neon", "Medium"),
  blog_writer: pin("cursor", "gemini-4-neon", "Medium"),
  explore: pin("cursor", "gemini-helium", "High"),
}

async function load(available: ReturnType<typeof model>[], connected: string[]) {
  const transforms = { model: [] as Function[], agent: [] as Function[] }
  const subscribers: { types: string[]; push: (ev: any) => void }[] = []
  let emitted = 0

  const emit = (type: string) => {
    if (emitted++ > 50) return // a plugin that never settles must not hang the run
    for (const s of subscribers) if (s.types.includes(type)) s.push({ type, location: { directory: "/w" } })
  }

  const modelState = () => {
    const models = structuredClone(available)
    let selected: { providerID: string; modelID: string } | undefined
    const find = (p: string, id: string) => models.find((m) => m.providerID === p && m.id === id)
    const list = (p?: string) => models.filter((m) => !p || m.providerID === p)
    const record = (p: string) =>
      list(p).length ? { provider: { id: p }, models: new Map(list(p).map((m) => [m.id, m])) } : undefined
    const editor = {
      list,
      get: find,
      update: (p: string, id: string, fn: Function) => {
        const found = find(p, id)
        if (found) fn(found)
      },
      remove: (p: string, id: string) => {
        const i = models.findIndex((m) => m.providerID === p && m.id === id)
        if (i >= 0) models.splice(i, 1)
      },
      default: {
        get: () => selected,
        set: (providerID: string, modelID: string) => void (selected = { providerID, modelID }),
      },
      provider: {
        list: () => [...new Set(models.map((m) => m.providerID))].map(record),
        get: record,
      },
    }
    for (const t of transforms.model) t(editor)
    return { models, selected }
  }

  const agentState = () => {
    const agents = new Map<string, any>()
    const editor = {
      list: () => [...agents.values()],
      get: (id: string) => agents.get(id),
      default: () => {},
      update: (id: string, fn: Function) => {
        if (!agents.has(id)) agents.set(id, { id })
        fn(agents.get(id))
      },
      remove: (id: string) => void agents.delete(id),
    }
    for (const t of transforms.agent) t(editor)
    return agents
  }

  const domain = (kind: "model" | "agent") => async (fn: Function) => {
    transforms[kind].push(fn)
    emit(`${kind}.updated`)
    return {
      dispose: async () => {
        const i = transforms[kind].indexOf(fn)
        if (i >= 0) transforms[kind].splice(i, 1)
        emit(`${kind}.updated`)
      },
    }
  }

  const ctx = {
    location: { directory: "/w" },
    integration: {
      connection: {
        active: async (id: string) => (connected.includes(id) ? { type: "credential", id, label: id } : undefined),
      },
    },
    model: {
      transform: domain("model"),
      reload: async () => emit("model.updated"),
      list: async () => ({ data: modelState().models }),
      default: async () => {
        const { models, selected } = modelState()
        return { data: models.find((m) => m.providerID === selected?.providerID && m.id === selected?.modelID) }
      },
    },
    agent: {
      transform: domain("agent"),
      reload: async () => emit("agent.updated"),
      list: async () => ({ data: [...agentState().values()] }),
    },
    event: {
      subscribe: ({ types, signal }: { types: string[]; signal: AbortSignal }) => {
        const queue: any[] = []
        let wake = () => {}
        subscribers.push({ types, push: (ev) => (queue.push(ev), wake()) })
        signal.addEventListener("abort", () => wake())
        return (async function* () {
          while (!signal.aborted) {
            if (queue.length) yield queue.shift()
            else await new Promise<void>((resolve) => (wake = resolve))
          }
        })()
      },
    },
  }

  const settle = async () => {
    for (let i = 0; i < 25; i++) await new Promise((resolve) => setTimeout(resolve, 0))
  }

  const cleanup = await plugin.setup(ctx)
  // OpenCode's config plugins register after user plugins, so their pins land on top.
  transforms.model.push((e: any) => e.default.set("cursor", "gemini-4-neon"))
  transforms.agent.push((e: any) => {
    for (const [id, ref] of Object.entries(CONFIG_AGENTS)) e.update(id, (a: any) => (a.model = { ...ref }))
  })
  emit("agent.updated")
  emit("model.updated")
  await settle()

  const agents = agentState()
  const result = {
    agent: (id: string) => agents.get(id)?.model,
    default: modelState().selected,
  }
  await (cleanup as any)?.()
  return result
}

test("Given work lists gemini-4-neon, When the plugin loads, Then the Neon Medium pins and default stay exact", async () => {
  delete process.env.OPENCODE_PROFILE
  const got = await load([NEON, NEON_1M, ...OTHERS], ["cursor"])

  expect(got.agent("build")).toEqual({ providerID: "cursor", id: "gemini-4-neon", variant: "Medium" })
  expect(got.agent("blog_writer")).toEqual({ providerID: "cursor", id: "gemini-4-neon", variant: "Medium" })
  expect(got.default).toEqual({ providerID: "cursor", modelID: "gemini-4-neon" })
})

test("Given work lists only gemini-4-neon-1m without variants, When the plugin loads, Then Neon pins use it with no effort", async () => {
  delete process.env.OPENCODE_PROFILE
  const got = await load([NEON_1M, ...OTHERS], ["cursor"])

  expect(got.agent("build")).toEqual({ providerID: "cursor", id: "gemini-4-neon-1m" })
  expect(got.agent("blog_writer")).toEqual({ providerID: "cursor", id: "gemini-4-neon-1m" })
  expect(got.default).toEqual({ providerID: "cursor", modelID: "gemini-4-neon-1m" })
  expect(got.agent("explore")).toEqual({ providerID: "cursor", id: "gemini-helium", variant: "High" })
})

test("Given work lists neither Neon ID, When the plugin loads, Then no personal Claude or other model is substituted", async () => {
  delete process.env.OPENCODE_PROFILE
  const got = await load(OTHERS, ["cursor", "claude-agent"])

  expect(got.agent("build")).toEqual({ providerID: "cursor", id: "gemini-4-neon", variant: "Medium" })
  expect(got.agent("blog_writer")).toEqual({ providerID: "cursor", id: "gemini-4-neon", variant: "Medium" })
  expect(got.default).toEqual({ providerID: "cursor", modelID: "gemini-4-neon" })
})

test("Given the home profile and a list with only Neon 1M, When the plugin loads, Then home pins are unchanged", async () => {
  process.env.OPENCODE_PROFILE = "home"
  const got = await load([NEON_1M, ...OTHERS], ["cursor", "claude-agent"])

  expect(got.agent("build")).toEqual({ providerID: "claude-agent", id: "sonnet", variant: "high" })
  expect(got.agent("blog_writer")).toEqual({ providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" })
  expect(got.default).toEqual({ providerID: "claude-agent", modelID: "sonnet" })
})
