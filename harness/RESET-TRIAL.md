# Context reset trial (`HARNESS_RESET_TRIAL`)

Alex decided on 2026-12-30 to measure whether a 50/50 OpenCode root context reset lowers cost and raises success over 30 days.
`harness/src/adapters/reset-trial.ts` runs the trial in the OpenCode plugin. It is active when `ctx.session.compact` exists, and it works only on owned root sessions.

| Step | Rule |
| --- | --- |
| Owned root | The session lives in this plugin's location and has no parent session. Child and foreign sessions never join. |
| Assignment | At the latest assistant message `input + cache.read + cache.write >= 400000`, hash `sha256("reset-trial\\0" + sessionID)` picks `treat` or `control` once per root. `control` makes no request. |
| Request | `treat` calls `ctx.session.compact({ sessionID })` once per cycle at the next user prompt, successful `git commit` (`commit.created` row), `harness_wrap_up` or `harness_wrapup` tool, `worker.verified` row, or at `>= 500000` tokens. A request needs a current crossing of 400000 or more. A stale, missing, below-threshold, or already compacted context gets no request. |
| Once per cycle | An atomic immediate transaction claims the attempt row across plugin instances and reloads. A rejection or `session.compaction.failed` records a failed row and never retries. |
| Rearm | Only a `session.compaction.ended` event records completion. A later observation below 400000 then a new crossing at 400000 or more arms the next cycle. A native compaction before the request marks the crossing `stale`. |
| Context check | The plugin checks usage after a model step without changing hook decisions. A newer compaction invalidates the last assistant token count. |
| Restore | The existing `compact-state` restore on `session.compaction.ended` is unchanged. |

Installed OpenAPI check (2026-12-30): the running server `/openapi.json` lists events `session.compaction.started`, `session.compaction.delta`, `session.compaction.ended`, and `session.compaction.failed`, and operation `session.compact` on `POST /api/session/{sessionID}/compact` returning `Session.Inbox.Compaction`. The V2 plugin guide documents `ctx.session.compact({sessionID})`. The existing `session.compaction.ended` handler reads `data.sessionID`.

State lives only in the journal. No new table or setting exists.

| Event | Data |
| --- | --- |
| `reset.trial.activated` | `{at, days}` once per ledger. Global 30-day window starts at the first row time and never extends on restart. |
| `reset.trial.assigned` | `{arm, tokens, threshold, cycle}` once per root. |
| `reset.trial.rearmed` | `{cycle, tokens}` after a completion and a below-threshold observation. |
| `reset.trial.crossed` | `{cycle, tokens, threshold}` when the context crosses 400000 again. |
| `reset.trial.stale` | `{cycle}` when a native `session.compaction.ended` arrives before our request. |
| `reset.trial.attempt` | `{arm, cycle, trigger, tokens, cap}` one per cycle when compact is requested. |
| `reset.trial.completed` | `{cycle}` on `session.compaction.ended` for an open attempt. |
| `reset.trial.failed` | `{cycle, trigger, source, error?}` on request rejection or `session.compaction.failed`. |

The report bounds every metric to `assignment .. min(now, trial end)`. It includes both arms, failed and zero-followup roots, and missing coverage. Weighted tokens use the `self_eval` definition `input + 1.25*cacheWrite + 0.1*cacheRead + 5*(output+reasoning)`. Root later-call tokens count assistant messages after assignment in the window. Tree tokens and tree cost come from root and child message timestamps in the window, including compaction message cost when present, otherwise `missing_tree_cost` or `missing_compaction_cost`. Reported cash counts `session.wrapup` cost rows in the window only. Elapsed time ends at the last actual activity (journal row, message, or wrap-up) in the window. `retries` counts `retry.arm` rows in the window, not repeated compaction attempts. Success is `merged` or `verified` hard evidence with bundle, command, and verifier timestamps in the window only.

Inspect read-only:

```bash
cd harness && bun -e '
import { openLedgerReadonly } from "./src/ledger/db.ts"
import { resetTrialReport } from "./src/eval/reset-trial.ts"
const db = openLedgerReadonly()
console.log(JSON.stringify(resetTrialReport(db), null, 2))
db.close()
'
```

Quick arm counts from the ledger:

```bash
sqlite3 -readonly -safe ~/.local/state/harness/ledger.db "
select json_extract(j.data_json, '$.arm') arm,
       count(*) assigned,
       sum(exists(select 1 from journal a where a.session_id = j.session_id and a.event = 'reset.trial.attempt')) attempted,
       sum(exists(select 1 from journal c where c.session_id = j.session_id and c.event = 'reset.trial.completed')) completed
from journal j where j.event = 'reset.trial.assigned' group by arm;"
```

Stop: set `HARNESS_RESET_TRIAL=off` in the environment that starts the OpenCode service. Off stops new assignments and requests. Existing journal rows and the activation time stay, so a restart does not extend the 30 days and the report still reads.

Verify: `cd harness && bun test tests/inject-compaction.test.ts tests/opencode-guard.test.ts tests/self-eval-evidence.test.ts && bunx tsc --noEmit -p .`
