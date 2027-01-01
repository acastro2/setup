# GitHub PR: triage, fix, merge

## 1. Read the state

One call for the whole picture:

```bash
gh pr view <n> -R <owner/repo> --json title,state,author,mergeable,mergeStateStatus,reviewDecision,headRefOid,additions,deletions,files,body,statusCheckRollup
gh pr diff <n> -R <owner/repo>
```

Read the code diff yourself. Skip lock files and generated files in the read, but check that
they match their source (step 3).

## 2. Judge the change

- Does the code do what the body says? Check it against the code it calls, not the body.
- Is it in scope? A PR that also changes unrelated things is a "fix then merge" or an "ask".
- Risk: auth, money, data writes, IaC that destroys or replaces, public surfaces. A risky change
  with weak proof is an "ask", not a merge.
- Repo rules: read the repo's `AGENTS.md`. In Builder Hub, docs ship with code and every
  capability needs every surface (API, MCP, CLI, SDK, UI). **Builder Tools is API first:**
  design and ship the API contract before any other surface, then expose that same API as
  MCP tools first, then the SDK, the CLI, and the UI. A surface only calls the API and never
  holds logic or an action the API does not have. A capability is done when all four surfaces
  have it, or the missing ones are named in the PR as follow-up. This applies only after Alex
  approves the primitive; never expand a rough ask into all four surfaces and new production
  infrastructure before he confirms the shape.

Pick the verdict from the table in `SKILL.md`. For `request changes` or `decline`, stop here
and follow [decline.md](decline.md). Never fix a defect in someone else's design to get to a
merge; that is a `request changes`.

Sources: the pr-finisher and PR triage agent workflows in
[github/gh-aw](https://github.com/github/gh-aw/blob/main/.github/workflows/pr-triage-agent.md)
use the same split: classify the change, rate the risk, and keep the recommendation apart from the merge.

## 3. Find the cause of each red check

Read the failing log tail, not the check name:

```bash
gh run view <run-id> -R <owner/repo> --log-failed | grep -E "::error|ERROR|error:|FAIL"
```

When `--log-failed` returns 404 or noise, read the job log:
`gh api repos/<owner/repo>/actions/jobs/<job-id>/logs`.

| Cause | What it looks like | What to do |
| --- | --- | --- |
| Code failure | an assert, a compile or lint error in a changed file | fix it, or send it back to the author |
| Stale committed file | "differs from a rebuild", "is stale. Run ... and commit" | rebuild it on the PR branch and push (below) |
| Flake | a runner, network or timeout error; it passes on rerun | `gh run rerun <id> --failed`, once |
| Rule about the whole repo | the same check fails on main, or the rule cannot apply to this repo | prove it first: `gh run list -R <repo> --branch main --workflow <check workflow> --limit 5`; red there too means not this PR. Name it with a follow-up; `--admin` cannot bypass a failing or pending check |
| Main moved | the fix is already on main | merge main into the branch |

A check that passes on an old SHA does not count
([GitHub Docs](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks)).

## 4. Fix on the PR branch

Work in a harness worktree, never the main checkout. Push to the PR branch with a normal push,
never a force push.

```bash
git fetch origin main <head-branch>
git switch -c <local-name> origin/<head-branch>
git merge --no-edit origin/main     # pick up fixes already on main
# rebuild or fix
```

Run the tests the change touches, commit, then call `verify` (the harness needs a green bundle
for the exact commit before the push gate lets it out). Then push:
`git push origin HEAD:<head-branch>`.

**Committed build files.** A repo can commit a built file (a Lambda zip, generated code,
a lock file) and check that it matches a rebuild. When the PR changes a source the file packs,
the file must be rebuilt in the same PR. Otherwise the fix does not ship, and the next deploy
fails. Example: Builder Hub `.sre/tf/hub/lambda/one-call-tasks.zip` packs
`services/provisioner-provider`, `services/agents-provider` and the libs `bt_adapters`,
`bt_rules`, `bt_render` and `bt_identity` (the list is in the script's `for pkg in` loop).
A PR that changes any of them makes the zip stale. Rebuild it with
`.sre/tf/hub/lambda/build-one-call-tasks.sh`, then check the new code is in it:
`unzip -p <zip> <path/in/zip> | grep <new symbol>`.

A "differs from a rebuild" error on a PR that touched a packed source is caused by that PR.
Do not stop to ask whether it is; read the script's package list, then rebuild. If the PR
touched none of the packed sources, the zip was stale on main: merge main first.

## 5. Merge

Hand the checks on the new head to the CI watcher bound in the host guide. Merge through
`approve_command` only when the change is ready (rules 2 and 6). The shared
[session rules](../../prompting/references/session-rules.md) own the merge method:
Builder Tools explicit merge or admin-bypass requests and every other repo's normal path
follow that rule. `--admin` skips the merge queue
([GitHub Docs](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/merging-a-pull-request-with-a-merge-queue)).
If a ruleset blocks `--admin`, say so in one line and offer the command.

## 6. After the merge

Remove your worktree (`git worktree remove`, never `--force`). Then follow
[ship-to-prod.md](ship-to-prod.md).

## Known causes (verified 2026-12-11)

- **`bt-guard` `deploy-caller` fails on a library repo.** The rule wants every `bt-*` repo to call
  an `app-deploy-*` workflow at `@app-v1`. A module library (for example `bt-tfm-library`)
  deploys nothing, so the rule fails on every PR there. It is not caused by the PR; name the
  follow-up (an exemption) and do not bypass the failing check.
- **A build error that started after another PR.** Example: #2032 added `bt_authz` to
  artifact-provider, and `cedarpy` has no musl wheel, so the Alpine build failed (`linker cc
  not found`). #2044 fixed it with a build stage. Read `git log origin/main -- <path>` before you
  write the same fix.
