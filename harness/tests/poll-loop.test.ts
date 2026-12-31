import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import type { HarnessEvent } from "../src/types.ts"

let dir: string
let prevStateDir: string | undefined
let prevDisable: string | undefined

beforeEach(() => {
  prevStateDir = process.env.HARNESS_STATE_DIR
  prevDisable = process.env.HARNESS_DISABLE
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-poll-loop-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
})

afterEach(() => {
  closeCore()
  if (prevStateDir === undefined) delete process.env.HARNESS_STATE_DIR
  else process.env.HARNESS_STATE_DIR = prevStateDir
  if (prevDisable === undefined) delete process.env.HARNESS_DISABLE
  else process.env.HARNESS_DISABLE = prevDisable
  rmSync(dir, { recursive: true, force: true })
})

const shellEv = (
  command: string,
  opts: {
    session?: string
    parentSession?: string | null
    agentId?: string
    time?: number
    background?: boolean
    run_in_background?: boolean
  } = {},
): HarnessEvent => {
  const input: Record<string, unknown> = { cwd: "/tmp/opencode", command }
  if (opts.background !== undefined) input.background = opts.background
  if (opts.run_in_background !== undefined) input.run_in_background = opts.run_in_background
  const ev: HarnessEvent & { agentId?: string } = {
    v: 1,
    event: "tool.before",
    tool: "opencode",
    session: opts.session ?? "s-root",
    parentSession: opts.parentSession ?? null,
    cwd: "/tmp/opencode",
    time: opts.time ?? 1_700_000_000_000,
    toolName: "shell",
    input,
  }
  if (opts.agentId) ev.agentId = opts.agentId
  return ev
}

test("root session: same target 3 times in 10 min denies with babysitter in message", async () => {
  const t0 = 1_700_000_000_000
  expect((await decide(shellEv("gh run view 12345", { session: "s-run", time: t0 }))).outcome).toBe("allow")
  expect((await decide(shellEv("gh run view 12345", { session: "s-run", time: t0 + 60_000 }))).outcome).toBe("allow")

  const dRun = await decide(shellEv("gh run view 12345", { session: "s-run", time: t0 + 120_000 }))
  expect(dRun.outcome).toBe("deny")
  expect(dRun.ruleId).toBe("poll-loop")
  expect(dRun.message).toContain("babysitter")
  expect(dRun.message).toContain("3 status checks in 10 min")

  expect((await decide(shellEv("sleep 58", { session: "s-sleep", time: t0 }))).outcome).toBe("allow")
  expect((await decide(shellEv("sleep 58", { session: "s-sleep", time: t0 + 60_000 }))).outcome).toBe("allow")
  const dSleep = await decide(shellEv("sleep 58", { session: "s-sleep", time: t0 + 120_000 }))
  expect(dSleep.outcome).toBe("deny")
  expect(dSleep.ruleId).toBe("poll-loop")
  expect(dSleep.message).toContain("babysitter")
})

test("different targets in 10 min do not deny", async () => {
  const t0 = 1_700_000_000_000
  const cmds = [
    "gh run view 1",
    "gh run view 2",
    "gh run view 3",
    "gh pr checks 5 -R o/a",
    "gh pr checks 6 -R o/b",
    "gh run list -R o/a -w ci.yml",
    "gh run list -R o/b -w deploy.yml",
    "gh api repos/o/a/actions/runs",
    "gh api repos/o/b/actions/runs",
  ]
  for (let i = 0; i < cmds.length; i++) {
    const d = await decide(shellEv(cmds[i]!, { session: "s-diff", time: t0 + i * 5_000 }))
    expect(d.outcome).toBe("allow")
  }
})

test("gh run view with --log or --log-failed is not a poll", async () => {
  const t0 = 1_700_000_000_000
  for (let i = 0; i < 5; i++) {
    const d = await decide(shellEv("gh run view 12345 --job 99 --log-failed", { session: "s-logs", time: t0 + i * 5_000 }))
    expect(d.outcome).toBe("allow")
  }
  for (let i = 0; i < 4; i++) {
    const cmd = ["gh run view 12345 --log", "gh run view 12345 --log=true", "gh run view 12345 --log-failed=true", "gh run view 12345 --log-failed"][i]!
    const d = await decide(shellEv(cmd, { session: "s-logs2", time: t0 + i * 5_000 }))
    expect(d.outcome).toBe("allow")
  }
})

test("polls older than 10 min do not count toward the 3-poll limit", async () => {
  const t0 = 1_700_000_000_000
  expect((await decide(shellEv("gh api repos/o/r/actions/runs", { time: t0 }))).outcome).toBe("allow")
  expect((await decide(shellEv("gh api repos/o/r/actions/runs", { time: t0 + 60_000 }))).outcome).toBe("allow")

  // After 10 min from both prior polls, both have expired so 2 new polls on the same target are allowed and the 3rd denies.
  const tLater = t0 + 11 * 60_000 + 1
  expect((await decide(shellEv("gh api repos/o/r/actions/runs", { time: tLater }))).outcome).toBe("allow")
  expect((await decide(shellEv("gh api repos/o/r/actions/runs", { time: tLater + 10_000 }))).outcome).toBe("allow")

  const d3 = await decide(shellEv("gh api repos/o/r/actions/runs", { time: tLater + 20_000 }))
  expect(d3.outcome).toBe("deny")
  expect(d3.ruleId).toBe("poll-loop")
})

test("worker sessions are not counted for regular polls (parentSession and Claude agentId)", async () => {
  const t0 = 1_700_000_000_000
  for (let i = 0; i < 4; i++) {
    const d = await decide(shellEv("gh run view 1", { session: "s-worker", parentSession: "s-root", time: t0 + i * 5_000 }))
    expect(d.outcome).toBe("allow")
  }
  for (let i = 0; i < 4; i++) {
    const d = await decide(shellEv("gh pr checks 5", { session: "s-root", agentId: "agent-sub-1", time: t0 + i * 5_000 }))
    expect(d.outcome).toBe("allow")
  }
  // Root session itself still has 0 polls counted after the Claude subagent ran 4 polls under the same session id.
  expect((await decide(shellEv("gh run view 1", { session: "s-root", time: t0 + 30_000 }))).outcome).toBe("allow")
  expect((await decide(shellEv("gh run view 1", { session: "s-root", time: t0 + 35_000 }))).outcome).toBe("allow")
})

test("loop with sleep >= 30 s denies on the 1st call (including workers)", async () => {
  const t0 = 1_700_000_000_000
  // 2 * 30 s = 60 s passes long-wait, so poll-loop must catch and deny it on the 1st call with babysitter.
  const dRoot = await decide(shellEv("for i in 1 2; do sleep 30; gh run view 1; done", { session: "s-loop-2", time: t0 }))
  expect(dRoot.outcome).toBe("deny")
  expect(dRoot.ruleId).toBe("poll-loop")
  expect(dRoot.message).toContain("babysitter")

  const dWorker = await decide(
    shellEv("for i in 1 2; do sleep 30; gh run view 1; done", { session: "s-loop-w", parentSession: "s-root", time: t0 }),
  )
  expect(dWorker.outcome).toBe("deny")
  expect(dWorker.ruleId).toBe("poll-loop")
})

test("background --watch is not counted as a poll; foreground --watch stays denied for workers", async () => {
  const t0 = 1_700_000_000_000
  expect((await decide(shellEv("gh pr checks 5 --watch", { background: true, time: t0 }))).outcome).toBe("allow")
  expect((await decide(shellEv("gh pr checks 5 --watch", { run_in_background: true, time: t0 + 1000 }))).outcome).toBe("allow")
  expect((await decide(shellEv("gh run watch 123", { background: true, time: t0 + 2000 }))).outcome).toBe("allow")

  const fgWorker = await decide(shellEv("gh pr checks 5 --watch", { session: "s-fg-worker", parentSession: "s-fg-root", time: t0 }))
  expect(fgWorker.outcome).toBe("deny")
  expect(fgWorker.ruleId).toBe("long-wait")
})

test("plain gh pr view, non-GET gh api, and distinct curl URLs are not polls; repeated curl URL is a poll", async () => {
  const t0 = 1_700_000_000_000
  const nonPolls = [
    "gh pr view 5",
    "gh pr view 5 --json title,body",
    "gh pr view 5 -R owner/repo --json state,url",
    "gh api -X POST repos/o/r/actions/runs/1/rerun",
    "curl -s https://api.example.com/a",
    "curl -s https://api.example.com/b",
    "curl -s https://api.example.com/c",
  ]
  for (let i = 0; i < nonPolls.length; i++) {
    const d = await decide(shellEv(nonPolls[i]!, { session: "s-np", time: t0 + i * 1000 }))
    expect(d.outcome).toBe("allow")
  }

  // Repeating the same curl URL counts as a poll (first hit recorded above, next 2 polls ok, 3rd poll denies).
  expect((await decide(shellEv("curl -s https://api.example.com/a", { session: "s-np", time: t0 + 20_000 }))).outcome).toBe("allow")
  expect((await decide(shellEv("curl -s https://api.example.com/a", { session: "s-np", time: t0 + 25_000 }))).outcome).toBe("allow")
  const dDeny = await decide(shellEv("curl -s https://api.example.com/a", { session: "s-np", time: t0 + 30_000 }))
  expect(dDeny.outcome).toBe("deny")
  expect(dDeny.ruleId).toBe("poll-loop")
  expect(dDeny.message).toContain("babysitter")
})

test("git fetch with work or inspection (show/diff/ls-tree) is not a poll; bare git fetch x3 denies", async () => {
  const t0 = 1_700_000_000_000
  const workCmds = [
    "git fetch -q origin && git rebase origin/main",
    "git fetch -q origin; git push -q origin HEAD:main",
    "git fetch origin && git cherry-pick abc",
    "git fetch origin && git show origin/main:README.md",
    "git fetch origin && git show origin/main:README.md",
    "git fetch origin && git show origin/main:README.md",
    "git fetch origin && git show origin/main:README.md",
    "git fetch origin && git diff origin/main",
    "git fetch origin && git ls-tree origin/main",
  ]
  for (let k = 0; k < workCmds.length; k++) {
    expect((await decide(shellEv(workCmds[k]!, { time: t0 + k * 5_000 }))).outcome).toBe("allow")
  }
  // A fetch that only reads (or bare fetch) in the same dir is still a poll.
  expect((await decide(shellEv("git fetch origin && git status", { time: t0 + 60_000 }))).outcome).toBe("allow")
  expect((await decide(shellEv("git fetch origin", { time: t0 + 70_000 }))).outcome).toBe("allow")
  expect((await decide(shellEv("git fetch origin && git log -1", { time: t0 + 80_000 }))).outcome).toBe("deny")
})

// One root session per command list, one call every 5 s; returns the outcome of each call.
const outcomesOf = async (session: string, commands: string[]) => {
  const outcomes: string[] = []
  for (const [i, command] of commands.entries()) {
    outcomes.push((await decide(shellEv(command, { session, time: 1_700_000_000_000 + i * 5_000 }))).outcome)
  }
  return outcomes
}

test("given one checkout, when git fetch changes remote or ref it passes, and the 3rd check of one remote and ref denies", async () => {
  expect(await outcomesOf("s-refs", ["git fetch origin main", "git fetch origin dev", "git fetch origin release"])).toEqual(["allow", "allow", "allow"])
  expect(await outcomesOf("s-remotes", ["git fetch origin main", "git fetch upstream main", "git fetch fork main"])).toEqual(["allow", "allow", "allow"])
  expect(
    await outcomesOf("s-same-ref", ["git fetch origin main", "git fetch -q --prune origin main", "git fetch --jobs 4 --no-tags origin main"]),
  ).toEqual(["allow", "allow", "deny"])
})

test("given three checkouts picked by cd, when each fetches the same remote and ref, then all are allowed", async () => {
  const commands = ["repo-a", "repo-b", "repo-c"].map((repo) => `cd /tmp/opencode/${repo} && git fetch origin main`)
  expect(await outcomesOf("s-cd-checkouts", commands)).toEqual(["allow", "allow", "allow"])
})

test.each([
  [
    "relative cd, absolute cd and git -C",
    [
      "cd repo-a && git fetch origin main",
      "cd /tmp/opencode/repo-a && git fetch origin main",
      "git -C repo-a fetch origin main",
    ],
  ],
  [
    "cd and git -C under the home folder",
    [
      "cd ~/fixture && git fetch origin main",
      "git -C ~/fixture fetch origin main",
      "cd ~/fixture && git fetch origin main",
    ],
  ],
])("given one checkout, when it is picked by %s, then the 3rd fetch denies", async (_forms, commands) => {
  expect(await outcomesOf("s-cd-forms", commands)).toEqual(["allow", "allow", "deny"])
})

test("given one workflow, when gh run list changes branch or checkout it passes, and the 3rd check of one branch denies", async () => {
  for (const [session, flag] of [["s-b", "-b "], ["s-branch", "--branch "], ["s-branch-eq", "--branch="], ["s-b-joined", "-b"]] as const) {
    const commands = ["main", "dev", "release"].map((branch) => `gh run list -w ci.yml ${flag}${branch}`)
    expect(await outcomesOf(session, commands)).toEqual(["allow", "allow", "allow"])
  }
  expect(
    await outcomesOf("s-same-branch", [
      "gh run list -w ci.yml -b main",
      "gh run list --branch=main --workflow=ci.yml --json status,conclusion",
      "gh run list -L 1 -q '.[0]' --json status --branch main -w ci.yml",
    ]),
  ).toEqual(["allow", "allow", "deny"])
  // Without -R the checkout picks the repo; with -R every directory asks about the same one.
  const inDirs = (repo: string, dirs: string[]) => dirs.map((dir) => `cd ${dir} && gh run list ${repo}-w ci.yml -b main`)
  expect(await outcomesOf("s-implicit-repo", inDirs("", ["A", "B", "C", "A", "A"]))).toEqual(["allow", "allow", "allow", "allow", "deny"])
  expect(await outcomesOf("s-explicit-repo", inDirs("-R o/r ", ["A", "B", "C"]))).toEqual(["allow", "allow", "deny"])
})

test("given a denied 3rd check, when 10 min have passed since the 1st, the denial does not count and the check is allowed", async () => {
  const outcomes: string[] = []
  for (const sec of [0, 60, 120, 600, 601]) {
    outcomes.push((await decide(shellEv("gh run view 12345", { session: "s-rejected", time: 1_700_000_000_000 + sec * 1000 }))).outcome)
  }
  // 600 s: only the 60 s check is still inside the window. 601 s: 60 s and 600 s are, so this is the 3rd again.
  expect(outcomes).toEqual(["allow", "allow", "deny", "allow", "deny"])
})
