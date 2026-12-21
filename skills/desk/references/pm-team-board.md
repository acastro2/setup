# Team mode and the database board

Read this when `config.scope` is `team`, or when `config.board` is a Confluence database. Hard rules stay in `pm-board.md`, because they must load on every run.

## Team mode (`scope: team`)

In team mode, the board holds the team's bets rather than Alex's personal record. Four things change:

- **Owner of record.** Work a teammate drove qualifies on the same terms as Alex's own under inclusion rule 3, because the team is the owner.
- **Evidence.** Read `evidence.team_facts` first for team PRs merged and open, tracker tickets resolved and created, and `bulk` flags. A ticket closed in a bulk run is not delivery evidence on its own; judge it as [pm-weekly.md](pm-weekly.md) step 5 says.
- **State truth-ups cover the whole project.** Alex treats the team's areas as his project (2026-11-13), so propose a state move or field edit on a teammate's item just like his own: one Needs-you line each, with the assignee named in the Why line.
- **Sponsor and stage come from the owners.** With no forum, a stage move needs the owner's written yes, quoted in the Why line.

## Writing the database board

The board is one Confluence database with one row per initiative across all stages. `pm-board.md` hard rule 2 defines which other wiki content may be written; page writes follow `pm-wiki-pass.md`.

Two capabilities are not yet tried live on a database: row comments and restore from history. Test both on the scratch database before the first real write. Until then, post row comments on the anchor epic, and fix a failed write with a second approved edit.

Database rows are edited by 1-based position (`entry_index`), not by a stable id, so the database keeps a `Row ID` text field formatted as `R-<n>` where each new row takes the next free integer. Every write finds its row by Row ID in a fresh CSV read taken right before the write, then reads back to verify. Whether `snapshotToken` guards database writes is UNVERIFIED: the tool doc says it is not used for csv, while the format guide says to pass it. Pass it anyway, because the Row ID match plus the read-back is the real guard.

Never remove a row with `delete_entry`; a row leaves only through `5. Stopped`. Send the first write to `board.scratch_database_id`, a private scratch database, until Alex approves the real one.

1. **Read the rules.** Once per run, read the space's instructions with `getConfluenceSpace` before authoring. Call `getContentFormatGuide` with `toolName: "updateConfluenceDatabase"`, then again with `reference: "references/database/database-csv/references/update-format-reference.md"`. Read `.../values.md` before writing cell values; it is not yet read live, so say so and read it first.
2. **Read the database fresh** with `getConfluenceContent` and `content_format: csv`. Keep the `snapshotToken`, find each target row by Row ID, and note its position.
3. **Build the edit envelope.** Include `<metadata>` with header `operation_type,target,property,value`, then `<data>` with header `operation_type,entry_index,<field_1>,...,<field_N>`. Include no prose and no fences. For cells, `""` leaves a value unchanged, `NULL` clears it, and a literal sets it. Use `add_entry` to append at the end with all fields, and ensure `edit_entry` has the exact cell count of the header. Touch only approved cells.
4. **Write** with `updateConfluenceContent`, passing `contentId`, the `snapshotToken` from step 2, `body.format: "csv"`, and the unwrapped envelope in `body.value`.
5. **Read back** with `getConfluenceContent` and `content_format: csv`. Check every approved cell and confirm that no other row changed. Any difference is a failed write: report it and fix it as noted above.
6. **Anchor link.** Create the database's `jira-work-item` field for the anchor epic (the Execution Link column) with `add_field,<field>,jira-work-item,"cloud_id:<cloud_id>"`. Take the cloud id from the connector at run time; never write it into this repo.

Before the first write, check that the space allows databases via `getConfluenceSpace` and `enabledContentTypes.isDatabasesEnabled`. If it does not, the board waits for a space admin; record that in the ledger under `config.wiki.space_notes`, not here.
