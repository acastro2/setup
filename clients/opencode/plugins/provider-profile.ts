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
        return () => controller.abort()
      }
      return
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
