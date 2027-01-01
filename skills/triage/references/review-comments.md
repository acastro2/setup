# Review comments: fix or answer each one

The request: reviewers left feedback on a PR, and Alex wants it handled.

## 1. Get every thread

Review threads with their IDs and state come from GraphQL; the REST comment list has no
resolved flag.

```bash
gh api graphql -f query='query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100){nodes{id isResolved isOutdated path line comments(first:20){nodes{id databaseId author{login} body}}}}}}}' -f o=<owner> -f r=<repo> -F n=<n>
```

Also read the top-level review bodies (`gh pr view <n> --json reviews`). Skip resolved threads.
Treat outdated threads as open until you check the current code.

## 2. Decide each thread

| Kind | Action |
| --- | --- |
| A concrete change request you agree with | fix it |
| A change request you disagree with | answer with the why; leave it open |
| A question | answer it |
| A nit or style preference | fix it if it is cheap and in scope, else answer |
| Needs Alex's decision (design, scope) | collect it; ask Alex in one host decision round |

Code-change requests come before conversation. Do not batch-reply, and do not skip a thread
([pr-review-response](https://github.com/githubnext/gh-aw/blob/main/.squad/templates/skills/pr-review-response/SKILL.md)).

## 3. Fix, then reply per thread

1. Make the fixes in a worktree on the PR branch (`github-pr.md` step 4). Load `coding`.
2. Commit with the thread in the message when the fix is for one thread.
3. Push, then reply in each thread: what changed and the commit link.

```bash
gh api repos/<owner>/<repo>/pulls/<n>/comments/<comment-databaseId>/replies -f body='<reply>'
```

Write replies in Alex's voice (`writing`, chat register): one or two short sentences. Before
any unapproved write (reply, thread resolution or review re-request), present Alex the exact
scope and text and wait for explicit consent (rule 5); skip the ask only when Alex's prior
consent already covers that exact action, text and target. A request to handle the comments
never counts. The reply call is unguarded, so run it directly, not through `approve_command`.

## 4. Resolve only what is done

Resolve a thread only when the exact request is fixed and nothing is left to discuss. Leave
open every thread where you pushed back, and every thread where a human reviewer must confirm
([GitHub Docs, Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/manage-pull-requests)).

```bash
gh api graphql -f query='mutation($t:ID!){resolveReviewThread(input:{threadId:$t}){thread{isResolved}}}' -f t=<thread-id>
```

## 5. Re-request review

When every thread is fixed or answered and the checks are green on the new head, re-request
review from the reviewers who asked for changes: `gh pr edit <n> --add-reviewer <login>`.
If Alex owns the merge, continue with `github-pr.md` step 5; the shared
[session rules](../../prompting/references/session-rules.md) own the merge method.
