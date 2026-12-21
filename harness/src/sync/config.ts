import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"

export interface SyncConfig {
  endpoint: string
  ledger: string
  machine_id: string
  machine_name?: string
  token: string
}

export function syncConfigPath(): string {
  return process.env.HARNESS_SYNC_CONFIG ?? join(homedir(), ".config", "harness", "sync.json")
}

export function validateEndpoint(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("sync endpoint is required")
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    throw new Error("sync endpoint must be a URL")
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]"
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    throw new Error("sync endpoint must use https (http is allowed only for localhost)")
  }
  return raw.trim().replace(/\/+$/, "")
}

export function validateLedger(raw: unknown): string {
  if (typeof raw !== "string" || !/^[a-z0-9_-]{1,64}$/.test(raw)) {
    throw new Error("ledger must be 1 to 64 letters, digits, underscore or hyphen")
  }
  return raw
}

export function loadSyncConfig(path = syncConfigPath()): SyncConfig | null {
  if (!existsSync(path)) return null
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, "utf8"))
  } catch {
    throw new Error(`sync config is not valid JSON: ${path}`)
  }
  if (!raw || typeof raw !== "object") throw new Error(`sync config is not an object: ${path}`)
  const r = raw as Record<string, unknown>
  if (typeof r.token !== "string" || !r.token.trim()) throw new Error("sync config needs a token")
  if (typeof r.machine_id !== "string" || !r.machine_id.trim()) throw new Error("sync config needs a machine_id")
  return {
    endpoint: validateEndpoint(r.endpoint),
    ledger: validateLedger(r.ledger ?? "default"),
    machine_id: r.machine_id,
    ...(typeof r.machine_name === "string" ? { machine_name: r.machine_name } : {}),
    token: r.token.trim(),
  }
}

export function saveSyncConfig(cfg: SyncConfig, path = syncConfigPath()): void {
  const clean: SyncConfig = {
    endpoint: validateEndpoint(cfg.endpoint),
    ledger: validateLedger(cfg.ledger),
    machine_id: cfg.machine_id,
    ...(cfg.machine_name ? { machine_name: cfg.machine_name } : {}),
    token: cfg.token,
  }
  if (!clean.machine_id.trim()) throw new Error("sync config needs a machine_id")
  if (!clean.token.trim()) throw new Error("sync config needs a token")
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(clean, null, 2) + "\n", { mode: 0o600 })
  renameSync(tmp, path)
}

export function newMachineId(): string {
  return "m_" + randomUUID().replace(/-/g, "").slice(0, 20)
}

export function readTokenPath(): string {
  return process.env.HARNESS_READ_TOKEN_FILE ?? join(homedir(), ".config", "harness", "read-token")
}

export function loadReadToken(path = readTokenPath()): string {
  const fromEnv = process.env.HARNESS_READ_TOKEN?.trim()
  if (fromEnv) return fromEnv
  if (!existsSync(path)) throw new Error(`read token not found: set HARNESS_READ_TOKEN or write ${path} with mode 0600`)
  const token = readFileSync(path, "utf8").trim()
  if (!token) throw new Error(`read token file is empty: ${path}`)
  return token
}
