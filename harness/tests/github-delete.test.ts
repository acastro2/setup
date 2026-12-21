// Spec-first tests for the `github-delete` shell rule and the cleanup-auto kind `remote_branch_delete`.
// Source of every expected value: the delete-guard spec (Alex 2026-12-13, "dangerous paths only").
// Rows marked ALLOW pass on the code before the rule exists, by design: they pin that harmless DELETEs stay allowed.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import type { judge } from "../src/judgment.ts"
import { fromOpenCode } from "../src/adapters/normalize.ts"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { seed } from "../src/ledger/registry.ts"
import { checkShell } from "../src/shell/rules.ts"
import { shellCtx } from "../src/shell/ctx.ts"
import { approveCommand } from "../src/worktree/command.ts"
import type { HarnessEvent } from "../src/types.ts"
import { spawnGit, type Gh } from "../src/worktree/merge.ts"

let dir: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-github-delete-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  db = openLedger()
  seed(db)
})

afterEach(() => {
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

// ---------- A. shell rule ----------

const GQL = (m: string) => `gh api graphql -f query='mutation{${m}(input:{refId:"x"}){clientMutationId}}'`

const DENY: string[] = [
  // dangerous paths, every path form
  "gh api -X DELETE repos/o/r",
  "gh api -X DELETE /repos/o/r",
  "gh api -X DELETE https://api.github.com/repos/o/r",
  "gh api -X DELETE repos/o/r/git/refs/heads/b",
  "gh api -X DELETE repos/o/r/git/refs/tags/v1",
  "gh api -X DELETE repos/o/r/branches/main/protection",
  "gh api -X DELETE repos/o/r/branches/x/protection/required_status_checks",
  "gh api -X DELETE repos/o/r/rulesets/5",
  "gh api -X DELETE orgs/o/rulesets/5",
  "gh api -X DELETE repos/o/r/environments/prod",
  "gh api -X DELETE orgs/o",
  "gh api -X DELETE repos/o/r/",
  "gh api -X DELETE repos/o/r?force=1",
  // every method form
  "gh api -XDELETE repos/o/r",
  "gh api --method=delete repos/o/r",
  // a variable can hide a dangerous path: fail closed
  "gh api -X DELETE repos/o/r/hooks/$ID",
  'gh api -X DELETE "$P"',
  "gh api -X DELETE",
  "curl -X DELETE https://api.github.com/repos/o/r/hooks/$ID",
  // other tools and verbs
  "curl -X DELETE https://api.github.com/repos/o/r",
  "gh repo delete o/r --yes",
  GQL("deleteRef"),
  GQL("deleteRepository"),
  GQL("deleteBranchProtectionRule"),
  GQL("deleteEnvironment"),
  GQL("deleteRepositoryRuleset"),
  // Mutation rows (2026-12-13). Each line is a form the spec lists as denied (harness-safety.md, github-delete, items 1-5).
  // method forms: last wins, separate --method, -X=, combined short flags, httpie `https`
  "gh api --method DELETE repos/o/r",
  "gh api -X=DELETE repos/o/r",
  "gh api -iX=DELETE repos/o/r",
  "https DELETE https://api.github.com/repos/o/r",
  // path forms: dot segments, `//`, unreadable `%`, placeholders, `{}` filled by xargs, sub-paths "and under it"
  "gh api -X DELETE repos/o/r/hooks/1/../..",
  "gh api -X DELETE //repos/o/r",
  "gh api -X DELETE repos//o/r",
  "gh api -X DELETE repos/o/r%ZZ",
  "gh api -X DELETE repos/:owner/:repo",
  "echo x | xargs -I{} gh api -X DELETE {}",
  "echo x | xargs -I{} gh api -X DELETE repos/o/r/{}",
  "echo x | xargs -I{} gh api -X DELETE orgs/o/{}",
  "gh api -X DELETE repos/o/r/environments/prod/secrets/S",
  "gh api -X DELETE repositories/123/hooks/1",
  // hosts: trailing dot, case, a whole-URL variable, a variable request target, curl -K
  "curl -X DELETE https://api.github.com./repos/o/r",
  "curl -X DELETE https://API.github.com/repos/o/r",
  'curl -X DELETE "$URL"',
  'curl --request-target "$T" -X DELETE https://api.github.com',
  "curl -K ~/x.cfg https://api.github.com/repos/o/r",
  // gh verbs
  "gh pr close 1 --delete-branch=true",
  // graphql: full URL path, whitespace before `(`, attached -f value, \u escape, operationName with a variable, opaque bodies
  `gh api https://api.github.com/graphql -f query='mutation{deleteRef(input:{refId:"x"}){clientMutationId}}'`,
  `gh api graphql -f query='mutation{deleteRef (input:{refId:"x"}){clientMutationId}}'`,
  `gh api graphql -fquery='mutation{deleteRef(input:{refId:"x"}){clientMutationId}}'`,
  String.raw`gh api graphql -f query='mutation{\u0064eleteRef(input:{}){x}}'`,
  'gh api graphql -f query="query A{viewer{login}} $M" -f operationName=B',
  "curl -X POST https://api.github.com/graphql -F 'query=query A{viewer{login}} '$M -F operationName=B",
  "http POST https://api.github.com/graphql < q.json",
  // inline code: graphql mutation, host with a path built at run time
  `node -e "fetch('https://api.github.com/graphql',{method:'POST',body:JSON.stringify({query:'mutation{deleteRef(input:{}){x}}'})})"`,
  `node -e "const b='https://api.github.com';fetch(b+'/repos/o/r',{method:'DELETE'})"`,
  `node -e "const h='https://api.github.com';fetch(h+process.argv[1],{method:'DELETE'})"`,
]

const ALLOW: string[] = [
  "gh api -X DELETE repos/o/r/hooks/12",
  "gh api -X DELETE repos/o/r/issues/comments/9",
  "gh api -X DELETE repos/o/r/labels/x",
  "gh api -X DELETE repos/o/r/actions/runs/1",
  "gh api repos/o/r",
  "gh api graphql -f query='query{viewer{login}}'",
  "curl -X DELETE https://example.com/repos/o/r",
  // The word is data, not the mutation: reads that mention a delete name must not be denied.
  `gh api graphql -f query='query{search(query:"deleteRef",type:ISSUE,first:1){issueCount}}'`,
  `gh api graphql -f query='query{repository(owner:"o",name:"deleteRepository"){id}}'`,
  // Read queries built with shell variables are not mutations: only a fully hidden query is denied.
  String.raw`gh api graphql -f query="{search(query:\"is:$t org:$o\",type:ISSUE,first:1){issueCount}}"`,
  String.raw`gh api graphql -f query='query{node(id:"'$(gh api user --jq .node_id)'"){... on User{login}}}'`,
  String.raw`curl --request-target /repos/o/r/hooks/1 -X DELETE https://api.github.com`,
  'gh pr close 1 -R o/r -c "done -d"', // -d inside a comment is text, not the flag
  "gh release delete v1 -y",
  "gh api -X DELETE repos/o/r/labels/good%20first%20issue",
  "echo 1 | xargs -I{} gh api -X DELETE repos/o/r/hooks/{}",
  // A GET from code is not a delete.
  `node -e "fetch('https://api.github.com/repos/o/r')"`,
]

test.each(DENY)("Given `%s`, When the shell guard checks it, Then rule github-delete denies and points to approve_command", (line) => {
  const hit = checkShell(line, shellCtx(dir))
  expect(hit?.ruleId).toBe("github-delete")
  expect(hit?.message).toContain("approve_command")
})

test.each(ALLOW)("Given `%s`, When the shell guard checks it, Then it stays allowed", (line) => {
  expect(checkShell(line, shellCtx(dir))).toBeNull()
})

// ---------- C. cleanup-auto kind remote_branch_delete (through approve_command) ----------

const TIP = "a".repeat(40)
const OTHER = "b".repeat(40)

interface Hub {
  default: string | null
  protected: boolean | "error"
  tip: string | null
  merged: Array<{ head: string; oid: string }>
  compare: "ahead" | "behind" | "identical" | "diverged"
  calls: string[][]
}

const hub = (over: Partial<Hub> = {}): Hub => ({ default: "main", protected: false, tip: TIP, merged: [], compare: "ahead", calls: [], ...over })

// Only the Gh seam is fake. It answers the read calls the spec names and records every DELETE.
function makeGh(h: Hub): Gh {
  return (args) => {
    h.calls.push(args)
    if (args[0] === "auth") return { code: 1, stdout: "", stderr: "" }
    if (args[0] === "pr" && args[1] === "list") {
      const i = args.indexOf("--head")
      const head = i >= 0 ? args[i + 1] : undefined
      const st = args.indexOf("--state")
      if (st >= 0 && args[st + 1] !== "merged") return { code: 0, stdout: "[]", stderr: "" } // the fake holds merged PRs only
      const list = h.merged.filter((m) => !head || m.head === head)
      return { code: 0, stdout: JSON.stringify(list.map((m) => ({ number: 7, state: "MERGED", headRefName: m.head, headRefOid: m.oid, mergedAt: "2026-12-01T00:00:00Z" }))), stderr: "" }
    }
    if (args[0] === "api") {
      if (/delete/i.test(args.join(" "))) return { code: 0, stdout: "", stderr: "" }
      const path = (args.find((a) => /^\/?repos\//.test(a)) ?? "").replace(/^\//, "")
      const ok = (s: string) => ({ code: 0, stdout: `${s}\n`, stderr: "" })
      if (path === "repos/o/bt-x") return h.default === null ? { code: 1, stdout: "", stderr: "boom" } : ok(h.default)
      if (/^repos\/o\/bt-x\/branches\/[^/]+$/.test(path)) return h.protected === "error" ? { code: 1, stdout: "", stderr: "boom" } : ok(String(h.protected))
      if (/^repos\/o\/bt-x\/git\/ref\/heads\//.test(path)) return h.tip ? ok(h.tip) : { code: 1, stdout: "", stderr: "Not Found" }
      if (/^repos\/o\/bt-x\/compare\//.test(path)) return ok(h.compare)
    }
    return { code: 0, stdout: "{}", stderr: "" }
  }
}

const deletes = (h: Hub) => h.calls.filter((c) => c[0] === "api" && /delete/i.test(c.join(" ")))

const noJudge: typeof judge = async () => ({ matters: { value: 0.1, source: "jev" } })
const questionServer = { getClientVersion: () => ({ name: "opencode", version: "1.0.0" }), getClientCapabilities: () => ({}) } as unknown as Server

function rows(event: string) {
  const r = db.query("select rule_id, session_id, data_json from journal where event = ? order by seq asc").all(event) as Array<{ rule_id: string | null; session_id: string; data_json: string }>
  return r.filter((x) => x.session_id === "s1").map((x) => ({ rule_id: x.rule_id, data: JSON.parse(x.data_json) as Record<string, any> }))
}

const approve = (command: string, h: Hub) => approveCommand(questionServer, db, { session: "s1", command }, makeGh(h), spawnGit, noJudge)

const del = (b: string, method = "-X DELETE") => `gh api ${method} repos/o/bt-x/git/refs/heads/${b}`

const AUTO: Array<{ name: string; command: string; h: Hub; proof: string }> = [
  {
    name: "a merged PR for head b whose headRefOid is the branch tip",
    command: del("b"),
    h: hub({ merged: [{ head: "b", oid: TIP }] }),
    proof: "merged_pr",
  },
  {
    name: "no PR but the tip is behind the default branch (--method=DELETE form)",
    command: del("b", "--method=DELETE"),
    h: hub({ compare: "behind" }),
    proof: "in_default",
  },
  { name: "no PR but the tip is identical to the default branch", command: del("b"), h: hub({ compare: "identical" }), proof: "in_default" },
  { name: "no PR, identical tip, written -XDELETE", command: del("b", "-XDELETE"), h: hub({ compare: "identical" }), proof: "in_default" },
]

test.each(AUTO)("Given $name, When approve_command runs the remote branch DELETE, Then it runs with no question and one cleanup.auto row", async ({ command, h, proof }) => {
  const out = await approve(command, h)

  expect(out.ok).toBe(true)
  expect(out.needs_question).toBeFalsy()
  expect(out.questions).toBeUndefined()
  expect(deletes(h)).toHaveLength(1)
  expect(deletes(h)[0]!.join(" ")).toContain("repos/o/bt-x/git/refs/heads/b")
  const auto = rows("cleanup.auto")
  expect(auto).toHaveLength(1)
  expect(auto[0]!.rule_id).toBe("cleanup-auto")
  expect(auto[0]!.data.kind).toBe("remote_branch_delete")
  expect(auto[0]!.data.proof).toBe(proof)
  expect(rows("cleanup.auto_skipped")).toHaveLength(0)
})

const ASK: Array<{ name: string; command: string; h: Hub; reason: string }> = [
  { name: "an unmerged branch (compare ahead, no PR)", command: del("b"), h: hub(), reason: "remote_branch_unmerged" },
  { name: "a merged PR whose headRefOid is not the tip", command: del("b"), h: hub({ merged: [{ head: "b", oid: OTHER }] }), reason: "remote_branch_unmerged" },
  { name: "the default branch (develop)", command: del("develop"), h: hub({ default: "develop", compare: "identical" }), reason: "protected_branch" },
  { name: "a branch GitHub marks protected", command: del("b"), h: hub({ protected: true, compare: "identical" }), reason: "protected_branch" },
  { name: "an extra --hostname flag", command: `${del("b")} --hostname x`, h: hub({ compare: "identical" }), reason: "args_not_allowed" },
  { name: "two method flags", command: "gh api -X DELETE -X DELETE repos/o/bt-x/git/refs/heads/b", h: hub({ compare: "identical" }), reason: "args_not_allowed" },
  { name: "the path given twice", command: `${del("b")} repos/o/bt-x/git/refs/heads/b`, h: hub({ compare: "identical" }), reason: "args_not_allowed" },
  { name: "an invalid branch name (a..b)", command: del("a..b"), h: hub({ compare: "identical" }), reason: "args_not_allowed" },
  { name: "branch Main when the default is develop (main/master any case)", command: del("Main"), h: hub({ default: "develop", compare: "identical" }), reason: "protected_branch" },
  { name: "a protected lookup that errors", command: del("b"), h: hub({ protected: "error", compare: "identical" }), reason: "protected_branch" },
  { name: "a default-branch lookup that errors", command: del("b"), h: hub({ default: null, compare: "identical" }), reason: "default_branch_unavailable" },
  { name: "a tip lookup that fails", command: del("b"), h: hub({ tip: null, compare: "identical" }), reason: "branch_tip_unavailable" },
  { name: "a percent-encoded branch name (ma%69n is main)", command: del("ma%69n"), h: hub({ compare: "identical" }), reason: "args_not_allowed" },
  { name: "a diverged branch (compare diverged, no PR)", command: del("b"), h: hub({ compare: "diverged" }), reason: "remote_branch_unmerged" },
  { name: "a branch name with # (the URL fragment would delete main)", command: del("main#x"), h: hub({ compare: "identical" }), reason: "args_not_allowed" },
]

test.each(ASK)("Given $name, When approve_command runs the remote branch DELETE, Then it asks Alex with reason $reason and deletes nothing", async ({ command, h, reason }) => {
  const out = await approve(command, h)

  expect(out.ok).toBe(false)
  expect(out.needs_question).toBe(true)
  expect(deletes(h)).toHaveLength(0)
  expect(rows("cleanup.auto")).toHaveLength(0)
  const skipped = rows("cleanup.auto_skipped")
  expect(skipped).toHaveLength(1)
  expect(skipped[0]!.data.reason).toBe(reason)
})

test("Given a tag ref DELETE that looks provably safe, When approve_command runs it, Then it asks Alex and journals no cleanup.auto row", async () => {
  const h = hub({ compare: "identical" })
  const out = await approve("gh api -X DELETE repos/o/bt-x/git/refs/tags/v1", h)

  expect(out.needs_question).toBe(true)
  expect(deletes(h)).toHaveLength(0)
  expect(rows("cleanup.auto")).toHaveLength(0)
})

test("Given 30 cleanup.auto rows in the last hour, When a provably merged remote branch DELETE arrives, Then it asks with reason hourly_cap", async () => {
  upsertSession(db, { id: "prior", tool: "unknown" })
  for (let i = 0; i < 30; i++) append(db, { session_id: "prior", event: "cleanup.auto", outcome: "allow", time: Date.now(), data: { kind: "branch-delete" } })
  const h = hub({ compare: "identical" })
  const out = await approve(del("b"), h)

  expect(out.needs_question).toBe(true)
  expect(deletes(h)).toHaveLength(0)
  expect(rows("cleanup.auto_skipped")[0]!.data.reason).toBe("hourly_cap")
})

// ---------- B. other dangerous deletes reach approve_command ----------

test("Given gh api -X DELETE on a ruleset, When approve_command runs it, Then it asks Alex instead of answering Not needed", async () => {
  const h = hub()
  const out = await approve("gh api -X DELETE repos/o/bt-x/rulesets/5", h)

  expect(out.message).not.toContain("Not needed")
  expect(out.needs_question).toBe(true)
  expect(deletes(h)).toHaveLength(0)
})

const shellEv = (command: string): HarnessEvent => ({
  v: 1,
  event: "tool.before",
  tool: "opencode",
  session: "s-gd",
  cwd: "/tmp/opencode",
  time: Date.now(),
  toolName: "shell",
  input: { command, cwd: "/tmp/opencode" },
})

// Through decide(): proves the rule is wired into the shell policy, not only present in checkShell.
// Each line is a way to reach a dangerous delete that the first rule version let through.
const BYPASS: Array<[string, string?]> = [
  ["gh api -X DELETE repos/o/r/rulesets/5"],
  ["gh api -X GET repos/o/r -X DELETE"],
  ["gh api /graphql -f query='mutation{deleteRef(input:{}){x}}'"],
  ["gh api graphql -F query=@q.graphql"],
  ['gh api graphql -f query="$Q"'],
  ['gh api graphql -f query="mutation{$X}"'],
  [String.raw`http api.github.com/graphql query:='"mutation{deleteRef(input:{refId:1}){a}}"'`],
  [String.raw`curl -X DELETE https://api.github.com/repos/o/[r-s]`],
  [String.raw`curl --request-target /repos/o/r -X DELETE https://api.github.com`],
  ["gh pr close 1 --delete-branch"],
  ["gh pr close 1 -d"],
  ["gh release delete v1 --cleanup-tag -y"],
  ["curl -X DELETE https://api.github.com:443/repos/o/r"],
  ["curl -sSX DELETE https://api.github.com/repos/o/r"],
  ["curl -X DELETE https://user@api.github.com/repos/o/r"],
  [`python3 -c "import requests;requests.delete('https://api.github.com/repos/o/r')"`],
  [`node -e "fetch('https://api.github.com/repos/o/r',{method:'DELETE'})"`],
  ["echo r | xargs -I{} gh api -X DELETE repos/o/{}", "any"], // denied by any rule is fine
  ["gh api -X DELETE repos%2Fo%2Fr"],
  ["gh api -X DELETE repositories/123"],
  ["gh alias set nuke 'api -X DELETE repos/o/r'"],
  ["gh api -iX DELETE repos/o/r"],
  ["gh api -sX DELETE repos/o/r"],
  ["M=DELETE; gh api -X $M repos/o/r"],
  ["curl -X $M https://api.github.com/repos/o/r"],
  [`curl -X POST https://api.github.com/graphql -d '{"query":"mutation{deleteRepository(input:{}){x}}"}'`],
  [`wget --post-data='{"query":"mutation{deleteRef(input:{}){x}}"}' https://api.github.com/graphql`],
  ["gh api graphql -f query='mutation{deleteRef(input:{}){x}}'"],
  ["curl -X DELETE https://api.github.com:/repos/o/r"],
  ["gh api -X DELETE REPOS/o/r"],
  ["gh api -iX PUT repos/o/r/pulls/1/merge", "merge-in-shell"], // a merge the shell guard already owns, hidden behind a clustered flag
  ["http DELETE https://api.github.com/repos/o/r"],
  ["xh DELETE https://api.github.com/orgs/o"],
  ["http POST https://api.github.com/graphql query='mutation{deleteRef(input:{}){x}}'"],
  ["gh api -X DELETE repos/o/{r,s}"],
  [`python3 -c "import requests as r;r.delete('https://api.github.com/repos/o/r')"`],
  [`node -e "require('https').request('https://api.github.com/repos/o/r',{method:'DELETE'})"`],
  ["gh api -X DELETE /api/v3/repos/o/r"],
  ["gh alias import a.yml"], // the alias deny has its own message (no approve_command), so it lives here
  ["curl -F 'query=mutation{deleteRef(input:{}){x}}' https://api.github.com/graphql"],
]

test.each(BYPASS)("Given `%s`, When the harness decides a shell call, Then it denies", async (command, rule = "github-delete") => {
  const out = await decide(shellEv(command))

  expect(out.outcome).toBe("deny")
  if (rule !== "any") expect(out.ruleId).toBe(rule)
})

// Code Mode `execute` carries the same delete as JavaScript, with backtick strings.
test("Given Code Mode code that fetches a repo DELETE with template strings, When the harness decides, Then it denies with rule github-delete", async () => {
  const code = "await fetch(`https://api.github.com/repos/o/r`,{method:`DELETE`})"
  const out = await decide(fromOpenCode("tool.before", { sessionID: "s-gd", cwd: "/tmp/opencode", tool: "execute", input: { code } }))

  expect(out.outcome).toBe("deny")
  expect(out.ruleId).toBe("github-delete")
})

test.each(ALLOW)("Given `%s`, When the harness decides a shell call, Then it allows", async (command) => {
  expect((await decide(shellEv(command))).outcome).toBe("allow")
})
