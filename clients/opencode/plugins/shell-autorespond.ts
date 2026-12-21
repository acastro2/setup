/*
 * shell-autorespond
 *
 * Claude Code answers a `!command` by itself; OpenCode 2.0.24 records the shell
 * result as a synthetic inbox message and stops. The output is already in the
 * session, so this plugin only has to start the turn.
 *
 * Trigger: `session.inbox.enqueued` whose item is synthetic with
 * `metadata.source === "shell"`. That fires only for a shell command the USER
 * ran in the TUI. The agent's own bash tool emits `session.tool.*` and never
 * `source: "shell"`, so this cannot loop.
 *
 * No imports: a bare local plugin file has no node_modules, so `@opencode/plugin`
 * does not resolve. V2 reads the default export's `id` and `setup` directly.
 *
 * Verified against OpenCode 2.0.24 (live event stream).
 */

// A notice, not an instruction. `synthetic` starts a turn the same way `prompt`
// does, but it is marked synthetic: it does not appear as a message you sent.
// The command, the output, and the fact that you ran it are already in the
// synthetic shell message above, so the notice only has to wake the agent.
// The agent then decides whether the output deserves a reply.
const NOTICE = "Shell command executed."

// Only the parts of the V2 plugin context this plugin uses.
type Context = {
  location?: { directory?: string }
  event: {
    subscribe: (options?: { signal?: AbortSignal }) => AsyncIterable<{
      type?: string
      location?: { directory?: string }
      data?: any
    }>
  }
  session: {
    synthetic: (input: { sessionID: string; text: string }) => Promise<unknown>
  }
}

export default {
  id: "shell-autorespond",
  async setup(ctx: Context) {
    const controller = new AbortController()
    const seen = new Set<string>()

    console.log("[shell-autorespond] loaded for", ctx.location?.directory ?? "(unknown location)")

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          if (event?.type !== "session.inbox.enqueued") continue

          // One plugin instance loads per location. Only the instance that owns
          // this event's location may answer, or every instance sends a nudge.
          if (event.location?.directory !== ctx.location?.directory) continue

          const item = event.data?.item
          if (item?.type !== "synthetic") continue
          if (item?.payload?.metadata?.source !== "shell") continue

          const shellID: string | undefined = item?.payload?.metadata?.shellID
          if (shellID && seen.has(shellID)) continue
          if (shellID) seen.add(shellID)

          const sessionID: string | undefined = event.data?.sessionID
          if (!sessionID) continue

          try {
            await ctx.session.synthetic({ sessionID, text: NOTICE })
          } catch (error) {
            console.error("[shell-autorespond] could not wake the session", error)
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) console.error("[shell-autorespond] event stream stopped", error)
      }
    })()

    return () => controller.abort()
  },
}
