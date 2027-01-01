// stop-links: outward changes need a direct, matching URL per successful resource in the reply.
// Tool rows keep only a resource kind and short digests: never raw targets, numbers, titles or URLs.
import { createHash } from "node:crypto"
import type { Database } from "bun:sqlite"
import { parseActions, producerText } from "../shell/parse.ts"
import {
  GH_API_VAL_FLAGS,
  GH_PR_REVIEW_VAL_FLAGS,
  PR_MERGE_SPEC,
  firstPositional,
  ghApiWrites,
  normalizeRepo,
  parseBoolFlag,
  parseGhApiArgs,
  parseGhArgs,
  REPO_RE,
  REST_PR_MERGE_RE,
  REST_PR_REVIEW_RE,
} from "../shell/gh.ts"
import type { HarnessEvent } from "../types.ts"
import { commitWrites, gitHelp, gitOptions } from "./authorship.ts"
import { q1, type Env } from "./util.ts"

export const LINKS_MSG =
  "You made an outward change this turn (a push, a PR, a ticket, a page, a message) and your reply has no URL. Put the direct link to each change in the reply; for a local commit with no URL, say so."

type Kind = "pr" | "issue" | "release" | "push" | "jira" | "confluence" | "slack" | "slackcanvas" | "gh"
const KINDS = new Set<string>(["pr", "issue", "release", "push", "jira", "confluence", "slack", "slackcanvas", "gh"])

export interface OutwardHint {
  k: Kind
  h?: string // exact resource key digest (repository and id included)
  w?: string // id-only digest when the repository is unknown
  r?: string // repository digest
  b?: string // branch or selector digest, for a push or named target
  c?: string // new commit digest, for a push
  a?: string // conventional short commit digest when Git supplied a longer ID
  m?: string // named remote digest, for a push with an unknown repository
}

const H = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 16)
const idKey = (kind: string, id: string): string => (kind === "release" ? id : id.toLowerCase())
const repoHash = (repo: string): string => H(`repo:${repo.toLowerCase()}`)
const fullHash = (repo: string, kind: string, id: string): string =>
  H(`gh:${repo.toLowerCase()}:${kind}:${idKey(kind, id)}`)
const refHash = (repo: string, kind: string, id: string): string => H(`gh:${repo.toLowerCase()}:${kind}:${id}`)
const wildHash = (kind: string, id: string): string => H(`ghw:${kind}:${idKey(kind, id)}`)
const branchHash = (branch: string): string => H(`br:${branch}`)
const shaHash = (sha: string): string => H(`sha:${sha.toLowerCase()}`)
const jiraHash = (key: string): string => H(`jira:${key.toUpperCase()}`)
const confHash = (id: string): string => H(`conf:${id.toLowerCase()}`)
const slackHash = (channel: string, ts: string): string => H(`slack:${channel.toLowerCase()}:${ts}`)
const slackTsHash = (ts: string): string => H(`slackts:${ts}`)
const canvasHash = (id: string): string => H(`canvas:${id.toLowerCase()}`)

const slackTs = (raw: string): string | null => {
  const t = raw.trim()
  const dotted = /^(\d{10,})\.(\d+)$/.exec(t)
  if (dotted) return dotted[1]! + dotted[2]!.padEnd(6, "0").slice(0, 6)
  return /^\d{10,}$/.test(t) ? t : null
}

const compactHint = (h: OutwardHint): OutwardHint => {
  const o: OutwardHint = { k: h.k }
  for (const key of ["h", "w", "r", "b", "c", "a", "m"] as const) if (h[key]) o[key] = h[key]
  return o
}

// ---- URLs in replies and tool output ----

interface Ref {
  provider: "github" | "jira" | "confluence" | "slack" | "slackcanvas" | "other"
  kind: string
  id?: string
  repo?: string
  repoHash?: string
  keyHash?: string
  wildHash?: string
  branchHash?: string
  norm: string
}

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

const URL_RE = /https?:\/\/[^\s<>"'`]+/gi
const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g")
const count = (s: string, ch: string) => s.split(ch).length - 1

function extractUrls(text: string): string[] {
  const clean = text.replace(ANSI_RE, "").slice(0, 32_000)
  const out: string[] = []
  for (const m of clean.matchAll(URL_RE)) {
    let s = m[0]!
    for (;;) {
      const last = s.at(-1)
      if (!last) break
      const trim =
        ".,;:!?*".includes(last) ||
        (last === ")" && count(s, ")") > count(s, "(")) ||
        (last === "]" && count(s, "]") > count(s, "[")) ||
        (last === "}" && count(s, "}") > count(s, "{"))
      if (!trim) break
      s = s.slice(0, -1)
    }
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

function parseUrl(raw: string): Ref | null {
  let s = raw.trim()
  if (/^[\w.-]+\/[\w.-]+\/(?:pull|issues|releases|commit|tree)\//i.test(s)) s = `https://github.com/${s}`
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return null
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) return null
  const host = u.hostname.toLowerCase().replace(/^www\./, "")
  const norm = `${u.protocol}//${host}${u.pathname.replace(/\/+$/, "")}${u.search}`

  if (host === "github.com") {
    const parts = u.pathname.split("/").filter(Boolean).map(decode)
    const owner = parts[0]
    const name = parts[1]?.replace(/\.git$/i, "")
    if (!owner || !name || !/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(name)) {
      return { provider: "github", kind: "other", norm }
    }
    const repo = `${owner}/${name}`.toLowerCase()
    const mk = (kind: string, id?: string, extra: Partial<Ref> = {}): Ref => ({
      provider: "github",
      kind,
      ...(id !== undefined ? { id } : {}),
      repo,
      repoHash: repoHash(repo),
      ...(id && ["pr", "issue", "release"].includes(kind)
        ? { keyHash: fullHash(repo, kind, id), wildHash: wildHash(kind, id) }
        : {}),
      ...(id && kind === "commit" ? { keyHash: fullHash(repo, kind, id) } : {}),
      ...(id && ["tree", "compare"].includes(kind) ? { keyHash: refHash(repo, kind, id) } : {}),
      ...extra,
      norm,
    })
    const seg = parts.slice(2)
    const type = (seg[0] ?? "").toLowerCase()
    const id = seg[1]
    if ((type === "pull" || type === "pulls") && /^\d+$/.test(id ?? "")) return mk("pr", id!)
    if (type === "issues" && /^\d+$/.test(id ?? "")) return mk("issue", id!)
    if (type === "releases" && (id ?? "").toLowerCase() === "tag" && seg[2])
      return mk("release", seg.slice(2).join("/"))
    if (type === "commit" && id) {
      const sha = id.toLowerCase()
      return /^[0-9a-f]{7,40}$/.test(sha) ? mk("commit", sha) : mk("other")
    }
    if ((type === "tree" || type === "commits") && id) {
      const branch = seg.slice(1).join("/")
      return mk("tree", branch, { branchHash: branchHash(branch) })
    }
    if (type === "compare" && id) return mk("compare", seg.slice(1).join("/"))
    return mk("other")
  }

  if (host === "atlassian.net" || host.endsWith(".atlassian.net") || u.pathname.startsWith("/wiki")) {
    const page =
      /\/(?:pages|page)\/(\d+)(?![0-9A-Za-z_-])/i.exec(u.pathname)?.[1] ??
      /\/wiki\/x\/([A-Za-z0-9_-]+)/i.exec(u.pathname)?.[1]
    if (page) return { provider: "confluence", kind: "confluence", id: page, keyHash: confHash(page), norm }
    const browse = /\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)(?![A-Za-z0-9_-])/i.exec(u.pathname)?.[1]
    if (browse) {
      const key = browse.toUpperCase()
      return { provider: "jira", kind: "jira", id: key, keyHash: jiraHash(key), norm }
    }
    if (/\/wiki(?:\/|$)/i.test(u.pathname) || /\/display\//i.test(u.pathname)) {
      return { provider: "confluence", kind: "confluence", norm }
    }
    if (/\/jira(?:\/|$)/i.test(u.pathname)) return { provider: "jira", kind: "jira", norm }
  }

  if (host === "slack.com" || host.endsWith(".slack.com")) {
    const docs = /^\/docs\/(?:[A-Za-z0-9]+\/)?([A-Za-z0-9]+)/.exec(u.pathname)?.[1]
    if (host === "docs.slack.com" || docs || /^\/docs(?:\/|$)/.test(u.pathname)) {
      return docs
        ? { provider: "slackcanvas", kind: "slackcanvas", id: docs, keyHash: canvasHash(docs), norm }
        : { provider: "slackcanvas", kind: "slackcanvas", norm }
    }
    const arch = /^\/archives\/([A-Za-z0-9]+)(?:\/p(\d+)(?![0-9A-Za-z]))?/.exec(u.pathname)
    if (arch) {
      const channel = arch[1]!
      const ts = arch[2] ? slackTs(arch[2]) : null
      if (ts) {
        return {
          provider: "slack",
          kind: "slack",
          id: ts,
          keyHash: slackHash(channel, ts),
          wildHash: slackTsHash(ts),
          norm,
        }
      }
    }
    return { provider: "slack", kind: "slack", norm }
  }

  return { provider: "other", kind: "url", norm }
}

const outputRefs = (output: string | undefined): Ref[] =>
  output
    ? extractUrls(output)
        .map(parseUrl)
        .filter((r): r is Ref => r !== null)
    : []

function hintFromRef(ref: Ref): OutwardHint {
  if (ref.provider === "github") {
    if ((ref.kind === "pr" || ref.kind === "issue" || ref.kind === "release") && ref.keyHash && ref.repoHash) {
      return compactHint({ k: ref.kind, h: ref.keyHash, r: ref.repoHash })
    }
    return compactHint(ref.repoHash ? { k: "gh", r: ref.repoHash } : { k: "gh" })
  }
  if (ref.provider === "jira") return compactHint(ref.keyHash ? { k: "jira", h: ref.keyHash } : { k: "jira" })
  if (ref.provider === "confluence") {
    return compactHint(ref.keyHash ? { k: "confluence", h: ref.keyHash } : { k: "confluence" })
  }
  if (ref.provider === "slack") {
    if (ref.keyHash) return compactHint({ k: "slack", h: ref.keyHash })
    return compactHint(ref.wildHash ? { k: "slack", w: ref.wildHash } : { k: "slack" })
  }
  if (ref.provider === "slackcanvas") {
    return compactHint(ref.keyHash ? { k: "slackcanvas", h: ref.keyHash } : { k: "slackcanvas" })
  }
  return { k: "gh" }
}

// ---- GitHub actions from shell ----

const VALUE = (s: string) => new Set(s.split(/\s+/))
const PR_VALUE = VALUE(
  "-R --repo -b --body -F --body-file -t --title -B --base -H --head -l --label --add-label --remove-label -a --assignee --add-assignee --remove-assignee -r --reviewer --add-reviewer --remove-reviewer -p --project --add-project --remove-project -m --milestone -T --template --match-head-commit --subject --author-email --interval --comment",
)
const ISSUE_VALUE = VALUE(
  "-R --repo -b --body -F --body-file -t --title -l --label --add-label --remove-label -a --assignee --add-assignee --remove-assignee -p --project --add-project --remove-project -m --milestone -T --template --reason --duplicate --state --comment",
)
const RELEASE_VALUE = VALUE(
  "-R --repo -t --title -n --notes -F --notes-file --target --discussion-category --notes-start-tag --name",
)
const PR_CREATE_VALUE = new Set([...PR_VALUE, "--attach", "--recover"])
const PR_MERGE_VALUE = new Set([...PR_MERGE_SPEC.valueLong, ...Array.from(PR_MERGE_SPEC.valueShort, (s) => `-${s}`)])
const PR_WRITES = VALUE("create edit comment merge close reopen ready review lock unlock")
const ISSUE_WRITES = VALUE("create edit comment close reopen lock unlock transfer pin unpin delete")
const RELEASE_WRITES = VALUE("create edit upload delete")

function ghHint(kind: "pr" | "issue" | "release", repo: string | null, id: string | null): OutwardHint {
  const r = repo && REPO_RE.test(repo) ? repo.toLowerCase() : null
  const clean = (id ?? "").trim()
  if (!clean) return compactHint(r ? { k: kind, r: repoHash(r) } : { k: kind })
  return compactHint(
    r ? { k: kind, h: fullHash(r, kind, clean), r: repoHash(r) } : { k: kind, w: wildHash(kind, clean) },
  )
}

function targetHint(kind: "pr" | "issue" | "release", target: string | null, repo: string | null): OutwardHint {
  if (!target) return ghHint(kind, repo, null)
  const ref = parseUrl(target)
  if (ref?.provider === "github" && ref.kind === kind && ref.keyHash && ref.repoHash) {
    return compactHint({ k: kind, h: ref.keyHash, r: ref.repoHash })
  }
  if (kind === "release") return ghHint(kind, repo, target)
  if (/^#?\d+$/.test(target)) return ghHint(kind, repo, target.replace(/^#/, ""))
  return compactHint({ ...ghHint(kind, repo, null), b: H(`selector:${kind}:${repo?.toLowerCase() ?? ""}:${target}`) })
}

const repoFromRemote = (remote: string): string | null => {
  const m = /^(?:(?:https?|ssh|git):\/\/)?(?:[^@/\s]+@)?github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(
    remote.trim(),
  )
  return m && REPO_RE.test(m[1]!) ? m[1]!.toLowerCase() : null
}

const localRemote = (remote: string): boolean =>
  /^(?:\/|\.{1,2}\/|~|file:)/i.test(remote) ||
  (!/^[a-z][a-z0-9+.-]*:\/\//i.test(remote) && !/^[^@\s]+@[^:\s]+:/.test(remote) && remote.includes("/"))

const GIT_GLOBAL = VALUE("-C -c --git-dir --work-tree --namespace --config-env --super-prefix --exec-path")

function gitBuild(args: string[]): { sub: string; rest: string[] } | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (gitHelp(a) || a === "--version" || a === "-v") return null
    if (GIT_GLOBAL.has(a)) {
      i++
      continue
    }
    if ((a.startsWith("--") && a.includes("=")) || (a.startsWith("-") && a !== "-")) continue
    return { sub: a, rest: args.slice(i + 1) }
  }
  return null
}

const PUSH_LONG_VALUE = VALUE("--push-option --receive-pack --exec --repo --recurse-submodules")
const pushOption = gitOptions(PUSH_LONG_VALUE, "--delete --porcelain --prune --progress --no-delete --quiet --verbose")
const PUSH_SHORT_VALUE = VALUE("o")

function boolValue(raw: string): boolean | null {
  const v = raw.trim().toLowerCase()
  if (["true", "1", "t", "yes", "on"].includes(v)) return true
  if (["false", "0", "f", "no", "off"].includes(v)) return false
  return null
}

function gitPushFlags(rest: string[]) {
  let dry = false
  let help = false
  let quiet = false
  let repoOpt: string | null = null
  const pos: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!
    if (a === "--") {
      pos.push(...rest.slice(i + 1))
      break
    }
    if (!a.startsWith("-") || a === "-") {
      pos.push(a)
      continue
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=")
      const name = pushOption(eq >= 0 ? a.slice(0, eq) : a)
      const val = eq >= 0 ? a.slice(eq + 1) : undefined
      const negated = name.startsWith("--no-")
      const base = negated ? `--${name.slice(5)}` : name
      if (base === "--dry-run") dry = !negated && (val === undefined || boolValue(val) === true)
      else if (gitHelp(base)) help = !negated && (val === undefined || boolValue(val) === true)
      else if (base === "--quiet") quiet = !negated
      else if (base === "--verbose") quiet = false
      else if (name === "--repo") {
        repoOpt = val !== undefined ? val || null : (rest[++i] ?? null)
      } else if (PUSH_LONG_VALUE.has(name) && val === undefined) i++
      continue
    }
    const chars = a.slice(1)
    for (let j = 0; j < chars.length; j++) {
      const ch = chars[j]!
      if (PUSH_SHORT_VALUE.has(ch)) {
        if (j === chars.length - 1) i++
        break
      }
      if (ch === "n") dry = true
      if (ch === "h") help = true
      if (ch === "q" || ch === "v") quiet = ch === "q"
    }
  }
  return { dry, help, quiet, repoOpt, pos }
}

// A local push is real work but has no outward URL. A quiet push cannot
// inherit another command's output (including a dry run's up-to-date line).
type PushEvidence = { work: boolean; hints: OutwardHint[] }
function pushEvidence(flags: ReturnType<typeof gitPushFlags>, output: string | undefined, refs: Ref[]): PushEvidence {
  const { dry, help, quiet, repoOpt, pos } = flags
  if (dry || help) return { work: false, hints: [] }
  if (quiet) output = undefined
  const remote = repoOpt ?? pos[0] ?? null
  const spec = repoOpt ? pos : pos.slice(1)
  const explicit = remote ? repoFromRemote(remote) : null
  let repo = explicit ?? (quiet ? null : (refs.find((r) => r.provider === "github" && r.repo)?.repo ?? null))
  const specEntries = spec.map((r) => {
    const clean = r.replace(/^\+/, "")
    const i = clean.lastIndexOf(":")
    const src = i >= 0 ? clean.slice(0, i) : clean
    const dst = (i >= 0 ? clean.slice(i + 1) : clean).replace(/^refs\/heads\//, "")
    const branch = dst && dst !== "HEAD" ? dst : null
    const sha = /^[0-9a-f]{7,40}$/i.test(src) ? src.toLowerCase() : null
    return { branch, sha }
  })
  const only =
    specEntries.length && specEntries.every((e) => e.branch) ? new Set(specEntries.map((e) => e.branch!)) : null
  // A remote can have several push URLs. Each "To" line scopes only the following ref updates.
  let local = !!remote && localRemote(remote)
  let localUpdate = false
  let unchanged = false
  const pushed = (output ?? "").split(/\r?\n/).flatMap((line) => {
    const t = line.trim()
    const to = /^To\s+(\S+)/.exec(t)?.[1]
    if (to) {
      repo = repoFromRemote(to) ?? explicit
      local = localRemote(to)
      return []
    }
    if (/^(?:Everything up-to-date|[!=]\s)/i.test(t)) {
      unchanged = true
      return []
    }
    if (/^(?:remote|error|fatal):/i.test(t)) return []
    const branch = /\s->\s+(?:refs\/heads\/)?(\S+)/.exec(t)?.[1]
    if (!branch || (only && !only.has(branch))) return []
    if (local) {
      localUpdate = true
      return []
    }
    const reported = /\b[0-9a-f]{4,40}\.{2,3}([0-9a-f]{4,40})\b/i.exec(t)?.[1]
    const source = specEntries.find((e) => e.branch === branch)?.sha
    const sha = source && (!reported || source.startsWith(reported.toLowerCase())) ? source : reported
    return [{ repo, branch, sha }]
  })
  if ((remote && localRemote(remote)) || (!pushed.length && (local || unchanged))) {
    return { work: localUpdate || !unchanged, hints: [] }
  }
  const branches = pushed.length
    ? pushed
    : (specEntries.length ? specEntries : [{ branch: null, sha: null }]).map(({ branch, sha }) => ({
        repo,
        branch,
        sha,
      }))
  const hints = branches.map(({ repo: r, branch, sha }) =>
    compactHint({
      k: "push",
      ...(r ? { r: repoHash(r) } : {}),
      ...(branch ? { b: branchHash(branch) } : {}),
      ...(sha ? { c: shaHash(sha) } : {}),
      ...(sha && sha.length > 7 ? { a: shaHash(sha.slice(0, 7)) } : {}),
      ...(!r && remote ? { m: H(`remote:${remote}`) } : {}),
    }),
  )
  return { work: true, hints }
}

// A shell call has one output stream. Never attribute another command's
// no-op or local result to a push when its report cannot be identified.
function pushResults(commands: string[][], output: string | undefined, refs: Ref[]): Map<string[], PushEvidence> {
  const results = new Map<string[], PushEvidence>()
  const pushes = commands.flatMap((c) => {
    const g = progName(c) === "git" ? gitBuild(c.slice(1)) : null
    return g?.sub === "push" ? [{ c, flags: gitPushFlags(g.rest) }] : []
  })
  if (!pushes.length) return results
  const reporting = pushes.filter(({ flags }) => !flags.quiet && !flags.help)
  if (commands.length > pushes.length && output) {
    const printed = commands
      .filter((c) => DATA_PROGS.has(progName(c)))
      .map((c) => producerText(c) ?? c.slice(1).join(" "))
    if (printed.length)
      output = output
        .split(/\r?\n/)
        .filter((line) => !printed.some((s) => s.includes(line.trim())))
        .join("\n")
  }
  const sections = output
    ?.split(/(?=^(?:To\s+\S+|Everything up-to-date))/m)
    .filter((s) => /^(?:To\s+|Everything up-to-date)/.test(s))
  let index = 0
  for (const { c, flags } of pushes) {
    const part = reporting.length <= 1 ? output : sections?.length === reporting.length ? sections[index] : undefined
    if (!flags.quiet && !flags.help) index++
    results.set(c, pushEvidence(flags, part, refs))
  }
  return results
}

function splitGhGlobal(raw: string[]): { repo: string | null; args: string[] } {
  let repo: string | null = null
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i]!
    if (a === "--") return { repo, args: raw.slice(i + 1) }
    if (!a.startsWith("-") || a === "-") return { repo, args: raw.slice(i) }
    if (["--help", "-h", "--version", "-v"].includes(a) || /^(-h|--help)=(true|1|t)$/i.test(a))
      return { repo, args: [] }
    if (a === "-R" || a === "--repo") repo = normalizeRepo(raw[++i])
    else if (a.startsWith("--repo=")) repo = normalizeRepo(a.slice(7))
    else if (a.startsWith("-R=")) repo = normalizeRepo(a.slice(3))
    else if (a.startsWith("-R") && a.length > 2) repo = normalizeRepo(a.slice(2))
    else if (a === "--hostname" || a === "--config" || a === "--exec") i++
  }
  return { repo, args: [] }
}

// -f takes a field for `api` but means fill for `pr create`. -m and -r
// likewise take values on create but are switches on merge.
function ghValueFlags(args: string[], sub: string | null): ReadonlySet<string> {
  if (args[0] === "api") return GH_API_VAL_FLAGS
  if (args[0] === "issue") return ISSUE_VALUE
  if (args[0] === "release") return RELEASE_VALUE
  if (sub === "merge") return PR_MERGE_VALUE
  if (sub === "review") return GH_PR_REVIEW_VAL_FLAGS
  return sub === "create" ? PR_CREATE_VALUE : PR_VALUE
}

function ghPreview(args: string[], values: ReadonlySet<string>): boolean {
  let dry = false
  let help = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--") break
    if (values.has(a)) {
      i++
      continue
    }
    if (a === "--help") help = true
    else if (a.startsWith("--help=")) help = parseBoolFlag(a.slice(7)) ?? help
    else if (a === "--dry-run") dry = true
    else if (a.startsWith("--dry-run=")) dry = parseBoolFlag(a.slice("--dry-run=".length)) ?? dry
    else if (a.startsWith("-") && !a.startsWith("--")) {
      for (let j = 1; j < a.length; j++) {
        if (values.has(`-${a[j]}`)) {
          if (j === a.length - 1) i++
          break
        }
        const assigned = a[j + 1] === "="
        if (a[j] === "h") help = assigned ? (parseBoolFlag(a.slice(j + 2)) ?? help) : true
        if (assigned) break
      }
    }
  }
  return dry || help
}

function ghHints(rawArgs: string[], prCreates: Array<OutwardHint | null>): OutwardHint[] {
  const { repo: preRepo, args } = splitGhGlobal(rawArgs)
  if (!args.length) return []
  const cmd = args[0]!.toLowerCase()
  const rest = args.slice(1)
  const repo0 = normalizeRepo(preRepo ?? undefined)
  const parsed = parseGhArgs(args)
  const sub = (parsed.prSubcmd ?? rest[0] ?? "").toLowerCase()
  const values = ghValueFlags(args, sub)
  const preview = ghPreview(args, values)
  if (cmd === "pr" && sub === "create") {
    const hint = preview ? null : ghHint("pr", normalizeRepo(parsed.repo ?? undefined) ?? repo0, null)
    prCreates.push(hint)
    return hint ? [hint] : []
  }
  if (preview) return []

  if (cmd === "pr" || cmd === "issue" || cmd === "release") {
    const writes = cmd === "pr" ? PR_WRITES : cmd === "issue" ? ISSUE_WRITES : RELEASE_WRITES
    if (!writes.has(sub)) return []
    const repo = normalizeRepo(parsed.repo ?? undefined) ?? repo0
    if (sub === "create" && cmd !== "release") return [ghHint(cmd, repo, null)]
    const target = parsed.prTarget ?? firstPositional(rest, rest.indexOf(sub) + 1, values)
    return [targetHint(cmd, target, repo)]
  }

  if (cmd === "api") {
    const api = parseGhApiArgs(args)
    if (api.effectiveMethod === "GET" || api.effectiveMethod === "HEAD") return []
    if (!ghApiWrites(args) && api.effectiveMethod !== "DELETE") return []
    const q = api.fields.find((f) => /^query$/i.test(f.key))
    if (q && !/^\s*mutation\b/i.test(q.value) && /graphql/i.test(api.path ?? "")) return []
    const r = normalizeRepo(api.repo ?? preRepo ?? undefined)
    const path = (api.path ?? "")
      .replace(/^https?:\/\/[^/]+/i, "")
      .replace(/[?#].*$/, "")
      .replace(/\/+$/, "")
    let m =
      REST_PR_MERGE_RE.exec(path) ??
      REST_PR_REVIEW_RE.exec(path) ??
      /^\/?repos\/([\w.-]+\/[\w.-]+)\/pulls\/(\d+)(?:\/|$)/.exec(path)
    if (m) return [ghHint("pr", m[1]!, m[2]!)]
    m = /^\/?repos\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)(?:\/|$)/.exec(path)
    if (m) return [ghHint("issue", m[1]!, m[2]!)]
    m = /^\/?repos\/([\w.-]+\/[\w.-]+)\/releases\/tags\/(.+)$/.exec(path)
    if (m) return [ghHint("release", m[1]!, decode(m[2]!))]
    const collection = /^\/?repos\/([\w.-]+\/[\w.-]+)\/(pulls|issues|releases)$/.exec(path)
    if (collection) {
      const kind = collection[2] === "pulls" ? "pr" : collection[2] === "issues" ? "issue" : "release"
      return [ghHint(kind, collection[1]!, null)]
    }
    return [compactHint(r ? { k: "gh", r: repoHash(r) } : { k: "gh" })]
  }

  return []
}

function shellHints(command: string, output: string | undefined, createdPr?: (url: string) => void): OutwardHint[] {
  let P
  try {
    P = parseActions(command)
  } catch {
    return []
  }
  const out: OutwardHint[] = []
  if (!P.commands.some((c) => /^(git|gh)$/.test((c[0] ?? "").split("/").pop() ?? ""))) return out
  const refs = outputRefs(output)
  const prCreates: Array<OutwardHint | null> = []
  const pushes = pushResults(P.commands, output, refs)
  for (const c of P.commands) {
    const prog = (c[0] ?? "").split("/").pop()
    const push = pushes.get(c)
    if (push) {
      out.push(...push.hints)
    } else if (prog === "gh") {
      out.push(...ghHints(c.slice(1), prCreates))
    }
  }
  // A combined shell call has one output stream. Reserve URLs for explicit edits before
  // resolving creates and branch names, even if those commands came first.
  const available = [
    ...new Map(
      refs
        .filter((r) => r.provider === "github" && ["pr", "issue", "release"].includes(r.kind))
        .map((r) => [r.keyHash, r]),
    ).values(),
  ]
  if (!available.length) return out
  const seen = new Set<string>()
  const writes = out
    .filter((h) => h.k !== "push")
    .map((hint) => {
      const key = identityKey(hint)
      const priority = key && seen.has(key) ? 0 : hintScore(hint)
      if (key) seen.add(key)
      return { hint, priority }
    })
    .sort((a, b) => b.priority - a.priority)
  // A URL printed by an example or quoted in the PR body is not the new
  // PR's URL. Explicit edits can still claim their own URL in the same call.
  const creates = new Set(prCreates.filter((h) => h !== null))
  const examples = creates.size ? [command, ...P.commands.map(producerText)].join("\n") : ""
  const quoted = new Set(outputRefs(examples).map((r) => r.keyHash))
  for (const hint of out) if (hint.h) quoted.delete(hint.h)
  // A preview may print a URL or none. Only pair by command order
  // when every create has a distinct result, including the previews.
  if (creates.size && prCreates.includes(null)) {
    const urls = available.filter((r) => r.kind === "pr" && !quoted.has(r.keyHash))
    if (urls.length === prCreates.length && prCreates.every((h, i) => !h || hintMatches(h, urls[i]!))) {
      for (const [i, h] of prCreates.entries()) if (!h) quoted.add(urls[i]!.keyHash)
    }
  }
  const candidates = writes.map(({ hint }) =>
    available.flatMap((ref, i) =>
      hintMatches(hint, ref) && !(creates.has(hint) && quoted.has(ref.keyHash)) ? [i] : [],
    ),
  )
  const matches = allocate(candidates)
  // An edit of a PR just created can return the same URL. Prefer distinct
  // targets, but let a later edit share a create's URL, never two creates.
  const creation = writes.flatMap(({ hint }, i) => (creates.has(hint) ? [i] : []))
  if (creation.some((i) => matches[i] === -1)) {
    const shared = allocate(
      creation.map((i) => {
        const index = out.indexOf(writes[i]!.hint)
        return candidates[i]!.filter((j) => {
          const owner = writes[matches.indexOf(j)]?.hint
          return !owner || creates.has(owner) || out.indexOf(owner) > index
        })
      }),
    )
    for (const [k, i] of creation.entries()) matches[i] = shared[k]!
  }
  for (const [i, { hint }] of writes.entries()) {
    const ref = available[matches[i]!]
    if (!ref) continue
    if (creates.has(hint)) createdPr?.(ref.norm)
    // A combined result doesn't say which branch selector produced it.
    if (hint.b) hint.h = ref.keyHash
    else Object.assign(hint, hintFromRef(ref))
  }
  return out
}

// ---- MCP integrations ----

const MCP_WRITE =
  /(?:createJiraIssue|editJiraIssue|transitionJiraIssue|JiraIssueComment|ConfluenceContent|slack_send_message|slack_create_canvas|slack_update_canvas|approve_command)$/i
const READ_TOOL = /^(?:get|list|search|read|fetch|find|describe|show|view|query|lookup|download|preview)/i

function mcpKind(name: string): "approve" | "jira" | "confluence" | "slack" | "slackcanvas" | null {
  if (!name.startsWith("mcp:")) return null
  const base = name.split(":").slice(2).join(":")
  if (!MCP_WRITE.test(base) || READ_TOOL.test(base)) return null
  const lower = base.toLowerCase()
  if (lower === "approve_command") return "approve"
  if (lower === "slack_send_message") return "slack"
  if (lower.startsWith("slack_")) return "slackcanvas"
  return lower.includes("confluence") ? "confluence" : "jira"
}

const strVal = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined)

const idFrom = (input: Record<string, unknown>, keys: string[], provider: string): string | null => {
  for (const k of keys) {
    const raw = input[k]
    const s = typeof raw === "number" ? String(raw) : strVal(raw)
    if (!s) continue
    const ref = parseUrl(s)
    if (ref?.provider === provider && ref.id) return ref.id
    if (/^[\w-]+$/.test(s)) return s
  }
  return null
}

function jiraKey(input: Record<string, unknown>, refs: Ref[], output: string | undefined): string | null {
  for (const k of ["issueIdOrKey", "issueKeyOrId", "issueKey", "issue_id_or_key", "key"]) {
    const v = strVal(input[k])
    if (v && /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(v)) return v.toUpperCase()
  }
  const issue = input.issue
  if (issue && typeof issue === "object") {
    const k = jiraKey(issue as Record<string, unknown>, [], undefined)
    if (k) return k
  }
  const ref = refs.find((r) => r.provider === "jira" && r.id)
  if (ref?.id) return ref.id
  return /\b([A-Z][A-Z0-9_]{1,20}-\d+)\b/.exec((output ?? "").slice(0, 4000))?.[1] ?? null
}

function mcpHints(kind: string, input: Record<string, unknown>, output: string | undefined): OutwardHint[] {
  const refs = outputRefs(output)
  const text = (output ?? "").slice(0, 4000)
  if (kind === "slack") {
    const ref = refs.find((r) => r.provider === "slack" && (r.keyHash || r.wildHash))
    if (ref) return [hintFromRef(ref)]
    const rawTs = strVal(input.ts) ?? /"ts"\s*:\s*"(\d+(?:\.\d+)?)"/.exec(text)?.[1] ?? null
    const channel =
      strVal(input.channel_id) ?? strVal(input.channel) ?? /"channel"\s*:\s*"([A-Za-z0-9]+)"/.exec(text)?.[1] ?? null
    const ts = rawTs ? slackTs(rawTs) : null
    if (!ts) return [{ k: "slack" }]
    return [compactHint({ k: "slack", ...(channel ? { h: slackHash(channel, ts) } : { w: slackTsHash(ts) }) })]
  }
  if (kind === "slackcanvas") {
    const ref = refs.find((r) => r.provider === "slackcanvas" && r.keyHash)
    if (ref) return [hintFromRef(ref)]
    const id =
      idFrom(input, ["canvas_id", "canvasId", "canvas"], "slackcanvas") ??
      /"canvas_id"\s*:\s*"([A-Za-z0-9_-]+)"/.exec(text)?.[1] ??
      null
    return [id ? compactHint({ k: "slackcanvas", h: canvasHash(id) }) : { k: "slackcanvas" }]
  }
  if (kind === "jira") {
    const key = jiraKey(input, refs, output)
    return [key ? compactHint({ k: "jira", h: jiraHash(key) }) : { k: "jira" }]
  }
  if (kind === "confluence") {
    const ref = refs.find((r) => r.provider === "confluence" && r.keyHash)
    if (ref) return [hintFromRef(ref)]
    const id = idFrom(input, ["contentId", "content_id", "pageId", "page_id"], "confluence")
    return [id ? compactHint({ k: "confluence", h: confHash(id) }) : { k: "confluence" }]
  }
  return []
}

function approvalRow(ev: HarnessEvent, db?: Database): { event: string; command: string | null } | null {
  if (!db || ev.agentId) return null
  return q1<{ event: string; command: string | null }>(
    db,
    `select event, json_extract(data_json, '$.command') as command from journal
       where session_id = ? and time between ? and ?
         and (event in ('prompt', 'command.done', 'command.failed', 'command.skipped', 'command.declined', 'grant.offer', 'command.approved', 'elicit.declined', 'elicit.failed')
           or (event = 'tool.after' and json_extract(data_json, '$.tool') = ?))
       order by seq desc limit 1`,
    ev.session,
    ev.time - 60_000,
    ev.time + 60_000,
    ev.toolName ?? null,
  )
}

const RAN_LINE = /\bRan `([^`]+)`(?: as \S+)? \(exit (\d+)\)\./

function ranExit(out: string, command: string): number | null {
  const m = RAN_LINE.exec(out)
  if (!m) return null
  if (m[1] !== command && m[1] !== JSON.stringify(command).slice(1, -1)) return null
  return Number(m[2])
}

function approveRan(ev: HarnessEvent, command: string, db?: Database): boolean {
  const out = ev.output ?? ""
  if (out.trim()) return ranExit(out, command) === 0
  const row = approvalRow(ev, db)
  return row?.event === "command.done" && row.command === command.trim()
}

export const tracksOutward = (name: unknown): boolean =>
  name === "shell" || (typeof name === "string" && name.startsWith("mcp:"))

export function outwardHints(ev: HarnessEvent, db?: Database, createdPr?: (url: string) => void): OutwardHint[] {
  if (ev.event !== "tool.after" || ev.failed) return []
  const name = String(ev.toolName ?? "")
  const input = (ev.input ?? {}) as Record<string, unknown>
  try {
    if (name === "shell") {
      const command = strVal(input.command)
      return command ? shellHints(command, ev.output, createdPr) : []
    }
    if (!name.startsWith("mcp:")) return []
    const kind = mcpKind(name)
    if (kind === "approve") {
      const command = strVal(input.command)
      return command && approveRan(ev, command, db) ? shellHints(command, ev.output) : []
    }
    return kind ? mcpHints(kind, input, ev.output) : []
  } catch {
    return []
  }
}

// ---- real work evidence (stop-finish) ----

const REAL_WORK_TOOL_RE = /^(?:mcp:harness:)?(?:harness_apply|approve_command|verify)$/
const LEGACY_REAL_WORK_SHELL =
  /\bgit\s+(?:-C\s+\S+\s+)?(?:push|commit)\b|\bgh\s+pr\s+(?:create|merge)\b|harness_apply|\btofu\s+apply\b/
const PR_WORK_SUBS = ["create", "merge"]
const PR_CREATE_SUBS = ["create"]
const DATA_PROGS = new Set(
  "echo printf print logger cat grep egrep fgrep rg ag sed awk gawk mawk nawk head tail less more diff sort wc tr cut ls find file stat bat jq yq tee man tldr which type whereis read test [ [[ true false sleep".split(
    " ",
  ),
)
const progName = (c: string[]): string => (c[0] ?? "").split("/").pop() ?? ""

function ghPrCommand(args: string[], subs: string[]): boolean {
  const { args: ga } = splitGhGlobal(args)
  if (ga[0] !== "pr") return false
  const sub = parseGhArgs(ga).prSubcmd
  return !!sub && subs.includes(sub) && !ghPreview(ga, ghValueFlags(ga, sub))
}

function tofuApply(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "-help" || a === "--help" || a === "-h" || a === "-version" || a === "--version" || a === "-v")
      return false
    if (a === "-chdir") {
      i++
      continue
    }
    if (a.startsWith("-")) continue
    if (a !== "apply") return false
    for (let j = i + 1; j < args.length; j++) {
      const b = args[j]!
      if (b === "--") break
      if (b === "-help" || b === "--help" || b === "-h") return false
    }
    return true
  }
  return false
}

const REAL_WORK_RUNNERS = new Set(["git", "gh", "tofu", "harness_apply"])

function runnerRealWork(prog: string, args: string[], output: string | undefined): boolean {
  if (prog === "harness_apply") return true
  if (prog === "tofu") return tofuApply(args)
  if (prog === "gh") return ghPrCommand(args, PR_WORK_SUBS)
  if (prog !== "git") return false
  const g = gitBuild(args)
  if (g?.sub === "push") return pushEvidence(gitPushFlags(g.rest), output, []).work
  if (g?.sub === "commit") return commitWrites(g.rest)
  return false
}

function tokensRealWork(tokens: string[], output?: string): boolean {
  for (let i = 0; i < tokens.length; i++) {
    const prog = (tokens[i] ?? "").split("/").pop() ?? ""
    if (REAL_WORK_RUNNERS.has(prog) && runnerRealWork(prog, tokens.slice(i + 1), output)) return true
  }
  return false
}

// Same parsed commands and flag rules as stop-links, limited to real changes: commit, non-dry push,
// PR create/merge, tofu apply, and harness_apply. A failed or unknown parse keeps the old obligation.
export function shellRealWork(command: string, output?: string): boolean {
  let P
  try {
    P = parseActions(command)
  } catch {
    return LEGACY_REAL_WORK_SHELL.test(command)
  }
  try {
    const pushes = pushResults(P.commands, output, [])
    for (const c of P.commands) {
      const prog = progName(c)
      const push = pushes.get(c)
      if (push) {
        if (push.work) return true
        continue
      }
      if (REAL_WORK_RUNNERS.has(prog)) {
        if (runnerRealWork(prog, c.slice(1), output)) return true
      } else if (!DATA_PROGS.has(prog)) {
        if (tokensRealWork(c.slice(1), output)) return true
        if (P.opaque.length && prog.includes("$") && LEGACY_REAL_WORK_SHELL.test(c.join(" "))) return true
      }
    }
    // An opaque sibling must not reclassify examples or previews we parsed.
    return P.opaque.some((reason) => LEGACY_REAL_WORK_SHELL.test(reason))
  } catch {
    return LEGACY_REAL_WORK_SHELL.test(command)
  }
}

export function shellCreatesPr(command: string | string[]): boolean {
  try {
    const commands = typeof command === "string" ? parseActions(command).commands : [command]
    return commands.some((c) => progName(c) === "gh" && ghPrCommand(c.slice(1), PR_CREATE_SUBS))
  } catch {
    return false
  }
}

export const isRealWorkTool = (name: unknown): boolean => REAL_WORK_TOOL_RE.test(String(name ?? ""))

function blockedApprovalOutput(out: string): boolean {
  return (
    /\\?"needs_question\\?"\s*:\s*true\b/.test(out) ||
    /\\?"ok\\?"\s*:\s*false\b/.test(out) ||
    /\b(?:Nothing was run|Nothing was done|Alex said No)\b/i.test(out) ||
    /\b(?:waiting (?:for|on)|awaiting|pending)\s+(?:your\s+)?(?:approval|confirmation)\b/i.test(out) ||
    /\bapproval (?:is )?(?:pending|required|needed)\b/i.test(out) ||
    /\bDeclined\b/i.test(out) ||
    /\bfailed \(exit\s+[1-9]\d*\)/i.test(out) ||
    /\bRan `[^`]+`(?: as \S+)? \(exit [1-9]\d*\)\./i.test(out)
  )
}

function approveWork(ev: HarnessEvent, command: string, db?: Database): boolean {
  const out = ev.output ?? ""
  if (out.trim()) {
    const exit = ranExit(out, command)
    if (exit !== null) return exit === 0
    if (blockedApprovalOutput(out)) return false
  }
  const row = approvalRow(ev, db)
  if (row) {
    if (row.event === "command.done") return row.command !== null && row.command === command.trim()
    if (row.event !== "prompt" && row.event !== "tool.after") return false
  }
  return true
}

function applyWork(ev: HarnessEvent, db?: Database): boolean {
  const out = (ev.output ?? "").trim()
  if (out) return !blockedApprovalOutput(out)
  const row = approvalRow(ev, db)
  if (row && row.event !== "prompt" && row.event !== "tool.after" && row.event !== "command.done") return false
  return true
}

export function realWork(ev: HarnessEvent, db?: Database): boolean {
  if (ev.event !== "tool.after" || ev.failed) return false
  const name = String(ev.toolName ?? "")
  const input = (ev.input ?? {}) as Record<string, unknown>
  try {
    if (name === "shell") {
      const command = strVal(input.command)
      return command ? shellRealWork(command, ev.output) : false
    }
    if (!isRealWorkTool(name)) return false
    const tool = name.split(":").pop() ?? name
    if (tool === "verify") return true
    if (tool === "approve_command") {
      const command = strVal(input.command)
      return !!command && approveWork(ev, command, db)
    }
    return tool === "harness_apply" ? applyWork(ev, db) : false
  } catch {
    return name === "shell" ? LEGACY_REAL_WORK_SHELL.test(String(input.command ?? "")) : isRealWorkTool(name)
  }
}

// ---- stop-links check ----

const compareHead = (id: string): string => {
  const parts = id.includes("...") ? id.split("...") : id.includes("..") ? id.split("..") : [id]
  return parts[parts.length - 1] ?? ""
}

function shaPrefixMatches(h: OutwardHint, sha: string): boolean {
  const s = sha.toLowerCase()
  if (!/^[0-9a-f]{4,40}$/.test(s)) return false
  if (s.length === 7 && h.a === shaHash(s)) return true
  for (let n = 4; n <= s.length; n++) if (shaHash(s.slice(0, n)) === h.c) return true
  return false
}

function hintMatches(h: OutwardHint, ref: Ref): boolean {
  if (h.k === "push") {
    if (ref.provider !== "github" || !["pr", "commit", "tree", "compare"].includes(ref.kind)) return false
    if (h.r && ref.repoHash !== h.r) return false
    if (ref.kind === "tree" && h.b && ref.branchHash !== h.b) return false
    if (ref.kind === "commit" && h.c && !shaPrefixMatches(h, ref.id ?? "")) return false
    if (ref.kind === "compare" && (h.b || h.c)) {
      const head = compareHead(ref.id ?? "")
      const branchOk = !!h.b && !!head && branchHash(head) === h.b
      const shaOk = !!h.c && shaPrefixMatches(h, head)
      if (!branchOk && !shaOk) return false
    }
    return true
  }
  if (h.k === "gh") {
    if (ref.provider !== "github") return false
    if (h.r && ref.repoHash !== h.r) return false
    return h.h ? ref.keyHash === h.h : h.w ? ref.wildHash === h.w : true
  }
  if (h.k === "pr" || h.k === "issue" || h.k === "release") {
    if (ref.provider !== "github" || ref.kind !== h.k) return false
    if (h.h) return ref.keyHash === h.h
    if (h.w) return ref.wildHash === h.w
    if (h.r) return ref.repoHash === h.r
    return true
  }
  if (h.k === "jira" || h.k === "confluence" || h.k === "slackcanvas") {
    if (ref.provider !== h.k) return false
    return h.h ? ref.keyHash === h.h : !!ref.keyHash
  }
  if (h.k === "slack") {
    if (ref.provider !== "slack") return false
    if (h.h) return ref.keyHash === h.h
    if (h.w) return ref.wildHash === h.w
    return !!ref.wildHash
  }
  return false
}

const hintScore = (h: OutwardHint): number => (h.h ? 4 : h.w || (h.k === "push" && (h.r || h.b)) ? 3 : h.r ? 2 : 1)

const identityKey = (h: OutwardHint): string | null =>
  h.h
    ? `h:${h.k}:${h.h}`
    : h.w
      ? `w:${h.k}:${h.w}`
      : h.k === "push"
        ? h.r || h.b
          ? `p:${h.r ?? ""}:${h.b ?? ""}:${h.m ?? ""}`
          : null
        : h.b
          ? `s:${h.b}`
          : null

function parseHint(v: unknown): OutwardHint | null {
  if (!v || typeof v !== "object") return null
  const x = v as Record<string, unknown>
  if (typeof x.k !== "string" || !KINDS.has(x.k)) return null
  const o: OutwardHint = { k: x.k as Kind }
  for (const key of ["h", "w", "r", "b", "c", "a", "m"] as const) {
    const val = x[key]
    if (typeof val === "string" && val.length > 0 && val.length <= 64) o[key] = val
  }
  return o
}

const LABELS: Record<Kind, string> = {
  pr: "a PR",
  issue: "an issue",
  release: "a release",
  push: "a git push",
  jira: "a Jira issue",
  confluence: "a Confluence page",
  slack: "a Slack message",
  slackcanvas: "a Slack canvas",
  gh: "a GitHub change",
}

const linksMessage = (missing: OutwardHint[]): string =>
  missing.length
    ? `You made an outward change this turn (a push, a PR, a ticket, a page, a message) and your reply is missing a direct URL for: ${missing.map((h) => LABELS[h.k]).join(", ")}. Put the direct link to each change in the reply; for a local commit with no URL, say so.`
    : LINKS_MSG

const parseRow = (json: string): Record<string, any> | null => {
  try {
    return JSON.parse(json) as Record<string, any>
  } catch {
    return null
  }
}

export function linksCheck(env: Env, reply: string): { id: string; message: string } | null {
  const { db, ev, turn } = env
  // A blank OpenCode stop is an old or missing capture, not a reply; keep the obligation for the next readable stop.
  if (ev.tool === "opencode" && !reply.trim()) return null
  const agent = ev.agentId ?? null
  const turnStart =
    q1<{ s: number | null }>(
      db,
      "select min(seq) as s from journal where session_id = ? and turn = ?",
      ev.session,
      turn,
    )?.s ?? 0
  const rows = db
    .query(
      `select seq, data_json from journal where session_id = ? and event = 'tool.after' and data_json is not null and seq >= ? order by seq`,
    )
    .all(ev.session, turnStart) as { seq: number; data_json: string }[]
  const actions: { hint: OutwardHint; seq: number }[] = []
  const batches: { seq: number; names: Map<string, OutwardHint>; ids: Set<string> }[] = []
  const selectors = new Map<string, string>()
  const resolvedIds = new Map<string, string | null>()
  for (const r of rows) {
    const d = parseRow(r.data_json)
    if (!d || d.failed || (d.agent_id ?? null) !== agent) continue
    const groups = new Map<string, (typeof batches)[number]>()
    for (const value of Array.isArray(d.outward) ? d.outward : []) {
      const hint = parseHint(value)
      if (!hint) continue
      // A numeric edit without -R may print the repository on only one call.
      // Do not infer it from an unrelated explicit edit or conflicting results.
      if (hint.w && hint.h) {
        const prior = resolvedIds.get(hint.w)
        resolvedIds.set(hint.w, prior === undefined || prior === hint.h ? hint.h : null)
      }
      if (!hint.b || hint.k === "push") {
        actions.push({ hint, seq: r.seq })
        continue
      }
      const scope = `${hint.k}:${hint.r ?? ""}`
      const group = groups.get(scope) ?? { seq: r.seq, names: new Map(), ids: new Set<string>() }
      group.names.set(hint.b, hint)
      if (hint.h) group.ids.add(hint.h)
      groups.set(scope, group)
    }
    for (const group of groups.values()) {
      batches.push(group)
      if (group.names.size === 1 && group.ids.size === 1) selectors.set([...group.names.keys()][0]!, [...group.ids][0]!)
    }
  }
  // One shell call has one output stream. Reserve known branch mappings first,
  // then assign remaining IDs once per distinct name, not once per command.
  for (const { names, ids, seq } of batches) {
    for (const name of names.keys()) {
      const known = selectors.get(name)
      if (known) ids.delete(known)
    }
    for (const [name, hint] of names) {
      const h = selectors.get(name) ?? ids.values().next().value
      if (h) {
        selectors.set(name, h)
        ids.delete(h)
      }
      actions.push({ hint: { ...hint, h }, seq })
    }
    // Never discard a second returned ID for the same selector.
    const first = names.values().next().value!
    for (const h of ids) actions.push({ hint: { k: first.k, h }, seq })
  }
  const byId = new Map<string | number, { hint: OutwardHint; seq: number }>()
  for (const { hint, seq } of actions) {
    if (hint.w && !hint.h) hint.h = resolvedIds.get(hint.w) ?? undefined
    if (hint.b && !hint.h && hint.k !== "push") hint.h = selectors.get(hint.b)
    const key = identityKey(hint) ?? byId.size
    if ((byId.get(key)?.seq ?? -1) <= seq) byId.set(key, { hint, seq })
  }
  const targets = [...byId.values()]
  if (!targets.length) return null

  const priorReplies = db
    .query(
      `select seq, data_json from journal
        where session_id = ? and turn = ? and event in ('stop', 'stop.sendback')
          and data_json is not null and seq >= ? order by seq`,
    )
    .all(ev.session, turn, turnStart) as { seq: number; data_json: string }[]
  const replies: { seq: number; text: string }[] = []
  for (const p of priorReplies) {
    const d = parseRow(p.data_json)
    if (!d || (d.agent_id ?? null) !== agent) continue
    if (typeof d.reply === "string" && d.reply.trim()) replies.push({ seq: p.seq, text: d.reply })
  }
  if (reply.trim()) replies.push({ seq: Number.MAX_SAFE_INTEGER, text: reply })

  // Distinct URLs across stop and stop.sendback this turn; a repeated URL is one link.
  const pool: { ref: Ref; maxSeq: number }[] = []
  const poolByKey = new Map<string, number>()
  for (const r of replies) {
    for (const raw of extractUrls(r.text)) {
      const ref = parseUrl(raw)
      if (!ref) continue
      const id = ref.keyHash ?? ref.wildHash ?? ref.branchHash ?? ref.norm
      const existing = poolByKey.get(id)
      if (existing != null) pool[existing]!.maxSeq = Math.max(pool[existing]!.maxSeq, r.seq)
      else {
        poolByKey.set(id, pool.length)
        pool.push({ ref, maxSeq: r.seq })
      }
    }
  }

  const sorted = targets.sort((a, b) => hintScore(b.hint) - hintScore(a.hint))
  const allowed = sorted.map((t) => pool.flatMap((u, j) => (u.maxSeq > t.seq && hintMatches(t.hint, u.ref) ? [j] : [])))
  const chosen = allocate(allowed)
  const missing = sorted.filter((_, ti) => chosen[ti] === -1).map((t) => t.hint)
  return missing.length ? { id: "stop-links", message: linksMessage(missing) } : null
}

// Use the same one-to-one matching for tool results and visible links. Reassign
// a prior match only if it has another compatible URL.
function allocate(allowed: number[][]): number[] {
  const owner: number[] = []
  const chosen = allowed.map(() => -1)
  const assign = (ti: number, seen: Set<number>): boolean => {
    const free = allowed[ti]!.find((j) => owner[j] === undefined)
    if (free !== undefined) {
      owner[free] = ti
      chosen[ti] = free
      return true
    }
    for (const j of allowed[ti]!) {
      if (seen.has(j)) continue
      seen.add(j)
      if (assign(owner[j]!, seen)) {
        owner[j] = ti
        chosen[ti] = j
        return true
      }
    }
    return false
  }
  for (let ti = 0; ti < allowed.length; ti++) assign(ti, new Set())
  return chosen
}
