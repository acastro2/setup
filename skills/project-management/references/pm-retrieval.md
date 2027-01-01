# Retrieval: where candidates come from

Read this before every `--audit` and before any run that pulls the tracker, GitHub, comms, or the archeologist. Pulling all sources in parallel and probing auth first prevents wasted sweeps.

**Probe auth first.** Make one live read of the board before any retrieval. If it fails, report the failure at the top of the report so Alex can fix it while the other sweeps run. Discovering a failure after the sweep wastes the whole run.

- **Harness `shipped` (first, since 2026-12-04).** In the main thread (subagents such as `explore` and the archeologist have no MCP tools), call `harness_query` with `{"report": "shipped", "after_seq": 0, "days": <window in days, rounded up>, "limit": 200}`. With `after_seq` the rows come oldest first; a page of 200 means more, so call again with `after_seq` set to the last `seq`. Keep the rows whose `time` falls in the run's window. Each row is one `wrap_up`: the session (`tool`, `session`), its `repo`, and `shipped` items with a `link` or a `no_link_reason`.
  - **A shipped item is a claim until a live check.** `wrap_up` "shipped" can mean pushed, not merged. Check each GitHub link live before it becomes evidence: `gh pr view <url> --json state,mergedAt,baseRefName` for a PR, `gh api repos/<o>/<r>/commits/<sha>` plus `gh api repos/<o>/<r>/compare/<default>...<sha> --jq .status` (`behind` or `identical` = on the default branch; `ahead` or `diverged` = not merged; HTTP 404 = never pushed) for a commit or compare link. State on the row comes from the check, never from the summary.
  - **Sources.** A checked item adds `gh:<url>` and the session, as `cc:<id>` for `tool` `claude` and `oc:<id>` for `opencode`. The curator never quotes a session, so a covered session needs no transcript read here.
  - **The screen still runs.** Most rows today are Alex's own tooling work (skills, harness, agent config): those fail the exclusion screen like any other candidate. An item with only a `no_link_reason` (a read-only check) is a note for Also found, never a row by itself.
  - **Coverage.** Report `shipped: N rows from N sessions`. Zero rows is normal; a tool error is an unreachable store. Sessions without a row, and anything before 2026-12-04, come only from the archeologist and the other sources below.
- **archeologist (primary).** Follow the [history scope rules](../../archeologist/SKILL.md). The root assigns only the uncovered sessions and time ranges. Do not repeat the ledger, tracker, GitHub or comms reads. Use cited findings as initiative and Key Artifact candidates. Treat **LOW confidence** findings as questions, never as fact.
- **Tracker.** Pull two sets on every run: items created by or assigned to the signed-in account across all projects, and everything under the team's areas from `config.tracker`. That second set catches work teammates file themselves. Scope by area, never by iteration or a saved query. Read descriptions, because they carry scope the titles hide. Epics are initiative-level; stories fold up into their parent.
- **Ticket state truth-checks the row.** A milestone due in days with a ticket still new is a slip. A `4. Delivered` row with an active ticket may not be delivered.
- **GitHub (`gh`).** Run `gh pr list --author @me --state all` and `gh search prs` across the work orgs. Treat PRs as artifacts and fold them into their initiative.
- **Comms, read-only.** The root follows the [M365 intake rule](intake.md#m365-intake-m365-cli-first-ask-claude-fallback). Look for the canonical shared copy of a document, decisions agreed in chat, and the real dates of working sessions. Comms are evidence, not board text: never put chat or email quotes in org-visible fields, and never include anything privileged.

**Fire retrieval in parallel**, then cross-check three ways:

- **Missing:** evidence-backed initiatives with no row. Check `not_doing` first.
- **Misrepresented:** rows contradicted by fresher evidence, such as a milestone already delivered, a `4. Delivered` row with a live ticket, or a `3. Delivering` row with empty Impact, milestone, and artifact.
- **Coherence:** check whether the portfolio reads as one story. Look for rows investing in a platform while an exit decision is pending, or themes that bury work where the executive will not look. Coherence outranks any single-row fix.
