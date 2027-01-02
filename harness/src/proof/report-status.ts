import type { Database } from "bun:sqlite"
import { nonRoot } from "../policies/root.ts"
import { recompute, type Verified } from "./bundle.ts"

const contexts = new Map([
  ["mise run check", "local/check"],
  ["mise run test", "local/test"],
  ["./mise-tasks/check lang-check", "local/lang-check"],
])

function recordedStatuses(db: Database, sha: string) {
  const rows = db
    .query(
      `select id, session_id, did_json, verified_json from bundles
       where head_sha = ? and worker_id is null order by rowid desc`,
    )
    .all(sha) as { id: string; session_id: string; did_json: string; verified_json: string }[]
  const seen = new Set<string>()
  const statuses = []
  for (const row of rows) {
    if (!row.session_id || nonRoot(db, { session: row.session_id })) continue
    if (!recompute(db, row.id)) throw new Error("Cannot confirm the recorded proof.")
    const did = JSON.parse(row.did_json)
    const proof: Verified = JSON.parse(row.verified_json)
    if (did.head_sha !== sha || did.snapshot || proof.clean !== true || proof.reason === "docs only") continue
    const failed = proof.reruns.some((r) => r.exit !== 0)
    for (const [command, context] of contexts) {
      if (seen.has(context)) continue
      const matches = proof.reruns.filter((r) => r.command === command)
      if (!matches.length) continue
      // An ambiguous newer run must not expose an older success.
      seen.add(context)
      if (matches.length !== 1 || proof.verdict !== (failed ? "red" : "green")) continue
      // Reruns share a checkout. An arbitrary earlier command could have replaced the task.
      const earlier = proof.reruns.slice(0, proof.reruns.indexOf(matches[0]))
      if (earlier.some((r) => !contexts.has(r.command))) continue
      const { exit } = matches[0]
      if (!Number.isInteger(exit) || exit < 0 || exit > 255) continue
      statuses.push({ context, state: exit === 0 ? "success" : "failure" })
    }
  }
  return statuses
}

type Run = (program: "git" | "gh", ...args: string[]) => string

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
  const api = (path: string, ...args: string[]) =>
    JSON.parse(run("gh", "api", "--hostname", "github.com", `repos/acastro2/setup/${path}`, ...args))
  if (publish) {
    // HEAD:main need not have a remote branch with the local worktree's name.
    const branches = api(`commits/${sha}/branches-where-head`)
    if (!Array.isArray(branches) || !branches.some((b) => b?.commit?.sha === sha))
      throw new Error("HEAD is not a branch tip on github.com/acastro2/setup.")
    if (cleanHead(run) !== sha) throw new Error("HEAD changed during the remote check.")
  }
  const statuses = recordedStatuses(db, sha)
  if (!statuses.length) throw new Error("No eligible local reruns for HEAD.")
  if (publish) {
    for (const { context, state } of statuses) {
      const result = api(`statuses/${sha}`, "-X", "POST", "-f", `context=${context}`, "-f", `state=${state}`)
      if (result?.context !== context || result?.state !== state) throw new Error(`Cannot confirm ${context}.`)
    }
  }
  return [`${publish ? "Published" : "Preview"}: ${sha}`, ...statuses.map((s) => `${s.context}: ${s.state}`)].join("\n")
}
