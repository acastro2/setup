import { authorizeMachine, authorizeRead } from "./auth.ts"
import { SYNC_MAX_BODY_BYTES, validateBatch } from "../../src/sync/protocol.ts"
import type { Env } from "./ledger-do.ts"

export { LedgerDO } from "./ledger-do.ts"

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } })

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === "/health") return json({ ok: true })

    const m = /^\/v1\/ledgers\/([a-z0-9_-]{1,64})\/(ingest|status|history|export)$/.exec(url.pathname)
    if (!m) return json({ error: "not found" }, 404)
    const [, ledger, action] = m
    const stub = env.LEDGER.get(env.LEDGER.idFromName(ledger))

    if (action === "ingest") {
      if (request.method !== "POST") return json({ error: "method not allowed" }, 405)
      const machineId = await authorizeMachine(request, env.SYNC_TOKENS)
      if (!machineId) return json({ error: "unauthorized" }, 401)
      const text = await request.text()
      if (text.length > SYNC_MAX_BODY_BYTES) return json({ error: "batch too large" }, 413)
      let body: unknown
      try {
        body = JSON.parse(text)
      } catch {
        return json({ error: "body is not valid JSON" }, 400)
      }
      const err = validateBatch(body)
      if (err) return json({ error: err }, 400)
      try {
        const out = await stub.ingest(machineId, body)
        return json(out.body, out.status)
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 503)
      }
    }

    if (request.method !== "GET") return json({ error: "method not allowed" }, 405)
    if (!(await authorizeRead(request, env.READ_TOKENS))) return json({ error: "unauthorized" }, 401)
    try {
      if (action === "status") {
        const out = await stub.status()
        return json(out.body, out.status)
      }
      if (action === "export") {
        const limitRaw = url.searchParams.get("limit")
        if (limitRaw !== null && !/^\d+$/.test(limitRaw)) return json({ error: "limit must be 1 to 1000" }, 400)
        const afterSeqRaw = url.searchParams.get("after_seq")
        if (afterSeqRaw !== null && !/^\d+$/.test(afterSeqRaw)) return json({ error: "after_seq must be a non-negative integer" }, 400)
        const out = await stub.exportRows({
          ...(url.searchParams.get("kind") ? { kind: url.searchParams.get("kind")! } : {}),
          ...(url.searchParams.get("machine_id") ? { machine_id: url.searchParams.get("machine_id")! } : {}),
          ...(url.searchParams.get("stream_id") ? { stream_id: url.searchParams.get("stream_id")! } : {}),
          ...(afterSeqRaw !== null ? { after_seq: Number(afterSeqRaw) } : {}),
          ...(url.searchParams.get("after") ? { after: url.searchParams.get("after")! } : {}),
          ...(limitRaw !== null ? { limit: Number(limitRaw) } : {}),
        })
        return json(out.body, out.status)
      }
      const limitRaw = url.searchParams.get("limit")
      const beforeRaw = url.searchParams.get("before")
      if (limitRaw !== null && !/^\d+$/.test(limitRaw)) return json({ error: "limit must be 1 to 200" }, 400)
      if (beforeRaw !== null && !/^\d+$/.test(beforeRaw)) return json({ error: "before must be a Unix ms timestamp" }, 400)
      const out = await stub.history({
        ...(limitRaw !== null ? { limit: Number(limitRaw) } : {}),
        ...(url.searchParams.get("machine_id") ? { machine_id: url.searchParams.get("machine_id")! } : {}),
        ...(url.searchParams.get("event") ? { event: url.searchParams.get("event")! } : {}),
        ...(beforeRaw !== null ? { before: Number(beforeRaw) } : {}),
      })
      return json(out.body, out.status)
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 503)
    }
  },
}
