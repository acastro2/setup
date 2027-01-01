# Ship to production and prove it live

A merge is half the job. Take the change to production through the repo's own pipeline, with
Alex's one-tap approvals, and prove it with a direct read of the running thing.

## General shape

```mermaid
flowchart LR
  M[Merge] --> D[Dev apply and deploy]
  D --> T[Manual test on dev]
  T -->|SHIP or noted skip| G[Prod gate: approve newest run]
  T -->|not SHIP| S[Stop: fix and re-test, or ask]
  G --> P[Prod apply or release]
  P --> V[Read the running thing]
```

1. Find how the repo reaches prod: its `AGENTS.md` and `.github/workflows/`.
2. Hand the dev runs to the CI watcher bound in the host guide. Wait for green before any prod step.
3. **Manual test on dev.** Run the `manual-test` mode of the `testing` skill
   ([manual-test protocol](../../testing/references/manual-test.md)) against dev, scoped to the behavior this change
   touches: the API call, the CLI command, the UI flow, or the job it changes. Collect only,
   then the verdict-first report. Only `SHIP` continues. The one exception is a change that is
   not code and has no live behavior on dev (a lock file, a doc): note that in one line in the
   report and skip it; code never skips.
4. Approve gates through `approve_command`:
   `gh api -X POST repos/<owner/repo>/actions/runs/<run>/pending_deployments -F environment_ids[]=<env-id> -f state=approved -f comment=<why>`.
   Get the id from `.../actions/runs/<run>/pending_deployments`.
5. Prove it live: read the deployed artifact, not the pipeline status (below).

## Builder Hub (`bt-hub`) facts (verified 2026-12-11)

Two paths, and a change can need both:

| What changed | Path to prod |
| --- | --- |
| Terraform, Lambda zips under `.sre/tf/hub/lambda/` | `TF - Builder Hub application` run on main, gate `tf-production` |
| Service images (`services/*`) | Hub release: `release-tag.yaml`, then `builder-hub-production-images.yaml` |

- **Approve the newest gate.** `tofu-hub-gate-sweeper.yaml` cancels a run waiting at
  `tf-production` when a newer main run holds its commit. An approval on an old run fails with
  "No pending deployment requests remain". List runs, take the newest one that contains your
  commit:
  `gh run list -R <repo> --workflow "TF - Builder Hub application" --branch main --limit 3`.
  The newest run also carries other merges; the plan counts in the approval prompt show that.
- **Push-event `Builder Hub DV Deploy` runs are always cancelled.** The real dev deploy is a
  `workflow_dispatch` run. If none exists for your commit, start one:
  `gh workflow run "Builder Hub DV Deploy" -R <repo> --ref main`.
- **Release.** `release-tag.yaml` checks that every service has a Development image for the
  commit. Run it with `dry_run=true` first:
  `gh workflow run release-tag.yaml -R <repo> --ref main -f version=v<next> -f commit=<40-hex sha> -f dry_run=true`.
  Take `<next>` from `gh api repos/<repo>/tags --jq '.[0].name'`. The run shows main HEAD as its
  SHA; the checked commit is the `commit` input (grep the log for it). Then dispatch it again
  with `dry_run=false`. The tag starts the image promote. A release started by a member of team
  `builder-tools` skips the DevLeads gate.
- **The release ships everything on main since the last tag.** Say so when you ask Alex.

## Prove it live

| Artifact | Read |
| --- | --- |
| Lambda | `aws lambda list-functions --profile btools-ro --region us-east-2 --query "Functions[?contains(FunctionName,'<name>')].[FunctionName,LastModified,CodeSha256]"`; compare `CodeSha256` with `openssl dgst -sha256 -binary <zip> \| base64`, and grep the zip for the new code |
| Image | `aws ecr describe-images --profile btools-ro --repository-name <repo> --image-ids imageTag=sha-<commit>`, plus the rollout job result |
| Running pods | `kubectl --context bt-prod ...` works only with a route to the private prod EKS endpoint; from this host it times out. Say so; do not claim it |
| A web or API behavior | call it in prod and show the response |

`btools-ro` is read-only on the prod account `123456789012`. If AWS reports an expired SSO
token, use the `procedures` skill.

Report exactly what you read. If you proved only part (for example the image but not the
running pod), say which part.

## Wrap-up

Wrap-up means the change is live in production and seen working there, not dev complete, a
branch, or an open PR. Merge, apply, deploy, and roll as needed, verify live, then call
`wrap_up`.

Before `wrap_up`, write or update every doc the change touches (README, HANDOFF, ADR, spec,
runbook, skill reference), commit it, and push it. Each doc must work for both readers: a
person learns what changed and why in the first lines; an agent with no memory finds exact
paths, commands, current state, how to verify, and what not to do. Follow
[docs standards](../../writing/references/docs.md). Use `no_docs_reason` only when nothing a
doc describes changed. The `wrap_up` outcome gate requires live proof on production, and its
docs gate requires those doc updates.
