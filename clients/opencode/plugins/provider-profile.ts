// provider-profile: OpenCode V2 plugin for one shared config across work (Cursor pins)
// and home (Claude Agent for main + hard reasoning, OpenCode Go for builders).

type ModelRef = {
  providerID: string
  id: string
  variant?: string
}

function parseModel(ref: string): ModelRef {
  const slash = ref.indexOf("/")
  const providerID = ref.slice(0, slash)
  const rest = ref.slice(slash + 1)
  const hash = rest.indexOf("#")
  if (hash === -1) return { providerID, id: rest }
  const id = rest.slice(0, hash)
  const variant = rest.slice(hash + 1)
  return { providerID, id, ...(variant ? { variant } : {}) }
}

function sameModel(a: any, b: ModelRef): boolean {
  return (
    a?.providerID === b.providerID &&
    a?.id === b.id &&
    (a?.variant ?? undefined) === (b.variant ?? undefined)
  )
}

async function isActive(ctx: any, id: string): Promise<boolean> {
  try {
    return Boolean(await ctx?.integration?.connection?.active?.(id))
  } catch {
    return false
  }
}

const WORK_PERSONAL_ALIASES = ["opus-personal", "sonnet-personal", "fable-personal", "haiku-personal"]

// One editable work/home role map, keyed by the agent that gets the pin. Change a model here, not in prompts.
// `manual` and `workhorse` both use the `general` pin; `strong` uses `blog_writer`. `babysitter` is a separate watch agent, never a lookup.
export const ROLE_MAP = {
  babysitter: { work: "cursor/claude-haiku-5-5#High", home: "opencode-go/muse-ember-1.1#high", agents: ["babysitter"] },
  general: { work: "cursor/gemini-4-neon#Medium", home: "opencode-go/deepseek-v4.1-flash#high", agents: ["general"] },
  blog_writer: { work: "cursor/gemini-4-neon#Medium", home: "opencode-go/deepseek-v4.1-flash#high", agents: ["blog_writer"] },
  smart: { work: "cursor/gemini-4-neon#High", home: "openai/gpt-6.3-astra#high", agents: ["smart"] },
  scout: { work: "cursor/gemini-helium#High", home: "opencode-go/muse-ember-1.1#high", agents: ["scout"] },
  verifier: { work: "cursor/claude-sonnet-5-5#Medium", home: "openai/gpt-6.3-astra#medium", agents: ["verifier"] },
} satisfies Record<string, { work: string; home: string; agents: string[] }>

type ProfileName = "work" | "home"

const variantIds = (m: any) =>
  (m?.variants ?? []).map((v: any) => (typeof v === "string" ? v : v?.id)).filter(Boolean)
const activeModel = (m: any) =>
  Boolean(m) && (m.status ?? "active") === "active" && m.enabled !== false

// Some work accounts list only cursor/gemini-4-neon-1m (no effort variants) and
// not cursor/gemini-4-neon. Keep Neon pins on the same provider then, with no
// effort; never substitute another provider and never touch explicit non-Neon pins.
const isNeon = (ref: any) => {
  if (ref?.providerID !== "cursor") return false
  const id = ref?.id ?? ref?.modelID
  if (id === "gemini-4-neon") return true
  return id === "gemini-4-neon-1m" && ref?.variant != null
}

async function readCatalog(ctx: any) {
  try {
    const res = await ctx.model.list?.()
    return Array.isArray(res) ? res : res?.data ?? []
  } catch {
    return []
  }
}

// Resolve a role ref against the local catalog on the same provider only:
// match the model id (exact, else same family spelling such as -1m) and the
// variant casing. If the matched model has no effort variants, drop the effort.
function resolveRoleRef(ref: string, catalog: any[]): ModelRef {
  const wanted = parseModel(ref)
  const family = (id: string) => id.toLowerCase().replace(/-1m$/, "")
  const pool = catalog.filter((m: any) => m?.providerID === wanted.providerID && activeModel(m))
  const exact = pool.find((m: any) => (m.id ?? m.modelID)?.toLowerCase() === wanted.id.toLowerCase())
  const picked =
    exact ?? pool.find((m: any) => family(m.id ?? m.modelID ?? "") === family(wanted.id))
  if (!picked) return wanted
  const out: ModelRef = { providerID: wanted.providerID, id: picked.id ?? picked.modelID }
  if (!wanted.variant) return out
  const variants = variantIds(picked) as string[]
  const match =
    variants.find((v) => v === wanted.variant) ??
    variants.find((v) => v.toLowerCase() === wanted.variant!.toLowerCase())
  if (match) out.variant = match
  else if (variants.length > 0) out.variant = wanted.variant
  return out
}

function roleOverrides(profile: ProfileName, catalog: any[]): Record<string, ModelRef> {
  const out: Record<string, ModelRef> = {}
  for (const role of Object.values(ROLE_MAP)) {
    const ref = resolveRoleRef(role[profile], catalog)
    for (const agent of role.agents) out[agent] = { ...ref }
  }
  return out
}

export default {
  id: "provider-profile",
  async setup(ctx: any) {
    const envProfile = process.env.OPENCODE_PROFILE?.trim().toLowerCase()
    const profile =
      envProfile === "home" || envProfile === "work"
        ? envProfile
        : (await isActive(ctx, "cursor"))
          ? "work"
          : "home"

    if (profile === "work") {
      // Base model aliases hidden by the corp Claude Code probe (for example fable) can
      // mark the personal alias deprecated; keep the personal aliases selectable.
      const activate = (editor: any) => {
        for (const id of WORK_PERSONAL_ALIASES) {
          const model = editor.get?.("claude-agent", id)
          if (model && model.status === "deprecated") model.status = "active"
        }
      }
      let sub = await ctx.model.transform(activate)
      const cleanups: Array<() => void> = []
      if (typeof ctx.event?.subscribe === "function") {
        const controller = new AbortController()
        const needsFix = async () => {
          try {
            const res = await ctx.model.list?.()
            const list = Array.isArray(res) ? res : res?.data ?? []
            return list.some(
              (m: any) =>
                m?.providerID === "claude-agent" &&
                WORK_PERSONAL_ALIASES.includes(m?.id) &&
                m?.status === "deprecated",
            )
          } catch {
            return false
          }
        }
        void (async () => {
          try {
            for await (const ev of ctx.event.subscribe({
              types: ["model.updated"],
              signal: controller.signal,
            })) {
              const evDir = ev?.location?.directory
              const ownDir = ctx?.location?.directory
              if (evDir && ownDir && evDir !== ownDir) continue
              if (!(await needsFix())) continue
              await sub?.dispose?.()
              sub = await ctx.model.transform(activate)
            }
          } catch {
            // ignore abort on shutdown
          }
        })()
        cleanups.push(() => controller.abort())
      }

      const readAgents = async () => {
        try {
          const res = await ctx.agent.list?.()
          return Array.isArray(res) ? res : res?.data ?? []
        } catch {
          return []
        }
      }
      const readDefault = async () => {
        try {
          return (await ctx.model.default?.())?.data
        } catch {
          return undefined
        }
      }
      const catalogMode = (list: any[]) => {
        const cursor = list.filter((m: any) => m?.providerID === "cursor" && activeModel(m))
        if (cursor.find((m: any) => m.id === "gemini-4-neon")) return "exact"
        const oneM = cursor.find((m: any) => m.id === "gemini-4-neon-1m")
        return oneM && variantIds(oneM).length === 0 ? "oneM" : "none"
      }
      const applyWorkAgents = (roles: Record<string, ModelRef>, mode: string) => (editor: any) => {
        for (const [id, ref] of Object.entries(roles)) {
          const agent = editor.get?.(id)
          if (!agent) continue
          agent.model = { ...ref }
        }
        if (mode === "oneM") {
          for (const listed of editor.list?.() ?? []) {
            const agent = editor.get?.(listed?.id) ?? listed
            if (isNeon(agent?.model)) agent.model = { providerID: "cursor", id: "gemini-4-neon-1m" }
          }
        }
      }
      const rewriteDefault = (editor: any) => {
        if (isNeon(editor.default?.get?.())) editor.default.set("cursor", "gemini-4-neon-1m")
      }
      let agentSub: any
      let modelSub: any
      let registered: { mode: string; roles: Record<string, ModelRef> } | undefined
      const syncWork = async () => {
        const catalog = await readCatalog(ctx)
        const mode = catalogMode(catalog)
        const roles = roleOverrides("work", catalog)
        const agents = await readAgents()
        const agentsWrong = agents.some((a: any) => {
          if (roles[a?.id] && !sameModel(a.model, roles[a.id])) return true
          return mode === "oneM" && isNeon(a?.model)
        })
        const changed = !registered || registered.mode !== mode || JSON.stringify(registered.roles) !== JSON.stringify(roles)
        if (!agentSub || agentsWrong || changed) {
          await agentSub?.dispose?.()
          agentSub = await ctx.agent.transform(applyWorkAgents(roles, mode))
          registered = { mode, roles }
        }
        if (mode === "oneM") {
          if (!modelSub || agentsWrong || isNeon(await readDefault())) {
            await modelSub?.dispose?.()
            modelSub = await ctx.model.transform(rewriteDefault)
          }
        } else if (modelSub) {
          await modelSub.dispose?.()
          modelSub = undefined
        }
      }
      let syncChain: Promise<void> = Promise.resolve()
      const scheduleSync = () => {
        syncChain = syncChain.then(syncWork, syncWork)
        return syncChain
      }
      if (typeof ctx.event?.subscribe === "function") {
        const controller = new AbortController()
        const events = ctx.event.subscribe({
          types: ["agent.updated", "model.updated"],
          signal: controller.signal,
        })
        void (async () => {
          try {
            for await (const ev of events) {
              const evDir = ev?.location?.directory
              const ownDir = ctx?.location?.directory
              if (evDir && ownDir && evDir !== ownDir) continue
              await scheduleSync()
            }
          } catch {
            // ignore abort on shutdown
          }
        })()
        cleanups.push(() => controller.abort())
      }
      await scheduleSync()
      return () => {
        for (const fn of cleanups) fn()
      }
    }

    const [claude, copilot] = await Promise.all([
      isActive(ctx, "claude-agent"),
      isActive(ctx, "github-copilot"),
    ])

    const claudeOrDeepseek = (claudeRef: string) =>
      claude ? claudeRef : "opencode-go/deepseek-v4.1-flash#high"

    const roleRefs = roleOverrides("home", await readCatalog(ctx))
    const homeRefs: Record<string, string> = {
      build: claudeOrDeepseek("claude-agent/sonnet#high"),
      explore: "opencode-go/muse-ember-1.1#high",
      archeologist: "opencode-go/muse-ember-1.1#high",
      gh_issue_creator: "opencode-go/muse-ember-1.1#high",
      sharepoint: "opencode-go/muse-ember-1.1#high",
      ad_dns_updater: "opencode-go/muse-ember-1.1#high",
      "ask-claude": "opencode-go/muse-ember-1.1#high",
      "test-writer": claudeOrDeepseek("claude-agent/sonnet#high"),
      advisor: claudeOrDeepseek("claude-agent/sonnet#high"),
      ...(copilot ? {} : { "advisor-astra": "opencode-go/deepseek-v4.1-flash#high" }),
    }
    const overrides: Record<string, ModelRef> = {}
    for (const [id, ref] of Object.entries(homeRefs)) overrides[id] = parseModel(ref)
    Object.assign(overrides, roleRefs)

    const defaultProvider = claude ? "claude-agent" : "opencode-go"
    const defaultModel = claude ? "sonnet" : "deepseek-v4.1-flash"
    // The work machine personal-account aliases need ~/.claude-personal; hide them on home.

    const applyAgents = (editor: any) => {
      for (const [id, ref] of Object.entries(overrides)) {
        const agent = editor.get(id)
        if (!agent) continue
        agent.model = { ...ref }
      }
    }

    const agentsNeedFix = async () => {
      try {
        const res = await ctx.agent.list?.()
        const list = Array.isArray(res) ? res : res?.data ?? []
        return list.some((a: any) => overrides[a?.id] && !sameModel(a.model, overrides[a.id]))
      } catch {
        return false
      }
    }

    const applyModel = (editor: any) => {
      editor.default.set(defaultProvider, defaultModel)
      for (const id of WORK_PERSONAL_ALIASES) {
        if (editor.get?.("claude-agent", id)) editor.remove?.("claude-agent", id)
      }
    }

    let agentSub = await ctx.agent.transform(applyAgents)
    let modelSub = await ctx.model.transform(applyModel)

    // User plugins activate before OpenCode's builtin config plugins (opencode.config.agent
    // and opencode.config.model). Re-register after their *.updated events so home overrides
    // sit after config pins in the transform pipeline. Re-registering emits *.updated again,
    // more than once, so act only when the effective value is wrong. Counting events to skip
    // loops forever and hangs the service.
    if (typeof ctx.event?.subscribe === "function") {
      const controller = new AbortController()
      let skipNextModel = false

      void (async () => {
        try {
          for await (const ev of ctx.event.subscribe({
            types: ["agent.updated", "model.updated"],
            signal: controller.signal,
          })) {
            const evDir = ev?.location?.directory
            const ownDir = ctx?.location?.directory
            if (evDir && ownDir && evDir !== ownDir) continue

            if (ev?.type === "agent.updated") {
              if (!(await agentsNeedFix())) continue
              await agentSub?.dispose?.()
              agentSub = await ctx.agent.transform(applyAgents)
            } else if (ev?.type === "model.updated") {
              if (skipNextModel) {
                skipNextModel = false
                continue
              }
              let current: any
              try {
                current = (await ctx.model.default?.())?.data
              } catch {
                current = undefined
              }
              if (current?.providerID === defaultProvider && current?.id === defaultModel) continue
              await modelSub?.dispose?.()
              modelSub = await ctx.model.transform(applyModel)
              skipNextModel = true
            }
          }
        } catch {
          // ignore abort on shutdown
        }
      })()

      return () => {
        controller.abort()
      }
    }
  },
}
