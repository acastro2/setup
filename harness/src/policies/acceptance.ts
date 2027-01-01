// ACCEPTANCE: block parsing shared by the spawn guard and worker recording.
import { parse } from "../shell/parse.ts"

export const CONTRACT_MARKER = "HARNESS-CONTRACT v1"

export const CONTRACT = [
  CONTRACT_MARKER,
  "- Load the `coding` skill first. Read the code first.",
  "- Do only the objective in this contract. Anything else you find goes under a `LATER:` label inside KNOWN_GAPS; do not do it.",
  "- Outside a git repo, acceptance commands must be read-only checks of the end state (systemctl is-active, curl -sf, test -f, grep -q). The harness runs them again, live.",
  "- Make the smallest change that holds: reuse existing code, the stdlib or the platform; one line if it reads at a glance.",
  "- Run targeted tests freely. Inject dependencies so they stay mockable even without tests (`coding` part 2). Use `testing` to reason, check manually and assess written tests. Inference is not a run. Apply `coding` part 3 to add, keep or prune tests. Only the independent `test-writer` can change tests. Builders must never write or edit a test file by any tool. Never mock the code under test; never weaken or skip a test.",
  "- No git writes (add, commit, checkout, branch, stash, reset); the parent commits and pushes.",
  "- Builders flag suspect tests without editing them. The assigned writer must cite a changed rule to change an expectation. Never change a failing test just to pass.",
  "- Return only one bounded proof bundle, in this order: STATUS, FILES, ACCEPTANCE, RED→GREEN, NOT RUN, NEEDS PARENT, MANUAL PROOF, SUMMARY, KNOWN_GAPS. Put each fact once: MANUAL PROOF is the extra run or screenshot not already in ACCEPTANCE, SUMMARY is one line, and KNOWN_GAPS lists only gaps not already in NOT RUN or NEEDS PARENT.",
].join("\n")

export const CONTRACT_LINES = new Set(CONTRACT.split("\n").map((l) => l.trim()))

export interface ParsedAcceptance {
  commands: string[]
  ambiguous: string | null
}

// One rule for an exit status description in any command or expectation position.
const EXIT_STATUS = String.raw`exit(?:\s+(?:code|status))?\s+\d+`
const EXIT_STATUS_ONLY = new RegExp(`^${EXIT_STATUS}$`, "i")
const TRAILING_STATUS = new RegExp(`\\s+\\(${EXIT_STATUS}\\)\\s*$`, "i")

function looksLikeProgram(prog: string): boolean {
  return (
    /^(?:\.{0,2}\/|~\/)/.test(prog) ||
    (/^[a-z][\w.+-]*$/i.test(prog) && Bun.which(prog) !== null) ||
    ["cd", "test", "[", "[[", "set", "command", "source", "export"].includes(prog)
  )
}

// A balanced initial subshell or brace group, with any shell continuations, is one command
// when every parsed command is a real check (an exit fallback is allowed after a real check).
function isGroupedCommand(text: string): boolean {
  const s = text.trim()
  if (!s.startsWith("(") && !s.startsWith("{")) return false
  if (/(?:&&|\|\||\|)\s*;?\s*$/.test(s)) return false
  const stack: string[] = []
  let groupEnd = -1
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (ch === "\\") {
      i++
      continue
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch
      for (i++; i < s.length && s[i] !== q; i++) if (s[i] === "\\" && q !== "'") i++
      if (i >= s.length) return false
      continue
    }
    if (ch === "(") stack.push(")")
    else if (ch === "{") stack.push("}")
    else if (ch === ")" || ch === "}") {
      if (stack.pop() !== ch) return false
      if (!stack.length && groupEnd < 0) groupEnd = i + 1
    }
  }
  if (stack.length || groupEnd < 0) return false
  const inner = s.slice(1, groupEnd - 1).trim()
  if (!inner || /(?:&&|\|\||\|)\s*[;\n]?\s*$/.test(inner)) return false
  if (s[0] === "{" && !/[;\n&]\s*$/.test(inner)) return false
  const rest = s.slice(groupEnd).trim()
  if (rest && !/^(?:&&|\|\||\||;)\s*\S/.test(rest)) return false
  const commands = parse(s).commands
  let hasCommand = false
  for (const argv of commands) {
    if (argv[0] === "exit") {
      if (argv.length > 1 && !/^\d+$/.test(argv[1]!)) return false
      continue
    }
    if (!looksLikeProgram(argv[0] ?? "")) return false
    hasCommand = true
  }
  return hasCommand
}

function isStatusOnly(cmd: string): boolean {
  const commands = parse(cmd).commands
  return commands.length > 0 && commands.every((argv) => argv[0] === "exit")
}

function looksLikeCommand(c: string): boolean {
  const cmd = c.replace(/^(?:[A-Za-z_]\w*=(?:'[^']*'|"[^"]*"|\S*)\s+)+/, "").trim()
  if (EXIT_STATUS_ONLY.test(cmd)) return false
  if (/(?:&&|\|\||\|)\s*;?\s*$/.test(cmd)) return false
  if (isStatusOnly(cmd)) return false
  if (isGroupedCommand(cmd)) return true
  return looksLikeProgram(cmd.split(/\s+/)[0] ?? "")
}

// A quoted or escaped separator belongs to the command, not the contract.
function splitOutsideQuotes(s: string, sep: (i: number) => number): string[] | null {
  const parts: string[] = []
  let start = 0
  let quote = ""
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (ch === "\\" && quote !== "'" && quote !== "`") {
      i++
      continue
    }
    if (quote) {
      if (ch === quote) quote = ""
      continue
    }
    if (ch === "`" || ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    const n = sep(i)
    if (n > 0) {
      parts.push(s.slice(start, i))
      i += n - 1
      start = i + 1
    }
  }
  if (quote) return null
  parts.push(s.slice(start))
  return parts
}

function splitArrows(s: string): string[] | null {
  return splitOutsideQuotes(s, (i) => (s.startsWith("->", i) ? 2 : s[i] === "→" ? 1 : 0))
}

function splitEntries(line: string): string[] | null {
  return splitOutsideQuotes(line, (i) => {
    if (line[i] !== ";") return 0
    const rest = line.slice(i + 1).trimStart()
    if (/^(?:[-*]|\d+[.)])\s+/.test(rest) || /^AC-\d+\b/i.test(rest) || rest.startsWith("`")) return 1
    return 0
  })
}

function isMetaLine(line: string): boolean {
  const t = line.trim()
  if (!t) return false
  if (CONTRACT_LINES.has(t) || /^HARNESS-CONTRACT\b/.test(t)) return true
  if (/^AC-\d+\b/i.test(t)) return false
  return /^[A-Z][A-Z0-9 _-]{2,}:/.test(t)
}

function parseCommandGroup(text: string): { commands?: string[]; error?: string } {
  let p = text.trim()
  // Only strip a simple named expectation, never a shell group such as `&& (exit 1)`.
  const note = /\s+\((?:expected|must|prints?|outputs?|returns?|shows?)\b\s*:?\s*([^()]*)\)\s*$/i.exec(p)
  if (note) {
    if (!isSimpleResult(note[1]!.trim())) return { error: `ambiguous expectation in "${text.trim()}"` }
    p = p.slice(0, note.index).trim()
  }
  if (!p) return { error: `empty check in "${text.trim()}"` }
  if (p.startsWith("`")) {
    const printed = /\s+(?:prints?|outputs?|returns?|expects?|shows?)\b\s*:?\s*(`[^`]+`)\s*$/i.exec(p)
    if (printed) {
      if (!isSimpleResult(printed[1]!)) return { error: `ambiguous expectation in "${text.trim()}"` }
      p = p.slice(0, printed.index).trim()
    }
    p = p.replace(TRAILING_STATUS, "").trim()
    const parts = p.split("`")
    const commands: string[] = []
    for (let i = 1; i < parts.length; i += 2) {
      const sep = parts[i - 1]!.trim()
      const cmd = parts[i]!.trim()
      if ((i === 1 ? sep !== "" : !/^(?:&&|,|;|and|then|also)$/i.test(sep)) || !looksLikeCommand(cmd))
        return { error: `unclear command in "${text.trim()}"` }
      commands.push(cmd)
    }
    if (parts.at(-1)) return { error: `unexpected text in "${text.trim()}"` }
    return { commands }
  }
  if (p.includes("`")) return { error: "put the full command between backticks" }
  p = p.replace(/^\$\s+/, "")
  if (!looksLikeCommand(p)) return { error: `not a command: "${text.trim()}"` }
  return { commands: [p] }
}

// A status description, plain or wrapped, is never a legacy label.
function isStatusLabel(text: string): boolean {
  let s = (/^`([^`]+)`$/.exec(text)?.[1] ?? text).trim()
  const marker = /^(?:expected|expect|prints?|outputs?|returns?|shows?)\b\s*:?\s+(.+)$/i.exec(s)
  if (marker) s = marker[1]!.trim()
  return EXIT_STATUS_ONLY.test(s) || isStatusOnly(s)
}

// A legacy pre-command label holds plain descriptive words only, optionally backticked.
// Shell syntax and exit status descriptions are not labels.
function isSimpleLabel(text: string): boolean {
  const label = (/^`([^`]+)`$/.exec(text)?.[1] ?? text).trim()
  return /^[A-Za-z][A-Za-z0-9 ]*$/.test(label) && !isStatusLabel(label)
}

// Never search the expected output for a runnable command. A description may precede
// the command in legacy "criterion → `cmd`" lines, but not after an explicit AC-n arrow.
function chooseCommandSegment(text: string, explicit = false): { commands?: string[]; error?: string } {
  const segments = splitArrows(text)?.map((s) => s.trim())
  if (!segments) return { error: "unbalanced command quotes" }
  if (segments.some((s) => !s)) return { error: `missing command or result in "${text.trim()}"` }
  const first = segments.shift()!
  let checks = parseCommandGroup(first)
  if (!explicit && !checks.commands && segments[0] && (segments[0].startsWith("`") || looksLikeCommand(segments[0]))) {
    if (!isSimpleLabel(first)) return { error: `ambiguous label before check in "${text.trim()}"` }
    if (text.startsWith("`") && segments.length < 2) return { error: `ambiguous mapping in "${text.trim()}"` }
    checks = parseCommandGroup(segments.shift()!)
  }
  // Every result must be a simple status or output, never a second check or shell syntax.
  const result = segments[0]
  if (segments.length > 1 || (result && !isSimpleResult(result)))
    return { error: "ambiguous result: use one check per line and prefix expected output with 'expected'" }
  return checks
}

// One positive grammar for a simple status/output, with an optional expectation marker,
// wrapping backticks or one outer pair of parentheses.
function isSimpleResult(text: string): boolean {
  let s = text.trim()
  const marker = /^(?:expected|expect|prints?|returns?|outputs?|shows?)\b\s*:?\s+(.+)$/i.exec(s)
  if (marker) s = marker[1]!.trim()
  const ticked = /^`([^`]+)`$/.exec(s)
  if (ticked) s = ticked[1]!.trim()
  if (s.startsWith("(") && s.endsWith(")")) s = s.slice(1, -1).trim()
  if (isStatusOnly(s) && !EXIT_STATUS_ONLY.test(s)) return false
  return /^[A-Za-z0-9][A-Za-z0-9 .,:%+/=_-]*$/.test(s) && !looksLikeCommand(s)
}

function parseEntry(raw: string): { commands?: string[]; label?: string; error?: string } {
  const c = raw
    .trim()
    .replace(/^(?:[-*]|\d+[.)])\s+/, "")
    .trim()
  if (!c) return { error: "empty check" }
  const label = /^AC-(\d+)\b\s*(.*)$/i.exec(c)
  if (label) {
    const id = `AC-${label[1]}`
    const mapping = /^(?::|->|→)\s*(.*)$/.exec(label[2]!)
    if (!mapping) return { error: `${id} has no command mapping` }
    const r = chooseCommandSegment(mapping[1]!, !label[2]!.startsWith(":"))
    if (!r.commands) return { error: r.error ?? `${id} has no command` }
    return { label: id, commands: r.commands }
  }
  const r = chooseCommandSegment(c)
  if (!r.commands) return { error: r.error ?? `not a command: "${raw.trim()}"` }
  return { commands: r.commands }
}

function declaredCriteria(prompt: string): Set<string> {
  const ids = new Set<string>()
  for (const line of prompt.split(/\r?\n/)) {
    if (CONTRACT_LINES.has(line.trim())) continue
    const m = /^\s*(?:[-*]|\d+[.)])?\s*AC-(\d+)\s*:\s*\S/i.exec(line)
    if (m) ids.add(`AC-${m[1]}`)
  }
  return ids
}

export function parseAcceptanceDetailed(prompt: string): ParsedAcceptance {
  const lines = prompt.split(/\r?\n/)
  const at = lines.findIndex((l) => /^\s*ACCEPTANCE:/.test(l))
  if (at < 0) return { commands: [], ambiguous: null }
  if (lines.slice(at + 1).some((l) => /^\s*ACCEPTANCE:/.test(l)))
    return { commands: [], ambiguous: "use a single ACCEPTANCE: block" }
  const out: string[] = []
  const mapped = new Set<string>()
  let error: string | null = null
  const processLine = (line: string) => {
    const parts = splitEntries(line)
    if (!parts) {
      error = "unbalanced quotes in acceptance line"
      return
    }
    for (const part of parts) {
      if (!part.trim()) continue
      const r = parseEntry(part)
      if (!r.commands?.length) {
        error = r.error ?? `missing command in "${part.trim()}"`
        return
      }
      if (r.label) mapped.add(r.label)
      out.push(...r.commands)
    }
  }
  const first = lines[at]!.replace(/^\s*ACCEPTANCE:/, "").trim()
  if (first && !isMetaLine(first)) processLine(first)
  for (const line of lines.slice(at + 1)) {
    if (error) break
    if (!line.trim()) continue
    if (isMetaLine(line)) break
    if (line.trim().startsWith("#")) continue
    processLine(line)
  }
  if (error) return { commands: [], ambiguous: error }
  if (out.length === 0) return { commands: [], ambiguous: "ACCEPTANCE: block has no commands" }
  if (mapped.size > 0) {
    const missing = [...declaredCriteria(prompt)].filter((id) => !mapped.has(id))
    if (missing.length) return { commands: [], ambiguous: `missing command mapping for ${missing.join(", ")}` }
  }
  return { commands: out, ambiguous: null }
}

export function parseAcceptance(prompt: string): string[] {
  return parseAcceptanceDetailed(prompt).commands
}
