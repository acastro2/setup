# alex-skills

Skills for Claude Code and OpenCode: instruction packs that teach an agent what it cannot know on its own.

## What belongs here

A skill stays in this repo only if it holds facts the model cannot know:

- **How to use a tool**: a CLI, an API, its flags and limits.
- **Alex's systems**: his boards, vault, devices, and workflows.
- **Alex's taste**: his voice, his coding rules, how he reviews.

Generic method (how to do TDD, how to debug, how to grill a plan) does not belong here. Current models do that well without a skill, and every extra skill competes for the agent's attention.

The exceptions are the three skills that `improve-codebase-architecture` calls by name: they carry facts, not only method. `AGENTS.md` records why each one stays.

## Skills

| Kind | Skills |
| --- | --- |
| Tools | `search` (Context7, Exa, cited research files), `jev` (typed decisions), `m365`, `peekaboo`, `browser-control` (rules on top of the browse MCP), `browser-apple-events`, `archify`, `anatomy` (isometric SVG figures with a camera you can turn), `mesh-measure`, `printed-part-modeling`, `find-skills` (installs skills from the open ecosystem), `herdr`, `cf-cli`, `oreilly-answers`, `security-audit`, `unslop` |
| Library guides | `threejs-*` (13: fundamentals, geometry, materials, textures, lighting, loaders, asset-pipeline, animation, interaction, shaders, postprocessing, performance, react-three-fiber), `mcp-builder` (build MCP servers in Python or TypeScript) |
| Office files | `xlsx` (create, edit and analyze Excel workbooks with openpyxl and pandas; mandatory LibreOffice recalc and formula checks) |
| Alex's systems | `desk` (one daily run for promises, project upkeep and lessons), `triage` (one PR, review, chat ask or Jira ticket driven to live in production), `scribe`, `archeologist`, `ticket-writer`, `browser-cookie-auth`, `agent-creator`, `autoresearch`, `skill-creator`, `git-pull-acastro2`, `forge`, `rex`, `aws-sso-login`, `builder-demo` (a Builder Hub demo written as one `demo.json` shot list, built from `bumper.mjs` series intro/outro bumpers and per-step Gemini Omni clips pinned with `browse` screenshots, rendered with `render.mjs`) |
| Alex's taste and process | `alex-voice`, `coding`, `reviewer`, `improve-codebase-architecture`, `personal-finance-advisor`, `terminal-report`, `handoff`, `improve-cicd`, `ops-console-design` (one look for pages, slides, docs, charts and CLI output, with switchable brand color), `ops-console-scenes` (fast animated isometric scenes in that look, built from a script and checked by an audit) |
| Upstream dependencies | `codebase-design`, `domain-modeling`, `grilling` |
| Manual-only method | `untangle-codebase` (one-pass refactor of a whole codebase; generic method, kept because it never loads on its own) |
| Manual-only shortcuts into `coding` | `pr-description`, `prune-tests`, `manual-test` (thin wrappers: the content stays in `coding/references/`, one copy, and `coding` still loads it on its own) |

Each skill's `SKILL.md` frontmatter says what it does and when it loads. `agent-creator`, `improve-codebase-architecture`, `untangle-codebase`, `pr-description`, `prune-tests` and `manual-test` are manual-only: you type them.

The upstream dependencies come from [mattpocock/skills](https://github.com/mattpocock/skills), pinned as the `skills/_upstream/mattpocock-skills/` submodule. Local edits are steering overlays under `skills/steering/`: `grilling`'s routing exclusion and question-tool round format, and `improve-codebase-architecture`'s `scout` agent wording, `anatomy` drawing note, and `question` tool candidate prompt. The shared asking rule lives in `clients/opencode/AGENTS.md` and `clients/claude/CLAUDE.md`, not in each `SKILL.md`. `improve-codebase-architecture` calls `codebase-design` for its vocabulary, `domain-modeling` to keep `GLOSSARY.md` and ADRs current, and `grilling` at its grill step.

Upstream-backed skills are pristine git submodules under `skills/_upstream/<repo-dir>/`, pinned by `.gitmodules` and the parent index. `skills/upstreams.json` maps each built skill name to its submodule path. `bun skills/scripts/skills_build.ts` copies each submodule skill into ignored `skills/.build/<skill>/`, overlays `skills/steering/<skill>/add/`, and applies `skills/steering/<skill>/patch/*.patch` in lexical order. Never edit inside a submodule or in `.build/`.

A submodule carries the whole upstream repo on disk, but only the skills named in `skills/upstreams.json` are built, linked into `~/.agents/skills` or `~/.claude/skills`, or scanned. For example, `skills/_upstream/anthropics-skills/` holds 19 upstream skills, and only `mcp-builder` and `xlsx` are active. Never link or add a skill that is not in the manifest.

## Upstream provenance

More skills here derive from public sources than the upstream dependencies above. This table records every confirmed one, verified by content comparison on 2026-11-12 and re-audited against each upstream on 2026-11-13 and 2026-12-15 (matching text and structure, not names alone). The Pin column is the upstream commit or release the submodule is checked out at; "checked" means compared on that date, "copied" means refreshed from it. Migrated skills live in submodules under `skills/_upstream/`; local text edits live only in `skills/steering/`, and the shared asking rule lives once in the client rule files, never in `skills/*/SKILL.md`.

| Source | Skills | License | Pin | Notes |
| --- | --- | --- | --- | --- |
| [mattpocock/skills](https://github.com/mattpocock/skills) | `grilling`, `codebase-design`, `domain-modeling`, `improve-codebase-architecture` | MIT | `4cf254e` (copied 2026-12-15; `codebase-design` unchanged since `5863806`) | Submodule `skills/_upstream/mattpocock-skills`; steering patches for `grilling` and `improve-codebase-architecture`, and `agents/openai.yaml` removed by steering |
| [mattpocock/skills](https://github.com/mattpocock/skills) | `coding` (part 0 and the self-review step) | MIT | `implement` at `5863806`, folded in 2026-11-18 | Was the standalone `implement` skill, heavily rewritten on the upstream skeleton. Folded into `coding` on 2026-11-18 and no longer tracked by `upstream_audit.py`: almost all of it was already in `coding` and AGENTS |
| [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) | `coding` (part 2, "Make the smallest change that holds") | MIT | `ebd8654`, adapted 2026-11-24 | Rewritten in STE and folded into `coding`. Dropped its session levels and its rule to leave a test for new logic, which conflicts with `coding` part 2. Not in `upstream_audit.py`: it is adapted text, not a copy |
| [CloudAI-X/threejs-skills](https://github.com/CloudAI-X/threejs-skills) | `threejs-*` (all 13) | MIT | `0e18186` (checked 2026-11-13) | Submodule `skills/_upstream/threejs-skills`, the current r186 edition; steering patch rewords one sentence in `threejs-performance` for a skillcheck finding (`ebdd128`) |
| [vercel-labs/skills](https://github.com/vercel-labs/skills) | `find-skills` | MIT | `589a555` (copied 2026-12-15) | Submodule `skills/_upstream/skills-vercel`; no local edits |
| [anthropics/skills](https://github.com/anthropics/skills) | `mcp-builder` | Apache-2.0 | `e4bb5d9`, copied 2026-11-25 | Submodule `skills/_upstream/anthropics-skills`; no local edits |
| [anthropics/skills](https://github.com/anthropics/skills) | `xlsx` | Apache-2.0 | `e4bb5d9`, copied 2026-12-20 | Submodule `skills/_upstream/anthropics-skills`; file set matches upstream 1:1 (`SKILL.md`, `LICENSE.txt`, `scripts/`), no local edits. `scripts/office/` is shared with the upstream `docx` and `pptx` skills |
| [openai/skills](https://github.com/openai/skills) and [anthropics/skills](https://github.com/anthropics/skills) | `skill-creator` | Apache-2.0 | See `skill-creator/vendor/PROVENANCE.md` | Both creators vendored as pinned copies; see `skill-creator/vendor/PROVENANCE.md`. Local security patches to `vendor/claude/` are recorded in `skill-creator/PROVENANCE.md`. The wrapper that routes between them is Alex's |
| [exa-labs/agent-skills](https://github.com/exa-labs/agent-skills), [exa-labs/exa-mcp-server](https://github.com/exa-labs/exa-mcp-server) and [upstash/context7](https://github.com/upstash/context7) | `search` | MIT | exa `0b6a56f` (checked 2026-12-15; latest release v2026.12.10-0b6a56f), context7 `703318e` (copied 2026-12-15); exa-mcp-server `bbe98d3` (checked 2026-12-15) | The router on top is Alex's; the bundled references adapt Exa's `exa-search` and `exa-contents`; `references/context7.md` adapts Context7's `context7-cli` skill (upstream replaced `find-docs`) and keeps the non-interactive `npx --yes ctx7@latest` rule. Three sections of `references/exa-agent.md` (run plan, agent-or-script, coverage check) adapt the `exa-agent` skill from exa-mcp-server, the source of the official `exa@claude-plugins-official` plugin; its 3-line `search` skill is not taken. exa-mcp-server changed only the exa-agent frontmatter name after the old pin. One section comes from mattpocock/skills `research`, credited in the file |
| [openclaw/Peekaboo](https://github.com/openclaw/Peekaboo) | `peekaboo` | MIT | v4.9.12 `80110f0`, copied 2026-12-15 | Upstream file plus local edits (description suffix, speed-router section) and `peekaboo/scripts/pb-route`; see `peekaboo/PROVENANCE.md`. Installed CLI matches 4.9.12 |
| [tt-a1i/archify](https://github.com/tt-a1i/archify) | `archify` | Apache-2.0 (release zip; `LICENSE-MIT` preserves the historical MIT grants) | v3.3.5 release zip SHA-256 `9bd02384…`, copied 2026-12-15 | Copied from the release zip (SHA-256 checked). Local edits: the anatomy exclusion in the description and the example title "Incident Handling Runbook"; the description is shortened to fit 1024 chars. Itself based on Cocoon-AI/architecture-diagram-generator (MIT) |
| [herdrdev/herdr](https://github.com/herdrdev/herdr) | `herdr` | Apache-2.0 | `ee5bfb5` (checked 2026-11-13) | Submodule `skills/_upstream/herdr`; no local edits |
| [anomalyco/browse](https://github.com/anomalyco/browse) | `browser-control` | MIT | `0f51721` on `dev` (checked 2026-11-13) | Condensed adaptation of the upstream `browse` skill. Upstream removed `cli/skills/browse` on 2026-11-14 (`9ba1ab0`); the local copy stays |
| [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) | `security-audit` | MIT | `8304034` (copied 2026-12-15) | Submodule `skills/_upstream/security-audit-skill`; steering overrides `DELEGATION.md`, `delegate/run-agents.cjs`, and `delegate/run-agents.test.cjs` for OpenCode 2.x support. `skillcheck/policy.py` marks `SKILL.md` upstream and lists `containers/README.md` as an external path in the upstream repo |
| [uditgoenka/autoresearch](https://github.com/uditgoenka/autoresearch) | `autoresearch` | MIT | Trim of v2.3.0; screen-cmd from `66b3d57`, copied 2026-11-13; v2.3.01 checked 2026-12-15 | Not karpathy/autoresearch: this is Udit Goenka's generalisation of that concept. Local copy trims 14 commands to 2 and ships only `screen-cmd`; its `screen-cmd` and its tests (`tests/test_screen_cmd.sh`) come from the bypass fix `66b3d57`. The v2.3.01 orchestrator fix is in code intentionally cut, so shipped `screen-cmd` is unchanged |
| [vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills) | `coding` (`references/web-interface.md`) | MIT | `web-design-guidelines` at `1a2c79d`, folded in 2026-11-18 | Was the standalone `web-design-guidelines` skill, copied 2026-11-17; rewritten as a coding reference on 2026-11-18. It fetches its rules live from vercel-labs/web-interface-guidelines `command.md` on every run, so the rules are not pinned |
| [caldoai/skills](https://github.com/caldoai/skills) | `coding` (`references/prune-tests.md`) | MIT | `026b1b3`, copied 2026-11-18 | Byte-identical to upstream `skills/prune-tests/SKILL.md`, frontmatter included. `coding/SKILL.md` runs it on the tests a change touches before the work is called done. Not in `upstream_audit.py`: the audit compares whole folders, and this is one file inside `coding` |
| [caldoai/skills](https://github.com/caldoai/skills) | `untangle-codebase` | MIT | `d5b68da`, copied 2026-12-01 | Submodule `skills/_upstream/caldoai-skills`; no local edits. `disable-model-invocation: true` is kept, so it runs only when called by name |
| [heydamir/unslop](https://github.com/heydamir/unslop) | `unslop` | CC BY 4.0 | `896748a`, copied 2026-12-15 | By Damir Sokolovsky, credit kept in the skill. Local edit: the anatomy routing in `references/visuals.md`. `agents/openai.yaml` is left out. Includes new `references/cjk.md` and `references/rtl.md`; both are in `skillcheck/policy.py` standalone so the shared credit line is allowed |
| [wheresryan22/anatomy](https://github.com/wheresryan22/anatomy) | `anatomy` | MIT | `1482e84`, copied 2026-11-17 | Picked over isoscene in a camera bake-off on 2026-11-17: the camera azimuth is one parameter, and shading, occlusion and face text follow it. Copied from the tarball at that commit without `.github/`, images, video and the example PDFs (about 14 MB of generated output). isoscene (cintelis, no license) was retired the same day and moved out of the repo |
| [lucide-icons/lucide](https://github.com/lucide-icons/lucide) | `ops-console-scenes` (`assets/glyphs.json` only) | ISC | `lucide-static` 0.460.0, extracted 2026-12-02 | 81 icons kept as inner SVG markup for tile tops. License text in `assets/LUCIDE-LICENSE.txt`. The rest of the skill is Alex's own work |
| [earthtojake/text-to-cad](https://github.com/earthtojake/text-to-cad) | `cad`, `fea` | MIT | `5ee29e3` (Release 0.11.30), copied 2026-12-15 | Submodule `skills/_upstream/text-to-cad`; byte-identical to upstream `skills/cad` and `skills/fea`, no local edits. They teach the `cad` CLI (build123d models, DFM, interference, FEA); keep the pin equal to the installed `cad` version: the Mac `cad` CLI must move to 0.11.30. `skillcheck/policy.py` marks both as upstream and lists the three example project paths in `cad` as external |
| [pbakaus/impeccable](https://github.com/pbakaus/impeccable) | `impeccable` | Apache-2.0 | Engine `0.1.53` (tag `engine-v0.1.53` `34c5628`), copied 2026-12-15; see `impeccable/PROVENANCE.md` | Vendored copy with local security patches to `scripts/live-browser.js` (component preview HTML sanitization and hashed `sessionStorage` session tag), re-applied on this refresh; see `impeccable/PROVENANCE.md` |

Everything else in this repo is Alex's own work: `agent-creator`, `alex-voice`, `archeologist`, `aws-sso-login`, `browser-apple-events`, `browser-cookie-auth`, `cf-cli`, `desk`, `forge`, `git-pull-acastro2`, `handoff`, `improve-cicd`, `m365`, `mesh-measure`, `ops-console-design`, `ops-console-scenes`, `oreilly-answers`, `personal-finance-advisor`, `printed-part-modeling`, `scribe`, `terminal-report`, `ticket-writer`. `improve-cicd` is built from a CI prompt Alex supplied as a screenshot on 2026-11-24, extended to CD on 2026-11-25, with its tool facts researched and cited in its references; the prompt's author is not recorded. One nuance: `personal-finance-advisor` is original writing, but its `references/UPSTREAM.md` pins four method references it borrows topics from. Similarly, `coding` (`references/manual-test.md`) and `manual-test` are original writing that adapt mechanics from six public MIT/Apache-2.0 QA and audit skills, credited in `coding/references/manual-test.md`.

Two skills are neither copies nor Alex's own text. `rex` is a stub that `rex skill setup` writes, and its guide comes from the installed Rex CLI. `opencode-charts` is not in this checkout: it is a symlink into Alex's [acastro2/opencode-chart-tui](https://github.com/acastro2/opencode-chart-tui) repo, which is its source, and `skillcheck/policy.py` records the one external path it needs.

Unverified candidates, recorded so they are not lost: `coding` shares one section with mattpocock/skills `tdd`, and `reviewer` shares its code layer with mattpocock/skills `code-review`; both matches are section-level only. `jev` shares distinctive guidance with typesafe-ai/skills but no verbatim text. The local sync tracks this table's sources and reports when an upstream moves ahead of the copy here.

## Install

```bash
git clone --recurse-submodules https://github.com/acastro2/setup.git ~/Developer/setup
cd ~/Developer/setup
./bin/setup-apply
```

`setup-apply` updates submodules when `.gitmodules` exists, runs `bun skills/scripts/skills_build.ts`, then links each local skill from `skills/<name>/` and each upstream-built skill from `skills/.build/<name>/` into `~/.agents/skills` and `~/.claude/skills`, one symlink per skill. It skips `_upstream`. OpenCode reads `~/.agents/skills`; Claude Code reads `~/.claude/skills`. Run it again after you add or remove a skill.

To link from the skills folder without `setup-apply`, run `scripts/link_claude_skills.sh`; it builds upstream skills first.

Do not point `~/.claude/skills` at this repo with one symlink. Claude Code syncs personal claude.ai skills into `~/.claude/skills/synced/`, and with a whole-folder link those copies land inside the repo, where OpenCode loads them as skills.

## Skill anatomy

A skill is a folder with `SKILL.md` at its root. Several top-level folders are not skills: `docs/specs/` holds the designs, `skillcheck/` is the linter the hook calls, `scripts/` holds repo tooling, `steering/` holds local overlays, and `_upstream/` holds pristine submodule sources. `.build/` is generated and ignored.

```
skills/
├── <local-skill>/          # Alex-owned or non-submodule skill
├── _upstream/<repo-dir>/   # Pristine git submodules (never edit)
├── steering/<skill>/
│   ├── add/                # Whole-file overrides copied over the built skill
│   └── patch/*.patch       # Unified patches applied in lexical order
├── upstreams.json          # Manifest: skill -> repo, submodule, path
└── .build/<skill>/         # Generated merged skill folders (gitignored)

skill-name/
├── SKILL.md        # Entry point: YAML frontmatter (name, description) + instructions
├── scripts/        # Code the agent runs while doing the skill's job
├── references/     # Docs loaded into context only when needed
├── assets/         # Templates, icons, fonts
├── agents/         # Host metadata or subagent instructions
├── tests/          # Tests and development tooling, such as audit metrics
└── evals/          # Eval prompts, expectations, and a safe-run README
```

## Skill creator

`skill-creator/SKILL.md` routes structure work to OpenAI's creator and evaluation work to Anthropic's creator. Both are vendored as pinned copies in `skill-creator/vendor/`, with sources, commits, and licenses in `skill-creator/vendor/PROVENANCE.md`. Their entry files are named `CREATOR.md`, because OpenCode would otherwise register them as separate skills. Do not edit files inside `vendor/`. To update them, follow the Refresh section of `PROVENANCE.md`.

## Development and validation

```bash
pre-commit install            # once
bun scripts/skills_build.ts   # build upstream-backed skills into .build/
pre-commit run --all-files    # before every commit
scripts/check.sh              # builds, then the rules and every offline suite (CI runs this)
```

Locally, run only the rules and the tests of the skill you changed, for example `python3 -m unittest discover -s coding/tests -p 'test_*.py'`. CI runs the full `scripts/check.sh` on every pull request.

The `skillcheck` hook runs `python -m skillcheck`, which checks each skill's frontmatter, that the folder name matches `name`, and that relative links between skills resolve. The hook installs PyYAML in its own environment; to run either it or `scripts/validate_skill_graph.py` (the same rules, same exit codes) by hand, use `uv run --with pyyaml python -m skillcheck`, because plain `python3` has no PyYAML.

## License

Apache License 2.0. See [LICENSE](LICENSE).
