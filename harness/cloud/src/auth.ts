// Bearer token checks shared by the Worker. Tokens are never stored on the server: only SHA-256 hashes.

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

export function parseSyncTokens(raw: string | undefined): Record<string, string> {
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  const out: Record<string, string> = {}
  for (const [hash, machine] of Object.entries(parsed as Record<string, unknown>)) {
    if (/^[0-9a-f]{64}$/i.test(hash) && typeof machine === "string" && machine.trim()) out[hash.toLowerCase()] = machine
  }
  return out
}

export function parseReadTokens(raw: string | undefined): Set<string> {
  if (!raw) return new Set()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return new Set()
  }
  const values = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? Object.keys(parsed as Record<string, unknown>)
      : []
  return new Set(values.filter((v): v is string => typeof v === "string" && /^[0-9a-f]{64}$/i.test(v)).map((v) => v.toLowerCase()))
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function bearer(req: Request): string | null {
  const h = req.headers.get("authorization") ?? ""
  const m = /^Bearer\s+(.+)$/i.exec(h)
  return m ? m[1].trim() : null
}

export async function authorizeMachine(req: Request, rawTokens: string | undefined): Promise<string | null> {
  const token = bearer(req)
  if (!token) return null
  const hash = await sha256Hex(token)
  for (const [wanted, machineId] of Object.entries(parseSyncTokens(rawTokens))) {
    if (timingSafeEqual(wanted, hash)) return machineId
  }
  return null
}

export async function authorizeRead(req: Request, rawTokens: string | undefined): Promise<boolean> {
  const token = bearer(req)
  if (!token) return false
  const hash = await sha256Hex(token)
  for (const wanted of parseReadTokens(rawTokens)) {
    if (timingSafeEqual(wanted, hash)) return true
  }
  return false
}
