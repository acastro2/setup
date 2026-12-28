// Sandbox for proposed code (eval test and replay). Never wraps model calls: those run a deny-all text-only agent.
// macOS: sandbox-exec with no network, no mach/apple events, writes only under writable, sensitive dirs unreadable,
// and process-exec limited to bun and git. Linux: bwrap with a read-only root, masked dirs, no network, writable binds.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

const home = () => process.env.HOME || homedir()

function realPath(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    const parent = dirname(p)
    if (parent === p) return p
    const rp = realPath(parent)
    return rp === parent ? p : join(rp, basename(p))
  }
}

const lit = (s: string) => `(literal ${JSON.stringify(s)})`
const sub = (s: string) => `(subpath ${JSON.stringify(s)})`

function sensitiveDirs(): string[] {
  const h = realPath(home())
  return [
    `${h}/.ssh`,
    `${h}/.aws`,
    `${h}/.gnupg`,
    `${h}/.config/gh`,
    `${h}/.local/state/harness`,
    `${h}/.local/share/opencode`,
    `${h}/Library/Keychains`,
  ]
}

function execAllowlist(): string[] {
  const paths = new Set<string>([realPath(process.execPath)])
  const add = (p: string) => {
    try {
      if (existsSync(p)) paths.add(realPath(p))
    } catch {}
  }
  for (const p of [
    "/usr/bin/git",
    "/usr/bin/xcrun",
    "/opt/homebrew/bin/git",
    "/Library/Developer/CommandLineTools/usr/bin/git",
    "/Library/Developer/CommandLineTools/usr/bin/xcrun",
    "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
  ])
    add(p)
  return [...paths]
}

// Known limit: code that calls sysctl through bun:ffi can still read the environment of the owner's other processes. No
// profile rule stops it on macOS without stopping bun. It has no network, so the private report is the only way out.
function macArgv(argv: string[], writable: string[]): string[] {
  const h = realPath(home())
  const writableReal = writable.map(realPath)
  // Any dot folder in the home may hold a login, so all are closed except what git, bun and the rules read.
  const readable = [
    `${h}/.worktrees`,
    `${h}/.gitconfig`,
    `${h}/.config/git`,
    `${h}/.local/share/setup`,
    `${h}/.local/share/opencode/worktree`,
    `${h}/.local/share/mise/installs`,
    `${h}/.local/state/harness/applied`,
    join(import.meta.dir, "..", ".."),
  ].map(realPath)
  const execs = execAllowlist()
  const profile = [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny mach-lookup)",
    "(deny appleevent-send)",
    "(deny file-write*)",
    `(allow file-write* ${[...writableReal.map(sub), lit("/dev/null"), lit("/dev/tty")].join(" ")})`,
    `(deny file-read-data (regex ${JSON.stringify(`^${h.replace(/[.+*?^$()[\]{}|\\]/g, "\\$&")}/\\.`)}) ${sub(`${h}/Library`)})`,
    `(allow file-read-data ${readable.map(sub).join(" ")})`,
    '(deny file-read-data (regex "\\\\.env(rc)?($|\\\\.)"))',
    "(deny signal)",
    "(allow signal (target same-sandbox))",
    "(deny process-exec)",
    `(allow process-exec ${execs.map(lit).join(" ")})`,
  ].join("\n")
  return ["/usr/bin/sandbox-exec", "-p", profile, ...argv]
}

function linuxArgv(argv: string[], writable: string[]): string[] {
  const out = ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--unshare-net"]
  for (const dir of sensitiveDirs()) if (existsSync(dir)) out.push("--tmpfs", dir)
  for (const w of writable) {
    mkdirSync(w, { recursive: true })
    out.push("--bind", w, w)
  }
  out.push(...argv)
  return out
}

let available: boolean | undefined

export function sandboxCode(argv: string[], writable: string[]): string[] | null {
  const build = () => (process.platform === "darwin" ? macArgv(argv, writable) : linuxArgv(argv, writable))
  if (available === false) return null
  if (available === undefined) {
    const dir = mkdtempSync(join(tmpdir(), "harness-sandbox-probe-"))
    try {
      const probe =
        process.platform === "darwin" ? macArgv([process.execPath, "-e", ""], [dir]) : linuxArgv(["true"], [dir])
      available =
        Bun.spawnSync(probe, { stdout: "ignore", stderr: "ignore", env: { PATH: "/usr/bin:/bin", HOME: home() } })
          .exitCode === 0
    } catch {
      available = false
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    if (!available) return null
  }
  return build()
}

export function sandboxEnv(extra: {
  TMPDIR: string
  HARNESS_STATE_DIR: string
  HOME?: string
}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: extra.HOME ?? home(),
    TMPDIR: extra.TMPDIR,
    HARNESS_STATE_DIR: extra.HARNESS_STATE_DIR,
    HARNESS_JUDGE: "fallback",
    HARNESS_NO_GH: "1",
  }
  for (const k of ["TZ", "LANG", "LC_ALL"] as const) if (process.env[k]) env[k] = process.env[k]!
  return env
}
