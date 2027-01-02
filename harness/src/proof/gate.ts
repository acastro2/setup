import type { Database } from "bun:sqlite"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { cdDir, parse } from "../shell/parse.ts"
import {
  GH_API_VAL_FLAGS,
  GH_API_WRITE_METHODS,
  firstPositional,
  isGithubGraphqlPath,
  normalizeGhApiPath,
  parseGhApiArgs,
  type ParsedGhApi,
} from "../shell/gh.ts"
import { bundleFor } from "./bundle.ts"
import { git, isDocPath, resolveBaseSha } from "./verify.ts"

const MESSAGE =
  "Verify first: commit, call `verify`, then push as a separate command. The push needs a green bundle for this exact commit."
const GH_MESSAGE =
  "Verify first: call `verify` for a green bundle on this exact commit, then push the branch with `git`, or run the exact `gh` command through `approve_command`."
const MAIN = new Set(["main", "master"])

interface Push {
  index: number
  cwd: string
  refspecs: string[]
  everything: boolean
  isDelete: boolean
}

const GIT_OPT_WITH_ARG = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"])
const PUSH_OPT_WITH_ARG = new Set(["--repo", "--receive-pack", "--exec", "-o", "--push-option"])
const COMMIT_OPT_WITH_ARG = new Set([
  "-m",
  "--message",
  "-F",
  "--file",
  "-C",
  "--reuse-message",
  "-c",
  "--reedit-message",
  "--fixup",
  "--squash",
  "-t",
  "--template",
  "--author",
  "--date",
  "-S",
  "--gpg-sign",
  "-u",
  "--untracked-files",
  "--cleanup",
  "--trailer",
])

export function gitSubcmd(a: string[], baseDir: string): { dir: string; sub: string; idx: number } | null {
  if (a[0] !== "git") return null
  let dir = baseDir
  let i = 1
  for (; i < a.length; i++) {
    if (a[i] === "-C" && a[i + 1] !== undefined) dir = resolve(dir, a[++i])
    else if (GIT_OPT_WITH_ARG.has(a[i])) i++
    else if (!a[i].startsWith("-")) break
  }
  return a[i] ? { dir, sub: a[i], idx: i } : null
}

function chainedCommitInfo(
  P: ReturnType<typeof parse>,
  commitIdx: number,
  dir: string,
  cwd: string,
): { kind: "doc" | "non-doc" | "unknown"; explicitPaths: boolean } {
  const c = P.commands[commitIdx]
  const g = c ? gitSubcmd(c, cdDir(P.dirs[commitIdx], cwd)) : null
  if (!g || g.sub !== "commit" || g.dir !== dir) return { kind: "unknown", explicitPaths: false }

  // Extract explicit commit pathspecs and check for -a/--all.
  let allFlag = false
  const commitPaths: string[] = []
  let afterDD = false
  for (let i = g.idx + 1; i < c.length; i++) {
    const w = c[i]
    if (!afterDD && w === "--") {
      afterDD = true
      continue
    }
    if (!afterDD && w.startsWith("-")) {
      if (w === "-a" || w === "--all" || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(w)) allFlag = true
      if (COMMIT_OPT_WITH_ARG.has(w)) i++
      continue
    }
    commitPaths.push(w)
  }
  if (commitPaths.length) return { kind: commitPaths.every(isDocPath) ? "doc" : "non-doc", explicitPaths: true }
  if (allFlag) return { kind: "unknown", explicitPaths: false }

  // Otherwise inspect every `git add` in the same dir before this commit.
  const added: string[] = []
  let addAll = false
  for (let n = 0; n < commitIdx; n++) {
    const ag = gitSubcmd(P.commands[n], cdDir(P.dirs[n], cwd))
    if (!ag || ag.dir !== dir || ag.sub !== "add") continue
    const args = P.commands[n]
    let addDD = false
    for (let i = ag.idx + 1; i < args.length; i++) {
      const w = args[i]
      if (!addDD && w === "--") {
        addDD = true
        continue
      }
      if (!addDD && w.startsWith("-")) {
        if (w === "-A" || w === "--all" || w === "-u" || w === "--update") addAll = true
        continue
      }
      added.push(w)
    }
  }
  if (added.some((p) => !isDocPath(p))) return { kind: "non-doc", explicitPaths: false }
  return { kind: !addAll && added.length > 0 ? "doc" : "unknown", explicitPaths: false }
}

function hasDraftPrCreate(P: ReturnType<typeof parse>): boolean {
  return P.commands.some((c) => {
    if (c[0] !== "gh" || !c.includes("--draft")) return false
    const pos = c.slice(1).filter((a, i, all) => !a.startsWith("-") && !["-R", "--repo"].includes(all[i - 1] ?? ""))
    return pos[0] === "pr" && pos[1] === "create"
  })
}

export function findPushes(P: ReturnType<typeof parse>, cwd: string): Push[] {
  const out: Push[] = []
  for (const [n, a] of P.commands.entries()) {
    const g = gitSubcmd(a, cdDir(P.dirs[n], cwd))
    if (!g || g.sub !== "push") continue
    const pos: string[] = []
    let everything = false
    let isDelete = false
    for (let i = g.idx + 1; i < a.length; i++) {
      const w = a[i]
      if (w === "--all" || w === "--mirror") everything = true
      if (w === "--delete" || w === "-d" || (/^-[a-zA-Z]+$/.test(w) && w.includes("d"))) isDelete = true
      if (PUSH_OPT_WITH_ARG.has(w)) i++
      else if (!w.startsWith("-")) pos.push(w)
    }
    out.push({ index: n, cwd: g.dir, refspecs: pos.slice(1), everything, isDelete }) // pos[0] is the remote
  }
  return out
}

const lines = (s: string) => s.split("\n").filter(Boolean)

const HEX40 = /^[0-9a-f]{40}$/i

interface GitDirs {
  gitDir: string
  commonDir: string
  packed?: Map<string, string>
}

function findGitDirs(cwd: string): GitDirs | null {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return null
  let cur: string
  try {
    cur = realpathSync(cwd)
  } catch {
    return null
  }
  if (/(?:^|\/)\.git(?:\/|$)/.test(cur)) return null
  for (;;) {
    const dotGit = join(cur, ".git")
    try {
      const st = statSync(dotGit)
      if (st.isDirectory()) return { gitDir: dotGit, commonDir: dotGit }
      if (st.isFile()) {
        const line = readFileSync(dotGit, "utf8").trim()
        if (line.startsWith("gitdir:")) {
          const gitDir = resolve(cur, line.slice(7).trim())
          let commonDir = gitDir
          const cf = join(gitDir, "commondir")
          if (existsSync(cf)) commonDir = resolve(gitDir, readFileSync(cf, "utf8").trim())
          return { gitDir, commonDir }
        }
      }
    } catch {}
    const parent = dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
}

function resolveRef(dirs: GitDirs, ref: string, depth = 0): string | null {
  if (depth > 4) return null
  try {
    const raw = readFileSync(join(dirs.commonDir, ref), "utf8").trim()
    if (HEX40.test(raw)) return raw
    if (raw.startsWith("ref:")) return resolveRef(dirs, raw.slice(4).trim(), depth + 1)
  } catch {}
  if (!dirs.packed) {
    dirs.packed = new Map()
    try {
      for (const l of readFileSync(join(dirs.commonDir, "packed-refs"), "utf8").split("\n")) {
        if (!l || l[0] === "#" || l[0] === "^") continue
        const sp = l.indexOf(" ")
        if (sp === 40) dirs.packed.set(l.slice(41).trim(), l.slice(0, 40))
      }
    } catch {}
  }
  return dirs.packed.get(ref) ?? null
}

function readHeadAndBranch(cwd: string, dirs: GitDirs | null): { sha: string; branch: string } | null {
  if (dirs) {
    try {
      const raw = readFileSync(join(dirs.gitDir, "HEAD"), "utf8").trim()
      if (HEX40.test(raw)) return { sha: raw, branch: "" }
      if (raw.startsWith("ref:")) {
        const ref = raw.slice(4).trim()
        const sha = resolveRef(dirs, ref)
        if (sha) return { sha, branch: ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "" }
      }
    } catch {}
  }
  const rev = git(cwd, "rev-parse", "HEAD", "--abbrev-ref", "HEAD")
  if (rev.code !== 0) return null
  const [sha = "", rawBranch = ""] = rev.out.trim().split("\n")
  if (!sha) return null
  return { sha, branch: rawBranch === "HEAD" ? "" : rawBranch }
}

// What this push adds: a diff against the remote copy of the target, else against main, else the parent.
function pushedFiles(cwd: string, head: string, targets: string[], dirs: GitDirs | null): string[] | null {
  const ok = (rev: string) => git(cwd, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`).out.trim()
  const refSha = (ref: string, rev: string) => (dirs ? (resolveRef(dirs, ref) ?? "") : ok(rev))
  let base = ""
  for (const t of targets) {
    if (!t) continue
    const sha = refSha(`refs/remotes/origin/${t}`, `origin/${t}`)
    if (sha && sha !== head) {
      base = sha
      break
    }
  }
  if (!base && !dirs) {
    const up = ok("@{upstream}")
    if (up && up !== head) base = up
  }
  if (!base) {
    base = resolveBaseSha(cwd, head, { includeLocal: true, allowHeadMatch: false, resolveRef: refSha })?.sha ?? ""
  }
  const range = base ? `${base}..${head}` : `${head}^..${head}`
  const diff = git(cwd, "diff", "--no-renames", "--name-only", range)
  if (diff.code !== 0) return null
  return lines(diff.out)
}

function resolveCommit(cwd: string, ref: string, headSha: string): string | null {
  if (ref === "HEAD") return headSha
  const r = git(cwd, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`)
  return r.code === 0 && r.out.trim() ? r.out.trim() : null
}

function stagedAreOnlyDocs(cwd: string): boolean {
  const r = git(cwd, "diff", "--cached", "--name-only")
  return r.code === 0 && lines(r.out).every(isDocPath)
}

function unpushedAreDocOrVerified(
  db: Database,
  cwd: string,
  sha: string,
  target: string,
  dirs: GitDirs | null,
): boolean {
  if (bundleFor(db, sha, { preferGreen: true })?.verdict === "green") return true
  const ok = (rev: string) => git(cwd, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`).out.trim()
  const refSha = (ref: string, rev: string) => (dirs ? (resolveRef(dirs, ref) ?? "") : ok(rev))

  let base = ""
  if (target) {
    const remoteSha = refSha(`refs/remotes/origin/${target}`, `origin/${target}`)
    if (remoteSha === sha) return true
    if (remoteSha) base = remoteSha
  }
  if (!base && !dirs) {
    const up = ok("@{upstream}")
    if (up === sha) return true
    if (up) base = up
  }
  if (!base) {
    const found = resolveBaseSha(cwd, sha, { includeLocal: true, allowHeadMatch: true, resolveRef: refSha })
    if (found?.matchedHead) return true
    if (found) base = found.sha
  }
  const range = base ? `${base}..${sha}` : `${sha}^..${sha}`
  const diff = git(cwd, "diff", "--no-renames", "--name-only", range)
  return diff.code === 0 && lines(diff.out).every(isDocPath)
}

function remoteDefaultContains(cwd: string, sha: string, dirs: GitDirs | null): boolean {
  for (const ref of ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"]) {
    let tip: string | null = null
    if (dirs) tip = resolveRef(dirs, ref)
    else {
      const r = git(cwd, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`)
      if (r.code === 0) tip = r.out.trim()
    }
    if (!tip) continue
    if (tip === sha) return true
    if (git(cwd, "merge-base", "--is-ancestor", sha, tip).code === 0) return true
  }
  return false
}

const UNSAFE_PATH = /[%$`]|(?:^|\/)\.{1,2}(?:\/|$)/

const REPO_RESOURCES = new Set(
  (
    "actions assignees autolinks automated-security-fixes branches check-runs check-suites code-scanning collaborators comments commits " +
    "dependabot deployments dispatches environments forks hooks invitations issues keys labels milestones pages " +
    "properties pulls releases rulesets secret-scanning statuses subscription tags topics transfer vulnerability-alerts"
  ).split(" "),
)

function branchShaAllowed(db: Database, cwd: string, sha: string, branch: string): boolean {
  const dirs = findGitDirs(cwd)
  const hb = readHeadAndBranch(cwd, dirs)
  const local = resolveCommit(cwd, sha, hb?.sha ?? "")
  if (!local) return false
  const bundle = bundleFor(db, local, { preferGreen: true })
  if (bundle) {
    if (bundle.verdict === "green") return true
    if (!MAIN.has(branch)) return true
  }
  if (remoteDefaultContains(cwd, local, dirs)) return true
  const files = pushedFiles(cwd, local, [branch], dirs)
  return files !== null && files.length > 0 && files.every(isDocPath)
}

function branchAllowed(db: Database, cwd: string, branch: string, fields: ParsedGhApi["fields"]): boolean {
  if (!branch || UNSAFE_PATH.test(branch) || branch.includes("..")) return false
  const force = fields.filter((f) => f.key === "force")
  if (force.length > 1 || force.some((f) => f.value.trim().toLowerCase() !== "false")) return false
  const site = fields.filter((f) => f.key === "sha")
  if (site.length !== 1 || !HEX40.test(site[0].value)) return false
  return branchShaAllowed(db, cwd, site[0].value, branch)
}

function refCreateAllowed(db: Database, cwd: string, api: ParsedGhApi): boolean {
  const refs = api.fields.filter((f) => f.key === "ref")
  if (refs.length !== 1) return false
  const ref = refs[0].value
  if (ref.startsWith("refs/tags/")) return true
  if (!ref.startsWith("refs/heads/")) return false
  return branchAllowed(db, cwd, ref.slice("refs/heads/".length), api.fields)
}

function graphqlQueryAllowed(query: string): boolean {
  if (query.startsWith("@")) return false
  if (/\b(?:createCommitOnBranch|createRef|updateRefs?|mergeBranch)\b/.test(query)) return false
  // Outside GraphQL strings, a backtick or a `$name` the query does not declare is shell text the gate cannot read.
  const code = query.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"/g, '""')
  const declared = new Set([...code.matchAll(/\$([A-Za-z_]\w*)\s*:/g)].map((m) => m[1]))
  return !code.includes("`") && [...code.matchAll(/\$([A-Za-z_]\w*)?/g)].every((m) => declared.has(m[1]))
}

function writeSegments(raw: string): string[] | null {
  // One placeholder per shell expansion: a `/`, `#` or `?` inside `${REPO##*/}` or `$(...)` is not part of the path.
  let path = raw
  for (let prev = ""; prev !== path;) {
    prev = path
    path = path.replace(/\$\([^()]*\)|\$\{[^{}]*\}|`[^`]*`/g, "$$X")
  }
  if (/\$[({]|`/.test(path)) return null
  const decoded = normalizeGhApiPath(path).replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
  const segs: string[] = []
  for (const seg of decoded.split("/")) {
    if (seg === "" || seg === ".") continue
    if (seg !== "..") segs.push(seg)
    else if (!segs.pop()) return null
  }
  if (/^api$/i.test(segs[0] ?? "") && /^v3$/i.test(segs[1] ?? "")) segs.splice(0, 2)
  if (/^repositories$/i.test(segs[0] ?? "")) segs.splice(0, 1, "repos", "id") // repositories/<id>/... names a repo too
  return segs
}

const dynamic = (s: string | undefined) => /[$`]/.test(s ?? "")

// Where the resource starts in `repos/...`: `$REPO` may hold `owner/name`, so both readings count. null: cannot tell.
function resourceStarts(segs: string[]): number[] | null {
  if (!dynamic(segs[1])) return dynamic(segs[3]) ? null : [3]
  if (!dynamic(segs[2])) return [2, 3]
  const s = segs[3]?.toLowerCase()
  return s === undefined || s === "git" || s === "contents" || s === "merges" || REPO_RESOURCES.has(s) ? [3] : null
}

function repoWriteAllowed(db: Database, dir: string, api: ParsedGhApi, resource: string, rest: string[]): boolean {
  const method = api.effectiveMethod
  if (resource === "merges") return false
  if (resource === "contents") {
    const p = rest.join("/")
    return !api.hasInput && (method === "PUT" || method === "DELETE") && p !== "" && !dynamic(p) && isDocPath(p)
  }
  if (resource !== "git") return true
  if (dynamic(rest[0])) return false
  if (rest[0]?.toLowerCase() !== "refs") return true
  if (method === "DELETE" || rest[1]?.toLowerCase() === "tags") return true
  if (api.hasInput) return false
  if (rest.length === 1) return method === "POST" && refCreateAllowed(db, dir, api)
  if (rest[1].toLowerCase() !== "heads" || method !== "PATCH") return false
  return branchAllowed(db, dir, rest.slice(2).join("/"), api.fields)
}

// `gh api` writes that commit to or move a branch obey the git push gate.
function ghApiGate(db: Database, cwd: string, P: ReturnType<typeof parse>): string | null {
  for (const [n, c] of P.commands.entries()) {
    if (c[0] !== "gh") continue
    const args = c.slice(1)
    if (firstPositional(args, 0, GH_API_VAL_FLAGS) !== "api") continue
    const api = parseGhApiArgs(args)
    const rawPath = api.path ?? ""
    const dynMethod = api.method !== null && dynamic(api.method)
    const write = GH_API_WRITE_METHODS.has(api.effectiveMethod) || api.effectiveMethod === "DELETE" || dynMethod
    const segs = writeSegments(rawPath)

    if (isGithubGraphqlPath(rawPath) || (segs && isGithubGraphqlPath(segs.join("/")))) {
      if (api.hasInput) return GH_MESSAGE
      if (api.fields.some((f) => f.key === "query" && !graphqlQueryAllowed(f.value))) return GH_MESSAGE
      continue
    }
    if (!write) continue
    if (!segs?.length || dynamic(segs[0])) return GH_MESSAGE
    if (segs[0].toLowerCase() !== "repos") continue
    // Only PATCH and DELETE exist on `repos/$OWNER/$NAME`, so another write there hides its resource in a variable.
    if (segs.length <= 3 && dynamic(segs.at(-1)) && !/^(?:PATCH|DELETE)$/.test(api.effectiveMethod)) return GH_MESSAGE
    const starts = resourceStarts(segs)
    if (!starts) return GH_MESSAGE
    const dir = cdDir(P.dirs[n], cwd)
    for (const at of starts)
      if (!repoWriteAllowed(db, dir, api, segs[at]?.toLowerCase() ?? "", segs.slice(at + 1))) return GH_MESSAGE
  }
  return null
}

// Spec D44. The core decides the mode (registry push-gate, default advise); this only says what it would deny.
export function pushGate(
  db: Database,
  o: { cwd: string; command: string },
): { ruleId: "push-gate"; message: string } | null {
  if (!o.command) return null
  const P = parse(o.command)
  const pushes = findPushes(P, o.cwd)

  for (const push of pushes) {
    if (push.isDelete) continue
    if (push.everything) return { ruleId: "push-gate" as const, message: MESSAGE }

    const dirs = findGitDirs(push.cwd)
    const hb = readHeadAndBranch(push.cwd, dirs)
    if (!hb) continue // no commit, nothing to prove for this push; keep checking remaining pushes
    const { sha: headSha, branch: current } = hb

    let hasChainedCommit = false
    let chainedNonDoc = false
    let chainedAllDoc = true
    let chainedAllExplicitPaths = true
    for (let n = 0; n < push.index; n++) {
      const g = gitSubcmd(P.commands[n], cdDir(P.dirs[n], o.cwd))
      if (g && g.dir === push.cwd && g.sub === "commit") {
        hasChainedCommit = true
        const info = chainedCommitInfo(P, n, push.cwd, o.cwd)
        if (info.kind === "non-doc") chainedNonDoc = true
        if (info.kind !== "doc") chainedAllDoc = false
        if (!info.explicitPaths) chainedAllExplicitPaths = false
      }
    }

    const entries: Array<{ src: string; dst: string }> = []
    if (!push.refspecs.length) {
      entries.push({ src: "HEAD", dst: current })
    } else {
      for (const r of push.refspecs) {
        const clean = r.replace(/^\+/, "")
        if (clean.includes(":")) {
          const colon = clean.indexOf(":")
          const src = clean.slice(0, colon)
          const dst = clean.slice(colon + 1)
          if (src === "") continue // remote branch delete (:branch), guarded by destructive-git
          if (dst === "") return { ruleId: "push-gate" as const, message: MESSAGE }
          entries.push({ src, dst })
        } else {
          entries.push({ src: clean, dst: clean })
        }
      }
    }

    for (const { src, dst } of entries) {
      const target = (dst === "HEAD" ? current : dst).replace(/^refs\/heads\//, "")
      const draftPr = target && !MAIN.has(target) && hasDraftPrCreate(P)
      const isHeadPush = src === "HEAD" || (current !== "" && src.replace(/^refs\/heads\//, "") === current)
      if (!draftPr && isHeadPush && hasChainedCommit && chainedNonDoc)
        return { ruleId: "push-gate" as const, message: MESSAGE }

      const sha = resolveCommit(push.cwd, src, headSha)
      if (!sha) return { ruleId: "push-gate" as const, message: MESSAGE }

      if (draftPr) continue

      if (isHeadPush && hasChainedCommit) {
        if (chainedAllDoc) {
          if (
            (chainedAllExplicitPaths || stagedAreOnlyDocs(push.cwd)) &&
            unpushedAreDocOrVerified(db, push.cwd, sha, target, dirs)
          )
            continue
          return { ruleId: "push-gate" as const, message: MESSAGE }
        }
      }

      const b = bundleFor(db, sha, { preferGreen: true })
      if (b) {
        if (b.verdict === "green") continue
        if (!MAIN.has(target)) continue
      }

      const files = pushedFiles(push.cwd, sha, [target], dirs)
      if (files && files.length && files.every(isDocPath)) continue

      return { ruleId: "push-gate" as const, message: MESSAGE }
    }
  }

  const ghDeny = ghApiGate(db, o.cwd, P)
  if (ghDeny) return { ruleId: "push-gate" as const, message: ghDeny }

  return null
}
