# Request changes or decline

Triage can say no. A clear no with the why costs the author one read; a silent no costs them a
week of waiting.

## Request changes or decline?

- **Request changes** when the goal is right and the code is not: a real defect, a missing
  doc or surface, scope creep, or a missing test for a real unverified risk that meets all
  three `coding` part 3 checks. The author can fix it.
- **Decline** when the change must not land in any form: it duplicates or reverts other work,
  breaks a repo rule (a write past the API, a secret in code, a disabled check), or solves a
  problem nobody has.

When the call is a design choice that is Alex's, the verdict is `ask`, not `decline`.

## Write it

Draft the text with `writing` (chat register): short, blunt, the why first. Each finding
names the file and line and says what done looks like. Use the `reviewer` ranks: Blocker,
Should-fix, Nice-to-have. Only Blockers hold a request for changes; list the rest as optional.

```text
Requesting changes: <one-line reason>.

Blocker
- <file:line>: <what is wrong>. Done when <check>.

Should-fix (optional)
- <file:line>: <what and why>.
```

Show the draft to Alex. Send it only after he approves it.

## Send it

Every one of these goes out in Alex's name, so each one goes through `approve_command`:

| Request | Request changes | Decline |
| --- | --- | --- |
| GitHub PR | `gh pr review <n> -R <repo> --request-changes --body-file <file>` | `gh pr close <n> -R <repo> --comment "<why>"` |
| Review thread | reply in the thread with the why; leave it open | the same |
| Slack ask | reply in the thread (`slack_send_message` with `thread_ts`): what must change first | reply with the no and the why, and an alternative when one exists |
| Teams ask | give Alex the text to paste | the same |
| Jira ticket | comment with what is missing; move it back only with Alex's ok | comment with the why; transition to the decline status only with Alex's ok |

Inline review comments on lines: post them with the review, through
`gh api -X POST repos/<owner>/<repo>/pulls/<n>/reviews` with `event=REQUEST_CHANGES` and a
`comments` array, also through `approve_command`.

## After

- Give the link to the posted review, close or reply.
- Nothing ships. Do not run `ship-to-prod.md`.
- If the author pushes fixes later, the next triage starts from step 1 of `github-pr.md` on
  the new head.
- If the request is a `project-management` promise, close it with the decline link as the evidence.
