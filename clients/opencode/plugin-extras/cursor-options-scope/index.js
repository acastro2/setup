// Workaround for cursor-opencode-provider 0.10.0: its context, compaction,
// generate and title hooks add Cursor-only request options to every provider.
// Strict protocols reject those unknown options; Muse Ember 1.1 on OpenCode Go
// uses openai-responses and fails with "opencodeCompaction: cannot be
// represented by openai-responses". Upstream fix oakimov/cursor-opencode-provider#307
// is merged on main (2026-12-19). Load this plugin after cursor-opencode-provider
// and remove it once an npm release includes the fix.
// shortcut: strip options and tool-result status metadata, remove after plugin 0.11+
const CURSOR_OPTIONS = [
  "opencodeCompaction",
  "opencodeCompactionHook",
  "opencodeCompactionFailure",
  "opencodeCompactionLatestAnswer",
  "opencodeCompactionToolResults",
  "opencodeHistoryRewrite",
  "opencodeHostAgent",
  "opencodeSessionEditsDenied",
  "opencodeSessionPermissionsUnavailable",
  "cursorDroppedVariant",
]

function stripCursorMetadata(message) {
  if (!message || !Array.isArray(message.content)) return message
  let changed = false
  const content = message.content.map((part) => {
    const cursor = part?.providerMetadata?.cursor
    if (!cursor || !("opencodeToolResult" in cursor)) return part
    changed = true
    const { opencodeToolResult, ...restCursor } = cursor
    const providerMetadata = { ...part.providerMetadata }
    if (Object.keys(restCursor).length === 0) delete providerMetadata.cursor
    else providerMetadata.cursor = restCursor
    const next = { ...part }
    if (Object.keys(providerMetadata).length === 0) delete next.providerMetadata
    else next.providerMetadata = providerMetadata
    return next
  })
  return changed ? { ...message, content } : message
}

function stripCursorRequestState(event) {
  if (!event || event.model?.providerID === "cursor") return
  if (event.options) {
    for (const key of CURSOR_OPTIONS) delete event.options[key]
  }
  if (Array.isArray(event.messages)) {
    event.messages = event.messages.map(stripCursorMetadata)
  }
}

export default {
  id: "cursor-options-scope",
  async setup(ctx) {
    for (const name of ["context", "compaction", "generate", "title"]) {
      await ctx.session.hook(name, (event) => stripCursorRequestState(event))
    }
  },
}
