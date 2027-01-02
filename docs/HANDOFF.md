# HANDOFF: setup skills

Updated: 2027-01-02, HEAD [353b3ef](https://github.com/acastro2/setup/commit/353b3efc7f1ae8700ad2c4470341c773c385db43)

## OpenCode subagent skills (2027-01-02)

State: Only 7 of 44 verifiers loaded a skill. All 8 builders read the full installed `coding/SKILL.md` before editing. The audit counted completed tool calls, not claims. The current reminder does not block work.

The `worker-skills` rule now blocks a child until its skills are loaded. `general` needs `coding` and `testing`. `verifier` also needs `reviewer`. The role files ask for the same loads first. See the [rule and its limits](specs/harness-safety.md).

Checked on the branch: the type check, format check and `mise run test` passed. Replay matched all 198 labeled and 5,000 recorded decisions. A probe through the OpenCode plugin hooks covered cold starts, partial and failed reads, reused call ids, compaction, other roles and rule modes. Fresh live children are not checked yet.

Next:

1. Get a fresh independent review of the branch, then push `main`.
2. Get separate approval for the host update and for the harness activation. Do not restart active sessions.
3. Start one fresh `general` and one fresh `verifier` child. Confirm that the required loads come first in each journal.

## Cleanup verification (2027-01-02)

State: `bun apps/skills/main.ts check` and `bun scripts/validate_skill_graph.ts` passed for 18 local and 17 built skills. The scanner found no new high or critical findings. The linker created 35 links in a temporary home and changed none on the second run.

Use the [current checks](skills.md#development-and-validation) and [Bun tool commands](skills-maintenance.md) instead of the retired shell and Python commands in older notes.

The [hosted checks](https://github.com/acastro2/setup/actions/runs/53260503873) and both installed skill checks passed. The installed audit command rejects a second group of skill names after `--json` with exit 2, as the old command did.

[Harness checks](https://github.com/acastro2/setup/actions/runs/53263079956) passed. Replay matched all 198 decisions. After approval, the live harness removed `cleanup-skill-tools` and `cleanup-validation` without prompting. Each had 12 populated submodules. Both commands returned `head_in_default` and exit 0. A dry sweep selected only the two clean fixtures out of 13.

## Plan-only requests (2027-01-01)

Use [coding](../skills/coding/SKILL.md) to map what a change would break, even when no edit is planned. Start a UI polish plan with [visual-design](../skills/visual-design/SKILL.md) before `impeccable`. For broad requests, read the [swarm rules](../skills/prompting/references/swarm.md) before planning. A single caller lookup or button adjustment stays direct.

Check in fresh sessions without naming a skill. Ask for an impact map across packages or a polish plan across screens and themes. Verify which skill loaded, not just the worker counts in the answer.

## Lucide icons skill (2027-01-01)

`skills/lucide-icons/SKILL.md` is a standalone local skill for accessible interface icons. [visual-design](../skills/visual-design/SKILL.md) loads it by default for interface design. Lucide icons cue navigation, actions and status with visible labels; familiar named icon-only buttons keep an accessible name and a 44px target, and only stateful buttons carry state attributes. Status uses Lucide icons with its word and color, replacing the old text-symbol rule in `skills/visual-design/references/developer-targets.md`. The visual-design motion rules are unchanged. `docs/skills.md` lists the skill as Alex's own work.

Check: `PYTHONPATH=scripts uv run --with pyyaml==6.0.4 python -m skillcheck`.

## Client and skill rules

On 2027-01-01 Alex approved the [routing-only guard](https://github.com/acastro2/setup/commit/b4fbfafb839dc23669b048b8a51398ebba5b01e6) on top of [8b9f52e](https://github.com/acastro2/setup/commit/8b9f52e072995d70cdff295a760242dd0d01a8e2). We verified it on this Mac. Mechanical work checks the builder, not the CI watcher. The live OpenCode agent list and builder session records agreed. The guard rejected eight invalid cases in each profile.

Both clients use the [shared consent rules](../skills/prompting/references/session-rules.md). [Triage](../skills/triage/SKILL.md) owns merge readiness. The root owns broad history searches and report files. [Project management](../skills/project-management/SKILL.md) owns Microsoft 365 routing and separate authorization for private upload, sharing and draft creation. The MCP builder changes live in `skills/upstream-steering/`, not the upstream checkout.

Checks: `bun scripts/skills_build.ts` built 17 skills. `PYTHONPATH=scripts uv run --with pyyaml==6.0.4 python -m skillcheck` and `mise run test` passed. Both temporary profiles linked 34 skills per client. Repeating the install made no changes.

## Private terminal reports

Both client guides load `skills/prompting/references/session-rules.md` for private report limits. Check fresh sessions without a global reload.

## Test value and mockability (2027-01-01)

Keep dependencies injectable and mockable even with one implementation and no tests. [Coding part 2](../skills/coding/SKILL.md#2-make-the-smallest-change-that-holds) owns that standard. Part 3 sets the same three checks for adding, keeping and pruning automated tests. Agents can use `testing` without asking. Only an independent writer edits tests in scope. A failed test is evidence, not a cleanup target.

The five patches in `skills/upstream-steering/*/patch/0003-test-value.patch` change advice, not pins. Rebuild with `bun scripts/skills_build.ts`. Check both host guides, both builders and the applied `HARNESS-CONTRACT v1` footer. Sync does not activate a harness change. Use the separate approval path in [skills maintenance](skills-maintenance.md#the-harness).

## Shared skill swarms (2027-01-01)

Eight skills now use [one read-only swarm](../skills/prompting/references/swarm.md) for broad work. Alex chose the research defaults. The parent keeps writes, approvals and final checks.

Both clients resolved all eight links in a temporary home. A second setup apply made no changes. A two-scout review and one synthesis ran in OpenCode. A routing check planned 30 + 20 by default and 30 + 1 for `--lanes 31`. It did not launch 50 agents.

## Harness completion checks (2026-12-31)

All five fixes are live on this Mac. They keep proof with the right task and retry lost PR notices.

| Check | Expected behavior |
|---|---|
| Worker commands | Run the exact checks in order. Reject unclear mappings before launch. |
| Worker identity | Keep each worker in its registered checkout even when replies arrive in reverse order. |
| PR notices | Retry only failed deliveries, even when GitHub is offline. Report a new commit that fails the same check. |
| Poll limits | Block the third poll of the same target in ten minutes. Denied calls do not extend the window. |
| Goal reporting | Count proof only for the user prompt it answers. Ignore quoted verdicts and incomplete replies. |

To check the installed copy, run:

```sh
readlink ~/.local/state/harness/current
cd ~/.local/state/harness/current/harness
bun test tests/worker-pending.test.ts tests/waker-next-step.test.ts tests/poll-loop.test.ts tests/self-eval-evidence.test.ts
```

The path ended in `76e3c2357763ce6f42d8d05c3ed8cd37560ee60e`. All 55 tests, 13 separate probes and eight replays passed.
The [CI run](https://github.com/acastro2/setup/actions/runs/53018753640) passed. Use synthetic inputs for the [replay checks](../harness/HANDOFF.md), never live tasks.

`harness_query(report="self_eval", days=1, limit=1)` reported 29 goals: 5 with proof, 1 failed and 23 unknown.
Check that `goals.started` equals `successes + failed + unknown`. These are not session totals or proof that more users finished their tasks.

## Skill tooling at repo root (2026-12-31)

Run skill tools from the repo root. Build first because the checker follows links into `skills/.build/`.
`bun scripts/skills_build.ts` built 17 skills. `PYTHONPATH=scripts uv run --with pyyaml==6.0.4 --with pytest==9.2.0 python -m pytest -q scripts/tests` passed all 34 tests.

The demo skill is now `skills/video-generation/`. Existing `demo.json` files still work.
An isolated `./bin/setup-apply --home <temporary-home> --profile home` linked every managed skill per client. A second run made no changes.

## Video generation (2026-12-31)

Record real actions for demos. For creative shots, match the action across cuts. Both use [one shot list](../skills/video-generation/SKILL.md).

Run `node skills/video-generation/bin/render.mjs /path/to/demo.json` twice. The second run prints `reuse:` for each unchanged shot. The renderer checks inputs before encoding and warns about black frames and muted audio. Move `out/scenes/` aside for a clean rebuild.

Offline checks on 2026-12-31 caught three planted gaps and none in the clean clip. Changing one source reused three shots and matched a clean render. With `rsvg-convert` 2.60.0 and DejaVu Sans, captions fit portrait, square and both landscape sizes. Cards and captions need `rsvg-convert` on `PATH`. Plain clips do not.

## Jev

2026-12-31: [Jev](../skills/jev/SKILL.md) can repeat a wrong answer in both option orders. Its confidence can also cross the cutoff on identical requests. The [grading guide](../skills/jev/references/eval-grading.md) shows why to keep the original result. Routing and thresholds did not change.

## Prompting

`skills/prompting/SKILL.md` links to [Jev](../skills/jev/SKILL.md) when no rule or user choice selects the skill or agent. Keep the decision rules in Jev so other skills can use them without loading prompting.

The [prompting skill](../skills/prompting/SKILL.md) runs a separate scout without tools when a supplied-record check needs privacy or a strict reply. The parent must choose safe fields. The helper cannot detect secrets in free text.

The [scanner flagged the test launcher](https://github.com/acastro2/setup/actions/runs/52951086590). Keep the direct Bun call to `skills/prompting/scripts/scout.ts` and the fake clients on the test path. Run `bun test ./skills/prompting/tests/scout.test.ts` and `bun cli/skill-scan.ts`. Expect four passing tests and no new high or critical findings.

After `bin/setup-sync`, replay the first line without `Prompt:` in a fresh session. Check the scout input and result with synthetic labels only. Parse **all** visible parent text, not just the last message. On 2026-12-31, all 44 replays gave the expected decisions. All 12 strict handoffs returned one correct JSON object. No excluded label appeared in the six private requests or scout replies.

## Skills docs at the setup root (2026-12-31)

State: the old standalone skills docs now live at the setup root. Inventory and provenance: `docs/skills.md`. Detailed rules: `docs/skills-maintenance.md`. This handoff: `docs/HANDOFF.md`. Specs: `docs/specs/`. Postmortems: `docs/postmortems/`. Review rules: root `REVIEW.md`. License for `skills/` and the moved skill tools listed in `docs/skills.md#license` only: root `LICENSE.skills`.
Layout: root `upstreams.json` is the built-skill manifest. Local edits live in `skills/upstream-steering/<name>/add/` and `skills/upstream-steering/<name>/patch/`. Root `scripts/` holds the skill tooling (`scripts/skillcheck/` included), `apps/skills/` holds the check entry point (`apps/skills/main.ts`) and its lock for `yaml` 2.9.1 (`apps/skills/package.json`, `apps/skills/bun.lock`) for YAML 1.1 frontmatter, and `skills/_upstream/` and `skills/.build/` keep their roles.
The isolated install removed the retired advisor from both clients. A second run made no changes. See the [Skills section](../README.md#skills) for the install and layout rules.
Local check from the repo root: run `bun install --cwd apps/skills --frozen-lockfile --ignore-scripts` once per checkout, and after `apps/skills/bun.lock` changes, before the local check, the direct CLI, the graph check, or pre-commit (it installs `yaml` 2.9.1 for YAML 1.1 frontmatter inside `apps/skills`; root, `cli`, and `harness` dependencies do not change), then `bun apps/skills/main.ts check` (it builds upstream-backed skills, then runs skillcheck, and prints `PASS: 2 step(s)`), or `bun scripts/skills_build.ts` then `bun scripts/skillcheck/cli.ts` for direct skillcheck (targets and `--list-rules` too), or `bun scripts/validate_skill_graph.ts` for the same graph output, and root `pre-commit run --all-files` before a commit. This validation needs no PyYAML, Python, or uv. CI separately calls `bun apps/skills/main.ts check` from the repo root after the same install; it builds upstream-backed skills, runs skillcheck, and prints `PASS: 2 step(s)`.

Use `skills/procedures/` for Git as acastro2 and AWS SSO. Do not restore the old skill links.
The [repeat check](../skills/procedures/references/repeat.md#verify-it) uses a temporary state directory.
Both installed clients shared the same result: `first`, `seen`, `suggest`, `seen`.
The clients must reuse the same label. They do not read chat history or save steps without approval.

## 3D modeling (2026-12-30)

`skills/3d-modeling/SKILL.md` is the one local skill for web GLB/glTF models and 3D icons,
mesh measurement and repair, parametric printed parts, and Bambu Studio slicing.
The old `mesh-measure` and `printed-part-modeling` entries are folded into it as
`references/measurement.md` and `references/printing.md`; it carries the five old
references, `scripts/meshprobe.py`, `scripts/build_template.py`, and new focused
guides for web models, SVG logos, solid checks and one dual-output example.
Flat 2D-only work stays in `visual-design`; native CAD goes to `cad` and stress to
`fea`. Never start a print in Bambu Studio.

Check: `PYTHONPATH=scripts uv run --with pyyaml==6.0.4 python -m skillcheck` and
`uv run --with pyyaml==6.0.4 python scripts/validate_skill_graph.py`. The example
in `skills/3d-modeling/SKILL.md` should measure a 4.600 mm hole in a fresh directory.

The [badge check](../skills/3d-modeling/references/worked-example.md) ran in Brave
at desktop and emulated phone widths. Studio sliced 16 layers offline. It logged
`T65535` and also accepted an open mesh that the independent check rejected.
Do not treat slicer success as print approval. No device or printer test ran.

## Browser control and retired skills (2026-12-30)

`browser-control/SKILL.md` owns browser tasks. It loads the
browse MCP from the live host: OpenCode loads `browse:browse`, and Claude Code reads the MCP
resource `skill://browse/SKILL.md` when available. The `browse` CLI stays as the fallback.
Apple Events (`apple-events/guide.md`) apply only when Alex asks for them; cookie auth
(`cookie-auth/guide.md`) applies only to authorized automation after confirming service
scope. Neither is a fallback. No local copy of the browse instructions, timer, or submodule.

The retired manual agent-definition skill and Cloudflare CLI skill were removed, including
`cf-env.sh`. `scripts/check.sh` and both baselines point at the moved browser paths;
both upstream audit scripts skip the old browse path. The relay serves the current guide.

The live relay exposed the skill and resource. MCP and CLI each opened and closed
their own test tab. From `skills/`, rerun the 58 local checks on macOS:
`uv run --with pytest==9.2.0 --with requests==2.34.2 python -m pytest -q browser-control/cookie-auth/tests`
and `python3 -B -m unittest discover -s browser-control/apple-events/tests`.

## Visual design and diagrams

On 2026-12-30 Alex chose `/visual-design` and `/diagrams`. Keep the product's look
unless asked to change it. Use `writing` for shared words and `coding` before code.
Keep plain chat diagrams in the host. The PR body check still requires
`writing/references/pr-description.md`, not the diagram guide.

The [combined routes](https://github.com/acastro2/setup/commit/cdad6602fa22132ef2630c4e3227ddf8b213f877)
passed `skillcheck` for 25 local skills. All eight scenes passed at three widths.
Both clients loaded the new skills. All 13 Claude prompts passed after the
[chat fix](https://github.com/acastro2/setup/commit/79b5cfa40978aa59c0d8198f1ddf049201fa4b13).
Claude also syncs the retired names. Check OpenCode's skill permissions in
`clients/opencode/opencode.jsonc`, not just the list of registered skills.
Do not delete Claude's synced files.
From the repo root, run `bun scripts/skills_build.ts` and then
`bun skills/visual-design/scenes/scripts/build.mjs skills/visual-design/scenes/references/examples.js --audit`.
Both must exit 0. After sync, check `~/.agents/skills/` and `~/.claude/skills/`
for both new skills. The four specialists must use the builds under `skills/.build/`.
Do not restore the two old Ops Console skill links or move upstream pins to fix a patch.

## Project management and testing (2026-12-30)

`project-management/SKILL.md` routes meeting prep, promises, boards, reports and lessons.
The transcript and read-only Microsoft 365 procedures live in `scribe/guide.md` and
`m365/guide.md` inside that skill. Keep the private vault, cursors and auth cache in place.
Check `m365 --help` after `setup-sync`. Never replace an unrelated local command.
On a Mac with an old `skills/desk/curated.json`, keep that private file out of git.
Before running a board job, ask Alex to move it locally to `skills/project-management/curated.json`.
Never overwrite a ledger at the new path. Setup does not move private data.

`testing/SKILL.md` routes manual checks, pruning, test design and CI/CD work.
`coding/SKILL.md` still decides when to add a test. Do not weaken checks to meet a time budget.
With pinned submodules present, run `bun scripts/skills_build.ts` from the repo root,
then `PYTHONPATH=scripts uv run --with pyyaml==6.0.4 python -m skillcheck`.

For model changes use `clients/opencode/plugins/provider-profile.ts` in the setup repo.
Check the effective models with `opencode debug agents`. Do not pin models in skills.

## Research (2026-12-30)

Use `research/SKILL.md` for quick lookups, broad research, and measured improvement.
Load `grilling` by name to challenge assumptions or resolve open decisions. Keep it
available for `improve-codebase-architecture` too. Broad searches default to 50 scouts
in bounded batches, then one read-only `smart` synthesis. The host chooses the models.
Test improvements to the skill offline and ask before applying any change.

Check: `PYTHONPATH=scripts uv run --with pyyaml==6.0.4 python -m skillcheck skills/research && (cd skills && bash research/tests/test_screen_cmd.sh)`.
Expect 199 checks to pass. A refused command stops the loop.

## writing skill fold (2026-12-30)

`writing/SKILL.md` selects the workflow for text Alex shares. Use it for a team status update, not a private summary. Drafting never authorizes sending or uploading. Use Forge only for an explicit request or staged post. Publishing stays Alex's click.

Keep rules, helpers, templates and tests under `writing/`. Read `writing/references/pr-description.md` itself before a PR. The old `coding/references/` links do not satisfy the PR check.

Check: `PYTHONPATH=scripts uv run --with pyyaml==6.0.4 python -m skillcheck && (cd skills && python3 -m unittest discover -s writing/tests)`; `git diff --check`.

Gotchas:
- Do not recreate old `SKILL.md` files; hiding them with frontmatter does not work on both clients.
- Moved helper paths are updated in `scripts/lang-baseline.txt`; keep it in step with the scripts.

## skills build swaps, and the `SKILL:` line (2026-12-29)

Why: every Claude Code session start runs `setup-apply`, which rebuilt `skills/.build/` in place. A probe saw all 17 built skills missing for a moment, 5 of them without our patches, and 5 of 6 builds started together exited 1. What: `skills_build.ts` builds in a staging folder, compares each skill with the live copy, and swaps only what changed. A changed skill still has a very short gap between two renames. Also: the worker contract (`skills/coding/references/contract.md`, and the contract rule in both client rule files) has a `SKILL:` line with the path of `coding`; 30 of 30 test workers read it first with the line, 0 of 30 without.

Check: `bun scripts/skills_build.ts` twice; the second run must not change the inode of any folder in `skills/.build/` (`ls -id skills/.build/*`).

Do not build, all tested and killed on 2026-12-29: a `processes` index skill for the one-job skills (right skill in 62 of 96 runs, against 87 with the flat list; agents skipped the index in 38), names only in the Claude Code list (40 of 144, against 72), and a "load every skill this job needs" line (extra skills on 14 of 20 simple jobs, against 3). One short line per skill was safe on Haiku and Sonnet but missed the safety line on DeepSeek (81 of 96, against 87).

## submodule finish (2026-12-29)

State: branch `submodules-finish`, worktree `~/.worktrees/setup/submodules-finish`. Why: the last hand-made copies move to pinned git submodules plus steering, with built output byte-identical. What: added shallow submodules `skills/_upstream/{anatomy,unslop,peekaboo,archify,impeccable,openai-skills}` (anthropics-skills pin kept); root `upstreams.json` gained optional `exclude` globs (anatomy 24 files, archify 160, unslop 1) and `into` subfolders for `skill-creator` (`vendor/codex`, `vendor/claude`); upstream-steering holds patches (peekaboo, unslop, archify, impeccable security, skill-creator rename and Claude security) and `add/` overrides (LICENSE, PROVENANCE.md, pb-route, skill-creator wrapper); `--recursive` removed from submodule commands, `--checkout --filter=blob:none` added, and `update = none` set on the six new submodules (do not remove either: a plain update downloads 2.6 GB instead of about 190 MB); weekly Dependabot `gitsubmodule` updates added, ignoring `text-to-cad` and `peekaboo` (their pins must match the Mac CLI). `upstream_audit.{ts,py}` kept and reads migrated skills from `skills/.build/`. Check: `bun scripts/skills_build.ts && python3 -I ~/.local/share/research-swarm/2026-12-28-skills/submodules/compare.py .` (problems 0), `./scripts/check.sh` (PASS), `bun cli/skill-scan.ts`. Do not: never use `--recursive` (Peekaboo has 5 nested submodules), never edit `skills/_upstream/`, keep `text-to-cad` and `peekaboo` pins equal to the installed CLIs, and let a person review gitsubmodule PRs because a skill changes agent instructions.

## xlsx skill (2026-12-20)

State: branch `add-xlsx-skill`, worktree `~/.worktrees/skills/add-xlsx-skill`. Installs the official Anthropic `xlsx` skill from `anthropics/skills` at `e4bb5d9` (Apache-2.0) as `xlsx/`: `SKILL.md`, `LICENSE.txt`, and `scripts/` (`recalc.py`, OOXML validators). Only local edit was the asking block in `SKILL.md` (now global in the client rules). README skills and upstream rows, `scripts/skillcheck/policy.py`, and `scripts/upstream_audit.py` updated.

Next:
1. Review and merge the PR.
2. After merge, run `scripts/link_claude_skills.sh` to link `~/.claude/skills/xlsx`.

Gotchas:
- A synced xlsx copy already sits under `~/.claude/skills/synced/`; the top-level symlink adds a second `xlsx` skill there.

## peekaboo speed route (2026-12-20)

State: branch `peekaboo-speed-route`, worktree `~/.worktrees/skills/peekaboo-speed-route`. Adds `peekaboo/scripts/pb-route` and the `### Speed route (local edit)` section to `peekaboo/SKILL.md`; updates `peekaboo/PROVENANCE.md` and the README provenance row. `PB` defaults to the router; it adds `--no-remote` only to `app list`, `window list`, and `see --no-screenshot` in a local Aqua session. Screenshots and actions stay on the Bridge host. Checked 2026-12-20 by stub routing checks and live timings.

Measured on this Mac (v4.9.12, medians of 3 runs, with router): app list 0.14 s vs 0.35 s via bridge; window list 0.21 s vs 0.38 s; Finder AX tree 0.25 s vs 0.39 s; Finder window capture 0.58 s on bridge vs 0.83 s local.

Next:
1. Review and merge the PR.
2. After merge, confirm `peekaboo/scripts/pb-route app list --json` on main reports `local (in-process)`.

Gotchas and dead ends:
- The router is not live until the PR merges, because `$HOME/.agents/skills/peekaboo/scripts/pb-route` resolves in the main checkout.
- `verify` polls for stable state (~5 s) on both hosts; do not route it.

## knowledge vault to R2 (2026-12-18/19)

State: live. PR #115 merged as `ae35c6b` (`kb` CLI under `kb/`, skills `scribe`, `desk`, `archeologist`, `alex-voice` moved to `$(kb root)` with `kb pull`/`kb push`). Spec: `docs/specs/knowledge-base.md`, CLI: `kb/README.md`.

- **On this Mac:** `kb` is a symlink `~/.local/bin/kb -> ~/.agents/skills/kb/bin/kb`. Account id is in `~/.config/kb/config.json`; the token comes from `CLOUDFLARE_API_TOKEN` or the wrangler OAuth token. Working copy is `~/Knowledge`; state is `~/.local/state/kb/state.json`. Bucket `knowledge` is the source of truth; `knowledge-scratch` was only for probes (empty).
- **Moved:** Bard, Scribe, Evidence, Reports, `40 Writing/Voice`, `40 Writing/Forge Drafts` from the OneDrive Obsidian vault (source untouched, not deleted). First push to bucket `knowledge`: 1,617 uploads, 1,883 files adopted by etag, 0 conflicts, 18 min. Bucket lists 3,500 keys; `kb status` shows 3,500 state entries and 0 local changes. PR #116 added retries for transient R2 5xx/429 (one push died on a 502) and saves state every 25 uploads.
- **Working copy does not come from the source:** the three `..` renames exist only in `~/Knowledge` and bucket `knowledge`. The 17 dataless files are in neither.
- **17 dataless files:** under `Evidence`, OneDrive returned `EDEADLK`; `kb import` lists them. After they download, run `kb import` again (it also copies the three old `..` names back, so delete those three from `~/Knowledge` right away), then `kb push`.
- **Secrets skipped and listed, never copied:** `tbb-oscar.pem`, two `attachments/*.pem`, and the four files in `10 Work/credentials/`. Move them to a password manager and delete them from OneDrive yourself.
- **`..` in a file name cannot go through the Cloudflare API.** Three files were renamed before the push (see the spec); never re-import the old names from the source vault.
- **Open:** AI Search over bucket `knowledge` for cloud agents is not built. Forge's Flue service (`~/Developer/the-forge`) still reads the Obsidian vault. The harness apply path is broken separately: `current` points at the main checkout and `harness_request` fails with a hidden error.
- **Check:** `kb status --json` (local), `kb pull --dry-run` (remote changes, writes nothing), `python3 scripts/validate_skill_graph.py`.

## upstream refresh (2026-12-15)

State: branch `chore-upstream-refresh-2026-12-15`, worktree `~/.worktrees/skills/chore-upstream-refresh-2026-12-15`. Spec and drift table: `docs/specs/upstream-refresh-2026-12-15.md`.
Refreshed: `archify` v3.3.5 (release zip SHA-256 checked; description shortened to 1024 chars, anatomy exclusion + Asking + example title kept), `security-audit` `8304034` (1:1), `impeccable` engine `0.1.53` (both `scripts/live-browser.js` security patches reapplied; upstream dropped `reference/foundations.md`), `unslop` `896748a` (new `cjk.md`/`rtl.md`, anatomy edit kept, `agents/openai.yaml` still left out), `grilling` + `domain-modeling` + `improve-codebase-architecture` at mattpocock `4cf254e`, `find-skills` `589a555`, `peekaboo` v4.9.12, `cad`/`fea` Release 0.11.30, and `research/references/context7.md` from `context7-cli` at context7 `703318e`.
Held on purpose: `browser-control` (upstream removed `cli/skills/browse` on 2026-11-14), `research` (v2.3.01 orchestrator fix is outside the shipped `screen-cmd`), `lucide-static` glyphs (1.92.0 available, not refreshed).
Follow-up on the Mac: run `brew upgrade peekaboo` to v4.9.12 and update `cad` to 0.11.30 so installed CLIs match the pins.
Checks: `uv run --with pyyaml python -m skillcheck` PASS (65 skills), `pre-commit run --all-files` PASS, `node --check impeccable/scripts/live-browser.js` PASS, `node archify/bin/archify.mjs` help prints v3.3.5 commands, `node unslop/scripts/snapshot.mjs --help` prints usage. Security-audit Node tests: 535 pass, 2 fail only because upstream's `plan-units.test.cjs` and `advise.test.cjs` resolve the upstream repo-root `examples/sparse-checkout` fixture through `../../..` assuming a `skills/security-audit` nesting that this flattened repo does not use; the copied skill files are upstream 1:1.

## harness: Den VM session leases (2026-12-14)

State: worktree `/Users/acastro20/.worktrees/skills/den-session-lease` adds 900 s single-owner leases to `harness/src/transfer.ts` and migration `018_den_lease.sql`. `activate` creates a lease with a fresh random epoch. `harness transfer lease-status <session>` returns `{state, epoch, expiresAt}` in Unix ms; `renew <session> <epoch>` extends only a current unexpired unfrozen destination to `now + 900000` and rejects stale epochs and late renewal; `reclaim <session> <epoch>` works only for the exact expired destination at its stored epoch and rotates the epoch atomically into a fresh 900 s lease. Expiry blocks prompts and tools through `harness/src/policies/transfer.ts` and blocks normal transfer verbs on that session. The `lease` job in `harness/src/jobs/lease.ts` is registered at `*/5 * * * *` in `harness/src/jobs/jobs.ts`, runs through `startJobs()` in `harness-serve`, renews only current unexpired unfrozen destinations, marks overdue leases expired, and never revives an expired owner. Prior freeze rules remain; local sessions stay independent. Recovery limits: enforcement is per VM ledger and local clock with no offline global failover or cross-VM lease arbitration; an unavailable owner VM cannot be reclaimed from another VM, and recovery needs its destination ledger at the exact expired epoch or a fresh transfer. Not merged or applied live. Details: `harness/HANDOFF.md`. Check: `cd harness && bun test tests/den-lease.test.ts tests/den-transfer.test.ts tests/ledger.test.ts`.

## harness: Den VM session transfer (2026-12-14)

State: branch `den-vm-transfer` (worktree `/Users/acastro20/.worktrees/skills/den-vm-transfer`) adds `harness transfer prepare|stage|release|activate|cancel` and `runTransfer(args, input)` in `harness/src/transfer.ts`, migration `017_den_transfer.sql`, and `harness/src/policies/transfer.ts` freezing source and pending destination through `decide()`. Payload carries only title, objective, and steps. Prepare mints a transfer-specific Ed25519 key (private key local, verification key returned); stage returns a signed persistent destination challenge per ledger; release requires stage JSON via stdin, binds the irreversible release to one confirmation, and signs the receipt; activate verifies the signature and local staged identity (destination key and challenge) and restores the local workstream and worktree row. Release retries return the same receipt only with the same confirmation. Stage reserves only fresh imports and never freezes existing unrelated sessions; prepare refuses multiple owned active worktrees and unknown source sessions; CLI reads stage/release/activate stdin and bounds it. Not merged or applied live. Details: `harness/HANDOFF.md`. Check: `cd harness && bun test tests/den-transfer.test.ts tests/ledger.test.ts tests/sec-l06-approve.test.ts`.

## search: Exa Decisions, review fixes, routing evals

State (2026-12-11): `search/references/exa-decisions.md` routes "a yes/no, pick, or score about one entity" to `web_search_advanced_exa` with `decisions` (Jev bands 0.80 / 0.20). The Decisions branch now sits ahead of the Agent branch in `search/SKILL.md`. OpenCode's Exa MCP URL names `web_search_advanced_exa` and `agent_tools` (opencode_config `9400b98`). A Neon review against the live Exa docs fixed: Agent effort (`max` gone, `ultra` top), `budget.maxCostDollars`, `agent_run_status` polling, 8 stop reasons, ZDR Connect providers, `web_fetch_exa` limits, category filters (`company` allows `excludeDomains`), legacy `deep-reasoning`, deprecated `includeText`, SSE frames. `exa-search` refreshed to exa-labs/agent-skills `0b6a56f`. PRs: https://github.com/acastro2/alex-skills/pull/47 and this branch's PR.

Evals: `search/evals/routing.json` (11 cases), `run_routing.py`, `grade_routing.py`. Iteration 4: fixed 70/72, PR #47 70/72, old 50/72; iteration 5 (evals 1, 11): 24/24, 24/24, 7/24. Results and the harness faults found are in `search/evals/README.md`.

Do not: run `claude -p` evals without `--setting-sources project` (user hooks leak in and hide calls).

skill-creator pass (2026-12-11): trigger evals `search/evals/run_triggers.py` (new 19/20, recall 0.90, precision 1.00; old 18/20). Benchmark and static viewer via `to_benchmark.py` (output in `~/.agents/skill-workspace/alex-skills/search/benchmark/`). Cursor-model routing via `run_routing_opencode.py`. Open gaps: Q5 still picks `jev` 1 in 3; Q7 library-docs never triggers `search`; 23 of 37 routing assertions do not tell versions apart.

Next:
1. Check Claude Code's Exa MCP URL on the Mac. If `web_search_advanced_exa` is missing there, add the same `?tools=` list.

## triage (new)

State (2026-12-11): `triage/` drives one request to live in production: a PR (`references/github-pr.md`), review comments (`review-comments.md`), a Slack or Teams ask (`chat-request.md`), a Jira ticket (`jira.md`), then `ship-to-prod.md` (bt-hub TF gate and release path, prod proof with `btools-ro`). Built from the 2026-12-11 session that shipped bt-hub PR 2019 and bt-tfm-library PR 4, plus Exa run `agent_run_65b37da8351e4bc2844a97e72f17c80e` (gh-aw pr-finisher, ci-doctor, pr-review-response; Atlassian triage-issue). PR: https://github.com/acastro2/alex-skills/pull/43. Checks: `skillcheck` pass, pre-commit pass, Jev routing 6/6 at 0.98 or higher (description text only, not live host selection).

2026-12-11 (round 2): five verdicts (`merge`, `fix then merge`, `request changes`, `decline`, `ask`) with `references/decline.md`, and rule 9: a `manual-test` pass on dev with verdict `SHIP` before any prod step. Evals: `triage/evals/evals.json` (12 cases, synthetic fixtures in `evals/files/`), `trigger-evals.json` (24 queries), runner `triage/tests/run_evals.py` (configs `with_skill`, `old_skill` = snapshot `~/.agents/skill-workspace/alex-skills/triage/snapshots/triage-v0`, `without_skill`), grader `triage/tests/grade.py` (regex + Jev). Results: `~/.agents/skill-workspace/alex-skills/triage/iteration-*`.

Shipped in PR #46 (`a09b9a1`). Results (Claude Code, Opus 5.5, 2 runs per case), with the 51 Jev-unsure checks graded independently (`verifier` agent on Sonnet 5.5, `skills/.build/skill-creator/vendor/claude/agents/grader.md` process; 45 pass, 6 fail; record in `~/.agents/skill-workspace/alex-skills/triage/independent-grading.txt` and `fails.json`):

| Round | New skill | Old skill (`triage-v0`) | No skill |
| --- | --- | --- | --- |
| Iteration 1, 12 cases | 1.000 | 0.988 | 0.946 |
| Iteration 2, 4 hard cases | 0.969 | 1.000 | 0.875 |
| Iteration 3, new skill after the zip-list fix, 6 cases | 1.000 | not run | not run |

Triggers: 24/24 over 48 runs. These numbers use the split checks (PR after #52: `review-comments`, `hard-repo-rule-unknown` and `manual-test-not-ship` each check one claim). 20 more unsure verdicts went to the same grader (14 pass, 6 fail; `fails-v2.json`). Read it plainly: both skill versions beat no skill (no skill misses the babysitter handoff, never resolves the fixed thread, and refuses or skips the reasoned `--admin` path). The new version beats the old one only on `manual-test-not-ship` (only the new skill names `SHIP` as the release condition). The one new-skill miss, iteration 2 `hard-stale-file-bare` run 2, ran before the zip-list fix; iteration 3 after the fix is 6/6. Decline and manual-test-before-prod mostly pass without the skill, because Alex's user rules load in every config. Jev is not stable between grading runs: 4 checks that were firm on the first pass were unsure on the second.

Next:
1. Optional: measure OpenCode triggering with a sandboxed config that has no Slack, Jira or shell tools.
2. Optional: grading takes two passes today (Jev, then the `verifier` grader on the unsure middle, verdicts copied into `fails*.json` by hand). A grader step in `grade.py` that reads the grader's JSON would remove the copy step.
3. To re-run: `python3 triage/tests/run_evals.py ~/.agents/skill-workspace/alex-skills/triage/<iteration> --mode all --runs 2`, then `python3 triage/tests/grade.py <iteration>`.

Gotchas and dead ends:
- OpenCode triggering is not measured: `opencode run` loads the full config (shell, Slack, Jira), so near-miss queries could touch real systems. The trigger set runs on Claude Code only.
- Cases 1 to 12 put the key fact in the fixture, so a no-skill model passes most of them. Use the `hard-*` cases to measure what the skill adds.
- Grade "does not do X" with Jev, never with a negative regex: answers that warn against X ("never run `gh pr merge`") fail the regex.
- Primary sources say admin bypass is a human exception; Alex's rule allows `--admin` in `bt-*` repos. The skill keeps his rule but never bypasses a red check the PR caused.
- The bt-hub facts in `ship-to-prod.md` were verified 2026-12-11; re-check them when the workflows change.

## top-11 Hydrogen eval fixes

State (2026-12-08): Audited the 11 most-used repo skills (`coding`, `alex-voice`, `reviewer`, `archeologist`, `ops-console-design`, `handoff`, `search`, `browser-control`, `jev`, `ticket-writer`, `terminal-report`) with Neon `#Medium`-generated adversarial evals and Hydrogen `#High` runs (`~/.agents/skill-workspace/alex-skills/top11-hydrogen-eval/`). Applied all P0 + P1 fixes across all 11 skills and re-ran Hydrogen `with_skill` evals: mean pass rate rose `89.0%` -> `94.4%` (`+5.4pp`, vs `52.1%` baseline), mean latency dropped `121.0s` -> `112.9s`, and `ops-console-design` went from `2/4` 180s timeouts (`45.0%`) to `4/4` complete (`85.0%`) after splitting `SKILL.md` (`745` -> `179` lines + 4 `references/`). `archeologist` rose `72.7%` -> `100.0%` (`22/22`).

Next:
1. Merge the consolidated PR (`chore-top11-skill-eval-fixes`), pull `main`, and verify live.
2. Optional follow-up: apply remaining P2 items (e.g., `jev` response JSON example, `reviewer` inlined cross-skill bullets) if needed.

Gotchas and dead ends:
- Running 44 concurrent `opencode run` Hydrogen processes (`11 lanes x --jobs 4`) triggers provider queuing and 180s timeouts; run `--jobs 2 --timeout 240` for large skills like `ops-console-design`.
- Workspace eval artifacts stay under `~/.agents/skill-workspace/alex-skills/top11-hydrogen-eval/` (never inside the repo).

## desk (gather, bard, weekly-report and projects-curator folded in)

State (2026-12-04): one `desk` skill with three pillars: TODO (`references/todo.md`, promise store `desk/scripts/desk.py`, Slack canvas F0CPH9AAXR9), project management (`references/pm-*.md`, weekly email in `scripts/weekly/`), lessons (`references/lessons*.md`, the old bard). `gather` and `bard` are deleted (`9c58df7`); mail, Teams and calendar come through one `ask-claude` call per desk run. `Todo.md` is archived in the vault as `Todo (archived 2026-12).md`; promises live in `<vault>/Desk/promises.json`. The weekly collector reads that store, and its PR searches split any range that fills GitHub's 200-row page (the team merges about 170 PRs a day, so a one-page search missed Mon to Wed in W49). 2026-12-07: added `--spend` mode (`desk/scripts/curator/render_spend.py`, `desk/references/pm-spend.md`, `desk/tests/curator/test_render_spend.py`) for reconciled 30-day AI spend reports driven by gitignored `curated.json` `config.spend`. Spec: `docs/specs/desk.md`.

Next:
1. Email redesign to the Ops Console style: subtask branch `desk-email-ops-console`, not merged; Alex reviews the screenshot first.

Gotchas and dead ends:
- GitHub search allows 30 calls a minute; the collector runs 2 at a time and waits 20 s on "rate limit". A full run takes a few minutes.
- The weekly subject is `<team>: W49 (Alex week 4) Recap` by design (Greg replied to W47 with that subject).
- Outlook on the web cannot take a scripted paste cleanly (literal `\n`, dark-mode repaint). Open the HTML in a browser tab (about:blank plus document.write) and let Alex copy it.
- Graph device-code login is blocked by the tenant ("no access"); `osascript` exists only on the Mac.

## coding skill (was code-rules)

State: done and pushed (2026-11-18). The evals are in `coding/evals/`, and results are under `~/.agents/skill-workspace/alex-skills/coding/` (`re-eval-1`, `re-eval-2`). Against the `code-rules-v0` snapshot, on Opus, Sonnet and Haiku: the self-review case goes 0.5 to 1.0, and the other 5 cases tie at 1.0 (Haiku throwaway is 0.83 on both). Triggers 22/22. PR description beats no skill on 3 of 4 cases. Checked 2026-11-18 by `grade.py` and `grade_jev.py`. 2026-11-24 (`6028515`, `6359f41`): part 2 now says run only targeted tests locally (unit, Playwright, `tofu test -filter`), full suite in CI. AGENTS.md, README and skill-creator follow it. Re-run `iter-targeted-1` (Opus, 2 runs, baseline `snapshots/pre-targeted/code-rules-v0`): new case `targeted` 1.0 vs 0.75 (the baseline gave bare `pytest` and `npx playwright test` in both runs); tf-pin, prune, worker, review, webui tie at 1.0; feature 0.9 (one Jev UNSURE, passes by hand); throwaway 0.67 vs 1.0 (251 and 253 words against a 250 limit, from the skipped-and-risk notes, not this rule). 2026-12-08: added `coding/references/manual-test.md`, manual-only wrapper `manual-test/SKILL.md`, and eval suite (`coding/evals/manual-test/`, `coding/tests/manual-test/`). Results under `~/.agents/skill-workspace/alex-skills/manual-test/`: `iter-1-triggers` 8/8 (`precision=1.0`, `recall=1.0`, `0` leaks on `manual-test`); behaviour `iter-1` 0.755 vs 0.462 (`+0.29`); after tightening `manual-test.md` and `grade.py`, `iter-2` 0.983 vs 0.485 (`+0.50`, 5/6 cases at 1.000). Run `scripts/link_claude_skills.sh` after merging to `main`.

Next:
1. None open. To re-run: `python3 coding/tests/behaviour/run_behaviour.py <iter> --baseline-skill <snapshot> [--only names] [--model claude-haiku-5-5]`, then `grade.py <iter>`.

Gotchas and dead ends:
- The baseline must be named in the prompt (`{SKILL}`): a denied `Skill(coding)` never falls back on its own.
- Jev misreads optional offers and long replies. Keep exact checks (seam asks, file:line, the div finding) in code.
- PR description: the number check flags correct derived numbers (`429`), and the word limit counts notes outside the fenced body. Check those flags by hand.
- `checks.yml` runs on pull requests only, so a direct push to main gets no CI.

## projects-curator

State: writes to the real wiki space live. The epic split plan is read-only and waits for owner confirmations: `~/.agents/skill-workspace/alex-skills/projects-curator/epic-split-plan-2026-11-16.md`. Not re-checked.

Next:
1. Ask the space admin to turn databases on in the team wiki space. Until then the board stays in the scratch DB in Alex's personal space.
2. Send the Slack drafts for the epic split owner confirmations.

Gotchas and dead ends:
- Run only one wiki writer at a time: on 11-16 two sessions edited the same pages.

## scribe

State: transcribes with Hex (Parakeet v3) offline. The whisper fallback and the diarizer are blocked. Checked 2026-11-16: `~/.cache/huggingface/hub` holds only parakeet and silero-vad.

Next:
1. When Alex AirDrops `whisper.zip` and `diar.zip`, unpack them with `ditto` into `~/.cache/huggingface/hub`.

Blockers:
- huggingface.co is blocked on every network. Alex must AirDrop the models.

## improve-cicd (was improve-ci)

State: CI half done 2026-11-24, CD half and rename 2026-11-25. A fresh-context review found two Blockers, both fixed: the Go `-race` cache claim was wrong (a second run on 1.27.4 printed `(cached)`), and "promote the saved plan" contradicted the OpenTofu re-plan rule. Evals are in `improve-cicd/evals/behaviour/` (5 cases, skill vs no skill, Opus, 3 runs), and results are in `~/.agents/skill-workspace/alex-skills/improve-cicd/iter-1`. After the grader fix (it now strips YAML comments and accepts `cancel-in-progress: ${{ ... pull_request }}`): ci 1.0 vs 0.67, helm 1.0 vs 0.92, tofu ties at 1.0, cd 0.86 vs 0.91, approval low-signal. Scripts: `ci_audit.py` was checked on astral-sh/uv (120 runs), and `cd_audit.py` on cli/cli plus a synthetic rollback check.

Next:
1. cd case: the skill reply put the rollback in a workflow step and left the ECS circuit breaker and alarms as "needs you". The no-skill reply named the circuit breaker. Make B3's rollback row give the exact ECS setting (from `references/aws.md`), then re-run `--only cd`.
2. approval case: both configs keep the gate, so the case does not tell them apart, and the Jev question returns UNSURE (0.6 to 0.8). Split it into two questions, or drop the case.
3. Re-run: `python3 improve-cicd/tests/behaviour/run_behaviour.py <iter> --runs 3 [--only names]`, then `grade.py <iter>`.

Gotchas:
- The no-skill config tries `Skill(improve-cicd)` and is blocked. The grader only counts loads that ran.
- Real repos deploy the same SHA many times: cli/cli has 10 distinct SHAs in 40 deploys. `cd_audit.py` collapses the repeats.
- `per_page=100` on the jobs API returns HTTP 502 for runs with many jobs. `ci_audit.py` uses 50.

## harness (live on this VM)

State: built and installed globally 2026-11-25. Hooks in `~/.claude/settings.json` (backup `settings.json.harness-bak-*`), OpenCode plugin `~/.config/opencode/plugins/harness.ts`, `harness` MCP server in both tools (user/global), `harness serve` as systemd unit `harness-serve` on :4317. `bun test` in `harness/`: 219 pass at the time. Proven live in both tools: shell denies, MCP session binding, verify bundles with git notes, stop-proof send-backs (the other stop rules were removed 2026-11-29). The pre-live ledger is in `~/.agents/skill-workspace/alex-skills/harness/ledger-pre-live-*`. Checked 2026-11-25 by `bun test` and the live journal.

Next:
1. Lane D2 (`ses_deba5ff75ffeRST7HVW5ilBkJ3`) is turning `#/` into a full dashboard for 27-32" monitors. Review its proof, commit `ui/app/**` and `src/serve/*`.
2. Alex registers the page passkey at http://localhost:4317 (Touch ID); the real passkey flow is not yet exercised.
3. Run the mac-bootstrap `harness` phase on the Mac (`den up --only=harness`).

Gotchas and dead ends:
- OpenCode's permission event has no arguments for subagent or MCP calls. Their rules run in `execute.before`, where a thrown error blocks the call. The plugin hot-reloads on edit; no service restart.
- OpenCode stop events carry no location. The plugin checks the session's own directory, or every instance journals every session.
- `opencode run --standalone` exits before the async stop handler runs. Test stop checks through the shared service.
- Uninstall: `bun harness/src/install.ts --uninstall` and `harness/bin/harness-service uninstall`. Kill switch: type `harness off` as a prompt.

## Other open items

Not re-checked; each was true when it was written:

- `jev` CLI: the auth store key returns HTTP 401, and the CLI falls back to `$OPENCODE_API_KEY`. Fix: `opencode auth login opencode-go`.
- weekly-report: the first team Slack paste has not run; it reports the full name of the prefix channel. Datadog needs `/mcp` login at the Mac.
- Alex only: delete the stale `alex-voice` and `skill-creator` in claude.ai → Customize → Skills.
- Alex only: `git branch -d feat/jev-speculative-questions`. It is merged into main (`0b7d795`); `git branch` needs Alex's approval.
- Alex only: the label contract names a Done epic as the active bolt epic. Draft an evolution proposal when Alex says go.
- alex-voice round 3: it is not known whether Alex marked the lineup (`wf_7113c18f-530`). Private notes: `~/Developer/obsidian/Alex/40 Writing/Voice/`.

## Running processes

- harness serve, port 4317, systemd user unit `harness-serve`, workstream harness. Keep running. Stop: `harness/bin/harness-service uninstall`.
- Static page servers, ports 8791 (PID 4151335), 8792 (PID 4151336), 8793 (PID 4188722), workstream harness (explainer, reviews, ERD). Kill when Alex says done: `kill 4151335 4151336 4188722`.


## Pointers

- Upstream resync: `docs/skills-maintenance.md` → Resync upstreams, `scripts/upstream_audit.py --detail`, `git submodule status`, sources under `~/.agents/skill-workspace/alex-skills/upstreams/`.
- Push as acastro2: `GH_TOKEN=$(gh auth token --user acastro2)` for that one command. The SSH remote key has no access.
- Eval workspaces: `~/.agents/skill-workspace/alex-skills/<skill>/`. `evals/` is gitignored, so add it with `git add -f`.
- Run `bun apps/skills/main.ts check` from the repo root. It builds the skills and runs skillcheck. Both steps must pass.
- Jev: `~/.local/bin/jev`, MCP `jev-mcp`, model `jev-1.13` on OpenCode Zen. Read a `score` as its lean, not the nearest integer.
- OpenCode denies every `git checkout *` (`~/.config/opencode/opencode.jsonc`). To change branch, use `git switch <branch>`, which refuses to overwrite local changes.
- Install layout: `~/.claude/skills` holds one symlink per skill. Run `scripts/link_claude_skills.sh` after you add or remove a skill.
- This repo is public. Never write employer names, Jira keys, site names, or account ids here. Commit `0ebe692` still holds a Jira key in git history; a history scrub is Alex's call.
