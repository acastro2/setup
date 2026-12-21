# Harness Experience Log

Structured lessons read by the weekly correction miner (`harness/src/jobs/miner.ts`). Rules with a `rejected` entry within 14 days are skipped during mining.

## 2026-12-18 | new-surface | adopted
- **cue:** Agent expanded a rough ask into new services (`services/<name>/`), apps, or IaC stacks without asking Alex first.
- **lesson:** Deny writes into untracked top-level `services/`, `apps/`, `.sre/tf/`, `terraform/`, or `infra/` directories until a `question.answered` row follows the latest prompt.
- **evidence:** `ses_dbcfa8dc4ffe` spent 14 days and USD 973 building and deleting unrequested surfaces (`runbooks-provider`, `lessons`, `dev-promotion`); enforced by `harness/src/policies/newsurface.ts`.

## 2026-12-18 | workstream-cap | adopted
- **cue:** Agent spawned large waves of `general` subagents without checking in with Alex.
- **lesson:** Cap new `general` and `general-purpose` subagent spawns at 8 per prompt or answered question while allowing `sessionID` follow-ups.
- **evidence:** `ses_dbcfa8dc4ffe` fanned out runaway worker waves; enforced by `harness/src/policies/workstreamcap.ts`.

## 2026-12-18 | compact-state | adopted
- **cue:** Long session drifted across 10+ compactions and forgot parked or out-of-scope items.
- **lesson:** Inject `workstreams.non_goals` on every compaction and append a reset nudge to write `HANDOFF.md` and start a fresh session at 10+ compactions.
- **evidence:** `ses_dbcfa8dc4ffe` resurrected deleted work across compactions; enforced by `harness/src/policies/compact.ts` and `harness/src/policies/stop.ts`.
