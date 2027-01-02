// Shared types and helpers for one-time overrides: target binding, stable hashes and display-safe checks.
import { createHash } from "node:crypto"
import { realpathSync, statSync } from "node:fs"
import { hasSecretLike } from "./util.ts"

export type OverrideCategory = "push" | "sleep" | "poll" | "edit" | "roundcap"

export interface Binding {
  host_cwd_sha: string
  host: string
  tool: string
  raw_tool: string
  args_sha: string
  cwd_sha: string
  real_cwd: string
}

export const MAX_QUESTION_CHARS = 4000

export const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex")

export const plainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v)

export function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable)
  if (plainObject(v)) {
    const out: Record<string, unknown> = Object.create(null)
    for (const k of Object.keys(v).sort()) out[k] = stable(v[k])
    return out
  }
  return v
}

export const hashJson = (v: unknown): string => sha256Hex(JSON.stringify(stable(v)))

// A one-line untrusted field: no controls/newlines, no secret shapes, no scrub-redaction surprise.
export function inlineSafe(s: string, max: number): boolean {
  return typeof s === "string" && s.length > 0 && s.length <= max && !hasSecretLike(s) && !/[\n\r\t]/.test(s)
}

export function realDir(p: string): string | null {
  try {
    const rp = realpathSync(p)
    return statSync(rp).isDirectory() ? rp : null
  } catch {
    return null
  }
}
