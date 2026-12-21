// tool.before on subagent follow-ups: cap verify-repair loops at 3 failed ('red' or 'partial') bundles.
import { mode } from "../ledger/registry.ts"
import { allow, hit, q1, type Env, type Out } from "./util.ts"

export const ROUND_CAP = 3
export const ROUND_CAP_MSG =
  "This worker failed verify 3 times. Stop and hand it to Alex with the last failing output, or add OVERRIDE-ROUND-CAP: <reason> to the prompt."

const OVERRIDE_RE = /OVERRIDE-ROUND-CAP:\s*([^\r\n]+)/

export function guardRoundCap(env: Env): Out | null {
  if (mode(env.db, "round-cap") === "off") return null
  const i = env.ev.input ?? {}
  const targetSession = typeof i.sessionID === "string" ? i.sessionID.trim() : ""
  if (!targetSession) return null

  // Count only 'red' and 'partial' bundles; 'green' and 'infra' do not count toward the repair-loop cap.
  const failed =
    q1<{ c: number }>(
      env.db,
      `select count(*) as c from bundles
       where verdict in ('red', 'partial')
         and (
           worker_id in (select id from workers where worker_session_id = ?)
           or session_id = ?
         )`,
      targetSession,
      targetSession,
    )?.c ?? 0

  if (failed < ROUND_CAP) return null

  const prompt = String(i.prompt ?? "")
  const overrideReason = OVERRIDE_RE.exec(prompt)?.[1]?.trim() ?? ""
  if (overrideReason) {
    return allow({
      event: "roundcap.override",
      ruleId: "round-cap",
      outcome: "allow",
      reason: overrideReason,
      data: { worker_session_id: targetSession, failed_rounds: failed, override_reason: overrideReason },
    })
  }

  return hit(env, "round-cap", ROUND_CAP_MSG, { worker_session_id: targetSession, failed_rounds: failed })
}
