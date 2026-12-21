/*
 * subtask — run a task in a child session that inherits this conversation.
 *
 * The OpenCode equivalent of Claude Code's /subtask: hand off work that needs the
 * current context, keep working, and get the answer back in this conversation.
 *
 * Two entry points, one runner:
 *   - a `subtask` TOOL. The agent calls it, so the TUI draws a real block. This is
 *     the visible path. It is NON-BLOCKING: it starts the child and returns at once,
 *     then delivers the answer as a new turn when the child finishes. Blocking here
 *     holds the parent turn open with a spinner, which reads as a locked session.
 *   - a `/subtask <task>` COMMAND. It routes the task to the agent as a prompt
 *     template, so the agent calls the tool and the block appears. A command cannot
 *     draw a block itself: the TUI only renders parts that are neither synthetic nor
 *     ignored (packages/tui/src/routes/session/index.tsx:394), and a plugin cannot
 *     create a tool part directly.
 *
 * Do NOT set options.codemode on the tool. `false` removes it from the Code Mode
 * sandbox, which is the only way a Code-Mode agent can call a tool, so the tool
 * becomes uncallable and the turn dies with "Unknown tool". Leaving it out costs a
 * block labelled `execute` instead of `subtask`. Verified both ways on 2.0.24.
 *
 * Why the transcript instead of a fork: OpenCode 2.0.24 gives a server plugin no way
 * to fork. Verified on this install — no `ctx.client`, no `ctx.session.fork`,
 * `session.create` takes no boundary, the context leaks no server URL or token, and
 * an unauthenticated call to the local server returns 401.
 */

// Keep the child's first prompt inside a sane context budget. The tail matters
// most, so the oldest part is dropped first.
const MAX_TRANSCRIPT_CHARS = 400_000
const POLL_MS = 3_000
// How long the background watcher waits before giving up on a child.
const WAIT_TIMEOUT_MS = 30 * 60 * 1_000

type Part = { type?: string; text?: string; name?: string; state?: any }
type Message = { type?: string; text?: string; content?: Part[] }

function describeTool(state: any): string {
  if (!state) return "(no detail)"
  const status = String(state.status ?? "?")
  const raw = state.title || state.input
  const detail = typeof raw === "string" ? raw : raw ? JSON.stringify(raw) : ""
  return detail ? status + " — " + detail.slice(0, 300) : status
}

function renderHistory(messages: Message[]): string {
  const lines: string[] = []
  for (const message of messages) {
    if (message.type === "user" && message.text?.trim()) {
      lines.push("USER: " + message.text.trim())
      continue
    }
    if (message.type !== "assistant") continue // synthetic/idle/system markers carry no task value
    for (const part of message.content ?? []) {
      if (part.type === "text" && part.text?.trim()) lines.push("ASSISTANT: " + part.text.trim())
      else if (part.type === "tool") lines.push("TOOL " + (part.name ?? "?") + ": " + describeTool(part.state))
    }
  }
  const text = lines.join("\n\n")
  if (text.length <= MAX_TRANSCRIPT_CHARS) return text
  return "…earlier conversation omitted…\n\n" + text.slice(-MAX_TRANSCRIPT_CHARS)
}

function lastAssistantText(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.type !== "assistant") continue
    const text = (message.content ?? [])
      .filter((part) => part.type === "text" && part.text?.trim())
      .map((part) => part.text!.trim())
      .join("\n\n")
    if (text) return text
  }
  return ""
}

type SessionAPI = {
  get: (input: { sessionID: string }) => Promise<{ agent?: string; model?: any }>
  create: (input: { parentID: string; title: string; agent?: string; model?: any }) => Promise<{ id: string }>
  context: (input: { sessionID: string }) => Promise<Message[]>
  prompt: (input: { sessionID: string; text: string }) => Promise<unknown>
  synthetic: (input: { sessionID: string; text: string }) => Promise<unknown>
}

type Context = {
  session: SessionAPI
  command: { transform: (callback: (editor: { add: (definition: any) => void }) => void) => Promise<unknown> }
  tool: { transform: (callback: (editor: { add: (definition: any) => void }) => void) => Promise<unknown> }
}

export function parseModel(spec: string): { providerID: string; id: string; variant?: string } | null {
  const trimmed = spec.trim()
  if (!trimmed) return null
  const hash = trimmed.indexOf("#")
  const base = (hash === -1 ? trimmed : trimmed.slice(0, hash)).trim()
  const variant = hash === -1 ? "" : trimmed.slice(hash + 1).trim()
  const slash = base.indexOf("/")
  if (slash === -1) return null
  const providerID = base.slice(0, slash).trim()
  const id = base.slice(slash + 1).trim()
  if (!providerID || !id) return null
  return variant ? { providerID, id, variant } : { providerID, id }
}

function formatModel(model: any): string {
  if (!model?.providerID || !model?.id) return "inherited"
  return model.variant ? `${model.providerID}/${model.id}#${model.variant}` : `${model.providerID}/${model.id}`
}

/** Creates the child session, hands it the conversation plus the task, returns its id and model label. */
async function startSubtask(
  session: SessionAPI,
  parentSessionID: string,
  task: string,
  modelSpec?: string,
): Promise<{ id: string; modelLabel: string }> {
  const [history, parent] = await Promise.all([
    session.context({ sessionID: parentSessionID }),
    session.get({ sessionID: parentSessionID }),
  ])

  const spec = modelSpec?.trim()
  const parsed = spec ? parseModel(spec) : null
  if (spec && !parsed) {
    throw new Error(`Invalid model format: ${spec}`)
  }
  const model = parsed ?? parent?.model

  const child = await session.create({
    parentID: parentSessionID,
    title: task.slice(0, 80),
    agent: parent?.agent,
    model,
  })

  await session.prompt({
    sessionID: child.id,
    text: [
      "<inherited-conversation>",
      renderHistory(history) || "(this conversation has no messages yet)",
      "</inherited-conversation>",
      "",
      "<task>",
      task,
      "</task>",
    ].join("\n"),
  })

  return { id: child.id, modelLabel: formatModel(model) }
}

/** Waits for the child to go idle and returns what it said. Empty string on timeout. */
async function waitForChild(session: SessionAPI, childSessionID: string): Promise<string> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    const messages = await session.context({ sessionID: childSessionID })
    if (messages.at(-1)?.type === "idle") {
      return lastAssistantText(messages) || "It finished without a text answer."
    }
  }
  return ""
}

export default {
  id: "subtask",
  async setup(ctx: Context) {
    // The visible path: the agent calls this, the TUI draws a block, and the answer
    // arrives later as its own turn.
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "subtask",
        description:
          "Run a task in a child session that inherits this whole conversation. Use it to hand off work that needs the current context without re-explaining it. Returns immediately; the child's answer arrives in this conversation when it finishes.",
        input: {
          type: "object",
          properties: {
            task: { type: "string", description: "What the child agent must do" },
            model: {
              type: "string",
              description:
                'Model to run the child session on as "providerID/modelID#variant" (e.g. "cursor/gemini-helium#High", "cursor/gemini-4-neon#Medium", "cursor/claude-haiku-5-5#High"). Pick per AGENTS.md Execution.',
            },
          },
          required: ["task", "model"],
          additionalProperties: false,
        },
        execute: async (
          input: { task?: string; model?: string },
          context: { sessionID: string; metadata?: (value: any) => void },
        ) => {
          const task = (input?.task ?? "").trim()
          if (!task) return { content: "No task given." }
          if (input?.model && !parseModel(input.model)) {
            return {
              content:
                "Invalid model format. Use providerID/modelID or providerID/modelID#variant (e.g. cursor/gemini-helium#High).",
            }
          }

          const { id: childSessionID, modelLabel } = await startSubtask(
            ctx.session,
            context.sessionID,
            task,
            input?.model,
          )
          context.metadata?.({ title: task.slice(0, 60), metadata: { sessionId: childSessionID } })

          // Fire and forget. The promise outlives this tool call and lives as long
          // as the plugin stays loaded; a plugin reload drops it.
          void (async () => {
            try {
              const result = await waitForChild(ctx.session, childSessionID)
              const text = result
                ? `Subtask finished: ${task}\nSession ${childSessionID}\n\n${result}`
                : `Subtask still running after ${WAIT_TIMEOUT_MS / 60_000} minutes: ${task}\nSession ${childSessionID}`
              await ctx.session.synthetic({ sessionID: context.sessionID, text })
            } catch (error) {
              console.error("[subtask] could not deliver the result", error)
            }
          })()

          return {
            title: task.slice(0, 60),
            content: `Subtask started in session ${childSessionID} (${modelLabel}). Its answer will arrive here when it finishes.`,
          }
        },
        // The documented way to make a plugin tool NATIVE: it joins the model's own
        // tool list and the TUI renders a block named `subtask`. Without it the tool
        // is hidden behind the CodeMode `execute` tool and renders as `execute`.
        // Source: v2 plugin docs + gabparrot/opencode2-todo-tool (V2-only plugin).
        options: { codemode: false },
      })
    })

    // The typed path. A command cannot draw a block, so this routes the task to the
    // agent as a prompt template — the native way to write a slash command.
    await ctx.command.transform((editor) => {
      editor.add({
        name: "subtask",
        description: "Delegate a task to a child session that inherits this conversation",
        execute: async ({ sessionID, prompt }: { sessionID: string; prompt?: { text?: string } }) => {
          const task = (prompt?.text ?? "").trim()
          if (!task) {
            await ctx.session.prompt({
              sessionID,
              text: "The user ran /subtask without a task. Ask what they want delegated.",
            })
            return
          }
          await ctx.session.prompt({
            sessionID,
            text: `Delegate this to the subtask tool, choosing the right \`model\` (with \`#variant\`) per AGENTS.md Execution: ${task}`,
          })
        },
      })
    })
  },
}
