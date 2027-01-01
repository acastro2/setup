import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative } from "node:path"
import { append, upsertSession } from "../ledger/journal.ts"
import { ulid } from "../ledger/ulid.ts"
import { parse } from "../shell/parse.ts"
import { digestOf, type Bundle, type Rerun, type Verdict, type Verified } from "./bundle.ts"

const TIMEOUT_MS = 10 * 60 * 1000
const TAIL_LINES = 40
const BASE_CHECK_TIMEOUT_MS = 120 * 1000
const baseCheckTimeoutMs = () => {
  const n = Number(process.env.HARNESS_BASE_CHECK_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? n : BASE_CHECK_TIMEOUT_MS
}

// Keep in sync with the `general` deny list in ~/.config/opencode/opencode.jsonc.
export const TEST_GLOBS = [
  "tests/**",
  "**/tests/**",
  "test/**",
  "**/test/**",
  "**/__tests__/**",
  "**/testdata/**",
  "**/e2e/**",
  "**/__snapshots__/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/test_*.py",
  "**/*_test.*",
  "**/conftest.py",
  "**/*.tftest.hcl",
]

const TEST_MATCHERS = TEST_GLOBS.map((g) => new Bun.Glob(g))

export interface VerifyOpts {
  session: string
  cwd: string
  commands: string[]
  baseSha?: string
  testGlobs?: string[]
  testsIntended?: string[]
  workerId?: string
  claimed?: unknown
  uiProof?: string[]
  summary?: string
  knownGaps?: string
  // A dirty tree is verified as a snapshot commit of the working tree (workers do not commit). Off: a dirty tree is partial.
  snapshot?: boolean
}

export function git(cwd: string, ...args: string[]): { code: number; out: string; err: string } {
  // Without quotepath=false git escapes non-ASCII paths (`"caf\303\251.md"`), and no doc or test glob matches them.
  const p = Bun.spawnSync(["git", "-c", "core.quotepath=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  return { code: p.exitCode ?? 1, out: p.stdout.toString(), err: p.stderr.toString() }
}

function gitOk(cwd: string, ...args: string[]): string {
  const r = git(cwd, ...args)
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.err.trim()}`)
  return r.out
}

const lines = (s: string) => s.split("\n").filter(Boolean)
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex")

const TRIVIAL_PROGS = new Set(["true", "false", ":", "echo", "printf", "cd"])
const isTrivialSimple = (c: string[]): boolean => {
  if (!c.length) return true
  const [prog, arg] = c
  return TRIVIAL_PROGS.has(prog!) || (prog === "exit" && (c.length === 1 || arg === "0"))
}
const isTrivial = (cmd: string): boolean => {
  const P = parse(cmd)
  if (P.opaque.length > 0) return false
  return P.commands.every(isTrivialSimple)
}

const RUNNER_CONFIG =
  /^(?:package\.json|bunfig\.toml|Makefile|pytest\.ini|pyproject\.toml|(?:vitest|jest)\.config\..+)$/

function changedRunnerConfigs(cwd: string, base: string, head: string): string[] {
  const out: string[] = []
  for (const line of lines(
    gitOk(cwd, "-c", "core.quotepath=false", "diff", "--raw", "--no-renames", `${base}..${head}`),
  )) {
    const m = /^:(\d+)\s+(\d+)\s+\S+\s+\S+\s+\S+\t(.+)$/.exec(line)
    if (!m) continue
    const [, oldMode, newMode, file] = m
    const name = basename(file)
    const execVerify = name === "verify" && [oldMode, newMode].some((mode) => mode === "100755" || mode === "120000")
    if (RUNNER_CONFIG.test(name) || execVerify) out.push(file)
  }
  return out
}

const ANSI = /\x1b\[[0-9;]*[a-zA-Z]/g

// Returns the missing tool or module name when a failing rerun tail shows an environment/dependency
// failure rather than a code or assertion failure; returns null for real failures.
export function classifyInfra(tailRaw: string): string | null {
  const tail = tailRaw.replace(ANSI, "")
  // A single command can report both a missing tool and a failed assertion.
  if (/\b(?:AssertionError|AssertionFailedError|assertion failed)\b/im.test(tail)) return null
  if (/^\s*(?:(?:error:\s*)?expect\(.+\)\.|(?:E\s+|>\s+)?assert(?:\s|\())/im.test(tail)) return null
  // pytest --tb=no can hide the assertion. A generic '1 fail' can also mean a missing import in Bun.
  if (/^\s*FAILED\s+.+::|(?:^|\s)[1-9]\d* failed\b/m.test(tail)) return null
  let m =
    /(?:^|\n)(?:\/(?:usr\/)?bin\/)?(?:sh|dash):\s*(?:\d+:\s*)?([^\n:]+):\s*(?:not found|Too many levels of symbolic links)\b/.exec(
      tail,
    )
  if (m) return m[1]!.trim()
  m = /(?:^|\n)(?:\/(?:usr\/)?bin\/)?(?:bash|zsh|sh):\s*(?:line \d+:\s*)?([^\n:]+):\s*command not found\b/.exec(tail)
  if (m) return m[1]!.trim()
  m = /(?:^|\n)([^\n:]+):\s*command not found\b/.exec(tail)
  if (m) return m[1]!.trim()
  m = /(?:^|\n)env:\s*['‘]?([^\s'’]+)['’]?:\s*No such file or directory\b/.exec(tail)
  if (m) return m[1]!.trim()
  m = /mise ERROR No version is set for shim:\s*([^\s.]+)/.exec(tail)
  if (m) return m[1]!.trim()
  if (/To get access to the TypeScript compiler,\s*tsc\b/.test(tail)) return "tsc"
  m = /(?:^|\n)(?:E\s+)?(?:ModuleNotFoundError:\s*|[^\n]*python[^\n]*:\s*)No module named ['"]?([^\s'"]+)['"]?/.exec(
    tail,
  )
  if (m) return m[1]!.trim()
  m = /Cannot find package ['"]([^'"]+)['"]/.exec(tail)
  if (m) return m[1]!.trim()
  m = /Cannot find module ['"]([^./'"][^'"]*)['"]/.exec(tail)
  if (m) return m[1]!.trim()
  if (/\bERR_MODULE_NOT_FOUND\b/.test(tail)) return "node module"
  if (/Local package\.json exists, but node_modules missing/.test(tail)) return "node_modules"
  return null
}

function verdictOf(clean: boolean, reruns: Rerun[], commands: string[], configChanged: string[] = []): Verified {
  if (!reruns.length) return { clean, reruns, verdict: "partial", reason: "no acceptance commands" }
  const failed = reruns.filter((r) => r.exit !== 0)
  if (failed.length) {
    const infraTools = failed.map((r) => classifyInfra(r.tail))
    if (infraTools.every((t): t is string => t !== null)) {
      return { clean, reruns, verdict: "infra", reason: [...new Set(infraTools)].join(", ") }
    }
    return { clean, reruns, verdict: "red" }
  }
  const reasons: string[] = []
  const checked = commands.length ? commands : reruns.map((r) => r.command)
  if (checked.every(isTrivial)) reasons.push("trivial acceptance")
  if (configChanged.length) reasons.push(`runner config changed: ${configChanged.join(", ")}`)
  return reasons.length
    ? { clean, reruns, verdict: "partial", reason: reasons.join("; ") }
    : { clean, reruns, verdict: "green" }
}

function blob(cwd: string, rev: string, path: string): string | null {
  const p = Bun.spawnSync(["git", "show", `${rev}:${path}`], { cwd, stdout: "pipe", stderr: "pipe" })
  return p.exitCode === 0 ? sha256(Buffer.from(p.stdout)) : null
}

function filesAt(cwd: string, rev: string, globs: string[]): string[] {
  const matchers = globs.map((g) => new Bun.Glob(g))
  return lines(gitOk(cwd, "ls-tree", "-r", "--full-tree", "--name-only", rev)).filter((f) =>
    matchers.some((m) => m.match(f)),
  )
}

function hasBaseExecVerify(cwd: string, rev: string): boolean {
  const r = git(cwd, "ls-tree", rev, "--", "verify")
  return r.code === 0 && /^100755\s+blob\s+\S+\tverify$/m.test(r.out)
}

function repoVerifyAtRev(cwd: string, rev: string): string | null {
  const pkg = git(cwd, "show", `${rev}:package.json`)
  if (pkg.code === 0) {
    try {
      if (JSON.parse(pkg.out).scripts?.["harness.verify"])
        return `${JSON.stringify(process.execPath)} run harness.verify`
    } catch {
      // not valid JSON: no verify from here
    }
  }
  if (hasBaseExecVerify(cwd, rev)) return "./verify"
  const mk = git(cwd, "show", `${rev}:Makefile`)
  if (mk.code === 0 && /^verify:/m.test(mk.out)) return "make verify"
  return null
}

function repoVerify(root: string): string | null {
  const pkg = join(root, "package.json")
  if (existsSync(pkg)) {
    try {
      if (JSON.parse(readFileSync(pkg, "utf8")).scripts?.["harness.verify"])
        return `${JSON.stringify(process.execPath)} run harness.verify`
    } catch {
      // not valid JSON: no verify from here
    }
  }
  const exe = join(root, "verify")
  if (existsSync(exe) && statSync(exe).isFile() && (statSync(exe).mode & 0o111) !== 0) return "./verify"
  const mk = join(root, "Makefile")
  if (existsSync(mk) && /^verify:/m.test(readFileSync(mk, "utf8"))) return "make verify"
  return null
}

async function runCommand(
  command: string,
  cwd: string,
  env?: Record<string, string | undefined>,
  timeoutMs = TIMEOUT_MS,
): Promise<{ rerun: Rerun; timedOut: boolean }> {
  const dir = mkdtempSync(join(tmpdir(), "harness-run-"))
  const file = join(dir, "out")
  // Output goes to a file, not a pipe: a child that outlives a timeout cannot hold the read open.
  const fd = openSync(file, "w")
  try {
    const p = Bun.spawn(["sh", "-c", command], {
      cwd,
      env,
      stdin: "ignore",
      stdout: fd,
      stderr: fd,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    })
    const code = await p.exited
    const timedOut = p.signalCode === "SIGKILL"
    closeSync(fd)
    const tail = lines(readFileSync(file, "utf8")).slice(-TAIL_LINES).join("\n")
    const mins = timeoutMs / 60000
    const label = Number.isInteger(mins) && mins >= 1 ? `${mins} minutes` : `${Math.round(timeoutMs)} ms`
    return {
      rerun: {
        command,
        exit: timedOut ? 124 : (code ?? 1),
        tail: timedOut ? `${tail}\n[timed out after ${label}]`.trim() : tail,
      },
      timedOut,
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function inWorktree<T>(
  cwd: string,
  rev: string,
  setup: (wt: string) => void,
  body: (
    wt: string,
    runEnv: Record<string, string | undefined> | undefined,
    local: (c: string) => string,
  ) => Promise<T>,
): Promise<T> {
  const tmp = mkdtempSync(join(tmpdir(), "harness-verify-"))
  const wt = join(tmp, "wt")
  try {
    gitOk(cwd, "worktree", "add", "--detach", wt, rev)
    setup(wt)
    const binDirs = linkDeps(cwd, wt)
    const runEnv = binDirs.length
      ? { ...process.env, PATH: [...binDirs, process.env.PATH ?? ""].filter(Boolean).join(":") }
      : undefined
    // A command that names the source folder (`cd <worktree> && bun test`) must run in this copy of the recorded sha,
    // not in the live folder, which may change while it runs (seen live 2026-11-28). Longest path first.
    const top = git(cwd, "rev-parse", "--show-toplevel").out.trim() || cwd
    const homes = [...new Set([top, realOr(top)])].sort((a, b) => b.length - a.length)
    const local = (c: string) => homes.reduce((s, h) => s.split(h).join(wt), c)
    return await body(wt, runEnv, local)
  } finally {
    git(cwd, "worktree", "remove", "--force", wt)
    rmSync(tmp, { recursive: true, force: true })
  }
}

function store(
  db: Database,
  o: VerifyOpts,
  head: string,
  verdict: Verdict,
  did: Record<string, any>,
  verified: Verified,
): Bundle {
  const id = ulid()
  const row = {
    head_sha: head,
    verdict,
    did_json: JSON.stringify(did),
    works_json: JSON.stringify({ claimed: o.claimed ?? null, ui_proof: o.uiProof ?? [] }),
    verified_json: JSON.stringify(verified),
    summary: o.summary ?? null,
    known_gaps: o.knownGaps ?? null,
  }
  const seq = db
    .transaction(() => {
      upsertSession(db, { id: o.session, tool: "unknown" })
      const seq = append(db, {
        session_id: o.session,
        event: "bundle",
        outcome: verdict,
        data: { bundleId: id, verdict, head_sha: head, digest: digestOf(row) },
      })
      db.query(
        `insert into bundles(id, worker_id, session_id, journal_seq, head_sha, did_json, works_json, verified_json, verdict, summary, known_gaps)
         values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        o.workerId ?? null,
        o.session,
        seq,
        head,
        row.did_json,
        row.works_json,
        row.verified_json,
        verdict,
        row.summary,
        row.known_gaps,
      )
      return seq
    })
    .immediate()
  if (head)
    git(
      o.cwd,
      "-c",
      "user.name=harness",
      "-c",
      "user.email=harness@localhost",
      "notes",
      "--ref=harness",
      "add",
      "-f",
      "-m",
      `Verified: ${verdict} ${id}`,
      head,
    )
  return {
    id,
    sessionId: o.session,
    workerId: o.workerId ?? null,
    journalSeq: seq,
    headSha: head,
    verdict,
    did,
    works: JSON.parse(row.works_json),
    verified,
    summary: row.summary,
    knownGaps: row.known_gaps,
  }
}

// A commit of the working tree on top of HEAD, built in a temporary index so the checkout, its index and
// its refs stay as they are. The commit is unreferenced; git prunes it later.
function snapshotCommit(cwd: string): string {
  const tmp = mkdtempSync(join(tmpdir(), "harness-snap-"))
  try {
    const env = {
      ...process.env,
      GIT_INDEX_FILE: join(tmp, "index"),
      GIT_AUTHOR_NAME: "harness",
      GIT_AUTHOR_EMAIL: "harness@localhost",
      GIT_COMMITTER_NAME: "harness",
      GIT_COMMITTER_EMAIL: "harness@localhost",
    }
    const run = (...args: string[]) => {
      const p = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" })
      if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${p.stderr.toString().trim()}`)
      return p.stdout.toString().trim()
    }
    run("read-tree", "HEAD")
    run("add", "-A")
    const tree = run("write-tree")
    return run("commit-tree", tree, "-p", "HEAD", "-m", "harness snapshot of uncommitted work")
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

const realOr = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

const isAncestor = (cwd: string, a: string, b: string) => git(cwd, "merge-base", "--is-ancestor", a, b).code === 0

export const isDocPath = (p: string): boolean => p.endsWith(".md") || p === ".canon" || p.startsWith(".canon/")

export const REMOTE_BASE_REFS = [
  ["refs/remotes/origin/HEAD", "origin/HEAD"],
  ["refs/remotes/origin/main", "origin/main"],
  ["refs/remotes/origin/master", "origin/master"],
] as const

export const DEFAULT_BASE_REFS = [
  ...REMOTE_BASE_REFS,
  ["refs/heads/main", "main"],
  ["refs/heads/master", "master"],
] as const

// Resolve the fork point of `head` against the repo's default branch refs.
// Shared by verify.ts and gate.ts so base-branch resolution cannot diverge.
export function resolveBaseSha(
  cwd: string,
  head: string,
  opts: {
    includeLocal?: boolean
    allowHeadMatch?: boolean
    recordedBase?: string
    resolveRef?: (ref: string, rev: string) => string
  } = {},
): { sha: string; matchedHead: boolean } | null {
  const refs = opts.includeLocal ? DEFAULT_BASE_REFS : REMOTE_BASE_REFS
  const refSha =
    opts.resolveRef ??
    ((_ref: string, rev: string) => git(cwd, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`).out.trim())
  const seen = new Set<string>()
  for (const [ref, rev] of refs) {
    const tip = refSha(ref, rev)
    if (!tip || seen.has(tip)) continue
    seen.add(tip)
    if (opts.recordedBase && !isAncestor(cwd, opts.recordedBase, tip)) continue
    if (tip === head) {
      if (opts.allowHeadMatch) return { sha: tip, matchedHead: true }
      continue
    }
    const mb = git(cwd, "merge-base", head, tip).out.trim()
    if (mb && (opts.allowHeadMatch || mb !== head)) return { sha: mb, matchedHead: mb === head }
  }
  return null
}

// The base to diff against and to restore tests from. A worker that rebased onto a moved main has main's progress
// between its recorded base and the fork point under its head. That progress is main's, not the worker's, so the base
// is the fork point from the default branch. A fork point equal to HEAD means the work sits on main itself: keep the
// recorded base then, or no worker change would be left to check.
// With no default branch that holds the recorded base, keep it: under HEAD it is fine; elsewhere note the gap.
function effectiveBase(cwd: string, recorded: string, head: string): { base: string; gap?: string } {
  const found = resolveBaseSha(cwd, head, { includeLocal: true, allowHeadMatch: false, recordedBase: recorded })
  if (found) return { base: found.sha }
  if (isAncestor(cwd, recorded, head)) return { base: recorded }
  return {
    base: recorded,
    gap: `base not an ancestor: ${recorded.slice(0, 12)} is not under HEAD or a default branch, so tests restore from it as recorded`,
  }
}

// Default base when the caller passes no baseSha (e.g. the `verify` MCP tool) or when a recorded base
// is not in this repo: fork point from origin's default branch. Returns null when no ref resolves.
function defaultBase(cwd: string, head = "HEAD"): string | null {
  return resolveBaseSha(cwd, head, { includeLocal: false, allowHeadMatch: true })?.sha ?? null
}

export async function verify(db: Database, opts: VerifyOpts): Promise<Bundle> {
  let o = opts
  // A worktree that landed is removed; spawning in it fails as "posix_spawn 'git' ENOENT", which names the wrong thing.
  if (!existsSync(o.cwd))
    throw new Error(
      `cwd does not exist: ${o.cwd} (a landed worktree is removed after its push; verify where the code is now)`,
    )
  // Terminal work (a host, /etc, a scratch dir) has no repo: run the checks where they are and record the end state.
  // No sha, so push-gate never matches this bundle; stop-proof accepts it.
  if (git(o.cwd, "rev-parse", "--is-inside-work-tree").code !== 0) {
    const reruns: Rerun[] = []
    for (const c of o.commands) reruns.push({ ...(await runCommand(c, o.cwd)).rerun, command: c })
    const verified = verdictOf(true, reruns, o.commands)
    return store(db, o, "", verified.verdict, { base_sha: null, head_sha: null, no_git: true, cwd: o.cwd }, verified)
  }
  const clean = gitOk(o.cwd, "status", "--porcelain").trim() === ""
  const snapshot = !clean && o.snapshot === true
  const head = snapshot ? snapshotCommit(o.cwd) : gitOk(o.cwd, "rev-parse", "HEAD").trim()

  // A recorded base can be gone from this repo (a rebase, a gc, a fetch that pruned it). Verify against HEAD then
  // and name the gap, instead of reporting the worker red for a base that is no longer there.
  let base: string | undefined
  let baseSha: string | null = o.baseSha ?? null
  if (o.baseSha) {
    const baseThere = git(o.cwd, "rev-parse", "--verify", "-q", `${o.baseSha}^{commit}`).code === 0
    if (!baseThere) {
      const def = defaultBase(o.cwd, head)
      if (def) {
        base = def
        const gap = `recorded base ${o.baseSha.slice(0, 12)} is not in this repo; fell back to merge-base ${def.slice(0, 12)} with origin's default branch`
        o = { ...o, knownGaps: [o.knownGaps, gap].filter(Boolean).join("\n") }
      } else {
        const gap = `recorded base ${o.baseSha.slice(0, 12)} is not in this repo, so tests restore from HEAD`
        o = { ...o, knownGaps: [o.knownGaps, gap].filter(Boolean).join("\n") }
      }
    } else {
      const eff = effectiveBase(o.cwd, o.baseSha, head)
      base = eff.base
      if (eff.gap) o = { ...o, knownGaps: [o.knownGaps, eff.gap].filter(Boolean).join("\n") }
    }
  } else {
    const def = defaultBase(o.cwd, head)
    if (def) {
      base = def
      baseSha = def
    }
  }

  const intended = new Set(
    (o.testsIntended ?? [])
      .map((p) => p.trim().replace(/^\.\//, ""))
      .filter((p) => p && !p.startsWith("/") && !p.split("/").includes("..") && !/[*?[\]]/.test(p)),
  )

  const changed = base ? lines(gitOk(o.cwd, "diff", "--name-only", `${base}..${head}`)) : []
  const did: Record<string, any> = {
    base_sha: baseSha,
    ...(base && base !== baseSha ? { effective_base_sha: base } : {}),
    head_sha: head,
    commits: lines(gitOk(o.cwd, "log", "--format=%H %s", base ? `${base}..${head}` : "-1")),
    diff_stat: base ? gitOk(o.cwd, "diff", "--stat", `${base}..${head}`).trim() : "",
    test_hashes: {} as Record<string, { base: string | null; head: string | null }>,
    tests_changed: [] as string[],
    tests_intended: [...intended].sort(),
    ...(snapshot ? { snapshot: true } : {}),
  }

  if (!clean && !snapshot)
    return store(db, o, head, "partial", did, { clean, reruns: [], verdict: "partial", reason: "uncommitted changes" })
  if (!o.commands.length && changed.length && changed.every(isDocPath))
    return store(db, o, head, "green", did, { clean, reruns: [], verdict: "green", reason: "docs only" })

  let restore: string[] = []
  let drop: string[] = []
  if (base) {
    const globs = o.testGlobs?.length ? o.testGlobs : TEST_GLOBS
    const baseTests = filesAt(o.cwd, base, globs)
    const headTests = filesAt(o.cwd, head, globs)
    const baseSet = new Set(baseTests)
    const all = new Set([...baseTests, ...headTests])
    for (const f of [...all].sort()) {
      const h = { base: blob(o.cwd, base, f), head: blob(o.cwd, head, f) }
      did.test_hashes[f] = h
      if (h.base !== h.head) did.tests_changed.push(f)
    }
    // Restore base tests and drop undeclared worker-added tests only when the caller asks for anti-cheat restore
    // (worker verify passes testGlobs); keep the worker's version of files explicitly declared under TESTS-CHANGED.
    if (o.testGlobs?.length) {
      restore = baseTests.filter((f) => !intended.has(f))
      drop = headTests.filter((f) => !baseSet.has(f) && !intended.has(f))
    }
  }

  const reruns: Rerun[] = []
  const commands = [...o.commands]
  await inWorktree(
    o.cwd,
    head,
    (wt) => {
      if (base && restore.length) gitOk(wt, "checkout", base, "--", ...restore)
      if (base && hasBaseExecVerify(o.cwd, base) && !intended.has("verify")) gitOk(wt, "checkout", base, "--", "verify")
      for (const f of drop) rmSync(join(wt, f), { force: true })
    },
    async (wt, runEnv, local) => {
      const committed = base ? repoVerifyAtRev(o.cwd, base) : repoVerify(wt)
      if (committed && !commands.includes(committed)) commands.push(committed)
      for (const c of commands) reruns.push({ ...(await runCommand(local(c), wt, runEnv)).rerun, command: c })
    },
  )

  const configChanged = base ? changedRunnerConfigs(o.cwd, base, head) : []
  const verified = verdictOf(clean, reruns, o.commands, configChanged)

  if (verified.verdict === "green" && base && base !== head) {
    let status: "passes" | "discriminates" | "timeout" | "error" | "skipped" = "skipped"
    let n = 0
    const baseCommands = o.commands.filter((c) => !isTrivial(c))
    const hasCodeChange = changed.some((f) => !isDocPath(f) && !TEST_MATCHERS.some((m) => m.match(f)))
    if (hasCodeChange && baseCommands.length) {
      n = baseCommands.length
      try {
        const copies: string[] = o.testGlobs?.length
          ? did.tests_changed.filter((f: string) => intended.has(f))
          : did.tests_changed
        const present = copies.filter((f) => did.test_hashes[f]?.head !== null)
        const removed = copies.filter((f) => did.test_hashes[f]?.head === null)
        const deadline = Date.now() + baseCheckTimeoutMs()
        status = "passes"
        await inWorktree(
          o.cwd,
          base,
          (wt) => {
            if (present.length) gitOk(wt, "checkout", head, "--", ...present)
            for (const f of removed) rmSync(join(wt, f), { force: true })
          },
          async (wt, runEnv, local) => {
            for (const c of baseCommands) {
              const remaining = deadline - Date.now()
              if (remaining <= 0) {
                status = "timeout"
                return
              }
              const r = await runCommand(local(c), wt, runEnv, remaining)
              if (r.timedOut) {
                status = "timeout"
                return
              }
              if (r.rerun.exit !== 0) {
                status = "discriminates"
                return
              }
            }
          },
        )
      } catch {
        status = "error"
      }
    }
    did.base_check = { status, commands: n }
    if (status === "passes") {
      const line = `old-code check: all ${n} acceptance command(s) also pass without this change, so green does not show the change works (expected for a refactor)`
      o = { ...o, knownGaps: [o.knownGaps, line].filter(Boolean).join("\n") }
    }
  }
  return store(db, o, head, verified.verdict, did, verified)
}

const SKIP_DIRS = new Set([
  ".git",
  "dist",
  "build",
  "target",
  ".next",
  ".turbo",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".cache",
  "coverage",
])
const VENV_DIR = /^\.venv(?:[-_].+)?$/

// The re-run worktree has only tracked files. Link the source checkout's installed
// dependencies (node_modules and .venv* at any depth) and return their bin dirs for PATH
// so acceptance commands can run against the exact verified commit.
function linkDeps(cwd: string, wt: string): string[] {
  const top = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd, stdout: "pipe", stderr: "ignore" })
  const root = top.exitCode === 0 ? top.stdout.toString().trim() : cwd
  const binDirs: string[] = []
  const queue = [root]
  while (queue.length) {
    const dir = queue.shift()!
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const full = join(dir, e.name)
      const isNm = e.name === "node_modules"
      const isVenv = VENV_DIR.test(e.name)
      if (isNm || isVenv) {
        try {
          if (!statSync(full).isDirectory()) continue
        } catch {
          continue
        }
        const target = join(wt, relative(root, full))
        if (!existsSync(dirname(target))) continue
        let targetExists = false
        try {
          lstatSync(target)
          targetExists = true
        } catch {}
        if (!targetExists) {
          try {
            symlinkSync(realOr(full), target, "dir")
          } catch {}
        }
        const bin = join(target, isNm ? ".bin" : "bin")
        if (existsSync(bin)) binDirs.push(bin)
        continue
      }
      if (e.isDirectory() && !e.isSymbolicLink() && !SKIP_DIRS.has(e.name)) queue.push(full)
    }
  }
  return binDirs
}
