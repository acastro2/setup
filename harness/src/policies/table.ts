// Where each rule runs, in one place. core.ts dispatches tool.before from GUARDS, stop.ts runs STOP_CHECKS,
// and ruleEvents() reads the registry, so a rule's event column cannot drift from the code unnoticed.
// Adding a tool.before rule: add its guard here and its row in registry.ts. A stop rule: add it to STOP_CHECKS
// (declared next to its checks in stop.ts, re-exported here) and registry.ts.
import { realpathSync } from "node:fs"
import { append } from "../ledger/journal.ts"
import { snapshotForVerify } from "../proof/snapshot.ts"
import { mode, RULES } from "../ledger/registry.ts"
import type { Kind } from "../turn.ts"
import { checkPrStack } from "../shell/prstack.ts"
import { guardContextCeiling } from "./contextceiling.ts"
import { guardEgress } from "./egress.ts"
import { guardExecute, guardPath, guardShell, guardWorktreeRemove } from "./guard.ts"
import { guardMcp } from "./mcp.ts"
import { guardNewSurface } from "./newsurface.ts"
import { guardPagePort } from "./pageport.ts"
import { guardPoll } from "./poll.ts"
import { guardPrBody } from "./prbody.ts"
import { guardJevQuality, guardScoutIsolation } from "./contracts.ts"
import { guardRoundCap } from "./roundcap.ts"
import { guardSpawn } from "./spawn.ts"
import { guardTurnBudget } from "./turnbudget.ts"
import { hit, type Env, type Out } from "./util.ts"
import { guardPush, parseWorktree, recordWorker } from "./worker.ts"
import { guardWorkstreamCap } from "./workstreamcap.ts"
import { guardWorktree } from "./worktree.ts"
import { guardWorkerSkills } from "./worker-skills.ts"

export { STOP_CHECKS } from "./stop.ts"
export type { StopCheck } from "./stop.ts"

export interface Guard {
  name: string
  kinds: Kind[]
  rules: string[] // the rule ids this guard can emit
  pure?: boolean // safe to run in guard-lite (no journal reads or DB writes)
  run(env: Env): Out | null
}

// tool.before of an allowed verifier spawn: record `verifier.spawned` for the parent session, with the
// worktree, its HEAD and a kept snapshot commit of the exact tree the verifier will judge.
// Never throws: a ledger or git error must not block the spawn.
function recordVerifier(env: Env): void {
  const i = env.ev.input ?? {}
  if (i.agent !== "verifier" || (typeof i.sessionID === "string" && i.sessionID)) return
  try {
    // Only the worktree the prompt names is snapshotted: falling back to cwd would record the main checkout
    // as judged when the verifier was sent to a lane.
    const raw = parseWorktree(String(i.prompt ?? ""))
    let worktree: string | undefined
    if (raw) {
      try {
        worktree = realpathSync(raw)
      } catch {
        worktree = raw
      }
    }
    const snap = worktree ? snapshotForVerify(worktree) : null
    append(env.db, {
      session_id: env.ev.session,
      turn: env.turn,
      time: env.ev.time,
      event: "verifier.spawned",
      data: {
        agent: "verifier",
        ...(typeof i.model === "string" ? { model: i.model } : {}),
        ...(worktree ? { worktree } : {}),
        ...(snap ? { head: snap.head, snapshot: snap.snapshot } : {}),
      },
    })
  } catch {}
}

// A worker spawn is recorded unless the spawn is denied (the recording stays a side effect of the spawn guard).
function spawn(env: Env): Out | null {
  const o = guardSpawn(env)
  if (o?.decision.outcome !== "deny") {
    recordWorker(env)
    recordVerifier(env)
  }
  return o
}

function guardPrStack(env: Env): Out | null {
  if (mode(env.db, "pr-stack") === "off") return null
  const i = env.ev.input ?? {}
  const command = String(i.command ?? "")
  if (!command.includes("gh")) return null
  const msg = checkPrStack(command, String(i.cwd ?? env.ev.cwd))
  return msg ? hit(env, "pr-stack", msg) : null
}

// The order here is the order of evaluation within a kind. The first deny wins (chain() in core.ts).
export const GUARDS: Guard[] = [
  {
    name: "shell",
    kinds: ["shell"],
    rules: [
      "recursive-delete",
      "merge-in-shell",
      "github-delete",
      "destructive-git",
      "harness-self",
      "ledger-write",
      "harness-config-write",
      "local-iac",
      "long-wait",
      "opaque-exec",
    ],
    pure: true,
    run: guardShell,
  },
  { name: "path", kinds: ["edit"], rules: ["ledger-write", "harness-config-write"], pure: true, run: guardPath },
  { name: "scout-isolation", kinds: ["subagent"], rules: ["scout-isolation"], run: guardScoutIsolation },
  { name: "spawn", kinds: ["subagent"], rules: ["spawn-model", "spawn-lane", "spawn-acceptance"], run: spawn },
  { name: "workstream-cap", kinds: ["subagent"], rules: ["workstream-cap"], run: guardWorkstreamCap },
  { name: "round-cap", kinds: ["subagent"], rules: ["round-cap"], run: guardRoundCap },
  { name: "mcp", kinds: ["harness"], rules: ["mcp-session"], run: guardMcp },
  { name: "jev-quality", kinds: ["mcp", "other"], rules: ["jev-quality"], run: guardJevQuality },
  { name: "page-port", kinds: ["shell", "browse", "fetch"], rules: ["page-port"], pure: true, run: guardPagePort },
  { name: "push", kinds: ["shell"], rules: ["push-gate"], run: guardPush },
  { name: "pr-body", kinds: ["shell"], rules: ["pr-body"], run: guardPrBody },
  { name: "pr-stack", kinds: ["shell"], rules: ["pr-stack"], run: guardPrStack },
  { name: "worktree", kinds: ["shell", "edit"], rules: ["main-checkout-write"], pure: true, run: guardWorktree },
  // Ask about a service only where an edit can proceed. Advice and registration do not stop dispatch.
  { name: "new-surface", kinds: ["edit"], rules: ["new-surface"], run: guardNewSurface },
  { name: "worktree-force", kinds: ["mcp", "other"], rules: ["destructive-git"], pure: true, run: guardWorktreeRemove },
  { name: "poll", kinds: ["shell"], rules: ["poll-loop"], run: guardPoll },
  { name: "egress", kinds: ["shell", "fetch", "mcp", "external-write"], rules: ["egress"], run: guardEgress },
  {
    name: "execute",
    kinds: ["other"],
    rules: [
      "recursive-delete",
      "merge-in-shell",
      "github-delete",
      "destructive-git",
      "harness-self",
      "ledger-write",
      "harness-config-write",
      "local-iac",
      "long-wait",
      "opaque-exec",
      "page-port",
      "push-gate",
      "pr-body",
      "pr-stack",
      "main-checkout-write",
      "poll-loop",
      "egress",
    ],
    pure: true,
    run: (env) =>
      guardExecute(
        env,
        shellGuards().map((g) => g.run),
      ),
  },
  {
    name: "turn-budget",
    kinds: [
      "shell",
      "edit",
      "read",
      "subagent",
      "question",
      "todo",
      "browse",
      "fetch",
      "harness",
      "external-write",
      "mcp",
      "other",
    ],
    rules: ["turn-budget"],
    run: guardTurnBudget,
  },
  {
    name: "context-ceiling",
    kinds: [
      "shell",
      "edit",
      "read",
      "subagent",
      "question",
      "todo",
      "browse",
      "fetch",
      "harness",
      "external-write",
      "mcp",
      "other",
    ],
    rules: ["context-ceiling"],
    run: guardContextCeiling,
  },
  {
    name: "worker-skills",
    kinds: [
      "shell",
      "edit",
      "read",
      "subagent",
      "question",
      "todo",
      "browse",
      "fetch",
      "harness",
      "external-write",
      "mcp",
      "other",
    ],
    rules: ["worker-skills"],
    run: guardWorkerSkills,
  },
]

const CROSS_KIND_GUARDS = new Set(["turn-budget", "context-ceiling", "worker-skills"])

export const guardsFor = (kind: Kind): Guard[] => GUARDS.filter((g) => g.kinds.includes(kind))

// Shell-specific tool.before guards for extracted shell commands (Code Mode execute).
export const shellGuards = (): Guard[] => guardsFor("shell").filter((g) => !CROSS_KIND_GUARDS.has(g.name))

// Pure guards safe to run without a writable ledger (guard-lite.ts / fallback).
export const pureGuardsFor = (kind: Kind): Guard[] =>
  GUARDS.filter((g) => g.pure && g.kinds.includes(kind)).map((g) =>
    g.name === "execute"
      ? {
          ...g,
          run: (env) =>
            guardExecute(
              env,
              pureGuardsFor("shell").map((s) => s.run),
            ),
        }
      : g,
  )

// Every event a rule runs on: its registry event plus the ones it declares in `also`.
export function ruleEvents(id: string): Set<string> {
  const r = RULES.find((x) => x.id === id)
  if (!r) throw new Error(`unknown rule: ${id}`)
  return new Set([r.event, ...(r.also ?? [])])
}
