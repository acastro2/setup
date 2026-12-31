# Docs standards

Every repo doc serves two readers: people who decide in seconds, and agents who act without guessing. Update docs in the same PR as the code they describe.

```mermaid
flowchart LR
  C[Code or rule change] --> T[Pick doc type]
  T --> P[Pass People checklist]
  P --> A[Pass Agent checklist]
  A --> V[Run verify command]
```

## For people

A person must understand what changed, why it matters, and how the parts fit in one pass.

- **Lead with what changed and why.** Put both in the first two lines, one line each.
- **Write short, plain sentences.** Use ASD-STE100 Simplified Technical English: one idea per sentence, active voice, common words ("fix" not "remediate", "show" not "demonstrate"). No em dashes.
- **Draw structure with a diagram.** Use the `diagrams` skill to choose the structure and validate every node and edge, then write a plain `mermaid` block for flows, states, or before/after layouts (cap at about 10 nodes). Do not repeat the diagram as a paragraph.
- **Use tables for comparisons.** Put options, rules, targets, or status matrices in a Markdown table, not prose lists.
- **Remove stale or contradictory text.** Delete or replace old rules when behavior changes. Never leave both the old rule and the new rule in the same file.
- **Date every decision.** Write the date (`YYYY-MM-DD`) and who decided when recording a rule, limit, or trade-off.

## For agents

An agent reads the file with zero memory of the chat. Give it exact facts it can run and check.

- **Use exact repo-relative paths and copy-pasteable commands.** Write `harness/src/shell/rules.ts` and `bun test harness/tests/shell.test.ts`, not "the shell rules file" or "run the shell tests".
- **State current state and invariants.** Spell out what is true right now and what must hold (limits, fail-closed rules, fixed interfaces).
- **Show how to verify.** Give one exact command and its expected output or exit condition for each rule or workflow.
- **State what not to do and why.** Name forbidden paths, reverted exemptions, and traps, with a one-line reason for each.
- **Point to code and tests.** Name the exact implementation file and test file for each rule or component.
- **Link to commits and PRs.** Include direct GitHub URLs to the commit or PR that added or changed the rule.
- **Write self-contained entries.** Never write "see above", "as discussed", or "per the earlier note". Repeat the exact path, value, or command instead.

## Where each doc type lives

Update the matching doc in the same commit or PR as the code change.

| Doc type | Location | Holds | Update when |
| --- | --- | --- | --- |
| Repo or module README | `README.md`, `<module>/README.md` | What the module does, layout table, how to run and test, user-facing entry points | A command, tool, folder, or user-facing behavior changes |
| Session handoff | `HANDOFF.md` (root first, then `docs/`) | Current work state, open blockers, running processes (name, port, PID), next step | Every milestone, change of direction, or paused session |
| ADR | `docs/adr/NNNN-<slug>.md` | One architecture decision: context, cost, choice, how to reverse it | A hard-to-reverse design or boundary decision is made |
| Spec | `docs/specs/<topic>.md` | Living rules, targets, invariants, and open risks for a subsystem | Any rule, threshold, guard, or open risk changes |
| Runbook | `docs/runbooks/<topic>.md` | When to use it, quick check, numbered steps with expected results, rollback, who to ask | An operational procedure, alert response, or recovery step changes |
| Skill reference | `<skill>/references/<topic>.md` | Domain rules, schemas, templates, or evidence loaded on demand by a skill | A skill rule, template, or checklist changes |

## Check before you finish

1. Run `python3 ~/.agents/skills/writing/scripts/voice_check.py <doc-file> --register docs` and fix every BLOCKER.
2. Run each verification command named in the doc, or mark it "not run" with the reason.
3. For skill files in `~/.agents/skills`, run `python3 scripts/validate_skill_graph.py` and confirm exit 0.
