# Provenance — peekaboo skill

Pinned snapshot from a git submodule, not live current-source guidance.

| Field | Value |
|---|---|
| Upstream | https://github.com/openclaw/Peekaboo |
| Path | `skills/peekaboo/SKILL.md` |
| Release | v4.9.12 |
| Commit | `80110f0e0a1fadba580446983150d4e49a93e17f` |
| Submodule | `skills/_upstream/peekaboo`, pinned 2026-12-15 |
| CLI installed | peekaboo 4.9.12 (verified 2026-12-20) |
| Upstream license | MIT |

`SKILL.md` is the upstream file plus three local edits, and one new local script:

1. The description ends with "Not for reading page content, DOM, forms, or tabs; use a browser skill for those." It keeps the router from sending page reads here.
2. The shared asking rule after the title (now global in the client rule files; the per-skill section was removed).
3. The `### Speed route (local edit)` section and the two-line `PB` default above it. `scripts/pb-route` is a new local wrapper that adds `--no-remote` only to local AX reads (`app list`, `window list`, `see --no-screenshot`); screenshots and actions stay on the Bridge host.

Do not make other edits here; send other behaviour corrections upstream. To refresh, move
the submodule pin to the new release commit, re-apply the three edits in
`skills/upstream-steering/peekaboo/` (`add/` and `patch/`), and update this
table. Keep the pinned release equal to the installed CLI (`peekaboo --version`).

Upstream considers `skills/peekaboo/SKILL.md` in the Peekaboo repository the
canonical owner of Peekaboo command behaviour. A frozen copy must not be
presented as live current-source guidance.

Alternative to this snapshot: symlink to a Peekaboo checkout so updating the
checkout updates the skill. Not used here because no checkout exists on this
machine.
