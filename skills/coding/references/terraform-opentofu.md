# Terraform and OpenTofu

Read this reference when writing, changing, or reviewing Terraform/OpenTofu code or its tooling and CI. The general standards remain in [Coding](../SKILL.md).

## Contents

- [Use the SRE module library first, community modules second](#use-the-sre-module-library-first-community-modules-second)
- [Use stable OpenTofu deliberately](#use-stable-opentofu-deliberately)
- [Keep ordering and state safe](#keep-ordering-and-state-safe)
- [Make version constraints tell the truth](#make-version-constraints-tell-the-truth)
- [Enforce checks locally and in CI](#enforce-checks-locally-and-in-ci)
- [Run only targeted tests](#run-only-targeted-tests)
- [Match the sibling root before review](#match-the-sibling-root-before-review)
- [Check a new root before the PR](#check-a-new-root-before-the-pr)

Company-specific module, runner, and reusable-workflow choices apply only to work repositories. Outside them, keep the same safety rules but use the repo's approved equivalents.

### Use the SRE module library first, community modules second

- **First, use the company's SRE module library when it has a module for the job.** Find the library in an existing SRE-reviewed root: it is the `git::` module source next to the root's defaults module. SRE reviews new roots against that library, and its modules already carry the company naming, tagging, and guardrails.
- **Pin a library module to an exact release tag (`?ref=<tag>`), and look the tag up.** Git sources have no version ranges, so the `~>` rule below applies to registry modules only. Get the newest tag with `git ls-remote --tags <library-url> '<module-path>/*'`; never copy a tag from memory or from another root.
- **Second, use a module from `terraform-aws-modules` when the library has nothing that fits.** Check the Terraform Registry before writing raw `aws_*` resources. These are verified, community-maintained modules, not official AWS modules.
- **Do not force a module that needs forks or workarounds.** If no module fits cleanly, write the minimum raw resources and say why each module was rejected.
- **In a root that CI applies, pin a registry module to an exact version.** OpenTofu's lock file locks providers, not modules, so a `~>` range lets a new module release change the next plan with no code change. Look up the newest release on the Registry and pin it: `version = "8.13.0"`. Bump it on purpose, in its own commit, and read the plan.
- **In a reusable module, use a `~>` range on registry modules.** Consumers resolve it, so set the honest minimum and block the next major: `version = "~> 6.3"` (`>= 6.3.0, < 7.0.0`).
- **A community module in an SRE root is a deviation: record its exit.** Put it in the root README's deviation table with the reason the library module does not fit and the library ask (ticket) that would remove it.

**Why:** the SRE library is what reviewers check against, so using it first avoids rework at review. Community modules beat raw resources because they keep common AWS patterns consistent and reduce code we own. The fit check prevents a large abstraction from making a simple resource harder to understand.

### Use stable OpenTofu deliberately

- **Use the latest stable OpenTofu for new repos and planned upgrades.** Pin the exact CLI version in local tooling and CI.
- **Do not upgrade OpenTofu as unrelated cleanup.** In an existing repo, keep its current pin unless the task needs an upgrade. When upgrading, update local tooling, `required_version`, CI, and docs together.
- **For OpenTofu 1.11 or newer, use `lifecycle.enabled` for a zero-or-one resource or module.** Use `count` only for multiple identical instances. If the repo must also run with Terraform, do not use OpenTofu-only syntax. This holds even when a platform team's guide says `count`: put it in the README deviation table, ask the platform team to bless it on their standard page (it pins the root to OpenTofu >= 1.11), and set `required_version` to at least `~> 1.11`.

  ```hcl
  resource "aws_s3_bucket" "logs" {
    bucket = var.bucket_name

    lifecycle {
      enabled = var.create_bucket
    }
  }
  ```

**Why:** exact tool pins make runs repeatable. Modern language features remove indexing tricks without turning every Terraform change into a toolchain upgrade.

### Keep ordering and state safe

- **Never put `depends_on` on a module call to order it after a resource.** It defers every data source inside the module while the dependency has pending changes; a deferred lookup (for example `aws_subnet` → `vpc_id`) turns a ForceNew argument unknown and replaces live resources. Order through a value the module consumes instead, and keep that value stable: `join("", [real_value, substr(dep.id, 0, 0)])`. Check the module for its own internal `depends_on` too: any changing input that feeds it has the same effect.
- **A just-created IAM service-linked role or role is not usable at once.** Put a `time_sleep` (hashicorp/time) between the role and its first consumer; `depends_on` orders the API calls but does not wait for IAM propagation.
- **A module output that echoes an input carries no dependency.** If a resource takes a name from such an output (`repository_name = var.name`), add the dependency explicitly, or it can run before the module creates the object.
- **Prove a root with a real sandbox apply, then a second plan.** A plan cannot catch ordering or propagation failures; the follow-up plan must show no replacement of what the apply created.
- **Use `moved` blocks when resource addresses change.** Do not make OpenTofu destroy and recreate an object just because code moved.
- **Use `terraform_data` instead of `null_resource`** when no real managed resource fits.

**Why:** a plan cannot show ordering, propagation, or a destroy you did not mean. Each rule here closes a failure that a clean first plan hid and the real apply found.

### Make version constraints tell the truth

- **Every module declares its own `required_providers`.** A reusable module declares provider sources and compatibility, but it does not contain `provider` configuration blocks. The calling root module supplies provider configurations.
- **Use `~>` (pessimistic) constraints for `required_version`, every provider, and registry modules in a reusable module.** A root that CI applies pins its registry modules to an exact version instead (see the module rules above). Never use a bare `>=`. A bare minimum silently admits the next major release (`>= 6.0.0` accepts `7.0.0`) with no warning. `~>` caps the range before the next major, so a major upgrade becomes a deliberate, reviewed, versioned change. Write the minimum honestly, never lower it just to end in `.0`.
- **A reusable module sets a real minimum and lets later minors in, but still blocks the next major.** `~> 1.6` is `>= 1.6.0, < 2.0.0`; `~> 6.0` is `>= 6.0.0, < 7.0.0`. The minimum must be the oldest version that supports every feature the module uses.

  ```hcl
  terraform {
    required_version = "~> 1.6"

    required_providers {
      aws = {
        source  = "hashicorp/aws"
        version = "~> 6.0"
      }
    }
  }
  ```

- **Root modules pin OpenTofu to a supported minor and cap providers before their next major.** Same rule: `~>` for OpenTofu and providers, never a bare `>=`. Registry modules in the root still pin an exact version.

  ```hcl
  terraform {
    required_version = "~> 1.12.0"

    required_providers {
      aws = {
        source  = "hashicorp/aws"
        version = "~> 6.8"
      }
    }
  }
  ```

- **When another team owns the CI OpenTofu version, use a minor-level range.** A shared reusable workflow picks the CLI version, so `~> 1.12.0` breaks your root the day that team moves CI to 1.13. Use `~> 1.<minimum>` with the honest minimum instead, for example `~> 1.11` for a root that uses `lifecycle.enabled`.
- **Do not lower a real minimum just to end the constraint in `.0`.** `~> 6.8` means `>= 6.8.0, < 7.0.0` and does allow 6.9. Use `~> 6.0` only when the code truly supports every provider release from 6.0 onward. `~> 6.8.0` is different: it allows 6.8 patch releases but blocks 6.9.
- **Handle `.terraform.lock.hcl` by working-directory role.** Commit it for every independently applied root configuration. Ignore a lock file created only to validate a reusable module because consumers do not use it. Never edit a lock file by hand. Upgrade providers deliberately with `tofu init -upgrade`, review the diff, and run a plan.

**Why:** honest lower bounds prevent consumers from selecting a provider that is too old. Upper bounds block unreviewed breaking changes, while the lock file keeps normal runs repeatable.

### Enforce checks locally and in CI

- **Whenever Terraform or OpenTofu is touched, ensure `.pre-commit-config.yaml` and CI enforcement exist.** In GitHub repos, use `.github/workflows/pre-commit.yml`; otherwise use the repo's approved equivalent. Add whichever part is missing. Merge with existing hooks and CI; never replace repo-specific checks.
- **Keep `tofu_validate` only when CI has git access to all module sources.** The hook runs `tofu init` to download providers and modules. If the repo references private GitHub modules (e.g., `github.com/example-org/tf-aws-private-mod`), the CI runner must have credentials to clone them. Without git auth, `tofu init` fails and the hook breaks. Drop `tofu_validate` from repos that reference private modules. The plan that the CI pipeline posts on the pull request is the real validation gate. For repos that only use public modules or local paths, keep it.
- **Use the right terraform-docs scope.** The CLI arguments below work without a settings file. If the repo stores settings, name the file `.terraform-docs.yml`; `.terraform-docs.yaml` is not auto-discovered. The base config handles one module at the repo root.

  ```yaml
  repos:
    - repo: https://github.com/terraform-docs/terraform-docs
      rev: v0.24.0
      hooks:
        - id: terraform-docs-go
          args: ["markdown", "table", "--output-file", "README.md", "."]

    - repo: https://github.com/tofuutils/pre-commit-opentofu
      rev: v2.4.2
      hooks:
        - id: tofu_fmt
        - id: tofu_validate

    - repo: https://github.com/pre-commit/pre-commit-hooks
      rev: v6.0.0
      hooks:
        - id: trailing-whitespace
          exclude: '\.lock\.hcl$'
        - id: end-of-file-fixer
          exclude: '\.lock\.hcl$'
        - id: check-merge-conflict
        - id: no-commit-to-branch
  ```

  For child modules under `modules/`, replace the terraform-docs `args` line with:

  ```yaml
  args: ["markdown", "table", "--output-file", "README.md", "--recursive", "--recursive-path", "modules", "."]
  ```

  Recursive mode reads a child module's own `.terraform-docs.yml` when present. If modules live elsewhere, add an explicit terraform-docs hook entry for each module path instead of assuming auto-discovery.

- **Run pre-commit on every pull request.** If the company publishes a reusable pre-commit workflow, call it. If not, add this plain workflow, and set `tofu_version` to the version the CI pipeline runs:

  ```yaml
  name: Pre-commit

  on:
    pull_request:
    workflow_dispatch:

  permissions:
    contents: read

  jobs:
    pre-commit:
      runs-on: ubuntu-latest
      steps:
        - uses: actions/checkout@v7
        - uses: actions/setup-python@v7
          with:
            python-version: "3.13"
        - uses: opentofu/setup-opentofu@v2
          with:
            tofu_version: "1.12.0"
            tofu_wrapper: false
        - uses: pre-commit/action@v3.0.1
  ```

  The OpenTofu value is an example. Change `runs-on` when the repo must use the company's self-hosted runners. Use approved commit SHAs instead of tags when a repo requires immutable CI dependencies.

- **Verify the setup before finishing.** Run:

  ```bash
  pre-commit validate-config
  pre-commit run --all-files
  ```

  When adding or deliberately upgrading hooks, run `pre-commit autoupdate` before these checks. If a hook changes files, review them and rerun `pre-commit run --all-files` until it passes.

**Why:** local hooks catch formatting, validation, and generated-doc issues early. CI makes the same checks mandatory for every pull request.

### Run only targeted tests

- **Never run the whole `tofu test` or `terraform test` suite locally.** This is the targeted-tests rule from part 3 of [Coding](../SKILL.md); CI runs the full suite. A bare `tofu test` runs every `.tftest.hcl` file in the root and in `tests/`. Always name the files.
- **Run only the test files that cover the change.** Use the reach list from part 1 of [Coding](../SKILL.md) to pick them, then pass each one with `-filter`. The path is relative to the working directory, even with `-test-directory`.

  ```bash
  tofu test -filter=tests/iam.tftest.hcl -filter=tests/naming.tftest.hcl
  ```

- **If no test file covers the change, say so.** Do not fall back to the full suite. Ask me before you run more than the targeted files.

**Why:** `tofu test` creates real infrastructure unless a run block is mocked or uses `command = plan`. The full suite costs time and money, and it can leave resources behind when cleanup fails. The targeted files are the proof the change needs.

### Match the sibling root before review

SRE reviewers check a new root against the closest existing root of the same team, on that repo's integration branch. Diff your root against it before you open the PR. Each rule below is a finding from a real SRE review (2026-11-11).

- **Copy conventions from the sibling, not from memory.** Tag keys and their casing (`Application`, `Ticket`), log retention (30 days), and caller inputs (`require-apply-reviewers`) come from the sibling's current files. Policy changes land there first, so read the integration branch, not an old copy.
- **Compose resource names only through the defaults module, including in CI.** If a workflow needs a resource name, publish it in the root's SSM contract and read it with `aws ssm get-parameter`. A `case "$ENV"` that rebuilds `DV-USE2-...` is name composition outside `module.q`.
- **Every override of a module default carries a reason in a comment.** Never turn off a module's logging (`log_publishing_options = []`) to save effort. If the default fails (Auto-Tune on t3), say that in the comment and when to remove the override.
- **A generated secret needs `keepers` and a rotation note.** `random_password` with `keepers` tied to the resource it protects, so a plan never rotates it by accident; the README says how to rotate.
- **Document every out-of-band secret:** owner, scope, expiry, and the ticket that replaces it (for example a PAT replaced by a GitHub App).
- **Guard list indexing on contract values.** `slice(list, 0, 2)` on an SSM list fails with an index error on a short list. Clamp it with `min()` so the module's own validation reports the real problem, or add a `precondition` with a clear message.
- **When the code works around the platform, write the runtime decision down.** Wiping `/tmp` every run or living under a 900 s cap is a sign; add an ADR line in the README with the intent and the trigger to move.
- **Take external identifiers from the live system, not from old code.** Org names, account IDs and repository lists come from the running environment (or the API) when one exists. Two orgs with near-identical names are still different orgs.
- **Keep the PR body current.** Remove "before merge" items and CI notes as soon as they are done; reviewers read stale notes as open work.

### Check a new root before the PR

A mocked test and a first plan both pass with every fault below. Check each one before you open the PR for a new root, or for a change to its IAM, naming, or deploy path.

- **Put every `locals {}` block in `locals.tf`.** Do not open a locals block in a resource file such as `iam.tf`. Group them in `locals.tf` under one header per resource family.
- **Read how a module builds a name before you override a naming input.** An override replaces the default; it does not add to it. If the default suffix is the asset type (`ROLE`, `SG`), keep it at the end of yours: `EXECUTION-ROLE`, not `EXECUTION`. A rename after the first apply replaces the resource.
- **Grant a permission in the change that uses it.** Do not pre-grant so that a later change needs no IAM edit. A role that can read secrets no container uses fails a least-privilege review.
- **Prove the lock file is tracked.** A repo `.gitignore` can ignore `.terraform.lock.hcl` for every directory. Run `git check-ignore -v <root>/.terraform.lock.hcl`. If it is ignored, add a negation for the applied roots, then commit a lock made with `tofu providers lock` for every platform CI and laptops use.
- **Set up the repository before you open the PR, and check the setup through the API.** A new root needs whatever its CI needs: deployment environments, repository properties, runner access, secrets. Without them the plan and test jobs wait in the queue forever and the PR has no proof. Compare each setting with a repository where the same workflow already runs. Check that the base branch CI is green too: a red base hides your own failures.
- **Look up what each IAM action is authorized against.** A mocked test proves no IAM behaviour. Some actions check a different resource than the one they return: `ssm:GetParametersByPath` is authorized against the path, so list both `parameter/<path>` and `parameter/<path>/*`.
- **When the service ignores `task_definition`, the deploy must roll the newest revision of the family.** Publish the family name as an output or parameter and describe that. A deploy that copies the revision the service runs now drops every later OpenTofu change to the containers.
- **Do not join another team's security group to reach one port.** Membership gives your workload every network path that group has. Ask the owner for one ingress rule that references your group. If a deadline forces the membership, record it in the README with that exit.
- **A role that trusts a CI deployment environment trusts every branch that can use it.** Restrict the environment to the release branch in the same setup, or any branch with the workflow can deploy.
- **Read the first plan after an apply; it must be empty.** Some blocks are not stored when they are empty, so every later plan replaces the resource. One example is `health_check_custom_config {}` on `aws_service_discovery_service`: set `failure_threshold = 1`. Only the second plan shows this.

**Why:** each of these reached a merged root because the test was mocked and the first plan was clean. A reviewer or the first real run found them, after the resources existed, when a fix means a replacement.
