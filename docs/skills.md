# Skills

This file is the detailed inventory and provenance record for `skills/` in this setup repo.
It moved from the old standalone skills README. Install and discovery now live in the root `README.md` Skills section.
Maintenance rules live in [skills-maintenance.md](skills-maintenance.md).
The skills license is [LICENSE.skills](../LICENSE.skills). Its exact scope is under [License](#license): it applies only to `skills/` and the moved skill tool paths listed there, not to the rest of this repo.

Skills for Claude Code and OpenCode: instruction packs that teach an agent what it cannot know on its own.

Ownership is split: the host (Claude Code or OpenCode) owns tools, skill discovery and invocation, and hook delivery; each skill owns the method and facts in its folder; the harness (`harness/`) owns cross-host guards, advisory reminders, and proof gates. The harness never replaces skill rules, and its coding reminder does not prove a skill was invoked.

## What belongs here

A skill stays in this repo only if it holds facts the model cannot know:

- **How to use a tool**: a CLI, an API, its flags and limits.
- **Alex's systems**: his boards, vault, devices, and workflows.
- **Alex's taste**: his voice, his coding rules, how he reviews.

Generic method (how to do TDD, how to debug, how to grill a plan) does not belong here. Current models do that well without a skill, and every extra skill competes for the agent's attention.

The exceptions are the three skills that `improve-codebase-architecture` calls by name: they carry facts, not only method. [skills-maintenance.md](skills-maintenance.md) records why each one stays.

## Skills

Grouped by what you use them for. The groups are only for people: the host discovers installed skills from their `SKILL.md` description and frontmatter and shows the model one flat list. Invocation is separate: the model or you choose to load and follow one. A skill's description drives model invocation, and *(m)* marks a manual-only skill that you type.

| Category | Skills |
| --- | --- |
| Coding practice | `coding`, `reviewer`, `triage` (one PR, review, chat ask or Jira ticket driven to live in production), `security-audit`, `testing` (reasoning, manual and targeted checks, test design, pruning and CI/CD), `codebase-design`, `domain-modeling`, `improve-codebase-architecture` *(m)*, `untangle-codebase` *(m)* |
| 3D and CAD | `3d-modeling` (web GLB/glTF, SVG logos, mesh measurement and repair, parametric printed parts, Bambu Studio prep), `cad`, `fea` |
| Agent tooling | [`prompting`](../skills/prompting/SKILL.md) ([shared session rules](../skills/prompting/references/session-rules.md), task prompts, worker briefs and the synchronous scout helper), `jev` (typed decisions), `skill-creator`, `mcp-builder` (build MCP servers in Python or TypeScript), `find-skills` (installs skills from the open ecosystem), `procedures` (AWS SSO login from Linux, Git as acastro2, and repeatable how-tos) |
| Writing | `writing` (shared text, editable documents, repo docs, blog, Forge, PR descriptions, slide decks and tickets) |
| Browser and desktop | `browser-control` (browse MCP and CLI router, with specialist guides for Apple Events and cookie auth), `peekaboo`, `rex` |
| Diagrams and media | `diagrams` (structure, evidence and render checks), `archify` (interactive diagrams), `video-generation` (a demo or creative video from one `demo.json` shot list, with preflight, safe captions and shot reuse) |
| Work and personal | `project-management` (one daily run for promises, project upkeep and lessons, plus transcripts, Jira/Confluence and read-only M365), `grilling` |
| Visual design | `visual-design` (UI, slides, docs, charts, CLI output and isometric scenes), `lucide-icons` (accessible interface icons: navigation, actions and status cues, always routed by `visual-design` for interface design), `impeccable` (interface design), `unslop` (UI cleanup), `anatomy` (one detailed isometric figure) |
| Research | `research` (Context7, Exa, cited findings, 50 scouts for broad searches, measured loops and tested proposals), `archeologist` |
| Files and spreadsheets | `xlsx` (Excel workbooks with openpyxl and pandas; mandatory LibreOffice recalc and formula checks) |

`codebase-design`, `domain-modeling` and `grilling` stay because `improve-codebase-architecture` calls them by name. `testing` holds the shared test references moved from `coding/references/` and the CI/CD work folded from `improve-cicd`. `project-management` holds the former `desk`, `scribe` and `m365` work; the `/desk` and `/bard` aliases are gone. `pr-description`, `slides`, `ticket-writer`, `alex-voice` and `forge` are folded into `writing`, one skill for all shared text; old paths such as `coding/references/pr-description.md` are plain Markdown forwards to `writing/references/` for old links, and the PR body gate admits a structured `--body-file` or the legacy session path signal for `writing/references/pr-description.md` (unchanged, not proof). Evals and grades live in `writing/tests/`.

Each skill's `SKILL.md` frontmatter says what it does and how the host should invoke it. `improve-codebase-architecture` and `untangle-codebase` are manual-only: you type them.

Agents can use [testing](../skills/testing/SKILL.md) without asking. Inference is not a run. [Coding part 3](../skills/coding/SKILL.md#3-prove-it-by-hand) sets one rule for adding, keeping or pruning automated tests. The agent must name the failure, explain why reasoning and a normal run would miss it, and get the expected result from a source independent of the implementation. [Part 2](../skills/coding/SKILL.md#2-make-the-smallest-change-that-holds) requires dependency injection even with one implementation and no tests.

`browser-control` reads the live [anomalyco/browse](https://github.com/anomalyco/browse) relay rather than a local copy of those instructions.

The upstream dependencies come from [mattpocock/skills](https://github.com/mattpocock/skills), pinned as the `skills/_upstream/mattpocock-skills/` submodule. Local edits are upstream-steering overlays under `skills/upstream-steering/`: `grilling`'s routing exclusion and decision-tool round format, and `improve-codebase-architecture`'s `scout` agent wording, `anatomy` drawing note, and host decision-tool candidate prompt. `cad`, from [earthtojake/text-to-cad](https://github.com/earthtojake/text-to-cad), adds its `fea` load handoff and `robot-simulation` availability rule in its own overlay. The shared asking rule lives in `clients/opencode/AGENTS.md` and `clients/claude/CLAUDE.md`, not in each `SKILL.md`. `improve-codebase-architecture` calls `codebase-design` for its vocabulary, `domain-modeling` to keep `GLOSSARY.md` and ADRs current, and `grilling` at its grill step.

Upstream-backed skills are pristine git submodules under `skills/_upstream/<repo-dir>/`, pinned by `.gitmodules` and the parent index. Root `upstreams.json` maps each built skill name to its submodule path; an entry can add `exclude` path globs (left out of the copy, and a glob that matches nothing fails the build) and an `into` subfolder. Several entries may name the same skill: they copy first, then that skill's upstream-steering overlay applies once. `bun scripts/skills_build.ts` copies each submodule skill into ignored `skills/.build/<skill>/`, overlays `skills/upstream-steering/<skill>/add/`, and applies `skills/upstream-steering/<skill>/patch/*.patch` in lexical order. The build works in a private staging folder and swaps in only the skills that changed, so a failed build leaves the live skills as they were and open sessions keep theirs. Never edit inside a submodule or in `.build/`. Dependabot opens weekly gitsubmodule update PRs; CI rebuilds and scans them, and a person reviews because a skill changes agent instructions. The `skills/_upstream/text-to-cad` and `skills/_upstream/peekaboo` pins are ignored because they must match the CLI installed on the Mac.

A submodule carries the whole upstream repo on disk, but only the skills named in root `upstreams.json` are built, linked into `~/.agents/skills` or `~/.claude/skills`, or scanned. For example, `skills/_upstream/anthropics-skills/` holds 19 upstream skills, and only `mcp-builder`, `xlsx`, and `skill-creator`'s Claude creator are active. Never link or add a skill that is not in the manifest.

`writing` owns the words. Use the requested file or document tool for delivery.
OpenCode hides Claude's synced `alex-voice` and `docs` shortcuts, not the Word, PDF or Google tools.
It also hides the synced `ops-console-design` and `ops-console-scenes` shortcuts so `visual-design` handles both jobs.
`docs/` at the repo root holds repo notes and specs, including this inventory. It is not a skill.

### Which skill starts the work?

Start with the requested result. Each skill calls only the missing ones, once.
Keep the product's components, type and colors unless the request changes them.
Use Ops Console for new work without a visual system.

```mermaid
flowchart LR
  W[Writing: shared words] <--> D[Diagrams: facts and connections]
  D <--> V[Visual design: layout and style]
  W <--> V
  V <--> C[Coding: implementation and checks]
```

For a runbook, `writing` asks `diagrams` to show the flow. A plain chat diagram
needs neither a page nor a document. For a screen, load `coding` before any
code change and use `writing` only for words other people will see.

Use the installed specialists. The build applies `skills/upstream-steering/<skill>/patch/`
to every upstream-backed skill with local edits, including `cad`, `grilling`, Impeccable, Unslop, Archify and Anatomy. Calling the raw submodule skips those rules.

### Shared read-only swarm

`prompting` owns [the shared read-only swarm protocol](../skills/prompting/references/swarm.md) for broad requests that cover many distinct areas or questions. Eight skills opt in: `coding`, `testing`, `archeologist`, `reviewer`, `project-management`, `writing`, `visual-design`, and `video-generation`; loading `prompting` alone does not start a swarm. Defaults (Alex's choice, 2027-01-01): 50 read-only lanes total, `--lanes N` for a positive integer, at most 30 live at once, one root swarm for each objective, and one read-only `smart` synthesis. Each skill keeps its own rules, report shape, roles, and gates; narrow requests stay on that skill's normal route. Example: a 60-repo API caller map uses `--lanes 60` (30 live, 30 queued); a 20-repo map uses `--lanes 20`; a single-file lookup stays direct.

## Upstream provenance

More skills here derive from public sources than the upstream dependencies above. This table records every confirmed one, verified by content comparison on 2026-11-12 and re-audited against each upstream on 2026-11-13 and 2026-12-15 (matching text and structure, not names alone). The Pin column is the upstream commit or release the submodule is checked out at; "checked" means compared on that date, "copied" means refreshed from it. Migrated skills live in submodules under `skills/_upstream/`; local text edits live only in `skills/upstream-steering/`, and the shared asking rule lives once in the client rule files, never in `skills/*/SKILL.md`.

| Source | Skills | License | Pin | Notes |
| --- | --- | --- | --- | --- |
| [mattpocock/skills](https://github.com/mattpocock/skills) | `grilling`, `codebase-design`, `domain-modeling`, `improve-codebase-architecture` | MIT | `4cf254e` (copied 2026-12-15; `codebase-design` unchanged since `5863806`) | Submodule `skills/_upstream/mattpocock-skills`; steering adjusts `grilling`, removes `agents/openai.yaml` and aligns dependency injection and test guidance in `codebase-design` and `improve-codebase-architecture` with `coding` |
| [mattpocock/skills](https://github.com/mattpocock/skills) | `coding` (part 0 and the self-review step) | MIT | `implement` at `5863806`, folded in 2026-11-18 | Was the standalone `implement` skill, heavily rewritten on the upstream skeleton. Folded into `coding` on 2026-11-18 and no longer tracked by `upstream_audit.ts`: almost all of it was already in `coding` and AGENTS |
| [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) | `coding` (part 2, "Make the smallest change that holds") | MIT | `ebd8654`, adapted 2026-11-24 | Rewritten in STE and folded into `coding`. Dropped its session levels and its rule to leave a test for new logic, which conflicts with `coding` part 2. Not in `upstream_audit.ts`: it is adapted text, not a copy |
| [vercel-labs/skills](https://github.com/vercel-labs/skills) | `find-skills` | MIT | `589a555` (copied 2026-12-15) | Submodule `skills/_upstream/skills-vercel`; no local edits |
| [anthropics/skills](https://github.com/anthropics/skills) | `mcp-builder` | Apache-2.0 | `e4bb5d9`, copied 2026-11-25 | Submodule `skills/_upstream/anthropics-skills`; `skills/upstream-steering/mcp-builder/patch/0001-local-edits.patch` replaces the forced WebFetch SDK and API lookup directions, including the Python guide, with the `research` skill's lookup order |
| [anthropics/skills](https://github.com/anthropics/skills) | `xlsx` | Apache-2.0 | `e4bb5d9`, copied 2026-12-20 | Submodule `skills/_upstream/anthropics-skills`; file set matches upstream 1:1 (`SKILL.md`, `LICENSE.txt`, `scripts/`), no local edits. `scripts/office/` is shared with the upstream `docx` and `pptx` skills |
| [openai/skills](https://github.com/openai/skills) and [anthropics/skills](https://github.com/anthropics/skills) | `skill-creator` | Apache-2.0 | OpenAI `49f948f` and Anthropic `34040c9` (submodule pins `skills/_upstream/openai-skills` `49f948f` and `skills/_upstream/anthropics-skills` `e4bb5d9`) | Built from two manifest entries into `vendor/codex` and `vendor/claude`; `skills/upstream-steering/skill-creator/patch/` renames each upstream `SKILL.md` to `CREATOR.md` and carries the Claude security patches, while `add/` holds the Alex-owned wrapper and provenance files. See `skills/.build/skill-creator/vendor/PROVENANCE.md` and `skills/.build/skill-creator/PROVENANCE.md` |
| [exa-labs/agent-skills](https://github.com/exa-labs/agent-skills), [exa-labs/exa-mcp-server](https://github.com/exa-labs/exa-mcp-server) and [upstash/context7](https://github.com/upstash/context7) | `research` | MIT | exa `0b6a56f` (checked 2026-12-15; latest release v2026.12.10-0b6a56f), context7 `703318e` (copied 2026-12-15); exa-mcp-server `bbe98d3` (checked 2026-12-15) | The router on top is Alex's; the bundled references adapt Exa's `exa-search` and `exa-contents`; `references/context7.md` adapts Context7's `context7-cli` skill (upstream replaced `find-docs`) and keeps the non-interactive `npx --yes ctx7@latest` rule. Three sections of `references/exa-agent.md` (run plan, agent-or-script, coverage check) adapt the `exa-agent` skill from exa-mcp-server, the source of the official `exa@claude-plugins-official` plugin; its 3-line `search` skill is not taken. exa-mcp-server changed only the exa-agent frontmatter name after the old pin. One section comes from mattpocock/skills `research`, credited in the file |
| [openclaw/Peekaboo](https://github.com/openclaw/Peekaboo) | `peekaboo` | MIT | v4.9.12 `80110f0` (submodule `skills/_upstream/peekaboo`, copied 2026-12-15) | Upstream-steering patch for the description suffix, the speed-router section and `PB` default; `skills/upstream-steering/peekaboo/add/` adds `PROVENANCE.md` and `scripts/pb-route`; see `peekaboo/PROVENANCE.md`. Installed CLI matches 4.9.12; Dependabot ignores this pin |
| [tt-a1i/archify](https://github.com/tt-a1i/archify) | `archify` | Apache-2.0 (release zip; `LICENSE-MIT` preserves the historical MIT grants) | Release tag `v3.3.5` (`9045d28`; submodule `skills/_upstream/archify`, copied 2026-12-15; release zip SHA-256 `9bd02384…`) | Manifest `exclude` globs leave out 160 upstream files (tests, code-analysis build scripts, `package-lock.json`, brand-mark generators). Upstream-steering patch keeps the anatomy exclusion in the description, the example title "Incident Handling Runbook", and the trimmed `package.json`. Itself based on Cocoon-AI/architecture-diagram-generator (MIT) |
| [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) | `security-audit` | MIT | `8304034` (copied 2026-12-15) | Submodule `skills/_upstream/security-audit-skill`; steering limits test recommendations to `coding` part 3 and overrides `DELEGATION.md` and `delegate/run-agents.cjs` for OpenCode 2.x support. `scripts/skillcheck/policy.ts` marks `SKILL.md` upstream and lists `containers/README.md` as an external path in the upstream repo |
| [uditgoenka/autoresearch](https://github.com/uditgoenka/autoresearch) | `research` (`scripts/`) | MIT | Trim of v2.3.0; screen-cmd from `66b3d57`, copied 2026-11-13; v2.3.01 checked 2026-12-15 | Not karpathy/autoresearch: this is Udit Goenka's generalisation of that concept. Local copy trims 14 commands to 2 and ships only `screen-cmd`; its `screen-cmd` comes from the bypass fix `66b3d57`. The v2.3.01 orchestrator fix is in code intentionally cut, so shipped `screen-cmd` is unchanged |
| [vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills) | `coding` (`references/web-interface.md`) | MIT | `web-design-guidelines` at `1a2c79d`, folded in 2026-11-18 | Was the standalone `web-design-guidelines` skill, copied 2026-11-17; rewritten as a coding reference on 2026-11-18. It fetches its rules live from vercel-labs/web-interface-guidelines `command.md` on every run, so the rules are not pinned |
| [caldoai/skills](https://github.com/caldoai/skills) | `testing` (`references/prune-tests.md`) | MIT | `026b1b3`, copied 2026-11-18 | Byte-identical to upstream `skills/prune-tests/SKILL.md`, frontmatter included. `testing/SKILL.md` uses it as a checklist after `coding` part 3, within task scope. Not in `upstream_audit.ts`: the audit compares whole folders, and this is one file inside `testing` |
| [caldoai/skills](https://github.com/caldoai/skills) | `untangle-codebase` | MIT | `d5b68da`, copied 2026-12-01 | Submodule `skills/_upstream/caldoai-skills`; steering limits test pruning to the task scope and `coding` part 3. `disable-model-invocation: true` is kept, so it runs only when called by name |
| [heydamir/unslop](https://github.com/heydamir/unslop) | `unslop` | CC BY 4.0 | `896748a` (submodule `skills/_upstream/unslop`, copied 2026-12-15) | By Damir Sokolovsky, credit kept in the skill. Upstream-steering patch keeps the anatomy routing in `references/visuals.md`; `add/LICENSE` carries the local license file, and `exclude` leaves out `agents/openai.yaml`. Includes `references/cjk.md` and `references/rtl.md`; both are in `scripts/skillcheck/policy.ts` standalone so the shared credit line is allowed |
| [wheresryan22/anatomy](https://github.com/wheresryan22/anatomy) | `anatomy` | MIT | `1482e84` (submodule `skills/_upstream/anatomy`, copied 2026-11-17) | Picked over isoscene in a camera bake-off on 2026-11-17: the camera azimuth is one parameter, and shading, occlusion and face text follow it. Manifest `exclude` globs leave out 24 upstream files: `.github/`, `evals/`, example PDFs and test fixture images. Local upstream steering connects the figure to `visual-design`. isoscene (cintelis, no license) was retired the same day and moved out of the repo |
| [lucide-icons/lucide](https://github.com/lucide-icons/lucide) | `visual-design` (`scenes/assets/glyphs.json` only) | ISC | `lucide-static` 0.460.0, extracted 2026-12-02 | 81 icons kept as inner SVG markup for tile tops. License text in `scenes/assets/LUCIDE-LICENSE.txt`. The rest of the skill is Alex's own work |
| [earthtojake/text-to-cad](https://github.com/earthtojake/text-to-cad) | `cad`, `fea` | MIT | `5ee29e3` (Release 0.11.30), copied 2026-12-15 | Submodule `skills/_upstream/text-to-cad`; `fea` is byte-identical to upstream, and `skills/upstream-steering/cad/patch/0001-local-edits.patch` routes load and stress work to `fea` and allows `robot-simulation` only when that skill is available, never install it. They teach the `cad` CLI (build123d models, DFM, interference, FEA); keep the pin equal to the installed `cad` version: the Mac `cad` CLI must move to 0.11.30. `scripts/skillcheck/policy.ts` marks both as upstream and lists the three example project paths in `cad` as external |
| [pbakaus/impeccable](https://github.com/pbakaus/impeccable) | `impeccable` | Apache-2.0 | Engine `0.1.53` (tag `engine-v0.1.53` `34c5628`; submodule `skills/_upstream/impeccable`, copied 2026-12-15) | Steering routes automated tests in `reference/harden.md` to `coding` part 3. The security patches to `scripts/live-browser.js` (component preview HTML sanitization and hashed `sessionStorage` session tag) are in `skills/upstream-steering/impeccable/add/PROVENANCE.md`; see `impeccable/PROVENANCE.md` |

Everything else in this repo is Alex's own work: `3d-modeling`, `archeologist`, `browser-control`, `diagrams`, `lucide-icons`, `procedures`, `project-management`, `testing`, `visual-design`, `writing`. `lucide-icons` is guidance only and copies no glyphs; the 81 Lucide glyphs stay in `visual-design` (`scenes/assets/glyphs.json`). The former `handoff` skill is retired: the harness injects concise repo handoff guidance for root sessions (see [harness](../harness/README.md)). The former `terminal-report` skill is retired: its three report rules now live in `clients/opencode/AGENTS.md` and `clients/claude/CLAUDE.md`. `testing` is built from a CI prompt Alex supplied as a screenshot on 2026-11-24, extended to CD on 2026-11-25, with its tool facts researched and cited in its references; the prompt's author is not recorded. Similarly, `testing` (`references/manual-test.md`) is original writing that adapts mechanics from six public MIT/Apache-2.0 QA and audit skills, credited in `testing/references/manual-test.md`.

Two skills are neither copies nor Alex's own text. `rex` is a stub that `rex skill setup` writes, and its guide comes from the installed Rex CLI. `opencode-charts` is not in this checkout: it is a symlink into Alex's [acastro2/opencode-chart-tui](https://github.com/acastro2/opencode-chart-tui) repo, which is its source, and `scripts/skillcheck/policy.ts` records the one external path it needs.

Unverified candidates, recorded so they are not lost: `coding` shares one section with mattpocock/skills `tdd`, and `reviewer` shares its code layer with mattpocock/skills `code-review`; both matches are section-level only. `jev` shares distinctive guidance with typesafe-ai/skills but no verbatim text. The local sync tracks this table's sources and reports when an upstream moves ahead of the copy here.

## Install

Install and discovery live in the root `README.md` Skills section.
Run `./bin/setup-apply` from the repo root after you add or remove a skill.

## Skill anatomy

A skill is a folder with `SKILL.md` at its root. Several folders under `skills/` are not skills: `skills/upstream-steering/` holds local overlays, and `skills/_upstream/` holds pristine submodule sources. The linter, build and check tooling live in `apps/skills/main.ts` and root `scripts/` (`scripts/skillcheck/`, `scripts/skills_build.ts`). `skills/.build/` is generated and ignored. The built-skill manifest is root `upstreams.json`, not a file under `skills/`. Specs live in `docs/specs/`.

```
skills/
├── <local-skill>/          # Alex-owned or non-submodule skill
├── _upstream/<repo-dir>/   # Pristine git submodules (never edit)
├── upstream-steering/<skill>/
│   ├── add/                # Whole-file overrides copied over the built skill
│   └── patch/*.patch       # Unified patches applied in lexical order
└── .build/<skill>/         # Generated merged skill folders (gitignored)

upstreams.json              # At repo root: skill -> repo, submodule, path

skill-name/
├── SKILL.md        # Entry point: YAML frontmatter (name, description) + instructions
├── scripts/        # Code the agent runs while doing the skill's job
├── references/     # Docs loaded into context only when needed
├── assets/         # Templates, icons, fonts
├── agents/         # Host metadata or subagent instructions
├── tests/          # Evals, grades, and development tooling, such as audit metrics
└── evals/          # Eval prompts, expectations, and a safe-run README
```

## Skill creator

`skills/.build/skill-creator/SKILL.md` routes structure work to OpenAI's creator and evaluation work to Anthropic's creator. Both are built from submodules into `skills/.build/skill-creator/vendor/` (`skills/_upstream/openai-skills` at `skills/.system/skill-creator`, `skills/_upstream/anthropics-skills` at `skills/skill-creator`), with sources, commits, and licenses in `skills/.build/skill-creator/vendor/PROVENANCE.md`. Their entry files are renamed to `CREATOR.md` by an upstream-steering patch, because OpenCode would otherwise register them as separate skills. Do not edit files inside `vendor/`. To update them, move the submodule pins and follow the Refresh section of `PROVENANCE.md`.

## Development and validation

Run these commands from the repo root:

Required:

```bash
bun install --cwd apps/skills --frozen-lockfile --ignore-scripts   # once per checkout, and after apps/skills/bun.lock changes
pre-commit install                    # once
bun scripts/skills_build.ts           # build upstream-backed skills into skills/.build/
bun scripts/validate_skill_graph.ts   # mandatory graph check
pre-commit run --all-files            # root pre-commit, before every commit
```

Run the install from the repo root once per checkout, and after `apps/skills/bun.lock` changes, before the full check, the direct CLI, the graph check, or pre-commit. It installs the pinned `yaml` 2.9.1 for YAML 1.1 frontmatter inside `apps/skills`; root, `cli`, and `harness` dependencies do not change.

The full check is `bun apps/skills/main.ts check`. It requires the installed pinned app dependencies and initialized submodules, and builds the upstream-backed skills itself. It checks all local skills and each unique skill declared in root `upstreams.json`. If a prerequisite is missing, it fails and prints the command to run. On success it prints `PASS: 2 step(s)`. CI calls the same command in the `skills` job after the same install.

`bun scripts/skillcheck/cli.ts` keeps targeted mode: pass skill folders to check only those skills. It checks each skill's frontmatter, that the folder name matches `name`, and that relative links between skills resolve. The pre-commit hook runs it without paths for every skill. Direct invocations need the install, and untargeted runs and the graph check need built outputs (`bun scripts/skills_build.ts` first):

```bash
bun scripts/skillcheck/cli.ts                                # every skill
bun scripts/skillcheck/cli.ts skills/prompting skills/coding   # named skills, targeted mode
bun scripts/skillcheck/cli.ts --list-rules                   # rule ids and reasons
```

`bun scripts/validate_skill_graph.ts` runs the same rules with the graph output. This validation needs no PyYAML, Python, or uv. The repo keeps one E2E test, `mise run test` (`harness/tests/setup.test.ts`); it does not keep skill unit or integration test suites.

## License

Apache License 2.0. See [LICENSE.skills](../LICENSE.skills). That license applies only to `skills/` and these skill tooling files at the repo root:

- `apps/skills/bun.lock`
- `apps/skills/frontmatter.ts`
- `apps/skills/link_claude_skills.ts`
- `apps/skills/main.ts`
- `apps/skills/package.json`
- `apps/skills/readiness.ts`
- `apps/skills/run_triggers.ts`
- `apps/skills/upstream_audit.ts`
- `scripts/link_claude_skills.ts`
- `scripts/run_triggers.ts`
- `scripts/skills_build.ts`
- `scripts/upstream_audit.ts`
- `scripts/validate_skill_graph.ts`
- `scripts/skillcheck/cli.ts`
- `scripts/skillcheck/core.ts`
- `scripts/skillcheck/index.ts`
- `scripts/skillcheck/model.ts`
- `scripts/skillcheck/policy.ts`
- `scripts/skillcheck/rules.ts`
- `scripts/skillcheck/text.ts`

It does not license the rest of this repo, including other files in `scripts/`. The `yaml` 2.9.1 parser locked in `apps/skills` is third-party code and keeps its own license; this list does not relicense it.
