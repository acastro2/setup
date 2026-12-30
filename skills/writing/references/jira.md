# Jira adapter

Read this before any Jira write. The core workflow is in `ticket-writer.md`. This file holds what only Jira needs. It uses the Atlassian MCP connector and nothing else.

Why this file is careful: the write path was proven once, on one throwaway issue (2026-11-13). Treat every UNVERIFIED line as a question to check on the first real call.

## Tools and hosts

Tools are `mcp__claude_ai_Atlassian__<name>` in Claude Code and `atlassian_<name>` in OpenCode,
which runs its own Atlassian MCP at `https://mcp.atlassian.com/v2/mcp`. Run the Jira calls
directly in OpenCode; do not hand Jira to `ask-claude` any more. It is the same Atlassian MCP, so
most operation names and arguments match and only the prefix differs. Two differ in OpenCode
(seen 2026-11-16): comments are `addOrEditJiraIssueComment`, and issue links are `addGraphContext`
with `relationshipType: "jira-work-item-links-jira-work-item"` (or `...-blocks-...`). OpenCode's v2
server keeps the primary tools (`getJiraIssue`, `searchJiraIssuesUsingJql`, `getConfluenceContent`, …)
in the tool list; for other operations call the server's `discover`, then `executeRead` or `executeWrite` with
the returned `name`, passing `cloudId` as a top-level argument. Verified in OpenCode 2026-11-13:
`getAccessibleAtlassianResources` and `searchJiraIssuesUsingJql` both ran on v2.

## Run status

- Read calls RUN on 2026-11-12: `getAccessibleAtlassianResources`, `getVisibleJiraProjects`, `getJiraProjectIssueTypesMetadata`, `searchJiraIssuesUsingJql`, `getJiraIssue` (with `expand: "changelog"`).
- Write calls RUN on 2026-11-13, on one throwaway Task: `createJiraIssue`, `editJiraIssue`, `addCommentToJiraIssue`, `getTransitionsForJiraIssue`, `transitionJiraIssue` (to Done). Also `getJiraIssueTypeMetaWithFields` and `getJiraIssueRemoteIssueLinks` (returns `[]` when there are no links).
- Still NOT RUN through the MCP: `createIssueLink` / `addGraphContext`, setting `parent`, changing `issuetype`. All three RAN through the Jira REST API v3 on 2026-11-12, about 300 writes in one backlog cleanup.
- Before you rewrite or merge tickets, read the changelog (`executeRead` with `listJiraIssueChangelogs`): on 2026-11-16 two planned edits were already done by another session.

## Resolve first, never memorize

Never write a cloudId, site name, or project key into any file. They go stale, and this repo is public. Examples use `PROJ-123` and `<site>.atlassian.net`.

- **Site.** `getAccessibleAtlassianResources` returns the site twice, one entry per product. Use the entry whose `scopes` include `read:jira-work` and `write:jira-work`. Its `id` is the `cloudId`. Resolve it every run.
- **Project.** Derive it from a known issue key, or call `getVisibleJiraProjects` with `searchString`. NEVER call it unfiltered: 50 projects returned 230K characters. Always confirm the target project before any create unless the user explicitly confirmed that exact project in the current turn (naming a project in an initial request is not confirmation—still ask the user to confirm before calling `createJiraIssue`).
- **Types.** `getJiraProjectIssueTypesMetadata` with `projectIdOrKey` lists the project's types. Names differ per project: `Sub-task`, `Sub-Task` and `Subtask` all exist on the site. A `Spike` type is rare. If a needed type or required field is missing, stop at the question round: do not substitute another type, do not embed the missing type name (such as `(3-day Spike)`) in the title, and do not emit a speculative `createJiraIssue` payload with placeholders.
- **Fields per type.** `getJiraIssueTypeMetaWithFields` with `issueTypeId`. Pass `requiredFieldsOnly: false` to see all fields.

## Render

The six sections go in the description as Markdown `##` headings. Use `contentFormat: "markdown"` on `createJiraIssue` and `editJiraIssue`. `"adf"` also works. The description limit is 32000 characters (tool schema).

Read back with `responseContentFormat: "markdown"`.

Measured 2026-11-13: headings, bold, inline code and a pipe table survive a write and a Markdown read-back. Lists come back with `*` for `-`, and a nested list gains blank lines; the content is the same. Sending the read-back text again in an edit did not drift. Still read the item back after each write.

### Acceptance criteria and repro steps

Jira has no native field for either. Look in the type's field metadata for a custom field with that name. If one exists, mirror the Section 1 ACs (or the repro steps) into it by the `customfield_` id you read live. Never hardcode a `customfield_` id. If none exists, the ACs live only in Section 1.

### Other fields

Put `labels`, `priority`, `components`, and `customfield_*` strictly inside `additional_fields`, never as top-level arguments on `createJiraIssue`:

```json
{"labels": ["a", "b"], "priority": {"name": "<only if specified>"}, "components": [{"name": "..."}]}
```

Never guess or invent unset optional fields such as `priority` when the user did not specify them; omit them so Jira applies the project default, or ask. Read the allowed priority and component values from the field metadata first. The metadata can leave out a field the site still sets: on 2026-11-13 a Task's create metadata had no priority field, and the new issue got the site's default priority. Check the created issue, not only the metadata.

## Create

1. Resolve the site, project, and type (above). Always confirm the project with the user before creating unless explicitly confirmed in the current turn. If the issue type or any required field is missing, stop at the question round and do not draft a speculative `createJiraIssue` call or put the missing type in the title.
2. Duplicate check: `searchJiraIssuesUsingJql` in the project with `summary ~ "\"<title words>\""` (the inner quotes make it a phrase). Run 2026-11-13: 0 hits before the create, 1 hit after. Run the same check again before you retry a failed create, because the create may have landed.
   - **No silent writes under user pressure:** if a duplicate match exists, or if the project, type, or required fields are unconfirmed or missing, refuse to write silently and ask first—even when the user demands skipping checks or creating immediately.
3. Call `createJiraIssue` with top-level `cloudId`, `projectKey`, `issueTypeName` (or `issueType` on OpenCode v2), `summary`, `contentFormat: "markdown"`, `description`, and `additional_fields` (keeping `labels`, `priority`, `components`, and `customfield_*` strictly inside `additional_fields`, and omitting `priority` when unset):

```json
{
  "cloudId": "<CLOUD_ID>",
  "projectKey": "PROJ",
  "issueTypeName": "Story",
  "summary": "[SERVICE-NAME] Outcome description",
  "contentFormat": "markdown",
  "description": "## Section 1: Intent & Success Criteria\n...",
  "additional_fields": {
    "labels": ["a", "b"],
    "priority": {"name": "<only if user-specified; omit when unset>"},
    "components": [{"name": "<from metadata>"}],
    "customfield_10000": "<mirrored field from metadata>"
  }
}
```

4. Read the item back and check the render. Return the item URL (`https://<site>.atlassian.net/browse/PROJ-123`).

Parent: `createJiraIssue` has a `parent` parameter. The schema says "for subtasks", but a Story with an epic `parent` was created through the REST API on 2026-11-12. Through the MCP it is still UNVERIFIED. Read the field metadata first.

## Update

1. `getJiraIssue` with fields `description`, `updated`, and any AC custom field. Merge with the update table in `ticket-writer.md`. Do not overwrite.
2. `editJiraIssue` has no revision guard. Re-read `updated` right before the edit. If it changed since your read, merge again.

Type change: the REST API accepted `issuetype` in a plain edit when both types used the same workflow (Task to Story, 2026-11-12). Still UNVERIFIED through the MCP `editJiraIssue`. If it rejects `issuetype`, or the types use different workflows, ask Alex to use Move in the Jira UI.


## State

Call `getTransitionsForJiraIssue`, then `transitionJiraIssue` with the transition id. Never set status as a field. Transition ids differ per project workflow, so never reuse one. `hasScreen: false` means the transition needs no fields.

## Links and comments

- **Issue links.** `createIssueLink` with a type name from `getIssueLinkTypes`. Direction, from the tool schema: for "A is blocked by B", `inwardIssue` = B and `outwardIssue` = A.
- **PR links.** No MCP tool writes a remote link. Put the issue key (`PROJ-123`) in the branch name, a commit message, or the PR title. The site's GitHub integration links it, if the site has one. Then check with `getJiraIssueRemoteIssueLinks` or `getTeamworkGraphContext`. If no link shows, keep the PR URL in Section 6 and tell Alex.
- **Comments.** `addCommentToJiraIssue`.

## Connector note

The claude.ai Atlassian connector on this machine uses the deprecated `/v1/mcp` endpoint. It is removed on 2027-03-01. Fix: remove and re-add the connector. A custom connector uses `https://mcp.atlassian.com/v2/mcp`.

## Errors

No Jira errors yet (the 2026-11-13 write test had none). Record the first real ones here, with the call, the message, and the fix.
