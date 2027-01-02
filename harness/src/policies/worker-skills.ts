// Require loaded skills before OpenCode child general/verifier work. Only the actor's own successful exact
// skill call or whole installed SKILL.md read counts; the skill tool and those exact bootstrap reads stay open.
import { lastCompaction, matchesSkillFile, type SkillId } from "./coding-evidence.ts"
import { nonRoot } from "./root.ts"
import { hit, q1, type Env, type Out } from "./util.ts"

type Role = "general" | "verifier"

const REQUIRED: Record<Role, SkillId[]> = {
  general: ["coding", "testing"],
  verifier: ["coding", "testing", "reviewer"],
}

const roleFrom = (value: unknown): Role | null => {
  const agent = typeof value === "string" ? value.trim() : ""
  if (agent === "general" || agent === "general-purpose") return "general"
  return agent === "verifier" ? "verifier" : null
}

// Trusted session agent, then the recorded worker row for this child when the host omits the agent.
function roleOf(db: Env["db"], ev: Env["ev"]): Role | null {
  if (ev.tool !== "opencode" || nonRoot(db, ev) === null) return null
  if (ev.agentType) return roleFrom(ev.agentType)
  const row = q1<{ agent: string | null }>(
    db,
    "select agent from workers where worker_session_id = ? order by id desc limit 1",
    ev.session,
  )
  return roleFrom(row?.agent)
}

// Credit needs the actor's own whole evidence since its last compaction on this host.
function loaded(db: Env["db"], ev: Env["ev"], skill: SkillId, afterSeq: number): boolean {
  const actor = ev.agentId
    ? "json_extract(data_json, '$.agent_id') = ?"
    : "json_extract(data_json, '$.agent_id') is null"
  return !!q1(
    db,
    `select 1 as x from journal
     where session_id = ? and seq > ? and json_extract(data_json, '$.${skill}.credit') = 1
       and json_extract(data_json, '$.${skill}.host') = ? and ${actor} limit 1`,
    ...(ev.agentId ? [ev.session, afterSeq, ev.tool, ev.agentId] : [ev.session, afterSeq, ev.tool]),
  )
}

export function guardWorkerSkills(env: Env): Out | null {
  const { db, ev } = env
  const role = roleOf(db, ev)
  if (!role) return null
  const required = REQUIRED[role]
  // Loading needs the skill tool or a full native read of the installed file, so keep both reachable.
  if (ev.toolName === "skill") return null
  if (ev.toolName === "read") {
    const path = typeof ev.input?.path === "string" ? ev.input.path : ""
    if (path && required.some((skill) => matchesSkillFile(skill, path, ev.cwd))) return null
  }
  const afterSeq = lastCompaction(db, ev.session, ev.tool)
  const missing = required.filter((skill) => !loaded(db, ev, skill, afterSeq))
  if (!missing.length) return null
  const msg =
    `Worker skills: before repo work, load the required skill(s) first: ${missing.join(", ")}. ` +
    `Call the skill tool for each missing id, or read the installed ~/.agents/skills/<id>/SKILL.md in full. Then retry this call.`
  return hit(env, "worker-skills", msg)
}
