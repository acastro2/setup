---
name: status-report
description: "Report where this session stands: done, in progress, live subagents, next, blocked, and why work is not running in parallel. Calls the harness status_report tool."
argument-hint: "[what to focus on]"
---

Give Alex a status report with the harness `status_report` MCP tool. Keep working afterwards only if a step was already unblocked.

1. Parallel first. Look at the next steps. If two or more are unblocked and touch different files, start them now as subagents in their own worktrees, then report. If they cannot run in parallel, you will say why in `not_parallel_reason`.
2. Build the arguments from this session only. Never invent a link or a result.
   - `summary`: one line on where things stand, at most 300 characters.
   - `done`: each finished item, with its direct `link` when there is one.
   - `in_progress`: what is moving now, including what each live subagent is doing.
   - `next`: the next steps in order; add `blocked_by` to any step that waits on something.
   - `blocked`: items waiting on someone, each with an `owner`.
   - `not_parallel_reason`: only when no lanes run and two or more next steps are unblocked.
   - `note_for_agents`: only if other sessions need to know something (a file you own, a branch, a finding).
3. If the tool refuses with the parallel nudge, start the lanes, or give the real reason they cannot run in parallel, then call it again.
4. Start the reply with the returned overview, verbatim. Then say in one line what you do next.

Focus from Alex:
$ARGUMENTS
