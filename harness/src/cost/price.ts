import { readFileSync } from "node:fs"
import { join } from "node:path"

export type ModelFamily = "opus" | "sonnet" | "haiku"

export interface FamilyPrice {
  input: number
  output: number
  cache_read: number
  cache_write: number
}

export interface PriceTable {
  source: string
  updated: string
  currency: string
  unit: string
  families: Record<ModelFamily, FamilyPrice>
}

export interface TokenCounts {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface PriceResult {
  family: ModelFamily | null
  usd: number | null
  warning: string | null
}

const DEFAULT_PRICES_PATH = join(import.meta.dir, "../../eval-fixtures/prices.json")

let cachedDefault: PriceTable | null = null

export function loadPriceTable(path?: string): PriceTable {
  if (!path && cachedDefault) return cachedDefault
  const file = path ?? DEFAULT_PRICES_PATH
  const parsed = JSON.parse(readFileSync(file, "utf8")) as PriceTable
  if (!path) cachedDefault = parsed
  return parsed
}

export function classifyClaudeFamily(modelId: string | null | undefined): ModelFamily | null {
  if (!modelId) return null
  const lower = modelId.trim().toLowerCase()
  if (!lower || lower === "<synthetic>" || lower.includes("fable")) return null
  if (lower === "opus" || lower.includes("opus")) return "opus"
  if (lower === "sonnet" || lower.includes("sonnet")) return "sonnet"
  if (lower === "haiku" || lower.includes("haiku")) return "haiku"
  return null
}

export function priceTokens(
  modelId: string | null | undefined,
  tokens: TokenCounts,
  table: PriceTable = loadPriceTable(),
): PriceResult {
  const family = classifyClaudeFamily(modelId)
  if (!family) {
    return {
      family: null,
      usd: null,
      warning: `unknown Claude model family: ${modelId?.trim() || "(empty)"}`,
    }
  }
  const rate = table.families[family]
  if (!rate) {
    return {
      family: null,
      usd: null,
      warning: `missing price entry for family: ${family}`,
    }
  }
  const usd =
    (Math.max(0, tokens.input) * rate.input +
      Math.max(0, tokens.output) * rate.output +
      Math.max(0, tokens.cacheRead) * rate.cache_read +
      Math.max(0, tokens.cacheWrite) * rate.cache_write) /
    1_000_000
  return { family, usd, warning: null }
}
