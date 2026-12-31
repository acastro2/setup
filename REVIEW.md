# Pull Request Review Rules

Scope: these rules apply to pull requests that change `skills/` or the root skill tooling in `scripts/`.
This file defines how people and agents review such pull requests in this repo (moved from `alex-skills`, 2026-12-18, Alex).
Clear review rules stop noisy comments and keep every finding backed by real code evidence.

```mermaid
flowchart LR
  Diff[Read diff] --> Skip[Skip CI checks]
  Skip --> Check[Check correctness and security]
  Check --> Cite[Cite file:line]
  Cite --> Cap[Rank Blocker / Should-fix / max 3 nits]
```

## Severity and blocker definition

Every review comment uses one of three ranks.

| Rank | Meaning | Merge rule |
| --- | --- | --- |
| Blocker | A bug, data loss risk, security hole, broken trust boundary, missing required proof, or broken contract | Must fix before merge |
| Should-fix | A real maintainability, clarity, or edge-case gap that does not break safety | Fix now or track a follow-up |
| Nit | A minor naming, wording, or style preference | Optional, capped at 3 per review |

## Evidence requirement

- Cite exact `file:line` paths for every finding.
- Quote or name the exact symbol, rule, or command output that proves the issue.
- Do not file a finding from memory or guesswork.
- Suggest a concrete fix for every Blocker and Should-fix.

## Skip-CI list

Do not spend review comments on checks that CI or local tooling already enforces:

- Formatting, indentation, and trailing whitespace.
- Lint or type errors caught by CI jobs.
- Import sorting and unused-variable warnings.
- Skill graph validation (`PYTHONPATH=scripts uv run --with pyyaml==6.0.4 python -m skillcheck`).
- Test execution results already reported by CI.

## 3-nit cap

- Cap Nits at 3 per pull request review.
- If you find more than 3 nits, keep only the 3 most useful and drop the rest.
- Never block a pull request on a Nit.

## What not to do

- Do not approve a PR that modifies `.github/`, `harness/`, or `scripts/` without checking CODEOWNERS (`.github/CODEOWNERS`) and running the affected harness tests.
- Do not weaken, skip, or delete tests to make a PR green.
- Do not write prose summaries when a short table or `file:line` list answers faster.

## Verification

Check this file and `.github/CODEOWNERS` with:

```bash
rg -n '@acastro2' .github/CODEOWNERS && rg -n 'file:line' REVIEW.md && python3 skills/writing/scripts/voice_check.py REVIEW.md --register docs
```

Expected result: exit code `0` with no `BLOCKER` lines.
