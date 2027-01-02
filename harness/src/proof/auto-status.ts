import type { Database } from "bun:sqlite"
import { join, resolve } from "node:path"
import { openLedgerReadonly } from "../ledger/db.ts"
import { cdDir, parseActions } from "../shell/parse.ts"
import type { HarnessEvent } from "../types.ts"
import { gitSubcmd } from "./gate.ts"
import { githubApi, publishStatuses, recordedStatuses } from "./report-status.ts"

type Target = { repo: string; branch: string; sha: string }
type Git = (cwd: string, ...args: string[]) => string
const repository = /^[a-z0-9][a-z0-9-]*\/(?!\.{1,2}$)[a-z0-9_.-]+$/i
const name = /^(?!.*(?:\.\.|\/\/|\/\.|\.lock(?:\/|$)))[a-z0-9_][a-z0-9_./-]*(?<![./])$/i

function githubRepo(url: string, display = false) {
  // Git omits the SSH user in "To github.com:owner/repo.git".
  const match = /^(https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:|github\.com:)(.+)$/i.exec(url)
  if (!match || (!display && match[1].toLowerCase() === "github.com:")) return
  const repo = match[2].replace(/\/$/, "").replace(/\.git$/i, "")
  if (repository.test(repo)) return repo
}

// The shell parser also sees commands inside scripts and conditional arms. Accept only
// a literal foreground invocation, optionally after a single successful cd.
export function pushedBranch(ev: HarnessEvent, git: Git): Target | undefined {
  const command = ev.input?.command
  if (
    ev.event !== "tool.after" ||
    ev.toolName !== "shell" ||
    ev.failed !== false ||
    ev.overrideFailed ||
    ev.inferredCwd ||
    ev.input?.run_in_background ||
    !ev.output ||
    typeof command !== "string" ||
    !/\bpush\b/.test(command) ||
    command.length > 4096 ||
    ev.output.length > 65536
  )
    return
  const line = command.trim()
  if (!/^(?:cd\s+[^&]+&&\s*)?git\s+/.test(line) || /[^\w ./'":=@+-]/.test(line.replace(/&&/, ""))) return
  const p = parseActions(line)
  const n = p.commands.length - 1
  if (n !== (line.startsWith("cd ") ? 1 : 0) || p.opaque.length || p.dirs[n]?.includes(null)) return
  const cwd = resolve(ev.cwd, String(ev.input?.cwd ?? ev.cwd))
  const a = p.commands[n]
  const g = gitSubcmd(a, cdDir(p.dirs[n], cwd))
  if (!g || g.sub !== "push") return
  for (let i = 1; i < g.idx; i += 2) if (a[i] !== "-C") return
  const pos: string[] = []
  for (const arg of a.slice(g.idx + 1)) {
    if (/^(?:-[uf]+|--set-upstream|--force|--force-with-lease|--no-verify)$/.test(arg)) continue
    if (arg.startsWith("-")) return
    pos.push(arg)
  }
  if (pos.length > 2) return

  const lines = ev.output.split(/\r?\n/)
  const to = lines.filter((l) => l.startsWith("To "))
  const updates = lines.filter((l) => l.includes(" -> "))
  if (
    to.length !== 1 ||
    updates.length !== 1 ||
    lines.some((l) => /^(?:error:|fatal:| ! |Everything up-to-date)/i.test(l))
  )
    return
  const update =
    /^\s*(?:\* \[new branch\]|\+? *[a-f0-9]{4,40}\.{2,3}([a-f0-9]{4,40})) +(\S+) -> (\S+)(?: +\(forced update\))?$/.exec(
      updates[0],
    )
  if (!update || lines.indexOf(to[0]) >= lines.indexOf(updates[0])) return
  const [, prefix, from, branch] = update
  if (!name.test(branch) || !name.test(from)) return
  const ref = pos[1]?.replace(/^\+/, "").split(":")
  if (ref && ref.length > 2) return
  const source = ref ? ref[0].replace(/^refs\/heads\//, "") : from
  const dest = ref?.[1]?.replace(/^refs\/heads\//, "")
  if (source !== from || (dest !== undefined && dest !== branch)) return
  const local = (...args: string[]) => git(g.dir, ...args).trim()
  let remote = pos[0]
  if (!ref || (source === "HEAD" && dest === undefined)) {
    const current = local("symbolic-ref", "--short", "HEAD")
    if (!name.test(current) || (!ref && source !== current) || (ref && current !== branch)) return
    if (!remote) remote = local("for-each-ref", "--format=%(push:remotename)", `refs/heads/${current}`)
  } else if (dest === undefined && source !== branch) return
  if (!remote || !name.test(remote)) return
  const repo = githubRepo(local("remote", "get-url", "--push", "--all", remote))
  if (!repo || githubRepo(to[0].slice(3), true)?.toLowerCase() !== repo.toLowerCase()) return
  const src = source === "HEAD" || /^[a-f0-9]{40}$/.test(source) ? source : `refs/heads/${source}`
  const sha = local("rev-parse", "--verify", `${src}^{commit}`)
  if (!/^[a-f0-9]{40}$/.test(sha) || (prefix && !sha.startsWith(prefix))) return
  return { repo, branch, sha }
}

export function reportPush(db: Database, { repo, branch, sha }: Target, run: Parameters<typeof githubApi>[0]) {
  if (!repository.test(repo) || !name.test(branch) || !/^[a-f0-9]{40}$/.test(sha)) return
  const api = githubApi(run, repo)
  if (!recordedStatuses(db, sha, repo).length) return
  const tip = api(`git/ref/heads/${branch}`)
  if (tip?.ref !== `refs/heads/${branch}` || tip.object?.type !== "commit" || tip.object.sha !== sha) return
  // Read again after the network round trip. Never hold a transaction while calling gh.
  publishStatuses(api, sha, recordedStatuses(db, sha, repo))
}

export function startAutoStatus(ev: HarnessEvent, claim: (session: string, id: string) => boolean) {
  if (!ev.callId || process.env.HARNESS_NO_GH === "1" || Math.abs(Date.now() - ev.time) > 30_000) return
  const target = pushedBranch(ev, (cwd, ...args) => {
    const p = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 200 })
    if (p.exitCode !== 0) throw new Error("Cannot resolve push.")
    return p.stdout.toString()
  })
  if (!target || !claim(ev.session, `push:${ev.callId}`)) return
  // Claude exits immediately after the hook. Keep GitHub I/O outside both hosts.
  const bun = process.env.HARNESS_BUN ?? Bun.which("bun")
  if (!bun) return
  const child = Bun.spawn([bun, join(import.meta.dir, "auto-status.ts"), target.repo, target.branch, target.sha], {
    cwd: join(import.meta.dir, "../.."),
    stdio: ["ignore", "ignore", "ignore"],
    detached: true,
  })
  child.unref()
}

if (import.meta.main && process.env.HARNESS_NO_GH !== "1") {
  const [repo, branch, sha] = process.argv.slice(2)
  const db = openLedgerReadonly()
  try {
    reportPush(db, { repo, branch, sha }, (program, ...args) => {
      const p = Bun.spawnSync([program, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5000 })
      if (p.exitCode !== 0) throw new Error("GitHub status request failed.")
      return p.stdout.toString()
    })
  } finally {
    db.close()
  }
}
