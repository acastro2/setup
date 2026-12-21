// tool.before: lazy worktree registration (D37) and the main-checkout-write rule (Phase 5).
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { mode } from "../ledger/registry.ts"
import { cdDir, parse } from "../shell/parse.ts"
import { register, worktreesRoot } from "../worktree/lifecycle.ts"
import { allow, git, hit, q1, type Env, type Out } from "./util.ts"

const MESSAGE = "Work in a worktree: call `worktree_new`. It records the pointer for other agents."
const GIT_WRITES = new Set(["commit", "checkout", "merge", "rebase"])
const GIT_OPT_WITH_ARG = new Set(["-c", "--namespace", "--exec-path", "--super-prefix", "--config-env"])
const GIT_ENV_ASSIGN = /(?:^|[\s;&|(])(GIT_DIR|GIT_WORK_TREE)=(?:"([^"]+)"|'([^']+)'|([^\s;&|()]+))/g

function resolveSymlinks(p: string): string {
  const tail: string[] = []
  let cur = p
  let hops = 0
  for (let i = 0; i < 64; i++) {
    try {
      return join(realpathSync(cur), ...tail.reverse())
    } catch {
      try {
        if (lstatSync(cur).isSymbolicLink() && hops < 16) {
          hops++
          cur = resolve(dirname(cur), readlinkSync(cur))
          continue
        }
      } catch {}
      const up = dirname(cur)
      if (up === cur) return p
      tail.push(basename(cur))
      cur = up
    }
  }
  return p
}

function existingDir(p: string, cwd?: string): string | null {
  const abs = cwd ? resolve(cwd, p) : resolve(p)
  const resolved = resolveSymlinks(abs)
  let d = resolved
  try {
    if (!statSync(d).isDirectory()) d = dirname(d)
  } catch {
    d = dirname(d)
  }
  while (d !== dirname(d) && !existsSync(d)) d = dirname(d)
  return existsSync(d) ? d : null
}

let scratchCache: { key: string; roots: string[] } | null = null

function scratchRoots(home: string): string[] {
  const key = `${home}\0${process.env.TMPDIR ?? ""}\0${process.env.HARNESS_SCRATCH_ROOTS ?? ""}`
  if (scratchCache?.key === key) return scratchCache.roots
  const given = (
    process.env.HARNESS_SCRATCH_ROOTS?.split(":") ?? [
      tmpdir(),
      "/tmp",
      process.env.TMPDIR,
      `${home}/.agents/skill-workspace`,
    ]
  ).filter(Boolean) as string[]
  // macOS: tmpdir() is /var/folders/..., but git reports /private/var/...; match both forms.
  const roots = given.flatMap((r) => {
    try {
      const rp = realpathSync(r)
      return rp === r ? [r] : [r, rp]
    } catch {
      return [r]
    }
  })
  scratchCache = { key, roots }
  return roots
}

// The main checkout is the one whose git dir is also the common git dir. A linked worktree has its own.
// A clone under a temp or scratch folder is throwaway work, not a main checkout (seen live: 34 of 51 advise rows).
function scratch(dir: string): boolean {
  const home = process.env.HOME ?? ""
  // Claude Code's own folders: its scratchpad under /tmp/claude-<uid>/ and its memory under ~/.claude/projects/.
  if (
    /^\/tmp\/claude-\d+(\/|$)/.test(dir) ||
    (home && (dir === `${home}/.claude/projects` || dir.startsWith(`${home}/.claude/projects/`)))
  )
    return true
  return scratchRoots(home).some((r) => dir === r || dir.startsWith(r.endsWith("/") ? r : `${r}/`))
}

const MAIN_CACHE_TTL_MS = 5000
const mainCheckoutCache = new Map<string, { at: number; val: boolean }>()

function inMainCheckout(dir: string): boolean {
  const abs = resolve(dir)
  let cur: string
  try {
    cur = realpathSync(abs)
  } catch {
    return false
  }
  if (scratch(cur)) return false
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) {
    const r = git(
      ["rev-parse", "--path-format=absolute", "--is-inside-work-tree", "--git-dir", "--git-common-dir"],
      cur,
    )
    const [inside, gitDir, common] = r.out.split("\n")
    return r.ok && inside === "true" && !!gitDir && gitDir === common
  }
  const now = Date.now()
  const hitCache = mainCheckoutCache.get(cur)
  if (hitCache && now - hitCache.at < MAIN_CACHE_TTL_MS) return hitCache.val
  const save = (val: boolean) => {
    if (mainCheckoutCache.size >= 128) mainCheckoutCache.clear()
    mainCheckoutCache.set(cur, { at: now, val })
    return val
  }
  // Inside a .git directory: linked worktree gitdirs have a commondir file; main repo .git does not.
  if (/(?:^|\/)\.git(?:\/|$)/.test(cur)) {
    let g = cur
    for (;;) {
      if (existsSync(join(g, "commondir"))) return save(false)
      if (basename(g) === ".git") return save(true)
      const parent = dirname(g)
      if (parent === g) return save(false)
      g = parent
    }
  }
  if (existsSync(join(cur, "HEAD")) && existsSync(join(cur, "objects"))) {
    return save(!existsSync(join(cur, "commondir")))
  }
  let walk = cur
  for (;;) {
    const dotGit = join(walk, ".git")
    try {
      const st = statSync(dotGit)
      if (st.isDirectory()) return save(true)
      if (st.isFile()) {
        const line = readFileSync(dotGit, "utf8").trim()
        if (line.startsWith("gitdir:")) {
          const gitDir = resolve(walk, line.slice(7).trim())
          return save(!existsSync(join(gitDir, "commondir")))
        }
      }
    } catch {}
    const parent = dirname(walk)
    if (parent === walk) return save(false)
    walk = parent
  }
}

const GIT_WRITE_HINT = /\b(?:commit|checkout|merge|rebase)\b/

// Directories where this shell command runs git commit, checkout, merge or rebase.
function gitWriteDirs(command: string, cwd: string): string[] {
  if (!command.includes("git") || !GIT_WRITE_HINT.test(command)) return []
  const dirs: string[] = []
  const P = parse(command)
  let envGitDir = P.vars.get("GIT_DIR")
  let envWorkTree = P.vars.get("GIT_WORK_TREE")
  for (const m of command.matchAll(GIT_ENV_ASSIGN)) {
    const val = m[2] ?? m[3] ?? m[4]
    if (m[1] === "GIT_DIR") envGitDir = val
    else if (m[1] === "GIT_WORK_TREE") envWorkTree = val
  }
  for (const [n, a] of P.commands.entries()) {
    if (a[0] !== "git") continue
    let dir = cdDir(P.dirs[n], cwd)
    let gitDir: string | null = envGitDir ? resolve(dir, envGitDir) : null
    let workTree: string | null = envWorkTree ? resolve(dir, envWorkTree) : null
    let i = 1
    for (; i < a.length; i++) {
      const arg = a[i]
      if (arg === "-C" && a[i + 1] !== undefined) dir = resolve(dir, a[++i])
      else if (arg.startsWith("-C") && arg.length > 2) dir = resolve(dir, arg.slice(2))
      else if (arg === "--git-dir" && a[i + 1] !== undefined) gitDir = resolve(dir, a[++i])
      else if (arg.startsWith("--git-dir=")) gitDir = resolve(dir, arg.slice("--git-dir=".length))
      else if (arg === "--work-tree" && a[i + 1] !== undefined) workTree = resolve(dir, a[++i])
      else if (arg.startsWith("--work-tree=")) workTree = resolve(dir, arg.slice("--work-tree=".length))
      else if (GIT_OPT_WITH_ARG.has(arg)) i++
      else if (!arg.startsWith("-")) break
    }
    if (GIT_WRITES.has(a[i])) {
      if (gitDir) {
        dirs.push(gitDir)
        if (workTree) dirs.push(workTree)
      } else if (workTree) {
        dirs.push(dir, workTree)
      } else {
        dirs.push(dir)
      }
    }
  }
  return dirs
}

const under = (p: string, root: string) => p === root || p.startsWith(root + sep)

// A worktree made by hand under ~/.worktrees/ is recorded on the first write in it. Returns its new id.
function lazyRegister(env: Env, dir: string | null): string | null {
  if (!dir || !under(resolve(dir), worktreesRoot())) return null
  const known = q1(
    env.db,
    "select 1 as x from worktrees where substr(?, 1, length(path) + 1) = path || '/' or path = ?",
    dir,
    dir,
  )
  if (known) return null
  const top = git(["rev-parse", "--show-toplevel"], dir)
  if (!top.ok || !top.out || !under(top.out, worktreesRoot())) return null
  try {
    const r = register(env.db, { session: env.ev.session, path: top.out })
    return r.registered ? r.id : null
  } catch {
    return null
  }
}

export function guardWorktree(env: Env): Out | null {
  const { ev, db } = env
  const i = ev.input ?? {}
  const isShell = ev.toolName === "shell"
  const target = isShell ? (i.cwd ? resolve(ev.cwd, String(i.cwd)) : resolve(ev.cwd)) : String(i.path ?? "")
  if (!isShell && !target) return null

  const dir = isShell ? target : existingDir(target, ev.cwd)
  const registered = lazyRegister(env, dir)
  const extra = registered ? { data: { worktreeRegistered: registered } } : {}

  if (mode(db, "main-checkout-write") === "off") return registered ? allow(extra) : null
  const hitDir = isShell
    ? gitWriteDirs(String(i.command ?? ""), target).find(inMainCheckout)
    : dir && inMainCheckout(dir)
      ? dir
      : undefined
  if (hitDir) {
    const o = hit(env, "main-checkout-write", MESSAGE, { dir: hitDir, ...(extra.data ?? {}) })
    if (o) return o
  }
  return registered ? allow(extra) : null
}
