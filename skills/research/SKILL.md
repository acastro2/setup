---
name: research
description: "Look up public facts and docs, run broad research, gather cited findings, or improve a measured metric. Use for requests to search, research, look up, source or verify a public fact or version, run a source-checked swarm, iterate against a metric, or test improvements to this skill. Use Context7 for library, framework, SDK, CLI and cloud docs, and Exa for public search, pages, structured lists and typed decisions. Use when a public fact may have changed or a public source is needed. Not for interviewing, grilling a plan, or reviewing an artifact; use grilling or reviewer."
---

# Research

One skill for public lookups, broad research, and measured improvement. Pick the shape of the job
first, then load only the reference it needs.

```mermaid
flowchart TD
  Q -->|challenge a premise or settle scope| G[Grilling]
  Q{What does done look like?} -->|answer in chat, fast lookup| L[Lookup tree below]
  Q -->|cited Markdown file| F[Cited file]
  Q -->|open-ended broad research| B[Broad swarm]
  Q -->|one metric to improve| M[Measured loop]
  Q -->|improve this skill itself| S[Test, then propose]
```

- **Grilling:** when Alex asks to be grilled, wants to stress-test a premise, or an
  unresolved choice changes the research question, load the `grilling` skill by name.
  Look up facts yourself. Ask only for decisions, in dependency order, and confirm the
  scope before spending on a swarm. For a grill-only request, stop at shared understanding.
  Otherwise use the answers to set the brief, evidence needed and success criteria,
  then resume the matching route. Skip the interview for clear requests. Reviewing an
  existing draft or diff belongs to `reviewer`.
- **Fast lookup:** walk the lookup tree below, then load only the matched reference.
- **Cited file:** a written record where every claim traces to a source; see "Research that ends in a file".
- **Broad research:** open-ended, literature-scouring research defaults to 50 independent scouts
  in batches capped by the host (30 or fewer live at once), then ONE read-only `smart` role
  synthesizes the reports. An explicit `--lanes N` overrides 50. Simple questions and targeted
  lists stay lookups. Read [research-swarm.md](references/research-swarm.md).
  An explicit bare `/research` with no arguments keeps the whole-setup swarm: this repo, its
  harness, agents, rules, and skills.
- **Measured loop:** when a change must move a number, use [autoresearch-loop.md](references/autoresearch-loop.md);
  for wizard setup read [autoresearch-goal.md](references/autoresearch-goal.md). Bounded to 25
  iterations by default. Screen every derived, Verify, and Guard command with
  `bash ~/.agents/skills/research/scripts/orchestrate.sh screen-cmd "<command>"`; on `refuse`,
  stop. Work in a clean isolated worktree, never edit checks, revert only your own experiment on
  ties, worse results, or errors, and never push or deploy.
- **Test, then propose:** an explicit self-improve request goes directly to the offline compare
  in [research-swarm.md](references/research-swarm.md), section 7, with no swarm by itself.
  Compare ONE candidate against the fixed baseline offline on identical representative tasks,
  with a fixed metric and guards chosen before the run. Log negative cases. Propose only
  measured wins with evidence; Alex approves before any shared-skill edit, activation, or
  publish. Never edit or activate the shared skill on its own.

_Folded from `mattpocock/skills`, `skills/engineering/research`._

## Lookup tree

```mermaid
graph TD
  Q[What do you need?] --> D{Library or API docs?}
  D -->|yes| C7[Context7]
  C7 -->|no entry| S
  D -->|no| U{Have the URLs?}
  U -->|yes, read them| CT[Exa Contents]
  U -->|no| J{Yes/no, pick, or score about one entity or fact?}
  J -->|yes| ED[Exa Decisions]
  J -->|no| A{List, table, hops, multi-fact citations, follow-up?}
  A -->|yes| AG[Exa Agent]
  A -->|no| S[Exa Search]
  S --> E{Third search, same question?}
  E -->|yes| AG
```

Walk it in order. The first match wins. **Load ONLY the matched reference(s); skip unused files under `references/`** (do not glob or read all five Exa and Context7 references up front). `references/exa-search.md` and `references/exa-agent.md` are mostly raw REST `curl` docs for non-MCP hosts: on MCP hosts (Claude Code and OpenCode), skip `exa-search.md` for routine `web_search_exa` calls (the MCP table below has its parameters) and read `exa-agent.md` only when planning, batching, or checking an Agent run.

1. **Docs for a library, framework, SDK, CLI, or cloud service?** Use [Context7](references/context7.md). Use the Context7 MCP tools first when the host has them, then the CLI (`npx --yes ctx7@latest`) where the MCP is unavailable or fails. Its snippets are versioned; the web is full of old answers. If Context7 has no entry for it, or the question is about the library rather than its API (which library to pick, a release date, a deprecation notice), go to Exa Search.
2. **You already have the URLs and need their content?** Use [Exa Contents](references/exa-contents.md).
3. **A yes/no, pick, or score about one named entity or fact?** Use [Exa Decisions](references/exa-decisions.md) (`web_search_advanced_exa` with `decisions`). Exa answers typed questions from the top search highlights at no charge beyond the search type's price.
4. **Is the answer a list, a table, or several hops, or does it need a citation per fact, or is it a follow-up?** Use [Exa Agent](references/exa-agent.md). Start multi-step research with Exa Agent rather than a loop of searches, but do not turn a 50-scout swarm into 50 paid Agent runs: scouts use ordinary search and page reads. Any one of these is enough:
   - The answer is a **list** of things that match criteria: "find companies that...", "which vendors...", "all the papers on...".
   - The answer is a **table**: several fields per item, or rows the user gave you to fill in ("add the CEO and funding for each of these").
   - It needs **more than one hop**: find X, then find Y about each X.
   - Each fact across several items or fields needs its own citation, or the output must match a custom JSON schema. For a yes/no, pick, or score about one entity, use Exa Decisions instead.
   - It is a **follow-up** on earlier research: "find ten more", "now add their pricing". Continue the earlier run with `previousRunId`. If that is rejected (teams with Zero Data Retention cannot use it), start a new run and pass the earlier results in `input.exclusion` or `input.data`.
   - You would need to **open more than about three pages** to answer well.
5. **Otherwise**, use [Exa Search](references/exa-search.md): a fact, a page, recent news, or one synthesized answer. For fast-moving AI news and reactions on X, see "X (Twitter) posts" in that reference. When that one answer needs several sources: through the MCP, use Exa Agent with explicit `effort` (MCP defaults to `effort: low`; use `low` or `medium` for multi-source synthesis, and reserve `ultra` for maximum completeness), because the MCP search has `auto` and `lite` (via `web_search_advanced_exa`), still no `deep` type; through the raw API, use `type: "deep"`. The line between the two: `deep` search returns one answer in prose; Agent returns one record per item, with fields and citations you can check.
6. **Escalate.** If you are about to run a third Exa Search for the same question, stop and start an Agent run with what you learned. A third search means the job has more than one step.

### Research that ends in a file

Sometimes the user wants a written record, not an answer: "research X", "gather the docs facts",
"write up how this API works". Then the deliverable is one Markdown file, with every claim traced
to a source. This route is for public-source notes; the measured loop keeps its own local-only
rules. For a broad multi-source job, follow [research-swarm.md](references/research-swarm.md),
which owns its parent-only saving, Exa budget, and synthesis; do not repeat those steps here.

1. **Dispatch background read-only scouts** so you keep working while they read. Use `scout` in OpenCode and the host's read-only role (such as `Explore` or a read-only `Task`) in Claude Code; never use a writing `general` worker. Split distinct sources across scouts. Read it yourself when the job is one page or one question: delegation costs more than it saves at that size.
2. **Scouts return inline evidence and source gaps only.** Tell each scout the question, the sources to trust, and the citation format. Ask for quoted evidence with its URL or Context7 library ID, plus the claims it could not source. Read-only scouts never write report files or vault notes; do not ask them to.
3. **Primary sources only.** Official docs, source code, specs, first-party APIs. Follow every claim back to the source that owns it, not to a secondary write-up of it. A blog post is a lead, never a citation.
4. **Cite every claim** with a URL or a Context7 library ID, right next to the claim that depends on it.
5. **The parent verifies the evidence and writes the authorized file**, where the repo already keeps such notes and matching that convention. If there is no convention, pick a sensible path and tell the user where it went. Notes for Alex's own knowledge base go to the Obsidian vault through `project-management` (lessons), not into the repo.

Read the returned evidence before you hand the file over: a scout that fails to find a source will still return a confident sentence.

The "agent" in this section is a harness subagent. An **Exa Agent** is a different thing: a paid,
asynchronous Exa run that returns structured records.

## Why an Exa Agent run beats a search loop

A manual loop of searches and page reads spends far more model tokens and time than an Agent run, and it returns prose with no per-field citations. Agent returns structured output with citations, and a confidence where it has one.

What it costs (from [exa-agent.md](references/exa-agent.md), last updated 2026-10-01; read `costDollars` after each run for the real number):

- Research on one entity uses a fixed effort at a flat price: `low` USD 0.025, `medium` USD 0.10, up to `xhigh` USD 1.00.
- Lists and any task whose size you cannot predict use `auto`, which is metered with a default cap of USD 5. Set `budget.maxCostDollars` on purpose, and put `maxItems` on arrays in the schema.
- `ultra` is the highest effort, for large list builds and deep research: metered up to USD 20 by default, and it can run for hours. Use it only when the user asks for maximum completeness, and set `budget.maxDurationSeconds` (300 to 10800).
- `minimal` and `high` exist too. The full table is in [exa-agent.md](references/exa-agent.md).

(Prices are written as USD because Claude Code replaces a dollar sign followed by a digit in this file with the skill's arguments.)

`completed` does not mean correct. Check `stopReason` (`budget_reached` also ends as `completed`) and drop records with null fields before you use the output. Use Exa Search for one call, not for a loop.

Do not use Agent for a single fact, one known page, library docs, or a call where the answer is needed in seconds. A run is asynchronous and takes longer than one search.

## Which path: Exa MCP, Context7 MCP or CLI

- **Exa: always the Exa MCP tools** in Claude Code and OpenCode. Alex has the Exa MCP installed in both. The `curl` blocks in the Exa references are for a host without the Exa MCP, and for reading what each API field means.
- **Context7: the Context7 MCP tools first** when the host has them, then the CLI (`npx --yes ctx7@latest`) where the MCP is unavailable or fails.
- Do not use the built-in web search or fetch tools next to Exa by default; use them last.

Why: in Claude Code the Bash sandbox blocks `api.exa.ai` (`curl` fails with "Could not resolve host"), while the MCP tools reach Exa. Do not bypass the sandbox. If an MCP call fails with a certificate, proxy, or blocked-site error, suspect the corporate network stack (Cisco Umbrella, Secure Access) before you debug the request.

| Job | Claude Code and OpenCode | No Exa MCP | Watch out |
| --- | --- | --- | --- |
| Library docs | Context7 MCP `resolve-library-id` and `query-docs` first; CLI `npx --yes ctx7@latest library`, then `docs` where the MCP is unavailable | same CLI | MCP first, CLI as fallback |
| Web search | `web_search_exa` for plain search; `web_search_advanced_exa` for `type` (`auto`/`lite`), category/domain/date/text filters, highlights, summaries, freshness (`maxAgeHours`), subpages, or `decisions` | `curl` `POST /search` with a specific `type` or filters | No `deep` in MCP. For `deep`, use REST `POST /search`, or Exa Agent at `low` effort |
| Typed answer about an entity | `web_search_advanced_exa` with `decisions` | `curl` `POST /search` with `decisions` | One subject per request; see [exa-decisions.md](references/exa-decisions.md) |
| Read known URLs | Exa `web_fetch_exa` | `curl` `POST /contents` | |
| Agent run | Exa `agent_run` (and `agent_run_status` to poll) | `curl` `POST /agent/runs` | The MCP defaults to `effort: low`, the API to `auto`: always set `effort`. Poll a running run with `agent_run_status` and `runId`; do not start a duplicate run |

OpenCode's Exa MCP URL (`~/.config/opencode/opencode.jsonc`) is `https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa,web_search_advanced_exa,agent_tools`. An explicit `tools` list replaces the defaults, so it must name `agent_tools` too or `agent_run` and `agent_run_status` disappear. Claude Code's Exa config is on the Mac and was not checked; if `web_search_advanced_exa` is missing there, add the same `?tools=` list to its Exa MCP URL.

## Exa authentication (raw API only)

The MCP tools carry their own key. For `curl`, every Exa call needs the header `x-api-key: $EXA_API_KEY`. Use `EXA_API_KEY` from the environment first, then `~/.config/exa/key`. Get a key at https://dashboard.exa.ai/api-keys.

Shell variables do not survive between tool calls. When the key comes from the file, put this at the top of the same call as the request:

```bash
set -euo pipefail

if [[ -z "${EXA_API_KEY:-}" && -r "$HOME/.config/exa/key" ]]; then
  IFS= read -r EXA_API_KEY < "$HOME/.config/exa/key" || [[ -n "$EXA_API_KEY" ]]
fi

if [[ -z "${EXA_API_KEY:-}" ]]; then
  printf '%s\n' 'Exa API key not found. Set EXA_API_KEY or create ~/.config/exa/key.' >&2
  exit 1
fi
```

Never print the key, and never use `set -x`: it expands the `curl` header into the output.

## Report what you found

- Answer from the source, not from memory. Cite the URL or the Context7 library ID for each fact that matters.
- Read `warnings` and `notices` in search responses before trusting results (`warnings` flags fields that had no effect; `notices` explains how results were produced, such as running without an unmatched `site:` operator).
- When the sources disagree or are old, say so and give the date.
- If a lookup fails (quota, blocked network, no result), tell the user which tool failed and why. If you then answer from training data, say that it may be out of date.
- Broad runs report contradictions, shared sources counted once, and coverage gaps; they never claim coverage they do not have.
