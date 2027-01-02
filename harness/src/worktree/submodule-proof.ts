// One strict, read-only proof for removing a worktree that contains submodules or module stores.
import { lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from "node:fs"
import { homedir } from "node:os"
import { join, relative, resolve, sep } from "node:path"

export type ProofGit = (
  args: string[],
  cwd: string,
  env?: Record<string, string>,
) => {
  code: number
  stdout: string
  stderr: string
}

const NO_FETCH: Record<string, string> = {
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
}
const SHA_RE = /^[0-9a-f]{40}$/i
const ZERO_RE = /^0+$/
const BUILD_OUTPUT_DIRS = new Set([
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".terraform",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  "coverage",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "target",
  ".gradle",
])
const HANDOFF_LIVE = "HANDOFF.live.md"
const HANDOFF_MAX_BYTES = 4 * 1024 * 1024

export interface WorktreeProofInput {
  repo: string
  worktreePath: string
  runGit: ProofGit
  home?: string
}

export type WorktreeProof =
  | { ok: true; proof: "submodules_recoverable" | "no_submodules"; hadSubmodules: boolean; gitlinks: number }
  | { ok: false; reason: string; hadSubmodules: boolean; gitlinks: number }

interface ProofState {
  hadSubmodules: boolean
  gitlinks: number
}

const fail = (reason: string, s?: ProofState): WorktreeProof => ({
  ok: false,
  reason,
  hadSubmodules: s?.hadSubmodules ?? false,
  gitlinks: s?.gitlinks ?? 0,
})
const pass = (proof: "submodules_recoverable" | "no_submodules", s: ProofState): WorktreeProof => ({
  ok: true,
  proof,
  hadSubmodules: s.hadSubmodules,
  gitlinks: s.gitlinks,
})

function safeGit(runGit: ProofGit, args: string[], cwd: string) {
  try {
    return runGit(args, cwd, NO_FETCH)
  } catch (e) {
    return { code: 1, stdout: "", stderr: e instanceof Error ? e.message : String(e) }
  }
}

function lstatMaybe(p: string): Stats | null {
  try {
    return lstatSync(p)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return null
    throw e
  }
}

function realMaybe(p: string): string | null {
  try {
    return realpathSync(p)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return null
    throw e
  }
}

type Walk = { ok: true; path: string; st: Stats } | { ok: false; reason: "missing" | "symlink" | "bad" }

function walkSubpath(root: string, rel: string): Walk {
  if (!rel || rel.startsWith("/") || rel.includes("\\")) return { ok: false, reason: "bad" }
  const parts = rel.split("/")
  if (parts.some((p) => p === "" || p === "." || p === "..")) return { ok: false, reason: "bad" }
  let cur = root
  let st: Stats | null = null
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]!)
    st = lstatMaybe(cur)
    if (!st) return { ok: false, reason: "missing" }
    if (st.isSymbolicLink()) return { ok: false, reason: "symlink" }
    if (i < parts.length - 1 && !st.isDirectory()) return { ok: false, reason: "missing" }
  }
  return { ok: true, path: cur, st: st! }
}

function withinNoSymlink(root: string, target: string): boolean {
  const rel = relative(root, target)
  if (!rel || rel.startsWith("..") || rel.startsWith("/")) return false
  let cur = root
  for (const part of rel.split(sep)) {
    cur = join(cur, part)
    const st = lstatMaybe(cur)
    if (!st || st.isSymbolicLink()) return false
  }
  return true
}

interface WtListEntry {
  path: string
  head: string | null
  branch: string | null
  locked: boolean
}

function parseWorktreeList(stdout: string): WtListEntry[] {
  const out: WtListEntry[] = []
  let cur: WtListEntry | null = null
  const push = () => {
    if (cur) out.push(cur)
    cur = null
  }
  for (const line of stdout.split(/\r?\n/)) {
    if (line === "") {
      push()
      continue
    }
    if (line.startsWith("worktree ")) {
      push()
      cur = { path: line.slice("worktree ".length), head: null, branch: null, locked: false }
    } else if (cur && line.startsWith("HEAD ")) cur.head = line.slice("HEAD ".length).trim()
    else if (cur && line.startsWith("branch ")) cur.branch = line.slice("branch ".length).trim()
    else if (cur && (line === "locked" || line.startsWith("locked "))) cur.locked = true
  }
  push()
  return out
}

function parseLsFilesStage(stdout: string): { mode: string; sha: string; stage: string; path: string }[] {
  const out: { mode: string; sha: string; stage: string; path: string }[] = []
  for (const record of stdout.split("\0")) {
    if (!record) continue
    const tab = record.indexOf("\t")
    if (tab < 0) continue
    const meta = record.slice(0, tab).trim().split(/\s+/)
    out.push({
      mode: meta[0] ?? "",
      sha: meta[1] ?? "",
      stage: meta[2] ?? "",
      path: record.slice(tab + 1),
    })
  }
  return out
}

function parseGitdirFile(file: string): string | null {
  const st = lstatMaybe(file)
  if (!st || st.isSymbolicLink() || !st.isFile()) return null
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(file, "utf8"))
  return m ? m[1]! : null
}

function isHexSha(v: string): boolean {
  return SHA_RE.test(v) && !ZERO_RE.test(v)
}

function isSetupRepo(mainReal: string, runGit: ProofGit): boolean {
  const r = safeGit(runGit, ["remote", "get-url", "origin"], mainReal)
  if (r.code !== 0) return false
  return /github\.com[:/]acastro2\/setup(?:\.git)?\s*$/i.test(r.stdout.trim())
}

function harnessHandoffOk(worktreeReal: string): boolean {
  const dir = join(worktreeReal, ".harness")
  const dirSt = lstatMaybe(dir)
  if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory() || realMaybe(dir) !== dir) return false
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return false
  }
  if (names.length !== 1 || names[0] !== HANDOFF_LIVE) return false
  const file = join(dir, HANDOFF_LIVE)
  const fileSt = lstatMaybe(file)
  if (!fileSt || fileSt.isSymbolicLink() || !fileSt.isFile() || fileSt.size > HANDOFF_MAX_BYTES) return false
  if (realMaybe(file) !== file) return false
  const text = readFileSync(file, "utf8")
  return (
    text.startsWith("# Live handoff: ") &&
    text.includes("Rendered by the harness. Read only.") &&
    text.includes("Change your entry with the `workstream_update` tool.")
  )
}

function setupSkillsBuildOk(worktreeReal: string): boolean {
  const p = join(worktreeReal, "skills", ".build")
  const st = lstatMaybe(p)
  return !!st && !st.isSymbolicLink() && st.isDirectory() && realMaybe(p) === p
}

interface Recovery {
  subReal: string
  commits: Set<string>
}

function findRecoveries(
  a: {
    rel: string
    pin: string
    runGit: ProofGit
    mainReal: string
    worktreeReal: string
  },
  candidateBases: string[],
): Recovery[] {
  const recoveries: Recovery[] = []
  const seen = new Set<string>()
  for (const base of candidateBases) {
    const baseReal = realMaybe(base)
    if (!baseReal || baseReal === a.worktreeReal) continue
    const baseSt = lstatMaybe(baseReal)
    if (!baseSt || baseSt.isSymbolicLink() || !baseSt.isDirectory()) continue

    const gitDir = safeGit(a.runGit, ["rev-parse", "--path-format=absolute", "--git-dir"], baseReal)
    const common = safeGit(a.runGit, ["rev-parse", "--path-format=absolute", "--git-common-dir"], baseReal)
    if (gitDir.code !== 0 || common.code !== 0) continue
    const gitDirReal = realMaybe(gitDir.stdout.trim())
    const commonReal = realMaybe(common.stdout.trim())
    if (!gitDirReal || !commonReal || gitDirReal !== commonReal) continue
    if (baseReal !== a.mainReal) {
      if (commonReal !== baseReal + sep + ".git") continue
    }

    const walk = walkSubpath(baseReal, a.rel)
    if (!walk.ok || !walk.st.isDirectory()) continue
    const target = parseGitdirFile(join(walk.path, ".git"))
    if (!target) continue
    const subGitDir = realMaybe(resolve(walk.path, target))
    if (!subGitDir) continue
    const modulesRoot = join(commonReal, "modules")
    const modulesSt = lstatMaybe(modulesRoot)
    if (
      !modulesSt ||
      modulesSt.isSymbolicLink() ||
      !modulesSt.isDirectory() ||
      realMaybe(modulesRoot) !== modulesRoot
    ) {
      continue
    }
    if (!withinNoSymlink(modulesRoot, subGitDir)) continue
    const objectsSt = lstatMaybe(join(subGitDir, "objects"))
    if (!objectsSt || objectsSt.isSymbolicLink() || !objectsSt.isDirectory()) continue
    if (lstatMaybe(join(subGitDir, "objects", "info", "alternates"))) continue
    if (lstatMaybe(join(subGitDir, "commondir"))) continue
    if (seen.has(subGitDir)) continue

    const subGd = safeGit(a.runGit, ["rev-parse", "--path-format=absolute", "--git-dir"], walk.path)
    const subTop = safeGit(a.runGit, ["rev-parse", "--show-toplevel"], walk.path)
    if (subGd.code !== 0 || subTop.code !== 0) continue
    if (realMaybe(subGd.stdout.trim()) !== subGitDir) continue
    if (realMaybe(subTop.stdout.trim()) !== walk.path) continue
    const head = safeGit(a.runGit, ["rev-parse", "--verify", "HEAD"], walk.path)
    if (head.code !== 0 || head.stdout.trim().toLowerCase() !== a.pin.toLowerCase()) continue
    const rev = safeGit(a.runGit, ["rev-list", "--all", "HEAD"], walk.path)
    if (rev.code !== 0) continue
    const commits = new Set(
      rev.stdout
        .split(/\r?\n/)
        .map((l) => l.trim().toLowerCase())
        .filter((l) => SHA_RE.test(l)),
    )
    seen.add(subGitDir)
    recoveries.push({ subReal: walk.path, commits })
  }
  return recoveries
}

export function hasSubmoduleMaterial(input: { worktreePath: string; runGit: ProofGit }): boolean {
  try {
    const ls = safeGit(input.runGit, ["ls-files", "--stage", "-z"], input.worktreePath)
    if (ls.code !== 0) return true
    if (parseLsFilesStage(ls.stdout).some((e) => e.mode === "160000")) return true
    if (lstatMaybe(join(input.worktreePath, ".gitmodules"))) return true
    const gd = safeGit(input.runGit, ["rev-parse", "--path-format=absolute", "--git-dir"], input.worktreePath)
    const gdReal = gd.code === 0 && realMaybe(gd.stdout.trim())
    if (!gdReal) return true
    const modules = join(gdReal, "modules")
    const st = lstatMaybe(modules)
    return !!st && (st.isSymbolicLink() || !st.isDirectory() || readdirSync(modules).length > 0)
  } catch {
    return true
  }
}

export function proveWorktreeRemoval(input: WorktreeProofInput): WorktreeProof {
  const state: ProofState = { hadSubmodules: false, gitlinks: 0 }
  try {
    // A Git hook can make both checkouts read the same private objects, index or refs.
    const overrides = [
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_OBJECT_DIRECTORY",
      "GIT_COMMON_DIR",
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_GRAFT_FILE",
      "GIT_SHALLOW_FILE",
      "GIT_REPLACE_REF_BASE",
    ]
    if (overrides.some((key) => process.env[key] !== undefined)) return fail("git_context_override")
    return proveInner(input, state)
  } catch {
    return fail("worktree_status_failed", state)
  }
}

function validateNestedLinks(input: {
  fullReal: string
  runGit: ProofGit
  gitlinks: { path: string; pin: string; stage: string }[]
}): string | null {
  for (const link of input.gitlinks) {
    if (link.stage !== "0" || !SHA_RE.test(link.pin)) return "submodule_nested"
    const w = walkSubpath(input.fullReal, link.path)
    if (!w.ok) {
      if (w.reason === "missing") continue
      return w.reason === "symlink" ? "submodule_symlink" : "submodule_nested"
    }
    if (!w.st.isDirectory() || readdirSync(w.path).length > 0) return "submodule_nested"
  }
  return null
}

function proveInitializedModule(input: {
  rel: string
  pin: string
  fullReal: string
  moduleDirReal: string
  runGit: ProofGit
  mainReal: string
  worktreeReal: string
  candidateBases: string[]
}): string | null {
  const { rel, pin, fullReal, moduleDirReal, runGit, mainReal, worktreeReal } = input
  const git = (args: string[]) => safeGit(runGit, args, fullReal)

  const gd = git(["rev-parse", "--path-format=absolute", "--git-dir"])
  if (gd.code !== 0 || realMaybe(gd.stdout.trim()) !== moduleDirReal) return "submodule_foreign_store"
  const top = git(["rev-parse", "--show-toplevel"])
  if (top.code !== 0 || realMaybe(top.stdout.trim()) !== fullReal) return "submodule_symlink"
  const bare = git(["rev-parse", "--is-bare-repository"])
  if (bare.code !== 0 || bare.stdout.trim() !== "false") return "submodule_invalid"

  for (const nestedName of ["worktrees", "modules"]) {
    const nested = join(moduleDirReal, nestedName)
    const st = lstatMaybe(nested)
    if (!st) continue
    if (st.isSymbolicLink() || !st.isDirectory() || readdirSync(nested).length > 0) return "submodule_nested"
  }
  if (lstatMaybe(join(moduleDirReal, "commondir"))) return "submodule_nested"
  if (lstatMaybe(join(moduleDirReal, "objects", "info", "alternates"))) return "submodule_foreign_store"

  const sym = git(["symbolic-ref", "-q", "HEAD"])
  if (sym.code === 0) return "submodule_head_not_detached"
  const head = git(["rev-parse", "--verify", "HEAD"])
  const headSha = head.code === 0 ? head.stdout.trim().toLowerCase() : ""
  if (!SHA_RE.test(headSha)) return "submodule_head_unavailable"
  if (headSha !== pin.toLowerCase()) return "submodule_pin_mismatch"

  const st = git(["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"])
  if (st.code !== 0) return "submodule_status_failed"
  if (st.stdout.trim().length > 0) return "submodule_dirty"
  const flags = git(["ls-files", "-v"])
  if (flags.code !== 0) return "submodule_status_failed"
  if (flags.stdout.split(/\r?\n/).some((l) => /^[a-zS] /.test(l))) return "submodule_hidden_files"
  const ign = git(["status", "--porcelain", "--untracked-files=all", "--ignored", "--ignore-submodules=none"])
  if (ign.code !== 0) return "submodule_status_failed"
  if (ign.stdout.trim().length > 0) return "submodule_ignored_files"

  const stage = git(["ls-files", "--stage", "-z"])
  if (stage.code !== 0) return "submodule_status_failed"
  const entries = parseLsFilesStage(stage.stdout)
  const nestedErr = validateNestedLinks({
    fullReal,
    runGit,
    gitlinks: entries
      .filter((e) => e.mode === "160000")
      .map((e) => ({ path: e.path, pin: e.sha.toLowerCase(), stage: e.stage })),
  })
  if (nestedErr) return nestedErr

  const stash = git(["rev-parse", "--verify", "--quiet", "refs/stash"])
  if (stash.code === 0) return "submodule_stash"
  const stashRl = git(["reflog", "show", "--format=%H", "refs/stash"])
  if (stashRl.code === 0) return "submodule_stash"

  const refsRes = git(["for-each-ref", "--format=%(refname)%09%(objectname)%09%(*objectname)"])
  if (refsRes.code !== 0) return "submodule_refs"
  const remoteHeadRes = git(["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"])
  const remoteBranch = remoteHeadRes.code === 0 ? remoteHeadRes.stdout.trim().replace(/^origin\//, "") : ""
  const localRefCommits = new Set<string>()
  const localBranches: { name: string; sha: string }[] = []
  const tags = new Set<string>()
  const remoteTips = new Map<string, string>()
  for (const line of refsRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [refname, obj, peeled] = line.split("\t")
    if (!refname) continue
    if (refname === "refs/stash") return "submodule_stash"
    const raw = (obj?.trim() || "").toLowerCase()
    const sha = (peeled?.trim() || raw).toLowerCase()
    if (refname.startsWith("refs/remotes/origin/")) {
      if (refname === "refs/remotes/origin/HEAD" && !SHA_RE.test(sha)) return "submodule_refs"
      if (SHA_RE.test(sha)) remoteTips.set(refname, sha)
      continue
    }
    if (refname.startsWith("refs/tags/")) {
      if (!SHA_RE.test(raw) || !SHA_RE.test(sha)) return "submodule_refs"
      tags.add(`${raw} ${refname}`)
      continue
    }
    if (refname.startsWith("refs/heads/")) {
      if (!SHA_RE.test(raw)) return "submodule_refs"
      localBranches.push({ name: refname.slice("refs/heads/".length), sha: raw })
      localRefCommits.add(raw)
      continue
    }
    return "submodule_refs"
  }
  if (localBranches.length > 1) return "submodule_refs"
  if (localBranches.length === 1) {
    const b = localBranches[0]!
    if (remoteBranch ? b.name !== remoteBranch : !["main", "master"].includes(b.name)) return "submodule_refs"
    if (remoteBranch) {
      const tip = remoteTips.get(`refs/remotes/origin/${remoteBranch}`)
      if (tip && tip !== b.sha) return "submodule_refs"
    }
  }

  const remotesRes = git(["rev-list", "--remotes"])
  const remoteCommits = new Set(
    remotesRes.code === 0
      ? remotesRes.stdout
          .split(/\r?\n/)
          .map((l) => l.trim().toLowerCase())
          .filter((l) => SHA_RE.test(l))
      : [],
  )

  const reflogRes = git(["reflog", "show", "--all", "--format=%H"])
  if (reflogRes.code !== 0) return "submodule_reflog"
  const reflogHashes = reflogRes.stdout
    .split(/\r?\n/)
    .map((l) => l.trim().toLowerCase())
    .filter((l) => isHexSha(l))

  const fsck = git(["fsck", "--connectivity-only", "--unreachable"])
  if (fsck.code !== 0) return "submodule_fsck_failed"
  const unreachable: string[] = []
  for (const line of fsck.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const m = /^unreachable commit ([0-9a-f]{40})$/i.exec(line.trim())
    if (m) {
      unreachable.push(m[1]!.toLowerCase())
      continue
    }
    if (/^(unreachable|dangling) (tree|blob|tag) [0-9a-f]{40}$/i.test(line.trim())) continue
    return "submodule_fsck_failed"
  }

  const recoveries = findRecoveries({ rel, pin, runGit, mainReal, worktreeReal }, input.candidateBases)
  if (recoveries.length === 0) return "submodule_unrecoverable"
  const checkRecovery = (sha: string): boolean => {
    if (remoteCommits.has(sha)) return true
    return recoveries.some((rec) => rec.commits.has(sha))
  }
  for (const sha of unreachable) if (!checkRecovery(sha)) return "submodule_unreachable"
  for (const sha of reflogHashes) if (!checkRecovery(sha)) return "submodule_reflog"
  for (const sha of localRefCommits) if (!checkRecovery(sha)) return "submodule_refs"

  // Local tags can be packed too. Compare the tag object itself, not only its commit.
  for (const rec of recoveries) {
    if (!tags.size) break
    const refs = safeGit(runGit, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/tags/"], rec.subReal)
    if (refs.code !== 0) return "submodule_refs"
    for (const line of refs.stdout.split(/\r?\n/)) tags.delete(line)
  }
  return tags.size ? "submodule_refs" : null
}

function proveInner(input: WorktreeProofInput, state: ProofState): WorktreeProof {
  const { repo, runGit } = input
  const worktreePath = resolve(input.worktreePath)
  const wtSt = lstatMaybe(worktreePath)
  if (!wtSt || wtSt.isSymbolicLink() || !wtSt.isDirectory()) return fail("worktree_missing", state)
  const worktreeReal = realMaybe(worktreePath)
  if (!worktreeReal) return fail("worktree_missing", state)

  const git = (args: string[], cwd = worktreePath) => safeGit(runGit, args, cwd)
  const wtCommonRes = git(["rev-parse", "--path-format=absolute", "--git-common-dir"])
  const wtGitDirRes = git(["rev-parse", "--path-format=absolute", "--git-dir"])
  if (wtCommonRes.code !== 0 || wtGitDirRes.code !== 0) return fail("worktree_status_failed", state)
  const commonReal = realMaybe(wtCommonRes.stdout.trim())
  const privateReal = realMaybe(wtGitDirRes.stdout.trim())
  if (!commonReal || !privateReal) return fail("worktree_status_failed", state)

  const repoCommonRes = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], resolve(repo))
  if (repoCommonRes.code !== 0 || realMaybe(repoCommonRes.stdout.trim()) !== commonReal) {
    return fail("worktree_not_linked", state)
  }
  const listRes = git(["worktree", "list", "--porcelain"], resolve(repo))
  if (listRes.code !== 0) return fail("worktree_status_failed", state)
  const worktrees = parseWorktreeList(listRes.stdout)
  if (worktrees.length === 0) return fail("worktree_not_linked", state)
  const idx = worktrees.findIndex((w) => realMaybe(w.path) === worktreeReal)
  if (idx < 0) return fail("worktree_not_linked", state)
  if (idx === 0) return fail("worktree_main", state)
  if (worktrees[idx]!.locked) return fail("worktree_locked", state)
  const mainReal = realMaybe(worktrees[0]!.path)
  if (!mainReal || mainReal === worktreeReal) return fail("worktree_not_linked", state)
  const mainGitDir = git(["rev-parse", "--path-format=absolute", "--git-dir"], worktrees[0]!.path)
  if (mainGitDir.code !== 0 || realMaybe(mainGitDir.stdout.trim()) !== commonReal) {
    return fail("worktree_not_linked", state)
  }

  const worktreesRoot = join(commonReal, "worktrees")
  if (privateReal === commonReal) return fail("worktree_main", state)
  const relPrivate = relative(worktreesRoot, privateReal)
  if (!relPrivate || relPrivate.startsWith("..") || relPrivate.startsWith("/"))
    return fail("worktree_not_linked", state)
  const wtDotGitSt = lstatMaybe(join(worktreePath, ".git"))
  if (!wtDotGitSt || wtDotGitSt.isSymbolicLink() || !wtDotGitSt.isFile()) return fail("worktree_not_linked", state)
  const wtTarget = parseGitdirFile(join(worktreePath, ".git"))
  if (!wtTarget || realMaybe(resolve(worktreePath, wtTarget)) !== privateReal) return fail("worktree_not_linked", state)

  const st = git(["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"])
  if (st.code !== 0) return fail("worktree_status_failed", state)
  if (st.stdout.trim().length > 0) return fail("worktree_dirty", state)
  const flagged = git(["ls-files", "-v"])
  if (flagged.code !== 0) return fail("worktree_status_failed", state)
  if (flagged.stdout.split(/\r?\n/).some((l) => /^[a-zS] /.test(l))) return fail("hidden_tracked_files", state)
  const wtRefs = git(["for-each-ref", "--format=%(refname)", "refs/worktree/"])
  if (wtRefs.code !== 0) return fail("worktree_status_failed", state)
  if (wtRefs.stdout.trim().length > 0) return fail("worktree_refs", state)

  const setup = isSetupRepo(mainReal, runGit)
  const ign = git([
    "-c",
    "core.quotepath=false",
    "-c",
    "status.showUntrackedFiles=normal",
    "status",
    "--porcelain",
    "--ignored",
  ])
  if (ign.code !== 0) return fail("worktree_status_failed", state)
  for (const raw of ign.stdout.split(/\r?\n/)) {
    if (!raw) continue
    if (!raw.startsWith("!! ")) return fail("worktree_dirty", state)
    let entry = raw.slice(3)
    if (entry.startsWith('"') && entry.endsWith('"')) entry = entry.slice(1, -1)
    if (!entry.endsWith("/")) return fail("ignored_file", state)
    const relDir = entry.slice(0, -1)
    if (relDir === ".harness") {
      if (!harnessHandoffOk(worktreeReal)) return fail("ignored_dir_not_build_output", state)
      continue
    }
    if (relDir === "skills/.build" && setup) {
      if (!setupSkillsBuildOk(worktreeReal)) return fail("ignored_dir_not_build_output", state)
      continue
    }
    if (!BUILD_OUTPUT_DIRS.has(relDir.split("/").pop() ?? "")) {
      return fail("ignored_dir_not_build_output", state)
    }
  }

  const stage = git(["ls-files", "--stage", "-z"])
  if (stage.code !== 0) return fail("worktree_status_failed", state)
  const links: { path: string; pin: string }[] = []
  for (const e of parseLsFilesStage(stage.stdout)) {
    if (e.mode !== "160000") continue
    if (e.stage !== "0" || !SHA_RE.test(e.sha) || !e.path) return fail("submodule_invalid", state)
    links.push({ path: e.path, pin: e.sha.toLowerCase() })
  }
  state.gitlinks = links.length

  const modulesRoot = join(privateReal, "modules")
  const modulesSt = lstatMaybe(modulesRoot)
  let modulesRootReal: string | null = null
  if (modulesSt) {
    if (modulesSt.isSymbolicLink() || !modulesSt.isDirectory()) return fail("submodule_symlink", state)
    modulesRootReal = realMaybe(modulesRoot)
    if (!modulesRootReal || modulesRootReal !== modulesRoot || !modulesRootReal.startsWith(privateReal + sep)) {
      return fail("submodule_symlink", state)
    }
  }

  const expectedStores: string[] = []
  const candidateBases = [mainReal]
  const home = input.home ?? process.env.HOME ?? homedir()
  if (setup) {
    const extra = resolve(home, ".local/share/setup")
    if (lstatMaybe(extra)) candidateBases.push(extra)
  }

  for (const link of links) {
    const walk = walkSubpath(worktreeReal, link.path)
    if (!walk.ok) {
      if (walk.reason === "missing") continue
      return fail(walk.reason === "symlink" ? "submodule_symlink" : "submodule_invalid", state)
    }
    if (!walk.st.isDirectory()) return fail("submodule_invalid", state)
    const fullReal = realMaybe(walk.path)
    if (!fullReal || fullReal !== walk.path || !fullReal.startsWith(worktreeReal + sep)) {
      return fail("submodule_symlink", state)
    }
    const dotGitSt = lstatMaybe(join(fullReal, ".git"))
    if (!dotGitSt) {
      if (readdirSync(fullReal).length > 0) return fail("submodule_uninitialized_data", state)
      continue
    }
    if (dotGitSt.isSymbolicLink() || !dotGitSt.isFile()) return fail("submodule_foreign_store", state)
    state.hadSubmodules = true
    const target = parseGitdirFile(join(fullReal, ".git"))
    if (!target) return fail("submodule_foreign_store", state)
    const declaredReal = realMaybe(resolve(fullReal, target))
    if (!declaredReal) return fail("submodule_invalid", state)
    if (!modulesRootReal || !withinNoSymlink(modulesRootReal, declaredReal)) {
      return fail("submodule_foreign_store", state)
    }
    const moduleSt = lstatMaybe(declaredReal)
    if (!moduleSt || moduleSt.isSymbolicLink() || !moduleSt.isDirectory()) return fail("submodule_foreign_store", state)
    const relStore = relative(modulesRootReal, declaredReal).split(sep).join("/")
    if (!relStore || relStore.startsWith("..")) return fail("submodule_foreign_store", state)
    expectedStores.push(relStore)
    const err = proveInitializedModule({
      rel: link.path,
      pin: link.pin,
      fullReal,
      moduleDirReal: declaredReal,
      runGit,
      mainReal,
      worktreeReal,
      candidateBases,
    })
    if (err) return fail(err, state)
  }

  if (modulesRootReal) {
    const storeSet = new Set(expectedStores)
    const ancestors = new Set<string>()
    for (const s of expectedStores) {
      const parts = s.split("/")
      for (let i = 1; i < parts.length; i++) ancestors.add(parts.slice(0, i).join("/"))
    }
    const walk = (dir: string, rel: string, insideStore: boolean): string | null => {
      for (const name of readdirSync(dir)) {
        const childRel = rel ? `${rel}/${name}` : name
        const full = join(dir, name)
        const st = lstatMaybe(full)
        if (!st || st.isSymbolicLink()) return "submodule_symlink"
        if (insideStore) continue
        if ((storeSet.has(childRel) || ancestors.has(childRel)) && st.isDirectory()) {
          const err = walk(full, childRel, storeSet.has(childRel))
          if (err) return err
          continue
        }
        return "submodule_foreign_store"
      }
      return null
    }
    const orphan = walk(modulesRootReal, "", false)
    if (orphan) return fail(orphan, state)
    if (readdirSync(modulesRootReal).length > 0) state.hadSubmodules = true
  }

  if (state.hadSubmodules || links.length > 0) state.hadSubmodules = true
  return pass(state.hadSubmodules ? "submodules_recoverable" : "no_submodules", state)
}

export interface LinkedTarget {
  real: string
  dev: number
  ino: number
  head: string
  branch: string | null
  gitDir: string
}

export function captureLinkedTarget(input: {
  repo: string
  worktreePath: string
  runGit: ProofGit
}): { ok: true; target: LinkedTarget } | { ok: false; reason: string } {
  try {
    const p = resolve(input.worktreePath)
    const st = lstatMaybe(p)
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return { ok: false, reason: "target_missing" }
    const real = realMaybe(p)
    if (!real) return { ok: false, reason: "target_missing" }
    const git = (args: string[], cwd = p) => safeGit(input.runGit, args, cwd)
    const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"])
    const privateDir = git(["rev-parse", "--path-format=absolute", "--git-dir"])
    if (common.code !== 0 || privateDir.code !== 0) return { ok: false, reason: "target_invalid" }
    const commonReal = realMaybe(common.stdout.trim())
    const privateReal = realMaybe(privateDir.stdout.trim())
    if (!commonReal || !privateReal || privateReal === commonReal) return { ok: false, reason: "target_not_linked" }
    const list = git(["worktree", "list", "--porcelain"], resolve(input.repo))
    if (list.code !== 0) return { ok: false, reason: "target_invalid" }
    const worktrees = parseWorktreeList(list.stdout)
    const idx = worktrees.findIndex((w) => realMaybe(w.path) === real)
    if (idx <= 0) return { ok: false, reason: idx === 0 ? "target_is_main" : "target_not_linked" }
    if (worktrees[idx]!.locked) return { ok: false, reason: "worktree_locked" }
    const headRes = git(["rev-parse", "--verify", "HEAD"])
    if (headRes.code !== 0) return { ok: false, reason: "target_invalid" }
    const head = headRes.stdout.trim().toLowerCase()
    if (!SHA_RE.test(head)) return { ok: false, reason: "target_invalid" }
    const entryHead = worktrees[idx]!.head?.toLowerCase()
    if (entryHead && entryHead !== head) return { ok: false, reason: "target_invalid" }
    const brRes = git(["symbolic-ref", "--short", "-q", "HEAD"])
    const branch = brRes.code === 0 && brRes.stdout.trim() ? brRes.stdout.trim() : null
    return { ok: true, target: { real, dev: Number(st.dev), ino: Number(st.ino), head, branch, gitDir: privateReal } }
  } catch {
    return { ok: false, reason: "target_invalid" }
  }
}

export function sameLinkedTarget(a: LinkedTarget, b: LinkedTarget): boolean {
  return (
    a.real === b.real &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.head === b.head &&
    a.branch === b.branch &&
    a.gitDir === b.gitDir
  )
}
