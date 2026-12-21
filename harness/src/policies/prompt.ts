// prompt event: Alex's control commands (D35, D28).
import { command } from "../ledger/authority.ts"
import { markWrong, mode, setMode, type Mode } from "../ledger/registry.ts"
import { nonRoot } from "./root.ts"
import { q1, type Env, type Out } from "./util.ts"

export interface PromptResult {
  context: string[]
  out: Pick<Out, "event" | "ruleId" | "reason" | "data">
}

export function handlePrompt(env: Env): PromptResult {
  const { db, ev } = env
  const text = ev.prompt ?? ""
  const isRoot = !nonRoot(db, ev)
  const cmd = command(db, { channel: "prompt", session: ev.session, isRootSession: isRoot, text })
  const context: string[] = []
  const out: PromptResult["out"] = {}

  if (cmd.kind === "grant") {
    context.push("harness: apply grant recorded, valid 30 min.")
    out.data = { command: "grant", kind: cmd.grant, token_id: cmd.tokenId }
  } else if (cmd.kind === "switch") {
    out.data = { command: cmd.action, arg: cmd.arg ?? null }
    if (cmd.action === "off") context.push("harness: off. Every rule allows; the journal still records.")
    else if (cmd.action === "on") context.push("harness: on.")
    else if (cmd.action === "on-rule") {
      try {
        setMode(db, cmd.arg!, "enforce")
        context.push(`harness: rule ${cmd.arg} is back on (enforce).`)
      } catch (e: any) {
        context.push(`harness: ${e.message}.`)
      }
    } else if (cmd.action === "wrong") {
      const sb = q1<{ seq: number; rule_id: string }>(
        db,
        "select seq, rule_id from journal where session_id = ? and event = 'stop.sendback' and rule_id is not null order by seq desc limit 1",
        ev.session,
      )
      if (!sb) context.push("harness: no send-back in this session to mark.")
      else {
        const n = markWrong(db, sb.seq)
        const m = mode(db, sb.rule_id) as Mode
        context.push(
          `harness: marked send-back ${sb.rule_id} wrong (${n} today).${m === "advise" ? ` Rule ${sb.rule_id} is now advise-only.` : ""}`,
        )
        out.ruleId = sb.rule_id
      }
    } else if (cmd.action === "rollback") {
      // The applier comes later. The request row is this event's one row.
      out.event = "rollback.requested"
      context.push("harness: rollback requested. It is recorded; the applier is not installed yet.")
    }
  }
  return { context, out }
}
