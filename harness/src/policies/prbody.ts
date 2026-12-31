// pr-body: a PR body is allowed only with a structured --body-file or the legacy session path signal (not proof).
// 26 of 48 sessions that ran `gh pr create` (2026-11-13 to 12-04) never read them, and the bodies showed it.
import { readFileSync, statSync } from "node:fs"
import { resolve } from "node:path"
import { cdDir, parse } from "../shell/parse.ts"
import { hit, q1, type Env, type Out } from "./util.ts"

export const PR_BODY_MSG =
  "PR body: read ~/.agents/skills/writing/references/pr-description.md in full first, and follow it (template, diagrams, --body-file, render check). Then run this command again."

const BODY_FLAG = /^(?:--body(?:-file)?|-b|-F)(?:=|$)/
const BODY_FILE_FLAG = /^(?:--body-file|-F)(?:=|$)/
const MAX_BODY_BYTES = 65_536
// A structured body written in the same command satisfies the gate without a native read. `--draft`, a mermaid fence or the text `voice_check.py` alone do not: they are easy to add without reading (Alex, 2026-12-05).
const WHY_SECTION = /^##\s+Why\b[^\n]*\n+(?!##)\S/im
const PROOF_SECTION = /^##\s+(?:Proof|How\s+(?:it|the\s+safety|this)\s+was\s+(?:proven|tested))\b[^\n]*\n+(?!##)\S/im
const DETAIL_SECTION =
  /^##\s+(?:What|Proof|Before|The\s+fix|How\s+(?:it|the\s+safety|this)\s+was\s+(?:proven|tested))\b[^\n]*\n+(?!##)\S/im
const NONEMPTY_H2 = /^##\s+\S[^\n]*\n+(?!##)\S/gm
const hasStructuredBody = (text: string) =>
  (WHY_SECTION.test(text) && DETAIL_SECTION.test(text)) ||
  (PROOF_SECTION.test(text) && (text.match(NONEMPTY_H2)?.length ?? 0) >= 3)

const HEREDOC_WRITER =
  /(?:^|[\s;|&(])(?:cat\s+>[|]?\s*|tee\s+)(['"]?)([^\s'"<>|;&]+)\1\s+(<<-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\4\r?\n([\s\S]*?)\r?\n\t*\5(?=\r?\n|$)/g
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const expandKnown = (p: string, vars: Map<string, string>) =>
  p.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (m, a, b) => vars.get(a ?? b) ?? m)

function countPath(command: string, path: string): number {
  const re = new RegExp(`(?<![\\w./$\\-])${escRe(path)}(?![\\w./$\\-])`, "g")
  return command.match(re)?.length ?? 0
}

// Allow a same-command heredoc body-file only when one cat/tee heredoc writes the exact PATH text,
// PATH appears exactly twice in the command (that writer and --body-file), and its body is structured.
function sameLineHeredocBody(command: string, fileArg: string, vars: Map<string, string>): "allow" | "deny" | "disk" {
  const matched: Array<{ path: string; body: string; index: number }> = []
  for (const m of command.matchAll(HEREDOC_WRITER)) {
    const path = m[2]!
    if (path !== fileArg && expandKnown(path, vars) !== fileArg) continue
    const body = m[3] === "<<-" ? m[6]!.replace(/^\t+/gm, "") : m[6]!
    matched.push({ path, body, index: m.index ?? 0 })
  }
  if (!matched.length) return "disk"
  if (matched.length !== 1) return "deny"
  const { path, body, index } = matched[0]!
  const stripped = command.replace(HEREDOC_WRITER, (m, q, p) => ` ${q}${p}${q} `)
  const flagRe = new RegExp(`(?:--body-file|-F)(?:=|\\s+)(['"]?)${escRe(path)}\\1(?=$|[\\s;|&)])`)
  const flagInRaw = flagRe.exec(command)
  if (!flagRe.test(stripped) || !flagInRaw || index >= flagInRaw.index) return "deny"
  if (countPath(command, path) !== 2) return "deny"
  return hasStructuredBody(body) ? "allow" : "deny"
}

function bodyFileArg(c: string[]): string | null {
  for (let i = 1; i < c.length; i++) {
    const a = c[i]!
    if (a === "--body-file" || a === "-F") return c[i + 1] ?? null
    if (a.startsWith("--body-file=")) return a.slice("--body-file=".length)
    if (a.startsWith("-F=")) return a.slice(3)
  }
  return null
}

function readStructuredBodyFile(fileArg: string, dir: string): boolean {
  if (!fileArg || fileArg === "-" || /[$`]/.test(fileArg)) return false
  const home = process.env.HOME ?? ""
  const expanded = fileArg === "~" || fileArg.startsWith("~/") ? home + fileArg.slice(1) : fileArg
  const full = resolve(dir, expanded)
  try {
    const st = statSync(full)
    if (!st.isFile() || st.size === 0 || st.size > MAX_BODY_BYTES) return false
    return hasStructuredBody(readFileSync(full, "utf8"))
  } catch {
    return false
  }
}

// gh pr create always writes a body; gh pr edit only with a body flag. Real commands only: text in a heredoc
// or a quoted string (a doc or a test that mentions `gh pr create`) is not a command.
export function writesPrBody(command: string, cwd?: string): boolean {
  const P = parse(command)
  for (const [n, c] of P.commands.entries()) {
    if (c[0] !== "gh") continue
    const pos = c.slice(1).filter((a, i, all) => !a.startsWith("-") && !["-R", "--repo"].includes(all[i - 1] ?? ""))
    if (pos[0] !== "pr") continue
    const isCreate = pos[1] === "create"
    const isEditBody = pos[1] === "edit" && c.some((a) => BODY_FLAG.test(a))
    if (!isCreate && !isEditBody) continue
    const f = c.some((a) => BODY_FILE_FLAG.test(a)) ? bodyFileArg(c) : null
    if (f) {
      const same = sameLineHeredocBody(command, f, P.vars)
      if (same === "allow") continue
      if (same === "disk" && cwd && readStructuredBodyFile(f, cdDir(P.dirs[n], cwd))) continue
    }
    return true
  }
  return false
}

// Legacy compatibility signal, not proof: any read or shell journal row for the session whose bounded data_json
// contains the path opens the gate. It can match a shell command or argument that only names the path, or a sibling
// path such as pr-description.md.bak that contains it. Exact native read evidence (`data.pr_read`) is observation
// only; admission is unchanged.
function hasLegacyPathSignal(env: Env): boolean {
  return !!q1(
    env.db,
    `select 1 as x from journal where session_id = ? and data_json is not null
       and json_extract(data_json, '$.tool') in ('read', 'shell') and data_json like '%writing/references/pr-description.md%' limit 1`,
    env.ev.session,
  )
}

export function guardPrBody(env: Env): Out | null {
  const command = String(env.ev.input?.command ?? "")
  if (!command.includes("gh") || !writesPrBody(command, env.ev.cwd)) return null
  if (!env.ev.session || hasLegacyPathSignal(env)) return null
  return hit(env, "pr-body", PR_BODY_MSG)
}
