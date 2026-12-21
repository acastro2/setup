# Worker contract

Two rules before you spawn a `general` coding worker:

1. **Ask unknown behavior before dispatch.** Never guess a rule, edge case, or threshold. Ask Alex first, then freeze it in the contract.
2. **Keep it one screen.** A heavy spec cost 3.7x more for the same result ([source](https://medium.com/@kapecart91/my-own-workflow-for-claude-code-spec-tdd-verified-review-findings-541eb663ddd4)).

## Template

```text
OBJECTIVE: <one line>
WORKTREE: <abs path> (branch <name>)
FILES ALLOWED: <exact paths, or "no test files">
MUST NOT CHANGE: <fixed interfaces, schemas, flags>
CRITERIA:
- AC-1: <rule, edge case, or invariant>
- AC-2: <rule, edge case, or exclusion>
OUT OF SCOPE: <explicit exclusions>
ACCEPTANCE:
- AC-1 -> `<exact command>` -> <expected result>
- AC-2 -> `<exact command>` -> <expected result>
```

## Example

```text
OBJECTIVE: Reject expired invite tokens in POST /invites/accept.
WORKTREE: /home/ubuntu/.worktrees/api/invite-ttl (branch fix/invite-ttl)
FILES ALLOWED: src/routes/invites.ts (no test files)
MUST NOT CHANGE: InviteResponse JSON shape; GET /invites/:id
CRITERIA:
- AC-1: Expired token (now > expiresAt) returns 410; now === expiresAt is valid.
- AC-2: Unknown token still returns 404 without DB writes.
OUT OF SCOPE: Cleanup cron, email templates.
ACCEPTANCE:
- AC-1 -> `bun run probe-invite.ts --expired` -> HTTP 410
- AC-2 -> `bun test tests/invites.test.ts` -> 0 fail
```
