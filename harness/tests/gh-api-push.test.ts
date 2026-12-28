// Rule push-gate for `gh api`: a commit or branch update made through the GitHub API needs the same proof as `git push`.
// Real git in a temp repo and real verify() bundles. Each table collects every wrong row, so one run names them all.
import { afterAll, beforeAll, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { closeCore } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { seed } from "../src/ledger/registry.ts"
import { pushGate } from "../src/proof/gate.ts"
import { verify } from "../src/proof/verify.ts"
import { shellCtx } from "../src/shell/ctx.ts"
import { checkShell } from "../src/shell/rules.ts"

const R = "repos/acme/app"
const URL_R = `https://api.github.com/${R}`
const UNKNOWN_SHA = "0123456789abcdef0123456789abcdef01234567"

let base: string
let repo: string
let db: Database
const sha = { green: "", red: "", none: "", doc: "", onMain: "" }
const prev = { HOME: process.env.HOME, HARNESS_STATE_DIR: process.env.HARNESS_STATE_DIR }

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function commitOn(branch: string, file: string): string {
  git(repo, "checkout", "-q", "-B", branch, "main")
  mkdirSync(dirname(join(repo, file)), { recursive: true })
  writeFileSync(join(repo, file), `${branch}\n`)
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", branch)
  return git(repo, "rev-parse", "HEAD")
}

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "harness-gh-api-push-")))
  process.env.HOME = join(base, "home")
  process.env.HARNESS_STATE_DIR = join(base, "state")
  mkdirSync(process.env.HOME, { recursive: true })
  mkdirSync(process.env.HARNESS_STATE_DIR, { recursive: true })

  const bare = join(base, "bare.git")
  repo = join(base, "repo")
  git(base, "init", "--bare", "-q", "-b", "main", bare)
  git(base, "clone", "-q", bare, repo)
  git(repo, "config", "user.name", "t")
  git(repo, "config", "user.email", "t@t")
  writeFileSync(join(repo, "README.md"), "# init\n")
  git(repo, "add", "-A")
  git(repo, "commit", "-q", "-m", "init")
  git(repo, "push", "-q", "-u", "origin", "main")
  git(repo, "remote", "set-head", "origin", "main")
  // A code commit already on the remote default branch, one behind its tip, with no bundle.
  for (const f of ["old.ts", "tip.ts"]) {
    writeFileSync(join(repo, f), `${f}\n`)
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", f)
  }
  git(repo, "push", "-q", "origin", "main")
  git(repo, "remote", "set-url", "origin", "https://github.com/acme/app.git")
  sha.onMain = git(repo, "rev-parse", "HEAD~1")

  closeCore()
  db = openLedger()
  seed(db)

  sha.green = commitOn("green", "src/green.ts")
  expect((await verify(db, { session: "s1", cwd: repo, commands: ["test -f src/green.ts"] })).verdict).toBe("green")
  sha.red = commitOn("red", "src/red.ts")
  expect((await verify(db, { session: "s1", cwd: repo, commands: ["exit 1"] })).verdict).toBe("red")
  sha.none = commitOn("none", "src/none.ts")
  sha.doc = commitOn("doc", "docs/note.md")
  git(repo, "checkout", "-q", "main")
})

afterAll(() => {
  closeCore()
  db.close()
  for (const [k, v] of Object.entries(prev)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  rmSync(base, { recursive: true, force: true })
})

const gate = (command: string) => pushGate(db, { cwd: repo, command })?.ruleId ?? "allow"
const wrong = (commands: string[], want: "allow" | "push-gate") => commands.filter((c) => gate(c) !== want)

test("A1: given a commit, when the API moves or creates a branch to it, then it is judged like `git push S:refs/heads/B`", () => {
  // [branch, commit, expected]. Where the git push gate implements the rule, it is asserted too, so the fixture is sound.
  const rows: Array<[string, keyof typeof sha, "allow" | "push-gate"]> = [
    ["main", "green", "allow"],
    ["main", "doc", "allow"],
    ["main", "onMain", "allow"],
    ["feat", "onMain", "allow"],
    ["main", "red", "push-gate"],
    ["main", "none", "push-gate"],
    ["master", "red", "push-gate"],
    ["feat", "green", "allow"],
    ["feat", "red", "allow"],
    ["feat", "none", "push-gate"],
  ]
  const bad: string[] = []
  for (const [b, k, want] of rows) {
    const s = sha[k]
    const commands = [
      // git push has no "already on the remote default branch" allowance today, so that row checks the API only.
      ...(k === "onMain" ? [] : [`git push origin ${s}:refs/heads/${b}`]),
      `gh api -X PATCH ${R}/git/refs/heads/${b} -f sha=${s} -F force=false`,
      `gh api ${R}/git/refs -f ref=refs/heads/${b} -f sha=${s}`,
    ]
    for (const c of commands) if (gate(c) !== want) bad.push(`${k} -> ${b}, want ${want}: ${c}`)
  }
  expect(bad).toEqual([])
})

test("A1: given any gh api spelling of a branch update, when the commit is unproven, then it is denied", () => {
  const s = sha.none
  const denied = [
    `gh api -XPATCH ${R}/git/refs/heads/main -f sha=${s}`,
    `gh api --method=PATCH /${R}/git/refs/heads/main -f sha=${s}`,
    `gh api ${R}/git/refs/heads/main --field sha=${s} --method PATCH`,
    `gh api -f sha=${s} ${URL_R}/git/refs/heads/main -X PATCH`,
    `gh api -R acme/app -X PATCH ${R}/git/refs/heads/main --raw-field sha=${s}`,
    `gh api -X POST ${R}/git/refs -f ref=refs/heads/main -f sha=${s}`,
    `gh api /${R}/git/refs --field=ref=refs/heads/main --field=sha=${s}`,
    `gh api --raw-field ref=refs/heads/main -F sha=${s} ${URL_R}/git/refs`,
    `echo start && gh api -X PATCH ${R}/git/refs/heads/main -f sha=${s}`,
  ]
  expect(wrong(denied, "push-gate")).toEqual([])
  expect(wrong(denied.map((c) => c.replace(s, sha.green)), "allow")).toEqual([])
})

test("A2: given a sha the gate cannot check, when the API updates a branch, then it is denied", () => {
  const denied = [
    `gh api -X PATCH ${R}/git/refs/heads/main -f sha=$SHA`,
    `gh api -X PATCH ${R}/git/refs/heads/feat -f sha="$(git rev-parse HEAD)"`,
    `gh api -X PATCH ${R}/git/refs/heads/main -f sha=${UNKNOWN_SHA}`,
    `gh api -X PATCH ${R}/git/refs/heads/feat -f sha=${UNKNOWN_SHA}`,
    `gh api -X PATCH ${R}/git/refs/heads/main -F force=false`,
    `gh api -X PATCH ${R}/git/refs/heads/main --input body.json`,
    `gh api ${R}/git/refs -f ref=refs/heads/feat`,
  ]
  expect(wrong(denied, "push-gate")).toEqual([])
})

test("A3: given a green commit, when the API force-updates a branch, then it is denied", () => {
  const ctx = shellCtx(repo)
  const commands = ["main", "feat"].flatMap((b) => [
    `gh api -X PATCH ${R}/git/refs/heads/${b} -f sha=${sha.green} -F force=true`,
    `gh api ${R}/git/refs/heads/${b} -XPATCH -f force=true -f sha=${sha.green}`,
    `gh api --method=PATCH ${URL_R}/git/refs/heads/${b} -f sha=${sha.green} --field force=true`,
  ])
  const allowed = commands.filter((c) => gate(c) !== "push-gate" && checkShell(c, ctx)?.ruleId !== "destructive-git")
  expect(allowed).toEqual([])
})

test("A4: given the contents API commits straight to GitHub, when the path is not a doc, then it is denied", () => {
  const body = "-f message=m -f content=eA== -f sha=abc"
  const denied = [
    `gh api -X PUT ${R}/contents/src/app.ts ${body}`,
    `gh api -XPUT /${R}/contents/src/app.ts ${body} -f branch=feat`,
    `gh api ${URL_R}/contents/package.json ${body} --method=PUT`,
    `gh api -R acme/app --method DELETE ${R}/contents/src/app.ts -f message=m -f sha=abc`,
    `gh api -X DELETE "${R}/contents/src/app.ts?ref=notes.md" -f message=m -f sha=abc`,
    `gh api -X PUT ${R}/contents/$FILE ${body}`,
  ]
  const allowed = [
    `gh api -X PUT ${R}/contents/README.md ${body}`,
    `gh api -X PUT "/${R}/contents/docs/guide.md?ref=main" ${body}`,
    `gh api --method=DELETE ${URL_R}/contents/.canon/spec.yaml -f message=m -f sha=abc`,
  ]
  expect(wrong(denied, "push-gate")).toEqual([])
  expect(wrong(allowed, "allow")).toEqual([])
})

test("A5: given a GraphQL mutation that moves a branch, when it runs through gh api, then it is denied", () => {
  const commit = "mutation($i: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $i) { commit { oid } } }"
  const ref = 'mutation { updateRef(input: {refId: "R_1", oid: "abc"}) { ref { name } } }'
  const denied = [
    `gh api graphql -f query='${commit}'`,
    `gh api /graphql -F query='${ref}'`,
    `gh api ${"https://api.github.com/graphql"} --raw-field query='${ref}'`,
    `gh api -X POST graphql --field=query='${commit}'`,
  ]
  expect(wrong(denied, "push-gate")).toEqual([])
})

test("A6: given a call that moves no branch, when it runs through gh api, then it stays allowed", () => {
  const s = sha.none
  const allowed = [
    `gh api ${R}/contents/src/app.ts`,
    `gh api -X GET ${R}/contents/src/app.ts -f ref=main`,
    `gh api "${R}/contents/src/app.ts?ref=main" --jq .sha`,
    `gh api ${R}/git/refs`,
    `gh api ${R}/git/refs/heads/main`,
    `gh api --method=GET /${R}/git/ref/heads/main`,
    `gh api ${R}/git/refs -f ref=refs/tags/v1 -f sha=${s}`,
    `gh api -X PATCH ${R}/git/refs/tags/v1 -f sha=${s} -F force=true`,
    `gh api ${R}/git/blobs -f content=x -f encoding=utf-8`,
    `gh api ${R}/git/trees -f base_tree=${s} -f 'tree[][path]=src/a.ts'`,
    `gh api -X POST ${R}/git/commits -f message=m -f tree=${s} -f 'parents[]=${s}'`,
    `gh api graphql -f query='query { viewer { login } }'`,
  ]
  expect(wrong(allowed, "allow")).toEqual([])
})

test("A7: given a GraphQL body that can move a branch or cannot be read, when it runs through gh api, then it is denied", () => {
  const denied = [
    `gh api graphql -f query='mutation{updateRefs(input:{repositoryId:"R",refUpdates:[{name:"refs/heads/main",afterOid:"abc",force:true}]}){clientMutationId}}'`,
    `gh api graphql -f query='mutation{createRef(input:{repositoryId:"R",name:"refs/heads/x",oid:"abc"}){ref{name}}}'`,
    `gh api graphql -f query='mutation{mergeBranch(input:{repositoryId:"R",base:"main",head:"x"}){clientMutationId}}'`,
    'gh api graphql -f query="$(cat m.graphql)"',
    'gh api graphql -f query="$(<m.graphql)"',
    'gh api graphql -F query="$Q"',
    'gh api graphql -f query="mutation{ $BODY }"',
  ]
  const allowed = [
    `gh api graphql -f query='query($owner:String!,$n:Int!){repository(owner:$owner,name:"a"){issue(number:$n){id}}}' -f owner=acme -F n=1`,
    `gh api graphql -f query='mutation($id:ID!,$b:String!){addComment(input:{subjectId:$id,body:$b}){clientMutationId}}' -f id=I -f b='about updateRef'`,
  ]
  expect(wrong(denied, "push-gate")).toEqual([])
  expect(wrong(allowed, "allow")).toEqual([])
})

test("A8: given a write whose path hides behind a variable or an odd spelling, when it may reach code, then it is denied", () => {
  const body = "-f message=m -f content=eA=="
  const denied = [
    `gh api -X PUT ${R}/cont$E/src/app.ts ${body}`,
    `gh api -X PUT repos/$REPO/$KIND/src/app.ts ${body}`,
    `gh api -X PUT "$EP" ${body}`,
    `gh api -X PATCH "$EP" -f sha=${sha.none}`,
    `gh api -X PATCH ${R}/git/$X/heads/main -f sha=${sha.none}`,
    `gh api $EP -f query='mutation{updateRef(input:{}){ref{name}}}'`,
    `gh api -X PUT repos/$REPO/contents/src/app.ts ${body}`,
    `gh api -X PUT repos/$REPO/contents/issues/app.ts ${body}`,
    `gh api -X PATCH repos/$REPO/git/refs/heads/main -f sha=${sha.none}`,
    `gh api repos/$OWNER/$NAME/git/refs -f ref=refs/heads/x -f sha=${sha.none}`,
    `gh api -X PUT repos/$OWNER/app/contents/src/app.ts ${body}`,
    `gh api -X PUT repos/$OWNER/$NAME/contents/src/app.ts ${body}`,
    `gh api repos/$REPO/merges -f base=main -f head=x`,
    `gh api -X PATCH repositories/123/git/refs/heads/main -f sha=${sha.none}`,
    `gh api -X PUT repositories/123/contents/src/app.ts ${body}`,
    `gh api -X PATCH "repos/acme/\${REPO##*/}/git/refs/heads/main" -f sha=${sha.none} -F force=true`,
    `for r in acme/app; do gh api -X PATCH "repos/acme/\${r##*/}/git/refs/heads/main" -f sha=${sha.none}; done`,
    `gh api -X PUT "repos/acme/\${REPO#*/}/contents/src/a.ts" ${body}`,
    `gh api "repos/acme/\${REPO#*/}/git/refs" -f ref=refs/heads/main -f sha=${sha.none}`,
    `gh api -X POST "repos/acme/\${REPO#*/}/merges" -f base=main -f head=x`,
    `gh api -X PUT "repos/\${REPO:?}/contents/src/a.ts" ${body}`,
    `gh api -X PATCH "repos/$OWNER/\${REPO##*/}/git/refs/heads/main" -f sha=${sha.none}`,
    `gh api -X PATCH "repos/\${URL#https://github.com/}/git/refs/heads/main" -f sha=${sha.none}`,
    `gh api -X PUT "repos/$(cat /tmp/repo)/contents/src/a.ts" ${body}`,
    `gh api -X PATCH "repos/$(git remote get-url origin | sed 's#.*github.com/##')/git/refs/heads/main" -f sha=${sha.none}`,
    `gh api -X PUT "repos/$REPO/$FILEPATH" ${body}`,
    `gh api -X PUT "repos/$ENDPOINT" ${body}`,
    'gh api graphql -f query="$1"',
    'gh api graphql -f query="$@"',
    'gh api graphql -f query="`cat m.graphql`"',
    `gh api -X PUT ${R}/c%6Fntents/src/app.ts ${body}`,
    `gh api -X PATCH ${R}/git/%72efs/heads/main -f sha=${sha.none}`,
    `gh api -X PATCH ${R}/git//refs/heads/main -f sha=${sha.none}`,
    `gh api -X PATCH ${R}/git/x/../refs/heads/main -f sha=${sha.none}`,
    `gh api ${R}/merges -f base=main -f head=x`,
  ]
  expect(wrong(denied, "push-gate")).toEqual([])
})

test("A9: given an ordinary API write, when its path has a variable or a segment named contents, then it stays allowed", () => {
  const allowed = [
    `gh api repos/$REPO/issues/$N/comments -f body=hi`,
    `gh api repos/$REPO/issues/$PREFS/comments -f body=hi`,
    `gh api "repos/$OWNER/$NAME/pulls/$N/comments" -f body=hi`,
    `gh api repos/acme/contents/issues -f title=t`,
    `gh api -X PATCH repos/acme/contents -f description=d`,
    `gh api -X PUT ${R}/environments/contents`,
    `gh api -X DELETE ${R}/issues/1/labels/contents`,
    `gh api -X DELETE ${R}/issues/1/labels/a%20b`,
    `gh api ${R}/git/refs -f ref="refs/tags/$TAG" -f sha=${sha.none}`,
    `gh api repos/$REPO/contents/src/app.ts`,
    `gh api -X DELETE ${R}/git/refs/heads/$BRANCH`,
    `gh api -X DELETE repos/$REPO/git/refs/heads/feat/x`,
    `for b in a b; do gh api -X DELETE "${R}/git/refs/heads/$b"; done`,
    `gh api -X DELETE ${R}/git/refs/tags/$TAG`,
    `gh api repos/$REPO/git/refs -f ref=refs/tags/v1 -f sha=${sha.none}`,
    `gh api repos/$OWNER/$REPO/git/refs -f ref="refs/tags/$TAG" -f sha=${sha.none}`,
    `gh api ${R}/git/refs -f ref="refs/tags/v$(cat VERSION)" -f sha=${sha.none}`,
    `gh api ${R}/commits/$SHA/comments -f body=hi`,
    `gh api repos/$REPO/commits/$SHA/comments -f body=hi`,
    `gh api "repos/$(gh repo view --json nameWithOwner -q .nameWithOwner)/issues/1/comments" -f body=hi`,
    `gh api -X PATCH repos/$OWNER/$REPO -f delete_branch_on_merge=true`,
    `gh api -X PATCH repos/$REPO -f delete_branch_on_merge=true`,
    `gh api -X PUT ${R}/branches/$B/protection --input p.json`,
    `gh api -X PUT repos/$REPO/branches/main/protection --input p.json`,
    `gh api -X PUT repos/$REPO/branches/$B/protection --input p.json`,
    `gh api -X PUT ${R}/collaborators/$USER -f permission=push`,
    `gh api repos/$REPO/rulesets --input r.json`,
    `gh api "repos/acme/\${REPO##*/}/issues/1/comments" -f body=hi`,
    `gh api -X DELETE "repos/\${REPO:?}/git/refs/heads/x"`,
    `gh api -X PATCH "repos/acme/\${REPO##*/}/git/refs/heads/main" -f sha=${sha.green}`,
    `gh api -X PUT repos/$OWNER/$REPO/vulnerability-alerts`,
    `gh api -X PUT repos/$OWNER/$REPO/automated-security-fixes`,
    `gh api -X PUT repos/$REPO/topics -f "names[]=a"`,
    `gh api -X PATCH notifications/threads/$ID`,
    `gh api -X PATCH gists/$ID -f description=d`,
    `gh api -X PUT orgs/$ORG/teams/t/repos/acme/app -f permission=push`,
    `gh api -X PATCH repos/$REPO/git/refs/heads/feat -f sha=${sha.green}`,
    `gh api repos/$OWNER/$REPO/git/refs -f ref=refs/heads/feat -f sha=${sha.green}`,
    `gh api -X PUT repos/$REPO/contents/README.md -f message=m -f content=eA==`,
    `gh api -X DELETE ${R}/issues/1/labels/100%`,
    `gh api graphql -f query='mutation($i:ID!){addComment(input:{subjectId:$i,body:"run \`make\`"}){clientMutationId}}' -f i=1`,
  ]
  expect(wrong(allowed, "allow")).toEqual([])
})

test("A10: given `cd <repo> && gh api`, when the commit is checked, then it is checked in that repo", () => {
  const from = (s: string) =>
    pushGate(db, { cwd: base, command: `cd ${repo} && gh api -X PATCH ${R}/git/refs/heads/main -f sha=${s}` })?.ruleId
  expect(from(sha.green)).toBeUndefined()
  expect(from(sha.none)).toBe("push-gate")
})
