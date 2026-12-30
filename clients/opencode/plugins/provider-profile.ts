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

      // Some work accounts list only cursor/gemini-4-neon-1m (no effort variants) and
      // not cursor/gemini-4-neon. Keep Neon pins on the same provider then, with no
      // effort; never substitute another provider and never touch explicit non-Neon pins.
      const isNeon = (ref: any) => {
        if (ref?.providerID !== "cursor") return false
        const id = ref?.id ?? ref?.modelID
        if (id === "gemini-4-neon") return true
        return id === "gemini-4-neon-1m" && ref?.variant != null
      }
      const variantIds = (m: any) =>
        (m?.variants ?? []).map((v: any) => (typeof v === "string" ? v : v?.id)).filter(Boolean)
      const activeModel = (m: any) =>
        Boolean(m) && (m.status ?? "active") === "active" && m.enabled !== false
      const readCatalog = async () => {
        try {
          const res = await ctx.model.list?.()
          return Array.isArray(res) ? res : res?.data ?? []
        } catch {
          return []
        }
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
      const catalogMode = async () => {
        const list = await readCatalog()
        const cursor = list.filter((m: any) => m?.providerID === "cursor" && activeModel(m))
        const exact = cursor.find((m: any) => m.id === "gemini-4-neon")
        if (exact) return "exact"
        const oneM = cursor.find((m: any) => m.id === "gemini-4-neon-1m")
        if (oneM && variantIds(oneM).length === 0) return "oneM"
        return "none"
      }
      const rewriteAgent = (editor: any) => {
        for (const listed of editor.list?.() ?? []) {
          const agent = editor.get?.(listed?.id) ?? listed
          if (isNeon(agent?.model)) agent.model = { providerID: "cursor", id: "gemini-4-neon-1m" }
        }
      }
      const rewriteDefault = (editor: any) => {
        if (isNeon(editor.default?.get?.())) editor.default.set("cursor", "gemini-4-neon-1m")
      }
      let agentSub: any
      let modelSub: any
      const syncNeon = async () => {
        const mode = await catalogMode()
        if (mode !== "oneM") {
          if (agentSub) {
            await agentSub.dispose?.()
            agentSub = undefined
          }
          if (modelSub) {
            await modelSub.dispose?.()
            modelSub = undefined
          }
          return
        }
        const agents = await readAgents()
        const agentsWrong = agents.some((a: any) => isNeon(a?.model))
        if (!agentSub || agentsWrong) {
          await agentSub?.dispose?.()
          agentSub = await ctx.agent.transform(rewriteAgent)
        }
        if (!modelSub || agentsWrong || isNeon(await readDefault())) {
          await modelSub?.dispose?.()
          modelSub = await ctx.model.transform(rewriteDefault)
        }
      }
      let syncChain: Promise<void> = Promise.resolve()
      const scheduleSync = () => {
        syncChain = syncChain.then(syncNeon, syncNeon)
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

    const overrides: Record<string, string> = {
      build: claudeOrDeepseek("claude-agent/sonnet#high"),
      general: "opencode-go/muse-ember-1.1#high",
      explore: "opencode-go/muse-ember-1.1#high",
      scout: "opencode-go/muse-ember-1.1#high",
      archeologist: "opencode-go/muse-ember-1.1#high",
      gh_issue_creator: "opencode-go/muse-ember-1.1#high",
      sharepoint: "opencode-go/muse-ember-1.1#high",
      ad_dns_updater: "opencode-go/muse-ember-1.1#high",
      "ask-claude": "opencode-go/muse-ember-1.1#high",
      babysitter: "opencode-go/muse-ember-1.1#high",
      blog_writer: "opencode-go/deepseek-v4.1-flash#high",
      verifier: claudeOrDeepseek("claude-agent/sonnet#medium"),
      "test-writer": claudeOrDeepseek("claude-agent/sonnet#high"),
      advisor: claudeOrDeepseek("claude-agent/sonnet#high"),
      smart: claudeOrDeepseek("claude-agent/opus#high"),
      ...(copilot ? {} : { "advisor-astra": "opencode-go/deepseek-v4.1-flash#high" }),
    }

    const defaultProvider = claude ? "claude-agent" : "opencode-go"
    const defaultModel = claude ? "sonnet" : "deepseek-v4.1-flash"
    // The work machine personal-account aliases need ~/.claude-personal; hide them on home.

    const applyAgents = (editor: any) => {
      for (const [id, ref] of Object.entries(overrides)) {
        const agent = editor.get(id)
        if (!agent) continue
        agent.model = parseModel(ref)
      }
    }

    const agentsNeedFix = async () => {
      try {
        const res = await ctx.agent.list?.()
        const list = Array.isArray(res) ? res : res?.data ?? []
        return list.some((a: any) => overrides[a?.id] && !sameModel(a.model, parseModel(overrides[a.id])))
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
