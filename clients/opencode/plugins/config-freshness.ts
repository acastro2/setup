// config-freshness: thin OpenCode V2 plugin over scripts/config-freshness.mjs.
// Starts a background check on load, on new root session creation, and on prompt
// (the prompt hook never awaits git or network), and adds /freshness [status].
// Never creates sessions, never edits config, never runs opencode upgrade.

import { realpathSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { checkFreshness, formatNotice, formatReport, readStatus } from "../scripts/config-freshness.mjs"

const PLUGIN_FILE = realpathSync(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.dirname(PLUGIN_FILE)
const DEFAULT_CONFIG_REPO = path.resolve(PLUGIN_DIR, "..", "..", "..")

function pluginOptions(force = false) {
  const env = process.env
  const opts: Record<string, any> = {
    configRepo: env.OPENCODE_FRESHNESS_CONFIG_REPO || DEFAULT_CONFIG_REPO,
    env,
    force,
  }
  if (env.OPENCODE_FRESHNESS_SKILLS_REPO) {
    opts.skillsRepo = env.OPENCODE_FRESHNESS_SKILLS_REPO
  }
  return opts
}

function sessionIDFromPrompt(input: any, extra?: any): string | undefined {
  const id =
    input?.sessionID ??
    input?.session?.id ??
    input?.data?.sessionID ??
    input?.context?.sessionID ??
    extra?.sessionID
  return typeof id === "string" && id ? id : undefined
}

function commandArg(prompt: any): string {
  const raw = typeof prompt === "string" ? prompt : prompt?.text ?? ""
  return String(raw)
    .replace(/^\/freshness\b/i, "")
    .trim()
    .toLowerCase()
}

export default {
  id: "config-freshness",
  async setup(ctx: any) {
    const controller = new AbortController()
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let inflight: Promise<void> | null = null
    let lastStatus: any = null
    let flushAgain: Promise<void> | null = null
    const pendingNotify = new Set<string>()
    const childSessions = new Set<string>()
    const notified = new Map<string, Set<string>>()

    function markNotified(sessionID: string, signature: string) {
      let set = notified.get(sessionID)
      if (!set) {
        set = new Set()
        notified.set(sessionID, set)
      }
      set.add(signature)
    }

    async function flushNotices(status: any) {
      if (disposed) return
      if (!status || !status.notable || !status.signature) {
        pendingNotify.clear()
        return
      }
      const notifyEnabled = process.env.OPENCODE_FRESHNESS_NOTIFY !== "0"
      while (pendingNotify.size > 0) {
        const sessionID = pendingNotify.values().next().value as string
        pendingNotify.delete(sessionID)
        if (!notifyEnabled || disposed) continue
        let set = notified.get(sessionID)
        if (set?.has(status.signature)) continue
        try {
          await ctx.session.synthetic({ sessionID, text: formatNotice(status) })
          markNotified(sessionID, status.signature)
        } catch (error) {
          console.error("[config-freshness] could not send notice", error)
        }
      }
    }

    async function runBackground(force = false) {
      if (disposed) return
      if (inflight) return inflight
      inflight = (async () => {
        try {
          const status = await checkFreshness(pluginOptions(force))
          lastStatus = status
          if (disposed) return
          await flushNotices(status)
        } catch (error) {
          if (!disposed) console.error("[config-freshness] background check failed", error)
        }
      })()
      try {
        await inflight
      } finally {
        inflight = null
        if (!disposed && pendingNotify.size > 0 && lastStatus && !flushAgain) {
          flushAgain = flushNotices(lastStatus).finally(() => {
            flushAgain = null
          })
        }
      }
    }

    function scheduleCheck(notifySessionID?: string) {
      if (disposed) return
      if (notifySessionID && !childSessions.has(notifySessionID)) pendingNotify.add(notifySessionID)
      if (timer || inflight) return
      timer = setTimeout(() => {
        timer = null
        void runBackground(false)
      }, 0)
      timer.unref?.()
    }

    if (typeof ctx.session?.hook === "function") {
      await ctx.session.hook("prompt", (input: any, extra?: any) => {
        if (disposed) return
        const sessionID = sessionIDFromPrompt(input, extra)
        if (sessionID && childSessions.has(sessionID)) return
        scheduleCheck(sessionID)
        return undefined
      })
    }

    if (typeof ctx.command?.transform === "function") {
      await ctx.command.transform((editor: any) => {
        editor.add({
          name: "freshness",
          description: "Check config/skills freshness now, or show cached status with /freshness status",
          execute: async ({ sessionID, prompt }: any) => {
            const arg = commandArg(prompt)
            if (arg === "status") {
              const status = await readStatus(pluginOptions(false))
              const text = status
                ? formatReport(status)
                : "Config freshness: no cached status yet. Run /freshness to check now."
              await ctx.session.synthetic({ sessionID, text })
              return
            }
            const status = await checkFreshness(pluginOptions(true))
            if (status?.notable && status.signature && sessionID) {
              markNotified(sessionID, status.signature)
            }
            await ctx.session.synthetic({ sessionID, text: formatReport(status) })
          },
        })
      })
    }

    void (async () => {
      try {
        const events = ctx.event.subscribe({
          types: ["session.created"],
          signal: controller.signal,
        })
        for await (const event of events) {
          if (disposed) break
          if (!event || (event.type && event.type !== "session.created")) continue
          const eventDir = event?.location?.directory
          const ownDir = ctx?.location?.directory
          if (eventDir && ownDir && eventDir !== ownDir) continue
          const data = event?.data ?? {}
          const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
          if (data.parentID) {
            if (sessionID) childSessions.add(sessionID)
            continue
          }
          scheduleCheck(sessionID)
        }
      } catch (error) {
        if (!controller.signal.aborted && !disposed) {
          console.error("[config-freshness] event subscription stopped", error)
        }
      }
    })()

    // Start one background check on load without blocking plugin load.
    void runBackground(false)

    return () => {
      disposed = true
      controller.abort()
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      pendingNotify.clear()
    }
  },
}
