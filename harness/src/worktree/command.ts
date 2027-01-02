// approve_command: show Alex one verbatim `gh` or allowed `git` command (question-tool offer in Claude Code and OpenCode, MCP elicitation in other clients) and execute it as argv (no shell) on his Yes.
import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync, unlinkSync } from "node:fs"
import { dirname, isAbsolute, normalize, resolve, sep } from "node:path"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { judge, type NoulQuestion } from "../judgment.ts"
import { consume, holds } from "../ledger/authority.ts"
import { append, upsertSession } from "../ledger/journal.ts"
import { mode, seed } from "../ledger/registry.ts"
import {
  approvalMetaFields,
  confirmOrOffer,
  sanitizeLine,
  type ApprovalMeta,
  type OfferQuestion,
} from "../mcp/confirm.ts"
import { homedir, tmpdir } from "node:os"
import { shellCtx } from "../shell/ctx.ts"
import {
  GH_API_WRITE_METHODS,
  GRAPHQL_PATH_RE,
  PR_MERGE_SPEC,
  PR_REVIEW_SPEC,
  REST_PR_MERGE_RE,
  REST_PR_REVIEW_RE,
  REST_REPO_MERGE_RE,
  matchRepoArg,
  parseDeployApproval,
  parseGhApiArgs,
  parseGhArgs,
  parseRemoteBranchDelete,
  validateBranchName,
  type ParsedGhArgs,
} from "../shell/gh.ts"
import { checkShell } from "../shell/rules.ts"
import { evaluateAutoMerge, isAutoMergeRepo, withMatchHeadCommit } from "./auto-merge.ts"
import {
  CLEANUP_AUTO_HOURLY_CAP,
  countRecentAutoCleanups,
  evaluateCleanupAuto,
  hasActiveOtherOwner,
  type CleanupKind,
} from "./cleanup-auto.ts"
import {
  captureLinkedTarget,
  proveWorktreeRemoval,
  sameLinkedTarget,
  type LinkedTarget,
  type ProofGit,
} from "./submodule-proof.ts"
import {
  ANSI_RE,
  GHA_TS_RE,
  NO_CHANGES_RE,
  PLAN_COUNTS_RE,
  evaluateDeployAuto,
  type PlanCounts,
} from "./deploy-auto.ts"
import { REPO_RE, runGhForRepo, spawnGh, spawnGit, type Gh, type Git } from "./merge.ts"

export { ANSI_RE, GHA_TS_RE, NO_CHANGES_RE, PLAN_COUNTS_RE } from "./deploy-auto.ts"

const MAX_COMMAND_LEN = 1000
const MAX_REASON_LEN = 300
// Reject shell metacharacters, backslashes, newlines, control chars (incl. ANSI ESC/BS), and Unicode bidi overrides before quote parsing.
const FORBIDDEN_RAW = /[;&|`$<>()\\\r\n\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/

export function sanitizeReason(raw: string | undefined): string | undefined {
  return sanitizeLine(raw, MAX_REASON_LEN)
}

function cleanSingleLine(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined
  return sanitizeLine(raw, Number.POSITIVE_INFINITY)
}

function formatPrWhat(
  j:
    | {
        title?: unknown
        author?: unknown
        changedFiles?: unknown
        additions?: unknown
        deletions?: unknown
      }
    | null
    | undefined,
): string | undefined {
  const title = cleanSingleLine(j?.title)
  if (!title) return undefined

  const metaParts: string[] = []
  const authorObj = j?.author && typeof j.author === "object" ? (j.author as { login?: unknown }) : null
  const authorLogin = cleanSingleLine(authorObj?.login)
  if (authorLogin) metaParts.push(authorLogin)

  const changedFiles =
    typeof j?.changedFiles === "number" && Number.isFinite(j.changedFiles) && j.changedFiles >= 0
      ? j.changedFiles
      : null
  if (changedFiles !== null) metaParts.push(`${changedFiles} ${changedFiles === 1 ? "file" : "files"}`)

  const additions =
    typeof j?.additions === "number" && Number.isFinite(j.additions) && j.additions >= 0 ? j.additions : null
  const deletions =
    typeof j?.deletions === "number" && Number.isFinite(j.deletions) && j.deletions >= 0 ? j.deletions : null
  if (additions !== null && deletions !== null) metaParts.push(`+${additions}/-${deletions}`)
  else if (additions !== null) metaParts.push(`+${additions}`)
  else if (deletions !== null) metaParts.push(`-${deletions}`)

  const suffix = metaParts.length ? ` (${metaParts.join(", ")})` : ""
  const maxTitleLen = MAX_REASON_LEN - suffix.length
  if (maxTitleLen <= 0) return `${title}${suffix}`.slice(0, MAX_REASON_LEN).trimEnd()
  const fittedTitle = title.length > maxTitleLen ? title.slice(0, maxTitleLen).trimEnd() : title
  return `${fittedTitle}${suffix}`
}

function combineWhat(prWhat: string | undefined, callerWhat: string | undefined): string | undefined {
  if (prWhat && callerWhat) {
    const cleanPr = sanitizeReason(prWhat)
    if (!cleanPr) return callerWhat
    const sep = " | "
    const remaining = MAX_REASON_LEN - cleanPr.length - sep.length
    if (remaining <= 0) return cleanPr
    const fittedCaller = callerWhat.length > remaining ? callerWhat.slice(0, remaining).trimEnd() : callerWhat
    return sanitizeReason(fittedCaller ? `${cleanPr}${sep}${fittedCaller}` : cleanPr)
  }
  if (prWhat) return sanitizeReason(prWhat)
  return callerWhat
}
const SUBCMD_WORD = /^[a-z][a-z0-9-]*$/
const GH_BUILTINS = new Set([
  "api",
  "attestation",
  "browse",
  "cache",
  "gist",
  "gpg-key",
  "issue",
  "label",
  "org",
  "pr",
  "project",
  "release",
  "repo",
  "ruleset",
  "run",
  "search",
  "secret",
  "ssh-key",
  "status",
  "variable",
  "workflow",
])
const CTRL_OR_BIDI = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g
const MAX_COMMIT_LINES = 10
const MAX_STATUS_LINES = 15

export type ParseResult = { ok: true; trimmed: string; argv: string[]; args: string[] } | { ok: false; reason: string }

export type GitParseResult =
  | { ok: true; trimmed: string; argv: string[]; args: string[]; repo: string; action: "branch-delete"; branch: string }
  | { ok: true; trimmed: string; argv: string[]; args: string[]; repo: string; action: "worktree-remove"; path: string }
  | { ok: false; reason: string }

type TokenizeResult = { ok: true; trimmed: string; argv: string[] } | { ok: false; reason: string }

function tokenizeCommand(raw: string): TokenizeResult {
  if (raw.length > MAX_COMMAND_LEN) return { ok: false, reason: `command is longer than ${MAX_COMMAND_LEN} characters` }
  if (FORBIDDEN_RAW.test(raw))
    return { ok: false, reason: "command contains forbidden shell syntax or control characters" }

  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, reason: "empty command" }

  const argv: string[] = []
  let quote: "'" | '"' | null = null
  let cur = ""
  let inToken = false

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (quote === null) {
      if (ch === " " || ch === "\t") {
        if (inToken) {
          argv.push(cur)
          cur = ""
          inToken = false
        }
      } else if (ch === "'" || ch === '"') {
        quote = ch
        inToken = true
      } else {
        cur += ch
        inToken = true
      }
    } else if (ch === quote) {
      quote = null
    } else {
      cur += ch
    }
  }
  if (quote !== null) return { ok: false, reason: "unclosed quote in command" }
  if (inToken) argv.push(cur)

  return { ok: true, trimmed, argv }
}

export function parseGhCommand(raw: string): ParseResult {
  const tok = tokenizeCommand(raw)
  if (!tok.ok) return tok
  const { trimmed, argv } = tok

  if (argv[0] !== "gh") return { ok: false, reason: "first word must be `gh`" }
  const args = argv.slice(1)
  if (args.length === 0 || args.every((x) => x === "")) return { ok: false, reason: "missing gh subcommand" }
  // Built-in gh commands only. An alias can run a shell (`gh alias set x '!…' --shell`) and an extension runs any
  // binary, so the text Alex reads would not be what runs; gh never lets an alias shadow a built-in. auth, config
  // and codespace (ssh, exec) are left out: they change credentials or run commands elsewhere.
  if (!GH_BUILTINS.has(args[0]!)) return { ok: false, reason: `gh ${args[0]} is not an allowed built-in gh command` }

  return { ok: true, trimmed, argv, args }
}

function validateAbsPath(p: string | undefined, label: string): string | null {
  if (!p) return `missing ${label}`
  if (!p.startsWith("/")) return `${label} must be an absolute path: ${p}`
  if (p.includes("..")) return `${label} must not contain '..': ${p}`
  return null
}

export function parseGitCommand(raw: string): GitParseResult {
  const tok = tokenizeCommand(raw)
  if (!tok.ok) return tok
  const { trimmed, argv } = tok

  if (argv[0] !== "git") return { ok: false, reason: "first word must be `git`" }
  const args = argv.slice(1)
  // The MCP server cwd is not the agent's repo, so -C <abs-dir> is mandatory.
  if (args[0] !== "-C") {
    return { ok: false, reason: "`-C <abs-dir>` is required as the first git flag" }
  }
  const repoErr = validateAbsPath(args[1], "-C directory")
  if (repoErr) return { ok: false, reason: repoErr }
  const repo = args[1]!

  const sub = args[2]
  if (sub === "branch") {
    const rest = args.slice(3)
    let branch: string | undefined
    if (rest.length === 2 && rest[0] === "-D") {
      branch = rest[1]
    } else if (
      rest.length === 3 &&
      ((rest[0] === "--delete" && rest[1] === "--force") || (rest[0] === "--force" && rest[1] === "--delete"))
    ) {
      branch = rest[2]
    } else {
      return {
        ok: false,
        reason:
          "only `git -C <abs-dir> branch -D <branch>` (or `--delete --force`) with one branch and no extra flags is allowed",
      }
    }
    const brErr = validateBranchName(branch)
    if (brErr) return { ok: false, reason: brErr }
    return { ok: true, trimmed, argv, args, repo, action: "branch-delete", branch: branch! }
  }

  if (sub === "worktree") {
    const rest = args.slice(3)
    if (rest.length === 3 && rest[0] === "remove" && (rest[1] === "--force" || rest[1] === "-f")) {
      const wtErr = validateAbsPath(rest[2], "worktree path")
      if (wtErr) return { ok: false, reason: wtErr }
      return { ok: true, trimmed, argv, args, repo, action: "worktree-remove", path: rest[2]! }
    }
    return {
      ok: false,
      reason:
        "only `git -C <abs-dir> worktree remove --force <abs-path>` (or `-f`) with one path and no extra flags is allowed",
    }
  }

  return {
    ok: false,
    reason: `git ${sub ?? "(missing subcommand)"} is not allowed; only \`branch -D\` and \`worktree remove --force\` are permitted`,
  }
}

function canonPath(p: string): string {
  const abs = resolve(p)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

function parseWorktreeList(stdout: string): Array<{ path: string; branch: string | null }> {
  const out: Array<{ path: string; branch: string | null }> = []
  let cur: { path: string; branch: string | null } | null = null
  for (const line of stdout.split(/\r?\n/)) {
    if (line === "") {
      if (cur) out.push(cur)
      cur = null
      continue
    }
    if (line.startsWith("worktree ")) {
      if (cur) out.push(cur)
      cur = { path: line.slice("worktree ".length), branch: null }
    } else if (cur && line.startsWith("branch ")) {
      cur.branch = line.slice("branch ".length)
    }
  }
  if (cur) out.push(cur)
  return out
}

function resolveDefaultBase(repo: string, run: Git): { ref: string; label: string } | null {
  const prefix = "refs/remotes/origin/"
  const head = run(["-C", repo, "symbolic-ref", "--quiet", `${prefix}HEAD`])
  if (head.code === 0) {
    const ref = head.stdout.trim()
    if (ref.startsWith(prefix) && run(["-C", repo, "show-ref", "--verify", "--quiet", ref]).code === 0) {
      return { ref, label: `origin/${ref.slice(prefix.length)}` }
    }
  }
  for (const name of ["main", "master"]) {
    const ref = `${prefix}${name}`
    if (run(["-C", repo, "show-ref", "--verify", "--quiet", ref]).code === 0) {
      return { ref, label: `origin/${name}` }
    }
  }
  for (const name of ["main", "master"]) {
    const ref = `refs/heads/${name}`
    if (run(["-C", repo, "show-ref", "--verify", "--quiet", ref]).code === 0) {
      return { ref, label: name }
    }
  }
  return null
}

function prepareGitCommand(
  parsed: Extract<GitParseResult, { ok: true }>,
  run: Git,
): { ok: true; reading: string; details: string[] } | { ok: false; reason: string } {
  const inside = run(["-C", parsed.repo, "rev-parse", "--is-inside-work-tree"])
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    return { ok: false, reason: `${parsed.repo} is not a git work tree` }
  }

  const wtList = run(["-C", parsed.repo, "worktree", "list", "--porcelain"])
  if (wtList.code !== 0) {
    return {
      ok: false,
      reason: `could not list worktrees in ${parsed.repo}: ${wtList.stderr.trim() || `exit ${wtList.code}`}`,
    }
  }
  const worktrees = parseWorktreeList(wtList.stdout)

  if (parsed.action === "branch-delete") {
    const ref = `refs/heads/${parsed.branch}`
    const exists = run(["-C", parsed.repo, "show-ref", "--verify", "--quiet", ref])
    if (exists.code !== 0) {
      return { ok: false, reason: `local branch '${parsed.branch}' does not exist in ${parsed.repo}` }
    }

    const checkedOut = worktrees.find((w) => w.branch === ref)
    if (checkedOut) {
      return { ok: false, reason: `branch '${parsed.branch}' is checked out in worktree ${checkedOut.path}` }
    }

    const base = resolveDefaultBase(parsed.repo, run)
    const range = base ? `${base.ref}..${ref}` : ref
    const cnt = run(["-C", parsed.repo, "rev-list", "--count", range, "--"])
    if (cnt.code !== 0) {
      return {
        ok: false,
        reason: `could not inspect commits for '${parsed.branch}': ${cnt.stderr.trim() || `exit ${cnt.code}`}`,
      }
    }
    const count = Number.parseInt(cnt.stdout.trim(), 10)
    if (!Number.isFinite(count) || count < 0) {
      return { ok: false, reason: `could not count commits for '${parsed.branch}'` }
    }
    const noun = count === 1 ? "commit" : "commits"
    const scope = base ? `not on ${base.label}` : "no origin default branch"
    if (count === 0) {
      return { ok: true, reading: `Delete branch ${parsed.branch} (0 unmerged commits ${scope})`, details: [] }
    }
    const log = run(["-C", parsed.repo, "log", "--no-color", "--oneline", "-n", String(MAX_COMMIT_LINES), range, "--"])
    if (log.code !== 0) {
      return {
        ok: false,
        reason: `could not inspect commits for '${parsed.branch}': ${log.stderr.trim() || `exit ${log.code}`}`,
      }
    }
    const shown = log.stdout
      .split(/\r?\n/)
      .filter((l) => l.length > 0)
      .slice(0, MAX_COMMIT_LINES)
    const shownNote = count > MAX_COMMIT_LINES ? `, showing ${MAX_COMMIT_LINES}` : ""
    const details = shown.map((l) => `  ${l.replace(CTRL_OR_BIDI, " ")}`)
    if (count > MAX_COMMIT_LINES) details.push(`  ... (+${count - MAX_COMMIT_LINES} more)`)
    return {
      ok: true,
      reading: `Delete branch ${parsed.branch} (${count} unmerged ${noun} ${scope}${shownNote})`,
      details,
    }
  }

  const targetCanon = canonPath(parsed.path)
  const idx = worktrees.findIndex((w) => canonPath(w.path) === targetCanon)
  if (idx < 0) {
    return { ok: false, reason: `${parsed.path} is not a worktree of ${parsed.repo}` }
  }
  // git worktree list --porcelain always lists the main worktree first.
  if (idx === 0) {
    return { ok: false, reason: `${parsed.path} is the main worktree and cannot be removed` }
  }

  const st = run(["-C", parsed.path, "-c", "color.status=never", "status", "--short", "--untracked-files=all"])
  if (st.code !== 0) {
    return { ok: false, reason: `could not inspect worktree ${parsed.path}: ${st.stderr.trim() || `exit ${st.code}`}` }
  }
  const lines = st.stdout.split(/\r?\n/).filter((l) => l.length > 0)
  const count = lines.length
  const noun = count === 1 ? "dirty/untracked path" : "dirty/untracked paths"
  if (count === 0) {
    return { ok: true, reading: `Force-remove worktree ${parsed.path} (0 dirty/untracked paths)`, details: [] }
  }
  const shown = lines.slice(0, MAX_STATUS_LINES)
  const shownNote = count > MAX_STATUS_LINES ? `, showing ${MAX_STATUS_LINES}` : ""
  const details = shown.map((l) => `  ${l.replace(CTRL_OR_BIDI, " ")}`)
  if (count > MAX_STATUS_LINES) details.push(`  ... (+${count - MAX_STATUS_LINES} more)`)
  return {
    ok: true,
    reading: `Force-remove worktree ${parsed.path} (${count} ${noun}${shownNote})`,
    details,
  }
}

function formatPrTarget(repo: string | null, pr: string | null): string {
  if (pr && /^\d+$/.test(pr)) return repo ? `${repo}#${pr}` : `#${pr}`
  if (pr) return repo ? `${repo} ${pr}` : pr
  return repo ? `current PR in ${repo}` : "current PR"
}

function formatCommand(argv: string[]): string {
  return argv
    .map((tok) => {
      if (tok === "" || /[\s'"]/.test(tok)) {
        return tok.includes("'") ? `"${tok.replace(/"/g, '\\"')}"` : `'${tok}'`
      }
      return tok
    })
    .join(" ")
}

export function stripDeleteBranch(args: string[]): string[] {
  if (args[0] !== "pr") return [...args]
  const out: string[] = ["pr"]
  let i = 1
  for (; i < args.length; i++) {
    const a = args[i]!
    out.push(a)
    if (a === "--") return [...out, ...args.slice(i + 1)]
    const m = matchRepoArg(args, i)
    if (m) {
      if (m.nextIdx > i && args[i + 1] !== undefined) out.push(args[++i]!)
      continue
    }
    if (a === "-h" || a === "--help" || a.startsWith("--help=") || a.startsWith("-h=")) continue
    if (a.startsWith("-")) {
      if (/^-h+R/.test(a)) {
        const rest = a.slice(a.indexOf("R") + 1)
        if (!rest && args[i + 1] !== undefined) out.push(args[++i]!)
        continue
      }
      return [...out, ...args.slice(i + 1)]
    }
    if (a !== "merge") return [...out, ...args.slice(i + 1)]
    i++
    break
  }

  let afterDoubleDash = false
  for (; i < args.length; i++) {
    const a = args[i]!
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true
      out.push(a)
      continue
    }
    if (afterDoubleDash || !a.startsWith("-") || a === "-") {
      out.push(a)
      continue
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=")
      const name = eq === -1 ? a : a.slice(0, eq)
      if (name === "--delete-branch") continue
      out.push(a)
      if (eq === -1 && PR_MERGE_SPEC.valueLong.has(name) && i + 1 < args.length) {
        out.push(args[++i]!)
      }
      continue
    }
    const s = a.slice(1)
    let kept = ""
    let consumeNext = false
    for (let j = 0; j < s.length; j++) {
      const ch = s[j]!
      if (PR_MERGE_SPEC.valueShort.has(ch)) {
        kept += s.slice(j)
        if (j === s.length - 1 && i + 1 < args.length) consumeNext = true
        break
      }
      if (ch === "d") {
        if (s[j + 1] === "=") break
        continue
      }
      kept += ch
      if (s[j + 1] === "=") {
        kept += s.slice(j + 1)
        break
      }
    }
    if (kept.length > 0) out.push(`-${kept}`)
    if (consumeNext) out.push(args[++i]!)
  }
  return out
}

function formatGhCommand(args: string[], parsed: ParsedGhArgs, repo: string | null): string {
  const effectiveRepo = repo ?? parsed.repo
  if (args[0] === "pr" && parsed.prSubcmd === "merge") {
    const methods: string[] = []
    if (parsed.flags.has("--merge")) methods.push("MERGE COMMIT")
    if (parsed.flags.has("--squash")) methods.push("SQUASH")
    if (parsed.flags.has("--rebase")) methods.push("REBASE")
    const details = [methods.length ? methods.join("+") : "repo default"]
    if (parsed.flags.has("--admin")) details.push("ADMIN BYPASS")
    if (parsed.flags.has("--auto")) details.push("AUTO/QUEUE")
    return `Merge ${formatPrTarget(effectiveRepo, parsed.prTarget)} (${details.join(", ")})`
  }

  if (args[0] === "pr" && parsed.prSubcmd === "review") {
    if (parsed.flags.has("--approve")) {
      return `APPROVE review on ${formatPrTarget(effectiveRepo, parsed.prTarget)}`
    }
  }

  if (args[0] === "api") {
    const api = parseGhApiArgs(args)
    return api.path ? `API ${api.effectiveMethod} ${api.path}` : `API ${api.effectiveMethod}`
  }

  if (args[0] === "pr" && parsed.prSubcmd && SUBCMD_WORD.test(parsed.prSubcmd)) {
    return `gh pr ${parsed.prSubcmd}`
  }

  const sub: string[] = []
  for (const a of args) {
    if (sub.length >= 2 || !SUBCMD_WORD.test(a)) break
    sub.push(a)
  }
  return `gh ${sub.length ? sub.join(" ") : args[0]}`
}

export function readGhCommand(args: string[], repo?: string | null): string {
  return formatGhCommand(args, parseGhArgs(args), repo ?? null)
}

function postMergeState(repo: string | null, pr: string | null, run: Gh): string {
  const viewArgs = [
    "pr",
    "view",
    ...(pr ? [pr] : []),
    ...(repo ? ["-R", repo] : []),
    "--json",
    "state,autoMergeRequest",
  ]
  const vr = repo ? runGhForRepo(repo, viewArgs, run).r : run(viewArgs)
  try {
    const j = JSON.parse(vr.stdout) as { state?: unknown; autoMergeRequest?: unknown }
    const state = typeof j?.state === "string" && j.state ? j.state : "UNKNOWN"
    if (state === "MERGED") return "MERGED"
    if (j?.autoMergeRequest != null) return "QUEUED/auto-merge enabled, not merged yet"
    return `state: ${state}`
  } catch {
    return "state: UNKNOWN"
  }
}

const CI_MAX_FILES = 60
const CI_MAX_NAMES = 5
const DEPLOY_MAX_PLAN_LINES = 40
const DEPLOY_MAX_PREV_RUNS = 15
const DEPLOY_MAX_COMPARE_COMMITS = 50
const DEPLOY_MAX_PRS = 20
const DEPLOY_EVIDENCE_MAX_PRS = 5
const DEPLOY_MAX_BODY_CHARS = 1500
const DEPLOY_MAX_DIFF_RESOURCES = 50
const DEPLOY_MAX_STATE_CHARS = 29_999
const CI_JUDGE_TIMEOUT_MS = 10_000
const DEPLOY_JUDGE_TIMEOUT_MS = 10_000
const CI_REFUSE_P = 0.8
const CI_UNRELATED_P = 0.2

const noul = (q: string): NoulQuestion => ({ q, fallback: () => 0.5 })
type GateFactor = { label: string; question: NoulQuestion }

const CI_MATTERS_Q = noul(
  "Compare `failing`, `pending`, `workflows`, and `no_checks_ran` against `title` and `files`. Could any check in `failing` or `pending` catch a real problem in `files`, so merging now risks breaking main or prod? When `no_checks_ran` is true on a docs/config/chore PR or when `pending`/`failing` checks only target unrelated subsystems, answer near 0.",
)
const CI_FACTORS: Record<string, GateFactor> = {
  covers: {
    label: "covers the change",
    question: noul(
      "Does a check in `failing`, `pending`, or `workflows` test the code or infra changed in `files`? When `no_checks_ran` is true or the checks only cover unrelated subsystems, answer near 0.",
    ),
  },
  flaky: {
    label: "looks flaky/infra",
    question: noul(
      "Based on `failing`, `pending`, and `workflows`, does the issue look like CI infrastructure or flakiness (timeout, runner, network, quota, rate limit) rather than a defect in `files`? When `failing` is empty or `no_checks_ran` is true, answer near 0.",
    ),
  },
  prod: {
    label: "gates prod",
    question: noul(
      "Does a check in `failing`, `pending`, or `workflows` gate a production plan, apply, or deploy for `files`? When `no_checks_ran` is true or checks only run non-prod lint/unit tests, answer near 0.",
    ),
  },
}
const DEPLOY_RISK_Q = noul(
  "Compare `plan` and `plan_summary` against `title`, `prs`, `files`, `added_resources`, `removed_resources`, and `pr_details`. Does `plan` contain an unexplained resource destroy/replace or an unrelated infrastructure change that the PRs do not account for? An in-place update, addition, or module version bump (including its expected sub-resources such as alarms, policies, or task definitions) on a module or `.tf` file changed in `files` or described in `title`/`pr_details` is explained (answer near 0).",
)
const DEPLOY_FACTORS: Record<string, GateFactor> = {
  destroy: {
    label: "unexplained destroy/replace",
    question: noul(
      "Does `plan` or `plan_summary` destroy or replace a resource (`will be destroyed`, `must be replaced`, or non-zero `to destroy`) that is unexplained by `removed_resources`, `title`, or `pr_details`? When `plan_summary` says `0 to destroy` and `plan` has no `must be replaced`, answer near 0.",
    ),
  },
  scope: {
    label: "outside the PR",
    question: noul(
      "Does `plan` touch a different service or unrelated subsystem than what `title`, `prs`, `files`, and `pr_details` describe? Terraform resources in modules or `.tf` files listed in `files` are in scope (answer near 0).",
    ),
  },
  data: {
    label: "prod data store",
    question: noul(
      "Does `plan` destroy, replace, or change encryption/deletion/schema settings on a stateful data store (RDS, DynamoDB, S3 bucket, SQS queue, KMS key)?",
    ),
  },
}
const REVIEW_RISK_Q = noul(
  "Compare `title` and `files` with `failing`, `pending`, `passing`, `workflows`, `no_checks_ran`, and `ci_unknown`. Is there a concrete reason not to approve this PR now (a check in `failing` covering `files`, clearly incomplete work missing expected pieces for `title`, unrelated files outside `title`, or secret/credential files in `files`)? When `failing` is empty (with `passing` > 0, or `no_checks_ran` on a docs/config PR, or `ci_unknown` with clean `files`), `files` match `title`, and no credential files appear, answer near 0.",
)
const REVIEW_FACTORS: Record<string, GateFactor> = {
  ci: {
    label: "CI covers it",
    question: noul(
      "Does a check in `failing` or `pending` (or `workflows`) indicate a real CI problem covering `files`? When `failing` and `pending` are empty (e.g., `passing` > 0 or `no_checks_ran` on a docs/config PR) or `ci_unknown` is true with no failing checks, answer near 0.",
    ),
  },
  incomplete: {
    label: "looks incomplete",
    question: noul(
      "Comparing `files` against `title`, does the PR look clearly incomplete or missing required files for what `title` promises? A focused PR whose `files` align with `title` is complete (answer near 0).",
    ),
  },
  drift: {
    label: "outside the title",
    question: noul(
      "Do `files` include changes to unrelated subsystems or paths outside what `title` describes? When all `files` fit `title` (including matching tests, docs, or config), answer near 0.",
    ),
  },
  secret: {
    label: "secrets",
    question: noul(
      "Do any paths in `files` look like secrets, private keys, tokens, or credential files (e.g., `.env`, `*.pem`, `*.key`, `credentials*`)? Normal source, config, workflow, or doc files are not secrets (answer near 0).",
    ),
  },
}

const PR_URL_RE = /^https?:\/\/[^/\s]+\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/
const GRAPHQL_SENSITIVE_RE =
  /\b(?:mergePullRequest|enablePullRequestAutoMerge|approveDeployments|addPullRequestReview)\b/
const PLAN_RESOURCE_RE = /^#\s+\S+.*\b(?:will be created|will be updated in-place|will be destroyed|must be replaced)\b/
const DEPLOY_JOB_RE = /plan|apply|tofu|terraform|deploy/i
const IAC_JOB_RE = /tofu|terraform|plan/i
const LOG_EXPIRED_RE = /BlobNotFound|\b(?:404|410)\b/i

type GateEvent = "ci.gate" | "deploy.gate" | "review.gate"
type StripDeleteBranchInfo = { baseBranch: string; pr: number; repo: string }
type CiGateResult =
  | {
      kind: "green"
      pr?: number
      repo?: string | null
      stripDeleteBranch?: StripDeleteBranchInfo
      statusLines?: string[]
      envLabel?: string
      jevP?: number | null
      jevSource?: "jev" | "fallback" | null
    }
  | { kind: "refuse"; message: string }
  | {
      kind: "warn"
      statusLines: string[]
      stripDeleteBranch?: StripDeleteBranchInfo
      envLabel?: string
      jevP?: number | null
      jevSource?: "jev" | "fallback" | null
    }

function formatJevLine(
  emoji: "🟢" | "🟡" | "🔴",
  summary: string,
  scoreStr: string,
  scored: Array<[string, number]>,
): string {
  const details = scored.length
    ? `${scoreStr} — ${scored.map(([label, v]) => `${label} ${v.toFixed(2)}`).join(", ")}`
    : scoreStr
  return `${emoji} JEV: ${summary} (${details})`
}

function formatApiFieldsSummary(fields: Array<{ key: string; value: string; typed: boolean }>): string {
  if (fields.length === 0) return ""
  const parts = fields.slice(0, 5).map((f) => {
    const k = cleanLine(f.key)
    const v = cleanLine(f.value)
    const shortV = v.length > 40 ? `${v.slice(0, 39)}…` : v
    return v ? `${k}=${shortV}` : k
  })
  if (fields.length > 5) parts.push(`+${fields.length - 5} more`)
  return ` (${parts.join(", ")})`
}

function cleanLine(s: string): string {
  return s.replace(CTRL_OR_BIDI, " ").replace(/\s+/g, " ").trim()
}

function formatCheckNames(names: string[], max = CI_MAX_NAMES): string {
  if (names.length <= max) return names.join(", ")
  return `${names.slice(0, max).join(", ")}, +${names.length - max} more`
}

function formatCiCounts(failing: string[], pending: string[]): string {
  const parts: string[] = []
  if (failing.length > 0) parts.push(`${failing.length} failed`)
  if (pending.length > 0) parts.push(`${pending.length} running`)
  return `${parts.join(", ")} (${formatCheckNames([...failing, ...pending])})`
}

function formatCiStatusLine(failing: string[], pending: string[], none: boolean): string {
  if (failing.length > 0) return `🔴 CI: ${formatCiCounts(failing, pending)}`
  if (pending.length > 0) return `🔵 CI: ${formatCiCounts([], pending)}`
  return none ? "🟡 CI: no checks ran" : "🟢 CI: OK"
}

function safeRunGh(repo: string | null, args: string[], run: Gh): { code: number; stdout: string; stderr: string } {
  try {
    return repo ? runGhForRepo(repo, args, run).r : run(args)
  } catch (e) {
    return { code: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) }
  }
}

function cleanupProofGit(runGit: Git): ProofGit {
  return (args, cwd, env) => {
    try {
      const r = runGit(["-C", cwd, ...args], env)
      return { code: r.code, stdout: r.stdout, stderr: r.stderr }
    } catch (e) {
      return { code: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) }
    }
  }
}

function ghJson(repo: string | null, args: string[], run: Gh): unknown {
  const r = safeRunGh(repo, args, run)
  if (r.code !== 0) return null
  try {
    return JSON.parse(r.stdout)
  } catch {
    return null
  }
}

interface RawCheck {
  name?: unknown
  state?: unknown
  bucket?: unknown
  workflow?: unknown
}

function parseChecks(r: { code: number; stdout: string; stderr: string }): RawCheck[] | null {
  const out = r.stdout.trim()
  // gh pr checks exits 1 on failed checks and 8 on pending checks while still printing valid JSON.
  if (out && (r.code === 0 || r.code === 1 || r.code === 8)) {
    try {
      const parsed = JSON.parse(out)
      if (Array.isArray(parsed) && parsed.every((x) => x !== null && typeof x === "object" && !Array.isArray(x))) {
        return parsed as RawCheck[]
      }
    } catch {}
  }
  if (!out && /no checks reported/i.test(r.stderr)) return []
  return null
}

// Red CI is the agent's job, not Alex's: refuse before Jev or a question (Alex 2026-12-15).
// Pending checks are not refused: --auto and the merge queue wait for them.
function redCiMessage(pr: number, failing: string[]): string {
  return `Refused: CI is red on PR #${pr} (${formatCheckNames(failing)}). Fix CI, do not ask Alex: read the failing log (\`gh run view <run-id> --log-failed\`), fix the code or rerun a flake once (\`gh run rerun <run-id> --failed\`), and ask again when \`gh pr checks\` shows no failing check.`
}

function summarizeChecks(checks: RawCheck[]) {
  const failing: string[] = []
  const pending: string[] = []
  const workflows = new Set<string>()
  let passing = 0
  for (const c of checks) {
    const bucket = typeof c.bucket === "string" ? c.bucket : ""
    if (bucket === "pass" || bucket === "skipping") {
      passing++
      continue
    }
    const rawName = typeof c.name === "string" ? cleanLine(c.name) : ""
    const rawWf = typeof c.workflow === "string" ? cleanLine(c.workflow) : ""
    if (rawWf) workflows.add(rawWf)
    if (bucket === "fail" || bucket === "cancel") failing.push(rawName || rawWf || "unnamed")
    else pending.push(rawName || rawWf || "unnamed")
  }
  return { failing, pending, passing, workflows: [...workflows], none: checks.length === 0 }
}

function parsePrMeta(r: { code: number; stdout: string; stderr: string }): { title: string; files: string[] } | null {
  if (r.code !== 0) return null
  try {
    const v = JSON.parse(r.stdout) as { title?: unknown; files?: unknown }
    if (!v || typeof v !== "object" || Array.isArray(v)) return null
    if (typeof v.title !== "string" && !Array.isArray(v.files)) return null
    const title = typeof v.title === "string" ? cleanLine(v.title).slice(0, 200) : ""
    const files = Array.isArray(v.files)
      ? v.files
          .map((f) =>
            typeof f === "string"
              ? cleanLine(f)
              : f && typeof f === "object" && typeof (f as { path?: unknown }).path === "string"
                ? cleanLine((f as { path: string }).path)
                : "",
          )
          .filter(Boolean)
          .slice(0, CI_MAX_FILES)
      : []
    return { title, files }
  } catch {
    return null
  }
}

function recordGate(
  db: Database,
  session: string,
  event: GateEvent,
  decision: string,
  data: Record<string, unknown>,
  reason?: string,
) {
  upsertSession(db, { id: session, tool: "unknown" })
  append(db, {
    session_id: session,
    event,
    outcome: decision === "refuse" ? "deny" : "allow",
    ...(reason ? { reason } : {}),
    data: { ...data, decision },
  })
}

async function evalGateBand(
  db: Database,
  session: string,
  event: GateEvent,
  question: NoulQuestion,
  factors: Record<string, GateFactor>,
  state: string,
  runJudge: typeof judge,
  data: Record<string, unknown>,
  passDecision: string,
  fmt: {
    warn: (p: number, jevLine: (summary: string) => string) => string[]
    pass: (p: number, jevLine: (summary: string) => string) => string[]
    unsure: (score: string, jevLine: (summary: string) => string) => string[]
  },
): Promise<CiGateResult> {
  const qs: Record<string, NoulQuestion> = { matters: question }
  for (const [k, f] of Object.entries(factors)) qs[k] = f.question

  let p: number | null = null
  let jevSource: "jev" | "fallback" | null = null
  const factorValues: Record<string, number> = {}
  const scored: Array<[string, number]> = []
  try {
    const res = await runJudge(qs, state, {
      timeoutMs: event === "deploy.gate" ? DEPLOY_JUDGE_TIMEOUT_MS : CI_JUDGE_TIMEOUT_MS,
      failFast: false,
      ...(event === "deploy.gate" ? { maxState: DEPLOY_MAX_STATE_CHARS } : {}),
    })
    const ans = res.matters
    if (ans?.source === "jev" || ans?.source === "fallback") jevSource = ans.source
    if (ans?.source === "jev" && typeof ans.value === "number" && Number.isFinite(ans.value)) p = ans.value
    for (const [k, f] of Object.entries(factors)) {
      const fa = res[k]
      if (fa?.source === "jev" && typeof fa.value === "number" && Number.isFinite(fa.value)) {
        factorValues[k] = fa.value
        scored.push([f.label, fa.value])
      }
    }
  } catch {}

  scored.sort((a, b) => b[1] - a[1])
  const scoreStr = p !== null ? p.toFixed(2) : "n/a"
  const rowData = scored.length ? { ...data, p, factors: factorValues } : { ...data, p }

  if (p !== null && p >= CI_REFUSE_P) {
    recordGate(db, session, event, "warn", rowData)
    return {
      kind: "warn",
      statusLines: fmt.warn(p, (summary) => formatJevLine("🔴", summary, p!.toFixed(2), scored)),
      jevP: p,
      jevSource,
    }
  }
  if (p !== null && p <= CI_UNRELATED_P) {
    recordGate(db, session, event, passDecision, rowData)
    return {
      kind: "warn",
      statusLines: fmt.pass(p, (summary) => formatJevLine("🟢", summary, p!.toFixed(2), scored)),
      jevP: p,
      jevSource,
    }
  }
  recordGate(db, session, event, "unsure", rowData)
  return {
    kind: "warn",
    statusLines: fmt.unsure(scoreStr, (summary) => formatJevLine("🟡", summary, scoreStr, scored)),
    jevP: p,
    jevSource,
  }
}

function resolvePrTarget(
  repo: string | null,
  prTarget: string | null,
  run: Gh,
): { pr: string; repo: string | null } | null {
  if (prTarget && /^\d+$/.test(prTarget)) return { pr: prTarget, repo }
  const url = prTarget ? PR_URL_RE.exec(prTarget) : null
  if (url) return { pr: url[2]!, repo: url[1]! }
  const j = ghJson(
    repo,
    ["pr", "view", ...(prTarget ? [prTarget] : []), ...(repo ? ["-R", repo] : []), "--json", "number"],
    run,
  ) as { number?: unknown } | null
  return typeof j?.number === "number" && Number.isInteger(j.number) && j.number > 0
    ? { pr: String(j.number), repo }
    : null
}

async function checkMergeCi(
  db: Database,
  session: string,
  repo: string | null,
  prTarget: string,
  run: Gh,
  runJudge: typeof judge,
  deleteBranch = false,
  admin = false,
): Promise<CiGateResult> {
  const pr = Number.parseInt(prTarget, 10)
  const repoFlags = repo ? ["-R", repo] : []
  const prState = ghJson(repo, ["pr", "view", prTarget, ...repoFlags, "--json", "mergeable,baseRefName"], run) as {
    mergeable?: unknown
    baseRefName?: unknown
  } | null
  if (prState?.mergeable === "CONFLICTING") {
    const msg = `Refused: PR #${pr} has merge conflicts. Rebase or merge base first, then ask again.`
    recordGate(
      db,
      session,
      "ci.gate",
      "refuse",
      { pr, repo, failing: [], pending: [], none: false, p: null, conflicting: true },
      msg,
    )
    return { kind: "refuse", message: msg }
  }
  let stripInfo: StripDeleteBranchInfo | undefined
  if (deleteBranch && repo) {
    const parts = repo.split("/")
    const owner = parts[0]
    const name = parts[1]
    if (parts.length === 2 && owner && name) {
      const baseBranch = typeof prState?.baseRefName === "string" && prState.baseRefName ? prState.baseRefName : "main"
      const mq = ghJson(
        repo,
        [
          "api",
          "graphql",
          "-f",
          "query=query($o:String!,$r:String!,$b:String!){repository(owner:$o,name:$r){mergeQueue(branch:$b){id}}}",
          "-f",
          `o=${owner}`,
          "-f",
          `r=${name}`,
          "-f",
          `b=${baseBranch}`,
        ],
        run,
      ) as { data?: { repository?: { mergeQueue?: { id?: unknown } | null } } } | null
      if (mq?.data?.repository?.mergeQueue?.id) {
        stripInfo = { baseBranch, pr, repo }
      }
    }
  }
  const withStrip = (res: CiGateResult): CiGateResult =>
    stripInfo && res.kind !== "refuse" ? { ...res, stripDeleteBranch: stripInfo } : res
  const checks = parseChecks(
    safeRunGh(repo, ["pr", "checks", prTarget, ...repoFlags, "--json", "name,state,bucket,workflow"], run),
  )
  if (checks === null) {
    recordGate(db, session, "ci.gate", "unsure", {
      pr,
      repo,
      failing: [],
      pending: [],
      none: false,
      p: null,
      unknown: true,
    })
    return withStrip({ kind: "warn", statusLines: ["🟡 CI: state unknown", "🟡 JEV: unsure (n/a)"] })
  }
  if (checks.length > 0 && checks.every((c) => c.bucket === "pass" || c.bucket === "skipping")) {
    return withStrip({ kind: "green", pr, repo, statusLines: ["🟢 CI: OK"] })
  }

  const { failing, pending, workflows, none } = summarizeChecks(checks)
  const allNames = [...failing, ...pending]
  if (admin && allNames.length > 0) {
    const label = formatCheckNames(allNames)
    const msg = `Refused: \`--admin\` cannot bypass failing or pending CI (${label}). Wait for green or use \`--auto\` without \`--admin\`.`
    recordGate(db, session, "ci.gate", "refuse", { pr, repo, failing, pending, none, p: null, admin: true }, msg)
    return { kind: "refuse", message: msg }
  }
  if (failing.length > 0) {
    const msg = redCiMessage(pr, failing)
    recordGate(db, session, "ci.gate", "refuse", { pr, repo, failing, pending, none, p: null, red: true }, msg)
    return { kind: "refuse", message: msg }
  }
  const ciStatusLine = formatCiStatusLine(failing, pending, none)
  const meta = parsePrMeta(safeRunGh(repo, ["pr", "view", prTarget, ...repoFlags, "--json", "title,files"], run))
  if (!meta) {
    recordGate(db, session, "ci.gate", "unsure", { pr, repo, failing, pending, none, p: null, unknown: true })
    return withStrip({ kind: "warn", statusLines: [ciStatusLine, "🟡 JEV: unsure (n/a)"] })
  }

  const state = JSON.stringify({
    title: meta.title,
    failing,
    pending,
    ...(workflows.length ? { workflows } : {}),
    no_checks_ran: none,
    files: meta.files,
  })
  const label = allNames.length > 0 ? formatCheckNames(allNames) : "no checks ran"
  return withStrip(
    await evalGateBand(
      db,
      session,
      "ci.gate",
      CI_MATTERS_Q,
      CI_FACTORS,
      state,
      runJudge,
      { pr, repo, failing, pending, none },
      "unrelated",
      {
        warn: (_p, jev) => [ciStatusLine, jev(`CI ${label} covers this change — check before you tap Yes`)],
        pass: (_p, jev) => [ciStatusLine, jev("unrelated to this change")],
        unsure: (_s, jev) => [ciStatusLine, jev("unsure — check before you tap Yes")],
      },
    ),
  )
}

function isProdApplyJob(name: string): boolean {
  return /apply/i.test(name) && /prod/i.test(name)
}

function findPrevProdApplySha(
  repo: string,
  workflowId: number,
  headBranch: string,
  runIdNum: number,
  run: Gh,
): string | null {
  const runsPayload = ghJson(
    repo,
    [
      "api",
      `repos/${repo}/actions/workflows/${workflowId}/runs?branch=${encodeURIComponent(headBranch)}&status=success&per_page=${DEPLOY_MAX_PREV_RUNS}`,
      "--jq",
      "[.workflow_runs[]|{id,head_sha}]",
    ],
    run,
  )
  if (!Array.isArray(runsPayload)) return null
  let checked = 0
  for (const item of runsPayload) {
    if (checked >= DEPLOY_MAX_PREV_RUNS) break
    if (!item || typeof item !== "object") continue
    const { id, head_sha } = item as { id?: unknown; head_sha?: unknown }
    if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) continue
    if (Number.isFinite(runIdNum) && id >= runIdNum) continue
    const sha = typeof head_sha === "string" && head_sha ? cleanLine(head_sha) : null
    if (!sha) continue
    checked++
    const jobsPayload = ghJson(
      repo,
      ["api", `repos/${repo}/actions/runs/${id}/jobs`, "--jq", "[.jobs[]|{name,conclusion}]"],
      run,
    )
    if (!Array.isArray(jobsPayload)) continue
    const applied = jobsPayload.some(
      (j) =>
        j &&
        typeof j === "object" &&
        typeof (j as { name?: unknown }).name === "string" &&
        isProdApplyJob((j as { name: string }).name) &&
        typeof (j as { conclusion?: unknown }).conclusion === "string" &&
        (j as { conclusion: string }).conclusion.toLowerCase() === "success",
    )
    if (applied) return sha
  }
  return null
}

interface MergedPrRange {
  prs: Array<{ number: number; title: string }>
  files: string[]
  truncated: boolean
  prsTotalSeen: number
  commitsTotal: number
}

function collectMergedPrsInRange(repo: string, prevSha: string, headSha: string, run: Gh): MergedPrRange | null {
  if (prevSha === headSha) return null
  const cmp = ghJson(
    repo,
    [
      "api",
      `repos/${repo}/compare/${encodeURIComponent(prevSha)}...${encodeURIComponent(headSha)}`,
      "--jq",
      "{total_commits,commits:[.commits[].sha]}",
    ],
    run,
  ) as { total_commits?: unknown; commits?: unknown } | null
  if (!cmp || typeof cmp !== "object" || !Array.isArray(cmp.commits) || cmp.commits.length === 0) return null
  const allShas = cmp.commits.filter((s): s is string => typeof s === "string" && s.length > 0)
  if (allShas.length === 0) return null

  const headInCompare = allShas.includes(headSha)
  const rawTotalCommits =
    typeof cmp.total_commits === "number" && Number.isInteger(cmp.total_commits) && cmp.total_commits >= 0
      ? cmp.total_commits
      : null
  const commitsTotal = Math.max(rawTotalCommits ?? 0, allShas.length + (headInCompare ? 0 : 1))
  const compareTruncated = (rawTotalCommits !== null && rawTotalCommits > allShas.length) || !headInCompare

  // Walk newest -> oldest and always inspect headSha first so the head PR is never dropped on >250-commit compares or caps.
  const newestFirst = [...allShas].reverse()
  if (!headInCompare) newestFirst.unshift(headSha)
  const commitCapHit = newestFirst.length > DEPLOY_MAX_COMPARE_COMMITS
  const shas = newestFirst.slice(0, DEPLOY_MAX_COMPARE_COMMITS)

  const seenPrs = new Set<number>()
  const prNums: number[] = []
  let prCapHit = false
  for (let i = 0; i < shas.length; i++) {
    const sha = shas[i]!
    const pulls = ghJson(
      repo,
      [
        "api",
        `repos/${repo}/commits/${encodeURIComponent(sha)}/pulls`,
        "--jq",
        "[.[]|select(.merged_at!=null)|.number]",
      ],
      run,
    )
    if (!Array.isArray(pulls)) return null
    for (const n of pulls) {
      if (typeof n === "number" && Number.isInteger(n) && n > 0 && !seenPrs.has(n)) {
        seenPrs.add(n)
        if (prNums.length < DEPLOY_MAX_PRS) {
          prNums.push(n)
        } else {
          prCapHit = true
        }
      }
    }
    if (prNums.length >= DEPLOY_MAX_PRS) {
      if (i < shas.length - 1) prCapHit = true
      break
    }
  }
  if (prNums.length === 0) return null

  const prs: Array<{ number: number; title: string }> = []
  const fileSet = new Set<string>()
  for (const n of prNums) {
    const meta = parsePrMeta(safeRunGh(repo, ["pr", "view", String(n), "-R", repo, "--json", "title,files"], run))
    if (!meta) return null
    prs.push({ number: n, title: meta.title })
    for (const f of meta.files) {
      if (fileSet.size >= CI_MAX_FILES) break
      fileSet.add(f)
    }
  }
  return {
    prs,
    files: [...fileSet],
    truncated: compareTruncated || commitCapHit || prCapHit,
    prsTotalSeen: seenPrs.size,
    commitsTotal,
  }
}

interface DeployPrDetail {
  number: number
  body: string
  file_changes: Array<{ path: string; additions: number; deletions: number }>
}

function isIacDiffPath(p: string): boolean {
  const s = p.trim().replace(/^"|"$/g, "").toLowerCase()
  if (s.endsWith(".tftest.hcl")) return false
  return s.endsWith(".tf") || s.endsWith(".tofu") || s.endsWith(".hcl")
}

function parseIacDiffResources(diffText: string): { removed: Set<string>; added: Set<string> } {
  const removed = new Set<string>()
  const added = new Set<string>()
  let inIacFile = false
  for (const raw of diffText.split(/\r?\n/)) {
    if (raw.startsWith("diff --git ")) {
      const m = /^diff --git (?:"a\/([^"]+)"|a\/(.+?)) (?:"b\/([^"]+)"|b\/(.+))$/.exec(raw)
      const aPath = m ? (m[1] ?? m[2] ?? "") : ""
      const bPath = m ? (m[3] ?? m[4] ?? "") : ""
      inIacFile = isIacDiffPath(aPath) || isIacDiffPath(bPath)
      continue
    }
    if (!inIacFile) continue
    const m = /^([-+])\s*(resource|module|data)\s+"([^"]+)"(?:\s+"([^"]+)")?/.exec(raw)
    if (!m) continue
    const sign = m[1]!
    const kind = m[2]!
    const first = m[3]!
    const second = m[4]
    let addr: string | null = null
    if (kind === "module") addr = `module.${first}`
    else if (kind === "resource" && second) addr = `${first}.${second}`
    else if (kind === "data" && second) addr = `data.${first}.${second}`
    if (!addr) continue
    const cleaned = cleanLine(addr)
    if (!cleaned) continue
    if (sign === "-") removed.add(cleaned)
    else added.add(cleaned)
  }
  // Moved or edited in the same PR, not removed.
  for (const addr of [...removed]) {
    if (added.has(addr)) {
      removed.delete(addr)
      added.delete(addr)
    }
  }
  return { removed, added }
}

function collectDeployPrEvidence(
  repo: string,
  prNums: number[],
  run: Gh,
): { removed_resources: string[]; added_resources: string[]; pr_details: DeployPrDetail[] } {
  const removedSet = new Set<string>()
  const addedSet = new Set<string>()
  const prDetails: DeployPrDetail[] = []
  for (const n of prNums.slice(0, DEPLOY_EVIDENCE_MAX_PRS)) {
    const viewRes = safeRunGh(repo, ["pr", "view", String(n), "-R", repo, "--json", "title,body,files"], run)
    if (viewRes.code === 0) {
      try {
        const v = JSON.parse(viewRes.stdout) as { body?: unknown; files?: unknown }
        if (v && typeof v === "object" && !Array.isArray(v)) {
          const body =
            typeof v.body === "string" ? cleanLine(v.body.replace(ANSI_RE, "")).slice(0, DEPLOY_MAX_BODY_CHARS) : ""
          const file_changes: Array<{ path: string; additions: number; deletions: number }> = []
          if (Array.isArray(v.files)) {
            for (const f of v.files) {
              if (file_changes.length >= CI_MAX_FILES) break
              if (!f || typeof f !== "object") continue
              const fo = f as { path?: unknown; additions?: unknown; deletions?: unknown }
              const path = typeof fo.path === "string" ? cleanLine(fo.path) : ""
              if (!path) continue
              file_changes.push({
                path,
                additions: typeof fo.additions === "number" && Number.isFinite(fo.additions) ? fo.additions : 0,
                deletions: typeof fo.deletions === "number" && Number.isFinite(fo.deletions) ? fo.deletions : 0,
              })
            }
          }
          prDetails.push({ number: n, body, file_changes })
        }
      } catch {
        // Skip malformed view payload; never fail the gate.
      }
    }
    const diffRes = safeRunGh(repo, ["pr", "diff", String(n), "-R", repo], run)
    if (diffRes.code === 0 && diffRes.stdout) {
      const { removed, added } = parseIacDiffResources(diffRes.stdout)
      for (const addr of removed) {
        if (removedSet.size >= DEPLOY_MAX_DIFF_RESOURCES) break
        removedSet.add(addr)
      }
      for (const addr of added) {
        if (addedSet.size >= DEPLOY_MAX_DIFF_RESOURCES) break
        addedSet.add(addr)
      }
    }
  }
  return {
    removed_resources: [...removedSet],
    added_resources: [...addedSet],
    pr_details: prDetails,
  }
}

function serializeDeployState(
  stateObj: Record<string, unknown>,
  prDetails: DeployPrDetail[],
  maxChars = DEPLOY_MAX_STATE_CHARS,
): string {
  const details = prDetails.map((d) => ({
    number: d.number,
    body: d.body,
    file_changes: [...d.file_changes],
  }))
  const obj = { ...stateObj, pr_details: details }
  let out = JSON.stringify(obj)
  if (out.length <= maxChars) return out
  while (out.length > maxChars && details.some((d) => d.body.length > 0)) {
    for (const d of details) {
      if (d.body.length > 0) d.body = d.body.slice(0, Math.floor(d.body.length / 2))
    }
    out = JSON.stringify(obj)
  }
  while (out.length > maxChars && details.some((d) => d.file_changes.length > 0)) {
    for (const d of details) {
      if (d.file_changes.length > 0) d.file_changes.length = Math.floor(d.file_changes.length / 2)
    }
    out = JSON.stringify(obj)
  }
  return out
}

export async function checkDeployApproval(
  db: Database,
  session: string,
  repo: string,
  runId: string,
  run: Gh,
  runJudge: typeof judge,
  requestedEnvIds: string[] = [],
): Promise<CiGateResult> {
  const runIdNum = Number.parseInt(runId, 10)
  const pending = ghJson(repo, ["api", `repos/${repo}/actions/runs/${runId}/pending_deployments`], run)
  if (Array.isArray(pending) && pending.length === 0) {
    const msg = `Refused: no pending deployment requests on run ${runId}.`
    recordGate(
      db,
      session,
      "deploy.gate",
      "refuse",
      { repo, run_id: runIdNum, pr: null, plan_summary: null, plan_lines: 0, p: null, no_pending: true },
      msg,
    )
    return { kind: "refuse", message: msg }
  }
  let envLabel = "deploy"
  if (Array.isArray(pending) && pending.length > 0) {
    const pendingEnvs = pending
      .map((p: any) => ({
        id: p?.environment?.id != null ? String(p.environment.id) : null,
        name: typeof p?.environment?.name === "string" && p.environment.name ? cleanLine(p.environment.name) : null,
      }))
      .filter((e): e is { id: string; name: string | null } => e.id !== null)
    if (requestedEnvIds.length > 0 && pendingEnvs.length > 0) {
      const pendingIds = new Set(pendingEnvs.map((e) => e.id))
      const missing = requestedEnvIds.filter((id) => !pendingIds.has(id))
      if (missing.length > 0) {
        const pendingList = pendingEnvs.map((e) => (e.name ? `${e.id} (${e.name})` : e.id)).join(", ")
        const msg = `Refused: environment_id(s) ${missing.join(", ")} are not pending on run ${runId}. Pending: ${pendingList}.`
        recordGate(
          db,
          session,
          "deploy.gate",
          "refuse",
          {
            repo,
            run_id: runIdNum,
            pr: null,
            plan_summary: null,
            plan_lines: 0,
            p: null,
            env_mismatch: true,
            requested_env_ids: requestedEnvIds,
            pending_env_ids: pendingEnvs.map((e) => e.id),
          },
          msg,
        )
        return { kind: "refuse", message: msg }
      }
    }
    const matched = requestedEnvIds.length > 0 ? pendingEnvs.filter((e) => requestedEnvIds.includes(e.id)) : pendingEnvs
    const names = matched.map((e) => e.name).filter((n): n is string => Boolean(n))
    if (names.length > 0) envLabel = names.join(", ")
  }
  const info = ghJson(
    repo,
    [
      "api",
      `repos/${repo}/actions/runs/${runId}`,
      "--jq",
      "{workflow_id,head_branch,head_sha,pull_requests:[.pull_requests[].number]}",
    ],
    run,
  ) as { workflow_id?: unknown; head_branch?: unknown; head_sha?: unknown; pull_requests?: unknown[] } | null
  const workflowId =
    typeof info?.workflow_id === "number" && Number.isInteger(info.workflow_id) && info.workflow_id > 0
      ? info.workflow_id
      : null
  const headBranch = typeof info?.head_branch === "string" && info.head_branch ? cleanLine(info.head_branch) : null
  const headSha = typeof info?.head_sha === "string" && info.head_sha ? cleanLine(info.head_sha) : null
  const rawPr = Array.isArray(info?.pull_requests) ? info.pull_requests[0] : null
  let prNum = typeof rawPr === "number" && Number.isInteger(rawPr) && rawPr > 0 ? rawPr : null
  let deployRange: MergedPrRange | null = null
  let prevAppliedSha: string | null = null
  let prMeta: { title: string; files: string[] } | null = null
  if (prNum === null && workflowId !== null && headBranch && headSha) {
    prevAppliedSha = findPrevProdApplySha(repo, workflowId, headBranch, runIdNum, run)
    if (prevAppliedSha) {
      const range = collectMergedPrsInRange(repo, prevAppliedSha, headSha, run)
      if (range) {
        deployRange = range
        prNum = range.prs[0]!.number
        prMeta = {
          title:
            range.prs.length === 1
              ? range.prs[0]!.title
              : range.prs
                  .map((p) => `#${p.number} ${p.title}`)
                  .join("; ")
                  .slice(0, 200),
          files: range.files,
        }
      }
    }
  }
  if (prNum === null && headSha) {
    const n = ghJson(
      repo,
      ["api", `repos/${repo}/commits/${headSha}/pulls`, "--jq", "[.[]|select(.merged_at!=null)][0].number"],
      run,
    )
    if (typeof n === "number" && Number.isInteger(n) && n > 0) prNum = n
  }
  if (prNum === null && headBranch) {
    const list = ghJson(repo, ["pr", "list", "-R", repo, "--head", headBranch, "--json", "number"], run) as Array<{
      number?: unknown
    }> | null
    const n = Array.isArray(list) ? list[0]?.number : null
    if (typeof n === "number" && Number.isInteger(n) && n > 0) prNum = n
  }
  if (prMeta === null && prNum !== null) {
    prMeta = parsePrMeta(safeRunGh(repo, ["pr", "view", String(prNum), "-R", repo, "--json", "title,files"], run))
  }

  const planLines: string[] = []
  let logExpired = false
  let hasIacJob = false
  let firstNonSkippedJob: string | null = null
  const jobsPayload = ghJson(repo, ["api", `repos/${repo}/actions/runs/${runId}/jobs`], run) as
    { jobs?: unknown } | unknown[] | null
  const jobs = Array.isArray(jobsPayload) ? jobsPayload : Array.isArray(jobsPayload?.jobs) ? jobsPayload.jobs : []
  for (const job of jobs) {
    if (planLines.length >= DEPLOY_MAX_PLAN_LINES) break
    if (!job || typeof job !== "object") continue
    const { name, id, conclusion } = job as { name?: unknown; id?: unknown; conclusion?: unknown }
    if (typeof conclusion === "string" && conclusion.toLowerCase() === "skipped") continue
    if (typeof name === "string") {
      const cleanedName = cleanLine(name)
      if (!firstNonSkippedJob && cleanedName) firstNonSkippedJob = cleanedName
      if (IAC_JOB_RE.test(name)) hasIacJob = true
    }
    if (typeof name !== "string" || !DEPLOY_JOB_RE.test(name) || (typeof id !== "number" && typeof id !== "string"))
      continue
    const logRes = safeRunGh(repo, ["api", "--allow-escape-sequences", `repos/${repo}/actions/jobs/${id}/logs`], run)
    if (logRes.code !== 0) {
      if (LOG_EXPIRED_RE.test(`${logRes.stderr}\n${logRes.stdout}`)) logExpired = true
      continue
    }
    for (const raw of logRes.stdout.split(/\r?\n/)) {
      if (planLines.length >= DEPLOY_MAX_PLAN_LINES) break
      const line = cleanLine(raw.replace(ANSI_RE, "").replace(GHA_TS_RE, ""))
      if (line && (PLAN_COUNTS_RE.test(line) || NO_CHANGES_RE.test(line) || PLAN_RESOURCE_RE.test(line)))
        planLines.push(line)
    }
  }

  if (planLines.length === 0) {
    const noIac = !logExpired && !hasIacJob && firstNonSkippedJob !== null
    recordGate(db, session, "deploy.gate", "unsure", {
      repo,
      run_id: runIdNum,
      pr: prNum,
      plan_summary: null,
      plan_lines: 0,
      p: null,
      unknown: true,
      ...(logExpired ? { log_expired: true } : {}),
      ...(noIac ? { no_iac: true } : {}),
    })
    return {
      kind: "warn",
      envLabel,
      statusLines: logExpired
        ? [`🟡 PLAN: log expired for run ${runId}`, "🟡 JEV: unsure (n/a)"]
        : noIac
          ? [`🟡 PLAN: no IaC plan in this run (${firstNonSkippedJob})`, "🟡 JEV: not asked (n/a)"]
          : [`🟡 PLAN: not found in run ${runId}`, "🟡 JEV: unsure (n/a)"],
    }
  }

  const summaries: string[] = []
  for (const l of planLines) {
    const m = PLAN_COUNTS_RE.exec(l)
    const s = m ? m[1]! : NO_CHANGES_RE.test(l) ? "No changes" : null
    if (s && !summaries.includes(s)) summaries.push(s)
  }
  const planSummary = summaries.length
    ? summaries.join("; ")
    : `${planLines.length} resource change${planLines.length === 1 ? "" : "s"}`
  if (prNum === null) {
    const sha7 = headSha ? headSha.slice(0, 7) : "unknown"
    recordGate(db, session, "deploy.gate", "unsure", {
      repo,
      run_id: runIdNum,
      pr: null,
      plan_summary: planSummary,
      plan_lines: planLines.length,
      p: null,
      no_pr: true,
    })
    return {
      kind: "warn",
      envLabel,
      statusLines: [`🟡 PLAN: ${planSummary} (no PR found for ${sha7})`, "🟡 JEV: not asked (n/a)"],
    }
  }
  const evidencePrNums = deployRange ? deployRange.prs.map((p) => p.number) : [prNum]
  const evidence = collectDeployPrEvidence(repo, evidencePrNums, run)
  const state = serializeDeployState(
    {
      title: prMeta?.title ?? "",
      plan_summary: planSummary,
      plan: planLines,
      ...(prNum !== null ? { pr: prNum } : {}),
      ...(deployRange ? { prs: deployRange.prs } : {}),
      ...(deployRange?.truncated
        ? { prs_truncated: true, prs_total_seen: deployRange.prsTotalSeen, commits_total: deployRange.commitsTotal }
        : {}),
      ...(prevAppliedSha ? { prev_applied_sha: prevAppliedSha } : {}),
      ...(headBranch ? { head_branch: headBranch } : {}),
      ...(headSha ? { head_sha: headSha } : {}),
      files: prMeta?.files ?? [],
      removed_resources: evidence.removed_resources,
      added_resources: evidence.added_resources,
    },
    evidence.pr_details,
  )
  const gate = await evalGateBand(
    db,
    session,
    "deploy.gate",
    DEPLOY_RISK_Q,
    DEPLOY_FACTORS,
    state,
    runJudge,
    {
      repo,
      run_id: runIdNum,
      pr: prNum,
      ...(deployRange ? { prs: deployRange.prs.map((p) => p.number) } : {}),
      ...(deployRange?.truncated
        ? { prs_truncated: true, prs_total_seen: deployRange.prsTotalSeen, commits_total: deployRange.commitsTotal }
        : {}),
      plan_summary: planSummary,
      plan_lines: planLines.length,
    },
    "match",
    {
      warn: (_p, jev) => [
        `🟡 PLAN: ${planSummary}`,
        jev("plan has changes the PR does not explain — check before you tap Yes"),
      ],
      pass: (_p, jev) => [`🟢 PLAN: ${planSummary}`, jev("matches the PR")],
      unsure: (_s, jev) => [`🟡 PLAN: ${planSummary}`, jev("unsure — check before you tap Yes")],
    },
  )
  return gate.kind === "refuse" ? gate : { ...gate, envLabel }
}

async function checkPrApproval(
  db: Database,
  session: string,
  repo: string | null,
  prTarget: string | null,
  run: Gh,
  runJudge: typeof judge,
): Promise<CiGateResult> {
  const resolved = resolvePrTarget(repo, prTarget, run)
  if (!resolved) {
    recordGate(db, session, "review.gate", "unsure", {
      pr: null,
      repo,
      failing: [],
      pending: [],
      none: false,
      p: null,
      unknown: true,
    })
    return { kind: "warn", statusLines: ["🟡 CI: state unknown", "🟡 JEV: unsure (n/a)"] }
  }
  const pr = Number.parseInt(resolved.pr, 10)
  const repoFlags = resolved.repo ? ["-R", resolved.repo] : []
  const checks = parseChecks(
    safeRunGh(resolved.repo, ["pr", "checks", resolved.pr, ...repoFlags, "--json", "name,state,bucket,workflow"], run),
  )
  const meta = parsePrMeta(
    safeRunGh(resolved.repo, ["pr", "view", resolved.pr, ...repoFlags, "--json", "title,files"], run),
  )
  const summary = checks !== null ? summarizeChecks(checks) : null
  const failing = summary?.failing ?? []
  const pending = summary?.pending ?? []
  const none = summary?.none ?? false
  const allNames = [...failing, ...pending]
  const ciStatusLine = checks === null ? "🟡 CI: state unknown" : formatCiStatusLine(failing, pending, none)
  if (failing.length > 0) {
    const msg = redCiMessage(pr, failing)
    recordGate(
      db,
      session,
      "review.gate",
      "refuse",
      { pr, repo: resolved.repo, failing, pending, none, p: null, red: true },
      msg,
    )
    return { kind: "refuse", message: msg }
  }
  if (!meta) {
    recordGate(db, session, "review.gate", "unsure", {
      pr,
      repo: resolved.repo,
      failing,
      pending,
      none,
      p: null,
      unknown: true,
    })
    return { kind: "warn", statusLines: [ciStatusLine, "🟡 JEV: unsure (n/a)"] }
  }

  const ciPart =
    checks === null
      ? "CI unknown"
      : allNames.length > 0
        ? `CI ${formatCiCounts(failing, pending)}`
        : none
          ? "no checks ran"
          : "CI green"
  const reviewSummary = `${ciPart}, ${meta.files.length} files`
  const state = JSON.stringify({
    title: meta.title,
    ...(checks === null
      ? { ci_unknown: true }
      : {
          failing,
          pending,
          passing: summary!.passing,
          ...(summary!.workflows.length ? { workflows: summary!.workflows } : {}),
          no_checks_ran: none,
        }),
    files: meta.files,
  })
  return evalGateBand(
    db,
    session,
    "review.gate",
    REVIEW_RISK_Q,
    REVIEW_FACTORS,
    state,
    runJudge,
    { pr, repo: resolved.repo, failing, pending, none },
    "clean",
    {
      warn: (_p, jev) => [
        ciStatusLine,
        jev(`PR #${pr} has a reason not to approve (${reviewSummary}) — check before you tap Yes`),
      ],
      pass: (_p, jev) => [ciStatusLine, jev("looks clean")],
      unsure: (_s, jev) => [ciStatusLine, jev("unsure — check before you tap Yes")],
    },
  )
}

async function runApprovalGate(
  db: Database,
  session: string,
  args: string[],
  gh: ParsedGhArgs | null,
  repo: string | null,
  run: Gh,
  runJudge: typeof judge,
): Promise<CiGateResult> {
  if (args[0] === "pr" && gh?.prSubcmd === "merge") {
    const resolved = resolvePrTarget(repo, gh.prTarget, run)
    if (!resolved) {
      recordGate(db, session, "ci.gate", "unsure", {
        pr: null,
        repo,
        failing: [],
        pending: [],
        none: false,
        p: null,
        unknown: true,
      })
      return { kind: "warn", statusLines: ["🟡 CI: state unknown", "🟡 JEV: unsure (n/a)"] }
    }
    return checkMergeCi(
      db,
      session,
      resolved.repo,
      resolved.pr,
      run,
      runJudge,
      gh.flags.has("--delete-branch"),
      gh.flags.has("--admin"),
    )
  }
  if (args[0] === "pr" && gh?.prSubcmd === "review" && gh.flags.has("--approve")) {
    return checkPrApproval(db, session, repo, gh.prTarget, run, runJudge)
  }
  if (args[0] === "api") {
    const api = parseGhApiArgs(args)
    if (api.hasInput || api.hasAtFile) {
      return {
        kind: "refuse",
        message:
          "Refused: opaque file payloads (--input or @file) are not allowed in `gh api` through approve_command. Pass literal inline `-f`/`-F` fields so Alex can inspect them.",
      }
    }
    const deploy = parseDeployApproval(args)
    if (deploy) return checkDeployApproval(db, session, deploy.repo, deploy.runId, run, runJudge, deploy.environmentIds)
    if (GH_API_WRITE_METHODS.has(api.effectiveMethod) && api.path) {
      const prMerge = REST_PR_MERGE_RE.exec(api.path)
      if (prMerge) return checkMergeCi(db, session, prMerge[1]!, prMerge[2]!, run, runJudge, false)
      if (REST_REPO_MERGE_RE.test(api.path)) {
        return {
          kind: "refuse",
          message: "Refused: use `gh pr merge` instead of `gh api .../merges` so CI and conflict checks can run.",
        }
      }
      const prReview = REST_PR_REVIEW_RE.exec(api.path)
      if (prReview) return checkPrApproval(db, session, prReview[1]!, prReview[2]!, run, runJudge)
      if (GRAPHQL_PATH_RE.test(api.path) && api.fields.some((f) => GRAPHQL_SENSITIVE_RE.test(f.value))) {
        return {
          kind: "refuse",
          message:
            "Refused: use `gh pr merge`, `gh pr review`, or the REST pending_deployments endpoint instead of GraphQL so pre-approval checks can run.",
        }
      }
    }
  }
  return { kind: "green" }
}

function extractPrBodyFiles(args: string[], subcmd: string | null): string[] {
  if (args[0] !== "pr" || (subcmd !== "merge" && subcmd !== "review")) return []
  const spec = subcmd === "merge" ? PR_MERGE_SPEC : PR_REVIEW_SPEC
  const files: string[] = []
  let i = 1
  for (; i < args.length; i++) {
    const a = args[i]!
    if (a === "--") return files
    const m = matchRepoArg(args, i)
    if (m) {
      i = m.nextIdx
      continue
    }
    if (a.startsWith("-")) continue
    i++
    break
  }
  let afterDoubleDash = false
  for (; i < args.length; i++) {
    const a = args[i]!
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true
      continue
    }
    if (afterDoubleDash || !a.startsWith("-") || a === "-") continue
    if (a.startsWith("--")) {
      const eq = a.indexOf("=")
      const name = eq === -1 ? a : a.slice(0, eq)
      const hasEq = eq !== -1
      if (name === "--body-file") {
        const val = hasEq ? a.slice(eq + 1) : args[++i]
        if (val) files.push(val)
      } else if (!hasEq && spec.valueLong.has(name)) {
        i++
      }
      continue
    }
    const s = a.slice(1)
    for (let j = 0; j < s.length; j++) {
      const ch = s[j]!
      if (spec.valueShort.has(ch)) {
        const rest = s.slice(j + 1)
        const val = rest.length > 0 ? (rest.startsWith("=") ? rest.slice(1) : rest) : args[++i]
        if (ch === "F" && val) files.push(val)
        break
      }
      if (s[j + 1] === "=") break
    }
  }
  return files
}

function hasMatchHeadCommit(args: string[]): boolean {
  for (const a of args) {
    if (a === "--") break
    if (a === "--match-head-commit" || a.startsWith("--match-head-commit=")) return true
  }
  return false
}

function computeStateBinding(
  opts: {
    isGit: boolean
    gitParsed: Extract<GitParseResult, { ok: true }> | null
    args: string[]
    gh: ParsedGhArgs | null
    repo: string | null
  },
  run: Gh,
  runGit: Git,
): { ok: true; tag: string | null; headSha?: string; prWhat?: string } | { ok: false; reason: string } {
  const parts: string[] = []
  let headSha: string | undefined
  let prWhat: string | undefined

  if (opts.isGit && opts.gitParsed) {
    if (opts.gitParsed.action === "branch-delete") {
      const tip = runGit(["-C", opts.gitParsed.repo, "rev-parse", "--verify", `refs/heads/${opts.gitParsed.branch}`])
      const sha = tip.code === 0 ? tip.stdout.trim() : ""
      if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
        return { ok: false, reason: `could not resolve commit SHA for branch '${opts.gitParsed.branch}'` }
      }
      parts.push(`git:${sha}`)
    } else {
      const head = runGit(["-C", opts.gitParsed.path, "rev-parse", "--verify", "HEAD"])
      const st = runGit([
        "-C",
        opts.gitParsed.path,
        "-c",
        "color.status=never",
        "status",
        "--short",
        "--untracked-files=all",
      ])
      const diff = runGit(["-C", opts.gitParsed.path, "-c", "color.diff=never", "diff", "HEAD"])
      const h = createHash("sha256")
        .update(head.code === 0 ? head.stdout.trim() : "")
        .update("\0")
        .update(st.code === 0 ? st.stdout : "")
        .update("\0")
        .update(diff.code === 0 ? diff.stdout : "")
        .digest("hex")
        .slice(0, 16)
      parts.push(`git:${h}`)
    }
  } else {
    let prRef: { pr: string; repo: string | null } | null = null
    if (opts.args[0] === "pr" && opts.gh?.prSubcmd === "merge") {
      prRef = resolvePrTarget(opts.repo, opts.gh.prTarget, run)
    } else if (opts.args[0] === "api") {
      const api = parseGhApiArgs(opts.args)
      if (GH_API_WRITE_METHODS.has(api.effectiveMethod) && api.path) {
        const m = REST_PR_MERGE_RE.exec(api.path)
        if (m) prRef = { repo: m[1]!, pr: m[2]! }
      }
    }
    if (prRef) {
      const repoFlags = prRef.repo ? ["-R", prRef.repo] : []
      const j = ghJson(
        prRef.repo,
        ["pr", "view", prRef.pr, ...repoFlags, "--json", "headRefOid,title,author,changedFiles,additions,deletions"],
        run,
      ) as {
        headRefOid?: unknown
        title?: unknown
        author?: unknown
        changedFiles?: unknown
        additions?: unknown
        deletions?: unknown
      } | null
      if (typeof j?.headRefOid === "string" && /^[0-9a-f]{7,40}$/i.test(j.headRefOid)) {
        headSha = j.headRefOid
        parts.push(`sha:${headSha}`)
        // Only treat PR metadata as verified when it came from a response bound to a valid head commit SHA.
        prWhat = formatPrWhat(j)
      }
    }
    for (const f of extractPrBodyFiles(opts.args, opts.gh?.prSubcmd ?? null)) {
      if (f === "-") return { ok: false, reason: "stdin ('-') is not allowed for --body-file in approve_command" }
      try {
        const digest = createHash("sha256").update(readFileSync(f)).digest("hex").slice(0, 16)
        parts.push(`file:${digest}`)
      } catch {
        return { ok: false, reason: `cannot read input file: ${f}` }
      }
    }
  }

  return {
    ok: true,
    tag: parts.length ? parts.join(",") : null,
    ...(headSha ? { headSha } : {}),
    ...(prWhat ? { prWhat } : {}),
  }
}

interface ActiveWorkstream {
  id: string
  title: string | null
  objective: string | null
}

function activeWorkstream(db: Database, session: string): ActiveWorkstream | null {
  return (
    (db
      .query(
        "select id, title, objective from workstreams where owner_session_id = ? and coalesce(state, '') != 'done' order by updated_at desc, id desc limit 1",
      )
      .get(session) as ActiveWorkstream | null) ?? null
  )
}

function mergeRefFromApproved(dataJson: string | null): string | null {
  if (!dataJson) return null
  try {
    const d = JSON.parse(dataJson) as { argv?: unknown; command?: unknown; repo?: unknown }
    let argv: string[] | null = null
    if (Array.isArray(d.argv) && d.argv.every((x) => typeof x === "string")) {
      argv = d.argv as string[]
    } else if (typeof d.command === "string") {
      const tok = tokenizeCommand(d.command)
      if (tok.ok) argv = tok.argv
    }
    if (!argv || argv[0] !== "gh" || argv[1] !== "pr") return null
    const parsed = parseGhArgs(argv.slice(1))
    if (parsed.prSubcmd !== "merge") return null
    const effectiveRepo = typeof d.repo === "string" && d.repo ? d.repo : parsed.repo
    const target = parsed.prTarget
    if (target) {
      const m = PR_URL_RE.exec(target)
      if (m) return `${m[1]}#${m[2]}`
    }
    return formatPrTarget(effectiveRepo, target)
  } catch {
    return null
  }
}

function multiMergeWarning(db: Database, ws: ActiveWorkstream): string | null {
  const rows = db
    .query(
      "select data_json from journal where event = 'command.approved' and json_extract(data_json, '$.workstream_id') = ? order by seq asc",
    )
    .all(ws.id) as { data_json: string | null }[]
  const earlier: string[] = []
  for (const r of rows) {
    const ref = mergeRefFromApproved(r.data_json)
    if (ref) earlier.push(ref)
  }
  if (earlier.length === 0) return null
  const obj = cleanLine(ws.objective || ws.title || ws.id)
  return `Why not the same PR? This is merge #${earlier.length + 1} for objective "${obj}". Earlier: ${earlier.join(", ")}.`
}

function checkDanglingSymlink(p: string): { ok: true; linkTarget: string } | { ok: false; reason: string } {
  let lst: ReturnType<typeof lstatSync>
  try {
    lst = lstatSync(p)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    return { ok: false, reason: code === "ENOENT" ? "not found" : `cannot inspect path (${code ?? "error"})` }
  }
  if (!lst.isSymbolicLink()) return { ok: false, reason: "not a symlink" }
  try {
    statSync(p)
    return { ok: false, reason: "target exists" }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code !== "ENOENT") return { ok: false, reason: `target not missing (${code ?? "error"})` }
  }
  let linkTarget = "<unknown>"
  try {
    linkTarget = readlinkSync(p)
  } catch {}
  return { ok: true, linkTarget }
}

function runRmDanglingLink(
  db: Database,
  session: string,
  tok: Extract<TokenizeResult, { ok: true }>,
  why: string | undefined,
  callerWhat: string | undefined,
): { ok: boolean; message: string; code?: number; output?: string } {
  if (tok.argv.slice(1).some((arg) => arg.startsWith("-"))) {
    return { ok: false, message: "Refused: flags not allowed for `rm`." }
  }
  if (tok.argv.length !== 2) {
    return { ok: false, message: "Refused: `rm` accepts one absolute path only." }
  }
  const p = tok.argv[1]!
  if (!p || !isAbsolute(p)) {
    return { ok: false, message: "Refused: one absolute path only." }
  }
  if (p.endsWith("/") || normalize(p) !== p) {
    return { ok: false, message: "Refused: path must be normalized (no `.`, `..`, or trailing `/`)." }
  }

  let homeReal: string
  try {
    homeReal = realpathSync(process.env.HOME || homedir())
  } catch {
    return { ok: false, message: "Refused: $HOME could not be resolved." }
  }

  let parentReal: string
  try {
    parentReal = realpathSync(dirname(p))
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    return {
      ok: false,
      message:
        code === "ENOENT" ? "Refused: not found." : `Refused: cannot resolve parent directory (${code ?? "error"}).`,
    }
  }
  const inHome = parentReal === homeReal || parentReal.startsWith(homeReal === "/" ? "/" : `${homeReal}${sep}`)
  if (!inHome) {
    return { ok: false, message: "Refused: outside $HOME." }
  }

  const check = checkDanglingSymlink(p)
  if (!check.ok) return { ok: false, message: `Refused: ${check.reason}.` }

  seed(db)
  const autoMode = mode(db, "cleanup-auto")
  if (autoMode === "off") {
    return { ok: false, message: "Refused: cleanup-auto rule is off." }
  }
  if (autoMode === "advise") {
    upsertSession(db, { id: session, tool: "unknown" })
    append(db, {
      session_id: session,
      event: "cleanup.auto_eligible",
      outcome: "allow",
      rule_id: "cleanup-auto",
      data: {
        kind: "dangling_link" satisfies CleanupKind,
        target: p,
        would_auto: true,
        proof: "dangling_symlink_under_home",
      },
    })
    return { ok: false, message: "Refused: cleanup-auto rule is in advise mode." }
  }
  if (autoMode !== "enforce") {
    return { ok: false, message: `Refused: cleanup-auto rule mode is ${autoMode}.` }
  }
  if (countRecentAutoCleanups(db) >= CLEANUP_AUTO_HOURLY_CAP) {
    upsertSession(db, { id: session, tool: "unknown" })
    append(db, {
      session_id: session,
      event: "cleanup.auto_skipped",
      outcome: "deny",
      rule_id: "cleanup-auto",
      data: {
        kind: "dangling_link" satisfies CleanupKind,
        target: p,
        reason: "hourly_cap",
      },
    })
    return { ok: false, message: "Refused: cleanup-auto hourly cap reached." }
  }

  // Re-check lstat and dangling state right before unlink to narrow TOCTOU.
  const recheck = checkDanglingSymlink(p)
  if (!recheck.ok) return { ok: false, message: `Refused: ${recheck.reason}.` }

  try {
    unlinkSync(p)
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e)
    return { ok: false, message: `Refused: unlink failed (${err}).` }
  }

  const msg = `Deleted dangling symlink ${p} -> ${recheck.linkTarget} (target missing).`
  upsertSession(db, { id: session, tool: "unknown" })
  append(db, {
    session_id: session,
    event: "cleanup.auto",
    outcome: "allow",
    rule_id: "cleanup-auto",
    data: {
      kind: "dangling_link" satisfies CleanupKind,
      target: p,
      link_target: recheck.linkTarget,
      proof: "dangling_symlink_under_home",
    },
  })
  append(db, {
    session_id: session,
    event: "command.approved",
    outcome: "allow",
    data: {
      action_kind: "cleanup",
      command: tok.trimmed,
      argv: tok.argv,
      auto: true,
      cleanup_kind: "dangling_link" satisfies CleanupKind,
      cleanup_proof: "dangling_symlink_under_home",
      ...(why ? { reason: why } : {}),
      ...(callerWhat ? { what: callerWhat } : {}),
    },
  })
  append(db, {
    session_id: session,
    event: "command.done",
    outcome: "allow",
    data: {
      command: tok.trimmed,
      argv: tok.argv,
      code: 0,
      output: msg,
    },
  })
  return { ok: true, code: 0, message: msg, output: msg }
}

export async function approveCommand(
  server: Server | undefined,
  db: Database,
  a: { session: string; command: string; reason?: string; what?: string },
  run: Gh = spawnGh,
  runGit: Git = spawnGit,
  runJudge: typeof judge = judge,
): Promise<{
  ok: boolean
  message: string
  code?: number
  output?: string
  state?: string
  needs_question?: boolean
  questions?: OfferQuestion[]
}> {
  const tok = tokenizeCommand(a.command)
  if (!tok.ok) return { ok: false, message: `Refused: ${tok.reason}.` }

  const why = sanitizeReason(a.reason)
  const callerWhat = sanitizeReason(a.what)
  let trimmed: string
  let argv: string[]
  let args: string[]
  let repo: string | null = null
  let gh: ParsedGhArgs | null = null
  let isGit = false
  let gitParsed: Extract<GitParseResult, { ok: true }> | null = null
  let gitReading = ""
  let gitDetails: string[] = []

  if (tok.argv[0] === "gh") {
    const parsed = parseGhCommand(a.command)
    if (!parsed.ok) return { ok: false, message: `Refused: ${parsed.reason}.` }
    ;({ trimmed, argv, args } = parsed)
    // A gh command the shell guard allows (pr create, issue, comment, rerun) needs no Yes from Alex: send it back.
    // A long-wait gh command (gh run watch, gh pr checks --watch) is never approval-eligible: refuse with its reason.
    const shellHit = checkShell(trimmed, shellCtx(tmpdir()))
    if (!shellHit) {
      return {
        ok: false,
        message: "Not needed: the shell guard allows this command. Run it in your shell; do not ask Alex.",
      }
    }
    if (shellHit.ruleId === "long-wait") {
      return { ok: false, message: `Refused: ${shellHit.message}` }
    }
    gh = parseGhArgs(args)
    repo = gh.repo
  } else if (tok.argv[0] === "git") {
    const parsed = parseGitCommand(a.command)
    if (!parsed.ok) return { ok: false, message: `Refused: ${parsed.reason}.` }
    const prep = prepareGitCommand(parsed, runGit)
    if (!prep.ok) return { ok: false, message: `Refused: ${prep.reason}.` }
    ;({ trimmed, argv, args } = parsed)
    gitParsed = parsed
    repo = parsed.repo
    isGit = true
    gitReading = prep.reading
    gitDetails = prep.details
  } else if (tok.argv[0] === "rm") {
    return runRmDanglingLink(db, a.session, tok, why, callerWhat)
  } else {
    return { ok: false, message: "Refused: first word must be `gh`, `git`, or `rm`." }
  }

  const isRestPrMerge =
    !isGit &&
    args[0] === "api" &&
    (() => {
      const api = parseGhApiArgs(args)
      return GH_API_WRITE_METHODS.has(api.effectiveMethod) && !!api.path && REST_PR_MERGE_RE.test(api.path)
    })()
  const isMerge = (!isGit && args[0] === "pr" && gh?.prSubcmd === "merge") || isRestPrMerge
  const ws = activeWorkstream(db, a.session)
  const multiMergeLine = isMerge && ws ? multiMergeWarning(db, ws) : null

  const state = computeStateBinding({ isGit, gitParsed, args, gh, repo }, run, runGit)
  if (!state.ok) return { ok: false, message: `Refused: ${state.reason}.` }
  const makeTarget = (cmdText: string) => (state.tag ? `cmd ${cmdText} [${state.tag}]` : `cmd ${cmdText}`)
  const whatLine = combineWhat(state.prWhat, callerWhat)
  const whatSuffix = whatLine ? ` — ${whatLine}` : ""

  const buildWhatSection = (envLabel?: string): string => {
    if (isGit) {
      const head = `🧹 WHAT: ${gitReading}${whatSuffix}`
      return gitDetails.length ? `${head}\n${gitDetails.join("\n")}` : head
    }
    if (args[0] === "pr" && gh?.prSubcmd === "merge") {
      return `🔀 WHAT: ${formatGhCommand(args, gh, repo)}${whatSuffix}`
    }
    if (args[0] === "pr" && gh?.prSubcmd === "review" && gh.flags.has("--approve")) {
      return `✅ WHAT: ${formatGhCommand(args, gh, repo)}${whatSuffix}`
    }
    if (args[0] === "api") {
      const deploy = parseDeployApproval(args)
      if (deploy) {
        return `🚀 WHAT: Approve ${envLabel || "deploy"} on ${deploy.repo} run ${deploy.runId}${whatSuffix}`
      }
      const api = parseGhApiArgs(args)
      if (GH_API_WRITE_METHODS.has(api.effectiveMethod) && api.path) {
        const prMerge = REST_PR_MERGE_RE.exec(api.path)
        if (prMerge) return `🔀 WHAT: Merge ${prMerge[1]}#${prMerge[2]} (API ${api.effectiveMethod})${whatSuffix}`
        const prReview = REST_PR_REVIEW_RE.exec(api.path)
        if (prReview) return `✅ WHAT: APPROVE review on ${prReview[1]}#${prReview[2]}${whatSuffix}`
      }
      const reading = formatGhCommand(args, gh!, repo)
      const fieldsSummary = formatApiFieldsSummary(api.fields)
      return `⚡ WHAT: ${reading}${fieldsSummary}${whatSuffix}`
    }
    return `⚡ WHAT: ${formatGhCommand(args, gh!, repo)}${whatSuffix}`
  }

  // Prompt layout: WHAT first, then WHY (when present), then WARNING/CI/PLAN/JEV status lines on adjacent lines.
  const buildPrompt = (extraLines: string[], envLabel?: string): string => {
    const sections = [buildWhatSection(envLabel)]
    if (why) sections.push(`💡 WHY: ${why}`)
    const statusLines = [multiMergeLine ? `🟡 WARNING: ${multiMergeLine}` : null, ...extraLines].filter(
      (x): x is string => Boolean(x),
    )
    if (statusLines.length > 0) sections.push(statusLines.join("\n"))
    return sections.join("\n\n")
  }

  const applyStrip = (info: StripDeleteBranchInfo): string => {
    args = stripDeleteBranch(args)
    argv = ["gh", ...args]
    trimmed = formatCommand(argv)
    gh = parseGhArgs(args)
    repo = gh.repo
    recordGate(db, a.session, "ci.gate", "strip", {
      pr: info.pr,
      repo: info.repo,
      base_branch: info.baseBranch,
      merge_queue_delete_branch_stripped: true,
    })
    return `Note: stripped --delete-branch (merge queue enabled on ${info.baseBranch}).`
  }

  let approvedMessage = buildPrompt([])
  let tokenId: string | undefined
  type AutoMerged = { p: number; complete: number; factors: Record<string, number>; headSha: string }
  type AutoDeployed = { env: string; dev: PlanCounts; prod: PlanCounts; p: number }
  type AutoCleaned = {
    kind: CleanupKind
    repo: string
    target: string
    proof: string
    linkedTarget?: LinkedTarget
  }
  let autoMerged: AutoMerged | null = null
  let autoDeployed: AutoDeployed | null = null
  let autoCleaned: AutoCleaned | null = null
  let autoCleanupRefusal: string | null = null

  const tryAutoMerge = async (gate: CiGateResult, extraLines: string[]): Promise<boolean> => {
    if (!isMerge || gate.kind !== "green") return false
    seed(db)
    const autoMode = mode(db, "auto-merge")
    if (autoMode !== "enforce" && autoMode !== "advise") return false
    const effectiveRepo = gate.repo ?? repo
    const effectivePr = gate.pr ? String(gate.pr) : null
    if (!effectiveRepo || !effectivePr || !isAutoMergeRepo(effectiveRepo)) return false

    const res = await evaluateAutoMerge(db, {
      session: a.session,
      repo: effectiveRepo,
      pr: effectivePr,
      admin: Boolean(gh?.flags.has("--admin")),
      run,
      runJudge,
      objective: ws?.objective ?? ws?.title ?? null,
    })

    if (autoMode === "advise") {
      upsertSession(db, { id: a.session, tool: "unknown" })
      append(db, {
        session_id: a.session,
        event: "merge.auto_eligible",
        outcome: "allow",
        rule_id: "auto-merge",
        data: {
          repo: effectiveRepo,
          pr: Number(effectivePr),
          would_auto_merge: res.decision === "approve",
          ...(res.decision === "skip" ? { reason: res.reason } : {}),
          ...(res.p !== undefined ? { p: res.p } : {}),
          ...(res.complete !== undefined ? { complete: res.complete } : {}),
          ...(res.factors !== undefined ? { factors: res.factors } : {}),
          ...(res.decision === "approve" ? { head_sha: res.headSha } : {}),
        },
      })
      return false
    }

    if (res.decision === "approve") {
      const pinnedArgs = withMatchHeadCommit(args, res.headSha)
      if (pinnedArgs) {
        args = pinnedArgs
        argv = ["gh", ...args]
        trimmed = formatCommand(argv)
        gh = parseGhArgs(args)
        repo = gh.repo ?? effectiveRepo
        approvedMessage = buildPrompt(extraLines, gate.envLabel)
        upsertSession(db, { id: a.session, tool: "unknown" })
        append(db, {
          session_id: a.session,
          event: "merge.auto",
          outcome: "allow",
          rule_id: "auto-merge",
          data: {
            repo: effectiveRepo,
            pr: Number(effectivePr),
            head_sha: res.headSha,
            p: res.p,
            complete: res.complete,
            factors: res.factors,
            files_count: res.filesCount,
            lines: res.lines,
            admin: Boolean(gh?.flags.has("--admin")),
          },
        })
        autoMerged = { p: res.p, complete: res.complete, factors: res.factors, headSha: res.headSha }
        return true
      }
      upsertSession(db, { id: a.session, tool: "unknown" })
      append(db, {
        session_id: a.session,
        event: "merge.auto_skipped",
        outcome: "allow",
        rule_id: "auto-merge",
        data: {
          repo: effectiveRepo,
          pr: Number(effectivePr),
          reason: "head_sha_mismatch",
          p: res.p,
          complete: res.complete,
        },
      })
      return false
    }

    upsertSession(db, { id: a.session, tool: "unknown" })
    append(db, {
      session_id: a.session,
      event: "merge.auto_skipped",
      outcome: "allow",
      rule_id: "auto-merge",
      data: {
        repo: effectiveRepo,
        pr: Number(effectivePr),
        reason: res.reason,
        ...(res.p !== undefined ? { p: res.p } : {}),
        ...(res.complete !== undefined ? { complete: res.complete } : {}),
        ...(res.factors !== undefined ? { factors: res.factors } : {}),
      },
    })
    if (res.reason === "jev_incomplete" && res.complete !== undefined) {
      extraLines.push(`🟡 JEV: skipped auto-merge — not sure this PR is complete (${res.complete.toFixed(2)})`)
    }
    return false
  }

  const tryAutoDeploy = async (gate: CiGateResult, extraLines: string[]): Promise<boolean> => {
    if (isGit || args[0] !== "api" || gate.kind === "refuse") return false
    const deploy = parseDeployApproval(args)
    if (!deploy) return false
    seed(db)
    const autoMode = mode(db, "deploy-auto")
    if (autoMode !== "enforce" && autoMode !== "advise") return false

    const res = await evaluateDeployAuto(db, {
      session: a.session,
      repo: deploy.repo,
      runId: deploy.runId,
      requestedEnvIds: deploy.environmentIds,
      path: deploy.path,
      args,
      jevP: gate.jevP ?? null,
      jevSource: gate.jevSource ?? null,
      run,
    })

    const runIdNum = Number.parseInt(deploy.runId, 10)
    if (autoMode === "advise") {
      upsertSession(db, { id: a.session, tool: "unknown" })
      append(db, {
        session_id: a.session,
        event: "deploy.auto_eligible",
        outcome: "allow",
        rule_id: "deploy-auto",
        data: {
          repo: deploy.repo,
          run_id: runIdNum,
          would_auto_approve: res.decision === "approve",
          ...(res.decision === "skip"
            ? { reason: res.reason }
            : { env: res.env, dev: res.dev, prod: res.prod, p: res.p }),
        },
      })
      return false
    }

    if (res.decision === "approve") {
      approvedMessage = buildPrompt(extraLines, gate.envLabel)
      upsertSession(db, { id: a.session, tool: "unknown" })
      append(db, {
        session_id: a.session,
        event: "deploy.auto",
        outcome: "allow",
        rule_id: "deploy-auto",
        data: {
          repo: deploy.repo,
          run_id: runIdNum,
          env: res.env,
          dev: res.dev,
          prod: res.prod,
          p: res.p,
        },
      })
      autoDeployed = { env: res.env, dev: res.dev, prod: res.prod, p: res.p }
      return true
    }

    upsertSession(db, { id: a.session, tool: "unknown" })
    append(db, {
      session_id: a.session,
      event: "deploy.auto_skipped",
      outcome: "allow",
      rule_id: "deploy-auto",
      data: {
        repo: deploy.repo,
        run_id: runIdNum,
        reason: res.reason,
      },
    })
    extraLines.push(`🟡 AUTO: skipped — ${res.reason}`)
    return false
  }

  const tryAutoCleanup = async (extraLines: string[], envLabel?: string): Promise<boolean> => {
    const remoteDel = !isGit ? parseRemoteBranchDelete(args) : null
    if ((!isGit || !gitParsed) && !remoteDel) return false
    seed(db)
    const autoMode = mode(db, "cleanup-auto")
    if (autoMode !== "enforce" && autoMode !== "advise") return false

    const res = await evaluateCleanupAuto(
      db,
      remoteDel
        ? {
            kind: "remote_branch_delete",
            repo: remoteDel.repo,
            branch: remoteDel.branch,
            argsAllowed: remoteDel.argsAllowed,
            run,
          }
        : gitParsed!.action === "branch-delete"
          ? { kind: "branch_delete", repo: gitParsed!.repo, branch: gitParsed!.branch, run, runGit }
          : {
              kind: "worktree_remove",
              repo: gitParsed!.repo,
              path: gitParsed!.path,
              run,
              runGit,
              session: a.session,
            },
    )

    if (autoMode === "advise") {
      upsertSession(db, { id: a.session, tool: "unknown" })
      append(db, {
        session_id: a.session,
        event: "cleanup.auto_eligible",
        outcome: "allow",
        rule_id: "cleanup-auto",
        data: {
          kind: res.kind,
          repo: res.repo,
          target: res.target,
          would_auto: res.decision === "approve",
          ...(res.decision === "skip" ? { reason: res.reason } : { proof: res.proof }),
        },
      })
      return false
    }

    if (res.decision === "approve") {
      if (res.kind === "worktree_remove") {
        // Recheck ownership, linked identity and the full proof after the fetch, immediately before running.
        const drift = !res.linkedTarget
          ? "target_changed"
          : (() => {
              const proofGit = cleanupProofGit(runGit)
              const proof = proveWorktreeRemoval({ repo: res.repo, worktreePath: res.target, runGit: proofGit })
              if (!proof.ok) return proof.reason
              const after = captureLinkedTarget({ repo: res.repo, worktreePath: res.target, runGit: proofGit })
              if (!after.ok) return after.reason
              if (!sameLinkedTarget(res.linkedTarget, after.target)) return "target_changed"
              if (hasActiveOtherOwner(db, res.target, a.session)) return "active_owner"
              return null
            })()
        if (drift) {
          upsertSession(db, { id: a.session, tool: "unknown" })
          append(db, {
            session_id: a.session,
            event: "cleanup.auto_skipped",
            outcome: "deny",
            rule_id: "cleanup-auto",
            reason: drift,
            data: { kind: res.kind, repo: res.repo, target: res.target, reason: drift },
          })
          autoCleanupRefusal = `Refused: worktree changed before cleanup (${drift}). Inspect and ask again.`
          return false
        }
      }
      approvedMessage = buildPrompt(extraLines, envLabel)
      upsertSession(db, { id: a.session, tool: "unknown" })
      append(db, {
        session_id: a.session,
        event: "cleanup.auto",
        outcome: "allow",
        rule_id: "cleanup-auto",
        data: {
          kind: res.kind,
          repo: res.repo,
          target: res.target,
          proof: res.proof,
        },
      })
      autoCleaned = {
        kind: res.kind,
        repo: res.repo,
        target: res.target,
        proof: res.proof,
        ...(res.kind === "worktree_remove" && res.linkedTarget ? { linkedTarget: res.linkedTarget } : {}),
      }
      return true
    }

    upsertSession(db, { id: a.session, tool: "unknown" })
    append(db, {
      session_id: a.session,
      event: "cleanup.auto_skipped",
      outcome: "allow",
      rule_id: "cleanup-auto",
      data: {
        kind: res.kind,
        repo: res.repo,
        target: res.target,
        reason: res.reason,
      },
    })
    extraLines.push(`🟡 AUTO: skipped — ${res.reason}`)
    return false
  }

  const buildApprovalMeta = (opts?: { gate?: CiGateResult; envLabel?: string }): ApprovalMeta => {
    if (isGit && gitParsed) {
      return {
        action_kind: "cleanup",
        repo: gitParsed.repo,
        ...(gitParsed.action === "branch-delete" ? { branch: gitParsed.branch } : {}),
      }
    }
    const prFromTarget = (t: string | null | undefined): number | null => {
      if (!t) return null
      if (/^\d+$/.test(t)) return Number.parseInt(t, 10)
      const u = PR_URL_RE.exec(t)
      return u ? Number.parseInt(u[2]!, 10) : null
    }
    if (args[0] === "pr" && gh?.prSubcmd === "merge") {
      const pr = opts?.gate?.kind === "green" && opts.gate.pr != null ? opts.gate.pr : prFromTarget(gh.prTarget)
      const effectiveRepo = (opts?.gate?.kind === "green" ? opts.gate.repo : null) ?? repo
      return { action_kind: "merge", repo: effectiveRepo, pr }
    }
    if (args[0] === "pr" && gh?.prSubcmd === "review") {
      return { action_kind: "review", repo, pr: prFromTarget(gh.prTarget) }
    }
    if (args[0] === "api") {
      const deploy = parseDeployApproval(args)
      if (deploy) {
        const runIdNum = Number.parseInt(deploy.runId, 10)
        return {
          action_kind: "deploy",
          repo: deploy.repo,
          run_id: Number.isFinite(runIdNum) ? runIdNum : null,
          env: autoDeployed?.env ?? opts?.envLabel ?? null,
        }
      }
      const remoteDel = parseRemoteBranchDelete(args)
      if (remoteDel) {
        return { action_kind: "cleanup", repo: remoteDel.repo, branch: remoteDel.branch }
      }
      const api = parseGhApiArgs(args)
      if (GH_API_WRITE_METHODS.has(api.effectiveMethod) && api.path) {
        const prMerge = REST_PR_MERGE_RE.exec(api.path)
        if (prMerge) return { action_kind: "merge", repo: prMerge[1]!, pr: Number.parseInt(prMerge[2]!, 10) }
        const prReview = REST_PR_REVIEW_RE.exec(api.path)
        if (prReview) return { action_kind: "review", repo: prReview[1]!, pr: Number.parseInt(prReview[2]!, 10) }
      }
    }
    return { action_kind: "other", repo }
  }

  let matchedStripped = false
  let strippedArgs: string[] | undefined
  let strippedArgv: string[] | undefined
  let strippedTrimmed: string | undefined
  let lastGate: CiGateResult | undefined
  let lastEnvLabel: string | undefined

  const confirmOut = await confirmOrOffer(server, db, a.session, {
    kind: "merge",
    header: "Run command",
    yesLabel: "Yes, run it",
    yesDescription: "Runs this exact command once, now.",
    toolName: "approve_command",
    retryArg: "command",
    mintGrant: false,
    declineEvent: "command.declined",
    failEvent: "command.failed",
    extraEventData: () => ({ command: trimmed, argv }),
    checkGrant: (isQuestion) => {
      if (!isQuestion) return null
      const target = makeTarget(trimmed)
      const direct = holds(db, { kind: "merge", session: a.session, target })
      if (direct) return direct
      if (isMerge && gh?.flags.has("--delete-branch")) {
        strippedArgs = stripDeleteBranch(args)
        strippedArgv = ["gh", ...strippedArgs]
        strippedTrimmed = formatCommand(strippedArgv)
        const strippedToken = holds(db, { kind: "merge", session: a.session, target: makeTarget(strippedTrimmed) })
        if (strippedToken) {
          matchedStripped = true
          return strippedToken
        }
      }
      return null
    },
    useGrant: async (token) => {
      if (matchedStripped && strippedArgs && strippedArgv && strippedTrimmed) {
        args = strippedArgs
        argv = strippedArgv
        trimmed = strippedTrimmed
        gh = parseGhArgs(args)
        repo = gh.repo
        approvedMessage = buildPrompt([])
      }
      if (!isGit) {
        const gate = await runApprovalGate(db, a.session, args, gh, repo, run, runJudge)
        lastGate = gate
        if (gate.kind === "refuse") return { ok: false, message: gate.message }
        lastEnvLabel = gate.envLabel
        approvedMessage = buildPrompt(gate.statusLines ?? [], gate.envLabel)
      }
      if (!consume(db, token)) return { ok: false, retryOffer: true }
      return { ok: true, message: approvedMessage }
    },
    prepare: async () => {
      let autoApproved = false
      const extraLines: string[] = []
      let envLabel: string | undefined
      if (!isGit) {
        const gate = await runApprovalGate(db, a.session, args, gh, repo, run, runJudge)
        lastGate = gate
        if (gate.kind === "refuse") return { status: "invalid", message: gate.message }
        envLabel = gate.envLabel
        lastEnvLabel = envLabel
        if (gate.stripDeleteBranch) {
          extraLines.push(applyStrip(gate.stripDeleteBranch))
        }
        if (gate.statusLines?.length) extraLines.push(...gate.statusLines)
        autoApproved = (await tryAutoMerge(gate, extraLines)) || (await tryAutoDeploy(gate, extraLines))
      }
      if (!autoApproved) {
        autoApproved = await tryAutoCleanup(extraLines, envLabel)
        if (autoCleanupRefusal) return { status: "invalid", message: autoCleanupRefusal }
      }
      if (autoApproved) return { status: "auto", message: approvedMessage }
      return {
        status: "ready",
        target: makeTarget(trimmed),
        message: buildPrompt(extraLines, envLabel),
        meta: buildApprovalMeta({ gate: lastGate, envLabel }),
      }
    },
    revalidate: () => {
      if (!state.tag) return { ok: true }
      const afterState = computeStateBinding({ isGit, gitParsed, args, gh, repo }, run, runGit)
      if (!afterState.ok || afterState.tag !== state.tag) {
        return {
          ok: false,
          reason: "Refused: target state changed while waiting for confirmation. Inspect and ask again.",
        }
      }
      return { ok: true }
    },
  })

  if (confirmOut.status === "offer") return confirmOut.response
  if (confirmOut.status === "invalid") return { ok: false, message: confirmOut.message }
  if (confirmOut.status === "declined") return { ok: false, message: "Alex said No. Nothing was run." }
  if (confirmOut.status === "unsupported" || confirmOut.status === "failed") {
    return { ok: false, message: `Could not ask Alex directly. He can run it himself: ! ${trimmed}` }
  }
  if (confirmOut.status === "held") tokenId = confirmOut.tokenId
  if (confirmOut.status === "granted") approvedMessage = confirmOut.message

  const approvalMeta = buildApprovalMeta({ gate: lastGate, envLabel: lastEnvLabel })

  const merged = autoMerged as AutoMerged | null
  const deployed = autoDeployed as AutoDeployed | null
  const cleaned = autoCleaned as AutoCleaned | null

  upsertSession(db, { id: a.session, tool: "unknown" })
  append(db, {
    session_id: a.session,
    event: "command.approved",
    outcome: "allow",
    prompt_text: approvedMessage,
    data: {
      ...approvalMetaFields(approvalMeta),
      command: trimmed,
      argv,
      message: approvedMessage,
      ...(tokenId ? { token_id: tokenId } : {}),
      ...(repo ? { repo } : {}),
      ...(why ? { reason: why } : {}),
      ...(whatLine ? { what: whatLine } : {}),
      ...(ws ? { workstream_id: ws.id } : {}),
      ...(merged
        ? {
            auto: true,
            auto_p: merged.p,
            auto_factors: merged.factors,
            head_sha: merged.headSha,
          }
        : {}),
      ...(deployed
        ? {
            auto: true,
            auto_p: deployed.p,
            env: deployed.env,
          }
        : {}),
      ...(cleaned
        ? {
            auto: true,
            cleanup_kind: cleaned.kind,
            cleanup_proof: cleaned.proof,
          }
        : {}),
    },
  })

  if (!isGit && args[0] === "api") {
    const deploy = parseDeployApproval(args)
    if (deploy) {
      const pendingNow = ghJson(
        deploy.repo,
        ["api", `repos/${deploy.repo}/actions/runs/${deploy.runId}/pending_deployments`],
        run,
      )
      if (Array.isArray(pendingNow) && pendingNow.length === 0) {
        const msg = `No pending deployment requests remain on run ${deploy.runId} (already approved, rejected, or cancelled while waiting for confirmation).`
        append(db, {
          session_id: a.session,
          event: "command.skipped",
          outcome: "deny",
          reason: msg,
          data: {
            command: trimmed,
            argv,
            repo: deploy.repo,
            run_id: Number.parseInt(deploy.runId, 10),
            no_pending: true,
          },
        })
        return { ok: false, message: msg }
      }
    }
  }

  const execArgs =
    !isGit && args[0] === "pr" && gh?.prSubcmd === "merge" && state.headSha && !hasMatchHeadCommit(args)
      ? [...args, "--match-head-commit", state.headSha]
      : args
  const exec = isGit
    ? { user: null, r: runGit(args) }
    : repo
      ? runGhForRepo(repo, execArgs, run)
      : { user: null, r: run(execArgs) }
  const { r, user } = exec
  const output = [r.stdout, r.stderr]
    .filter((s) => s.trim() !== "")
    .join("\n")
    .trim()
    .slice(-2000)

  if (r.code === 0) {
    const mergeState =
      !isGit && args[0] === "pr" && gh?.prSubcmd === "merge" ? postMergeState(repo, gh.prTarget, run) : undefined
    append(db, {
      session_id: a.session,
      event: "command.done",
      outcome: "allow",
      data: {
        command: trimmed,
        argv,
        code: r.code,
        output,
        ...(isGit ? {} : { account: user ?? "default" }),
        ...(mergeState ? { state: mergeState } : {}),
      },
    })
    const autoPrefix = merged
      ? `Auto-merged by Jev (risk ${merged.p.toFixed(2)}, complete ${merged.complete.toFixed(2)}, head ${merged.headSha.slice(0, 7)}).\n`
      : deployed
        ? `Auto-approved ${deployed.env} (dev apply OK, prod plan = dev: ${deployed.prod.add}/${deployed.prod.change}/${deployed.prod.destroy}, Jev ${deployed.p.toFixed(2)}).\n`
        : cleaned
          ? `Auto-cleaned ${cleaned.target} (${cleaned.proof}).\n`
          : ""
    const head = `${autoPrefix}Ran \`${trimmed}\`${user ? ` as ${user}` : ""} (exit 0).${output ? `\n${output}` : ""}`
    return {
      ok: true,
      code: r.code,
      message: mergeState ? `${head}\n${mergeState}` : head,
      output,
      ...(mergeState ? { state: mergeState } : {}),
    }
  }

  append(db, {
    session_id: a.session,
    event: "command.failed",
    outcome: "deny",
    reason: output || `exit ${r.code}`,
    data: { command: trimmed, argv, code: r.code, output, ...(isGit ? {} : { account: user ?? "default" }) },
  })
  return {
    ok: false,
    code: r.code,
    message: `\`${trimmed}\` failed (exit ${r.code})${user ? ` as ${user}` : ""}.${output ? `\n${output}` : ""}`,
    output,
  }
}
