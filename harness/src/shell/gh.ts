// Pure in-process parser and classifier for `gh` and `gh api` command argv.
// Shared by shell/rules.ts, worktree/command.ts, and worktree/deploy-auto.ts.

export const REPO_RE = /^[\w.-]+\/[\w.-]+$/
const HOST_RE = /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*$/

export const PROTECTED_BRANCHES = new Set(["main", "master", "head"])
const BAD_REF_CHAR = /[\x00-\x1f\x7f ~^:?*\[\\]/

export const GH_API_WRITE_METHODS = new Set(["POST", "PUT", "PATCH"])
export const GH_API_WRITE_FLAGS = new Set(["-f", "-F", "--field", "--raw-field", "--input"])
export const GH_API_VALUE_SHORTS = new Set(["X", "H", "f", "F", "q", "t", "p", "R"])
export const GH_API_VALUE_LONGS = new Set([
  "--method",
  "--header",
  "--raw-field",
  "--field",
  "--input",
  "--jq",
  "--template",
  "--hostname",
  "--cache",
  "--preview",
  "--repo",
])
export const GH_API_VAL_FLAGS = new Set([
  "-R",
  "--repo",
  "-X",
  "--method",
  "-f",
  "-F",
  "-H",
  "-q",
  "-t",
  "-p",
  "--field",
  "--raw-field",
  "--header",
  "--jq",
  "--template",
  "--preview",
  "--hostname",
  "--cache",
  "--input",
])
export const GH_API_SAFE_VAL_FLAGS = new Set([
  "-H",
  "--header",
  "-q",
  "--jq",
  "-t",
  "--template",
  "-p",
  "--preview",
  "--hostname",
  "--cache",
  "-R",
  "--repo",
])
export const GH_API_SAFE_BOOL_FLAGS = new Set([
  "-i",
  "--include",
  "--silent",
  "--verbose",
  "--paginate",
  "--slurp",
  "--allow-escape-sequences",
  "-h",
  "--help",
])
export const GH_API_SHORT_X_CLUSTER = /^-[a-eg-pr-zA-EG-QS-WYZ]+X(.*)$/

export const ALLOWED_DEPLOY_FIELDS = new Set(["state", "comment", "environment_ids[]"])

export const GH_PR_MERGE_VAL_FLAGS = new Set([
  "-b",
  "--body",
  "-F",
  "--body-file",
  "-t",
  "--subject",
  "-R",
  "--repo",
  "--match-head-commit",
  "--author-email",
])
export const GH_PR_REVIEW_VAL_FLAGS = new Set(["-b", "--body", "-F", "--body-file", "-R", "--repo"])

export interface FlagSpec {
  valueLong: Set<string>
  valueShort: Set<string>
  boolCanon: Record<string, string>
}

export const PR_MERGE_SPEC: FlagSpec = {
  valueLong: new Set(["--repo", "--body", "--body-file", "--subject", "--match-head-commit", "--author-email"]),
  valueShort: new Set(["R", "b", "F", "t", "A"]),
  boolCanon: {
    "--merge": "--merge",
    "-m": "--merge",
    "--squash": "--squash",
    "-s": "--squash",
    "--rebase": "--rebase",
    "-r": "--rebase",
    "--admin": "--admin",
    "--auto": "--auto",
    "--delete-branch": "--delete-branch",
    "-d": "--delete-branch",
  },
}

export const PR_REVIEW_SPEC: FlagSpec = {
  valueLong: new Set(["--repo", "--body", "--body-file"]),
  valueShort: new Set(["R", "b", "F"]),
  boolCanon: {
    "--approve": "--approve",
    "-a": "--approve",
  },
}

// Endpoint patterns shared by shell rules and approve_command.
export const MERGE_URL = /\/pulls?\/[^/\s]+\/merge(?![\w-])|\/repos\/[^/\s]+\/[^/\s]+\/merges(?![\w-])/
export const PENDING_DEPLOY_URL = /(?:^|\/)pending_deployments(?![\w-])/
export const REVIEW_URL = /\/pulls?\/[^/\s"'\x60]+\/reviews(?![\w-])/
export const PENDING_DEPLOY_RE =
  /^(?:https?:\/\/[^/\s]+\/)?\/?repos\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)\/pending_deployments(?:[?#].*)?$/
export const REJECT_DEPLOY_PATH =
  /^(?:https?:\/\/[^/\s]+\/)?\/?repos\/(?:[\w.-]+|:[a-z]+|\{(?:owner|repo)\})\/(?:[\w.-]+|:[a-z]+|\{(?:owner|repo)\})\/actions\/runs\/\d+\/pending_deployments$/
export const REST_PR_MERGE_RE =
  /^(?:https?:\/\/[^/\s]+\/)?\/?repos\/([\w.-]+\/[\w.-]+)\/pulls?\/(\d+)\/merge(?:[?#].*)?$/
export const REST_REPO_MERGE_RE = /^(?:https?:\/\/[^/\s]+\/)?\/?repos\/([\w.-]+\/[\w.-]+)\/merges(?:[?#].*)?$/
export const REST_PR_REVIEW_RE =
  /^(?:https?:\/\/[^/\s]+\/)?\/?repos\/([\w.-]+\/[\w.-]+)\/pulls?\/(\d+)\/reviews(?:[?#].*)?$/
export const REMOTE_HEAD_REF_RE = /^\/?repos\/([\w.-]+\/[\w.-]+)\/git\/refs\/heads\/(.+)$/
export const GRAPHQL_PATH_RE = /^(?:https?:\/\/[^/\s]+\/)?\/?graphql(?:[?#].*)?$/

const GH_SEG = String.raw`(?:[\w.-]+|:[a-zA-Z_]\w*|\{(?:owner|repo|)\})`
const GH_DEL_REPO = new RegExp(`^repos/${GH_SEG}/${GH_SEG}$`, "i")
const GH_DEL_REPO_ID = /^repositories\/[^/]+(?:\/.*)?$/i
const GH_DEL_REF = new RegExp(`^repos/${GH_SEG}/${GH_SEG}/git/refs/.+`, "i")
const GH_DEL_PROTECTION = new RegExp(`^repos/${GH_SEG}/${GH_SEG}/branches/.+/protection(?:/.*)?$`, "i")
const GH_DEL_RULESET = new RegExp(
  `^(?:repos/${GH_SEG}/${GH_SEG}|orgs/${GH_SEG}|enterprises/${GH_SEG})/rulesets/[^/]+$`,
  "i",
)
const GH_DEL_ENV = new RegExp(`^repos/${GH_SEG}/${GH_SEG}/environments/[^/]+(?:/.*)?$`, "i")
const GH_DEL_ORG = new RegExp(`^orgs/${GH_SEG}$`, "i")

export interface ParsedGhArgs {
  repo: string | null
  prSubcmd: string | null
  prTarget: string | null
  flags: Set<string>
}

export interface ParsedGhApiField {
  key: string
  value: string
  typed: boolean
  raw: string
}

export interface ParsedGhApi {
  method: string | null
  effectiveMethod: string
  hasBody: boolean
  hasInput: boolean
  inputFiles: string[]
  hasAtFile: boolean
  atFiles: string[]
  fields: ParsedGhApiField[]
  path: string | null
  repo: string | null
}

export interface DeployApprovalInfo {
  repo: string
  runId: string
  environmentIds: string[]
  path: string
}

export interface RemoteBranchDeleteInfo {
  repo: string
  branch: string
  argsAllowed: boolean
}

export type GhAction =
  | {
      kind: "pr_merge"
      via: "cli" | "rest_pr" | "rest_repo"
      repo: string | null
      target: string | null
      flags: Set<string>
      strictArgs: boolean
    }
  | {
      kind: "pr_approve_review"
      via: "cli" | "rest"
      repo: string | null
      target: string | null
      flags: Set<string>
      strictArgs: boolean
    }
  | {
      kind: "pending_deploy_approve"
      repo: string
      runId: string
      environmentIds: string[]
      path: string
      flags: Set<string>
      strictArgs: boolean
    }
  | {
      kind: "pending_deploy_reject"
      repo: string | null
      runId: string | null
      environmentIds: string[]
      path: string
      flags: Set<string>
      strictArgs: boolean
    }
  | {
      kind: "remote_branch_delete"
      repo: string
      branch: string
      flags: Set<string>
      strictArgs: boolean
    }
  | {
      kind: "dangerous_delete"
      what: string
      repo: string | null
      target: string | null
      flags: Set<string>
      strictArgs: boolean
    }
  | {
      kind: "read_or_other"
      repo: string | null
      target: string | null
      flags: Set<string>
      strictArgs: boolean
    }

export function normalizeRepo(raw: string | undefined): string | null {
  if (!raw) return null
  if (REPO_RE.test(raw)) return raw
  const slash = raw.indexOf("/")
  if (slash > 0 && HOST_RE.test(raw.slice(0, slash))) {
    const rest = raw.slice(slash + 1)
    if (REPO_RE.test(rest)) return rest
  }
  return null
}

export function validateBranchName(name: string | undefined): string | null {
  if (!name) return "missing branch name"
  if (name.startsWith("-")) return `branch name must not start with '-': ${name}`
  if (PROTECTED_BRANCHES.has(name.toLowerCase())) return `refusing to delete protected branch: ${name}`
  if (name === "@" || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) {
    return `invalid branch name: ${name}`
  }
  if (name.includes("..") || name.includes("//") || name.includes("@{") || BAD_REF_CHAR.test(name)) {
    return `invalid branch name: ${name}`
  }
  for (const part of name.split("/")) {
    if (!part || part.startsWith(".") || part.endsWith(".lock")) {
      return `invalid branch name: ${name}`
    }
  }
  return null
}

export function parseBoolFlag(raw: string): boolean | null {
  const v = raw.toLowerCase()
  if (v === "true" || v === "1" || v === "t") return true
  if (v === "false" || v === "0" || v === "f") return false
  return null
}

export function matchRepoArg(args: string[], i: number): { nextIdx: number; repo: string | null } | null {
  const a = args[i]!
  if (a === "-R" || a === "--repo") return { nextIdx: i + 1, repo: normalizeRepo(args[i + 1]) }
  if (a.startsWith("--repo=")) return { nextIdx: i, repo: normalizeRepo(a.slice("--repo=".length)) }
  if (a.startsWith("-R=")) return { nextIdx: i, repo: normalizeRepo(a.slice("-R=".length)) }
  if (a.length > 2 && a.startsWith("-R")) return { nextIdx: i, repo: normalizeRepo(a.slice(2)) }
  return null
}

export function scanRepo(
  args: string[],
  start: number,
  initial: string | null,
  skipValueFlags?: ReadonlySet<string>,
): string | null {
  let repo = initial
  for (let i = start; i < args.length; i++) {
    const a = args[i]!
    if (a === "--") break
    const m = matchRepoArg(args, i)
    if (m) {
      repo = m.repo
      i = m.nextIdx
    } else if (skipValueFlags && a.startsWith("-") && !a.includes("=") && skipValueFlags.has(a)) {
      i++
    }
  }
  return repo
}

export function firstPositional(args: string[], start: number, valueFlags: ReadonlySet<string>): string | null {
  let afterDoubleDash = false
  for (let i = start; i < args.length; i++) {
    const a = args[i]!
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && a.startsWith("-")) {
      if (!a.includes("=") && valueFlags.has(a)) i++
      continue
    }
    return a
  }
  return null
}

export function hasHelpFlag(args: string[], valFlags: ReadonlySet<string>): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--") break
    if (valFlags.has(a)) {
      i++
      continue
    }
    if (a === "--help" || a === "-h") return true
  }
  return false
}

// True when a gh boolean flag is set (`--long`, `--long=true`, or `short` inside a short cluster), skipping values of valFlags.
export function ghBoolFlag(args: string[], long: string, short: string | null, valFlags: ReadonlySet<string>): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--") break
    if (valFlags.has(a)) {
      i++
      continue
    }
    if (a === long || a === `${long}=true`) return true
    if (short && /^-[A-Za-z]+$/.test(a) && !a.startsWith("--") && a.includes(short)) return true
  }
  return false
}

export function prReviewApproves(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--") break
    if (GH_PR_REVIEW_VAL_FLAGS.has(a)) {
      i++
      continue
    }
    if (a === "--approve" || a === "--approve=true" || /^-[A-Za-z]*a[A-Za-z]*$/.test(a)) return true
  }
  return false
}

export function normalizeGhApiPath(rawPath: string): string {
  return rawPath
    .split(/[?#]/)[0]!
    .replace(/^https?:\/\/[^/\s]+(?:\/api\/v3)?\//i, "")
    .replace(/^\/+/, "")
    .replace(/^api\/v3\//i, "")
    .replace(/\/+$/, "")
}

export function isGithubGraphqlPath(rawPath: string): boolean {
  const norm = normalizeGhApiPath(rawPath).toLowerCase()
  return norm === "graphql" || norm === "api/graphql"
}

export function dangerousGithubPathWhat(rawPath: string): string | null {
  let noQuery = rawPath.split(/[?#]/)[0]!
  if (noQuery.includes("%")) {
    try {
      noQuery = decodeURIComponent(noQuery).split(/[?#]/)[0]!
    } catch {
      return "a GitHub resource"
    }
  }
  const noLead = noQuery.replace(/^\//, "")
  if (noLead.startsWith("/") || noLead.includes("//") || /(?:^|\/)\.\.?(?:\/|$)/.test(noLead)) {
    return "a GitHub resource"
  }
  const clean = noLead.replace(/^api\/v3\//i, "").replace(/\/+$/, "")
  const withoutAllowedBraces = clean.replace(/\{(?:owner|repo|)\}/g, "")
  if (
    withoutAllowedBraces.includes("{") ||
    withoutAllowedBraces.includes("}") ||
    withoutAllowedBraces.includes("[") ||
    withoutAllowedBraces.includes("]")
  ) {
    return "a GitHub resource"
  }
  if (
    clean === "{}" ||
    /^repos\/[^/]+\/[^/]+\/\{\}(?:\/|$)/i.test(clean) ||
    /^orgs\/[^/]+\/\{\}(?:\/|$)/i.test(clean) ||
    /^enterprises\/[^/]+\/\{\}(?:\/|$)/i.test(clean)
  ) {
    return "a GitHub resource"
  }
  if (GH_DEL_REPO_ID.test(clean)) return "a repository"
  if (GH_DEL_REPO.test(clean)) return "a repository"
  if (GH_DEL_REF.test(clean)) return "a git ref"
  if (GH_DEL_PROTECTION.test(clean)) return "branch protection"
  if (GH_DEL_RULESET.test(clean)) return "a ruleset"
  if (GH_DEL_ENV.test(clean)) return "an environment"
  if (GH_DEL_ORG.test(clean)) return "an organization"
  return null
}

function repoFromApiPath(apiPath: string | null): string | null {
  if (!apiPath) return null
  const m = /^(?:https?:\/\/[^/\s]+\/)?\/?repos\/([\w.-]+\/[\w.-]+)(?:[/?#]|$)/.exec(apiPath)
  return m ? normalizeRepo(m[1]) : null
}

export function parseGhArgs(args: string[]): ParsedGhArgs {
  const flags = new Set<string>()
  if (args[0] !== "pr") {
    let repo = scanRepo(args, 1, null, args[0] === "api" ? GH_API_VAL_FLAGS : undefined)
    if (!repo && args[0] === "api") {
      // `gh api repos/<owner>/<repo>/...` has no -R: take the repo from the endpoint so
      // runGhForRepo picks that repo's account, not whichever gh account is active.
      repo = repoFromApiPath(firstPositional(args, 1, GH_API_VAL_FLAGS))
    }
    return { repo, prSubcmd: null, prTarget: null, flags }
  }

  let repo: string | null = null
  let prSubcmd: string | null = null
  let i = 1
  for (; i < args.length; i++) {
    const a = args[i]!
    if (a === "--") break
    const m = matchRepoArg(args, i)
    if (m) {
      repo = m.repo
      i = m.nextIdx
      continue
    }
    if (a === "-h" || a === "--help" || a.startsWith("--help=") || a.startsWith("-h=")) continue
    if (a.startsWith("-")) {
      if (/^-h+R/.test(a)) {
        const rest = a.slice(a.indexOf("R") + 1)
        repo = normalizeRepo(rest.startsWith("=") ? rest.slice(1) : rest || args[++i])
        continue
      }
      break
    }
    prSubcmd = a
    i++
    break
  }

  const spec = prSubcmd === "merge" ? PR_MERGE_SPEC : prSubcmd === "review" ? PR_REVIEW_SPEC : null
  if (!spec) {
    return { repo: scanRepo(args, i, repo), prSubcmd, prTarget: null, flags }
  }

  let prTarget: string | null = null
  let afterDoubleDash = false
  for (; i < args.length; i++) {
    const a = args[i]!
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true
      continue
    }
    if (afterDoubleDash || !a.startsWith("-") || a === "-") {
      if (prTarget === null) prTarget = a
      continue
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=")
      const name = eq === -1 ? a : a.slice(0, eq)
      const hasEq = eq !== -1
      const val = hasEq ? a.slice(eq + 1) : undefined
      if (name === "--repo") {
        repo = normalizeRepo(hasEq ? val : args[++i])
      } else if (spec.valueLong.has(name)) {
        if (!hasEq) i++
      } else {
        const canon = spec.boolCanon[name]
        if (canon) {
          const b = hasEq ? parseBoolFlag(val!) : true
          if (b === true) flags.add(canon)
          else if (b === false) flags.delete(canon)
        }
      }
      continue
    }
    const s = a.slice(1)
    for (let j = 0; j < s.length; j++) {
      const ch = s[j]!
      if (spec.valueShort.has(ch)) {
        const rest = s.slice(j + 1)
        const val = rest.length > 0 ? (rest.startsWith("=") ? rest.slice(1) : rest) : args[++i]
        if (ch === "R") repo = normalizeRepo(val)
        break
      }
      const canon = spec.boolCanon[`-${ch}`]
      const hasEq = s[j + 1] === "="
      if (canon) {
        const b = hasEq ? parseBoolFlag(s.slice(j + 2)) : true
        if (b === true) flags.add(canon)
        else if (b === false) flags.delete(canon)
      }
      if (hasEq) break
    }
  }
  return { repo, prSubcmd, prTarget, flags }
}

// Parse `gh api` argv (with leading `gh` already stripped; tolerates pre-subcommand flags before `api`).
export function parseGhApiArgs(args: string[]): ParsedGhApi {
  let method: string | null = null
  let hasBody = false
  let hasInput = false
  const inputFiles: string[] = []
  let hasAtFile = false
  const atFiles: string[] = []
  const fields: ParsedGhApiField[] = []
  let path: string | null = null
  let repo: string | null = null

  const addField = (kv: string | undefined, typed: boolean) => {
    hasBody = true
    if (kv === undefined) return
    const eq = kv.indexOf("=")
    if (eq > 0) {
      const key = kv.slice(0, eq)
      const value = kv.slice(eq + 1)
      fields.push({ key, value, typed, raw: kv })
      if (typed && value.startsWith("@")) {
        hasAtFile = true
        atFiles.push(value.slice(1))
      }
    } else {
      fields.push({ key: kv, value: "", typed, raw: kv })
    }
  }

  let sawApi = false
  let afterDoubleDash = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true
      continue
    }
    if (afterDoubleDash || !a.startsWith("-") || a === "-") {
      if (!sawApi && a === "api") {
        sawApi = true
        continue
      }
      if (path === null) path = a
      continue
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=")
      const name = eq === -1 ? a : a.slice(0, eq)
      const hasEq = eq !== -1
      const val = hasEq ? a.slice(eq + 1) : GH_API_VALUE_LONGS.has(name) ? args[++i] : undefined
      if (name === "--method") {
        if (val !== undefined && val !== "") method = val.toUpperCase()
      } else if (name === "--repo") {
        repo = normalizeRepo(val)
      } else if (name === "--raw-field") {
        addField(val, false)
      } else if (name === "--field") {
        addField(val, true)
      } else if (name === "--input") {
        hasInput = true
        hasBody = true
        inputFiles.push(val ?? "")
      }
      continue
    }
    // Combined short flags before -X (e.g. `gh api -iX DELETE`, `-pX DELETE`, `-sX DELETE`, `-iXDELETE`).
    const bundle = GH_API_SHORT_X_CLUSTER.exec(a)
    if (bundle) {
      const rest = bundle[1]!
      if (rest.length > 0) {
        method = (rest.startsWith("=") ? rest.slice(1) : rest).toUpperCase()
      } else if (args[i + 1] !== undefined) {
        method = args[++i]!.toUpperCase()
      }
      continue
    }
    const s = a.slice(1)
    for (let j = 0; j < s.length; j++) {
      const ch = s[j]!
      if (GH_API_VALUE_SHORTS.has(ch)) {
        const rest = s.slice(j + 1)
        const val = rest.length > 0 ? (rest.startsWith("=") ? rest.slice(1) : rest) : args[++i]
        if (ch === "X") {
          if (val !== undefined && val !== "") method = val.toUpperCase()
        } else if (ch === "R") {
          repo = normalizeRepo(val)
        } else if (ch === "f") {
          addField(val, false)
        } else if (ch === "F") {
          addField(val, true)
        }
        break
      }
      if (s[j + 1] === "=") break
    }
  }

  const effectiveMethod = method ?? (hasBody || hasInput ? "POST" : "GET")
  if (!repo) repo = repoFromApiPath(path)
  return { method, effectiveMethod, hasBody, hasInput, inputFiles, hasAtFile, atFiles, fields, path, repo }
}

// Last explicit HTTP method set on `gh api` (upper case), or null when none.
export function ghApiMethod(args: string[]): string | null {
  return parseGhApiArgs(args).method
}

// Extract the endpoint path positional from `gh api` args.
export function ghApiPath(args: string[]): string {
  return parseGhApiArgs(args).path ?? ""
}

// `gh api` writes when given POST/PUT/PATCH or any field/input flag (gh switches to POST automatically).
export function ghApiWrites(args: string[]): boolean {
  const api = parseGhApiArgs(args)
  return GH_API_WRITE_METHODS.has(api.effectiveMethod) || api.hasBody || api.hasInput
}

// Values supplied to `gh api --input <val>` or `--input=<val>`.
export function ghApiInputValues(args: string[]): string[] {
  return parseGhApiArgs(args).inputFiles
}

// Raw `k=v` strings supplied to `gh api -f/-F/--field/--raw-field`.
export function ghApiFieldValues(args: string[]): string[] {
  return parseGhApiArgs(args).fields.map((f) => f.raw)
}

// True only when `gh api` POSTs to repos/<o>/<r>/actions/runs/<id>/pending_deployments with an unambiguous literal
// `state=rejected` and no `--input`, duplicate `state`, variable/file state, or unknown flags. Fail closed when unsure.
export function ghApiPendingDeployRejected(args: string[], apiPath?: string): boolean {
  const resolvedPath = apiPath ?? ghApiPath(args)
  if (!REJECT_DEPLOY_PATH.test(resolvedPath) || resolvedPath.includes("..")) return false
  let stateCount = 0
  let pathCount = 0
  let method: string | null = null
  let sawApi = false

  const checkField = (kv: string): boolean => {
    const eq = kv.indexOf("=")
    if (eq <= 0) return false
    const key = kv.slice(0, eq)
    const val = kv.slice(eq + 1)
    if (/[$`]/.test(key)) return false
    if (/^state(?:$|\[)/i.test(key)) {
      if (key !== "state" || val !== "rejected") return false
      stateCount++
      if (stateCount > 1) return false
    }
    return true
  }

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (!sawApi && a === "api") {
      sawApi = true
      continue
    }
    if (a === "--") return false
    if (a === "--input" || a.startsWith("--input=")) return false
    if (a === "-X" || a === "--method") {
      const m = args[++i]
      if (!m || m.toUpperCase() !== "POST") return false
      method = "POST"
      continue
    }
    const mm = /^(?:--method=|-X=?)(.+)$/.exec(a)
    if (mm) {
      if (mm[1]!.toUpperCase() !== "POST") return false
      method = "POST"
      continue
    }
    if (a === "-f" || a === "-F" || a === "--raw-field" || a === "--field") {
      const kv = args[++i]
      if (kv === undefined || !checkField(kv)) return false
      continue
    }
    const fm = /^(?:--raw-field=|--field=|-[fF]=?)(.+)$/.exec(a)
    if (fm) {
      if (!checkField(fm[1]!)) return false
      continue
    }
    if (GH_API_SAFE_VAL_FLAGS.has(a)) {
      if (++i >= args.length) return false
      continue
    }
    if (/^--(?:header|jq|template|preview|hostname|cache|repo)=/.test(a) || /^-[HqtpR]./.test(a)) continue
    if (
      GH_API_SAFE_BOOL_FLAGS.has(a) ||
      /^--(?:include|silent|verbose|paginate|slurp|allow-escape-sequences|help)=(?:true|false)$/.test(a)
    )
      continue
    if (a.startsWith("-")) return false
    if (a !== resolvedPath || ++pathCount > 1) return false
  }
  return sawApi && (method === null || method === "POST") && pathCount === 1 && stateCount === 1
}

// Strict argv allowlist for auto-approving a pending deployment (`deploy-auto`).
export function isAllowedDeployArgs(args: string[], repo: string, runId: string): boolean {
  if (args[0] !== "api") return false
  const expectedPath = `repos/${repo}/actions/runs/${runId}/pending_deployments`
  const expectedSlashPath = `/${expectedPath}`
  let seenPath = false
  let seenMethod = false
  let stateCount = 0
  let stateVal: string | null = null

  const checkField = (kv: string | undefined): boolean => {
    if (!kv) return false
    const eq = kv.indexOf("=")
    if (eq <= 0) return false
    const key = kv.slice(0, eq)
    const val = kv.slice(eq + 1)
    if (!ALLOWED_DEPLOY_FIELDS.has(key)) return false
    if (val.startsWith("@")) return false
    if (key === "state") {
      stateCount++
      stateVal = val
    }
    return true
  }

  for (let i = 1; i < args.length; i++) {
    const a = args[i]!
    if (a === "-X" || a === "--method") {
      if (seenMethod) return false
      const val = args[++i]
      if (!val || val.toUpperCase() !== "POST") return false
      seenMethod = true
      continue
    }
    if (a.startsWith("--method=") || a.startsWith("-X=")) {
      if (seenMethod) return false
      const val = a.slice(a.indexOf("=") + 1)
      if (!val || val.toUpperCase() !== "POST") return false
      seenMethod = true
      continue
    }
    if (a === "-f" || a === "-F" || a === "--raw-field" || a === "--field") {
      if (!checkField(args[++i])) return false
      continue
    }
    if (a.startsWith("--raw-field=") || a.startsWith("--field=") || a.startsWith("-f=") || a.startsWith("-F=")) {
      if (!checkField(a.slice(a.indexOf("=") + 1))) return false
      continue
    }
    if (!a.startsWith("-")) {
      if (seenPath) return false
      if (a !== expectedPath && a !== expectedSlashPath) return false
      seenPath = true
      continue
    }
    return false
  }

  return seenPath && stateCount === 1 && stateVal === "approved"
}

export function parseDeployApproval(args: string[]): DeployApprovalInfo | null {
  const api = parseGhApiArgs(args)
  if (!GH_API_WRITE_METHODS.has(api.effectiveMethod)) return null
  const m = PENDING_DEPLOY_RE.exec(api.path ?? "")
  if (!m) return null
  const stateVals: string[] = []
  const environmentIds: string[] = []
  for (const f of api.fields) {
    if (/^state(?:$|\[)/i.test(f.key)) stateVals.push(f.value.toLowerCase())
    else if (f.key === "environment_ids[]" && f.value.trim()) environmentIds.push(f.value.trim())
  }
  // Only skip the deploy gate for an unambiguous literal rejection with no opaque file payloads.
  if (stateVals.length === 1 && stateVals[0] === "rejected" && !api.hasInput && !api.hasAtFile) return null
  return { repo: m[1]!, runId: m[2]!, environmentIds, path: api.path! }
}

export function parseRemoteBranchDelete(args: string[]): RemoteBranchDeleteInfo | null {
  if (args[0] !== "api") return null
  const api = parseGhApiArgs(args)
  if (api.effectiveMethod !== "DELETE" || !api.path) return null
  const m = REMOTE_HEAD_REF_RE.exec(api.path)
  if (!m) return null
  const repo = m[1]!
  const branch = m[2]!

  let methodCount = 0
  let pathCount = 0
  let strict = true
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!
    if (a === "-X" || a === "--method") {
      const v = args[++i]
      if (!v || v.toUpperCase() !== "DELETE") {
        strict = false
        break
      }
      methodCount++
    } else if (/^(?:--method=|-X=?)delete$/i.test(a)) {
      methodCount++
    } else if (a === api.path) {
      pathCount++
    } else {
      strict = false
      break
    }
  }

  const branchSyntaxOk =
    !branch.includes("%") &&
    !branch.includes("?") &&
    !branch.includes("#") &&
    !branch.includes("$") &&
    !branch.includes("`") &&
    (PROTECTED_BRANCHES.has(branch.toLowerCase()) || validateBranchName(branch) === null)

  const argsAllowed = strict && methodCount === 1 && pathCount === 1 && REPO_RE.test(repo) && branchSyntaxOk
  return { repo, branch, argsAllowed }
}

// Classify a `gh` command (leading `gh` stripped) into a normalized action with repo, target/runId, flags, and strict-args status.
export function classifyGhCommand(args: string[]): GhAction {
  const parsed = parseGhArgs(args)
  const repoFlags = new Set(["-R", "--repo"])

  if (args[0] === "pr") {
    if (parsed.prSubcmd === "merge" && !hasHelpFlag(args, GH_PR_MERGE_VAL_FLAGS)) {
      return {
        kind: "pr_merge",
        via: "cli",
        repo: parsed.repo,
        target: parsed.prTarget,
        flags: parsed.flags,
        strictArgs: true,
      }
    }
    if (parsed.prSubcmd === "review" && prReviewApproves(args)) {
      return {
        kind: "pr_approve_review",
        via: "cli",
        repo: parsed.repo,
        target: parsed.prTarget,
        flags: parsed.flags,
        strictArgs: true,
      }
    }
    if (
      parsed.prSubcmd === "close" &&
      ghBoolFlag(args, "--delete-branch", "d", new Set(["-c", "--comment", "-R", "--repo"]))
    ) {
      return {
        kind: "dangerous_delete",
        what: "a branch (gh pr close --delete-branch)",
        repo: parsed.repo,
        target: parsed.prTarget,
        flags: parsed.flags,
        strictArgs: false,
      }
    }
    return { kind: "read_or_other", repo: parsed.repo, target: parsed.prTarget, flags: parsed.flags, strictArgs: true }
  }

  if (args[0] === "repo" && args[1] === "delete" && !hasHelpFlag(args, repoFlags)) {
    return {
      kind: "dangerous_delete",
      what: "a repository",
      repo: parsed.repo,
      target: args[2] ?? null,
      flags: parsed.flags,
      strictArgs: false,
    }
  }
  if (args[0] === "release" && args[1] === "delete" && ghBoolFlag(args, "--cleanup-tag", null, repoFlags)) {
    return {
      kind: "dangerous_delete",
      what: "a git tag (gh release delete --cleanup-tag)",
      repo: parsed.repo,
      target: args[2] ?? null,
      flags: parsed.flags,
      strictArgs: false,
    }
  }

  if (args[0] === "api") {
    const api = parseGhApiArgs(args)
    const apiPath = api.path ?? ""
    if (PENDING_DEPLOY_URL.test(apiPath) && ghApiWrites(args)) {
      const m = PENDING_DEPLOY_RE.exec(apiPath)
      const environmentIds = api.fields
        .filter((f) => f.key === "environment_ids[]" && f.value.trim())
        .map((f) => f.value.trim())
      if (ghApiPendingDeployRejected(args, apiPath)) {
        return {
          kind: "pending_deploy_reject",
          repo: m ? m[1]! : api.repo,
          runId: m ? m[2]! : null,
          environmentIds,
          path: apiPath,
          flags: parsed.flags,
          strictArgs: true,
        }
      }
      if (m) {
        return {
          kind: "pending_deploy_approve",
          repo: m[1]!,
          runId: m[2]!,
          environmentIds,
          path: apiPath,
          flags: parsed.flags,
          strictArgs: isAllowedDeployArgs(args, m[1]!, m[2]!),
        }
      }
    }

    if (GH_API_WRITE_METHODS.has(api.effectiveMethod) && apiPath) {
      const prMerge = REST_PR_MERGE_RE.exec(apiPath)
      if (prMerge) {
        return {
          kind: "pr_merge",
          via: "rest_pr",
          repo: prMerge[1]!,
          target: prMerge[2]!,
          flags: parsed.flags,
          strictArgs: !api.hasInput && !api.hasAtFile,
        }
      }
      const repoMerge = REST_REPO_MERGE_RE.exec(apiPath)
      if (repoMerge) {
        return {
          kind: "pr_merge",
          via: "rest_repo",
          repo: repoMerge[1]!,
          target: null,
          flags: parsed.flags,
          strictArgs: false,
        }
      }
      const prReview = REST_PR_REVIEW_RE.exec(apiPath)
      if (prReview) {
        return {
          kind: "pr_approve_review",
          via: "rest",
          repo: prReview[1]!,
          target: prReview[2]!,
          flags: parsed.flags,
          strictArgs: !api.hasInput && !api.hasAtFile,
        }
      }
    }

    const remoteDel = parseRemoteBranchDelete(args)
    if (remoteDel) {
      return {
        kind: "remote_branch_delete",
        repo: remoteDel.repo,
        branch: remoteDel.branch,
        flags: parsed.flags,
        strictArgs: remoteDel.argsAllowed,
      }
    }

    if (api.method !== null && (api.method === "DELETE" || /[$`]/.test(api.method))) {
      if (!apiPath || /[$`]/.test(apiPath)) {
        return {
          kind: "dangerous_delete",
          what: "a GitHub resource",
          repo: api.repo,
          target: apiPath || null,
          flags: parsed.flags,
          strictArgs: false,
        }
      }
      const stripped = apiPath.replace(/^https?:\/\/[^/\s]+(?:\/api\/v3)?\//i, "")
      const what = dangerousGithubPathWhat(stripped)
      if (what) {
        return {
          kind: "dangerous_delete",
          what,
          repo: api.repo,
          target: apiPath,
          flags: parsed.flags,
          strictArgs: false,
        }
      }
    }

    return { kind: "read_or_other", repo: api.repo, target: apiPath || null, flags: parsed.flags, strictArgs: true }
  }

  return { kind: "read_or_other", repo: parsed.repo, target: null, flags: parsed.flags, strictArgs: true }
}
