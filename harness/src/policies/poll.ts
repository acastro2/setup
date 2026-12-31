// tool.before for shell: deny root polling loops (3rd POLL in 10 min) and loop sleeps >= 30 s.
// Evidence (2026-12-05): an Opus driver ran 14,030 calls, mostly poll loops (`sleep 58` x64, `gh run view`,
// `gh pr checks`, `git fetch`), re-reading ~505k tokens per call while staying under the 60 s long-wait cap.
import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { scrub } from "../ledger/journal.ts"
import { mode } from "../ledger/registry.ts"
import { cdDir, parse } from "../shell/parse.ts"
import { isWorker } from "./root.ts"
import { allow, hit, q1, type Env, type Out } from "./util.ts"

const RULE = "poll-loop"
const WINDOW_MS = 10 * 60_000
const MAX_POLLS = 3
const LOOP_SLEEP_SEC = 30

const POLL_HINT = /\b(?:sleep|gh|fetch|curl|watch)\b/
const LOOP_HINT = /\b(?:for|while|until)\b/

const DUR_UNIT: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 }
const LOOP_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"])
const LOOP_PREFIX = new Set(["if", "then", "else", "elif", "!", "{"])
const SIMPLE_WRAPPERS = new Set(["command", "builtin", "nohup", "nice", "time", "exec", "env"])
const TIMEOUT_VAL_FLAGS = new Set(["-s", "-k", "--signal", "--kill-after"])
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/

const GH_VAL_FLAGS = new Set([
  "-R",
  "--repo",
  "--hostname",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--json",
  "-L",
  "--limit",
  "-w",
  "--workflow",
  "-b",
  "--branch",
  "-u",
  "--user",
  "-e",
  "--event",
  "-s",
  "--status",
  "-j",
  "--job",
  "--attempt",
  "-c",
  "--commit",
  "-i",
  "--interval",
  "--created",
  "-S",
  "--search",
  "-a",
  "--assignee",
  "-A",
  "--author",
  "-B",
  "--base",
  "-H",
  "--head",
  "-l",
  "--label",
  "-m",
  "--milestone",
])
const GH_API_VAL_FLAGS = new Set([
  "-X",
  "--method",
  "-H",
  "--header",
  "-f",
  "-F",
  "--field",
  "--raw-field",
  "--input",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--cache",
  "--hostname",
  "-p",
  "--preview",
])
const GH_API_POLL_PATH = /(?:^|\/)(?:actions\/runs|check-runs|statuses)(?:\/|$)/

const GIT_GLOBAL_VAL = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
])

const GIT_FETCH_VAL_FLAGS = new Set([
  "-j",
  "--jobs",
  "--depth",
  "--deepen",
  "--shallow-since",
  "--shallow-exclude",
  "--filter",
  "--refmap",
  "--upload-pack",
  "-o",
  "--server-option",
  "--negotiation-tip",
])

const CURL_VAL_SHORT = new Set([
  "o",
  "H",
  "d",
  "X",
  "u",
  "A",
  "e",
  "F",
  "T",
  "b",
  "c",
  "w",
  "m",
  "x",
  "K",
  "E",
  "r",
  "Y",
  "y",
  "z",
])
const CURL_BOOL_SHORT = new Set([
  "s",
  "S",
  "f",
  "L",
  "i",
  "I",
  "k",
  "v",
  "O",
  "4",
  "6",
  "g",
  "n",
  "N",
  "q",
  "G",
  "J",
  "l",
])
const CURL_VAL_LONG = new Set([
  "--output",
  "--output-dir",
  "--header",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--data-ascii",
  "--request",
  "--user",
  "--user-agent",
  "--referer",
  "--form",
  "--form-string",
  "--upload-file",
  "--cookie",
  "--cookie-jar",
  "--write-out",
  "--max-time",
  "--proxy",
  "--config",
  "--cacert",
  "--cert",
  "--key",
  "--resolve",
  "--connect-timeout",
  "--retry",
  "--retry-delay",
  "--retry-max-time",
  "--interface",
  "--unix-socket",
])
const URL_LIKE = /^(?:https?:\/\/\S+|(?:localhost|127\.0\.0\.1|[\w-]+(?:\.[\w-]+)+)(?::\d+)?(?:\/\S*)?)$/i

export const pollMessage = (n: number): string =>
  `Drive, don't wait: this is a poll loop (${n} status checks in 10 min). Hand CI and merge watching to the \`babysitter\` subagent (repo + PR numbers or run ids) and keep working; it returns one verdict per target. For a sleep or a server or fetch check, do one direct check now and move on.`

function baseProg(w: string): string {
  const i = w.lastIndexOf("/")
  return i >= 0 ? w.slice(i + 1) : w
}

function parseDurationSec(raw: string): number | null {
  if (/^inf(?:inity)?$/i.test(raw)) return Infinity
  const m = /^(\d+(?:\.\d*)?|\.\d+)([smhd]?)$/i.exec(raw)
  if (!m) return null
  return Number(m[1]) * DUR_UNIT[m[2]!.toLowerCase()]!
}

function sleepSeconds(args: string[]): number | null {
  let total = 0
  let any = false
  let afterDD = false
  for (const a of args) {
    if (!afterDD && a === "--") {
      afterDD = true
      continue
    }
    if (!afterDD && a.startsWith("-") && a.length > 1) continue
    const s = parseDurationSec(a)
    if (s !== null) {
      total += s
      any = true
    }
  }
  return any ? total : null
}

function isBoundedCursorBgLauncher(line: string): boolean {
  const trimmed = line.trim()
  if (
    !trimmed.startsWith("cursor_job='") ||
    !/\nprintf '\\n__CURSOR_BACKGROUND_SHELL__%s:%s:%s\\n' [^\n]+$/.test(trimmed)
  ) {
    return false
  }
  const stripped = trimmed.replace(
    /cat >"\$cursor_job\/command\.sh" <<'(CURSOR_COMMAND_[0-9a-f]+)'[^\n]*\n[\s\S]*?\n\1(?:\n|$)/,
    "",
  )
  if (stripped === trimmed) return false
  const hasLauncher =
    stripped.includes('nohup "$cursor_runner" "$cursor_job/runner.sh"') ||
    stripped.includes('cursor_own_group "$cursor_job/launcher.log" "$cursor_runner" "$cursor_job/runner.sh"')
  if (!hasLauncher) return false
  const dm = /\bcursor_deadline\s+(\d+)\s+start-expired\b/.exec(stripped)
  if (!dm || Number(dm[1]) > 60) return false
  const withoutKnown = stripped.replace(/\bsleep\s+"\$1"/g, "").replace(/\bsleep\s+0\.05\b/g, "")
  if (/\bsleep\b/.test(withoutKnown)) return false
  return true
}

const GIT_READ = /^(?:status|log|rev-parse|rev-list|branch|merge-base|ls-remote)$/

function gitSubcommand(c: string[]): string | null {
  if (c[0] !== "git") return null
  for (let i = 1; i < c.length; i++) {
    const a = c[i]!
    if (a === "--") return null
    if (GIT_GLOBAL_VAL.has(a)) {
      i++
      continue
    }
    if (a.startsWith("-")) continue
    return a
  }
  return null
}

function gitCheckout(cwd: string, arg: string): string {
  // Unresolved variable paths stay distinct keys; resolved paths match cd using the same rules.
  return /[$`]/.test(arg) ? resolve(cwd, arg) : cdDir([arg], cwd)
}

function gitFetchTarget(c: string[], cwd: string | undefined): string | null {
  if (c[0] !== "git") return null
  let checkout = cwd || "_"
  let i = 1
  for (; i < c.length; i++) {
    const a = c[i]!
    if (a === "--") return null
    if (a === "-C") {
      if (i + 1 < c.length) checkout = gitCheckout(checkout, c[++i]!)
      continue
    }
    if (a.startsWith("-C") && a.length > 2) {
      checkout = gitCheckout(checkout, a.slice(2))
      continue
    }
    if (GIT_GLOBAL_VAL.has(a)) {
      i++
      continue
    }
    if (a.startsWith("-")) continue
    break
  }
  if (c[i] !== "fetch") return null
  let remote: string | null = null
  const refspecs: string[] = []
  let afterDD = false
  for (let k = i + 1; k < c.length; k++) {
    const a = c[k]!
    if (!afterDD && a === "--") {
      afterDD = true
      continue
    }
    if (!afterDD && a.startsWith("-")) {
      if (GIT_FETCH_VAL_FLAGS.has(a)) k++
      continue
    }
    if (remote === null) remote = a
    else refspecs.push(a)
  }
  refspecs.sort()
  // Keep URL credentials out of the poll key. Hash the tuple so refspecs can contain commas.
  const remoteNorm = (remote ?? "_").replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/?#@]*@/, "$1")
  const digest = createHash("sha256")
    .update(JSON.stringify([checkout, remoteNorm, refspecs]))
    .digest("hex")
    .slice(0, 16)
  return `git:fetch:${digest}`
}

function jsonFields(args: string[]): string[] {
  const fields: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--") break
    let raw: string | null = null
    if (a === "--json" && i + 1 < args.length) raw = args[++i]!
    else if (a.startsWith("--json=")) raw = a.slice("--json=".length)
    if (!raw) continue
    for (const part of raw.split(",")) {
      const f = part.trim()
      if (f) fields.push(f)
    }
  }
  return fields
}

function ghApiPollPath(args: string[]): string | null {
  let method: string | null = null
  let hasBody = false
  let endpoint: string | null = null
  let afterDD = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (!afterDD && a === "--") {
      afterDD = true
      continue
    }
    if (!afterDD && a.startsWith("-")) {
      if (a === "-X" || a === "--method") {
        if (i + 1 < args.length) method = args[++i]!.toUpperCase()
        continue
      }
      if (a.startsWith("--method=")) {
        method = a.slice("--method=".length).toUpperCase()
        continue
      }
      if (a.startsWith("-X") && a.length > 2) {
        method = a.slice(2).toUpperCase()
        continue
      }
      if (a === "-f" || a === "-F" || a === "--field" || a === "--raw-field" || a === "--input") {
        hasBody = true
        i++
        continue
      }
      if (/^(?:--field=|--raw-field=|--input=|-f.|-F.)/.test(a)) {
        hasBody = true
        continue
      }
      if (GH_API_VAL_FLAGS.has(a)) {
        i++
        continue
      }
      continue
    }
    if (endpoint === null) endpoint = a
  }
  const isGet = method ? method === "GET" : !hasBody
  if (!isGet || !endpoint) return null
  const path = endpoint
    .split("?", 1)[0]!
    .replace(/^https?:\/\/[^/]+/i, "")
    .replace(/^\/+/, "")
  return GH_API_POLL_PATH.test(path) ? path : null
}

function ghPollTarget(c: string[], checkout: string): string | null {
  if (c[0] !== "gh") return null
  const args = c.slice(1)
  const pos: string[] = []
  // Without -R/--repo the checkout picks the repo. Hash it so local paths stay out of the poll key.
  const digest = createHash("sha256")
    .update(JSON.stringify([checkout]))
    .digest("hex")
    .slice(0, 16)
  let repo = `checkout:${digest}`
  let workflow = "_"
  let branch = ""
  let hasLogFlag = false
  let apiIdx = -1
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--") break
    if (a === "-R" || a === "--repo") {
      if (i + 1 < args.length) repo = args[++i]!
      continue
    }
    if (a.startsWith("--repo=")) {
      repo = a.slice("--repo=".length) || "_"
      continue
    }
    if (a.startsWith("-R") && a.length > 2) {
      repo = a.slice(2).replace(/^=/, "")
      continue
    }
    if (a === "-w" || a === "--workflow") {
      if (i + 1 < args.length) workflow = args[++i]!
      continue
    }
    if (a.startsWith("--workflow=")) {
      workflow = a.slice("--workflow=".length) || "_"
      continue
    }
    if (a.startsWith("-w") && a.length > 2) {
      workflow = a.slice(2).replace(/^=/, "")
      continue
    }
    if (a === "-b" || a === "--branch") {
      if (i + 1 < args.length) branch = args[++i]!
      continue
    }
    if (a.startsWith("--branch=")) {
      branch = a.slice("--branch=".length)
      continue
    }
    if (a.startsWith("-b") && a.length > 2) {
      branch = a.slice(2).replace(/^=/, "")
      continue
    }
    if (a === "--log" || a === "--log-failed" || a === "--log=true" || a === "--log-failed=true") {
      hasLogFlag = true
      continue
    }
    if (a.startsWith("-")) {
      if (GH_VAL_FLAGS.has(a)) i++
      continue
    }
    pos.push(a)
    if (pos.length === 1 && a === "api") {
      apiIdx = i
      break
    }
  }
  if (pos[0] === "run") {
    if (pos[1] === "view") {
      if (hasLogFlag) return null
      return `gh:run:${repo}:${pos[2] ?? "_"}`
    }
    if (pos[1] === "watch") return `gh:run:${repo}:${pos[2] ?? "_"}`
    if (pos[1] === "list") return `gh:run-list:${repo}:${workflow}:${branch}`
    return null
  }
  if (pos[0] === "pr") {
    if (pos[1] === "checks" || pos[1] === "status") return `gh:pr:${repo}:${pos[2] ?? "_"}`
    if (pos[1] === "view") {
      if (jsonFields(args).some((f) => f === "statusCheckRollup" || f === "status")) {
        return `gh:pr:${repo}:${pos[2] ?? "_"}`
      }
      return null
    }
    return null
  }
  if (pos[0] === "api" && apiIdx >= 0) {
    const path = ghApiPollPath(args.slice(apiIdx + 1))
    return path ? `gh:api:${path}` : null
  }
  return null
}

function extractCurlUrls(c: string[]): string[] {
  if (c[0] !== "curl") return []
  const urls: string[] = []
  let afterDD = false
  for (let i = 1; i < c.length; i++) {
    const a = c[i]!
    if (!afterDD && a === "--") {
      afterDD = true
      continue
    }
    if (!afterDD) {
      if (a === "--url" && i + 1 < c.length) {
        urls.push(scrub(c[++i]!))
        continue
      }
      if (a.startsWith("--url=")) {
        const u = a.slice("--url=".length)
        if (u) urls.push(scrub(u))
        continue
      }
      if (CURL_VAL_LONG.has(a)) {
        i++
        continue
      }
      if (a.startsWith("--")) continue
      if (a.startsWith("-") && a.length > 1) {
        const flags = a.slice(1)
        const last = flags[flags.length - 1]!
        if (flags.length === 1 && CURL_VAL_SHORT.has(last)) {
          i++
          continue
        }
        if (CURL_VAL_SHORT.has(last) && [...flags.slice(0, -1)].every((ch) => CURL_BOOL_SHORT.has(ch))) {
          i++
          continue
        }
        continue
      }
    }
    if (URL_LIKE.test(a)) urls.push(scrub(a))
  }
  return urls
}

// Split shell line into command segments while skipping quoted strings, comments, and heredoc bodies.
function splitSegments(line: string): string[][] {
  const segs: string[][] = []
  let seg: string[] = []
  let cur = ""
  let inWord = false
  let pendingHeredocs: Array<{ delim: string; stripTabs: boolean }> = []
  const flushWord = () => {
    if (!inWord) return
    seg.push(cur)
    cur = ""
    inWord = false
  }
  const endSeg = () => {
    flushWord()
    if (seg.length) {
      segs.push(seg)
      seg = []
    }
  }
  const n = line.length
  const scanBalanced = (start: number, open: string, close: string): number => {
    let depth = 0
    for (let j = start; j < n; j++) {
      const ch = line[j]
      if (ch === "\\") j++
      else if (ch === "'") {
        j = line.indexOf("'", j + 1)
        if (j < 0) return n
      } else if (ch === '"') {
        for (j++; j < n && line[j] !== '"'; j++) if (line[j] === "\\") j++
      } else if (ch === open) depth++
      else if (ch === close && --depth === 0) return j + 1
    }
    return n
  }
  const scanTick = (start: number): number => {
    for (let j = start; j < n; j++) {
      if (line[j] === "\\") j++
      else if (line[j] === "`") return j + 1
    }
    return n
  }
  const skipHeredocs = (pos: number): number => {
    let j = pos
    for (const h of pendingHeredocs) {
      while (j < n) {
        const nl = line.indexOf("\n", j)
        const raw = nl < 0 ? line.slice(j) : line.slice(j, nl)
        j = nl < 0 ? n : nl + 1
        const cmp = (h.stripTabs ? raw.replace(/^\t+/, "") : raw).replace(/\r$/, "")
        if (cmp === h.delim) break
      }
    }
    pendingHeredocs = []
    return j
  }
  for (let i = 0; i < n;) {
    const c = line[i]!
    if (c === "\\") {
      if (line[i + 1] === "\n") i += 2
      else if (i + 1 < n) {
        cur += line[i + 1]
        inWord = true
        i += 2
      } else i++
    } else if (c === "'") {
      const end = line.indexOf("'", i + 1)
      cur += line.slice(i + 1, end < 0 ? n : end)
      inWord = true
      i = end < 0 ? n : end + 1
    } else if (c === '"') {
      inWord = true
      i++
      while (i < n && line[i] !== '"') {
        const d = line[i]!
        if (d === "\\" && i + 1 < n) {
          const e = line[i + 1]!
          if (e !== "\n") cur += '"\\$`'.includes(e) ? e : d + e
          i += 2
        } else if (d === "$" && line[i + 1] === "(") {
          const end = scanBalanced(i + 1, "(", ")")
          cur += line.slice(i, end)
          i = end
        } else if (d === "`") {
          const end = scanTick(i + 1)
          cur += line.slice(i, end)
          i = end
        } else {
          cur += d
          i++
        }
      }
      if (i < n) i++
    } else if (c === "#" && !inWord) {
      while (i < n && line[i] !== "\n") i++
    } else if (c === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
      flushWord()
      let j = i + 2
      const stripTabs = line[j] === "-"
      if (stripTabs) j++
      while (j < n && (line[j] === " " || line[j] === "\t")) j++
      let delim = ""
      while (j < n && !/[\s;|&()]/.test(line[j]!)) {
        if (line[j] === "'" || line[j] === '"') {
          const q = line[j++]
          while (j < n && line[j] !== q) delim += line[j++]
          if (line[j] === q) j++
        } else if (line[j] === "\\" && j + 1 < n) {
          delim += line[++j]
          j++
        } else {
          delim += line[j++]
        }
      }
      if (delim) pendingHeredocs.push({ delim, stripTabs })
      i = j
    } else if (c === "$" && line[i + 1] === "(") {
      const end = scanBalanced(i + 1, "(", ")")
      cur += line.slice(i, end)
      inWord = true
      i = end
    } else if (c === "`") {
      const end = scanTick(i + 1)
      cur += line.slice(i, end)
      inWord = true
      i = end
    } else if (!inWord && c === "(" && line[i + 1] === "(") {
      const end = scanBalanced(i, "(", ")")
      seg.push(line.slice(i, end))
      i = end
    } else if (c === " " || c === "\t" || c === "\r") {
      flushWord()
      i++
    } else if (c === "\n") {
      endSeg()
      i++
      if (pendingHeredocs.length) i = skipHeredocs(i)
    } else if (c === ";" || c === "|" || c === "(" || c === ")") {
      endSeg()
      if ((c === "|" && (line[i + 1] === "|" || line[i + 1] === "&")) || (c === ";" && line[i + 1] === ";")) i += 2
      else i++
    } else if (c === "&") {
      if (line[i + 1] === ">") {
        flushWord()
        i += line[i + 2] === ">" ? 3 : 2
      } else {
        endSeg()
        i += line[i + 1] === "&" ? 2 : 1
      }
    } else if ((c === ">" || c === "<") && line[i + 1] === "&") {
      flushWord()
      i += 2
    } else {
      cur += c
      inWord = true
      i++
    }
  }
  endSeg()
  return segs
}

function stripSimpleWrappers(words: string[]): string[] {
  let w = words.slice()
  for (let guard = 0; guard < 8 && w.length; guard++) {
    while (w.length && ENV_ASSIGN.test(w[0]!)) w.shift()
    if (!w.length) break
    const p = baseProg(w[0]!)
    if (p === "timeout") {
      let k = 1
      while (k < w.length) {
        if (w[k] === "--") {
          k++
          break
        }
        if (TIMEOUT_VAL_FLAGS.has(w[k]!)) k += 2
        else if (w[k]!.startsWith("-") && w[k]!.length > 1) k++
        else break
      }
      w = w.slice(k + 1)
      continue
    }
    if (!SIMPLE_WRAPPERS.has(p)) break
    let k = 1
    while (k < w.length) {
      if (w[k] === "--") {
        k++
        break
      }
      if (
        (p === "env" && (w[k] === "-u" || w[k] === "-C" || w[k] === "--unset" || w[k] === "--chdir")) ||
        (p === "nice" && w[k] === "-n") ||
        (p === "time" && (w[k] === "-f" || w[k] === "-o")) ||
        (p === "exec" && w[k] === "-a")
      ) {
        k += 2
      } else if (w[k]!.startsWith("-") && w[k]!.length > 1) k++
      else if (p === "env" && ENV_ASSIGN.test(w[k]!)) k++
      else break
    }
    w = w.slice(k)
  }
  return w
}

// True when a `for`/`while`/`until` construct contains any single `sleep` of >= minSec seconds.
export function hasLoopSleep(line: string, minSec = LOOP_SLEEP_SEC, depth = 0): boolean {
  if (depth > 4) return false
  let loopDepth = 0
  for (const orig of splitSegments(line)) {
    const seg = orig.slice()
    while (seg.length && (LOOP_PREFIX.has(seg[0]!) || seg[0] === "do" || ENV_ASSIGN.test(seg[0]!))) seg.shift()
    if (!seg.length) continue
    if (seg[0] === "done") {
      if (loopDepth > 0) loopDepth--
      continue
    }
    if (seg[0] === "for" || seg[0] === "while" || seg[0] === "until") {
      loopDepth++
      if (seg[0] !== "for") {
        const cond = stripSimpleWrappers(seg.slice(1))
        if (cond.length && baseProg(cond[0]!) === "sleep") {
          const sec = sleepSeconds(cond.slice(1))
          if (sec !== null && sec >= minSec) return true
        }
      }
      continue
    }
    const unwrapped = stripSimpleWrappers(seg)
    if (!unwrapped.length) continue
    const prog = baseProg(unwrapped[0]!)
    if (LOOP_SHELLS.has(prog)) {
      const ci = unwrapped.findIndex((a, k) => k > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a))
      if (ci > 0 && unwrapped[ci + 1] !== undefined && hasLoopSleep(unwrapped[ci + 1]!, minSec, depth + 1)) return true
    }
    if (loopDepth > 0 && prog === "sleep") {
      const sec = sleepSeconds(unwrapped.slice(1))
      if (sec !== null && sec >= minSec) return true
    }
  }
  return false
}

export function guardPoll(env: Env): Out | null {
  const i = env.ev.input ?? {}
  const command = String(i.command ?? "")
  if (!command.trim()) return null
  if (i.background === true || i.run_in_background === true) return null
  if (!POLL_HINT.test(command)) return null
  if (isBoundedCursorBgLauncher(command)) return null
  if (mode(env.db, RULE) === "off") return null

  const P = parse(command)
  const baseCwd = typeof i.cwd === "string" && i.cwd ? i.cwd : env.ev.cwd
  const targets: string[] = []
  const addTarget = (t: string) => {
    if (!targets.includes(t)) targets.push(t)
  }
  // `git fetch` before a rebase, push, cherry-pick, or inspection (`show`, `diff`, `ls-tree`) is work, not a poll.
  const gitFetchTargets: string[] = []
  let gitWork = false
  const curlUrls: string[] = []
  for (const [n, c] of P.commands.entries()) {
    if (!c.length) continue
    if (c[0] === "sleep") {
      addTarget("sleep")
      continue
    }
    const ghT = ghPollTarget(c, cdDir(P.dirs[n], baseCwd))
    if (ghT) {
      addTarget(ghT)
      continue
    }
    const fetchT = gitFetchTarget(c, cdDir(P.dirs[n], baseCwd))
    if (fetchT) {
      if (!gitFetchTargets.includes(fetchT)) gitFetchTargets.push(fetchT)
      continue
    }
    if (c[0] === "git") {
      const sub = gitSubcommand(c)
      if (sub && !GIT_READ.test(sub)) gitWork = true
      continue
    }
    if (c[0] === "curl") {
      for (const u of extractCurlUrls(c)) if (!curlUrls.includes(u)) curlUrls.push(u)
    }
  }
  if (gitFetchTargets.length && !gitWork) {
    for (const t of gitFetchTargets) addTarget(t)
  }
  const loopSleep = P.programs.includes("sleep") && LOOP_HINT.test(command) && hasLoopSleep(command)

  // A single sleep >= 30 s inside a loop denies on the 1st call for every session (root and worker alike).
  if (loopSleep) {
    const worker = isWorker(env.db, env.ev)
    let count = 1
    if (!worker && env.ev.session) {
      const cutoff = env.ev.time - WINDOW_MS
      const row = q1<{ n: number }>(
        env.db,
        `select count(*) as n from journal
         where session_id = ? and event = 'tool.before' and time > ?
           and data_json like '%"poll":true%'
           and data_json not like '%"agent_id"%'`,
        env.ev.session,
        cutoff,
      )
      count = (row?.n ?? 0) + 1
    }
    const data: Record<string, unknown> = {
      poll: true,
      ...(targets.length ? { poll_targets: targets } : {}),
      poll_count: count,
      loop_sleep: true,
      ...(curlUrls.length ? { poll_urls: curlUrls } : {}),
    }
    return hit(env, RULE, pollMessage(count), data)
  }

  if (!targets.length && !curlUrls.length) return null
  if (!env.ev.session || isWorker(env.db, env.ev)) return null

  const cutoff = env.ev.time - WINDOW_MS
  const rows = env.db
    .query(
      `select data_json from journal
       where session_id = ? and event = 'tool.before' and time > ?
         and (data_json like '%"poll_targets"%' or data_json like '%"poll_urls"%')
         and outcome != 'deny'
         and data_json not like '%"agent_id"%'`,
    )
    .all(env.ev.session, cutoff) as { data_json: string }[]

  const targetCounts = new Map<string, number>()
  const seenUrls = new Set<string>()
  for (const r of rows) {
    try {
      const d = JSON.parse(r.data_json) as { poll_targets?: unknown; poll_urls?: unknown }
      if (Array.isArray(d.poll_targets)) {
        for (const t of d.poll_targets) {
          if (typeof t === "string") targetCounts.set(t, (targetCounts.get(t) ?? 0) + 1)
        }
      }
      if (Array.isArray(d.poll_urls)) {
        for (const u of d.poll_urls) {
          if (typeof u === "string") seenUrls.add(u)
        }
      }
    } catch {}
  }

  for (const u of curlUrls) {
    if (seenUrls.has(u)) addTarget(`curl:${u}`)
  }

  if (!targets.length) {
    // First-time curl URL(s) only: record poll_urls without counting as a poll yet.
    return allow({ data: { poll_urls: curlUrls } })
  }

  let maxPrior = 0
  for (const t of targets) {
    const n = targetCounts.get(t) ?? 0
    if (n > maxPrior) maxPrior = n
  }
  const count = maxPrior + 1
  const data: Record<string, unknown> = {
    poll: true,
    poll_targets: targets,
    ...(curlUrls.length ? { poll_urls: curlUrls } : {}),
  }
  if (count >= MAX_POLLS) return hit(env, RULE, pollMessage(count), { ...data, poll_count: count })
  return allow({ data })
}
