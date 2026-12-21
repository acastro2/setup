# OpenCode Build Prompt Eval Suite

This suite compares the `current` and `ponytail` OpenCode `build` system prompts on 8 isolated coding tasks.
Each run executes `opencode run` inside a temporary git repo with a project `opencode.jsonc` override and grades the result with a hidden Python check.

```mermaid
flowchart LR
  PF[promptfoo] --> PR[provider.py]
  PR --> WD[/tmp/opencode/pf-runs/case/]
  WD --> OC[opencode run --format json]
  OC --> DB[(opencode.db session_v2)]
  OC --> CHK[checks/*.py]
  CHK --> JSON[Summary JSON]
  DB --> JSON
  JSON --> PF
```

## Layout

| Path | Purpose |
| --- | --- |
| `evals/promptfoo/promptfooconfig.yaml` | Prompts, provider, shared assertions, and 8 test cases |
| `evals/promptfoo/provider.py` | Creates temp git repo, runs `opencode run`, parses JSONL, runs hidden check |
| `evals/promptfoo/prompts/current.txt` | Build system prompt extracted from `HEAD:opencode.jsonc` |
| `evals/promptfoo/prompts/ponytail.txt` | Candidate ponytail build system prompt |
| `evals/promptfoo/fixtures/<case>/` | Minimal offline Python/shell starting repo for each case |
| `evals/promptfoo/checks/<case>.py` | Hidden acceptance script run against the temp workdir after `opencode run` |

## Commands

Run from the repo root:

```bash
# Syntax check provider and hidden checks
python3 -m py_compile evals/promptfoo/provider.py evals/promptfoo/checks/*.py

# Validate promptfoo config
PROMPTFOO_DISABLE_TELEMETRY=1 npx --yes promptfoo@latest validate -c evals/promptfoo/promptfooconfig.yaml

# Single smoke run (current prompt, typo case)
PROMPTFOO_DISABLE_TELEMETRY=1 npx --yes promptfoo@latest eval -c evals/promptfoo/promptfooconfig.yaml -j 1 --no-cache --filter-pattern typo --filter-prompts current

# Full matrix (both prompts x 8 cases)
PROMPTFOO_DISABLE_TELEMETRY=1 npx --yes promptfoo@latest eval -c evals/promptfoo/promptfooconfig.yaml -j 1 --no-cache
```

## Metrics

| Field / Metric | Meaning |
| --- | --- |
| `exit` (`exit_ok`) | Process exit code of `opencode run` (`0` required) |
| `timed_out` (`not_timed_out`) | `true` if `opencode run` exceeded 240s (`false` required) |
| `accept_exit` (`accepted`) | Exit code of hidden `checks/<case>.py` (`0` required) |
| `spawn_model_errors` (`no_spawn_model_errors`) | Count of tool outputs containing ``Set `model` `` (`0` required) |
| `final_text` (`has_final_text`) | Concatenated assistant text output (length > 20 required) |
| `step_count` (`step_budget`) | Count of `step_finish` JSONL events (`<= 30` required) |
| `changed_files` | Sorted paths changed from the fixture base commit, including committed work and untracked files, excluding `opencode.jsonc`, `.opencode`, `__pycache__`, and `.pyc` |
| `diff_stat` | Output of `git diff --stat` from the fixture base commit, including committed work |
| `subagent_calls` | List of `{agent, model_arg, status, child_session_id, resolved_model}` |
| `advisor_calls` | Subset of `subagent_calls` for `ask-claude`, `advisor-astra`, and `advisor` |
| `question_calls` | Count of `question` tool invocations |
| `cost_usd` / `duration_s` | Summed `step_finish` cost in USD and wall-clock run duration in seconds |

## Constraints

- Do not add network calls or third-party Python dependencies to fixtures or checks.
- Do not edit `opencode.jsonc` or `AGENTS.md` to tune eval results; pass prompts through `evals/promptfoo/prompts/`.
- Temp workdirs are created under `/tmp/opencode/pf-runs/` with an isolated `git init` base commit so `opencode.jsonc` is not reported as a changed file.
