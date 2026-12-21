// pr-stack: deny `gh pr create` to main in ChamberlainGroup-myQ-Shared/bt-hub when changed units overlap an open PR.
import { git } from "../policies/util.ts"
import { runGhForRepo, spawnGh } from "../worktree/merge.ts"
import { cdDir, parse, type Parsed } from "./parse.ts"

const TARGET_REPO = "chamberlaingroup-myq-shared/bt-hub"
const STALE_PR_MS = 72 * 60 * 60 * 1000
const PR_CREATE_VALUE_FLAGS = new Set([
  "-R",
  "--repo",
  "-B",
  "--base",
  "-H",
  "--head",
  "-l",
  "--label",
  "-t",
  "--title",
  "-b",
  "--body",
  "-F",
  "--body-file",
  "-a",
  "--assignee",
  "-r",
  "--reviewer",
  "-p",
  "--project",
  "-m",
  "--milestone",
  "-T",
  "--template",
])

interface OpenPr {
  number?: unknown
  headRefName?: unknown
  headRefOid?: unknown
  labels?: unknown
  files?: unknown
  updatedAt?: unknown
}

function isStalePr(updatedAt: unknown, nowMs = Date.now()): boolean {
  if (typeof updatedAt !== "string" || !updatedAt.trim()) return false
  const ts = Date.parse(updatedAt)
  if (!Number.isFinite(ts)) return false
  return nowMs - ts > STALE_PR_MS
}

export function unitOf(filePath: string): string | null {
  const clean = filePath.trim().replace(/^\.\//, "")
  const top = /^(services|libs|apps)\/([^/]+)(?:\/|$)/.exec(clean)
  if (top) return `${top[1]}/${top[2]}`
  const tf = /^\.sre\/tf\/([^/]+)(?:\/|$)/.exec(clean)
  if (tf) return `.sre/tf/${tf[1]}`
  return null
}

function repoFromRemote(url: string): string | null {
  const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/i.exec(url.trim())
  return m ? m[1]!.toLowerCase() : null
}

function parseGhPrCreate(c: string[]): { base: string; repo: string | null; labels: string[] } | null {
  const prog = c[0]?.split("/").pop()
  if (prog !== "gh") return null
  const pos: string[] = []
  let base = "main"
  let repo: string | null = null
  const labels: string[] = []

  for (let i = 1; i < c.length; i++) {
    const a = c[i]!
    if (a === "--") break
    let flag = a
    let val: string | undefined
    const eq = a.indexOf("=")
    if (eq > 0 && a.startsWith("-")) {
      flag = a.slice(0, eq)
      val = a.slice(eq + 1)
    } else if (PR_CREATE_VALUE_FLAGS.has(a)) {
      val = c[++i]
    } else if (a.startsWith("-")) {
      continue
    } else {
      pos.push(a)
      continue
    }
    if (val === undefined) continue
    if (flag === "--base" || flag === "-B") base = val
    else if (flag === "--repo" || flag === "-R") repo = val.toLowerCase()
    else if (flag === "--label" || flag === "-l") {
      for (const l of val.split(",")) if (l.trim()) labels.push(l.trim())
    }
  }

  if (pos[0] !== "pr" || pos[1] !== "create") return null
  return { base, repo, labels }
}

function hasStackExemptLabel(labels: unknown): boolean {
  if (!Array.isArray(labels)) return false
  return labels.some(
    (l) =>
      l === "stack-exempt" ||
      (typeof l === "object" && l !== null && (l as { name?: unknown }).name === "stack-exempt"),
  )
}

function prUnits(files: unknown): Set<string> {
  const out = new Set<string>()
  if (!Array.isArray(files)) return out
  for (const f of files) {
    const p =
      typeof f === "string"
        ? f
        : typeof f === "object" && f !== null && typeof (f as { path?: unknown }).path === "string"
          ? (f as { path: string }).path
          : ""
    const u = unitOf(p)
    if (u) out.add(u)
  }
  return out
}

export function prStack(P: Parsed, cwd: string): string | null {
  for (const [n, c] of P.commands.entries()) {
    const parsed = parseGhPrCreate(c)
    if (!parsed) continue
    if (parsed.base !== "main") continue
    if (parsed.labels.includes("stack-exempt")) continue

    const dir = cdDir(P.dirs[n], cwd)
    const targetRepo =
      parsed.repo ??
      (() => {
        const r = git(["remote", "get-url", "origin"], dir)
        return r.ok ? repoFromRemote(r.out) : null
      })()
    if (targetRepo !== TARGET_REPO) continue

    const diff = git(["diff", "--name-only", "origin/main...HEAD"], dir)
    if (!diff.ok || !diff.out) continue
    const myUnits = new Set<string>()
    for (const line of diff.out.split("\n")) {
      const u = unitOf(line)
      if (u) myUnits.add(u)
    }
    if (!myUnits.size) continue

    // Pass {} so spawnGh builds `{ ...process.env }` and resolves `gh` against the current PATH.
    const { r: listed } = runGhForRepo(
      "ChamberlainGroup-myQ-Shared/bt-hub",
      [
        "pr",
        "list",
        "-R",
        "ChamberlainGroup-myQ-Shared/bt-hub",
        "--state",
        "open",
        "--base",
        "main",
        "--limit",
        "100",
        "--json",
        "number,headRefName,headRefOid,labels,files,updatedAt",
      ],
      (a, e) => spawnGh(a, e ?? {}),
    )
    if (listed.code !== 0) continue
    let prs: OpenPr[]
    try {
      const v = JSON.parse(listed.stdout)
      if (!Array.isArray(v)) continue
      prs = v
    } catch {
      continue
    }

    for (const pr of prs) {
      if (typeof pr.number !== "number" || typeof pr.headRefName !== "string" || typeof pr.headRefOid !== "string")
        continue
      if (isStalePr(pr.updatedAt)) continue
      if (hasStackExemptLabel(pr.labels)) continue
      const theirUnits = prUnits(pr.files)
      const overlap = [...myUnits].filter((u) => theirUnits.has(u))
      if (!overlap.length) continue
      if (git(["merge-base", "--is-ancestor", pr.headRefOid, "HEAD"], dir).ok) continue
      return `Stack on open PR #${pr.number} (${pr.headRefName}) — both touch ${overlap.join(", ")}. Run \`git rebase --onto origin/${pr.headRefName} origin/main\` and open with \`gh pr create --base ${pr.headRefName}\` (or add label \`stack-exempt\`).`
    }
  }
  return null
}

export function checkPrStack(command: string, cwd: string): string | null {
  if (!command.includes("gh")) return null
  return prStack(parse(command), cwd)
}
