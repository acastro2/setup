// Shell guard rules (spec: Phase 1 Guard rules, D5, D31, D36, D37, D72). Pure functions.
// The guard stops agent mistakes, not a hostile agent (D72).
import { posix as path } from "node:path"
import {
  GH_API_WRITE_METHODS,
  GH_PR_MERGE_VAL_FLAGS,
  MERGE_URL,
  PENDING_DEPLOY_URL,
  REVIEW_URL,
  dangerousGithubPathWhat,
  ghApiFieldValues,
  ghApiInputValues,
  ghApiMethod,
  ghApiPath,
  ghApiPendingDeployRejected,
  ghApiWrites,
  ghBoolFlag,
  hasHelpFlag,
  isGithubGraphqlPath,
  prReviewApproves,
} from "./gh"
import { AGENT_CLIS, INLINE_FLAG, INTERP_CODE, parse, unresolvedExec, type Dirs, type Parsed } from "./parse"
import {
  CONFIG_MSG,
  LEDGER_MSG,
  inside,
  isHarnessConfigPath,
  isLedgerPath,
  realpathOrNull,
  withPathMemo,
} from "./paths"

export interface ShellCtx {
  cwd: string
  home: string
  repoRoot?: string | null
  allowRoots: string[]
  isTrackedOrIgnored?: (absPath: string) => boolean
  isMergedRemote?: (remote: string, branch: string) => boolean
  isMergedLocal?: (branch: string) => boolean
  branch?: string // current branch of the repo at cwd; unknown means every `git merge` is denied
  only?: readonly string[] // run only these rule ids (guard-lite)
  agentType?: string
}

export interface ShellHit {
  ruleId: string
  message: string
}

const MSG = {
  "recursive-delete":
    "Recursive delete outside the allowlist, or of a path the harness cannot see (a $VAR or $(...)). Write the literal path, or ask Alex.",
  "merge-in-shell":
    "Use the `approve_command` tool (it shows Alex the exact `gh` command and runs it on his Yes). To update a branch, rebase: `git rebase origin/main`.",
  "destructive-git": "Destructive git is blocked. Use a safe form, or ask Alex.",
  "harness-self": "Only Alex runs harness commands. Ask Alex.",
  "ledger-write": `${LEDGER_MSG} To read the ledger, run sqlite3 -readonly -safe <db> "<query>".`,
  "harness-config-write": CONFIG_MSG,
  "long-wait":
    "Drive, don't wait: do not block more than 60 s. Run it in the background (shell background: true) and do other work, check back with one short read, or prove it a faster way (a direct API call, one targeted check). If it is slow by nature, fix what makes it slow.",
  "local-iac":
    'Do not run tofu or terraform on this machine: init, plan, validate, and test load it too much. CI runs them. Prove IaC with the CI plan on the PR, or say "not run locally".',
  "github-delete":
    "Deleting a GitHub resource on GitHub needs Alex. Call approve_command with the exact `gh` command (resolve every variable first).",
  "opaque-exec":
    "The harness cannot see what this runs. Write the literal command (no variable as the program, no pipe into a shell, no built-up code), or ask Alex.",
} as const

const DECODED_MSG = "Running decoded text as a shell is not allowed. Run the command itself."
const BABYSITTER_CURSOR_BG_MSG =
  'Do not run watches in the top-level Shell tool (foreground or with block_until_ms: 0; cursor_job= never auto-resumes) in babysitter. Call OpenCode\'s shell tool via CallDynamicTool (namespace: "opencode", toolName: "shell", arguments: { command: "...", background: true }).'

const set = (...s: string[]) => new Set(s)

// Words that are not options, skipping `--` and the values of the given value flags.
function positionals(args: string[], valueFlags: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = []
  let dd = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (dd) out.push(a)
    else if (a === "--") dd = true
    else if (valueFlags.has(a)) i++
    else if (!(a.startsWith("-") && a.length > 1)) out.push(a)
  }
  return out
}

const beforeDD = (args: string[]) => {
  const i = args.indexOf("--")
  return i < 0 ? args : args.slice(0, i)
}
const hasShort = (args: string[], ch: string) => beforeDD(args).some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(ch))

// ---- paths ----

function expand(p: string, ctx: ShellCtx): string {
  if (p === "~" || p.startsWith("~/")) return ctx.home + p.slice(1)
  return p.replace(/^\$\{?HOME\}?(?=\/|$)/, ctx.home)
}

const globPrefix = (p: string) => {
  const i = p.search(/[*?[{]/)
  return i < 0 ? p : p.slice(0, i)
}

// The directory a command runs in after the `cd`s before it. null when a `cd` target is not literal.
function effectiveCwd(dirs: Dirs | undefined, ctx: ShellCtx): string | null {
  let cwd: string | null = ctx.cwd
  for (const d of dirs ?? []) {
    const e = d === null ? null : expand(d, ctx)
    if (e === null || e.includes("$") || e.includes("`") || (cwd === null && !e.startsWith("/"))) cwd = null
    else cwd = path.resolve(cwd ?? "/", e)
  }
  return cwd
}

// Absolute path of a write target, or null if it holds a variable or substitution we cannot resolve.
function resolveTarget(raw: string, ctx: ShellCtx, cwd: string | null = ctx.cwd): string | null {
  const e = expand(raw, ctx)
  if (e.includes("$") || e.includes("`")) return null
  if (cwd === null && !e.startsWith("/")) return null
  return path.resolve(cwd ?? "/", globPrefix(e))
}

// The path with its symlinks followed, when it exists. Without `follow`, a symlink as the last part stays a link (rm removes the link).
// A path that does not exist yet (a file about to be created) is its nearest existing ancestor, resolved, plus the rest.
function realOf(p: string, follow = true): string {
  const tail: string[] = []
  let cur = follow ? p : path.dirname(p)
  if (!follow) tail.push(path.basename(p))
  for (let i = 0; i < 64; i++) {
    const real = realpathOrNull(cur)
    if (real !== null) return path.join(real, ...tail.reverse())
    const up = path.dirname(cur)
    if (up === cur) return p
    tail.push(path.basename(cur))
    cur = up
  }
  return p
}

// Every spelling of a path that reaches a protected place: as written, and with its symlinks followed.
function spellings(p: string): string[] {
  const r = realOf(p)
  return r === p ? [p] : [p, r]
}
const homes = (ctx: ShellCtx) => [...new Set([ctx.home, realOf(ctx.home)])]

// D5: allowed when inside an allow root, or tracked/ignored inside the repo. Repo root and .git never.
function pathDenied(p: string, globbed: boolean, ctx: ShellCtx): boolean {
  const repo = ctx.repoRoot ? path.resolve(ctx.repoRoot) : null
  if (repo && (p === repo || inside(p, repo + "/.git"))) return true
  // The allow root itself is never a delete target (`rm -rf /tmp`); a glob (`/tmp/*`) only reaches inside it.
  // A broad scratch root that contains HOME must not exempt HOME, its ancestors, or glob prefixes overlapping it;
  // narrower scratch roots below HOME still do.
  const hs = homes(ctx)
  const roots = ctx.allowRoots.flatMap((r) => [path.resolve(r), realOf(path.resolve(r))])
  const overlapsHome = (h: string) => inside(p, h) || inside(h, p) || (globbed && h.startsWith(p))
  if (roots.some((r) => inside(p, r) && (globbed || p !== r) && !hs.some((h) => inside(h, r) && overlapsHome(h))))
    return false
  if (repo && inside(p, repo) && ctx.isTrackedOrIgnored?.(p)) return false
  return true
}

// A symlink under scratch is the tree it points to when the path ends in a slash (`rm -rf link/`, `link/.`, `link/*`): check both.
function targetDenied(raw: string, ctx: ShellCtx, cwd: string | null = ctx.cwd): boolean {
  const p = resolveTarget(raw, ctx, cwd)
  if (p === null) return true
  const e = expand(raw, ctx)
  const globbed = globPrefix(e) !== e
  if (pathDenied(p, globbed, ctx)) return true
  const r = realOf(p, /(?:\/|\/\.)$/.test(globPrefix(e)))
  return r !== p && pathDenied(r, globbed, ctx)
}

// ---- recursive-delete ----

function rmTargets(args: string[]): string[] | null {
  const recursive = beforeDD(args).some((a) => a === "--recursive" || /^-[A-Za-z]*[rR][A-Za-z]*$/.test(a))
  return recursive ? positionals(args) : null
}

function findTargets(args: string[]): string[] | null {
  const del =
    args.includes("-delete") ||
    args.some(
      (a, k) => ["-exec", "-execdir", "-ok", "-okdir"].includes(a) && args[k + 1]?.replace(/^.*\//, "") === "rm",
    )
  if (!del) return null
  let i = 0
  while (i < args.length && (["-H", "-L", "-P"].includes(args[i]) || args[i].startsWith("-O"))) i++
  const starts: string[] = []
  for (; i < args.length && !args[i].startsWith("-") && !["(", ")", "!"].includes(args[i]); i++) starts.push(args[i])
  return starts.length ? starts : ["."]
}

const RSYNC_ARGS = set(
  "-e",
  "-f",
  "--rsh",
  "--exclude",
  "--include",
  "--exclude-from",
  "--include-from",
  "--filter",
  "--files-from",
  "--backup-dir",
  "--partial-dir",
  "--log-file",
  "--temp-dir",
  "--compare-dest",
  "--copy-dest",
  "--link-dest",
  "--timeout",
  "--port",
)

function rsyncTargets(args: string[]): string[] | null {
  if (!args.some((a) => a === "--del" || a.startsWith("--delete"))) return null
  const pos = positionals(args, RSYNC_ARGS)
  if (pos.length < 2) return null
  const dest = pos[pos.length - 1]
  if (dest.startsWith("rsync://") || /^([^/:@]+@)?[^/:@]+:/.test(dest)) return null // remote
  return [dest]
}

// Interpreter inline code that deletes a tree: python shutil.rmtree, perl rmtree/remove_tree, ruby FileUtils.rm_rf,
// node/bun rmSync/rm/rmdirSync with `recursive`. A literal first argument gets the rm -rf allowlist; anything else is outside.
const RM_ALWAYS =
  /(?:shutil\.rmtree|\brmtree|\bremove_tree|FileUtils\.(?:rm_rf|rm_r|rmtree|remove_dir|remove_entry(?:_secure)?)|\brm_rf)\s*\(?\s*/g
const RM_PY = /(?:shutil\.rmtree|\brmtree)\s*\(/g
const RM_PERL = /\b(?:rmtree|remove_tree)\s*\(?\s*/g
const RM_RUBY = /(?:FileUtils\.(?:rm_rf|rm_r|rmtree|remove_dir|remove_entry(?:_secure)?)|\brm_rf)\s*\(?\s*/g
const RM_NODE = /\b(?:rmSync|rmdirSync|rm|rmdir)\s*\(/g
const RECURSIVE_ON = /recursive['"]?\s*:\s*(?!false|0\b)/
const LITERAL_ARG = /^\s*[rbfuRBFU]{0,2}(['"`])([^'"`$\\{]*)\1\s*(?:[,)\]};]|$)/
const EXEC_CALL_BEFORE = /\b(?:eval|exec|Function)\s*\(\s*$/
const REGEX_PREV = /[=(,[!&|?:;{}\n~^+\-*%]/

// Replaces comments and string literals with spaces (preserving length and indices) so delete-call
// scans only match live code, not source text inside s.replace('''...''') or comments.
// Leaves direct string arguments to eval(/exec(/Function( visible so code-in-string bypasses stay caught.
function maskCode(code: string, interp: string): string {
  const isJs = /^(?:node|nodejs|bun|deno)$/.test(interp)
  const isPy = /^python/.test(interp)
  const isHash = isPy || /^(?:perl|ruby|php|)$/.test(interp)
  const isSlash = isJs || interp === "php" || interp === ""
  const out: string[] = []
  const n = code.length
  let i = 0
  let lastNonWs = ""
  while (i < n) {
    const c = code[i]
    if ((isHash && c === "#") || (isSlash && c === "/" && code[i + 1] === "/")) {
      const end = code.indexOf("\n", i)
      const to = end < 0 ? n : end
      out.push(" ".repeat(to - i))
      i = to
      continue
    }
    if (isSlash && c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2)
      const to = end < 0 ? n : end + 2
      out.push(" ".repeat(to - i))
      i = to
      continue
    }
    if (
      isJs &&
      c === "/" &&
      code[i + 1] !== "/" &&
      code[i + 1] !== "*" &&
      (lastNonWs === "" || REGEX_PREV.test(lastNonWs))
    ) {
      let j = i + 1
      let inClass = false
      let closed = false
      while (j < n && code[j] !== "\n" && code[j] !== "\r") {
        if (code[j] === "\\") j += 2
        else if (code[j] === "[") {
          inClass = true
          j++
        } else if (code[j] === "]" && inClass) {
          inClass = false
          j++
        } else if (code[j] === "/" && !inClass) {
          j++
          closed = true
          break
        } else j++
      }
      if (closed) {
        out.push(" ".repeat(j - i))
        lastNonWs = "/"
        i = j
        continue
      }
    }
    if (c === "'" || c === '"' || (c === "`" && !isPy)) {
      const triple = isPy && c !== "`" && code.startsWith(c.repeat(3), i)
      const close = triple ? c.repeat(3) : c
      const canSpan = triple || c === "`"
      const interpBraces =
        c === "`"
          ? "tpl"
          : isPy && /(?:^|[^A-Za-z0-9_])[rRbBuU]?[fF][rRbBuU]?$/.test(code.slice(Math.max(0, i - 3), i))
            ? "fstr"
            : null
      let j = i + close.length
      let seg = ""
      while (j < n && !code.startsWith(close, j)) {
        if (code[j] === "\\" && j + 1 < n) {
          seg += "  "
          j += 2
        } else if (!canSpan && code[j] === "\n") break
        else if (
          (interpBraces === "tpl" && code[j] === "$" && code[j + 1] === "{") ||
          (interpBraces === "fstr" && code[j] === "{" && code[j + 1] !== "{")
        ) {
          const openAt = interpBraces === "tpl" ? j + 1 : j
          let depth = 0
          let k = openAt
          while (k < n) {
            if (code[k] === "{") depth++
            else if (code[k] === "}" && --depth === 0) {
              k++
              break
            }
            k++
          }
          seg += (interpBraces === "tpl" ? " " : "") + code.slice(openAt, k)
          j = k
        } else {
          seg += " "
          j++
        }
      }
      const closed = code.startsWith(close, j)
      const end = closed ? j + close.length : j
      const before = code.slice(Math.max(0, i - 32), i)
      if (EXEC_CALL_BEFORE.test(before)) out.push(code.slice(i, end))
      else out.push(" ".repeat(close.length) + seg + (closed ? " ".repeat(close.length) : ""))
      lastNonWs = c
      i = end
      continue
    }
    out.push(c)
    if (!/\s/.test(c)) lastNonWs = c
    i++
  }
  return out.join("")
}

function deletePatterns(interp: string): ReadonlyArray<readonly [RegExp, boolean]> {
  if (/^python/.test(interp)) return [[RM_PY, false]]
  if (/^(?:node|nodejs|bun|deno)$/.test(interp)) return [[RM_NODE, true]]
  if (interp === "perl") return [[RM_PERL, false]]
  if (interp === "ruby") return [[RM_RUBY, false]]
  return [
    [RM_ALWAYS, false],
    [RM_NODE, true],
  ]
}

function callArgs(code: string, from: number): string {
  let depth = 1
  for (let j = from; j < code.length; j++) {
    if (code[j] === "(") depth++
    else if (code[j] === ")" && --depth === 0) return code.slice(from, j)
  }
  return code.slice(from)
}

function codeDeletes(code: string, ctx: ShellCtx, cwd: string | null, interp = ""): boolean {
  const masked = maskCode(code, interp)
  for (const [re, needsRecursive] of deletePatterns(interp)) {
    for (const m of masked.matchAll(re)) {
      const start = m.index + m[0].length
      if (needsRecursive && !RECURSIVE_ON.test(callArgs(code, start))) continue
      const lit = LITERAL_ARG.exec(code.slice(start))
      if (!lit || targetDenied(lit[2], ctx, cwd)) return true
    }
  }
  return false
}

function recursiveDelete(P: Parsed, ctx: ShellCtx): boolean {
  for (const [n, c] of P.commands.entries()) {
    const args = c.slice(1)
    const cwd = effectiveCwd(P.dirs[n], ctx)
    if (INTERP_CODE.test(c[0]) && args.some((a) => INLINE_FLAG.test(a)) && codeDeletes(args.join("\n"), ctx, cwd, c[0]))
      return true
    const targets =
      c[0] === "rm"
        ? rmTargets(args)
        : c[0] === "find"
          ? findTargets(args)
          : c[0] === "rsync"
            ? rsyncTargets(args)
            : null
    if (targets === null) continue
    // No visible target (for example `xargs rm -rf`): the real targets are unknown.
    if (targets.length === 0 || targets.some((t) => targetDenied(t, ctx, cwd))) return true
  }
  // A heredoc body an interpreter reads from stdin is inline code too.
  return P.inline.some((b) => codeDeletes(b.code, ctx, effectiveCwd(b.dirs, ctx), b.interp ?? ""))
}

// ---- git ----

const GIT_VALUE_OPTS = set(
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--super-prefix",
  "--config-env",
)

function gitCmd(argv: string[]) {
  let i = 1
  let dirChanged = false
  while (i < argv.length && argv[i].startsWith("-")) {
    const a = argv[i]
    if (a === "-C" || a.startsWith("--git-dir") || a.startsWith("--work-tree")) dirChanged = true
    i += GIT_VALUE_OPTS.has(a) ? 2 : 1
  }
  return { sub: argv[i], rest: argv.slice(i + 1), dirChanged }
}

const PUSH_VAL_FLAGS = set("--repo", "--receive-pack", "--exec", "-o", "--push-option", "--recurse-submodules")
const isProtectedRemoteBranch = (b: string) => b === "main" || b === "master" || b === "HEAD"

// Branches deleted by a delete-only `git push` (`--delete`/`-d` or `:branch`), or null if unsafe/unparseable.
function safeDeletePush(
  rest: string[],
  before: string[],
  delFlag: boolean,
  colonRef: boolean,
): { remote: string; branches: string[] } | null {
  if (delFlag && colonRef) return null
  if (
    before.some(
      (a) =>
        a === "--all" ||
        a === "--branches" ||
        a === "--tags" ||
        a === "--prune" ||
        a === "--repo" ||
        a.startsWith("--repo="),
    )
  )
    return null
  const pos = positionals(rest, PUSH_VAL_FLAGS)
  if (pos.length < 2) return null
  const [remote, ...specs] = pos
  if (!remote || remote.startsWith("-") || remote.includes("..")) return null
  const raw = delFlag ? specs : specs.filter((s) => s.length > 1 && s[0] === ":").map((s) => s.slice(1))
  if (!raw.length) return null
  const branches: string[] = []
  for (const r of raw) {
    if (!r || r.includes(":")) return null
    const b = r.startsWith("refs/heads/") ? r.slice("refs/heads/".length) : r
    if (
      !b ||
      b.startsWith("-") ||
      b.startsWith("refs/") ||
      b.includes("..") ||
      /[*?[\s\\]/.test(b) ||
      isProtectedRemoteBranch(b)
    )
      return null
    branches.push(b)
  }
  return { remote, branches }
}

// Plain local branch names from a force-delete `git branch` (`-D`, or `-d`/`--delete` with `-f`/`--force`),
// or null when any other flag (`-r`, `--remotes`, `-a`, ...) or an unsafe/protected name appears.
function safeForceDeleteBranches(rest: string[]): string[] | null {
  let i = 0
  while (i < rest.length) {
    const a = rest[i]
    if (a === "--delete" || a === "--force" || /^-[Ddf]+$/.test(a)) i++
    else break
  }
  if (rest[i] === "--") i++
  const branches = rest.slice(i)
  if (!branches.length) return null
  for (const b of branches) {
    if (
      !b ||
      b.startsWith("-") ||
      b.startsWith("refs/") ||
      b.includes("..") ||
      /[*?[\s\\$`]/.test(b) ||
      isProtectedRemoteBranch(b)
    ) {
      return null
    }
  }
  return branches
}

function destructiveGit(P: Parsed, line: string, ctx: ShellCtx): boolean {
  for (const [n, c] of P.commands.entries()) {
    if (c[0] !== "git") continue
    const { sub, rest, dirChanged } = gitCmd(c)
    const before = beforeDD(rest)
    switch (sub) {
      case "filter-branch":
      case "filter-repo":
        return true
      case "update-ref":
        // -d / --delete, or --stdin fed a `delete` line (or a feed we cannot read).
        if (before.some((a) => a === "-d" || a === "--delete" || /^-[A-Za-z]*d[A-Za-z]*$/.test(a))) return true
        if (rest.includes("--stdin") && (/(?:^|[\s'"])delete[\s\0]/m.test(line) || !/<<|printf|echo/.test(line)))
          return true
        break
      case "reflog":
        if (rest[0] === "expire" || rest[0] === "delete") return true
        break
      case "reset":
        if (rest.includes("--hard")) return true
        break
      case "clean":
        return true
      case "push": {
        const hardDeny =
          before.some(
            (a) =>
              // --force-with-lease is allowed: it refuses to overwrite commits it has not seen.
              a === "--force" || (a.startsWith("--force-") && !a.startsWith("--force-with-lease")) || a === "--mirror",
          ) ||
          hasShort(before, "f") ||
          rest.some((a) => a.length > 1 && a[0] === "+")
        if (hardDeny) return true
        const delFlag = before.includes("--delete") || hasShort(before, "d")
        const colonRef = rest.some((a) => a.length > 1 && a[0] === ":")
        if (!delFlag && !colonRef) break
        const eff = effectiveCwd(P.dirs[n], ctx)
        if (!ctx.isMergedRemote || dirChanged || eff === null || path.resolve(eff) !== path.resolve(ctx.cwd))
          return true
        const del = safeDeletePush(rest, before, delFlag, colonRef)
        if (!del || !del.branches.every((b) => ctx.isMergedRemote!(del.remote, b))) return true
        break
      }
      case "worktree": {
        if (before[0] !== "remove") break
        const args = before.slice(1)
        if (args.some((a) => a === "--force" || a.startsWith("--force=")) || hasShort(args, "f")) return true
        break
      }
      case "checkout":
        if (rest.includes(".") || before.includes("--force") || hasShort(before, "f")) return true
        break
      case "switch":
        if (before.some((a) => a === "--force" || a === "--discard-changes") || hasShort(before, "f")) return true
        break
      case "stash":
        if (rest[0] === "clear" || rest[0] === "drop") return true
        break
      case "restore": {
        if (!rest.includes(".")) break
        const staged = rest.includes("--staged") || hasShort(rest, "S")
        const worktree = rest.includes("--worktree") || hasShort(rest, "W")
        if (!staged || worktree) return true
        break
      }
      case "branch": {
        // -M, or a rename (-m, --move) with force, overwrites a branch.
        const move = before.includes("--move") || hasShort(before, "m")
        const force = before.includes("--force") || hasShort(before, "f")
        if (hasShort(before, "M") || (move && force)) return true
        // -D, or a delete (-d, --delete) together with force (-f, --force).
        const del = before.includes("--delete") || hasShort(before, "d")
        if (hasShort(before, "D") || (del && force)) {
          const eff = effectiveCwd(P.dirs[n], ctx)
          if (!ctx.isMergedLocal || dirChanged || eff === null || path.resolve(eff) !== path.resolve(ctx.cwd))
            return true
          const branches = safeForceDeleteBranches(rest)
          if (!branches || !branches.every((b) => ctx.isMergedLocal!(b))) return true
        }
        break
      }
    }
  }
  return false
}

const isMainName = (a: string) => /(^|\/)(main|master)$/.test(a)

// GitHub's merge and approval endpoints: PUT /repos/o/r/pulls/N/merge, POST /repos/o/r/merges,
// POST /repos/o/r/actions/runs/ID/pending_deployments, POST /repos/o/r/pulls/N/reviews (with APPROVE).
const MERGE_GRAPHQL = /mergePullRequest|enablePullRequestAutoMerge|approveDeployments/
const REVIEW_APPROVE_GRAPHQL = /\baddPullRequestReview\b[\s\S]*\bAPPROVE\b|\bAPPROVE\b[\s\S]*\baddPullRequestReview\b/
const HTTP_CLIENTS = set("curl", "wget", "http", "https", "xh")
const BARE_VAR = /^\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)$/
const CURL_SHORT_X_CLUSTER = /^-[sSLfIkivgNOJn46qRZ]+X(.*)$/

// The HTTP method of a curl, wget or httpie command line, upper case, or null when the line sets none.
// Last method flag wins (matches curl and gh api behaviour).
function httpMethod(prog: string, args: string[]): string | null {
  if (prog === "gh") return ghApiMethod(args)
  let method: string | null = null
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "--") break
    if ((a === "-X" || a === "--request" || a === "--method") && args[i + 1] !== undefined) {
      method = args[++i].toUpperCase()
      continue
    }
    const m = /^(?:--request=|--method=|-X=?)(.+)$/.exec(a)
    if (m) {
      method = m[1].toUpperCase()
      continue
    }
    // Combined short flags before -X (e.g. `curl -sSX DELETE`).
    const bundle = prog === "curl" ? CURL_SHORT_X_CLUSTER.exec(a) : null
    if (bundle) {
      const rest = bundle[1]
      if (rest.length > 0) method = (rest.startsWith("=") ? rest.slice(1) : rest).toUpperCase()
      else if (args[i + 1] !== undefined) method = args[++i].toUpperCase()
      continue
    }
  }
  if (method !== null) return method
  if (prog === "http" || prog === "https" || prog === "xh") {
    const w = args.find((a) => /^(?:GET|PUT|POST|PATCH|DELETE|HEAD|OPTIONS)$/i.test(a))
    if (w) return w.toUpperCase()
  }
  return null
}

const isHttpWrite = (prog: string, args: string[]) => {
  const m = httpMethod(prog, args)
  return (
    (m !== null && GH_API_WRITE_METHODS.has(m)) ||
    args.some(
      (a) =>
        a === "-d" ||
        a === "-T" ||
        a === "--upload-file" ||
        a.startsWith("--upload-file=") ||
        a === "--data" ||
        a === "--data-raw" ||
        a === "--data-binary" ||
        a === "--data-urlencode" ||
        a === "--data-ascii" ||
        a === "--json" ||
        /^--data(?:-(?:raw|binary|urlencode|ascii))?=/.test(a) ||
        /^-d./.test(a) ||
        /^-T./.test(a),
    )
  )
}

function ghApiOpaqueInput(args: string[], fromInline: boolean, P: Parsed, inlinePattern: RegExp): boolean {
  const vals = ghApiInputValues(args)
  if (!vals.length) return false
  // Inside a visible heredoc/inline script (`python3 - <<'EOF'`), `--input -` receives the script's own payload, not an external file.
  if (fromInline && vals.every((v) => v === "-")) {
    return P.inline.some((b) => inlinePattern.test(b.code)) || P.codes.some((k) => inlinePattern.test(k.code))
  }
  return true
}

function hasHttpFileBody(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === "--") break
    if (
      a === "-d" ||
      a === "--data" ||
      a === "--data-raw" ||
      a === "--data-binary" ||
      a === "--data-urlencode" ||
      a === "--data-ascii" ||
      a === "--json"
    ) {
      if (args[i + 1]?.startsWith("@")) return true
      i++
      continue
    }
    if (/^(?:-d|--(?:data(?:-(?:raw|binary|urlencode|ascii))?|json)=)@/.test(a)) return true
    if (a === "-T" || a === "--upload-file" || a.startsWith("--upload-file=") || /^-T./.test(a)) return true
  }
  return false
}

// A local fast-forward pull of the default branch is not a merge: `git merge --ff-only origin/main`.
// Only the exact flag set below is allowed; any extra flag or ref stays denied.
const MERGE_FF_SAFE = set(
  "--ff-only",
  "-q",
  "--quiet",
  "-v",
  "--verbose",
  "--stat",
  "--no-stat",
  "--progress",
  "--no-progress",
  "--autostash",
)
function isFfOnlyDefaultPull(args: string[]): boolean {
  if (!args.includes("--ff-only")) return false
  const pos: string[] = []
  for (const a of args) {
    if (a.startsWith("-")) {
      if (!MERGE_FF_SAFE.has(a)) return false
    } else pos.push(a)
  }
  return pos.length === 1 && /^(?:origin|upstream)\/(?:main|master)$/.test(pos[0])
}

function mergeInShell(P: Parsed, ctx: ShellCtx): boolean {
  for (const [n, c] of P.commands.entries()) {
    const args = c.slice(1)
    const fromInline = !!P.inlineCmds[n]
    if (HTTP_CLIENTS.has(c[0])) {
      const joined = args.join(" ")
      if (MERGE_GRAPHQL.test(joined) || REVIEW_APPROVE_GRAPHQL.test(joined)) return true
      if (isHttpWrite(c[0], args) && args.some((a) => MERGE_URL.test(a))) return true
      if (isHttpWrite(c[0], args) && args.some((a) => PENDING_DEPLOY_URL.test(a))) return true
      if (
        isHttpWrite(c[0], args) &&
        args.some((a) => REVIEW_URL.test(a)) &&
        (/\bAPPROVE\b/.test(joined) || hasHttpFileBody(args))
      )
        return true
      if (isHttpWrite(c[0], args) && args.some((a) => /\/graphql(?![\w-])/.test(a)) && hasHttpFileBody(args))
        return true
    } else if (c[0] === "gh") {
      const pos = positionals(args, set("-R", "--repo"))
      const isHelp = hasHelpFlag(args, GH_PR_MERGE_VAL_FLAGS)
      if (pos[0] === "pr" && pos[1] === "merge" && !isHelp) return true
      if (pos[0] === "pr" && pos[1] === "review" && prReviewApproves(args)) return true
      if (pos[0] === "api") {
        const joined = args.join(" ")
        const apiPath = ghApiPath(args)
        if (args.some((a) => MERGE_URL.test(a)) || MERGE_GRAPHQL.test(joined) || REVIEW_APPROVE_GRAPHQL.test(joined))
          return true
        if (PENDING_DEPLOY_URL.test(apiPath) && ghApiWrites(args) && !ghApiPendingDeployRejected(args, apiPath))
          return true
        if (
          apiPath === "graphql" &&
          ghApiWrites(args) &&
          ghApiOpaqueInput(args, fromInline, P, new RegExp(`${MERGE_GRAPHQL.source}|${REVIEW_APPROVE_GRAPHQL.source}`))
        )
          return true
        if (
          REVIEW_URL.test(apiPath) &&
          ghApiWrites(args) &&
          (/\bAPPROVE\b/.test(joined) || ghApiOpaqueInput(args, fromInline, P, /\bAPPROVE\b/))
        )
          return true
      }
    } else if (c[0] === "git") {
      const { sub, rest, dirChanged } = gitCmd(c)
      if (sub !== "merge") continue
      if (isFfOnlyDefaultPull(rest)) continue
      const eff = effectiveCwd(P.dirs[n], ctx)
      const moved = dirChanged || eff === null || path.resolve(eff) !== path.resolve(ctx.cwd)
      // The target is the current branch. It is unknown after -C or cd, so deny.
      if (moved || !ctx.branch || isMainName(ctx.branch)) return true
    }
  }
  return false
}

// ---- github-delete ----
// Alex 2026-12-13: deny dangerous GitHub DELETEs (denylist; other DELETE paths stay allowed) and route to approve_command.
const DELETE_GRAPHQL_MUTATIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bdeleteRepository\b/, "a repository"],
  [/\bdeleteRef\b/, "a git ref"],
  [/\bdeleteBranchProtectionRule\b/, "branch protection"],
  [/\bdeleteEnvironment\b/, "an environment"],
  [/\bdeleteRepositoryRuleset\b/, "a ruleset"],
  [/\bdeleteDeployment\b/, "a deployment"],
  [/\bdeleteTagProtection\b/, "tag protection"],
]
const DELETE_GRAPHQL_ANY =
  /\b(?:deleteRepository|deleteRef|deleteBranchProtectionRule|deleteEnvironment|deleteRepositoryRuleset|deleteDeployment|deleteTagProtection)\b/
const DELETE_GRAPHQL_CALLS: ReadonlyArray<readonly [RegExp, string]> = DELETE_GRAPHQL_MUTATIONS.map(([re, what]) => [
  new RegExp(`${re.source}\\s*[({]`),
  what,
])
const HTTP_CLIENT_VAL_FLAGS = set(
  "-X",
  "--request",
  "--method",
  "-H",
  "--header",
  "-d",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--data-ascii",
  "--json",
  "--post-data",
  "--post-file",
  "--body-data",
  "--body-file",
  "-F",
  "--form",
  "--form-string",
  "-u",
  "--user",
  "--auth",
  "-a",
  "-o",
  "--output",
  "-O",
  "--output-document",
  "-A",
  "--user-agent",
  "-e",
  "--referer",
  "-b",
  "--cookie",
  "-c",
  "--cookie-jar",
  "-w",
  "--write-out",
  "-m",
  "--max-time",
  "--connect-timeout",
  "-x",
  "--proxy",
  "-T",
  "--upload-file",
  "-K",
  "--config",
  "--url",
  "--request-target",
  "--resolve",
  "--cacert",
  "--cert",
  "--key",
)

function stripGraphqlStringsAndComments(q: string): string {
  return q
    .replace(/"""[\s\S]*?"""/g, '""')
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/#[^\n]*/g, "")
}

function graphqlDeleteMutationWhat(query: string): string | null {
  const stripped = stripGraphqlStringsAndComments(query)
  if (!/\bmutation\b/.test(stripped)) return null
  for (const [re, what] of DELETE_GRAPHQL_CALLS) {
    if (re.test(stripped)) return what
  }
  return null
}

function stripShellInterpolations(s: string): string {
  let out = ""
  for (let i = 0; i < s.length;) {
    if (s[i] === "$" && s[i + 1] === "(") {
      let depth = 1
      let j = i + 2
      while (j < s.length && depth > 0) {
        if (s[j] === "\\") j += 2
        else if (s[j] === "(") {
          depth++
          j++
        } else if (s[j] === ")") {
          depth--
          j++
        } else j++
      }
      out += " "
      i = j
    } else if (s[i] === "$" && s[i + 1] === "{") {
      const end = s.indexOf("}", i + 2)
      out += " "
      i = end < 0 ? s.length : end + 1
    } else if (s[i] === "$") {
      const m = /^\$[A-Za-z_]\w*/.exec(s.slice(i))
      out += " "
      i += m ? m[0].length : 1
    } else if (s[i] === "`") {
      let j = i + 1
      while (j < s.length && s[j] !== "`") {
        if (s[j] === "\\") j += 2
        else j++
      }
      out += " "
      i = j < s.length ? j + 1 : s.length
    } else {
      out += s[i++]
    }
  }
  return out
}

function isDeclaredGraphqlReadVars(val: string): boolean {
  if (val.includes("`") || val.includes("$(") || val.includes("${")) return false
  const m = /\bquery\b[^{]*\(([^)]*)\)\s*\{/.exec(val)
  if (!m) return false
  const declared = new Set([...m[1].matchAll(/\$([A-Za-z_]\w*)\s*:/g)].map((x) => x[1]))
  if (!declared.size) return false
  for (const u of val.matchAll(/\$([A-Za-z_]\w*)/g)) {
    if (!declared.has(u[1])) return false
  }
  return true
}

function checkGraphqlQuery(val: string, hasOperationName: boolean): string | null {
  if (!val || val.startsWith("@") || /\\u/i.test(val)) return "a GitHub resource"
  const mutWhat = graphqlDeleteMutationWhat(val)
  if (mutWhat) return mutWhat
  if (!val.includes("$") && !val.includes("`")) return null
  if (isDeclaredGraphqlReadVars(val)) return null
  // Safe read-only GraphQL document with shell interpolation: literal prefix starts with `{` or `query`,
  // no `mutation` keyword or delete* name in the literal parts, and no `operationName` field.
  if (!hasOperationName) {
    const firstInterp = val.search(/[$`]/)
    const prefix = (firstInterp < 0 ? val : val.slice(0, firstInterp)).trimStart()
    if (/^(?:\{|query\b)/.test(prefix)) {
      const lit = stripShellInterpolations(val)
      if (!/\bmutation\b/.test(lit) && !DELETE_GRAPHQL_ANY.test(lit)) return null
    }
  }
  return "a GitHub resource"
}

function extractHttpGraphqlQuery(body: string): { query: string; hasOperationName: boolean } | null {
  const trimmed = body.trim()
  if (!trimmed || trimmed === "-" || trimmed.startsWith("@")) return null
  if (trimmed.startsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === "string") return { query: parsed, hasOperationName: false }
    } catch {
      if (/\\u/i.test(trimmed)) return null
      if (trimmed.endsWith('"') && trimmed.length >= 2) {
        const unescaped = trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\\\/g, "\\")
        return { query: unescaped, hasOperationName: false }
      }
    }
  }
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.query === "string") {
        const hasOp = parsed.operationName !== undefined && parsed.operationName !== null && parsed.operationName !== ""
        return { query: parsed.query, hasOperationName: hasOp }
      }
    } catch {
      // Fall back to raw JSON field extraction when shell interpolation breaks JSON syntax.
      if (/\\u/i.test(trimmed)) return null
      const qm = /"query"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(trimmed)
      if (qm) {
        const query = qm[1].replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\\\/g, "\\")
        const hasOp = /"operationName"\s*:/.test(trimmed)
        return { query, hasOperationName: hasOp }
      }
    }
  }
  return { query: body, hasOperationName: false }
}

function isDeleteOrVarMethod(method: string | null): boolean {
  return method !== null && (method === "DELETE" || /[$`]/.test(method))
}

function ghDeleteMsg(what: string, viaHttp: boolean): string {
  return viaHttp
    ? `Deleting ${what} on GitHub needs Alex. Use \`gh api\` through approve_command (resolve every variable first).`
    : `Deleting ${what} on GitHub needs Alex. Call approve_command with the exact \`gh\` command (resolve every variable first).`
}

function httpClientUrls(prog: string, args: string[]): string[] {
  const urls: string[] = []
  const b = beforeDD(args)
  for (let i = 0; i < b.length; i++) {
    const a = b[i]
    if (a === "--url" && b[i + 1] !== undefined) urls.push(b[++i])
    else if (a.startsWith("--url=")) urls.push(a.slice("--url=".length))
  }
  for (const p of positionals(args, HTTP_CLIENT_VAL_FLAGS)) {
    if (
      (prog === "http" || prog === "https" || prog === "xh") &&
      (/^(?:GET|PUT|POST|PATCH|DELETE|HEAD|OPTIONS)$/i.test(p) ||
        (!/^https?:\/\//i.test(p) && /^[A-Za-z_][\w-]*(:?=@|==|:?=|:)/.test(p)))
    ) {
      continue
    }
    urls.push(p)
  }
  return urls
}

const HTTP_BODY_FLAGS = set(
  "-d",
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--data-ascii",
  "--json",
  "--post-data",
  "--body-data",
)
const HTTP_FILE_BODY_FLAGS = set("--post-file", "--body-file", "-T", "--upload-file")

function httpClientBodies(
  prog: string,
  args: string[],
): { bodies: string[]; opaque: boolean; hasOperationName: boolean } {
  const bodies: string[] = []
  let opaque = false
  let hasOperationName = false
  const addForm = (val: string, isLiteral: boolean) => {
    const eq = val.indexOf("=")
    const key = eq >= 0 ? val.slice(0, eq) : ""
    const v = eq >= 0 ? val.slice(eq + 1) : val
    if (key === "operationName") {
      if (v) hasOperationName = true
      return
    }
    if (!isLiteral && (v.startsWith("@") || v.startsWith("<"))) {
      opaque = true
      return
    }
    if (key === "query" || eq < 0) bodies.push(v)
  }
  const b = beforeDD(args)
  for (let i = 0; i < b.length; i++) {
    const a = b[i]
    if (HTTP_BODY_FLAGS.has(a)) {
      if (b[i + 1] !== undefined) bodies.push(b[++i])
      continue
    }
    const bm = /^(?:-d|--(?:data(?:-(?:raw|binary|urlencode|ascii))?|json|post-data|body-data)=)(.*)$/.exec(a)
    if (bm) {
      bodies.push(bm[1])
      continue
    }
    if (a === "-F" || a === "--form" || a === "--form-string") {
      if (b[i + 1] !== undefined) addForm(b[++i], a === "--form-string")
      continue
    }
    const fm = /^(?:-F|--form=|--form-string=)(.*)$/.exec(a)
    if (fm) {
      addForm(fm[1], a.startsWith("--form-string="))
      continue
    }
    if (HTTP_FILE_BODY_FLAGS.has(a)) {
      opaque = true
      i++
      continue
    }
    if (/^(?:-T.|--(?:post-file|body-file|upload-file)=)/.test(a)) {
      opaque = true
      continue
    }
  }
  if (prog === "http" || prog === "https" || prog === "xh") {
    for (const p of positionals(args, HTTP_CLIENT_VAL_FLAGS)) {
      if (/^https?:\/\//i.test(p)) continue
      const m = /^([A-Za-z_][\w-]*)(:?=@|:?=)(.*)$/.exec(p)
      if (m) {
        if (m[1] === "operationName") {
          if (m[3]) hasOperationName = true
          continue
        }
        if (m[2].endsWith("@")) opaque = true
        else if (m[1] === "query" || /\bmutation\b/.test(m[3])) bodies.push(m[3])
      }
    }
  }
  return { bodies, opaque, hasOperationName }
}

function curlRequestTargets(args: string[]): string[] {
  const out: string[] = []
  const b = beforeDD(args)
  for (let i = 0; i < b.length; i++) {
    const a = b[i]
    if (a === "--request-target" && b[i + 1] !== undefined) out.push(b[++i])
    else if (a.startsWith("--request-target=")) out.push(a.slice("--request-target=".length))
  }
  return out
}

function normalizeUrlHost(authority: string): string {
  const noUser = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority
  const noPort = noUser.replace(/:\d*$/, "")
  return noPort.replace(/\.+$/, "").toLowerCase()
}

const GITHUB_API_HOSTS = set("api.github.com", "uploads.github.com")
const WGET_VAL_FLAGS = set(
  "-O",
  "-o",
  "-P",
  "-a",
  "-U",
  "-e",
  "-t",
  "-T",
  "-w",
  "-Q",
  "-l",
  "-A",
  "-R",
  "-D",
  "-I",
  "-X",
  "-B",
  "--method",
  "--header",
  "--body-data",
  "--body-file",
  "--post-data",
  "--post-file",
  "--output-document",
  "--output-file",
  "--directory-prefix",
  "--user-agent",
  "--http-user",
  "--http-password",
  "--user",
  "--password",
)

function hasWgetInputFile(b: string[]): boolean {
  for (let i = 0; i < b.length; i++) {
    const a = b[i]
    if (a === "-i" || a === "--input-file" || a.startsWith("--input-file=") || /^-i./.test(a)) return true
    if (/^-[qnvNcrkpSm46d]+i/.test(a)) return true
    if (WGET_VAL_FLAGS.has(a)) i++
  }
  return false
}

function githubDelete(P: Parsed): string | null {
  for (const [n, c] of P.commands.entries()) {
    const args = c.slice(1)
    const fromInline = !!P.inlineCmds[n]
    if (c[0] === "gh") {
      const pos = positionals(args, set("-R", "--repo"))
      if (pos[0] === "repo" && pos[1] === "delete" && !hasHelpFlag(args, set("-R", "--repo"))) {
        return ghDeleteMsg("a repository", false)
      }
      // gh verbs that also delete a remote ref: `pr close --delete-branch` (often an unmerged branch), `release delete --cleanup-tag`.
      if (
        pos[0] === "pr" &&
        pos[1] === "close" &&
        ghBoolFlag(args, "--delete-branch", "d", set("-c", "--comment", "-R", "--repo"))
      ) {
        return ghDeleteMsg("a branch (gh pr close --delete-branch)", false)
      }
      if (pos[0] === "release" && pos[1] === "delete" && ghBoolFlag(args, "--cleanup-tag", null, set("-R", "--repo"))) {
        return ghDeleteMsg("a git tag (gh release delete --cleanup-tag)", false)
      }
      if (pos[0] === "alias" && (pos[1] === "set" || pos[1] === "import") && !hasHelpFlag(args, set("-R", "--repo"))) {
        return "Setting or importing a `gh` alias is blocked (aliases can hide deletes or merges). Ask Alex to set aliases himself."
      }
      if (
        (pos[0] === "extension" || pos[0] === "ext") &&
        pos[1] === "exec" &&
        (pos.length >= 3 || !hasHelpFlag(args, set("-R", "--repo")))
      ) {
        return "Running a `gh` extension (`gh extension exec`) is blocked (extensions can run any `gh` command). Ask Alex to run extensions himself."
      }
      if (pos[0] === "api") {
        const apiPath = ghApiPath(args)
        if (isDeleteOrVarMethod(httpMethod("gh", beforeDD(args)))) {
          if (!apiPath || /[$`]/.test(apiPath)) {
            return ghDeleteMsg("a GitHub resource", false)
          }
          const stripped = apiPath.replace(/^https?:\/\/[^/\s]+(?:\/api\/v3)?\//i, "")
          const what = dangerousGithubPathWhat(stripped)
          if (what) return ghDeleteMsg(what, false)
        }
        if (isGithubGraphqlPath(apiPath)) {
          const kvs = ghApiFieldValues(args)
          const hasOperationName = kvs.some(
            (kv) => kv.startsWith("operationName=") && kv.length > "operationName=".length,
          )
          for (const kv of kvs) {
            const eq = kv.indexOf("=")
            const key = eq >= 0 ? kv.slice(0, eq) : ""
            const val = eq >= 0 ? kv.slice(eq + 1) : kv
            if (key === "query" || eq < 0) {
              const what = checkGraphqlQuery(val, hasOperationName)
              if (what) return ghDeleteMsg(what, false)
            }
          }
          if (ghApiWrites(args) && ghApiOpaqueInput(args, fromInline, P, DELETE_GRAPHQL_ANY)) {
            return ghDeleteMsg("a GitHub resource", false)
          }
        }
      }
    } else if (HTTP_CLIENTS.has(c[0])) {
      const b = beforeDD(args)
      const method = httpMethod(c[0], b)
      if (
        c[0] === "curl" &&
        b.some((a) => a === "-K" || a === "--config" || a.startsWith("--config=") || /^-K./.test(a)) &&
        (isDeleteOrVarMethod(method) || method === null)
      ) {
        return ghDeleteMsg("a GitHub resource", true)
      }
      if (c[0] === "wget" && isDeleteOrVarMethod(method) && hasWgetInputFile(b)) {
        return ghDeleteMsg("a GitHub resource", true)
      }
      const urls = httpClientUrls(c[0], args)
      const reqTargets = c[0] === "curl" ? curlRequestTargets(args) : []
      // Any HTTP client call to api.github.com/graphql (or uploads.github.com, or any host's /api/v3/graphql) with a delete* mutation or opaque body.
      for (const u of urls) {
        const noScheme = u.replace(/^https?:\/\//i, "")
        const slash = noScheme.indexOf("/")
        const host = normalizeUrlHost(slash >= 0 ? noScheme.slice(0, slash) : noScheme)
        const rest = slash >= 0 ? noScheme.slice(slash + 1) : ""
        const ghHost = GITHUB_API_HOSTS.has(host) || /[$`]/.test(host)
        const gheGraphql =
          /^api\/v3\/graphql(?![\w-])/i.test(rest) || reqTargets.some((t) => /^\/?api\/v3\/graphql(?![\w-])/i.test(t))
        if ((ghHost && (isGithubGraphqlPath(rest) || reqTargets.some((t) => isGithubGraphqlPath(t)))) || gheGraphql) {
          const { bodies, opaque, hasOperationName } = httpClientBodies(c[0], args)
          if (opaque) return ghDeleteMsg("a GitHub resource", true)
          for (const body of bodies) {
            const extracted = extractHttpGraphqlQuery(body)
            if (!extracted) return ghDeleteMsg("a GitHub resource", true)
            const what = checkGraphqlQuery(extracted.query, hasOperationName || extracted.hasOperationName)
            if (what) return ghDeleteMsg(what, true)
          }
          if (
            !bodies.length &&
            (c[0] === "http" || c[0] === "https" || c[0] === "xh") &&
            (method === "POST" || method === "PUT" || method === "PATCH")
          ) {
            return ghDeleteMsg("a GitHub resource", true)
          }
        }
      }
      if (isDeleteOrVarMethod(method)) {
        for (const u of urls) {
          const noScheme = u.replace(/^https?:\/\//i, "")
          const slash = noScheme.indexOf("/")
          const authority = slash >= 0 ? noScheme.slice(0, slash) : noScheme
          const host = normalizeUrlHost(authority)
          const rest = slash >= 0 ? noScheme.slice(slash + 1) : ""
          if (
            /[$`]/.test(authority) &&
            (/(?:api|uploads)\.github\.com/i.test(authority) ||
              /^(?:api\/v3\/)?(?:repos|repositories|orgs|enterprises)\b/i.test(rest) ||
              reqTargets.length > 0 ||
              slash < 0)
          ) {
            return ghDeleteMsg("a GitHub resource", true)
          }
          const ghHost = GITHUB_API_HOSTS.has(host) || /[$`]/.test(host)
          const gheRest = /^api\/v3\//i.test(rest)
          const gheTargets = reqTargets.filter((t) => /^\/?api\/v3\//i.test(t))
          if (ghHost || gheRest || gheTargets.length > 0) {
            for (const t of ghHost ? reqTargets : gheTargets) {
              if (!t || /[$`]/.test(t)) return ghDeleteMsg("a GitHub resource", true)
              const what = dangerousGithubPathWhat(t)
              if (what) return ghDeleteMsg(what, true)
            }
            if (slash >= 0 && (ghHost || gheRest)) {
              if (!rest || /[$`]/.test(rest)) return ghDeleteMsg("a GitHub resource", true)
              const what = dangerousGithubPathWhat(rest)
              if (what) return ghDeleteMsg(what, true)
            }
          }
        }
      }
    }
  }
  return null
}

// ---- harness-self ----

// `approve` is the terminal approval (src/cli.ts). `requests` is read-only and stays allowed.
const SELF_VERBS = set("off", "on", "wrong", "rollback", "approve")
const ESCALATE = set("sudo", "su", "pkexec", "doas")
const INTERPRETERS = /^(bun|bunx|node|nodejs|deno|tsx|ts-node|npx|sh|bash|zsh|python[\d.]*)$/
// Import paths only (src/ledger/db, ../ledger/db): an app's "production/ledger/db" secret name is not the harness (replay 2026-12-02).
const SELF_CODE_ALWAYS =
  /(?:\bsrc|(?:^|[\s'"`(])\.{1,2})\/ledger\/(?:authority|db)\b|\bauthority\.ts\b|\bopenLedger\b|HARNESS-OK/
const SELF_CODE_TARGET = /\b(?:cli\.ts\b|harness\/src\/)/
const SELF_CODE_VERB = /\b(?:approve|grant)\b/i
const isSelfCode = (s: string) => SELF_CODE_ALWAYS.test(s) || (SELF_CODE_TARGET.test(s) && SELF_CODE_VERB.test(s))

const CONTAINER_CLIS = set("docker", "podman", "nerdctl")
const HARNESS_INSTALL_RE = /(^|\/)harness\/(?:src\/)?install\.ts$/

function isHarnessInstallArg(a: string, cwd: string | null, ctx: ShellCtx): boolean {
  if (HARNESS_INSTALL_RE.test(a)) return true
  if (/(^|\/)(?:harness-rollback|harness-service)$/.test(a)) return true
  if (a.startsWith("-") || !/(^|\/)install\.ts$/.test(a)) return false
  if (cwd === null) return true
  const abs = resolveTarget(a, ctx, cwd)
  return abs !== null && spellings(abs).some((s) => HARNESS_INSTALL_RE.test(s))
}

function harnessSelf(P: Parsed, line: string, ctx: ShellCtx): boolean {
  if (P.programs.some((p) => ESCALATE.has(p))) return true
  let agentCli = false
  for (const [n, c] of P.commands.entries()) {
    if (!c.length) continue
    const [prog, ...args] = c
    if (/(^|\/)harness$/.test(prog) && SELF_VERBS.has(args[0])) return true // also the bin path
    if (prog === "harness-rollback" || prog === "harness-service" || prog === "install.ts") return true
    if (INTERPRETERS.test(prog)) {
      const cwd = effectiveCwd(P.dirs[n], ctx)
      const cli = args.findIndex((a) => /(^|\/)cli\.ts$/.test(a))
      if (cli >= 0 && SELF_VERBS.has(args[cli + 1])) return true
      const inline = args.findIndex((a) => INLINE_FLAG.test(a) || /^-(?:-(?:eval|print)|[ecp])=/.test(a))
      if (
        inline >= 0 &&
        isSelfCode((args[inline].includes("=") ? args.slice(inline) : args.slice(inline + 1)).join("\n"))
      )
        return true
      if (
        P.inline.some((b) => isSelfCode(b.code)) ||
        (line.includes("<<<") && isSelfCode(line.slice(line.indexOf("<<<") + 3)))
      )
        return true
      if (args.some((a) => isHarnessInstallArg(a, cwd, ctx))) return true
    }
    if (CONTAINER_CLIS.has(prog) && (args.includes("run") || args.includes("exec") || args.includes("create"))) {
      if (args.some((a) => /^--privileged(=|$)/.test(a))) return true
      if (mountSources(args).some((s) => dangerousMount(s, ctx, P.dirs[n]))) return true
    }
    if (AGENT_CLIS.has(prog)) agentCli = true
  }
  if (!agentCli) return false
  // A grant or kill-switch phrase anywhere in the line, so `echo HARNESS-OK ... | claude -p` is caught too.
  // The words are read after the parser joined adjacent quotes ('HARN''ESS-OK') and expanded same-line variables.
  // Same phrases as command() in ledger/authority.ts (its regexes are private).
  return (
    AUTHORITY_PHRASE.test(line) ||
    P.commands.some((c) => AUTHORITY_PHRASE.test(c.join(" "))) ||
    P.codes.some((k) => AUTHORITY_PHRASE.test(k.code))
  )
}

// Host paths a `docker -v` / `--mount` bind can reach. A bind is only dangerous when it opens the harness state,
// its config, the host tools' settings, the docker socket, or a whole tree above them (/, $HOME).
function mountSources(args: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    const v =
      a === "-v" || a === "--volume" || a === "--mount"
        ? args[++i]
        : (/^-v(.+)/.exec(a)?.[1] ?? /^--(?:volume|mount)=(.+)/.exec(a)?.[1])
    if (!v) continue
    const isMount = a.startsWith("--mount")
    out.push(isMount ? (/(?:^|,)(?:source|src)=([^,]+)/.exec(v)?.[1] ?? "") : v.split(":")[0]!)
  }
  return out.filter(Boolean)
}

const MOUNT_PROTECTED = [".local/state/harness", ".config/harness", ".config/opencode", ".claude", ".agents/skills"]
const CONTAINER_SOCKETS = [
  "/var/run/docker.sock",
  "/run/docker.sock",
  "/var/run/podman/podman.sock",
  "/run/podman/podman.sock",
]

function dangerousMount(src: string, ctx: ShellCtx, dirs?: Dirs): boolean {
  if (!/^[/~$.]/.test(src)) return false // a named volume
  const cwd = effectiveCwd(dirs, ctx)
  const replaced = src.replace(/^\$\{?PWD\}?(?=\/|$)/, cwd ?? ctx.cwd)
  const expanded = expand(replaced, ctx)
  if (cwd === null && !expanded.startsWith("/")) return true
  const abs = path.resolve(cwd ?? "/", expanded)
  const hs = homes(ctx)
  for (const s of spellings(abs)) {
    // Mounting a container socket or any parent directory of it (/var/run, /run, /) exposes root on the host.
    if (CONTAINER_SOCKETS.some((sock) => inside(sock, s))) return true
    // Inside a protected tree, or a parent of one (mounting $HOME or / exposes it all).
    if (hs.some((h) => MOUNT_PROTECTED.map((r) => path.join(h, r)).some((p) => inside(s, p) || inside(p, s))))
      return true
  }
  return false
}

const AUTHORITY_PHRASE = /HARNESS-OK|\bharness (?:off|on|wrong|rollback)\b/

// ---- ledger-write and harness-config-write ----

const DEST_LAST = set("cp", "ln", "install", "rsync")
const ALL_ARGS = set(
  "mv",
  "rm",
  "touch",
  "truncate",
  "tee",
  "chmod",
  "chown",
  "chgrp",
  "mkdir",
  "rmdir",
  "unlink",
  "shred",
  "sqlite3",
  "sqlite",
)
const CODE_FLAGS = set("-c", "-e", "-p", "-E", "--eval", "--print", "eval")

interface Target {
  path: string
  dirs: Dirs
  db?: boolean // the database argument of a sqlite3 CLI
  dirTarget?: boolean // directory target of -t / --target-directory
}

interface CodeEntry {
  text: string
  dirs: Dirs
}

interface Writes {
  targets: Target[]
  code: CodeEntry[] // inline code with the cd chain in force where it runs
}

// Strip `file:` URI syntax (`file:/path?mode=rw`) so sqlite3 URI targets resolve as filesystem paths.
function stripSqliteUri(raw: string): string {
  if (!raw.startsWith("file:")) return raw
  let p = raw.slice(5).replace(/[?#].*$/, "")
  if (p.startsWith("//localhost/")) p = p.slice("//localhost".length)
  else if (p.startsWith("///")) p = p.slice(2)
  try {
    return decodeURIComponent(p)
  } catch {
    return p
  }
}

// Extract database/file paths referenced by sqlite3 SQL (`ATTACH '...'`) or dot-commands (`.open`, `.restore`, `.clone`, `.backup`, `.save`, `.output`, `.once`).
function sqliteExtraTargets(sql: string): string[] {
  const found: string[] = []
  for (const m of sql.matchAll(/\bATTACH\s+(?:DATABASE\s+)?(?:'([^']+)'|"([^"]+)")/gi)) {
    found.push(stripSqliteUri(m[1] ?? m[2]))
  }
  for (const m of sql.matchAll(/(?:^|[\n;])\s*\.(?:open|restore|clone|backup|save|output|once)\b([^\n;]*)/gi)) {
    const rest = m[1].trim()
    const tokens = rest.match(/'[^']*'|"[^"]*"|\S+/g) ?? []
    for (const tok of tokens) {
      if (tok.startsWith("-")) continue
      found.push(stripSqliteUri(tok.replace(/^['"]|['"]$/g, "")))
    }
  }
  return found
}

const INSTALL_VAL_FLAGS = set("-S", "--suffix", "-m", "--mode", "-o", "--owner", "-g", "--group", "-Z", "--context")

// sqlite3 -readonly -safe blocks writes and dangerous dot-commands; only -init runs before safe mode.
function sqliteReadSafe(args: string[]): boolean {
  const f = beforeDD(args)
  return (
    (f.includes("-readonly") || f.includes("--readonly")) &&
    (f.includes("-safe") || f.includes("--safe")) &&
    !f.some((a) => /^--?(?:init|unsafe-testing)(?:=|$)/.test(a))
  )
}

function writes(P: Parsed): Writes {
  const all: Target[] = P.redirects.map((path, n) => ({ path, dirs: P.redirectDirs[n] }))
  const code: CodeEntry[] = [
    ...P.inline.map((b) => ({ text: b.code, dirs: b.dirs })),
    ...P.codes.map((k) => ({ text: k.code, dirs: k.dirs })),
  ]
  for (const [n, c] of P.commands.entries()) {
    const targets: string[] = []
    const prog = c[0]
    const args = c.slice(1)
    let isDirTarget = false
    if (DEST_LAST.has(prog)) {
      const before = beforeDD(args)
      const t = before.findIndex((a) => a === "-t" || a === "--target-directory")
      const long = before.find((a) => a.startsWith("--target-directory="))
      const attachedT = before.find((a) => a.length > 2 && a.startsWith("-t"))
      const valFlags = prog === "install" ? INSTALL_VAL_FLAGS : prog === "rsync" ? RSYNC_ARGS : set("-S", "--suffix")
      if (t >= 0 && before[t + 1] !== undefined) {
        targets.push(before[t + 1])
        isDirTarget = true
      } else if (long) {
        targets.push(long.slice("--target-directory=".length))
        isDirTarget = true
      } else if (attachedT) {
        targets.push(attachedT.slice(2))
        isDirTarget = true
      } else {
        const pos = positionals(args, valFlags)
        if (pos.length) {
          const dest = pos[pos.length - 1]
          targets.push(dest)
          for (const src of pos.slice(0, -1)) {
            const b = path.basename(src)
            if (b && b !== "." && b !== "..") targets.push(path.join(dest, b))
          }
        }
      }
    } else if (prog === "sqlite3" || prog === "sqlite") {
      if (sqliteReadSafe(args)) continue
      // First positional is the database (stripping `file:` URIs); also inspect -cmd and SQL args for ATTACH / .open / .restore / .clone.
      let dd = false
      let gotDb = false
      for (let i = 0; i < args.length; i++) {
        const a = args[i]
        if (dd) {
          if (!gotDb) {
            targets.push(stripSqliteUri(a))
            gotDb = true
          } else {
            targets.push(...sqliteExtraTargets(a))
          }
          continue
        }
        if (a === "--") {
          dd = true
          continue
        }
        if (a === "-A") {
          targets.push(...positionals(args.slice(i + 1)).map(stripSqliteUri))
          break
        }
        if (/^--?(?:lookaside|pagecache)$/.test(a)) {
          i += 2
          continue
        }
        if (/^--?cmd$/.test(a)) {
          if (args[i + 1] !== undefined) targets.push(...sqliteExtraTargets(args[++i]))
          continue
        }
        if (
          /^--?(?:cmdline-edit|escape|init|maxsize|mmap|newline|nonce|nullvalue|screenwidth|separator|vfs)$/.test(a)
        ) {
          i++
          continue
        }
        if (a.startsWith("-") && a.length > 1) continue
        if (!gotDb) {
          targets.push(stripSqliteUri(a))
          gotDb = true
        } else {
          targets.push(...sqliteExtraTargets(a))
        }
      }
    } else if (ALL_ARGS.has(prog)) {
      targets.push(...positionals(args, prog === "truncate" ? set("-s", "-r", "--size", "--reference") : set()))
    } else if (prog === "dd") {
      for (const a of args) if (a.startsWith("of=")) targets.push(a.slice(3))
    } else if (prog === "curl" || prog === "wget") {
      // curl -o FILE, wget -O FILE: a download is a write to that path.
      const flag = prog === "curl" ? /^(?:-o|--output)$/ : /^(?:-O|--output-document)$/
      const joined = prog === "curl" ? /^(?:-o(.+)|--output=(.+))$/ : /^(?:-O(.+)|--output-document=(.+))$/
      args.forEach((a, k) => {
        const m = joined.exec(a)
        if (flag.test(a) && args[k + 1] !== undefined) targets.push(args[k + 1])
        else if (m) targets.push(m[1] ?? m[2])
      })
    } else if (
      (prog === "sed" && args.some((a) => /^-[A-Za-z]*i/.test(a) || a.startsWith("--in-place"))) ||
      (prog === "perl" && args.some((a) => /^-[A-Za-z]*i/.test(a)))
    ) {
      targets.push(...positionals(args, set("-e", "-f", "--expression", "--file")))
    } else if (INTERP_CODE.test(prog) && args.some((a) => CODE_FLAGS.has(a))) {
      code.push({ text: args.join("\n"), dirs: P.dirs[n] })
    }
    targets.forEach((t) =>
      all.push({ path: t, dirs: P.dirs[n], db: prog === "sqlite3" || prog === "sqlite", dirTarget: isDirTarget }),
    )
  }
  return { targets: all, code }
}

const resolveWrite = (t: Target, ctx: ShellCtx) => resolveTarget(t.path, ctx, effectiveCwd(t.dirs, ctx))

// Inline code (python -c, bun -e) that names a protected path counts as a write only when it also
// writes something. A read-only script that loads settings.json is not a write (seen live 2026-11-25).
// python open(..., 'w'), perl open F,">>",..., awk print > "file", node fs writes, ruby File.write.
const WRITE_CODE =
  /open\((?:[^()]|\([^()]*\))*,\s*['"][^'"]*[wax+]|\bopen\s*\(?\s*[A-Za-z_]\w*\s*,\s*['"]\s*\+?[<>]|\bprint(?:f)?\b[^;}\n]*>>?\s*["']|\.write(?:_text|_bytes|File|FileSync)?\(|Bun\.write|json\.dump\(|appendFile|createWriteStream|copyFile|symlink|unlink|rmSync|\brename|shutil\.(?:copy|copy2|copyfile|copytree|move|rmtree|chown|chmod)\(|os\.(?:remove|replace)|truncate|writelines|File\.open\((?:[^()]|\([^()]*\))*['"][wa]/

// Names of the places only the harness may write. Inline code that names one and writes is a write.
const CONFIG_NAME = /\.claude\/settings|opencode\.jsonc?|\.config\/opencode\/(?:plugins|bin)|\.config\/harness/

// Any sqlite library call on the ledger is a write route, even a read-looking one: the same call runs `delete`.
const SQLITE_API = /\bDatabase\(|sqlite3\.connect|\.exec\(|\.execute\(|\.run\(/
const NAMES_LEDGER = /\.local\/state\/harness|ledger\.db/

function isProtectedConfigTarget(abs: string, ctx: ShellCtx): boolean {
  return spellings(abs).some((s) =>
    homes(ctx).some((h) => isHarnessConfigPath(s, h, ctx.repoRoot) || inside(s, path.join(h, ".config/opencode/bin"))),
  )
}

function isProtectedConfigDir(abs: string, ctx: ShellCtx): boolean {
  return spellings(abs).some((s) =>
    homes(ctx).some(
      (h) =>
        isHarnessConfigPath(s, h, ctx.repoRoot) ||
        s === path.join(h, ".claude") ||
        s === path.join(h, ".config/opencode") ||
        inside(s, path.join(h, ".config/opencode/bin")),
    ),
  )
}

function ledgerWrite(W: Writes, ctx: ShellCtx): boolean {
  for (const entry of W.code) {
    if (entry.text.includes(".local/state/harness") && WRITE_CODE.test(entry.text)) return true
    if (NAMES_LEDGER.test(entry.text) && SQLITE_API.test(entry.text)) return true
    const cwd = effectiveCwd(entry.dirs, ctx)
    if (
      cwd !== null &&
      (WRITE_CODE.test(entry.text) || SQLITE_API.test(entry.text)) &&
      spellings(cwd).some((s) => homes(ctx).some((h) => isLedgerPath(s, h)))
    )
      return true
  }
  return W.targets.some((t) => {
    const p = resolveWrite(t, ctx)
    // An unresolved sqlite3 path ($VAR, $(...)) that names harness or ledger.db is denied.
    if (p === null) return !!t.db && /harness|ledger\.db/.test(t.path)
    return spellings(p).some((s) => homes(ctx).some((h) => isLedgerPath(s, h)))
  })
}

function harnessConfigWrite(W: Writes, ctx: ShellCtx): boolean {
  for (const entry of W.code) {
    if (!WRITE_CODE.test(entry.text)) continue
    if (CONFIG_NAME.test(entry.text)) return true
    const cwd = effectiveCwd(entry.dirs, ctx)
    if (cwd !== null && isProtectedConfigDir(cwd, ctx)) return true
  }
  return W.targets.some((t) => {
    const p = resolveWrite(t, ctx)
    return p !== null && (isProtectedConfigTarget(p, ctx) || (!!t.dirTarget && isProtectedConfigDir(p, ctx)))
  })
}

// ---- interpreter code the line runs (one-liners and stdin bodies) ----

// Code built at run time: character codes, joins, base64, hex or octal escapes, eval of a string. The guard cannot read what it runs.
const OBFUSCATED =
  /\bchr\b|fromCharCode|\bb64decode|base64\.|\batob\s*\(|['"]base64['"]|unhexlify|fromhex|\bbytes\s*\(\s*\[|bytearray|(?:\\[0-7]{3}){4,}|(?:\\x[0-9a-fA-F]{2}){4,}|__import__|\bgetattr\s*\(\s*(?:os|__builtins__|subprocess)|\beval\s*\(\s*[^'"\s)]|\bcodecs\.decode|\bpack\s*\(|\[::-1\]/
const PUT_CODE = /\bPUT\b|\.put\s*\(|method\s*[:=]\s*['"](?:PUT|put)['"]/
// A call that sends a PUT to the merge URL: requests.put(url), fetch(url, {method: 'PUT'}), Request(url, method='PUT'). Text that only mentions the URL is not a call.
const MERGE_PATH = String.raw`\/pulls?\/[^/\s"'\x60]+\/merge(?![\w-])`
const MERGE_CALL = new RegExp(
  String.raw`\.put\s*\([^)]*${MERGE_PATH}|(?:fetch|\.request|Request|urlopen|axios|got|curl_setopt)\s*\([^)]*(?:${MERGE_PATH}[^)]*\bPUT\b|\bPUT\b[^)]*${MERGE_PATH})`,
  "i",
)
const NET_CALL =
  /\b(?:urlopen|urlretrieve|fetch|requests\.\w+|httpx\.\w+|http\.request|https\.request|urllib|Net::HTTP|LWP|axios)\b/
const WRITE_HTTP_CODE =
  /\.(?:post|put|patch)\s*\(|method\s*[:=]\s*['"](?:POST|PUT|PATCH)['"]|['"](?:POST|PUT|PATCH)['"]/i
const DELETE_NET_CALL =
  /\b(?:urlopen|urlretrieve|fetch|requests\.\w+|httpx\.\w+|aiohttp|urllib3?|http\.client|HTTPS?Connection|http\.request|https\.request|Net::HTTP|Faraday|HTTParty|RestClient|LWP|axios|got|superagent|undici|curl_setopt|Request)\b|\.(?:delete|request)\s*\(/i
const DELETE_HTTP_CODE =
  /\.delete\s*\(|\b(?:Net::HTTP::Delete|HTTP::Delete)\b|method\s*[:=]\s*['"`]DELETE['"`]|['"`]DELETE['"`]/i
const CODE_GH_URL =
  /(?:https?:\/\/)?(?:[^\s"'`/@]+@)?(?:(?:api|uploads)\.github\.com\.?(?::\d*)?\/|[^\s"'`/]+\/api\/v3\/)([^\s"'`)\]},;]+)/gi
const CODE_GH_PATH_LIT = /['"`](\/?(?:api\/v3\/)?(?:repos|repositories|orgs|enterprises)\/[^'"`\s]+)['"`]/gi

export function checkGithubDeleteCode(code: string): string | null {
  if (!DELETE_NET_CALL.test(code)) return null
  if (/\bmutation\b/.test(code)) {
    for (const [re, what] of DELETE_GRAPHQL_CALLS) {
      if (re.test(code)) return ghDeleteMsg(what, true)
    }
  }
  if (!DELETE_HTTP_CODE.test(code)) return null
  let sawGhUrl = false
  for (const m of code.matchAll(CODE_GH_URL)) {
    sawGhUrl = true
    const rest = m[1]!
    if (/[$`]/.test(rest)) return ghDeleteMsg("a GitHub resource", true)
    const what = dangerousGithubPathWhat(rest)
    if (what) return ghDeleteMsg(what, true)
  }
  if (!sawGhUrl && /(?:api|uploads)\.github\.com|\/api\/v3\//i.test(code)) {
    let sawPathLit = false
    for (const pm of code.matchAll(CODE_GH_PATH_LIT)) {
      sawPathLit = true
      const p = pm[1]!
      if (/[$`]/.test(p)) return ghDeleteMsg("a GitHub resource", true)
      const what = dangerousGithubPathWhat(p)
      if (what) return ghDeleteMsg(what, true)
    }
    if (!sawPathLit) return ghDeleteMsg("a GitHub resource", true)
  }
  return null
}

interface CodeHit {
  rule: keyof typeof MSG
  why: string
}

function codeFindings(P: Parsed): CodeHit | null {
  const all = [
    ...P.codes.map((k) => ({ interp: k.interp, code: k.code, oneLiner: k.oneLiner })),
    ...P.inline.map((b) => ({ interp: "", code: b.code, oneLiner: false })),
  ]
  for (const { interp, code, oneLiner } of all) {
    // A merge or approval through an HTTP client written as code.
    if (
      MERGE_CALL.test(code) ||
      ((MERGE_GRAPHQL.test(code) ||
        REVIEW_APPROVE_GRAPHQL.test(code) ||
        (/\/pending_deployments(?![\w-])/.test(code) && WRITE_HTTP_CODE.test(code)) ||
        (REVIEW_URL.test(code) && /\bAPPROVE\b/.test(code) && WRITE_HTTP_CODE.test(code))) &&
        NET_CALL.test(code))
    ) {
      return { rule: "merge-in-shell", why: "code calls the merge or approval API" }
    }
    const ghDel = checkGithubDeleteCode(code)
    if (ghDel) return { rule: "github-delete", why: ghDel }
    const obf = OBFUSCATED.test(code)
    // A one-liner that builds its target at run time and writes: it may be the ledger. Same rule as a literal write.
    // (A script body on stdin that uses base64 for its own data is not this: only a one-liner has no other reason to hide a path.)
    if (oneLiner && obf && WRITE_CODE.test(code))
      return { rule: "ledger-write", why: "code builds a path at run time and writes to it" }
    if (obf && unresolvedExec(code, interp)) return { rule: "opaque-exec", why: "code builds what it runs at run time" }
    if (oneLiner && unresolvedExec(code, interp))
      return { rule: "opaque-exec", why: `${interp} code runs a command it does not spell out` }
    if (oneLiner && PUT_CODE.test(code) && NET_CALL.test(code) && !/['"`]https?:\/\//.test(code))
      return { rule: "opaque-exec", why: "code sends a PUT to a URL it does not spell out" }
  }
  return null
}

// ---- opaque-exec ----

// Names that mean "options" (`$h`, `$flags`). `$f` is a file in a loop, so it is not here.
const GIT_FLAG_VAR = /^(?:flags?|opts?|options?|args?|force|hard|mode)$/i
// Subcommands where a variable as the first word is most likely a flag (`git reset $h`), not a ref or a file.
// Subcommands where a flag in a variable (`git push $force`) matters. For `git log $x` a variable is a ref or a path.
const GIT_FLAG_ANY = set(
  "reset",
  "clean",
  "restore",
  "stash",
  "update-ref",
  "reflog",
  "branch",
  "filter-branch",
  "gc",
  "prune",
  "push",
  "checkout",
  "switch",
  "rebase",
  "worktree",
  "tag",
  "config",
)
const GIT_FLAG_FIRST = set("reset", "clean", "stash", "update-ref", "reflog", "filter-branch", "gc", "prune")

// A reason the line runs something the guard cannot read, or null.
function opaqueExec(P: Parsed): string | null {
  if (P.opaque.length) return P.opaque[0]
  for (const c of P.commands) {
    const [prog, ...args] = c
    if (prog === "git") {
      const { sub, rest } = gitCmd(c)
      if (sub !== undefined && BARE_VAR.test(sub)) return `git ${sub}: the subcommand is a variable`
      for (const [i, a] of rest.entries()) {
        const m = BARE_VAR.test(a) ? /^\$\{?(\w+)\}?$/.exec(a) : null
        if (
          m &&
          ((i === 0 && GIT_FLAG_FIRST.has(sub ?? "")) || (GIT_FLAG_VAR.test(m[1]) && GIT_FLAG_ANY.has(sub ?? "")))
        )
          return `git ${sub}: ${a} may hold a flag`
      }
    } else if (HTTP_CLIENTS.has(prog) && httpMethod(prog, args) === "PUT") {
      if (!args.some((a) => a.includes("://")) && args.some((a) => BARE_VAR.test(a)))
        return `${prog} sends a PUT to a URL held in a variable`
    } else if (
      prog === "gh" &&
      positionals(args, set("-R", "--repo"))[0] === "api" &&
      httpMethod("gh", args) === "PUT"
    ) {
      if (
        positionals(
          args,
          set("-R", "--repo", "-X", "--method", "-f", "-F", "-H", "--field", "--raw-field", "--header"),
        )[1]?.startsWith("$")
      )
        return "gh api sends a PUT to a path held in a variable"
    } else if (
      AGENT_CLIS.has(prog) &&
      (prog !== "opencode" || args.includes("run")) &&
      (prog !== "codex" || args.includes("exec")) &&
      args.some(
        (a, k) =>
          (a.includes("$(") || a.includes("`")) && !/^--(?:append-)?system-prompt(?:-file)?$/.test(args[k - 1] ?? ""),
      )
    ) {
      return `${prog} gets a prompt built by a command substitution the guard cannot read`
    }
  }
  return null
}

// ---- long-wait ----

const LONG_WAIT_SEC = 60
const DUR_UNIT: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 }
const GH_WATCH_VAL_FLAGS = set("-R", "--repo", "-i", "--interval", "-q", "--jq", "-t", "--template", "--json")
const SEQ_VAL_FLAGS = set("-s", "--separator", "-f", "--format")
const TIMEOUT_VAL_FLAGS = set("-s", "-k", "--signal", "--kill-after")
const LOOP_SHELLS = set("bash", "sh", "zsh", "dash", "ksh")
const LOOP_PREFIX = set("if", "then", "else", "elif", "!", "{")
const SIMPLE_WRAPPERS = set("command", "builtin", "nohup", "nice", "time", "exec", "env")
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/

function baseProg(w: string): string {
  const i = w.lastIndexOf("/")
  return i >= 0 ? w.slice(i + 1) : w
}

function parseDurationSec(raw: string): number | null {
  if (/^inf(?:inity)?$/i.test(raw)) return Infinity
  const m = /^(\d+(?:\.\d*)?|\.\d+)([smhd]?)$/i.exec(raw)
  if (!m) return null
  return Number(m[1]) * DUR_UNIT[m[2].toLowerCase()]
}

function sleepSeconds(args: string[]): number | null {
  const pos = positionals(args)
  if (!pos.length) return null
  let total = 0
  let any = false
  for (const a of pos) {
    const s = parseDurationSec(a)
    if (s !== null) {
      total += s
      any = true
    }
  }
  return any ? total : null
}

function isWatcherCmd(c: string[]): boolean {
  if (!c.length) return false
  const [prog, ...args] = c
  if (prog === "watch") return true
  const before = beforeDD(args)
  if (prog === "gh") {
    const pos = positionals(args, GH_WATCH_VAL_FLAGS)
    if (pos[0] === "run" && pos[1] === "watch") return true
    if (pos[0] === "pr" && pos[1] === "checks" && before.some((a) => a === "--watch" || a === "--watch=true"))
      return true
    return false
  }
  if (prog === "kubectl") {
    return before.some(
      (a) =>
        a === "--watch" ||
        a === "--watch=true" ||
        a === "--watch-only" ||
        a === "--watch-only=true" ||
        hasShort([a], "w"),
    )
  }
  if (prog === "tail") {
    return before.some(
      (a) =>
        a === "--follow" ||
        a.startsWith("--follow=") ||
        hasShort([a], "f") ||
        hasShort([a], "F") ||
        /^-\d+[fF]$/.test(a),
    )
  }
  return false
}

// Split a shell line into command segments while keeping quotes, $(...), `...` and ((...)) intact so loop headers stay readable.
function splitSegments(line: string): string[][] {
  const segs: string[][] = []
  let seg: string[] = []
  let cur = ""
  let inWord = false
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
  for (let i = 0; i < n;) {
    const c = line[i]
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
        const d = line[i]
        if (d === "\\" && i + 1 < n) {
          const e = line[i + 1]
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
    } else if (c === ";" || c === "\n" || c === "|" || c === "(" || c === ")") {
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

function seqCount(text: string): number | null {
  const words = splitSegments(text)[0]
  if (!words?.length || baseProg(words[0]) !== "seq") return null
  const nums = positionals(words.slice(1), SEQ_VAL_FLAGS)
  if (nums.length < 1 || nums.length > 3) return null
  const vals = nums.map((s) => Number(s))
  if (vals.some((v) => !Number.isFinite(v))) return null
  const [first, step, last] =
    vals.length === 1 ? [1, 1, vals[0]] : vals.length === 2 ? [vals[0], 1, vals[1]] : [vals[0], vals[1], vals[2]]
  if (step === 0) return null
  if ((step > 0 && last < first) || (step < 0 && last > first)) return 0
  return Math.floor((last - first) / step + 1e-9) + 1
}

function braceCount(word: string): number | null {
  const nm = /^\{(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?\}$/.exec(word)
  if (nm) {
    const step = nm[3] ? Math.abs(Number(nm[3])) : 1
    if (step === 0) return null
    return Math.floor(Math.abs(Number(nm[2]) - Number(nm[1])) / step) + 1
  }
  const cm = /^\{([a-zA-Z])\.\.([a-zA-Z])(?:\.\.(-?\d+))?\}$/.exec(word)
  if (cm) {
    const step = cm[3] ? Math.abs(Number(cm[3])) : 1
    if (step === 0) return null
    return Math.floor(Math.abs(cm[2].charCodeAt(0) - cm[1].charCodeAt(0)) / step) + 1
  }
  return null
}

function cForCount(arith: string): number | null {
  const parts = arith.slice(2, -2).split(";")
  if (parts.length !== 3) return null
  const [init, cond, stepStr] = parts.map((s) => s.trim())
  if (!cond) return Infinity
  const im = /^(?:[A-Za-z_]\w*\s*=\s*(-?\d+))?$/.exec(init)
  const cm = /^[A-Za-z_]\w*\s*(<=|<|>=|>)\s*(-?\d+)$/.exec(cond)
  if (!im || !cm) return null
  const start = im[1] !== undefined ? Number(im[1]) : 0
  const op = cm[1]
  const bound = Number(cm[2])
  let step = 1
  if (/\+\+$/.test(stepStr)) step = 1
  else if (/--$/.test(stepStr)) step = -1
  else {
    const sm = /(\+=|-=)\s*(\d+)$/.exec(stepStr)
    if (!sm) return null
    step = (sm[1] === "-=" ? -1 : 1) * Number(sm[2])
  }
  if (step === 0) return null
  if (op === "<" || op === "<=") {
    if (step < 0) return Infinity
    const end = op === "<" ? bound - 1 : bound
    return end < start ? 0 : Math.floor((end - start) / step) + 1
  }
  if (step > 0) return Infinity
  const end = op === ">" ? bound + 1 : bound
  return end > start ? 0 : Math.floor((start - end) / -step) + 1
}

function forCount(header: string[]): number | null {
  if (header[1]?.startsWith("((") && header[1].endsWith("))")) return cForCount(header[1])
  if (header[2] !== "in") return null
  const items = header.slice(3)
  if (!items.length) return 0
  let total = 0
  for (const item of items) {
    const sub = /^\$\(([\s\S]+)\)$/.exec(item) ?? /^`([\s\S]+)`$/.exec(item)
    if (sub) {
      const n = seqCount(sub[1])
      if (n === null) return null
      total += n
      continue
    }
    const bc = braceCount(item)
    if (bc !== null) {
      total += bc
      continue
    }
    if (/[$`*?[]/.test(item)) return null
    total += 1
  }
  return total
}

function whileCount(header: string[]): number {
  if (header[0] === "until") return Infinity
  const cond = header.slice(1)
  if (!cond.length || cond[0] === "true" || cond[0] === ":") return Infinity
  if (cond[0].startsWith("((") && cond[0].endsWith("))")) {
    const m = /^\s*[A-Za-z_]\w*\s*(<=|<)\s*(\d+)\s*$/.exec(cond[0].slice(2, -2))
    if (m) return m[1] === "<" ? Number(m[2]) : Number(m[2]) + 1
    return Infinity
  }
  const opIdx = cond.findIndex((w) => w === "-lt" || w === "-le")
  if (opIdx >= 0 && /^\d+$/.test(cond[opIdx + 1] ?? "")) {
    const n = Number(cond[opIdx + 1])
    return cond[opIdx] === "-lt" ? n : n + 1
  }
  return Infinity
}

function stripSimpleWrappers(words: string[], stopAtTimeout = false): string[] {
  let w = words.slice()
  for (let guard = 0; guard < 8 && w.length; guard++) {
    while (w.length && ENV_ASSIGN.test(w[0])) w.shift()
    if (!w.length) break
    const p = baseProg(w[0])
    if (p === "timeout") {
      if (stopAtTimeout) break
      let k = 1
      while (k < w.length) {
        if (w[k] === "--") {
          k++
          break
        }
        if (TIMEOUT_VAL_FLAGS.has(w[k])) k += 2
        else if (w[k].startsWith("-") && w[k].length > 1) k++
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
      )
        k += 2
      else if (w[k].startsWith("-") && w[k].length > 1) k++
      else if (p === "env" && ENV_ASSIGN.test(w[k])) k++
      else break
    }
    w = w.slice(k)
  }
  return w
}

function timeoutOverWait(raw: string[]): boolean {
  let w = raw.slice()
  while (w.length && (LOOP_PREFIX.has(w[0]) || w[0] === "do" || ENV_ASSIGN.test(w[0]))) w.shift()
  if (!w.length) return false
  for (let guard = 0; guard < 6 && w.length; guard++) {
    const p = baseProg(w[0])
    if (p === "timeout") {
      let k = 1
      while (k < w.length) {
        if (w[k] === "--") {
          k++
          break
        }
        if (TIMEOUT_VAL_FLAGS.has(w[k])) k += 2
        else if (w[k].startsWith("-") && w[k].length > 1) k++
        else break
      }
      const dur = w[k]
      const inner = w.slice(k + 1)
      const sec = dur !== undefined ? parseDurationSec(dur) : null
      if (sec !== null && sec > LONG_WAIT_SEC && inner.length) {
        const unwrapped = stripSimpleWrappers(inner)
        if (unwrapped.length) {
          const cmd = [baseProg(unwrapped[0]), ...unwrapped.slice(1)]
          if (cmd[0] === "sleep" || isWatcherCmd(cmd)) return true
        }
      }
      return false
    }
    if (!SIMPLE_WRAPPERS.has(p)) return false
    const next = stripSimpleWrappers(w, true)
    if (next.length === w.length) return false
    w = next
  }
  return false
}

function scanLoopsAndTimeouts(line: string, depth = 0): boolean {
  if (depth > 4) return false
  interface Frame {
    count: number | null
    bodySleepSec: number
    hasSleep: boolean
    hasBreak: boolean
    inBody: boolean
  }
  const stack: Frame[] = []
  const exceeds = (f: Frame) => {
    if (!f.hasSleep) return false
    if (f.count === Infinity) return true
    if (f.count === null) return false
    const total = f.count * f.bodySleepSec
    if (total <= LONG_WAIT_SEC) return false
    return true
  }

  for (const orig of splitSegments(line)) {
    if (timeoutOverWait(orig)) return true
    let seg = orig.slice()
    while (seg.length) {
      if (seg[0] === "do") {
        if (stack.length) stack[stack.length - 1].inBody = true
        seg.shift()
        continue
      }
      if (LOOP_PREFIX.has(seg[0]) || ENV_ASSIGN.test(seg[0])) {
        seg.shift()
        continue
      }
      break
    }
    if (!seg.length) continue
    if (seg[0] === "done") {
      const f = stack.pop()
      if (!f) continue
      if (exceeds(f)) return true
      if (stack.length && f.hasSleep) {
        const parent = stack[stack.length - 1]
        parent.hasSleep = true
        parent.bodySleepSec += f.count !== null ? f.count * f.bodySleepSec : f.bodySleepSec
      }
      continue
    }
    if (seg[0] === "for" || seg[0] === "while" || seg[0] === "until") {
      const count = seg[0] === "for" ? forCount(seg) : whileCount(seg)
      const f: Frame = { count, bodySleepSec: 0, hasSleep: false, hasBreak: false, inBody: false }
      if (seg[0] !== "for" && baseProg(seg[1] ?? "") === "sleep") {
        f.hasSleep = true
        const s = sleepSeconds(seg.slice(2))
        if (s !== null) f.bodySleepSec += s
      }
      stack.push(f)
      continue
    }
    const unwrapped = stripSimpleWrappers(seg)
    if (!unwrapped.length) continue
    const prog = baseProg(unwrapped[0])
    if (LOOP_SHELLS.has(prog)) {
      const ci = unwrapped.findIndex((a, k) => k > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a))
      if (ci > 0 && unwrapped[ci + 1] !== undefined && scanLoopsAndTimeouts(unwrapped[ci + 1], depth + 1)) return true
    }
    if (stack.length && stack[stack.length - 1].inBody) {
      const top = stack[stack.length - 1]
      if (prog === "break" || prog === "return" || prog === "exit") top.hasBreak = true
      else if (prog === "sleep") {
        top.hasSleep = true
        const s = sleepSeconds(unwrapped.slice(1))
        if (s !== null) top.bodySleepSec += s
      }
    }
  }
  while (stack.length) {
    if (exceeds(stack.pop()!)) return true
  }
  return false
}

function isBoundedCursorBgLauncher(P: Parsed, line: string): boolean {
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
  if (!dm || Number(dm[1]) > LONG_WAIT_SEC) return false
  if (P.programs.includes("watch") || P.commands.some(isWatcherCmd)) return false
  // Ensure the wrapper itself only contains its known bounded sleeps (`sleep "$1"` and `sleep 0.05`).
  const withoutKnown = stripped.replace(/\bsleep\s+"\$1"/g, "").replace(/\bsleep\s+0\.05\b/g, "")
  if (/\bsleep\b/.test(withoutKnown)) return false
  return true
}

const LOOP_OR_TIMEOUT_HINT = /\b(?:for|while|until|timeout)\b/

function longWait(P: Parsed, line: string, ctx: ShellCtx): boolean {
  if (isBoundedCursorBgLauncher(P, line)) return false
  if (P.programs.includes("watch")) return true
  for (const c of P.commands) {
    if (c[0] === "sleep") {
      const sec = sleepSeconds(c.slice(1))
      if (sec !== null && sec > LONG_WAIT_SEC) return true
    }
    if (isWatcherCmd(c)) return true
  }
  if (
    (P.programs.includes("sleep") || P.programs.includes("timeout")) &&
    LOOP_OR_TIMEOUT_HINT.test(line) &&
    scanLoopsAndTimeouts(line)
  )
    return true
  return false
}

// ---- local-iac ----

// Alex 2026-12-04: tofu and terraform (init, plan, validate, test) load the Mac too much. CI runs them.
// Mechanical subcommands (fmt, version, help) stay allowed.
const IAC_PROGS = set("tofu", "terraform")
const IAC_LIGHT = set("fmt", "version", "help")

function localIac(P: Parsed): boolean {
  for (const c of P.commands) {
    if (!IAC_PROGS.has(baseProg(c[0]))) continue
    if (c.slice(1).some((a) => /^(?:--?version|--?help|-h)$/.test(a))) continue
    if (IAC_LIGHT.has(positionals(c.slice(1), set())[0] ?? "")) continue
    return true
  }
  return false
}

// ---- entry ----

export function checkShell(line: string, ctx: ShellCtx): ShellHit | null {
  return withPathMemo(() => checkLine(line, ctx))
}

function checkLine(line: string, ctx: ShellCtx): ShellHit | null {
  const P = parse(line)
  let W: Writes | null = null
  const writesOf = () => (W ??= writes(P))
  let CH: CodeHit | null | undefined
  const codeIs = (rule: CodeHit["rule"]) => () => (CH === undefined ? (CH = codeFindings(P)) : CH)?.rule === rule
  let why: string | null = null
  let ghDelMsg: string | null = null
  // Order matters: the first match wins. opaque-exec is last: a visible rule's id is the better answer.
  const rules: Array<[keyof typeof MSG, () => boolean, string?]> = [
    ["harness-self", () => harnessSelf(P, line, ctx)],
    ["harness-self", () => P.decodedShell, DECODED_MSG],
    ["ledger-write", () => ledgerWrite(writesOf(), ctx) || codeIs("ledger-write")()],
    ["harness-config-write", () => harnessConfigWrite(writesOf(), ctx)],
    ["destructive-git", () => destructiveGit(P, line, ctx)],
    ["merge-in-shell", () => mergeInShell(P, ctx) || codeIs("merge-in-shell")()],
    [
      "github-delete",
      () => {
        ghDelMsg = githubDelete(P) ?? (codeIs("github-delete")() ? CH!.why : null)
        return ghDelMsg !== null
      },
    ],
    ["recursive-delete", () => recursiveDelete(P, ctx)],
    ["local-iac", () => localIac(P)],
    ["long-wait", () => ctx.agentType === "babysitter" && isBoundedCursorBgLauncher(P, line), BABYSITTER_CURSOR_BG_MSG],
    ["long-wait", () => longWait(P, line, ctx), ctx.agentType === "babysitter" ? BABYSITTER_CURSOR_BG_MSG : undefined],
    [
      "opaque-exec",
      () => {
        why = opaqueExec(P) ?? (codeIs("opaque-exec")() ? CH!.why : null)
        return why !== null
      },
    ],
  ]
  for (const [ruleId, hit, message] of rules) {
    if (ctx.only && !ctx.only.includes(ruleId)) continue
    if (hit()) {
      const msg =
        message ??
        (ruleId === "opaque-exec" ? `${MSG[ruleId]} (${why})` : ruleId === "github-delete" ? ghDelMsg! : MSG[ruleId])
      return { ruleId, message: msg }
    }
  }
  return null
}
