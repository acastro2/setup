// tool.before on subagent spawns: cap new general/general-purpose spawns per prompt or answered question.
import { mode } from "../ledger/registry.ts"
import { sinceResumeSeq } from "./root.ts"
import { isGeneral } from "./spawn.ts"
import { allow, hit, q1, type Env, type Out } from "./util.ts"

const RULE = "workstream-cap"
export const WORKSTREAM_CAP = 8
export const WORKSTREAM_CAP_MSG = `Workstream cap reached: ${WORKSTREAM_CAP} new general subagent spawns since the last prompt or answered question. Check in with Alex through the question tool before spawning more.`

export function guardWorkstreamCap(env: Env): Out | null {
  if (mode(env.db, RULE) === "off") return null
  const i = env.ev.input ?? {}
  if (typeof i.sessionID === "string" && i.sessionID) return null
  if (!isGeneral(i.agent)) return null

  const sinceSeq = sinceResumeSeq(env.db, env.ev.session)

  const count =
    q1<{ c: number }>(
      env.db,
      `select count(*) as c from journal
       where session_id = ? and seq > ?
         and event = 'tool.before'
         and outcome in ('allow', 'modify')
         and json_extract(data_json, '$.workstream_cap_spawn') = 1`,
      env.ev.session,
      sinceSeq,
    )?.c ?? 0

  if (count >= WORKSTREAM_CAP) {
    return hit(env, RULE, WORKSTREAM_CAP_MSG, { spawns: count, cap: WORKSTREAM_CAP })
  }

  return allow({ data: { workstream_cap_spawn: 1 } })
}
