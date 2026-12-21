#!/usr/bin/env bun
// Portable config/skills freshness checker. Pure Node/Bun ESM, no dependencies.
// Never runs `opencode upgrade` or any binary update. Never resets, rebases,
// cleans, checks out, or force-updates a repo. Stash is used only for a dirty
// branch that is strictly behind upstream, and a failed pop keeps the stash.

import { spawn, type ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import { constants as fsConstants, realpathSync } from "node:fs"
import { access, open, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

export type FreshnessOptionsInput = {
  env?: NodeJS.ProcessEnv
  intervalSeconds?: number | string
  maxSeconds?: number | string
  lockStaleSeconds?: number | string
  configRepo?: string
  skillsRepo?: string | null
  stateDir?: string
  force?: boolean
  now?: number | (() => number)
}

export type ResolvedOptions = {
  configRepo: string
  skillsRepo: string | null
  stateDir: string
  intervalSeconds: number
  maxSeconds: number
  lockStaleSeconds: number
  force: boolean
  now: number | (() => number) | undefined
}

export type RepoStatus = {
  name: string
  path: string
  branch: string | null
  state: string
  dirty: boolean
  ahead: number
  behind: number
  localSha: string | null
  remoteSha: string | null
  checkedAt: string
  error?: string | null
  oldSha?: string | null
  newSha?: string | null
  changedFiles?: string[]
  changedFileCount?: number
  dirtyBefore?: boolean
  stashed?: boolean
  stashMessage?: string
  stashRef?: string
}

export type FreshnessStatus = {
  schemaVersion: number
  timestamp: string
  lastAttemptAt: string | null
  nextAllowedAt: string | null
  failureCount: number
  intervalSeconds?: number
  repos: RepoStatus[]
  summary: string
  signature: string
  notable: boolean
  skipped: boolean
  reason?: string
  error?: string
  writeError?: string
}

type StatusPaths = {
  dir: string
  json: string
  txt: string
  lock: string
}

type CommandOptions = {
  cwd: string
  timeoutMs: number
  env: NodeJS.ProcessEnv
  label?: string
}

type CommandResult = {
  ok: boolean
  code: number | null
  signal?: NodeJS.Signals | null
  timedOut: boolean
  stdout: string
  stderr: string
  error: string | null
}

type LocalGit = (args: string[]) => Promise<CommandResult>

type LockInfo = {
  startedAt: number
  raw: string
}

type LockResult = {
  acquired: boolean
  holder?: string | null
  lockPath: string
}

type TopStashCheck = { ok: true } | { ok: false; reason: string }

type StashRestoreOutcome =
  | { ok: true }
  | { ok: false; skipped: boolean; kept: boolean; ref: string | null | undefined; error: string }

type ParsedSetupSync =
  | { kind: "UPDATED"; oldSha: string | null; newSha: string | null; detail: string }
  | { kind: "DIVERGED"; ahead: number; behind: number; detail: string }
  | { kind: "UP_TO_DATE" | "DIRTY" | "NO_UPSTREAM" | "LOCKED" | "ERROR"; detail: string }

type RepoMeta = {
  isGit: boolean
  branch: string | null
  dirty: boolean
  ahead: number
  behind: number
  localSha: string | null
  remoteSha: string | null
}

type ParsedArgs = {
  force: boolean
  json: boolean
  help: boolean
  configRepo?: string
  skillsRepo?: string
  stateDir?: string
  intervalSeconds?: number
  maxSeconds?: number
}

const SCRIPT_FILE = realpathSync(fileURLToPath(import.meta.url))
const SCRIPT_DIR = path.dirname(SCRIPT_FILE)
const DEFAULT_CONFIG_REPO = path.resolve(SCRIPT_DIR, "..", "..", "..")
const DEFAULT_INTERVAL_SECONDS = 600
const DEFAULT_MAX_SECONDS = 30
const MIN_LOCK_STALE_SECONDS = 120
const NOTABLE_STATES = new Set([
  "updated",
  "updated-dirty",
  "update-conflict",
  "merge-failed",
  "behind-dirty",
  "diverged",
  "error",
])
const FAILURE_STATES = new Set(["error", "merge-failed"])

const USAGE = `Usage: bun clients/opencode/scripts/config-freshness.ts [options]

Checks the setup monorepo using bin/setup-sync (single-writer, ff-only, no stash;
dirty and diverged repos are skipped). Falls back to direct git checks for legacy
repos without bin/setup-sync. Never runs opencode upgrade or edits config.

Options:
  --force                 ignore throttle/backoff and check now
  --json                  print the full status JSON
  --config-repo PATH      monorepo/config repo (default: the repo root containing clients/opencode/scripts/)
  --skills-repo PATH      optional legacy skills repo (skipped when config repo has bin/setup-sync)
  --state-dir PATH        state directory
                          (default: \${XDG_STATE_HOME:-~/.local/state}/opencode-config-freshness)
  --interval-seconds N    minimum seconds between network checks (default: 600)
  --max-seconds N         hard timeout for all git work (default: 30)
  --help, -h              show this help

Environment overrides: OPENCODE_FRESHNESS_STATE_DIR,
OPENCODE_FRESHNESS_INTERVAL_SECONDS, OPENCODE_FRESHNESS_CONFIG_REPO,
OPENCODE_FRESHNESS_SKILLS_REPO, OPENCODE_FRESHNESS_MAX_SECONDS.
Plugin-only: OPENCODE_FRESHNESS_NOTIFY=0 disables synthetic notices.`

function firstPositive(candidates: unknown[], fallback: number): number {
  for (const value of candidates) {
    if (value === undefined || value === null || value === "") continue
    const n = typeof value === "number" ? value : Number(value)
    if (Number.isFinite(n) && n > 0) return n
  }
  return fallback
}

function firstString(candidates: unknown[], fallback: string): string {
  for (const value of candidates) {
    if (typeof value === "string" && value.trim() !== "") return value
  }
  return fallback
}

export function resolveOptions(overrides: FreshnessOptionsInput = {}): ResolvedOptions {
  const env = overrides.env ?? process.env
  const stateBase = env.XDG_STATE_HOME
    ? path.resolve(env.XDG_STATE_HOME)
    : path.join(homedir(), ".local", "state")
  const intervalSeconds = firstPositive(
    [overrides.intervalSeconds, env.OPENCODE_FRESHNESS_INTERVAL_SECONDS],
    DEFAULT_INTERVAL_SECONDS,
  )
  const maxSeconds = firstPositive(
    [overrides.maxSeconds, env.OPENCODE_FRESHNESS_MAX_SECONDS],
    DEFAULT_MAX_SECONDS,
  )
  const lockStaleSeconds = firstPositive(
    [overrides.lockStaleSeconds],
    Math.max(MIN_LOCK_STALE_SECONDS, maxSeconds * 2),
  )
  const configRepo = path.resolve(
    firstString(
      [overrides.configRepo, env.OPENCODE_FRESHNESS_CONFIG_REPO],
      DEFAULT_CONFIG_REPO,
    ),
  )
  const rawSkillsRepo = firstString([overrides.skillsRepo, env.OPENCODE_FRESHNESS_SKILLS_REPO], "")
  const skillsRepo = rawSkillsRepo ? path.resolve(rawSkillsRepo) : null
  const stateDir = path.resolve(
    firstString(
      [overrides.stateDir, env.OPENCODE_FRESHNESS_STATE_DIR],
      path.join(stateBase, "opencode-config-freshness"),
    ),
  )
  return {
    configRepo,
    skillsRepo,
    stateDir,
    intervalSeconds,
    maxSeconds,
    lockStaleSeconds,
    force: Boolean(overrides.force),
    now: overrides.now,
  }
}

function nowMsOf(opts: ResolvedOptions): number {
  return typeof opts.now === "function" ? opts.now() : typeof opts.now === "number" ? opts.now : Date.now()
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function errorMessage(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) return String(error.message)
  return String(error)
}

function statusPaths(stateDir: string): StatusPaths {
  return {
    dir: stateDir,
    json: path.join(stateDir, "status.json"),
    txt: path.join(stateDir, "status.txt"),
    lock: path.join(stateDir, "lock"),
  }
}

export async function readStatus(overrides: FreshnessOptionsInput = {}): Promise<FreshnessStatus | null> {
  try {
    const opts = resolveOptions(overrides)
    const paths = statusPaths(opts.stateDir)
    const raw = await readFile(paths.json, "utf8")
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") return null
    return parsed as FreshnessStatus
  } catch {
    return null
  }
}

function isThrottled(status: FreshnessStatus | null, nowMs: number): boolean {
  if (!status || typeof status !== "object") return false
  const next = Date.parse(status.nextAllowedAt!)
  if (!Number.isFinite(next)) return false
  return nowMs < next
}

function gitBaseEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const base = { ...env }
  base.GIT_TERMINAL_PROMPT = "0"
  base.GCM_INTERACTIVE = "never"
  base.GIT_MERGE_AUTOEDIT = "no"
  base.GIT_HTTP_LOW_SPEED_LIMIT = "1"
  base.GIT_HTTP_LOW_SPEED_TIME = "10"
  const ssh = "ssh -o BatchMode=yes -o ConnectTimeout=10"
  base.GIT_SSH_COMMAND = base.GIT_SSH_COMMAND ? `${base.GIT_SSH_COMMAND} -o BatchMode=yes -o ConnectTimeout=10` : ssh
  return base
}

function killTree(child: ChildProcess | undefined): void {
  if (!child || !child.pid) return
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL")
      return
    } catch {
      // fall through to direct kill
    }
  }
  try {
    child.kill("SIGKILL")
  } catch {
    // already gone
  }
}

function runCommand(command: string, args: string[], { cwd, timeoutMs, env, label }: CommandOptions): Promise<CommandResult> {
  const tag = label || command
  const seconds = Math.max(0, timeoutMs / 1000)
  const formattedSeconds = Number(seconds.toFixed(2))
  if (!(timeoutMs > 0)) {
    return Promise.resolve({
      ok: false,
      code: null,
      timedOut: true,
      stdout: "",
      stderr: "",
      error: `${tag} timed out after ${formattedSeconds}s`,
    })
  }
  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let stdout = ""
    let stderr = ""
    let child: ChildProcess | undefined
    let timer: ReturnType<typeof setTimeout> | null = null
    let fallback: ReturnType<typeof setTimeout> | null = null

    const finish = (result: CommandResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (fallback) clearTimeout(fallback)
      resolve(result)
    }

    const buildError = (code: number | null): string => {
      if (timedOut) return `${tag} timed out after ${formattedSeconds}s`
      const detail = (stderr || stdout).trim().split("\n").filter(Boolean).slice(-2).join(" ")
      return detail || `${tag} failed (exit ${code})`
    }

    try {
      child = spawn(command, args, {
        cwd,
        env,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (error) {
      finish({ ok: false, code: null, timedOut: false, stdout: "", stderr: "", error: `${tag} spawn failed: ${errorMessage(error)}` })
      return
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 64_000) stdout += chunk.toString()
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 64_000) stderr += chunk.toString()
    })
    child.on("error", (error: Error) => {
      finish({
        ok: false,
        code: null,
        timedOut: false,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        error: `${tag} spawn failed: ${errorMessage(error)}`,
      })
    })
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      finish({
        ok: !timedOut && code === 0,
        code,
        signal,
        timedOut,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        error: !timedOut && code === 0 ? null : buildError(code),
      })
    })

    timer = setTimeout(() => {
      timedOut = true
      killTree(child)
      fallback = setTimeout(() => {
        finish({
          ok: false,
          code: null,
          timedOut: true,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
          error: `${tag} timed out after ${formattedSeconds}s`,
        })
      }, 250)
      fallback.unref?.()
    }, timeoutMs)
    timer.unref?.()
  })
}

function runGit(args: string[], { cwd, timeoutMs, env }: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv }): Promise<CommandResult> {
  return runCommand("git", args, {
    cwd,
    timeoutMs,
    env,
    label: `git ${args[0] ?? ""}`.trim(),
  })
}

function summaryPart(repo: RepoStatus): string {
  switch (repo.state) {
    case "up-to-date":
      return "up to date"
    case "dirty":
      return "up to date, worktree dirty"
    case "updated":
      return `updated (${repo.changedFileCount ?? repo.changedFiles?.length ?? 0} file(s))`
    case "updated-dirty":
      return `updated (${repo.changedFileCount ?? repo.changedFiles?.length ?? 0} file(s)), local changes preserved`
    case "update-conflict":
      return "update conflict, stash kept"
    case "ahead":
      return `ahead by ${repo.ahead} commit(s)`
    case "diverged":
      return `diverged (ahead ${repo.ahead}, behind ${repo.behind})`
    case "detached":
      return "detached HEAD"
    case "no-upstream":
      return "no upstream"
    case "merge-failed":
      return "update failed"
    case "not-a-repo":
      return "not a git repository"
    case "error":
      return "check failed"
    default:
      return String(repo.state ?? "unknown")
  }
}

function summarize(repos: RepoStatus[]): string {
  return repos.map((repo) => `${repo.name}: ${summaryPart(repo)}`).join("; ")
}

function computeSignature(repos: RepoStatus[]): string {
  const material = repos.map((repo) => ({
    name: repo.name,
    state: repo.state,
    localSha: repo.localSha ?? null,
    remoteSha: repo.remoteSha ?? null,
    error: repo.error ? String(repo.error).slice(0, 160) : "",
  }))
  return createHash("sha1").update(JSON.stringify(material)).digest("hex").slice(0, 16)
}

function buildGoneStatus(nowMs: number, reason: string, extra: Partial<FreshnessStatus> = {}): FreshnessStatus {
  return {
    schemaVersion: 1,
    timestamp: iso(nowMs),
    lastAttemptAt: null,
    nextAllowedAt: null,
    failureCount: 0,
    repos: [],
    summary: reason === "locked" ? "another check is already running" : "no check run",
    signature: reason,
    notable: false,
    skipped: true,
    reason,
    ...extra,
  }
}

function baseRepo(name: string, repoPath: string, checkedAt: string): RepoStatus {
  return {
    name,
    path: repoPath,
    branch: null,
    state: "not-a-repo",
    dirty: false,
    ahead: 0,
    behind: 0,
    localSha: null,
    remoteSha: null,
    checkedAt,
  }
}

async function checkRepo({ name, repoPath, deadline, gitEnv, baseEnv }: { name: string; repoPath: string; deadline: number; gitEnv: NodeJS.ProcessEnv; baseEnv: NodeJS.ProcessEnv }): Promise<RepoStatus> {
  const checkedAt = iso(Date.now())
  const repo = baseRepo(name, repoPath, checkedAt)
  const remaining = (): number => Math.max(0, deadline - Date.now())
  const localGit: LocalGit = (args) => runGit(args, { cwd: repoPath, timeoutMs: Math.max(1, remaining()), env: baseEnv })

  try {
    const info = await stat(repoPath).catch(() => null)
    if (!info || !info.isDirectory()) {
      return { ...repo, state: "not-a-repo", error: `path does not exist: ${repoPath}` }
    }

    const inside = await localGit(["rev-parse", "--is-inside-work-tree"])
    if (!inside.ok || inside.stdout !== "true") {
      return { ...repo, state: "not-a-repo", error: "not a git repository" }
    }

    const sym = await localGit(["symbolic-ref", "--short", "-q", "HEAD"])
    const branch = sym.ok ? sym.stdout : null

    const statusRes = await localGit(["status", "--porcelain", "--untracked-files=normal"])
    if (!statusRes.ok) {
      return { ...repo, branch, state: "error", error: `git status failed: ${statusRes.error}` }
    }
    const dirty = statusRes.stdout.length > 0

    const headRes = await localGit(["rev-parse", "--verify", "HEAD"])
    if (!headRes.ok) {
      return { ...repo, branch, dirty, state: "error", error: `cannot read HEAD: ${headRes.error}` }
    }
    const localSha = headRes.stdout

    const originRes = await localGit(["remote", "get-url", "origin"])
    if (!originRes.ok) {
      return {
        ...repo,
        branch,
        dirty,
        localSha,
        state: "no-upstream",
        error: "no origin remote",
      }
    }

    const fetchRes = await runGit(["fetch", "--prune", "origin"], {
      cwd: repoPath,
      timeoutMs: Math.max(1, remaining()),
      env: gitEnv,
    })
    if (!fetchRes.ok) {
      return {
        ...repo,
        branch,
        dirty,
        localSha,
        state: "error",
        error: fetchRes.timedOut ? fetchRes.error : `git fetch failed: ${fetchRes.error}`,
      }
    }

    if (!branch) {
      return { ...repo, branch: null, dirty, localSha, state: "detached" }
    }

    let upstream: string | null = null
    const upstreamRes = await localGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
    if (upstreamRes.ok && upstreamRes.stdout && upstreamRes.stdout !== "@{u}") {
      const verify = await localGit(["rev-parse", "--verify", "--quiet", `${upstreamRes.stdout}^{commit}`])
      if (verify.ok) upstream = upstreamRes.stdout
    }
    if (!upstream) {
      const fallbackRef = `origin/${branch}`
      const verify = await localGit(["rev-parse", "--verify", "--quiet", `${fallbackRef}^{commit}`])
      if (verify.ok) upstream = fallbackRef
    }
    if (!upstream) {
      return {
        ...repo,
        branch,
        dirty,
        localSha,
        state: "no-upstream",
        error: `no upstream branch for ${branch}`,
      }
    }

    const remoteRes = await localGit(["rev-parse", "--verify", upstream])
    if (!remoteRes.ok) {
      return { ...repo, branch, dirty, localSha, state: "error", error: `cannot read upstream ${upstream}: ${remoteRes.error}` }
    }
    const remoteSha = remoteRes.stdout

    const countsRes = await localGit(["rev-list", "--left-right", "--count", `HEAD...${upstream}`])
    if (!countsRes.ok) {
      return { ...repo, branch, dirty, localSha, remoteSha, state: "error", error: `git rev-list failed: ${countsRes.error}` }
    }
    const [aheadRaw, behindRaw] = countsRes.stdout.split(/\s+/)
    const ahead = Number.parseInt(aheadRaw ?? "0", 10) || 0
    const behind = Number.parseInt(behindRaw ?? "0", 10) || 0

    const base = { ...repo, branch, dirty, localSha, remoteSha, ahead, behind }

    if (ahead === 0 && behind === 0) {
      return { ...base, state: dirty ? "dirty" : "up-to-date" }
    }
    if (ahead > 0 && behind > 0) {
      return { ...base, state: "diverged" }
    }
    if (ahead > 0 && behind === 0) {
      return { ...base, state: "ahead" }
    }

    // ahead === 0 && behind > 0: strictly behind upstream.
    const oldSha = localSha
    let stashMessage: string | null = null
    let stashed = false
    let ourStashOid: string | null = null
    let beforeStashOid: string | null = null
    if (dirty) {
      const beforeRes = await localGit(["rev-parse", "--verify", "--quiet", "refs/stash"])
      beforeStashOid = beforeRes.ok ? beforeRes.stdout : null
      stashMessage = `opencode-config-freshness ${checkedAt} ${process.pid}-${Math.random().toString(36).slice(2, 8)}`
      const stashRes = await runGit(
        ["stash", "push", "--include-untracked", "-m", stashMessage],
        { cwd: repoPath, timeoutMs: Math.max(1, remaining()), env: baseEnv },
      )
      if (!stashRes.ok) {
        return {
          ...base,
          state: "merge-failed",
          error:
            `dirty worktree could not be stashed: git stash push failed: ${stashRes.error}; ` +
            "update skipped, local changes preserved; existing stash left untouched",
        }
      }
      const afterRes = await localGit(["rev-parse", "--verify", "--quiet", "refs/stash"])
      const afterOid = afterRes.ok ? afterRes.stdout : null
      const topMessageRes = afterOid ? await localGit(["log", "-1", "--format=%s", "refs/stash"]) : { ok: false, stdout: "" }
      const topMessage = topMessageRes.ok ? topMessageRes.stdout : ""
      const newEntryCreated = Boolean(afterOid) && afterOid !== beforeStashOid
      const messageMatches = topMessage.includes(stashMessage)
      if (!newEntryCreated || !messageMatches) {
        // Dirty submodules and some other changes make `git stash push` exit 0
        // without creating a stash. Never pop a pre-existing user stash here.
        return {
          ...base,
          state: "merge-failed",
          error:
            "dirty worktree could not be stashed (submodule changes or unsupported changes not stashed); " +
            "update skipped, local changes preserved; existing stash left untouched",
        }
      }
      ourStashOid = afterOid
      stashed = true
    }

    const findOurStashRef = async (): Promise<string | null | undefined> => {
      if (!ourStashOid) return null
      const listRes = await localGit(["stash", "list", "--format=%gd%x09%H"])
      if (!listRes.ok) return null
      for (const line of listRes.stdout.split("\n")) {
        const [ref, oid] = line.split("\t")
        if (oid === ourStashOid) return ref
      }
      return null
    }

    const ourStashEntryPresent = async (): Promise<boolean> => {
      if (!ourStashOid) return false
      const topRes = await localGit(["rev-parse", "--verify", "--quiet", "refs/stash"])
      if (topRes.ok && topRes.stdout === ourStashOid) return true
      const listRes = await localGit(["stash", "list", "--format=%H"])
      if (!listRes.ok) return true
      return listRes.stdout.split(/\s+/).includes(ourStashOid)
    }

    const topIsOurStash = async (): Promise<TopStashCheck> => {
      if (!ourStashOid) return { ok: false, reason: "no stash was created" }
      const currentRes = await localGit(["rev-parse", "--verify", "--quiet", "refs/stash"])
      const currentOid = currentRes.ok ? currentRes.stdout : null
      if (!currentOid || currentOid !== ourStashOid) {
        return { ok: false, reason: "top stash entry is not our stash" }
      }
      const msgRes = await localGit(["log", "-1", "--format=%s", "refs/stash"])
      const topMessage = msgRes.ok ? msgRes.stdout : ""
      if (!topMessage.includes(stashMessage!)) {
        return { ok: false, reason: "top stash message does not match our stash" }
      }
      return { ok: true }
    }

    const restoreOurStash = async (): Promise<StashRestoreOutcome> => {
      const ownership = await topIsOurStash()
      if (!ownership.ok) {
        const ref = await findOurStashRef()
        return {
          ok: false,
          skipped: true,
          kept: true,
          ref,
          error: `${ownership.reason}; no stash was popped, stash state left unchanged`,
        }
      }
      const popRes = await runGit(["stash", "pop"], {
        cwd: repoPath,
        timeoutMs: Math.max(1, remaining()),
        env: baseEnv,
      })
      if (!popRes.ok) {
        const stillPresent = await ourStashEntryPresent()
        const ref = await findOurStashRef()
        return {
          ok: false,
          skipped: false,
          kept: stillPresent,
          ref,
          error: popRes.error || "stash pop failed",
        }
      }
      const stillPresent = await ourStashEntryPresent()
      if (stillPresent) {
        const ref = await findOurStashRef()
        return {
          ok: false,
          skipped: false,
          kept: true,
          ref,
          error: "git stash pop reported success but our stash entry is still present",
        }
      }
      return { ok: true }
    }

    const keptStashNote = (outcome: Extract<StashRestoreOutcome, { ok: false }>, prefix = ""): string => {
      const ref = outcome.ref ?? "stash@{0}"
      return `${prefix}${outcome.error}; stash kept at ${ref} (${stashMessage}); resolve manually, do not drop the stash until resolved`
    }

    const mergeRes = await runGit(["merge", "--ff-only", upstream], {
      cwd: repoPath,
      timeoutMs: Math.max(1, remaining()),
      env: baseEnv,
    })
    if (!mergeRes.ok) {
      const detail = mergeRes.error || "fast-forward failed"
      const conflict = /conflict/i.test(`${detail} ${mergeRes.stdout} ${mergeRes.stderr}`)
      let restoreNote = ""
      let stashRef: string | null | undefined = null
      if (stashed) {
        const outcome = await restoreOurStash()
        if (outcome.ok) {
          restoreNote = "; local changes restored from stash"
        } else {
          stashRef = outcome.ref ?? (await findOurStashRef())
          restoreNote = `; ${keptStashNote(outcome, "stash restore failed: ")}`
        }
      }
      return {
        ...base,
        state: "merge-failed",
        dirty: true,
        ...(stashed
          ? { stashed: true, stashMessage: stashMessage!, ...(stashRef ? { stashRef } : {}) }
          : {}),
        error: `${conflict ? "merge conflict" : "fast-forward failed"}: ${detail}${restoreNote}`,
      }
    }

    const newHead = await localGit(["rev-parse", "--verify", "HEAD"])
    const newSha = newHead.ok ? newHead.stdout : remoteSha
    const diffRes = await localGit(["diff", "--name-only", oldSha, newSha])
    const changedFiles = diffRes.ok ? diffRes.stdout.split("\n").map((line) => line.trim()).filter(Boolean) : []

    if (!stashed) {
      return {
        ...base,
        state: "updated",
        localSha: newSha,
        remoteSha,
        oldSha,
        newSha,
        changedFiles,
        changedFileCount: changedFiles.length,
      }
    }

    const outcome = await restoreOurStash()
    if (outcome.ok) {
      return {
        ...base,
        state: "updated-dirty",
        dirty: true,
        dirtyBefore: true,
        stashed: true,
        stashMessage: stashMessage!,
        localSha: newSha,
        remoteSha,
        oldSha,
        newSha,
        changedFiles,
        changedFileCount: changedFiles.length,
      }
    }

    const stashRef = outcome.ref ?? (await findOurStashRef())
    return {
      ...base,
      state: "update-conflict",
      dirty: true,
      dirtyBefore: true,
      stashed: true,
      stashMessage: stashMessage!,
      ...(stashRef ? { stashRef } : {}),
      localSha: newSha,
      remoteSha,
      oldSha,
      newSha,
      changedFiles,
      changedFileCount: changedFiles.length,
      error: keptStashNote(outcome, "stash pop conflict: "),
    }
  } catch (error) {
    return { ...repo, state: "error", error: errorMessage(error) }
  }
}

async function findSetupSync(configRepo: string): Promise<string | null> {
  const candidate = path.join(configRepo, "bin", "setup-sync")
  try {
    const info = await stat(candidate)
    if (!info.isFile()) return null
    await access(candidate, fsConstants.X_OK)
    return candidate
  } catch {
    return null
  }
}

function parseSetupSyncOutput(stdout: string): ParsedSetupSync | null {
  const lines = String(stdout || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = lines[i]!.match(/(?:^|:\s+)(UPDATED|UP_TO_DATE|DIRTY|DIVERGED|NO_UPSTREAM|LOCKED|ERROR)\b(.*)$/)
    if (!match) continue
    const kind = match[1] as ParsedSetupSync["kind"]
    const rest = match[2] ?? ""
    if (kind === "UPDATED") {
      const shaMatch = rest.match(/^\s+(\S+)\.\.(\S+)/)
      const oldSha = shaMatch ? shaMatch[1]! : null
      const newSha = shaMatch ? shaMatch[2]! : null
      return { kind, oldSha, newSha, detail: rest.trim() }
    }
    const detail = rest.trim().replace(/^\((.*)\)$/, "$1").trim()
    if (kind === "DIVERGED") {
      const countMatch = detail.match(/(\d+)\s+ahead,\s+(\d+)\s+behind/)
      const ahead = countMatch ? Number.parseInt(countMatch[1]!, 10) || 0 : 0
      const behind = countMatch ? Number.parseInt(countMatch[2]!, 10) || 0 : 0
      return { kind, ahead, behind, detail }
    }
    return { kind, detail }
  }
  return null
}

async function readOnlyRepoMeta(localGit: LocalGit): Promise<RepoMeta> {
  const empty: RepoMeta = {
    isGit: false,
    branch: null,
    dirty: false,
    ahead: 0,
    behind: 0,
    localSha: null,
    remoteSha: null,
  }
  const inside = await localGit(["rev-parse", "--is-inside-work-tree"])
  if (!inside.ok || inside.stdout !== "true") return empty

  const sym = await localGit(["symbolic-ref", "--short", "-q", "HEAD"])
  const branch = sym.ok ? sym.stdout : null

  const statusRes = await localGit(["status", "--porcelain", "--untracked-files=normal"])
  const dirty = statusRes.ok ? statusRes.stdout.length > 0 : false

  const headRes = await localGit(["rev-parse", "--verify", "HEAD"])
  const localSha = headRes.ok ? headRes.stdout : null

  let upstream: string | null = null
  if (branch) {
    const upstreamRes = await localGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
    if (upstreamRes.ok && upstreamRes.stdout && upstreamRes.stdout !== "@{u}") {
      const verify = await localGit(["rev-parse", "--verify", "--quiet", `${upstreamRes.stdout}^{commit}`])
      if (verify.ok) upstream = upstreamRes.stdout
    }
    if (!upstream) {
      const fallbackRef = `origin/${branch}`
      const verify = await localGit(["rev-parse", "--verify", "--quiet", `${fallbackRef}^{commit}`])
      if (verify.ok) upstream = fallbackRef
    }
  }

  let remoteSha: string | null = null
  let ahead = 0
  let behind = 0
  if (upstream) {
    const remoteRes = await localGit(["rev-parse", "--verify", upstream])
    if (remoteRes.ok) remoteSha = remoteRes.stdout
    const countsRes = await localGit(["rev-list", "--left-right", "--count", `HEAD...${upstream}`])
    if (countsRes.ok) {
      const [aheadRaw, behindRaw] = countsRes.stdout.split(/\s+/)
      ahead = Number.parseInt(aheadRaw ?? "0", 10) || 0
      behind = Number.parseInt(behindRaw ?? "0", 10) || 0
    }
  }

  return { isGit: true, branch, dirty, ahead, behind, localSha, remoteSha }
}

async function checkRepoWithSetupSync({ name, repoPath, setupSyncPath, deadline, gitEnv, baseEnv }: { name: string; repoPath: string; setupSyncPath: string; deadline: number; gitEnv: NodeJS.ProcessEnv; baseEnv: NodeJS.ProcessEnv }): Promise<{ locked: true; repo: null } | { locked: false; repo: RepoStatus }> {
  const checkedAt = iso(Date.now())
  const repo = baseRepo(name, repoPath, checkedAt)
  const remaining = (): number => Math.max(0, deadline - Date.now())
  const localGit: LocalGit = (args) => runGit(args, { cwd: repoPath, timeoutMs: Math.max(1, remaining()), env: baseEnv })

  try {
    const syncRes = await runCommand(setupSyncPath, [repoPath], {
      cwd: repoPath,
      timeoutMs: Math.max(1, remaining()),
      env: gitEnv,
      label: "setup-sync",
    })

    if (syncRes.timedOut) {
      return { locked: false, repo: { ...repo, state: "error", error: syncRes.error } }
    }

    const parsed = parseSetupSyncOutput(syncRes.stdout)
    if (parsed?.kind === "LOCKED") {
      return { locked: true, repo: null }
    }

    const meta = await readOnlyRepoMeta(localGit)
    const base = {
      ...repo,
      branch: meta.branch,
      dirty: meta.dirty,
      ahead: meta.ahead,
      behind: meta.behind,
      localSha: meta.localSha,
      remoteSha: meta.remoteSha,
    }

    if (!parsed) {
      return {
        locked: false,
        repo: {
          ...base,
          state: "error",
          error: syncRes.error || syncRes.stdout || "unrecognized setup-sync output",
        },
      }
    }

    switch (parsed.kind) {
      case "UPDATED": {
        let oldSha = parsed.oldSha
        let newSha = parsed.newSha
        if (meta.isGit) {
          if (oldSha) {
            const fullOld = await localGit(["rev-parse", "--verify", "--quiet", `${oldSha}^{commit}`])
            if (fullOld.ok && fullOld.stdout) oldSha = fullOld.stdout
          }
          if (newSha) {
            const fullNew = await localGit(["rev-parse", "--verify", "--quiet", `${newSha}^{commit}`])
            if (fullNew.ok && fullNew.stdout) newSha = fullNew.stdout
          }
        }
        let changedFiles: string[] = []
        if (meta.isGit && oldSha && newSha) {
          const diffRes = await localGit(["diff", "--name-only", oldSha, newSha])
          if (diffRes.ok) {
            changedFiles = diffRes.stdout.split("\n").map((line) => line.trim()).filter(Boolean)
          }
        }
        return {
          locked: false,
          repo: {
            ...base,
            state: "updated",
            localSha: meta.localSha ?? newSha ?? null,
            remoteSha: meta.remoteSha ?? newSha ?? null,
            oldSha: oldSha ?? null,
            newSha: newSha ?? null,
            changedFiles,
            changedFileCount: changedFiles.length,
          },
        }
      }
      case "UP_TO_DATE":
        return { locked: false, repo: { ...base, state: "up-to-date" } }
      case "DIRTY":
        return { locked: false, repo: { ...base, dirty: true, state: meta.behind > 0 ? "behind-dirty" : "dirty" } }
      case "DIVERGED":
        return {
          locked: false,
          repo: {
            ...base,
            ahead: meta.ahead || parsed.ahead || 0,
            behind: meta.behind || parsed.behind || 0,
            state: "diverged",
          },
        }
      case "NO_UPSTREAM":
        return {
          locked: false,
          repo: {
            ...base,
            state: "no-upstream",
            error: parsed.detail || "no upstream",
          },
        }
      case "ERROR":
      default:
        return {
          locked: false,
          repo: {
            ...base,
            state: "error",
            error: parsed.detail || syncRes.error || "setup-sync failed",
          },
        }
    }
  } catch (error) {
    return { locked: false, repo: { ...repo, state: "error", error: errorMessage(error) } }
  }
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    await writeFile(tmp, content, "utf8")
    await rename(tmp, filePath)
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

async function writeStatusFiles(stateDir: string, status: FreshnessStatus): Promise<void> {
  await mkdir(stateDir, { recursive: true })
  const paths = statusPaths(stateDir)
  const json = `${JSON.stringify(status, null, 2)}\n`
  const txt = `${formatReport(status)}\n`
  await atomicWrite(paths.json, json)
  await atomicWrite(paths.txt, txt)
}

async function inspectLock(lockPath: string): Promise<LockInfo | null> {
  try {
    const st = await stat(lockPath)
    const raw = await readFile(lockPath, "utf8")
    let startedAt = Number.NaN
    try {
      const parsed = JSON.parse(raw)
      if (typeof parsed?.startedAt === "number") startedAt = parsed.startedAt
      else if (typeof parsed?.startedAt === "string") startedAt = Date.parse(parsed.startedAt)
    } catch {
      const parsed = Date.parse(raw)
      if (Number.isFinite(parsed)) startedAt = parsed
    }
    if (!Number.isFinite(startedAt)) startedAt = st.mtimeMs
    return { startedAt, raw }
  } catch {
    return null
  }
}

async function acquireLock(stateDir: string, staleSeconds: number, nowMs: number): Promise<LockResult> {
  const lockPath = statusPaths(stateDir).lock
  await mkdir(stateDir, { recursive: true })
  const payload = `${JSON.stringify({ pid: process.pid, startedAt: nowMs })}\n`
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx")
      try {
        await handle.writeFile(payload)
      } finally {
        await handle.close()
      }
      return { acquired: true, lockPath }
    } catch (error) {
      if ((error as { code?: unknown })?.code !== "EEXIST") throw error
      const info = await inspectLock(lockPath)
      if (info && nowMs - info.startedAt > staleSeconds * 1000) {
        await unlink(lockPath).catch(() => {})
        continue
      }
      return { acquired: false, holder: info?.raw ?? null, lockPath }
    }
  }
  return { acquired: false, holder: null, lockPath }
}

async function releaseLock(lock: LockResult | undefined): Promise<void> {
  if (!lock?.acquired) return
  await unlink(lock.lockPath).catch(() => {})
}

export async function checkFreshness(overrides: FreshnessOptionsInput = {}): Promise<FreshnessStatus> {
  let opts: ResolvedOptions
  try {
    opts = resolveOptions(overrides)
  } catch (error) {
    const now = Date.now()
    return {
      ...buildGoneStatus(now, "error"),
      error: errorMessage(error),
      summary: `check failed: ${errorMessage(error)}`,
      notable: true,
    }
  }
  const nowMs = nowMsOf(opts)
  let cached = await readStatus(opts)

  try {
    if (!opts.force && cached && isThrottled(cached, nowMs)) {
      return { ...cached, skipped: true, reason: "throttled" }
    }

    let lock: LockResult
    try {
      lock = await acquireLock(opts.stateDir, opts.lockStaleSeconds, nowMs)
    } catch (error) {
      const status = { ...buildGoneStatus(nowMs, "error"), error: errorMessage(error), summary: `check failed: ${errorMessage(error)}`, notable: true }
      return status
    }
    if (!lock.acquired) {
      if (cached) return { ...cached, skipped: true, reason: "locked" }
      return buildGoneStatus(nowMs, "locked")
    }

    try {
      cached = await readStatus(opts)
      if (!opts.force && cached && isThrottled(cached, nowMs)) {
        return { ...cached, skipped: true, reason: "throttled" }
      }

      const baseEnv: NodeJS.ProcessEnv = { ...(overrides.env ?? process.env) }
      const gitEnv = gitBaseEnv(baseEnv)
      const deadline = Date.now() + opts.maxSeconds * 1000
      const setupSyncPath = await findSetupSync(opts.configRepo)
      const repos: RepoStatus[] = []
      if (setupSyncPath) {
        const outcome = await checkRepoWithSetupSync({
          name: "config",
          repoPath: opts.configRepo,
          setupSyncPath,
          deadline,
          gitEnv,
          baseEnv,
        })
        if (outcome.locked) {
          if (cached) return { ...cached, skipped: true, reason: "locked" }
          return buildGoneStatus(nowMs, "locked")
        }
        repos.push(outcome.repo)
      } else {
        const specs = [{ name: "config", repoPath: opts.configRepo }]
        if (opts.skillsRepo) specs.push({ name: "skills", repoPath: opts.skillsRepo })
        for (const spec of specs) {
          repos.push(
            await checkRepo({
              name: spec.name,
              repoPath: spec.repoPath,
              deadline,
              gitEnv,
              baseEnv,
            }),
          )
        }
      }

      const failed = repos.some((repo) => FAILURE_STATES.has(repo.state))
      const prevFailures = Number.isFinite(cached?.failureCount) ? cached!.failureCount : 0
      const failureCount = failed ? prevFailures + 1 : 0
      const delaySeconds = failed
        ? Math.min(opts.intervalSeconds * 2 ** Math.min(failureCount, 4), opts.intervalSeconds * 16)
        : opts.intervalSeconds
      const timestamp = iso(nowMs)
      const status: FreshnessStatus = {
        schemaVersion: 1,
        timestamp,
        lastAttemptAt: timestamp,
        nextAllowedAt: iso(nowMs + delaySeconds * 1000),
        failureCount,
        intervalSeconds: opts.intervalSeconds,
        repos,
        summary: summarize(repos),
        signature: computeSignature(repos),
        notable: repos.some((repo) => NOTABLE_STATES.has(repo.state)),
        skipped: false,
      }
      try {
        await writeStatusFiles(opts.stateDir, status)
      } catch (error) {
        status.writeError = `could not write status: ${errorMessage(error)}`
      }
      return status
    } finally {
      await releaseLock(lock)
    }
  } catch (error) {
    return {
      ...buildGoneStatus(nowMs, "error"),
      error: errorMessage(error),
      summary: `check failed: ${errorMessage(error)}`,
      notable: true,
    }
  }
}

function shortSha(sha: string | null | undefined): string {
  return sha ? String(sha).slice(0, 8) : "unknown"
}

function retryText(status: FreshnessStatus): string {
  const next = status.nextAllowedAt
  if (!next) return ""
  const nextMs = Date.parse(next)
  const lastMs = Date.parse(status.lastAttemptAt ?? status.timestamp ?? "")
  if (Number.isFinite(nextMs) && Number.isFinite(lastMs)) {
    const wait = Math.max(0, Math.round((nextMs - lastMs) / 1000))
    return `; next retry at ${next} (in ${wait}s)`
  }
  return `; next retry at ${next}`
}

function dirtySuffix(repo: RepoStatus): string {
  return repo.dirty ? " Worktree is dirty; local changes preserved." : ""
}

const RELOAD_CAVEAT =
  "Loaded config is NOT confirmed fresh — run /reload or start a new session " +
  "(or `opencode service restart` if needed) for updated config/skills/plugins."

function updateCaveatLine(name: string, repo: RepoStatus): string {
  const count = repo.changedFileCount ?? repo.changedFiles?.length ?? 0
  const files = Array.isArray(repo.changedFiles) && repo.changedFiles.length > 0
    ? ` [${repo.changedFiles.slice(0, 8).join(", ")}${repo.changedFiles.length > 8 ? ", ..." : ""}]`
    : ""
  return (
    `- ${name}: updated ${shortSha(repo.oldSha)} -> ${shortSha(repo.newSha)}. ` +
    `Files changed on disk: ${count}${files}. ${RELOAD_CAVEAT}`
  )
}

function formatRepoLine(repo: RepoStatus, status: FreshnessStatus): string {
  const name = repo.name
  const branch = repo.branch ?? "HEAD"
  switch (repo.state) {
    case "updated":
      return updateCaveatLine(name, repo)
    case "updated-dirty":
      return (
        `${updateCaveatLine(name, repo)} ` +
        "Local uncommitted changes were stashed during the fast-forward and restored (preserved)."
      )
    case "update-conflict":
      return (
        `- ${name}: update conflict — files were fast-forwarded ${shortSha(repo.oldSha)} -> ${shortSha(repo.newSha)}, ` +
        `but restoring stashed local changes failed: ${repo.error ?? "stash pop conflict"}. ` +
        "No destructive resolution attempted. " +
        RELOAD_CAVEAT
      )
    case "up-to-date":
      return `- ${name}: checked up to date.`
    case "dirty":
      return `- ${name}: checked up to date; worktree is dirty (local uncommitted changes preserved, no update needed).`
    case "ahead":
      return `- ${name}: local ahead of upstream by ${repo.ahead} commit(s); no update performed.${dirtySuffix(repo)}`
    case "diverged":
      return (
        `- ${name}: diverged from upstream (ahead ${repo.ahead}, behind ${repo.behind}); ` +
        `possible conflicts, manual merge needed, no automatic update.${dirtySuffix(repo)}`
      )
    case "detached":
      return `- ${name}: detached HEAD at ${shortSha(repo.localSha)}; no automatic update.${dirtySuffix(repo)}`
    case "no-upstream":
      return `- ${name}: missing upstream for ${branch}${repo.error ? ` (${repo.error})` : ""}; no update performed.`
    case "merge-failed":
      return `- ${name}: update failed — ${repo.error ?? "fast-forward merge failed"}; local changes preserved.`
    case "behind-dirty":
      return (
        `- ${name}: dirty worktree is behind ${branch} upstream by ${repo.behind} commit(s); ` +
        "update skipped, local changes preserved."
      )
    case "not-a-repo":
      return `- ${name}: not a git repository at ${repo.path}${repo.error ? ` (${repo.error})` : ""}.`
    case "error":
      return (
        `- ${name}: check failed (offline or remote error) — ${repo.error ?? "unknown error"}` +
        `${retryText(status)}.`
      )
    default:
      return `- ${name}: ${repo.state ?? "unknown"}${repo.error ? ` — ${repo.error}` : ""}.`
  }
}

export function formatReport(status: FreshnessStatus | null | undefined): string {
  if (!status || typeof status !== "object") return "Config freshness: no status available."
  const hasRepos = Array.isArray(status.repos) && status.repos.length > 0
  if (status.skipped && status.reason === "locked" && !hasRepos) {
    return "Config freshness: another check is already running; no changes made."
  }
  const lines: string[] = []
  if (hasRepos) {
    for (const repo of status.repos) lines.push(formatRepoLine(repo, status))
  } else if (status.summary) {
    lines.push(`- ${status.summary}${status.error ? ` — ${status.error}` : ""}.`)
  } else {
    lines.push("Config freshness: no status available.")
  }
  if (status.skipped && status.reason === "throttled") {
    lines.push(`Cached result: throttled until ${status.nextAllowedAt}.`)
  } else if (status.skipped && status.reason === "locked") {
    lines.push("No result: another freshness check is already running.")
  }
  if (status.timestamp) {
    const attempt = status.lastAttemptAt ?? status.timestamp
    lines.push(
      `Last attempt: ${attempt}${status.nextAllowedAt ? `; next check allowed: ${status.nextAllowedAt}` : ""}.`,
    )
  }
  return lines.join("\n")
}

export function formatNotice(status: FreshnessStatus | null | undefined): string {
  if (!status || !status.notable) return ""
  const changed = (status.repos ?? []).filter((repo) => NOTABLE_STATES.has(repo.state))
  if (changed.length === 0) return ""
  const detail = changed
    .map((repo) => {
      switch (repo.state) {
        case "updated":
          return `${repo.name} updated (files changed on disk: ${repo.changedFileCount ?? repo.changedFiles?.length ?? 0})`
        case "updated-dirty":
          return (
            `${repo.name} updated (files changed on disk: ${repo.changedFileCount ?? repo.changedFiles?.length ?? 0}); ` +
            "local uncommitted changes preserved"
          )
        case "update-conflict":
          return `${repo.name} update conflict; stash kept at ${repo.stashRef ?? "stash@{0}"}`
        case "diverged":
          return `${repo.name} diverged (ahead ${repo.ahead}, behind ${repo.behind})`
        case "behind-dirty":
          return (
            `${repo.name} is NOT updating: ${repo.behind} commit(s) behind, blocked by local edits. ` +
            `See them with: git -C ${repo.path} status`
          )
        case "merge-failed":
          return `${repo.name} update failed`
        case "error":
          return `${repo.name} check failed`
        default:
          return `${repo.name} ${repo.state}`
      }
    })
    .join("; ")
  let text = `Config freshness: ${detail}.`
  if (changed.some((repo) => ["updated", "updated-dirty", "update-conflict"].includes(repo.state))) {
    text += ` ${RELOAD_CAVEAT}`
  }
  return text
}

function parseArgs(argv: string[]): ParsedArgs {
  const options: ParsedArgs = { force: false, json: false, help: false }
  const numeric = new Set<string>(["intervalSeconds", "maxSeconds"])
  const keyMap: Record<string, "configRepo" | "skillsRepo" | "stateDir" | "intervalSeconds" | "maxSeconds"> = {
    "--config-repo": "configRepo",
    "--skills-repo": "skillsRepo",
    "--state-dir": "stateDir",
    "--interval-seconds": "intervalSeconds",
    "--max-seconds": "maxSeconds",
  }
  for (let i = 0; i < argv.length; i += 1) {
    let arg = argv[i]!
    let inlineValue: string | undefined
    if (arg.startsWith("--") && arg.includes("=")) {
      const idx = arg.indexOf("=")
      inlineValue = arg.slice(idx + 1)
      arg = arg.slice(0, idx)
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true
      continue
    }
    if (arg === "--force") {
      options.force = true
      continue
    }
    if (arg === "--json") {
      options.json = true
      continue
    }
    if (arg in keyMap) {
      let value = inlineValue
      if (value === undefined) {
        value = argv[i + 1]
        if (value === undefined || value.startsWith("--")) {
          throw new Error(`missing value for ${arg}`)
        }
        i += 1
      }
      const key = keyMap[arg]!
      if (numeric.has(key)) {
        const n = Number(value)
        if (!Number.isFinite(n) || n <= 0) throw new Error(`${arg} must be a positive number`)
        ;(options as Record<string, string | number | boolean>)[key] = n
      } else {
        if (!value) throw new Error(`missing value for ${arg}`)
        ;(options as Record<string, string | number | boolean>)[key] = value
      }
      continue
    }
    throw new Error(`unknown argument: ${argv[i]}`)
  }
  return options
}

async function main(argv: string[]): Promise<void> {
  let parsed: ParsedArgs
  try {
    parsed = parseArgs(argv)
  } catch (error) {
    console.error(`config-freshness: ${errorMessage(error)}`)
    console.error("Run with --help for usage.")
    process.exitCode = 2
    return
  }
  if (parsed.help) {
    console.log(USAGE)
    return
  }
  const status = await checkFreshness(parsed)
  if (parsed.json) console.log(JSON.stringify(status, null, 2))
  else console.log(formatReport(status))
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : ""
let invokedReal = invokedPath
try {
  if (invokedPath) invokedReal = realpathSync(invokedPath)
} catch {
  // keep resolved path
}
if (invokedReal && invokedReal === SCRIPT_FILE) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`config-freshness: ${errorMessage(error)}`)
    process.exitCode = 1
  })
}

export { USAGE }
