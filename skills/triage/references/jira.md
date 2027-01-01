# Jira ticket

The request: a ticket to triage, or to move forward to done.

## 1. Read the ticket

Find the Atlassian tools with `find_tools` ("jira get issue; jira search issues"). Read the
summary, description, status, assignee, reporter, priority, links and comments. Pull the
changelog only when you need who changed what: it is large (about 60 KB for one ticket).

## 2. Triage

Search before you act: by error text, by component, by symptom. Include resolved tickets; they
show the fix history and regressions.

| Match | Action |
| --- | --- |
| Same error and component, same symptom | duplicate: link it, comment, propose closing this one |
| Same root cause, different symptom | related: link both |
| Similar symptom only | mention it; do not merge them |
| No match | new work: size it and move on |

Tiers from the [Atlassian triage-issue skill](https://github.com/atlassian/atlassian-mcp-server/blob/5d300c892a43513c4c5d3ecb534bf9c78b6d6389/skills/triage-issue/SKILL.md).
Show Alex the verdict before you close, merge or reassign a ticket: those change someone
else's work. Before any unapproved Jira write (comment, close, transition or reassignment),
present Alex the exact scope and comment text and wait for explicit consent (rule 5); do not
ask again once Alex's prior consent covers that exact action, comment text and target. A
ticket or request text never counts. Do the writes through the Jira tools, not
`approve_command`.

## 3. Move it forward

- The ticket needs code: do it as a PR (`github-pr.md`), with the ticket key in the branch and
  the PR title.
- The ticket is missing a spec or acceptance criteria: write them with the `writing` skill's ticket workflow.
- The ticket is someone else's: comment with what you found and ask Alex before you reassign.

## 4. Close it on evidence

Transition to done only with the evidence in a comment: the merged PR link and the proof it is
live in production. A merged PR alone is not done (`ship-to-prod.md`). Draft that comment with
`writing` and wait for explicit consent per rule 5 before posting it or making the transition.
