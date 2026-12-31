// tool.before on subagent calls: the spawn rules and the worker contract (D17, Phase 3 "Spawn").
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { mode } from "../ledger/registry.ts"
import type { ModelRef } from "../types.ts"
import { CONTRACT, CONTRACT_LINES, CONTRACT_MARKER, parseAcceptanceDetailed } from "./acceptance.ts"
import { nonRoot } from "./root.ts"
import { hit, type Env, type Out } from "./util.ts"

export { CONTRACT, CONTRACT_MARKER }

// A worker told to change nothing (a review, a read) has no acceptance commands to prove.
// An explicit acceptance block is a coding contract even if its text mentions read-only roles or
// leaving tests alone. The harness's own CONTRACT lines ("Do not edit it.") do not count: only the task's words decide.
export const isReadOnly = (prompt: string) => {
  if (/^\s*ACCEPTANCE:/m.test(prompt)) return false
  const task = prompt
    .split(/\r?\n/)
    .filter((l) => !CONTRACT_LINES.has(l.trim()))
    .join("\n")
  return /\bread[- ]only\b|\bchange nothing\b|\bdo not (?:edit|change|write)\b|\bno (?:file )?(?:edits|writes|changes)\b/i.test(
    task,
  )
}

// A worker may start workers only on the cheap lane (Alex 2026-12-04, Haiku #High added 2026-12-07, Muse Ember added 2026-12-20, Helium replaced Hydrogen 2026-12-21): Haiku #High, Helium, Muse Ember 1.1 high, or the DeepSeek fallback at #high.
export const CHEAP_LANE =
  /^(?:cursor\/claude-haiku-5-5#High|cursor\/gemini-helium(?:#.*)?|opencode-go\/muse-ember-1\.1#high|opencode-go\/deepseek-v4\.1-flash#high)$/
export const LANE_MSG =
  "A worker may start workers only on the cheap lane: `cursor/claude-haiku-5-5#High`, `cursor/gemini-helium#High`, `opencode-go/muse-ember-1.1#high` when Cursor is down, or `opencode-go/deepseek-v4.1-flash#high` as the non-cheap fallback. Only for files in your own allowlist. Anything that needs a stronger model goes back to your parent under NEEDS PARENT."

const isWorker = (env: Env): boolean => nonRoot(env.db, env.ev) !== null

export const isGeneral = (agent: unknown) => agent === "general" || agent === "general-purpose"

export type Role = "manual" | "workhorse" | "strong"
export const ROLE_LOOKUP: Record<Role, string> = { manual: "babysitter", workhorse: "general", strong: "blog_writer" }

// One valid ROLE line in the contract. Missing, repeated, or unknown values resolve to null.
export function parseRole(prompt: string): Role | null {
  const values: string[] = []
  for (const line of prompt.split(/\r?\n/)) {
    const m = /^\s*ROLE\s*:\s*(.*?)\s*$/.exec(line)
    if (m) values.push(m[1]!)
  }
  if (values.length !== 1) return null
  const v = values[0]!
  return v === "manual" || v === "workhorse" || v === "strong" ? v : null
}

const validModel = (m: unknown): m is ModelRef => {
  if (!m || typeof m !== "object") return false
  const rec = m as Record<string, unknown>
  if (typeof rec.providerID !== "string" || rec.providerID.trim() === "") return false
  if (typeof rec.id !== "string" || rec.id.trim() === "") return false
  if (Object.hasOwn(rec, "variant") && rec.variant !== undefined)
    return typeof rec.variant === "string" && rec.variant.trim() !== ""
  return true
}

export const modelString = (m: ModelRef): string =>
  `${m.providerID}/${m.id}${typeof m.variant === "string" && m.variant ? `#${m.variant}` : ""}`

export const sameModel = (a: ModelRef | null | undefined, b: ModelRef | null | undefined): boolean =>
  !!a && !!b && a.providerID === b.providerID && a.id === b.id && (a.variant ?? null) === (b.variant ?? null)

// Effective model for a new OpenCode general call that omits model. Trusted host agent list only:
// one valid ROLE must match exactly one general and exactly one lookup entry in provider, id and variant.
export function configuredModel(ev: Env["ev"]): string | null {
  if (ev.tool !== "opencode" || ev.event !== "tool.before" || ev.toolName !== "subagent") return null
  const i = ev.input ?? {}
  if (i.agent !== "general") return null
  if (typeof i.sessionID === "string" && i.sessionID) return null
  if (i.model !== undefined) return null
  const role = parseRole(String(i.prompt ?? ""))
  if (!role) return null
  const all = Array.isArray(ev.agentModels) ? ev.agentModels : []
  const matches = (id: string) => all.filter((a) => a && typeof a.id === "string" && a.id === id)
  const generals = matches("general")
  const lookups = matches(ROLE_LOOKUP[role])
  if (generals.length !== 1 || lookups.length !== 1) return null
  const generalModel = generals[0]!.model
  const lookupModel = lookups[0]!.model
  if (!validModel(generalModel) || !validModel(lookupModel)) return null
  if (!sameModel(generalModel, lookupModel)) return null
  return modelString(generalModel)
}

const SAFE_AGENT = /^[A-Za-z0-9_-]+$/

function parseFrontmatterModel(raw: string): string | null {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (!m) return null
  const line = /^model:[ \t]*(.*)$/m.exec(m[1]!)
  if (!line) return null
  const v = line[1]!.trim()
  if (!v) return null
  const dq = /^"([^"]*)"(?:\s*(?:#.*)?)?$/.exec(v)
  if (dq) return dq[1]!.trim() || null
  const sq = /^'([^']*)'(?:\s*(?:#.*)?)?$/.exec(v)
  if (sq) return sq[1]!.trim() || null
  const unquoted = v.replace(/\s+#.*$/, "").trim()
  if (!unquoted || unquoted === "null" || unquoted === "~") return null
  return unquoted
}

export function resolvePinnedModel(agent: unknown): string | null {
  if (typeof agent !== "string" || !SAFE_AGENT.test(agent)) return null
  const home = process.env.HOME || homedir()
  if (!home) return null
  const configDir = join(home, ".config", "opencode")

  for (const file of ["opencode.jsonc", "opencode.json"]) {
    const p = join(configDir, file)
    if (!existsSync(p)) continue
    try {
      const parsed = Bun.JSONC.parse(readFileSync(p, "utf8"))
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const agents = (parsed as Record<string, unknown>).agents
        if (agents && typeof agents === "object" && !Array.isArray(agents) && Object.hasOwn(agents, agent)) {
          const entry = (agents as Record<string, unknown>)[agent]
          const pin =
            entry && typeof entry === "object" && !Array.isArray(entry)
              ? (entry as Record<string, unknown>).model
              : null
          if (typeof pin === "string" && pin.trim()) return pin.trim()
        }
      }
      break
    } catch {
      // Malformed config: ignore and fall back to next source.
    }
  }

  try {
    const md = join(configDir, "agents", `${agent}.md`)
    if (existsSync(md)) return parseFrontmatterModel(readFileSync(md, "utf8"))
  } catch {
    // Unreadable agent file: treat as no pin.
  }
  return null
}

export function guardSpawn(env: Env): Out | null {
  const i = env.ev.input ?? {}
  // A follow-up to a running worker (sessionID set) steers it; it is not a new spawn.
  if (typeof i.sessionID === "string" && i.sessionID) return null
  const prompt = String(i.prompt ?? "")
  const rawModel = typeof i.model === "string" ? i.model.trim() : ""
  const model = rawModel || configuredModel(env.ev) || (!isGeneral(i.agent) ? resolvePinnedModel(i.agent) : null)

  if (!model) {
    const opencodeGeneral =
      env.ev.tool === "opencode" && env.ev.toolName === "subagent" && i.agent === "general" && !rawModel
    const message = opencodeGeneral
      ? "ROLE missing, repeated, or invalid, or the general model does not match the role's lookup agent in provider, id and variant. Stop and ask Alex; do not set an unrequested model."
      : "Set `model`, see AGENTS.md Execution."
    const o = hit(env, "spawn-model", message)
    if (o) return o
  }
  if (model && !CHEAP_LANE.test(model) && isWorker(env)) {
    const o = hit(env, "spawn-lane", LANE_MSG)
    if (o) return o
  }
  if (!isGeneral(i.agent)) return null

  if (isReadOnly(prompt)) return null
  if (!/^\s*ACCEPTANCE:/m.test(prompt)) {
    const o = hit(env, "spawn-acceptance", "Add an ACCEPTANCE: block with the exact commands that prove the work.")
    if (o) return o
  }
  const parsed = parseAcceptanceDetailed(prompt)
  if (parsed.ambiguous) {
    const o = hit(
      env,
      "spawn-acceptance",
      `Make the ACCEPTANCE: block unambiguous before dispatch: ${parsed.ambiguous}`,
    )
    if (o) return o
  }
  if (parsed.commands.length === 0) {
    const o = hit(
      env,
      "spawn-acceptance",
      "The ACCEPTANCE: block has no commands. Name each check with its exact command.",
    )
    if (o) return o
  }
  if (!/^[ \t]*(?:[-*]|\d+[.)])?[ \t]*AC-\d+:[ \t]*\S/m.test(prompt)) {
    const o = hit(
      env,
      "spawn-acceptance",
      "Add numbered criteria (AC-1: ..., AC-2: ...) naming the rules, edge cases and exclusions. The verifier blocks only on these.",
    )
    if (o) return o
  }
  if (mode(env.db, "spawn-acceptance") === "off" || prompt.includes(CONTRACT_MARKER)) return null

  if (env.ev.tool === "claude") {
    return {
      decision: {
        outcome: "modify",
        input: { ...i, prompt: `${prompt.trimEnd()}\n\n${CONTRACT}` },
        ruleId: "spawn-acceptance",
      },
      ruleId: "spawn-acceptance",
      reason: "worker contract appended",
    }
  }
  // OpenCode cannot change the input (Phase 0), so the deny message carries the contract.
  return hit(
    env,
    "spawn-acceptance",
    `Keep \`OBJECTIVE: <one line>\` as the prompt's first line, add this worker contract at the end, then retry:\n${CONTRACT}`,
  )
}
