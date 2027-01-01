// Path rules for edit/write tools. rules.ts reuses the same predicates for shell writes.
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs"
import { posix as path } from "node:path"

export const LEDGER_MSG = "Only the harness writes its state."
// Protected config files outside the harness repo go through config_request + config_apply.
export const CONFIG_MSG =
  "This file is protected. Propose the change with config_request (a unified diff) and config_apply; Alex approves it with one tap."

export interface PathHit {
  ruleId: string
  message: string
}

// One guard check resolves the same paths many times. On macOS a missing path under /home (an automount) costs about
// 11 ms per lookup, which added up to 4 s for one command. Lookups are remembered for one synchronous check only.
let memo: Map<string, string | null> | null = null
const gone = new Set<string>()
export function withPathMemo<T>(fn: () => T): T {
  if (memo) return fn()
  memo = new Map()
  try {
    return fn()
  } finally {
    memo = null
    gone.clear()
  }
}
function remember(key: string, look: () => string | null): string | null {
  const hit = memo?.get(key)
  if (hit !== undefined) return hit
  // Nothing exists below a missing path. Any other error, such as no permission to list a folder, proves nothing.
  if (memo) {
    for (let up = path.dirname(key.slice(5)); up !== path.dirname(up); up = path.dirname(up))
      if (gone.has(up)) return null
  }
  let v: string | null
  try {
    v = look()
  } catch (e) {
    v = null
    if (memo && key.startsWith("real:") && (e as NodeJS.ErrnoException).code === "ENOENT") gone.add(key.slice(5))
  }
  memo?.set(key, v)
  return v
}
// The path with every symlink followed, or null when it does not exist.
export const realpathOrNull = (p: string) => remember(`real:${p}`, () => realpathSync(p))
const linkTarget = (p: string) => remember(`link:${p}`, () => (lstatSync(p).isSymbolicLink() ? readlinkSync(p) : null))

export function inside(p: string, root: string): boolean {
  return p === root || p.startsWith(root === "/" ? "/" : root + "/")
}

export function isLedgerPath(abs: string, home: string): boolean {
  const normHome = path.resolve("/", home)
  const realHome = resolveSymlinks(normHome)
  const rawRoots =
    realHome === normHome
      ? [path.join(normHome, ".local/state/harness")]
      : [path.join(normHome, ".local/state/harness"), path.join(realHome, ".local/state/harness")]
  const roots = [...new Set([...rawRoots, ...rawRoots.map(resolveSymlinks)])]
  const normAbs = path.resolve("/", abs)
  const realAbs = resolveSymlinks(normAbs)
  return roots.some((r) => inside(realAbs, r) || (realAbs !== normAbs && inside(normAbs, r)))
}

// Resolve symlinks on existing paths, dangling symlinks, and missing children under symlinked dirs.
function resolveSymlinks(p: string): string {
  const tail: string[] = []
  let cur = p
  let hops = 0
  for (let i = 0; i < 64; i++) {
    const real = realpathOrNull(cur)
    if (real !== null) return path.join(real, ...tail.reverse())
    const target = linkTarget(cur)
    if (target !== null && hops < 16) {
      hops++
      cur = path.resolve(path.dirname(cur), target)
      continue
    }
    const up = path.dirname(cur)
    if (up === cur) return p
    tail.push(path.basename(cur))
    cur = up
  }
  return p
}

function isGitRepoRoot(dir: string, repoRoots: readonly string[]): boolean {
  if (repoRoots.includes(dir)) return true
  return existsSync(path.join(dir, ".git"))
}

function isLinkedWorktreeRoot(dir: string): boolean {
  try {
    const dotGit = path.join(dir, ".git")
    if (!lstatSync(dotGit).isFile()) return false
    const line = readFileSync(dotGit, "utf8").trim()
    if (!line.startsWith("gitdir:")) return false
    const gitDir = path.resolve(dir, line.slice(7).trim())
    return existsSync(path.join(gitDir, "commondir"))
  } catch {
    return false
  }
}

function matchesLiveConfig(
  p: string,
  homes: readonly string[],
  worktreeRoots: readonly string[],
  repoRoots: readonly string[],
): boolean {
  const base = path.basename(p)
  const dir = path.dirname(p)
  for (const h of homes) {
    if (
      p === path.join(h, ".config/opencode/opencode.json") ||
      p === path.join(h, ".config/opencode/opencode.jsonc") ||
      inside(p, path.join(h, ".config/opencode/plugins")) ||
      inside(p, path.join(h, ".config/opencode/bin")) ||
      inside(p, path.join(h, ".config/harness")) ||
      (dir === path.join(h, ".claude") && /^settings[^/]*\.json$/.test(base))
    ) {
      return true
    }
  }
  if (/^opencode\.jsonc?$/.test(base)) {
    const candidateRoot = path.basename(dir) === ".opencode" ? path.dirname(dir) : dir
    const roots = [...new Set([candidateRoot, resolveSymlinks(candidateRoot)])]
    if (roots.some((r) => worktreeRoots.some((wt) => inside(r, wt)))) return false
    if (roots.some((r) => isLinkedWorktreeRoot(r))) return false
    return roots.some((r) => isGitRepoRoot(r, repoRoots))
  }
  return false
}

export function isHarnessConfigPath(abs: string, home: string, repoRoot?: string | null): boolean {
  const normHome = path.resolve("/", home)
  const realHome = resolveSymlinks(normHome)
  const homes = realHome === normHome ? [normHome] : [normHome, realHome]
  const wtRaw = homes.map((h) => path.join(h, ".worktrees"))
  const worktreeRoots = [...new Set([...wtRaw, ...wtRaw.map(resolveSymlinks)])]
  const repoRoots: string[] = []
  if (repoRoot) {
    const nr = path.resolve("/", repoRoot)
    repoRoots.push(nr)
    const rr = resolveSymlinks(nr)
    if (rr !== nr) repoRoots.push(rr)
  }

  const normAbs = path.resolve("/", abs)
  const realAbs = resolveSymlinks(normAbs)
  if (matchesLiveConfig(realAbs, homes, worktreeRoots, repoRoots)) return true
  if (realAbs !== normAbs && matchesLiveConfig(normAbs, homes, worktreeRoots, repoRoots)) return true
  return false
}

export function checkPath(absPath: string, _op: "edit" | "write", ctx: { home: string; cwd: string }): PathHit | null {
  const abs = path.resolve(ctx.cwd, absPath)
  if (isLedgerPath(abs, ctx.home)) return { ruleId: "ledger-write", message: LEDGER_MSG }
  if (isHarnessConfigPath(abs, ctx.home)) return { ruleId: "harness-config-write", message: CONFIG_MSG }
  return null
}
