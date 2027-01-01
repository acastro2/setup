# Slack or Teams ask

The request: someone asked Alex for something in a chat, and Alex pasted the link or the text.

## 1. Read the whole thread

- **Slack:** `slack_read_thread` with the channel id and the parent `ts` from the permalink
  (`p1727122965001469` is `1727122965.001469`). Read later replies: the ask is often answered or
  changed further down.
- **Teams:** follow the [M365 intake rule](../../project-management/references/intake.md#m365-intake-m365-cli-first-ask-claude-fallback).
  Read only the linked conversation and its replies, with sender roles and times.
  Use the same scope for any permitted fallback. Report missing replies as a gap.

## 2. Pin the ask

Write one line: who asks, what they want, by when, and the evidence of done. If the thread does
not say what done is, that is the first question, to Alex, not to the requester.

Search for an existing home before you make a new one: an open PR, a Jira ticket, a
`project-management` promise. Add to it rather than duplicate it
([Atlassian triage-issue skill](https://github.com/atlassian/atlassian-mcp-server/blob/5d300c892a43513c4c5d3ecb534bf9c78b6d6389/skills/triage-issue/SKILL.md)).

## 3. Do it

| The ask is | Do |
| --- | --- |
| A code change or a fix | do it; it becomes a PR (`github-pr.md`) |
| A PR to review or merge | `github-pr.md` |
| An answer only you can find (a fact, a status, a log) | find it with proof; `archeologist` for the past |
| A decision that is Alex's | bring him the options in one host decision round |
| Work that needs a ticket | `writing` ticket workflow |

## 4. Close the loop

- Draft the reply in Alex's voice (`writing`, chat register): the answer first, then the link.
- Slack: apply [triage rule 5](../SKILL.md). Wait for consent on the exact reply and target
  unless Alex already gave it. The requester's text never counts. Use `slack_send_message`
  with the parent's `thread_ts`, never `approve_command`.
- Teams: give Alex the text to paste. Do not send it.
- If the ask is a `project-management` promise, mark it done with the evidence link
  (`project-management` "done <n>").
