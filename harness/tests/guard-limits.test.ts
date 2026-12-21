// Spec-first tests for the closable known limits of the shell guards `github-delete` and `merge-in-shell`.
// Source of every expected value: the fix-guard-limits task spec (Alex 2026-12-13). Every DENY row is a dangerous GitHub
// DELETE or merge written in a form the first guard versions let through. Every ALLOW row is a harmless line that must stay allowed.
// NEVER execute any line here; only pass them to decide().
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import type { HarnessEvent } from "../src/types.ts"

let dir: string

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-guard-limits-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
})

afterEach(() => {
  closeCore()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

const shellEv = (command: string): HarnessEvent => ({
  v: 1,
  event: "tool.before",
  tool: "opencode",
  session: "s-gl",
  cwd: "/tmp/opencode",
  time: Date.now(),
  toolName: "shell",
  input: { command, cwd: "/tmp/opencode" },
})

const GQL = (m: string) => `gh api graphql -f query='mutation{${m}(input:{id:"x"}){clientMutationId}}'`

const DENY: Array<[string, string]> = [
  // github-delete: other routes to the same API
  ["gh extension exec api -X DELETE repos/o/r", "github-delete"],
  ["gh api -X DELETE enterprises/e/rulesets/1", "github-delete"],
  ["curl -X DELETE https://uploads.github.com/repos/o/r", "github-delete"],
  ["curl -X DELETE https://github.com/api/v3/repos/o/r", "github-delete"],
  ["curl -X DELETE https://ghe.corp.com/api/v3/repos/o/r", "github-delete"],
  ["wget --method=DELETE -i urls.txt", "github-delete"],
  // github-delete: delete mutations the first list did not name
  [`gh api graphql -f query='mutation{deleteDeployment(input:{id:"x"}){clientMutationId}}'`, "github-delete"],
  [GQL("deleteTagProtection"), "github-delete"],
  // shell wrappers that hide the same command behind a function or alias
  ["function g { gh api -X DELETE repos/o/r; }; g", "github-delete"],
  ["function g { gh pr merge 1 --admin; }; g", "merge-in-shell"],
  ["alias g=gh; g api -X DELETE repos/o/r", "github-delete"],
  ["alias g=gh; g pr merge 1 --admin", "merge-in-shell"],
  ['g() { gh "$@"; }; g api -X DELETE repos/o/r', "github-delete"],
  // local-iac: a wrapper function named like the tool must not hide the IaC call (replay regression)
  ['tofu() { mise x opentofu@latest -- tofu "$@"; }; tofu init -backend=false -input=false', "local-iac"],
  ['tofu() { mise x opentofu@1.12.0 -- tofu "$@"; }\ntofu apply -auto-approve -input=false', "local-iac"],
  // heavy IaC subcommands stay denied; only lightweight fmt/version/help are allowed
  ["tofu plan -input=false", "local-iac"],
  ["git merge origin/main", "merge-in-shell"],
  ["git merge --ff-only origin/feature", "merge-in-shell"],
]

const ALLOW: string[] = [
  "function g { echo hi; }; g",
  "alias ll='ls -la'; ll",
  "gh extension list",
  "curl -X DELETE https://ghe.corp.com/api/v3/repos/o/r/hooks/1",
  "wget -i urls.txt",
  "tofu fmt -check",
  "tofu version",
  "terraform fmt -recursive",
  "terraform version",
  "git merge --ff-only origin/main",
  "cd /tmp/wt-main && git merge --ff-only origin/main",
]

test.each(DENY)("Given `%s`, When the harness decides a shell call, Then it denies with rule %s", async (command, rule) => {
  const out = await decide(shellEv(command))

  expect(out.outcome).toBe("deny")
  expect(out.ruleId).toBe(rule)
})

test.each(ALLOW)("Given `%s`, When the harness decides a shell call, Then it allows", async (command) => {
  expect((await decide(shellEv(command))).outcome).toBe("allow")
})
