# Skills maintenance rules

These detailed rules apply only to `skills/` and the root skill-build files `upstreams.json`, `skills/upstream-steering/`, and the moved skill tools listed in [skills.md](skills.md#license).
They do not govern the rest of this repo. The root `AGENTS.md` links here and keeps the direct-to-`main` exception for this repo.
Skill names below are under `skills/` unless a full path is given.

## What this repo is

Self-contained skills for Claude Code and OpenCode. Each folder under `skills/` with a `SKILL.md` is one skill.
`setup-apply` links each skill into `~/.agents/skills/` for OpenCode and `~/.claude/skills/` for Claude Code, one symlink per skill.
See the root `README.md` Skills section for install and discovery. See [skills.md](skills.md) for the inventory and provenance table.

Ownership is split: the host owns tools, skill discovery and invocation, and hook delivery; each skill owns its method and facts; the harness (`harness/`) owns cross-host guards, advisory reminders, and proof gates, and never replaces skill rules. A harness reminder that names a skill does not prove that skill was invoked.

## What belongs here

Keep a skill only if it holds facts the model cannot know: how to use a tool, Alex's systems, or Alex's taste. Do not add generic method skills (TDD, debugging, grilling); the model does those well, and each extra description competes in the skill list. The host discovers installed skills from each `SKILL.md` description and frontmatter; invocation is the separate choice to run one, by the model or by you. Before you add a skill, say which of the three it is.

The exceptions are the ones that carry facts, not only method:

- `codebase-design`, `grilling`, and `domain-modeling`, from
  [mattpocock/skills](https://github.com/mattpocock/skills) because `improve-codebase-architecture` calls them by name.
  `codebase-design` fixes the deep-module vocabulary, `domain-modeling` fixes the
  `GLOSSARY.md` and ADR formats, and `grilling` fixes the interview round format
  that skill uses at its grill step. They are pristine git submodules under
  `skills/_upstream/mattpocock-skills/`, pinned in `.gitmodules`. Keep local edits in
  `skills/upstream-steering/`: `grilling`'s routing exclusion and decision-tool rounds, and
  `improve-codebase-architecture`'s shorter intro, `scout` wording, `anatomy` note, and
  host decision-tool candidate prompt. Build them with `bun scripts/skills_build.ts`.

- `untangle-codebase`, from caldoai/skills (submodule `skills/_upstream/caldoai-skills/`,
  added at Alex's ask on 2026-12-01). It is generic method, but it is manual-only
  (`disable-model-invocation: true`): the host does not auto-invoke it, so it does not
  compete for attention. Keep that flag on every refresh; if upstream drops it, drop the skill.
- On 2026-12-30 `pr-description`, `slides`, `ticket-writer`, `alex-voice`, and `forge` were
  folded into `writing`; `improve-cicd`, `manual-test`, and `prune-tests` into `testing`
  (their shared references now live in `testing/references/`); and `desk`, `scribe`, and
  `m365` into `project-management`. There are no legacy `SKILL.md` files, and the `/desk`
  and `/bard` aliases are gone.

Do not widen this list without the same argument: name the fact the skill carries, or show
that the skill is manual-only.

**A skill carries its own code.** Anything a skill runs or reads to do its job lives in its
own folder: `scripts/`, `references/`, `assets/`. A path outside the repo is allowed only
for a work artifact the skill cites, such as an incident's evidence file, and the exact span
is recorded in `scripts/skillcheck/policy.ts` under `externalPaths`. Why: a skill that calls
`~/.claude/scripts/...` breaks the day that tree moves, and two copies of the same helper
drift apart. `research` was rebuilt this way on 2026-10-26, and `browser-control` now
holds its specialist guides and scripts.

**Never hardcode a model in a skill.** Name the role (scout, smart, or the host default), read the
model from the host config, and let the host route it; if the spawn tool exposes no override, omit
it. Why: the model changes per host and over time, and a pinned model goes stale.

Follow [Asking me](../skills/prompting/references/session-rules.md#asking-me). The host binds
the tool in `clients/opencode/AGENTS.md` or `clients/claude/CLAUDE.md`. Keep the skill's
review or answer format, not a second asking section. See step 5 in `skills/reviewer/SKILL.md`.

## Upstreams

The "Upstream provenance" table in [skills.md](skills.md) lists every skill that comes from another repo. Keep it true.

Upstream-backed skills are pristine git submodules under `skills/_upstream/<repo-dir>/`, pinned to the commit in the `docs/skills.md` table. Never edit files inside a submodule. Root `upstreams.json` maps each built skill name to its submodule and path; only manifest-listed skills are built, linked, or scanned, never the other skills a submodule repo may contain (for example, `anthropics-skills` carries 19 skills and only `mcp-builder`, `xlsx`, and `skill-creator`'s Claude creator are active). An entry may also set `exclude` (path globs left out of the copy, checked per entry; a glob that matches nothing fails the build) and `into` (subfolder of the built skill). Several entries may name the same skill: all entries copy first, then that skill's upstream-steering applies once. `skill-creator` uses two entries into `vendor/codex` and `vendor/claude`. Local edits live in `skills/upstream-steering/<skill>/add/` (whole-file overrides) and `skills/upstream-steering/<skill>/patch/*.patch` (unified patches applied in lexical order with `git apply`); `bun scripts/skills_build.ts` copies each submodule skill into ignored `skills/.build/<skill>/`, overlays `add/`, and applies the patches. Local-only skills remain in `skills/<name>/`.

The six newest repos carry `update = none` in `.gitmodules`, so a plain `git submodule update` skips them; `bun scripts/skills_build.ts` (or `setup-apply`) fetches them with `--checkout --filter=blob:none`. Give a new submodule both `shallow = true` and `update = none`: without them git fetches every branch, 2.6 GB instead of about 190 MB.

Dependabot opens weekly gitsubmodule update PRs. CI rebuilds and scans the PR, and a person reviews it because a skill change edits agent instructions. The `skills/_upstream/text-to-cad` and `skills/_upstream/peekaboo` pins are ignored by Dependabot: their pin must match the CLI installed on the Mac.

- **Fetch before you judge.** Run `git fetch origin` and compare with `origin/main` before you call a commit, skill, or file missing. A stale or detached checkout is not the repo.
- **Always check the upstream first.** Before you edit, refresh, review, or report on a skill in the table, compare the submodule pin and `skills/upstream-steering/<skill>/` against the upstream's current default branch. Use `gh api`, not memory. Report the drift: our pin, upstream's latest release or commit, and what changed. Do not apply it until Alex picks.
- **Never edit a submodule.** Change `skills/upstream-steering/<skill>/add/` or `skills/upstream-steering/<skill>/patch/*.patch` instead, then run `bun scripts/skills_build.ts` and check `git submodule status` stays clean. Never use `--recursive` (Peekaboo has 5 nested submodules we must never download).
- **Keep local edits on a refresh.** Update the submodule checkout, build into `skills/.build/<skill>/`, then update the upstream-steering overlay. Compare built output with the upstream skill path; only the recorded upstream-steering edits may remain (and no per-skill asking section).
- **Record a pin on every refresh.** Write the upstream commit and date into the table row, or into the skill's own `PROVENANCE.md` or `UPSTREAM.md` where it has one. Stage the new gitlink in `skills/_upstream/<repo-dir>/` so `.gitmodules` and the parent index pin it.
- **New skill from another repo:** add the submodule under `skills/_upstream/<repo-dir>/`, add its entry to root `upstreams.json`, add upstream-steering if it has local edits, and add its row in the same change. To decide, count the long lines the two files share. Do not use a whole-file similarity ratio: it scores unrelated files of the same genre as matches.
- **Check a sync report before you repeat it.** Check each claim (commit, skill count, added, updated) against `git log origin/main` and the files.

### Resync upstreams

Run this when Alex asks to resync, re-audit, or refresh the upstreams. PR #8 (2026-11-13) is the worked example, and `docs/specs/upstream-refresh.md` is its plan.

1. **Start from main.** `git fetch origin`, then `git switch -c chore/upstream-refresh-<date> origin/main`.
2. **Audit.** `bun scripts/upstream_audit.ts --detail` compares every row with the upstream default branch by blob hash. It shows the upstream commits since our last local commit, and the SKILL.md diff with the shared asking section removed. Keep its `UPSTREAMS` list in step with the `docs/skills.md` table. `git submodule status` shows every submodule pin against its checkout. A difference is not drift by itself: archify pins its release tag (`v3.3.5`), so compare it with the latest release (`gh release list`).
3. **Sort each row:** current, local edits only, or behind. For each "behind" row, find the real source (tag, release asset, npm package) and the exact commit or version.
4. **Report and plan.** Show Alex the drift table, then write `docs/specs/upstream-refresh-<date>.md`: phases, source per skill, local edits to keep, a "done when" command each, and the decisions. Ask the decisions through the host decision tool. Change nothing until Alex picks.
5. **Move the pin.** Fetch and check out the chosen commit inside `skills/_upstream/<repo-dir>/`, then `git add skills/_upstream/<repo-dir>` to stage the new gitlink. Never edit files inside the submodule. Check a release asset against its published SHA-256.
6. **Update upstream-steering, build, and diff.** Run `bun scripts/skills_build.ts`. Move any upstream change that overlaps our local edits into `skills/upstream-steering/<skill>/add/` or `patch/*.patch`; diff `skills/.build/<skill>/` against the upstream path: only the recorded upstream-steering edits may remain.
7. **Prove code changes with a run.** When an upstream fix changes a script we ship, port the fix and prove it with a manual run or runtime probe. Do not add a skill unit test suite or a test step to `bun apps/skills/main.ts check`; this repo keeps one happy-path test only (`mise run test`).
8. **Keep upstream files pristine.** Submodule files stay byte-identical to upstream. When a pre-commit whitespace hook would rewrite an upstream file, add it to that hook's `exclude`. When skillcheck flags upstream prose for style, mark the files with `Policy.upstream` in `scripts/skillcheck/policy.ts`. Do not restyle upstream text; put local wording changes in upstream-steering patches.
9. **Record.** Update the Pin column in `docs/skills.md`, the skill's `PROVENANCE.md` or `UPSTREAM.md`, and the repo's handoff file (`HANDOFF.md`, root first then `docs/`; see [harness](../harness/README.md)).
10. **Gate and ship.** Once per checkout, and after `apps/skills/bun.lock` changes, run `bun install --cwd apps/skills --frozen-lockfile --ignore-scripts` from the repo root before local checks. Locally, the full check `bun apps/skills/main.ts check` (after the install; it builds upstream-backed skills from initialized submodules), root `pre-commit run --all-files`, the mandatory graph check `bun scripts/validate_skill_graph.ts` (or the direct checker `bun scripts/skillcheck/cli.ts`, including targeted mode with named skill folders), and `mise run test`, must pass. The install provides `yaml` 2.9.1 for YAML 1.1 frontmatter inside `apps/skills`; root, `cli`, and `harness` dependencies do not change. This validation needs no PyYAML, Python, or uv. The full check requires the installed pinned app dependencies and initialized submodules, checks all local skills and each unique skill declared in `upstreams.json`, and prints the missing prerequisite command. CI runs `bun install --cwd apps/skills --frozen-lockfile --ignore-scripts` in the `skills` job, then `bun apps/skills/main.ts check` on the PR, and prints `PASS: 2 step(s)`. Commit by area. pre-commit stashes unstaged files during a commit, so commit together any changes that depend on each other: a skillcheck policy with the copies it exempts, a hook exclude with the file it names. Push and open the PR as acastro2 (`GH_TOKEN=$(gh auth token --user acastro2)` for that one command). Write the body with `writing` (`skills/writing/references/pr-description.md`, the full standards, not the old `skills/coding/references/` forward), and confirm CI passes.

**Why:** On 2026-11-13 an agent called a correct sync report false, because its checkout was detached and 21 commits behind `origin/main`. The same agent first listed a skill as derived from another repo on a 0.81 character ratio, but the two files share 0 of 45 long lines. Pins were missing for most rows, so drift was visible only when someone checked by hand.

## Skill anatomy

```
skill-name/
  SKILL.md       # Required. Frontmatter: name, description; optional allowed-tools, license, disable-model-invocation
  scripts/       # Code the agent runs while doing the skill's job
  references/    # Markdown loaded only when the skill points to it
  assets/        # Static files (templates, images)
  agents/        # Host metadata or subagent instructions
  tests/         # Evals, grades, and development tooling such as audit metrics
  evals/         # evals.json, trigger-evals.json, files/, README.md (safe-run rules)
  LICENSE.txt
```

Repo-wide tooling lives in root `scripts/` and `apps/skills/`: `bun scripts/skillcheck/cli.ts` owns every skill rule and is the pre-commit hook (`--list-rules` lists the rules, and skill paths limit the check to named skills), `bun scripts/validate_skill_graph.ts` keeps the graph output over the same rules, `scripts/skills_build.ts` merges submodules with `skills/upstream-steering/` into `skills/.build/`, `bun apps/skills/main.ts check` requires the installed pinned app deps and initialized submodules, builds the upstream-backed skills, checks all local skills and each unique skill declared in `upstreams.json`, prints missing prerequisite commands, and prints `PASS: 2 step(s)` (CI runs it), `bun scripts/link_claude_skills.ts` builds and relinks Claude Code, `bun scripts/run_triggers.ts` runs trigger evals for one skill, and `bun scripts/upstream_audit.ts` compares the upstream-copied skills with their upstreams (see Upstreams); those scripts are thin stable entry points over the implementations in `apps/skills/link_claude_skills.ts`, `apps/skills/run_triggers.ts`, and `apps/skills/upstream_audit.ts`, and root `upstreams.json` is the built-skill manifest. This validation needs no PyYAML, Python, or uv. `skills/_upstream/` holds pristine submodule sources and `skills/upstream-steering/` holds local overlays. Evals, grades, and runtime probes for one skill go in that skill's `tests/` or `evals/`. Never edit `skills/_upstream/` or `skills/.build/`, and never fetch nested submodules.

## Key patterns

- **visual-design/** owns the look of a product or document. Use its `scenes/` folder for isometric system scenes. Keep the product's design first. Steer the installed specialists through `skills/upstream-steering/`, never by editing their submodules.
- **diagrams/** owns structure, evidence and diagram checks. `diagrams/references/pr-description-diagrams.md` holds the GitHub patterns and render check. The PR body standard stays in `writing/`.
- **writing/** owns text Alex shares with other people. `SKILL.md` selects the workflow. Keep voice, blog, Teams, docs, PR, slide, ticket, Jira and Forge rules in `writing/references/`, helpers in `writing/scripts/`, slide templates in `writing/assets/` and evals and grades in `writing/tests/`. The PR body gate admits a structured `--body-file` or the legacy session path signal for `writing/references/pr-description.md`; old `coding/references/` links do not match, and the signal is not proof. Read the installed file itself for the standard. Real excerpts stay in Alex's private vault.
- **project-management/** owns Alex's work runs: promises, prep, project management, lessons, transcripts, Jira/Confluence and read-only M365. The former `desk` work is at the root, with `scribe/` and `m365/` nested under it.
- **procedures/** owns Alex's unowned system how-tos: AWS SSO login, Git as acastro2, and repeatable procedure records. Its private state is `${XDG_STATE_HOME:-$HOME/.local/state}/procedures`; it never stores raw session IDs, prompts, credentials, URLs, or commands, and it never saves or changes a skill without Alex's approval.
- **testing/** helps agents reason from evidence, check behavior manually, run targeted checks, assess written tests and audit CI/CD. [Coding part 3](../skills/coding/SKILL.md#3-prove-it-by-hand) alone decides which automated tests to add, keep or prune. Apply it before the upstream pruning checklist. Keep upstream exceptions in `skills/upstream-steering/`, not the pinned copies.
- **skill-creator/** routes to the pinned OpenAI and Anthropic creators built from submodules into `skills/.build/skill-creator/vendor/`. The vendored files are read-only, and their entry file is `CREATOR.md` so OpenCode does not register them as skills.
- **reviewer/**, **research/**, and **jev/** serve other skills too: `coding` reviews its own diff with `reviewer`, any skill that looks something up uses `research`, and eval grading uses `jev/references/eval-grading.md`.

## Working with skills

- When you create or edit a skill, follow `skills/.build/skill-creator/SKILL.md`. Write eval JSON in the format of `skills/.build/skill-creator/vendor/claude/references/schemas.md`.
- Skills that produce prose reference `../writing/SKILL.md`; blog skills also reference `../writing/references/alex-blogger.md`.
- In a `SKILL.md`, never write a dollar sign followed by a digit: Claude Code replaces it with the skill's arguments. Write `USD 0.10`.
- Before you commit, run the mandatory graph check and root `pre-commit run --all-files`; [skills.md](skills.md#development-and-validation) has the exact commands. CI runs the full check `bun apps/skills/main.ts check` on every PR.
- A clean worker snapshot has no ignored `skills/.build/` directory. Run `bun install --cwd apps/skills --frozen-lockfile --ignore-scripts` from the repo root once per checkout, and after `apps/skills/bun.lock` changes, before the full check, the direct CLI, the graph check, or pre-commit. Targeted mode still works: use `bun scripts/skillcheck/cli.ts skills/prompting skills/coding` for a snapshot that changes those two local skills. In the release checkout, run `bun scripts/skills_build.ts` before the untargeted direct CLI and the graph check, because they read built outputs; the full check builds skills itself. Both checks must pass.
- After you change upstream-steering, run `bun scripts/skills_build.ts`. After you add or remove a skill, run `bun scripts/link_claude_skills.ts` (it builds first) and update the inventory in `docs/skills.md`.

## The harness

`harness/` is the guard that runs on every Claude Code and OpenCode tool call: hooks in the host, one `decide()` core. What it must meet, what is still open, and its targets: `docs/specs/harness-safety.md`. Design history: `docs/specs/harness-evolution.md`.

- **Never write in the main checkout.** The guard denies it (`main-checkout-write`). Work in a worktree; push from there.
- **A code change reaches the hooks only through an apply.** From your worktree call `harness_request` (or `request()` in `harness/src/proof/apply.ts`), show Alex the review, then call `harness_apply` directly: it asks Alex itself through MCP elicitation and acts on his Accept (a grant is never the agent's own call). If elicitation is unavailable, Alex can approve on the harness page or with `harness approve <sha8>` in a terminal. Never ask him to type `HARNESS-OK`. Run the replay diff (`src/eval/replay.ts diff`) before you request: a guard change must change few real decisions, and you read every one that changes.
- **One happy-path test only.** The repo keeps one test, `harness/tests/setup.test.ts`, and `mise run test` runs it through `mise-tasks/test`. Do not add harness, skill, or client test suites. Prove other changes with one manual run or a runtime probe and paste the output.
- **Never touch the real ledger.** Pass a temp `HARNESS_STATE_DIR` in every probe and test run.
- `harness-serve` runs the applied copy through `harness/bin/harness-serve-run`, which resolves `~/.local/state/harness/current` at every start, and `apply` restarts the unit itself (detached). So an apply is the only step for the dashboard and the jobs too; do not pull or reinstall by hand.

## Evals

- When a skill has `evals/evals.json`, run its evals after a behavior change. Read the skill's `evals/README.md` first.
- If `skills/<name>/evals/trigger-evals.json` exists, run `bun scripts/run_triggers.ts --skill <name> <out-dir>` from the repo root. The runner starts each query in its own process group with `--strict-mcp-config` and `--tools "Skill,Read"`.
- Run every `claude -p` eval with `--strict-mcp-config --tools "Skill,Read"`, each in its own process group, and check that nothing is left running. Why: near-miss prompts name real systems ("query snowflake…"), and with normal tools the model runs them.
- Count words, items, and exact strings in code. Grade yes-or-no expectations with Jev (`jev/references/eval-grading.md`), and send only the unsure ones to an LLM grader.
- Put eval workspaces under `~/.agents/skill-workspace/alex-skills/`, never in this repo: OpenCode scans nested `SKILL.md` files even in ignored folders, so an in-repo snapshot can replace a live skill.
- `evals/` is in `.gitignore`. Commit eval files with `git add -f`.
