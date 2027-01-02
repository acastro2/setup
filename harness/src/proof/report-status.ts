import type { Database } from "bun:sqlite"
import { nonRoot } from "../policies/root.ts"
import { parse } from "../shell/parse.ts"
import { recompute, type Verified } from "./bundle.ts"

const contexts = new Map([
  ["mise run check", "local/check"],
  ["mise run test", "local/test"],
  ["./mise-tasks/check lang-check", "local/lang-check"],
])

// Red bundles can contain only trivial commands: verify checks failures before triviality.
function substantive(command: string) {
  return parse(command).commands.some(
    ([prog]) => !["true", "false", ":", "exit", "echo", "printf", "cd"].includes(prog),
  )
}

export function recordedStatuses(db: Database, sha: string, repo: string) {
  const rows = db
    .query(
      `select b.id, b.session_id, b.did_json, b.verified_json from bundles b
       join sessions s on s.id = b.session_id
       where b.head_sha = ? and b.worker_id is null order by b.journal_seq desc limit 501`,
    )
    .all(sha) as { id: string; session_id: string; did_json: string; verified_json: string }[]
  // Never truncate an older unresolved failure into a success.
  if (rows.length > 500) throw new Error("Too many local results for this commit.")
  const seen = new Set<string>()
  const latest = new Map<string, number>()
  const statuses = []
  for (const row of rows) {
    if (!row.session_id || nonRoot(db, { session: row.session_id })) continue
    if (!recompute(db, row.id)) throw new Error("Cannot confirm the recorded proof.")
    const did = JSON.parse(row.did_json)
    const proof: Verified = JSON.parse(row.verified_json)
    if (did.head_sha !== sha || did.snapshot || did.no_git || proof.clean !== true || proof.reason) continue
    if (proof.verdict !== "green" && proof.verdict !== "red") continue
    if (!proof.reruns.some((r) => substantive(r.command))) continue
    const failed = proof.reruns.some((r) => r.exit !== 0)
    if (proof.verdict !== (failed ? "red" : "green")) throw new Error("Inconsistent local verdict.")
    // An exact repeat in one bundle cannot erase a failure in that bundle.
    const batch = new Map<string, number>()
    for (const { command, exit } of proof.reruns) {
      if (!command.trim() || !Number.isInteger(exit) || exit < 0 || exit > 255) throw new Error("Invalid local rerun.")
      if (!latest.has(command)) batch.set(command, batch.get(command) || exit)
    }
    for (const [command, exit] of batch) latest.set(command, exit)
    if (repo.toLowerCase() !== "acastro2/setup") continue
    for (const [command, context] of contexts) {
      if (seen.has(context)) continue
      const matches = proof.reruns.filter((r) => r.command === command)
      if (!matches.length) continue
      // An ambiguous newer run must not expose an older success.
      seen.add(context)
      if (matches.length !== 1) continue
      // Reruns share a checkout. An arbitrary earlier command could have replaced the task.
      const earlier = proof.reruns.slice(0, proof.reruns.indexOf(matches[0]))
      if (earlier.some((r) => !contexts.has(r.command))) continue
      const { exit } = matches[0]
      statuses.push({ context, state: exit === 0 ? "success" : "failure" })
    }
  }
  if (latest.size)
    statuses.unshift({
      context: "local/verification",
      state: [...latest.values()].some(Boolean) ? "failure" : "success",
    })
  return statuses
}

type Run = (program: "git" | "gh", ...args: string[]) => string

export function githubApi(run: Run, repo: string) {
  return (path: string, ...args: string[]) =>
    JSON.parse(run("gh", "api", "--hostname", "github.com", `repos/${repo}/${path}`, ...args))
}

export function publishStatuses(
  api: ReturnType<typeof githubApi>,
  sha: string,
  statuses: ReturnType<typeof recordedStatuses>,
) {
  for (const { context, state } of statuses) {
    const result = api(`statuses/${sha}`, "-X", "POST", "-f", `context=${context}`, "-f", `state=${state}`)
    if (result?.context !== context || result?.state !== state) throw new Error(`Cannot confirm ${context}.`)
  }
}

function cleanHead(run: Run) {
  const origin = run("git", "remote", "get-url", "--all", "origin").trim()
  if (
    !/^(?:https?:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)acastro2\/setup(?:\.git)?$/.test(origin)
  )
    throw new Error("Expected github.com/acastro2/setup as origin.")
  const sha = run("git", "rev-parse", "--verify", "HEAD^{commit}").trim()
  if (
    !/^[0-9a-f]{40}$/.test(sha) ||
    run("git", "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none")
  )
    throw new Error("Expected a clean HEAD.")
  return sha
}

export function reportStatus(db: Database, publish: boolean, run: Run): string {
  const sha = cleanHead(run)
  const api = githubApi(run, "acastro2/setup")
  if (publish) {
    // HEAD:main need not have a remote branch with the local worktree's name.
    const branches = api(`commits/${sha}/branches-where-head`)
    if (!Array.isArray(branches) || !branches.some((b) => b?.commit?.sha === sha))
      throw new Error("HEAD is not a branch tip on github.com/acastro2/setup.")
    if (cleanHead(run) !== sha) throw new Error("HEAD changed during the remote check.")
  }
  const statuses = recordedStatuses(db, sha, "acastro2/setup")
  if (!statuses.length) throw new Error("No eligible local reruns for HEAD.")
  if (publish) publishStatuses(api, sha, statuses)
  return [`${publish ? "Published" : "Preview"}: ${sha}`, ...statuses.map((s) => `${s.context}: ${s.state}`)].join("\n")
}
