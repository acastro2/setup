# Upstream refresh, 2026-12-15

Status: executed on branch `chore-upstream-refresh-2026-12-15`. Audit run with
`python3 -I scripts/upstream_audit.py --detail` plus release/tag checks for release-based
skills. Written 2026-12-15.

## Decisions (Alex, 2026-12-15)

All three large refreshes taken (`archify` v3.3.5, `security-audit` `8304034`, `impeccable` engine `0.1.53`);
CLI-pinned skills updated now (`peekaboo` v4.9.12, `cad`/`fea` 0.11.30), with the Mac CLI bumps left as
follow-up; `search/references/context7.md` refreshed from the new `context7-cli` skill.

## Drift found

| Skill | Old pin | New pin | Notes |
| --- | --- | --- | --- |
| `archify` | v3.3.0 release zip | v3.3.5 release zip, SHA-256 `9bd02384334090925b39bd08475b08853969c123bd8d120e85eefcc11c903277` | Copied from release zip; local edits kept: anatomy exclusion in description, Asking block, example title "Incident Handling Runbook"; description shortened to fit 1024 chars |
| `security-audit` | `c1c8a8c` | `8304034` | Full folder copied 1:1 (57 commits; unit review, diff review, threat model, scripts) |
| `impeccable` | engine `0.1.27` | `engine-v0.1.53` (`34c5628`), `scripts/VERSION` `0.1.53` | Copied from `.agents/skills/impeccable`; re-applied both `scripts/live-browser.js` security patches; local `reference/foundations.md` dropped because upstream removed it |
| `unslop` | `97daa3e` | `896748a` | Copied; kept local `LICENSE` and anatomy paragraph in `references/visuals.md`; left out `agents/openai.yaml` |
| `grilling` | `5863806` | `4cf254e` | Copied; kept routing exclusion, Asking block, question-tool round format |
| `domain-modeling` | `5863806` | `4cf254e` | Copied all 3 files; kept Asking block |
| `improve-codebase-architecture` | `5863806` | `4cf254e` | Copied both files; kept Asking block, `scout` wording, anatomy note, `question` tool candidate prompt |
| `find-skills` | `b716f9d` | `589a555` | Byte-identical copy of new upstream |
| `peekaboo` | v4.9.8 `70dbc41` | v4.9.12 `80110f0` | Copied; kept description suffix and Asking block; Mac CLI last recorded 4.9.8 must move to v4.9.12 |
| `cad`, `fea` | Release 0.11.18 `981d0f8` | Release 0.11.30 `5ee29e3` | Copied changed files; kept Asking block each; Mac `cad` CLI must move to 0.11.30 |
| `search` Context7 reference | `251c6c5` | `703318e` | Re-adapted `references/context7.md` from `context7-cli` skill; `exa-mcp-server` checked at `bbe98d3` (frontmatter name only, no adaptation change) |
| `browser-control` | `0f51721` | none | Upstream removed `cli/skills/browse` on 2026-11-14 (`9ba1ab0`); local condensed copy stays |
| `autoresearch` | v2.3.0 trim | v2.3.01 checked | Orchestrator fix is in code intentionally cut; shipped `screen-cmd` unchanged |

Other checked references: `personal-finance-advisor` pins held (InvestSkill +43 commits, `some_claude_skills` +8
with none on path, homeCFO unchanged, `mrelph/claude-agents-skills` 404); `coding/references/prune-tests.md`
matches `caldoai/skills` head; `skill-creator` vendor content current; Exa `agent-skills` at latest release;
`codebase-design`, `mcp-builder`, `herdr`, `anatomy`, `untangle-codebase`, all `threejs-*` current.

## Acceptance

- `uv run --with pyyaml python -m skillcheck`
- `pre-commit run --all-files`
- `node --check impeccable/scripts/live-browser.js`
- `node archify/bin/archify.mjs` smoke check and `node unslop/scripts/snapshot.mjs --help`
- `node --test` on `security-audit/**/*.test.cjs`: 535 pass, 2 fail only on the upstream repo-root `examples/sparse-checkout` fixture path assumption (`skills/security-audit` nesting); copied skill files are 1:1 upstream
- Re-run `python3 -I scripts/upstream_audit.py`: only listed local edits remain
