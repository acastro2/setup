// Sandbox for proposed code (eval test and replay). Never wraps model calls: those run a deny-all text-only agent.
// macOS: sandbox-exec with no network, no mach/apple events, writes only under writable, sensitive dirs unreadable,
// and process-exec limited to bun and git. Linux: bwrap, see linuxArgv.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs"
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

// The dot folders of the home that git, bun and the rules read.
const homeReadable = (h: string) => [
  `${h}/.worktrees`,
  `${h}/.gitconfig`,
  `${h}/.config/git/config`,
  `${h}/.config/git/ignore`,
  `${h}/.local/share/setup`,
  `${h}/.local/share/opencode/worktree`,
  `${h}/.local/share/mise/installs`,
  `${h}/.local/state/harness/applied`,
  join(import.meta.dir, "..", ".."),
]

// Where the home's dot links lead: a dotfile manager keeps the real login files in a folder with an ordinary name.
// Known limit: only links directly in the home, not links inside a dot folder.
function linkedDotTargets(h: string): string[] {
  return readdirSync(h, { withFileTypes: true })
    .filter((e) => e.name.startsWith(".") && e.isSymbolicLink())
    .map((e) => realPath(join(h, e.name)))
    .filter((t) => {
      if (!existsSync(t) || t === "/" || t === h || h.startsWith(`${t}/`)) return false
      const s = statSync(t)
      return s.isFile() || s.isDirectory() // a device stays open: ~/.bash_history often links to /dev/null
    })
}

// Known limit: code that calls sysctl through bun:ffi can still read the environment of the owner's other processes. No
// profile rule stops it on macOS without stopping bun. It has no network, so the private report is the only way out.
function macArgv(argv: string[], writable: string[]): string[] {
  const h = realPath(home())
  const writableReal = writable.map(realPath)
  // Any dot folder in the home may hold a login, so all are closed except what git, bun and the rules read.
  const readable = homeReadable(h).map(realPath)
  const execs = execAllowlist()
  const profile = [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny mach-lookup)",
    "(deny appleevent-send)",
    "(deny file-write*)",
    `(allow file-write* ${[...writableReal.map(sub), lit("/dev/null"), lit("/dev/tty")].join(" ")})`,
    `(deny file-read-data (regex ${JSON.stringify(`^${h.replace(/[.+*?^$()[\]{}|\\]/g, "\\$&")}/\\.`)}) ${[`${h}/Library`, ...linkedDotTargets(h)].map(sub).join(" ")})`,
    `(allow file-read-data ${readable.map(sub).join(" ")})`,
    '(deny file-read-data (regex "\\\\.env(rc)?($|\\\\.)"))',
    "(deny signal)",
    "(allow signal (target same-sandbox))",
    "(deny process-exec)",
    `(allow process-exec ${execs.map(lit).join(" ")})`,
  ].join("\n")
  return ["/usr/bin/sandbox-exec", "-p", profile, ...argv]
}

// bwrap mounts in order: a read-only root, then empty folders over what must stay hidden, then what the code may read, then
// what it may write. /tmp and /run hold sockets (ssh-agent, tmux, docker) that cutting the network does not close. Its
// own process list means it can neither see nor signal another process, and what it leaves behind dies with it.
// Known limit: unlike macOS, bwrap cannot match file names, so a `.env` file in a visible folder stays readable.
function linuxArgv(argv: string[], writable: string[], readable: string[]): string[] {
  const h = realPath(home())
  const out = ["bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--ro-bind", "/", "/"]
  out.push("--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", "/run")
  if (existsSync("/var/tmp")) out.push("--tmpfs", "/var/tmp")
  for (const e of readdirSync(h, { withFileTypes: true })) {
    if (!e.name.startsWith(".")) continue
    if (e.isDirectory()) out.push("--tmpfs", join(h, e.name))
    else if (!e.isSymbolicLink() && e.name !== ".gitconfig") out.push("--ro-bind", "/dev/null", join(h, e.name))
  }
  for (const t of linkedDotTargets(h))
    if (statSync(t).isDirectory()) out.push("--tmpfs", t)
    else out.push("--ro-bind", "/dev/null", t)
  for (const p of [...homeReadable(h), dirname(realPath(process.execPath)), ...readable].map(realPath))
    if (existsSync(p)) out.push("--ro-bind", p, p)
  for (const w of writable) {
    mkdirSync(w, { recursive: true })
    out.push("--bind", w, w)
  }
  out.push(...argv)
  return out
}

let available: boolean | undefined

export function sandboxCode(argv: string[], writable: string[], readable: string[] = []): string[] | null {
  const build = () => (process.platform === "darwin" ? macArgv(argv, writable) : linuxArgv(argv, writable, readable))
  if (available === false) return null
  if (available === undefined) {
    const dir = mkdtempSync(join(tmpdir(), "harness-sandbox-probe-"))
    try {
      const probe =
        process.platform === "darwin" ? macArgv([process.execPath, "-e", ""], [dir]) : linuxArgv(["true"], [dir], [])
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
