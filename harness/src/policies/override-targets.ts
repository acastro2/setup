// Action and target parsing and verification for one-time overrides; approval lifecycle and auditing live in override.ts.
import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { scrub } from "../ledger/journal.ts"
import { bundleFor } from "../proof/bundle.ts"
import {
  MAX_QUESTION_CHARS,
  hashJson,
  inlineSafe,
  plainObject,
  realDir,
  sha256Hex,
  stable,
  type Binding,
  type OverrideCategory,
} from "./override-shared.ts"
import { ROUND_CAP } from "./roundcap.ts"
import { git as runGit, hasControl, hasSecretLike, q1, type Env } from "./util.ts"

// Re-read current Git overrides on each attempt, not Bun's process-start environment.
const git = (args: string[], cwd: string) => runGit(args, cwd, process.env)

const MAX_REASON_CHARS = 600
const MAX_FIELD_CHARS = 1200
const HEX40 = /^[0-9a-f]{40}$/
const ULID_RE = /^[0-9A-Za-z_-]{1,64}$/

interface TargetInfo {
  action: string
  target: string
  risk: string
  state: unknown
  state_sha: string
  safe: Record<string, unknown>
}

// JSON-quoted untrusted text: escapes newlines/quotes so it cannot spoof question lines.
function jsonSafe(s: string, max = MAX_FIELD_CHARS): string | null {
  if (typeof s !== "string" || s.length > max || hasControl(s)) return null
  if (hasSecretLike(s)) return null
  return JSON.stringify(s)
}

// Concrete path check without slash-run false positives: each segment must look non-secret.
function pathSafe(p: string, max = 600): boolean {
  if (typeof p !== "string" || !p || p.length > max || hasSecretLike(p)) return false
  if (hasControl(p) || /[\n\r\t]/.test(p)) return false
  return p.split(/[\\/]/).every((seg) => !seg || scrub(seg) === seg)
}

interface ExeInfo {
  resolved: string
  dev: string
  ino: string
  size: number
  mtime_ms: number
  mode: number
}

function whichReal(base: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir) continue
    const p = resolve(dir, base)
    try {
      if (!statSync(p).isFile()) continue
      return realpathSync(p)
    } catch {}
  }
  return null
}

// Literal bare or full-path executable: bind the resolved file identity. A path outside the trusted system
// directories must resolve to the same file the bare command would run.
function executableFor(raw: string, cwd: string, allowed: readonly string[]): ExeInfo | null {
  if (!raw || raw.endsWith("/")) return null
  const base = basename(raw)
  if (!allowed.includes(base)) return null
  const candidate = raw.includes("/") ? (isAbsolute(raw) ? raw : resolve(cwd, raw)) : whichReal(base)
  if (!candidate) return null
  let real: string
  let st: ReturnType<typeof statSync>
  try {
    real = realpathSync(candidate)
    st = statSync(real)
  } catch {
    return null
  }
  if (!st.isFile() || (st.mode & 0o111) === 0) return null
  if (raw.includes("/")) {
    const trusted = /^(?:\/bin|\/usr\/bin|\/usr\/sbin|\/sbin)\//.test(real)
    const bare = whichReal(base)
    if (!trusted && bare !== real) return null
  }
  return {
    resolved: real,
    dev: String(st.dev),
    ino: String(st.ino),
    size: st.size,
    mtime_ms: Math.trunc(st.mtimeMs),
    mode: st.mode,
  }
}

function resolveFilePath(cwd: string, p: string): string | null {
  const abs = resolve(cwd, p)
  let cur = abs
  const tail: string[] = []
  for (let i = 0; i < 64; i++) {
    try {
      const rp = realpathSync(cur)
      const full = tail.length ? join(rp, ...tail.reverse()) : rp
      try {
        if (!statSync(full).isFile()) return null
      } catch (e: any) {
        if (e?.code !== "ENOENT") return null
      }
      return full
    } catch (e: any) {
      if (e?.code !== "ENOENT") return null
      try {
        lstatSync(cur)
        return null
      } catch (le: any) {
        if (le?.code !== "ENOENT") return null
      }
      const parent = dirname(cur)
      if (parent === cur) return null
      tail.push(basename(cur))
      cur = parent
    }
  }
  return null
}

function canonicalFilePath(cwd: string, raw: string): string | null {
  const abs = resolve(cwd, raw)
  const base = basename(abs)
  if (!base) return null
  let parent = dirname(abs)
  const tail: string[] = []
  for (let i = 0; i < 64; i++) {
    try {
      const rp = realpathSync(parent)
      const fullParent = tail.length ? join(rp, ...tail.reverse()) : rp
      return join(fullParent, base)
    } catch (e: any) {
      if (e?.code !== "ENOENT") return null
      try {
        lstatSync(parent)
        return null
      } catch (le: any) {
        if (le?.code !== "ENOENT") return null
      }
      const up = dirname(parent)
      if (up === parent) return null
      tail.push(basename(parent))
      parent = up
    }
  }
  return null
}

export function categoryFor(ev: Env["ev"], ruleId: string): OverrideCategory | null {
  if (ev.toolName === "shell") {
    if (ruleId === "push-gate") return "push"
    if (ruleId === "long-wait") return "sleep"
    if (ruleId === "poll-loop") return "poll"
    return null
  }
  if (ev.toolName === "edit" || ev.toolName === "write") {
    if (ruleId === "main-checkout-write" || ruleId === "new-surface") return "edit"
    return null
  }
  if (ev.toolName === "subagent" && ruleId === "round-cap") return "roundcap"
  return null
}

export function bindingFor(ev: Env["ev"]): Binding | null {
  if (ev.inferredCwd || !ev.cwd || !isAbsolute(ev.cwd)) return null
  if (ev.tool !== "claude" && ev.tool !== "opencode") return null
  if (!ev.session.trim() || !ev.toolName) return null
  if (!ev.rawInput || !plainObject(ev.rawInput) || typeof ev.rawTool !== "string" || !ev.rawTool) return null
  const input = plainObject(ev.input) ? ev.input : {}
  const cwdRaw = ev.toolName === "shell" && typeof input.cwd === "string" && input.cwd ? input.cwd : ev.cwd
  if (!cwdRaw) return null
  const hostCwd = realDir(ev.cwd)
  const real_cwd = realDir(resolve(ev.cwd, cwdRaw))
  if (!hostCwd || !real_cwd) return null
  return {
    host: ev.tool,
    tool: ev.toolName,
    raw_tool: ev.rawTool,
    args_sha: hashJson(ev.rawInput),
    host_cwd_sha: sha256Hex(hostCwd),
    cwd_sha: hashJson([hostCwd, real_cwd]),
    real_cwd,
  }
}

function validRemote(url: string): boolean {
  if (!url || url.length > 400 || /\s/.test(url) || url.includes("@") || hasSecretLike(url)) return false
  if (url.startsWith("/")) return pathSafe(url, 400)
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (!["http:", "https:", "file:", "git:", "ssh:"].includes(u.protocol)) return false
  if (u.username || u.password || u.search || u.hash) return false
  if (u.protocol !== "file:" && !u.hostname) return false
  if (u.protocol === "file:" && u.hostname && u.hostname !== "localhost") return false
  return true
}

function gitLines(out: string): string[] {
  return out.split("\n")
}

function localPathOfRemote(url: string): string | null {
  if (url.startsWith("/")) return url
  if (url.startsWith("file://")) {
    try {
      return fileURLToPath(url)
    } catch {
      return null
    }
  }
  return null
}

// Bind a local remote by its resolved target identity, not just its configured text, so a symlink retarget drifts.
function remoteIdentity(url: string, cwd: string): Record<string, unknown> | null {
  const local = localPathOfRemote(url)
  if (local === null) return { kind: "url", url }
  const abs = isAbsolute(local) ? local : resolve(cwd, local)
  try {
    const real = realpathSync(abs)
    const st = statSync(real)
    if (!st.isFile() && !st.isDirectory()) return null
    return {
      kind: "local",
      url,
      real,
      type: st.isDirectory() ? "dir" : "file",
      dev: String(st.dev),
      ino: String(st.ino),
    }
  } catch {
    return null
  }
}

function resolveGitRemote(dir: string, token: string): Record<string, unknown> | null {
  if (!token || token.startsWith("-") || hasSecretLike(token)) return null
  let url: string | null = null
  if (!token.includes("://") && !token.startsWith("/")) {
    const r = git(["remote", "get-url", "--all", token], dir)
    if (r.ok) {
      const lines = gitLines(r.out)
      if (lines.length !== 1) return null
      url = lines[0]!
    }
  }
  if (url === null) {
    if (!validRemote(token)) return null
    url = token
  }
  if (!validRemote(url)) return null
  const identity = remoteIdentity(url, dir)
  if (!identity) return null
  return { token, url, identity }
}

function followedFileIdentity(cwd: string, raw: string, allowDirectory = false): Record<string, unknown> | null {
  if (!pathSafe(raw) || raw.split("/").includes("..")) return null
  const abs = isAbsolute(raw) ? raw : resolve(cwd, raw)
  try {
    const real = realpathSync(abs)
    const st = statSync(real)
    if (!pathSafe(real) || (st.isDirectory() && !allowDirectory)) return null
    return { path: raw, abs, real, type: st.isFile() ? "file" : "other", dev: String(st.dev), ino: String(st.ino) }
  } catch {
    return null
  }
}

// Strict single concrete command: literal tokens only, no shell operators, quotes, variables, globs,
// @ (URL userinfo / scp-style remote) or = (key assignments).
function simpleTokens(command: string): string[] | null {
  if (command !== command.trim() || !command) return null
  if (!/^[A-Za-z0-9_./:%+,= -]+$/.test(command)) return null
  if (hasSecretLike(command)) return null
  const parts = command.split(/ +/)
  if (!parts.length || parts.length > 12) return null
  if (!/^[A-Za-z0-9_./-]+$/.test(parts[0]!)) return null
  // An = may only be an option value (--watch=true), never an environment or key assignment.
  if (parts.some((t) => t.includes("=") && !t.startsWith("-"))) return null
  return parts
}

const SLEEP_UNIT: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 }

function sleepTotal(tokens: string[]): number | null {
  if (!tokens.length || basename(tokens[0]!) !== "sleep" || tokens.length < 2) return null
  let total = 0
  for (const a of tokens.slice(1)) {
    const m = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(a)
    if (!m) return null
    total += Number(m[1]) * SLEEP_UNIT[m[2]!.toLowerCase()]!
  }
  return Number.isFinite(total) && total > 0 ? total : null
}

function pushSettingOff(dir: string, key: string): boolean {
  // Git also treats a valueless key and nonzero integers as true. Only a known false is safe.
  const r = git(["config", "--bool", "--default", "false", "--get", key], dir)
  return r.ok && r.out === "false"
}

// A ref and URL alone do not identify what Git will execute. Reject custom
// receivers, transport programs and push hooks. Recheck the entire effective
// configuration without displaying or storing any of its values.
function pushConfigIdentity(dir: string): string | null {
  const config = git(["config", "--null", "--list"], dir)
  if (!config.ok) return null
  for (const entry of config.out.split("\0")) {
    const key = entry.split("\n", 1)[0]!
    if (/^(?:remote\.origin\.(?:receivepack|vcs|proxy)|core\.sshcommand|url\.|http\.(?:.*\.)?proxy$)/i.test(key))
      return null
  }
  const env = Object.entries(process.env).filter(([key]) => key.startsWith("GIT_"))
  if (env.some(([key]) => /^(?:GIT_SSH(?:_COMMAND)?|GIT_PROXY_COMMAND|GIT_EXEC_PATH|GIT_NAMESPACE)$/.test(key)))
    return null
  const hook = git(["rev-parse", "--git-path", "hooks/pre-push"], dir)
  if (!hook.ok || !hook.out || hasControl(hook.out)) return null
  try {
    lstatSync(resolve(dir, hook.out))
    return null
  } catch (e: any) {
    if (e?.code !== "ENOENT") return null
  }
  return hashJson([config.out, Object.fromEntries(env), hook.out])
}

function pushTarget(db: Database, ev: Env["ev"], binding: Binding): TargetInfo | null {
  const input = plainObject(ev.input) ? ev.input : {}
  const command = typeof input.command === "string" ? input.command : ""
  const tokens = simpleTokens(command)
  if (!tokens || tokens.length !== 4) return null
  if (basename(tokens[0]!) !== "git" || tokens[1] !== "push" || tokens[2] !== "origin") return null
  const m = /^([0-9a-fA-F]{40}|HEAD):(?:refs\/heads\/)?(main|master)$/.exec(tokens[3]!)
  if (!m) return null
  const dir = binding.real_cwd
  const exe = executableFor(tokens[0]!, dir, ["git"])
  if (!exe) return null
  const config_sha = pushConfigIdentity(dir)
  if (!config_sha) return null
  // One actual push URL, one configured URL, no mirror, rewrite, follow-tag, submodule or extra-push rules.
  const urls = git(["config", "--get-all", "remote.origin.url"], dir)
  if (!urls.ok || gitLines(urls.out).length !== 1 || !urls.out.trim()) return null
  const pushUrls = git(["config", "--get-all", "remote.origin.pushurl"], dir)
  if (pushUrls.ok && (gitLines(pushUrls.out).length !== 1 || !pushUrls.out.trim())) return null
  const resolved = git(["remote", "get-url", "--push", "--all", "origin"], dir)
  if (!resolved.ok) return null
  const pushList = gitLines(resolved.out)
  if (pushList.length !== 1) return null
  const remote = pushList[0]!
  if (!validRemote(remote)) return null
  const remote_identity = remoteIdentity(remote, dir)
  if (!remote_identity) return null
  for (const key of ["push.followTags", "remote.origin.mirror", "submodule.recurse", "push.recurseSubmodules"]) {
    if (!pushSettingOff(dir, key)) return null
  }
  const extraPush = git(["config", "--get-all", "remote.origin.push"], dir)
  if (extraPush.ok) return null
  const pushOptions = git(["config", "--get-all", "push.pushOption"], dir)
  if (pushOptions.ok) return null
  const src = m[1]!
  let sha: string
  if (src.toUpperCase() === "HEAD") {
    const r = git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], dir)
    if (!r.ok || !HEX40.test(r.out)) return null
    sha = r.out
  } else {
    sha = src.toLowerCase()
    const r = git(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], dir)
    if (!r.ok || r.out !== sha) return null
  }
  const dest = m[2]!.toLowerCase()
  const trackR = git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${dest}^{commit}`], dir)
  const tracking = trackR.ok && HEX40.test(trackR.out) ? trackR.out : null
  const bundle = bundleFor(db, sha, { preferGreen: true })
  const proof_id = bundle?.id ?? null
  if (proof_id !== null && !ULID_RE.test(proof_id)) return null
  const proof_verdict = bundle?.verdict ?? null
  const reasonRaw = bundle?.verified?.reason ?? null
  let proof_reason: string | null = null
  if (reasonRaw !== null) {
    if (typeof reasonRaw !== "string" || !inlineSafe(reasonRaw, MAX_REASON_CHARS)) return null
    proof_reason = reasonRaw
  }
  const proof_reason_sha = proof_reason !== null ? sha256Hex(proof_reason) : null
  const state = {
    rule: "push-gate",
    config_sha,
    sha,
    dest,
    remote,
    remote_identity,
    tracking,
    proof_id,
    proof_verdict,
    proof_reason_sha,
    cwd: dir,
    exe,
  }
  const proofText = bundle
    ? `proof bundle ${proof_id}, verdict ${proof_verdict}${proof_reason ? `, reason ${JSON.stringify(proof_reason)}` : ""}`
    : "no proof bundle"
  const risk = `This pushes commit ${sha} directly to ${remote} refs/heads/${dest} despite the push gate; the harness sees ${proofText}. The push runs once if approved.`
  const remoteReal =
    remote_identity.kind === "local" && typeof remote_identity.real === "string" && remote_identity.real !== remote
      ? ` (local ${remote_identity.real})`
      : ""
  const target = `cwd ${dir}, git ${exe.resolved}, remote ${remote}${remoteReal}, branch refs/heads/${dest}, commit ${sha}, tracking refs/remotes/origin/${dest} at ${tracking ?? "unknown"}, ${proofText}`
  return {
    action: command,
    target,
    risk,
    state,
    state_sha: hashJson(state),
    safe: { sha, remote, dest, tracking, proof_id, proof_verdict, proof_reason, proof_reason_sha },
  }
}

const GH_VALUE_FLAGS = new Set([
  "-R",
  "--repo",
  "-w",
  "--workflow",
  "-b",
  "--branch",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--json",
  "-L",
  "--limit",
  "-i",
  "--interval",
  "-u",
  "--user",
  "-e",
  "--event",
  "-s",
  "--status",
  "-j",
  "--job",
  "--attempt",
  "-c",
  "--commit",
  "--created",
  "-S",
  "--search",
  "-a",
  "--assignee",
  "-A",
  "--author",
  "-B",
  "--base",
  "-H",
  "--head",
  "-l",
  "--label",
  "-m",
  "--milestone",
  "--hostname",
])
const GH_BOOL_FLAGS = new Set(["--watch", "--log", "--log-failed", "--watch=true", "--log=true", "--log-failed=true"])
const GH_API_WRITE_FLAGS = new Set(["-X", "--method", "-f", "-F", "--field", "--raw-field", "--input"])

function parseGhRead(
  tokens: string[],
): { pos: string[]; repoExplicit: boolean; apiWrite: boolean; watch: boolean } | null {
  if (!tokens.length || basename(tokens[0]!) !== "gh" || tokens.length < 2 || tokens.length > 10) return null
  const pos: string[] = []
  let repoExplicit = false
  let apiWrite = false
  let watch = false
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!
    if (!t.startsWith("-")) {
      pos.push(t)
      continue
    }
    if (t.includes("=")) {
      const name = t.slice(0, t.indexOf("="))
      const val = t.slice(t.indexOf("=") + 1)
      if (name === "--repo" || name === "-R") repoExplicit = true
      if (GH_API_WRITE_FLAGS.has(name)) apiWrite = true
      if (name === "--watch" && val === "true") watch = true
      if (GH_VALUE_FLAGS.has(name) || GH_BOOL_FLAGS.has(t) || name === "--watch") continue
      return null
    }
    if (GH_API_WRITE_FLAGS.has(t)) {
      apiWrite = true
      if (tokens[i + 1] === undefined) return null
      i++
      continue
    }
    if (GH_VALUE_FLAGS.has(t)) {
      const v = tokens[i + 1]
      if (v === undefined || v.startsWith("-")) return null
      if (t === "-R" || t === "--repo") repoExplicit = true
      i++
      continue
    }
    if (t === "--watch") {
      watch = true
      continue
    }
    if (GH_BOOL_FLAGS.has(t)) continue
    return null
  }
  return { pos, repoExplicit, apiWrite, watch }
}

// A number alone is not a target. Do not infer a repository from a mutable checkout or CLI login.
function ghScope(tokens: string[]): string | null {
  if ((process.env.GH_HOST || "github.com") !== "github.com") return null
  const repos: string[] = []
  for (const [i, t] of tokens.entries()) {
    if (t === "-R" || t === "--repo") repos.push(tokens[i + 1] ?? "")
    if (/^(?:-R|--repo)=/.test(t)) repos.push(t.slice(t.indexOf("=") + 1))
    if (/^--hostname(?:=|$)/.test(t)) return null
  }
  if (repos.length > 1 || (process.env.GH_REPO && repos.length && process.env.GH_REPO !== repos[0])) return null
  const repo = repos[0] ?? process.env.GH_REPO
  if (!repo || !/^[\w-]+\/[\w.-]+$/.test(repo) || hasSecretLike(repo)) return null
  return `github.com/${repo}`
}

function ghReadTokens(tokens: string[]): boolean {
  const p = parseGhRead(tokens)
  if (!p || p.apiWrite || !ghScope(tokens)) return false
  const [a, b, c] = p.pos
  if (a === "pr" && (b === "checks" || b === "view")) return p.pos.length === 3 && /^\d+$/.test(c ?? "")
  if (a === "run" && (b === "view" || b === "watch")) return p.pos.length === 3 && /^\d+$/.test(c ?? "")
  if (a === "run" && b === "list") return p.repoExplicit && p.pos.length === 2
  return false
}

const KUBECTL_READ_VERBS = new Set(["get", "describe", "logs", "top", "wait"])
const KUBECTL_VALUE_FLAGS = new Set([
  "-n",
  "--namespace",
  "-o",
  "--output",
  "-l",
  "--selector",
  "--context",
  "--kubeconfig",
  "-c",
  "--container",
  "--field-selector",
  "--sort-by",
  "-L",
  "--label-columns",
  "--request-timeout",
  "--chunk-size",
  "-f",
  "--filename",
  "--tail",
  "--since",
  "--since-time",
  "--template",
  "--as",
  "--as-group",
  "--cluster",
  "--user",
  "--server",
])
const KUBECTL_BOOL_FLAGS = new Set([
  "--watch",
  "--watch-only",
  "-w",
  "--watch=true",
  "--watch-only=true",
  "--all-namespaces",
  "-A",
  "--no-headers",
  "--show-kind",
  "--show-labels",
  "--ignore-not-found",
  "--previous",
  "-p",
  "--timestamps",
])

function kubectlReadTokens(tokens: string[]): boolean {
  if (!tokens.length || basename(tokens[0]!) !== "kubectl" || tokens.length < 3) return false
  // A context name alone can resolve to a different cluster or namespace on retry.
  if (!tokens.some((t) => t === "--server" || t.startsWith("--server="))) return false
  if (!tokens.some((t) => /^(?:-n|--namespace)(?:=|$)|^(?:-A|--all-namespaces)$/.test(t))) return false
  const pos: string[] = []
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t === "--") return false
    if (t.startsWith("-")) {
      if (t.includes("=")) {
        const name = t.slice(0, t.indexOf("="))
        const val = t.slice(t.indexOf("=") + 1)
        if (KUBECTL_VALUE_FLAGS.has(name)) {
          if (!val || hasSecretLike(val)) return false
          continue
        }
        if (KUBECTL_BOOL_FLAGS.has(name) && (val === "true" || val === "false")) continue
        return false
      }
      if (KUBECTL_VALUE_FLAGS.has(t)) {
        const v = tokens[i + 1]
        if (v === undefined || v.startsWith("-") || hasSecretLike(v)) return false
        i++
        continue
      }
      if (KUBECTL_BOOL_FLAGS.has(t)) continue
      return false
    }
    pos.push(t)
  }
  if (!pos.length || !KUBECTL_READ_VERBS.has(pos[0]!)) return false
  return pos.length >= 2
}

function kubectlWatchFlag(tokens: string[]): boolean {
  return tokens.some(
    (t) =>
      t === "--watch" ||
      t === "--watch-only" ||
      t === "--watch=true" ||
      t === "--watch-only=true" ||
      /^-[A-Za-z]*w[A-Za-z]*$/.test(t),
  )
}

function tailWatchPath(tokens: string[], requireFollow: boolean): string | null {
  if (!tokens.length || basename(tokens[0]!) !== "tail") return null
  let follow = false
  const files: string[] = []
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t === "-f" || t === "-F" || t === "--follow" || t === "--follow=name" || t === "--follow=descriptor") {
      follow = true
      continue
    }
    if (t === "-n" || t === "--lines" || t === "-c" || t === "--bytes") {
      const v = tokens[++i]
      if (!v || !/^\d+$/.test(v)) return null
      continue
    }
    if (/^-n?\d+$/.test(t) || /^-[nc]\d+$/.test(t) || /^--(?:lines|bytes)=\d+$/.test(t)) continue
    if (t.startsWith("-")) return null
    files.push(t)
  }
  if (requireFollow && !follow) return null
  if (!requireFollow && follow) return null
  if (files.length !== 1) return null
  return files[0]!
}

function gitReadTokens(tokens: string[]): boolean {
  if (!tokens.length || basename(tokens[0]!) !== "git" || tokens.length < 3) return false
  const sub = tokens[1]!
  if (!["status", "diff", "log", "show", "rev-parse", "ls-files", "describe", "ls-tree", "cat-file"].includes(sub))
    return false
  const rest = tokens.slice(2)
  if (rest.some((t) => t.startsWith("-"))) return false
  return rest.length >= 1
}

function pathReadTokens(tokens: string[], base: "ls" | "cat"): boolean {
  if (!tokens.length || basename(tokens[0]!) !== base) return false
  let explicit = false
  for (const t of tokens.slice(1)) {
    if (t.startsWith("-")) {
      if (!/^--?[A-Za-z0-9][A-Za-z0-9=-]*$/.test(t) || (t.includes("=") && !t.startsWith("--"))) return false
      continue
    }
    explicit = true
  }
  return explicit
}

const WATCH_WRAPPERS = new Set([
  "bash",
  "sh",
  "zsh",
  "dash",
  "ksh",
  "env",
  "xargs",
  "command",
  "builtin",
  "nohup",
  "time",
  "timeout",
  "exec",
  "su",
  "sudo",
  "script",
  "eval",
  "watch",
  "ssh",
  "python",
  "python3",
  "node",
  "bun",
  "ruby",
  "perl",
  "php",
  "awk",
  "sed",
  "find",
])

function isConcreteReadTokens(tokens: string[]): boolean {
  if (!tokens.length) return false
  const base = basename(tokens[0]!)
  if (WATCH_WRAPPERS.has(base)) return false
  if (base === "gh") return ghReadTokens(tokens)
  if (base === "kubectl") return kubectlReadTokens(tokens)
  if (base === "tail") return tailWatchPath(tokens, false) !== null
  if (base === "git") return gitReadTokens(tokens)
  if (base === "curl") return isSimpleCurlPoll(tokens)
  if (base === "ls" || base === "cat") return pathReadTokens(tokens, base)
  return false
}

function watchReadTokens(tokens: string[]): string[] | null {
  if (!tokens.length || basename(tokens[0]!) !== "watch") return null
  let i = 1
  while (i < tokens.length && tokens[i]!.startsWith("-")) {
    const t = tokens[i]!
    if (t === "-n" || t === "--interval") {
      const v = tokens[i + 1]
      if (!v || !/^\d+(?:\.\d+)?s?$/.test(v)) return null
      i += 2
      continue
    }
    if (/^(?:-n\d+(?:\.\d+)?s?|--interval=\d+(?:\.\d+)?s?)$/.test(t)) {
      i++
      continue
    }
    return null
  }
  const inner = tokens.slice(i)
  if (!inner.length || !isConcreteReadTokens(inner)) return null
  return inner
}

function isSimpleGhPoll(tokens: string[]): boolean {
  return ghReadTokens(tokens)
}

function isSimpleCurlPoll(tokens: string[]): boolean {
  if (tokens.length < 2 || tokens.length > 8) return false
  let url = false
  for (const t of tokens.slice(1)) {
    if (t.startsWith("-")) {
      if (!/^(?:-[sSfLiI]+|--(?:silent|show-error|fail|location|include|head))$/.test(t)) return false
      continue
    }
    if (
      !/^(?:https?:\/\/[A-Za-z0-9._~:/%-]+|(?:localhost|127(?:\.\d{1,3}){3})(?::\d+)?(?:\/[A-Za-z0-9._~:/%-]*)?)$/.test(
        t,
      )
    )
      return false
    url = true
  }
  return url
}

function gitFetchRemote(tokens: string[]): string | null {
  if (!tokens.length || basename(tokens[0]!) !== "git") return null
  if (tokens[1] !== "fetch" || tokens.length < 3 || tokens.length > 4) return null
  const rest = tokens.slice(2)
  if (rest.some((t) => t.startsWith("-"))) return null
  return rest[0]!
}

function isWatcherTokens(tokens: string[]): boolean {
  const base = basename(tokens[0]!)
  if (base === "watch") return watchReadTokens(tokens) !== null
  if (base === "gh") {
    if (!ghReadTokens(tokens)) return false
    return (
      (tokens[1] === "run" && tokens[2] === "watch") ||
      (tokens[1] === "pr" && tokens[2] === "checks" && (tokens.includes("--watch") || tokens.includes("--watch=true")))
    )
  }
  if (base === "kubectl") return kubectlReadTokens(tokens) && kubectlWatchFlag(tokens)
  if (base === "tail") return tailWatchPath(tokens, true) !== null
  return false
}

function isPollTokens(tokens: string[]): boolean {
  if (!tokens.length) return false
  const base = basename(tokens[0]!)
  if (base === "sleep") return sleepTotal(tokens) !== null
  if (base === "git") return gitFetchRemote(tokens) !== null
  if (base === "gh") return isSimpleGhPoll(tokens)
  if (base === "curl") return isSimpleCurlPoll(tokens)
  if (base === "watch") return watchReadTokens(tokens) !== null
  return false
}

function shellTarget(ev: Env["ev"], binding: Binding, ruleId: string): TargetInfo | null {
  const input = plainObject(ev.input) ? ev.input : {}
  const command = typeof input.command === "string" ? input.command : ""
  const tokens = simpleTokens(command)
  if (!tokens) return null
  if (!pathSafe(binding.real_cwd)) return null
  const base = basename(tokens[0]!)
  const inner = base === "watch" ? watchReadTokens(tokens) : tokens
  if (!inner) return null
  const innerName = basename(inner[0]!)
  const repo = innerName === "gh" ? ghScope(inner) : null
  if (innerName === "gh" && !repo) return null
  let scope = repo ? `, repository ${repo}` : ""
  const nested = base === "watch" ? executableFor(inner[0]!, binding.real_cwd, [innerName]) : null
  if (base === "watch" && !nested) return null
  const paths: Record<string, unknown>[] = []
  if (nested) {
    scope += `, watches with ${nested.resolved}`
    if (innerName === "ls" || innerName === "cat" || innerName === "tail") {
      const files =
        innerName === "tail" ? [tailWatchPath(inner, false)] : inner.slice(1).filter((t) => !t.startsWith("-"))
      for (const file of files) {
        const identity = file && followedFileIdentity(binding.real_cwd, file, innerName === "ls")
        if (!identity) return null
        scope += `, path ${identity.real}`
        paths.push(identity)
      }
    }
  }
  if (ruleId === "long-wait") {
    const exe = executableFor(tokens[0]!, binding.real_cwd, ["sleep", "watch", "gh", "kubectl", "tail"])
    if (!exe) return null
    let risk: string
    let followed: Record<string, unknown> | null = null
    if (base === "sleep") {
      const sec = sleepTotal(tokens)
      if (sec === null || sec <= 60) return null
      risk =
        "This blocks foreground work in this session for more than 60 seconds on this Mac instead of running in the background or proving a faster way."
    } else {
      if (!isWatcherTokens(tokens)) return null
      if (base === "tail") {
        const path = tailWatchPath(tokens, true)
        if (!path) return null
        followed = followedFileIdentity(binding.real_cwd, path)
        if (!followed) return null
      }
      risk =
        "This watch or follow blocks foreground work in this session instead of proving a faster check or handing the wait to the babysitter."
    }
    const state: Record<string, unknown> = {
      rule: "long-wait",
      real_cwd: binding.real_cwd,
      command,
      exe,
      repo,
      nested,
      paths,
    }
    if (followed) state.follow_file = followed
    const followText = followed ? `, follows ${String(followed.real)}` : ""
    return {
      action: command,
      target: `cwd ${binding.real_cwd}, executable ${exe.resolved}, single literal command (${base})${scope}${followText}`,
      risk,
      state,
      state_sha: hashJson(state),
      safe: {
        real_cwd: binding.real_cwd,
        executable: exe.resolved,
        ...(followed ? { follow_path: String(followed.real) } : {}),
      },
    }
  }
  if (ruleId === "poll-loop") {
    if (!["sleep", "gh", "git", "curl", "watch"].includes(base)) return null
    if (!isPollTokens(tokens)) return null
    const exe = executableFor(tokens[0]!, binding.real_cwd, ["sleep", "gh", "git", "curl", "watch"])
    if (!exe) return null
    let fetchRemote: Record<string, unknown> | null = null
    if (base === "git") {
      const token = gitFetchRemote(tokens)
      if (!token) return null
      fetchRemote = resolveGitRemote(binding.real_cwd, token)
      if (!fetchRemote) return null
    }
    const risk = "This repeats a poll instead of checking back once with a short targeted read."
    const state: Record<string, unknown> = {
      rule: "poll-loop",
      real_cwd: binding.real_cwd,
      command,
      exe,
      repo,
      nested,
      paths,
    }
    if (fetchRemote) state.fetch_remote = fetchRemote
    let remoteText = ""
    if (fetchRemote) {
      const id = fetchRemote.identity as Record<string, unknown>
      const real =
        id.kind === "local" && typeof id.real === "string" && id.real !== fetchRemote.url ? ` (local ${id.real})` : ""
      remoteText = `, fetch remote ${String(fetchRemote.url)}${real}`
    }
    return {
      action: command,
      target: `cwd ${binding.real_cwd}, executable ${exe.resolved}, single literal command (${base})${scope}${remoteText}`,
      risk,
      state,
      state_sha: hashJson(state),
      safe: {
        real_cwd: binding.real_cwd,
        executable: exe.resolved,
        ...(fetchRemote ? { fetch_remote: String(fetchRemote.url) } : {}),
      },
    }
  }
  return null
}

function editArgs(ev: Env["ev"]): {
  rawPath: string
  oldString: string | null
  newString: string | null
  replaceAll: boolean | undefined
  writeContent: string | null
} | null {
  const raw = ev.rawInput
  if (!raw || !plainObject(raw)) return null
  const keys = Object.keys(raw)
  if (ev.toolName === "write") {
    const pathKey = ["file_path", "filePath", "path"].find((k) => k in raw)
    if (!pathKey || !keys.every((k) => k === pathKey || k === "content")) return null
    if (typeof raw[pathKey] !== "string" || typeof raw.content !== "string") return null
    return { rawPath: raw[pathKey], oldString: null, newString: null, replaceAll: undefined, writeContent: raw.content }
  }
  const pathKey = ["file_path", "filePath", "path"].find((k) => k in raw)
  const oldKey = ["old_string", "oldString"].find((k) => k in raw)
  const newKey = ["new_string", "newString"].find((k) => k in raw)
  const repKey = ["replace_all", "replaceAll"].find((k) => k in raw)
  if (!pathKey || !oldKey || !newKey) return null
  const allowed = new Set([pathKey, oldKey, newKey, ...(repKey ? [repKey] : [])])
  if (!keys.every((k) => allowed.has(k))) return null
  if (typeof raw[pathKey] !== "string" || typeof raw[oldKey] !== "string" || typeof raw[newKey] !== "string")
    return null
  if (repKey && typeof raw[repKey] !== "boolean") return null
  return {
    rawPath: raw[pathKey],
    oldString: raw[oldKey],
    newString: raw[newKey],
    replaceAll: repKey ? (raw[repKey] as boolean) : undefined,
    writeContent: null,
  }
}

function surfaceFor(realPath: string, cwd: string): string | null {
  const top = git(["rev-parse", "--show-toplevel"], cwd)
  if (!top.ok || !top.out) return null
  let root: string
  try {
    root = realpathSync(top.out)
  } catch {
    root = top.out
  }
  const rel = relative(root, realPath).split(sep).join("/")
  if (!rel || rel.startsWith("..") || rel.startsWith("/")) return null
  const m = /^((?:services|apps|terraform|infra|\.sre\/tf)\/[^/]+)\//.exec(rel)
  return m?.[1] ?? null
}

function editTarget(ev: Env["ev"], binding: Binding, ruleId: string): TargetInfo | null {
  const args = editArgs(ev)
  if (!args) return null
  const { rawPath } = args
  if (rawPath.includes("\0") || /(^|[\\/])\.\.([\\/]|$)/.test(rawPath)) return null
  if (!pathSafe(rawPath) || !pathSafe(binding.real_cwd)) return null
  const absResolved = canonicalFilePath(binding.real_cwd, rawPath)
  if (!absResolved) return null
  const realPath = resolveFilePath(binding.real_cwd, rawPath)
  if (!realPath || realPath !== absResolved) return null
  if (!pathSafe(realPath, 700)) return null
  let oldJson: string | null = null
  let newJson: string | null = null
  let contentJson: string | null = null
  if (ev.toolName === "write") {
    contentJson = jsonSafe(args.writeContent ?? "", MAX_QUESTION_CHARS)
    if (contentJson === null) return null
  } else {
    oldJson = jsonSafe(args.oldString ?? "", MAX_QUESTION_CHARS)
    newJson = jsonSafe(args.newString ?? "", MAX_QUESTION_CHARS)
    if (oldJson === null || newJson === null) return null
  }
  let current_sha: string | null = null
  let exists = false
  try {
    const st = statSync(realPath)
    if (!st.isFile() || st.size > 10_000_000) return null
    exists = true
    current_sha = createHash("sha256").update(readFileSync(realPath)).digest("hex")
  } catch (e: any) {
    if (e?.code !== "ENOENT") return null
  }
  let surface: string | null = null
  if (ruleId === "new-surface") {
    surface = surfaceFor(realPath, binding.real_cwd)
    if (!surface || !pathSafe(surface)) return null
  }
  const state: Record<string, unknown> = { rule: ruleId, real_path: realPath, current_sha, exists }
  if (surface) state.surface = surface
  const toolLabel = ev.rawTool || ev.toolName || "edit"
  let action: string
  if (ev.toolName === "write") {
    action = `${toolLabel} ${JSON.stringify(rawPath)} (real path ${JSON.stringify(realPath)})\nContent (exact JSON): ${contentJson}`
  } else {
    action = `${toolLabel} ${JSON.stringify(rawPath)} (real path ${JSON.stringify(realPath)})\nold_string (exact JSON): ${oldJson}\nnew_string (exact JSON): ${newJson}\nreplace_all: ${args.replaceAll === undefined ? "not set" : args.replaceAll ? "true" : "false"}`
  }
  const target =
    ruleId === "new-surface"
      ? `new surface ${surface}, file ${JSON.stringify(realPath)}, cwd ${binding.real_cwd}; current file ${exists ? `sha256 ${current_sha}` : "does not exist"}`
      : `main checkout file ${JSON.stringify(realPath)}, cwd ${binding.real_cwd}; current file ${exists ? `sha256 ${current_sha}` : "does not exist"}`
  const risk =
    ruleId === "new-surface"
      ? `This creates the brand-new top-level surface ${surface} without asking Alex first through the question tool; one approval covers only this exact file write.`
      : `This writes directly to the main checkout at ${realPath} instead of an isolated worktree; other sessions may see the change immediately.`
  return {
    action,
    target,
    risk,
    state,
    state_sha: hashJson(state),
    safe: { real_path: realPath, current_sha, exists, ...(surface ? { surface } : {}) },
  }
}

function roundCapTarget(db: Database, ev: Env["ev"], binding: Binding): TargetInfo | null {
  const input = plainObject(ev.input) ? ev.input : {}
  const raw = ev.rawInput && plainObject(ev.rawInput) ? ev.rawInput : null
  if (!raw) return null
  const targetSession = typeof input.sessionID === "string" ? input.sessionID.trim() : ""
  if (!targetSession || raw.sessionID !== targetSession) return null
  if (!/^[A-Za-z0-9_.:-]{1,160}$/.test(targetSession) || hasSecretLike(targetSession)) return null
  const rows = db
    .query(
      `select b.id as id, b.verdict as verdict, b.head_sha as head_sha from bundles b
       where b.verdict in ('red', 'partial')
         and (b.worker_id in (select id from workers where worker_session_id = ?) or b.session_id = ?)
       order by b.id`,
    )
    .all(targetSession, targetSession) as { id: string; verdict: string; head_sha: string | null }[]
  if (rows.length < ROUND_CAP) return null
  const worker = q1<{ id: string }>(
    db,
    "select id from workers where worker_session_id = ? order by id desc limit 1",
    targetSession,
  )
  const rowsSafe = rows.every(
    (r) =>
      typeof r.id === "string" &&
      ULID_RE.test(r.id) &&
      (r.verdict === "red" || r.verdict === "partial") &&
      (r.head_sha === null || (typeof r.head_sha === "string" && (r.head_sha === "" || HEX40.test(r.head_sha)))),
  )
  if (!rowsSafe) return null
  const argsText = JSON.stringify(stable(raw))
  if (
    argsText.length > MAX_QUESTION_CHARS ||
    hasSecretLike(argsText) ||
    Object.values(raw).some((v) => typeof v === "string" && hasSecretLike(v))
  )
    return null
  const failed = rows.map((r) => ({ id: r.id, verdict: r.verdict, head_sha: r.head_sha }))
  const state = {
    rule: "round-cap",
    worker_session_id: targetSession,
    worker_id: worker?.id ?? null,
    failed_rounds: rows.length,
    failed,
    cwd: binding.real_cwd,
  }
  const toolLabel = ev.rawTool || ev.toolName || "subagent"
  const list = rows.map((r) => `${r.id}:${r.verdict}:${r.head_sha ?? "none"}`).join(", ")
  const action = `${toolLabel} follow-up to worker session ${targetSession}\nArguments (exact JSON): ${argsText}`
  const target = `worker session ${targetSession}, cwd ${binding.real_cwd}, failed rounds ${rows.length}; ${list}`
  const risk = `This sends another follow-up to worker ${targetSession} after ${rows.length} failed verify rounds instead of stopping and handing the failure to Alex; the worker may repeat the same repair loop.`
  return {
    action,
    target,
    risk,
    state,
    state_sha: hashJson(state),
    safe: { worker_session_id: targetSession, worker_id: worker?.id ?? null, failed_rounds: rows.length },
  }
}

export function computeTarget(
  db: Database,
  ev: Env["ev"],
  category: OverrideCategory,
  binding: Binding,
  ruleId: string,
): TargetInfo | null {
  if (category === "push") return pushTarget(db, ev, binding)
  if (category === "sleep" || category === "poll") return shellTarget(ev, binding, ruleId)
  if (category === "edit") return editTarget(ev, binding, ruleId)
  if (category === "roundcap") return roundCapTarget(db, ev, binding)
  return null
}
