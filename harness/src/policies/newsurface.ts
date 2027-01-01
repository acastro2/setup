// tool.before on edit/write: deny creating a brand-new top-level service, app, or IaC surface without an answered question.
import { existsSync, realpathSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { mode } from "../ledger/registry.ts"
import { ownerSession, sinceResumeSeq } from "./root.ts"
import { git, hit, type Env, type Out } from "./util.ts"

const RULE = "new-surface"
const SURFACE_RE = /^((?:services|apps|terraform|infra|\.sre\/tf)\/[^/]+)\//

function realResolve(absPath: string): { existingDir: string; resolvedPath: string } | null {
  const tail: string[] = []
  let cur = absPath
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) return null
    tail.push(cur.slice(parent.endsWith(sep) ? parent.length : parent.length + 1))
    cur = parent
  }
  let realBase: string
  try {
    realBase = realpathSync(cur)
  } catch {
    realBase = cur
  }
  const existingDir = tail.length ? realBase : dirname(realBase)
  const resolvedPath = tail.length ? join(realBase, ...tail.reverse()) : realBase
  return { existingDir, resolvedPath }
}

export function guardNewSurface(env: Env): Out | null {
  if (mode(env.db, RULE) === "off") return null
  const i = env.ev.input ?? {}
  const rawPath = typeof i.path === "string" ? i.path : typeof i.file_path === "string" ? i.file_path : ""
  if (!rawPath) return null

  const absPath = resolve(env.ev.cwd, rawPath)
  const info = realResolve(absPath)
  if (!info) return null

  // Skip git when no path suffix can match SURFACE_RE for any possible repo root.
  const segs = info.resolvedPath.split(sep)
  if (!segs.some((_, i) => SURFACE_RE.test(segs.slice(i).join("/")))) return null

  const top = git(["rev-parse", "--show-toplevel"], info.existingDir)
  if (!top.ok || !top.out) return null

  let topRoot: string
  try {
    topRoot = realpathSync(top.out)
  } catch {
    topRoot = top.out
  }

  const rel = relative(topRoot, info.resolvedPath).split(sep).join("/")
  if (!rel || rel.startsWith("..") || rel.startsWith("/")) return null

  const m = SURFACE_RE.exec(rel)
  if (!m) return null
  const surface = m[1]!

  const ls = git(["ls-files", "--", surface], topRoot)
  if (!ls.ok || ls.out.trim().length > 0) return null

  const owner = ownerSession(env.db, env.ev)
  const lastPromptSeq = sinceResumeSeq(env.db, owner, { events: ["prompt"] })
  if (sinceResumeSeq(env.db, owner, { events: ["question.answered"] }) > lastPromptSeq) return null

  return hit(
    env,
    RULE,
    `Creating a brand-new surface (${surface}) requires asking Alex first. Ask through the question tool before adding a new service, app, or IaC stack.`,
    { surface, path: rel },
  )
}
