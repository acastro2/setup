import type { Database } from "bun:sqlite"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { cdDir, parse } from "../shell/parse.ts"
import { bundleFor } from "./bundle.ts"
import { git, isDocPath, resolveBaseSha } from "./verify.ts"

const MESSAGE = "Verify first: call `verify`; the harness needs a green bundle for this exact commit to land on main."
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

function gitSubcmd(a: string[], baseDir: string): { dir: string; sub: string; idx: number } | null {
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

function findPushes(P: ReturnType<typeof parse>, cwd: string): Push[] {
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

// Spec D44. The core decides the mode (registry push-gate, default advise); this only says what it would deny.
export function pushGate(
  db: Database,
  o: { cwd: string; command: string },
): { ruleId: "push-gate"; message: string } | null {
  if (!o.command) return null
  const P = parse(o.command)
  const pushes = findPushes(P, o.cwd)
  if (!pushes.length) return null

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
      const sha = resolveCommit(push.cwd, src, headSha)
      if (!sha) return { ruleId: "push-gate" as const, message: MESSAGE }
      const target = (dst === "HEAD" ? current : dst).replace(/^refs\/heads\//, "")

      if (target && !MAIN.has(target) && hasDraftPrCreate(P)) continue

      const isHeadPush = src === "HEAD" || (current !== "" && src.replace(/^refs\/heads\//, "") === current)
      if (isHeadPush && hasChainedCommit) {
        if (chainedNonDoc) return { ruleId: "push-gate" as const, message: MESSAGE }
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

  return null
}
