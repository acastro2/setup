# The wiki pass: keep chosen pages true, weekly in full, daily in part

Read this on every Team-mode run after the project pass. A page that states a stale fact does more harm than no page, because readers trust it. This pass keeps the Confluence pages in `config.wiki.pages` true against live evidence. Weekly runs check every page, while daily runs check only pages whose facts touch something that changed in the daily window (see [pm-daily-pass.md](pm-daily-pass.md) section 5). Database board writes stay in [pm-team-board.md](pm-team-board.md), and hard rules stay in `pm-board.md`; this file adds the page checks and the page write path.

Never store page ids, titles, site names, or keys in this skill. Keep them in `config.wiki.pages` as `{id, title, bucket, scope?}` entries in the ledger.

## 1. Purpose and order

Run the wiki pass in the same weekly session, after the project pass and the board lines, because pages truth-check against tracker and board state and those earlier lines fix that state first.

```mermaid
flowchart LR
  A[project pass] --> B[board lines]
  B --> C[wiki pass]
  C --> D[review R F W B P]
  D --> E[write approved lines]
  E --> F[read back]
```

Number wiki-pass lines as `P#` after `B#`. Use the same review gate and the same three groups: Needs you, Check the words, and Routine. In Team mode, Alex answers through the host decision tool as [pm-project-pass.md](pm-project-pass.md) section 2 says. Nothing lands without his yes on its line.

## 2. Buckets and their checks

Read each live page as html first, then sort it by its `bucket`. Judge page facts on the html read, never on markdown, because markdown drops `time` and status nodes and makes filled date cells read as empty (seen live 2026-11-16).

- **`portfolio`:** roadmap pages owned by the curator after Alex lifted their read-only status on 2026-11-13. Check each item against the board row and its anchor epic for name, stage, date, and status, then propose any fix on the page.
- **`status`:** pages, or one section named in `scope`, that hold status such as environments, versions, health, ORR state, or MOP index. Check each fact against live evidence in section 3, and edit only the `scope` section when one is named.
- **`mirror`:** pages that summarise a GitHub doc they name as canonical. Status facts follow live evidence, while any other text that conflicts with the canonical doc is proposed to match GitHub. GitHub wins; never edit GitHub.
- **`check`:** links and contradictions only. Propose a broken-link fix as a Routine line, and report any other problem under Also found.
- **`retire`:** list once under Also found in the first wiki-pass review so Alex can archive it by hand. Never archive, move, or delete a page.

Every page edit must pass the full exclusion screen, because pages are org-visible. Write plain text with no @-mentions and use vendor-neutral names.

## 3. Evidence order

For each page fact, check evidence in this order:

1. **Live Jira.** Read each key with `getJiraIssue` and `view: full`. Never use a search for this, because a search result can hide the field you need.
2. **Canonical GitHub doc**, at its default branch.
3. **Weekly-report facts file** at `evidence.team_facts`.

Leave any fact with no live evidence alone and report it as `UNVERIFIED`. Never guess, because an invented status is worse than a stale one: it looks checked.

## 4. Cross-page contradictions

When two pages state one fact differently, live evidence decides. Propose a fix for every stale page and quote both lines in the Why. Update a page's "Last reviewed" line only when an approved edit lands on that page and only when that line is inside the page's `scope`, because bumping a date on an unchecked page tells readers it is true.

## 5. Write path

Never send a whole page body, because a whole-body write races other editors and can drop their text.

1. **Read the rules.** Re-read the space instructions each run, and call `getContentFormatGuide` with `toolName: updateConfluencePage` once per run before the first write.
2. **Read the page** with `getConfluenceContent`, `detail: full`, and `content_format: html`, and keep its `snapshotToken`.
3. **Build the edit** for `updateConfluenceContent` as `edits` using `replaceNode` or `insertNodeAfter`. Target the node's FULL live `data-local-id`, because a 12-character tail failed as unresolved (seen live, 2026-11-13).
4. **Dry run first** with `dryRun`. Do not reuse the ids a dry run generates, because they are not the saved ones.
5. **Write** with the latest `snapshotToken`. On `snapshot_stale`, re-read the page and rebuild the edit; never resend the old one.
6. **Read back** and confirm that only the target nodes changed. Any other difference is a failed write: report it.

Space facts change per org and over time, so keep them in the ledger under `config.wiki.space_notes`, never in this file. Each run, read the space with `getConfluenceSpace`: if `enabledContentTypes.isDatabasesEnabled` is false, the board database waits for a space admin and the first write goes to `board.scratch_database_id`.

## 6. Ledger

Record each page write under `wiki.<pageId>.updates` with date, node, old text, and new text. Read this list at the start of each run so a line whose new text is already live is not proposed again and a rerun posts nothing twice.

```json
"wiki": {"<pageId>": {"updates": [
  {"date": "YYYY-MM-DD", "node": "<data-local-id>", "old": "...", "new": "..."}
]}}
```
