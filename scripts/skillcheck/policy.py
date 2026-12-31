"""Facts about this repo that a rule cannot infer from the text.

Three kinds of fact live here, and only three. All are repo-wide on purpose: a skill folder
copied out of the repo should not carry an exemption it no longer needs, and a rule that had
to read 34 private configs would be a rule nobody can review.

`path_bases` -- directories a skill legitimately points into but does not own: another
skill, the vendored trees, Alex's own tool configs. A base that no longer exists is a
finding, so a stale entry fails loudly instead of quietly excusing a dead path.

`external_paths` -- exact spans that are real but live off this machine: the work repos
are not cloned here and the work OneDrive is not mounted. Exact spans, never prefixes, so
the exemption cannot hide a new broken path. Each entry names where the file is.

`standalone` -- reference files written to be read on their own, so the same warning or
navigation line must appear in more than one of them. Without this, `duplicate-sentences`
flags correct prose, and a rule that cries wolf is a rule that gets ignored.

`upstream` -- files copied from another repo and refreshed from it, never edited here. A
style fix made locally is undone by the next pull, so the style rules skip these files
while the correctness rules still run. Paths are relative to the skill folder, and one
ending in "/" covers every file under it.
"""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class Policy:
    path_bases: tuple[str, ...] = ()
    external_paths: frozenset[str] = frozenset()
    standalone: frozenset[str] = frozenset()
    upstream: frozenset[str] = frozenset()

    @classmethod
    def for_skill(cls, name: str) -> Policy:
        return POLICY.get(name, cls())

    def is_upstream(self, name: str) -> bool:
        """True for a file we copy but never edit, so restyling it is wasted work."""
        for entry in self.upstream:
            if entry.endswith("/"):
                if name.startswith(entry):
                    return True
            elif name == entry:
                return True
        return False


POLICY: dict[str, Policy] = {
    # an upstream copy (caldoai/skills prune-tests), byte-identical, never restyled here.
    "testing": Policy(upstream=frozenset({"references/prune-tests.md"})),
    # each register is loaded alone, so the shared "never invent a fact" rules must appear in
    # more than one of them.
    "writing": Policy(
        standalone=frozenset(
            {
                "references/registers/chat.md",
                "references/registers/comms.md",
                "references/registers/docs.md",
                "references/registers/exec.md",
                "references/registers/spoken.md",
            }
        ),
    ),
    # archify is copied from its own repo and refreshed: a local restyle is undone by the
    # next pull, so the style rules skip it.
    "archify": Policy(upstream=frozenset({"SKILL.md", "references/"})),
    # anatomy is copied from wheresryan22/anatomy and refreshed from it: a local restyle is
    # undone by the next pull, so the style rules skip it.
    "anatomy": Policy(upstream=frozenset({"SKILL.md", "references/"})),
    # mcp-builder is copied from anthropics/skills and refreshed from it: a local restyle is
    # undone by the next pull, so the style rules skip it.
    "mcp-builder": Policy(upstream=frozenset({"SKILL.md", "reference/"})),
    # xlsx is copied from anthropics/skills and refreshed from it: a local restyle is undone
    # by the next pull, so the style rules skip it. Only the Asking block is local.
    "xlsx": Policy(upstream=frozenset({"SKILL.md"})),
    # cad and fea are copied from earthtojake/text-to-cad and refreshed from it: a local restyle
    # is undone by the next pull, so the style rules skip them. cad's prose names example
    # project files (a user's own src/ and chassis/ scripts) that never exist in this repo.
    "cad": Policy(
        upstream=frozenset({"SKILL.md", "references/"}),
        external_paths=frozenset({"src/bracket.py", "src/enclosure.py", "chassis/frame.py"}),
    ),
    "fea": Policy(upstream=frozenset({"SKILL.md", "references/"})),
    # untangle-codebase is copied from caldoai/skills and refreshed from it: a local restyle is
    # undone by the next pull, so the style rules skip it.
    "untangle-codebase": Policy(upstream=frozenset({"SKILL.md"})),
    # security-audit is copied 1:1 from cloudflare/security-audit-skill. Its skill text is
    # upstream prose; containers/README.md lives in the upstream repository, not this skill.
    "security-audit": Policy(
        upstream=frozenset({"SKILL.md"}),
        external_paths=frozenset({"containers/README.md"}),
    ),
    # impeccable is copied from pbakaus/impeccable with local security patches to
    # scripts/live-browser.js. Its SKILL.md is upstream prose, so style rules skip it.
    "impeccable": Policy(upstream=frozenset({"SKILL.md"})),
    # archeologist points at the m365 CLI reference, which lives in the project-management
    # skill, and ships its Jev gates as a reference loaded alone.
    "archeologist": Policy(
        path_bases=("../project-management/m365",),
        standalone=frozenset({"references/jev-gates.md"}),
    ),
    # the exa references are three separate API calls and each stands alone, so all three
    # must carry the same wording about the curl blocks being for a host without the MCP.
    "research": Policy(
        standalone=frozenset(
            {
                "references/exa-agent.md",
                "references/exa-contents.md",
                "references/exa-search.md",
            }
        ),
    ),
    # the scribe source references are read alone, so each repeats the hand-off to the shared
    # Summary and write step.
    "project-management": Policy(
        standalone=frozenset(
            {
                "scribe/references/teams.md",
                "scribe/references/hidock.md",
                "scribe/references/voicememos.md",
            }
        ),
    ),
    # the skill is a symlink into the opencode-chart-tui repo, and the schema sits at that
    # repo's root, outside the linked folder.
    "opencode-charts": Policy(external_paths=frozenset({"schema/chart.schema.json"})),
    # CC BY 4.0 needs the credit in every copy, so each reference carries the same line.
    "unslop": Policy(
        standalone=frozenset(
            {
                "references/cjk.md",
                "references/effects.md",
                "references/refs.md",
                "references/rtl.md",
                "references/signs.md",
                "references/tokens.md",
                "references/visuals.md",
            }
        ),
    ),
    # skill-creator's prose talks about the vendored creators' own trees.
    "skill-creator": Policy(path_bases=("vendor/codex", "vendor/claude")),
    # jev routes unsure grading checks to the skill-creator vendor built into .build/.
    "jev": Policy(path_bases=("../.build",)),
}
