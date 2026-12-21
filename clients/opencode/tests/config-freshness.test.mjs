import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync, execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { checkFreshness, formatReport, formatNotice, readStatus, USAGE } from "../scripts/config-freshness.mjs"

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "config-freshness.mjs")
const REAL_GIT = execFileSync("which", ["git"], { encoding: "utf8" }).trim()

function git(cwd, args, { allowFail = false, env } = {}) {
  const r = spawnSync(REAL_GIT, args, { cwd, encoding: "utf8", env: { ...process.env, ...(env || {}) } })
  if (r.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(" ")} failed (${r.status}): ${r.stderr || r.stdout}`)
  }
  return r
}

function makeSeedAndLocal(root, name) {
  const remote = path.join(root, `${name}-remote.git`)
  const seed = path.join(root, `${name}-seed`)
  const local = path.join(root, `${name}-local`)
  git(root, ["init", "--bare", "-q", remote])
  git(root, ["init", "-q", "-b", "main", seed])
  git(seed, ["config", "user.email", "freshness@example.com"])
  git(seed, ["config", "user.name", "Freshness Test"])
  writeFileSync(path.join(seed, "README.md"), `${name} initial\n`)
  git(seed, ["add", "."])
  git(seed, ["commit", "-qm", "init"])
  git(seed, ["remote", "add", "origin", remote])
  git(seed, ["push", "-q", "-u", "origin", "main"])
  git(remote, ["symbolic-ref", "HEAD", "refs/heads/main"])
  git(root, ["clone", "-q", `file://${remote}`, local])
  git(local, ["config", "user.email", "freshness@example.com"])
  git(local, ["config", "user.name", "Freshness Test"])
  return { remote, seed, local }
}

function setupPair(t) {
  const root = mkdtempSync(path.join(tmpdir(), "freshness-core-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = makeSeedAndLocal(root, "config")
  const skills = makeSeedAndLocal(root, "skills")
  const stateDir = path.join(root, "state")
  const base = {
    configRepo: config.local,
    skillsRepo: skills.local,
    stateDir,
    intervalSeconds: 600,
    maxSeconds: 15,
    force: true,
  }
  function push(repo, files) {
    for (const [rel, content] of Object.entries(files)) {
      const file = path.join(repo.seed, rel)
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, content)
    }
    git(repo.seed, ["add", "."])
    git(repo.seed, ["commit", "-qm", "remote change"])
    git(repo.seed, ["push", "-q", "origin", "main"])
  }
  function localCommit(repo, file, content) {
    const full = path.join(repo.local, file)
    writeFileSync(full, content)
    git(repo.local, ["add", file])
    git(repo.local, ["commit", "-qm", "local change"])
  }
  return { root, config, skills, stateDir, base, push, localCommit }
}

function byName(status, name) {
  return status.repos.find((r) => r.name === name)
}

function wrapperGit(root, body) {
  const dir = path.join(root, "fakebin")
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "git")
  writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return dir
}

test("clean behind repo fast-forwards and report warns loaded config is not confirmed", async (t) => {
  const h = setupPair(t)
  h.push(h.config, { "new-file.txt": "from remote\n" })
  const status = await checkFreshness(h.base)
  const config = byName(status, "config")
  assert.equal(config.state, "updated")
  assert.notEqual(config.oldSha, config.newSha)
  assert.ok(config.behind > 0)
  assert.ok(config.changedFiles.includes("new-file.txt"))
  assert.ok(existsSync(path.join(h.config.local, "new-file.txt")))
  assert.equal(git(h.config.local, ["rev-parse", "HEAD"]).stdout.trim(), config.newSha)
  assert.equal(byName(status, "skills").state, "up-to-date")
  assert.equal(git(h.config.local, ["stash", "list"]).stdout.trim(), "")
  const report = formatReport(status)
  assert.match(report, /config: updated/i)
  assert.match(report, /NOT confirmed fresh/i)
  assert.match(report, /\/reload/)
  assert.match(report, /new session/)
  assert.match(formatNotice(status), /config updated/i)
  assert.match(formatNotice(status), /NOT confirmed fresh/i)
})

test("dirty tracked change behind repo is stashed, fast-forwarded, and restored", async (t) => {
  const h = setupPair(t)
  writeFileSync(path.join(h.config.local, "README.md"), "local edit\n")
  h.push(h.config, { "remote.txt": "remote\n" })
  const status = await checkFreshness(h.base)
  const config = byName(status, "config")
  assert.equal(config.state, "updated-dirty")
  assert.equal(config.dirtyBefore, true)
  assert.equal(config.stashed, true)
  assert.equal(readFileSync(path.join(h.config.local, "README.md"), "utf8"), "local edit\n")
  assert.equal(readFileSync(path.join(h.config.local, "remote.txt"), "utf8"), "remote\n")
  assert.equal(git(h.config.local, ["stash", "list"]).stdout.trim(), "")
  assert.match(formatReport(status), /local uncommitted changes.*preserved/i)
  assert.match(formatNotice(status), /updated-dirty|preserved/i)
})

test("dirty untracked file behind repo is stashed, fast-forwarded, and restored", async (t) => {
  const h = setupPair(t)
  writeFileSync(path.join(h.config.local, "scratch.txt"), "untracked local\n")
  h.push(h.config, { "remote.txt": "remote\n" })
  const status = await checkFreshness(h.base)
  const config = byName(status, "config")
  assert.equal(config.state, "updated-dirty")
  assert.equal(readFileSync(path.join(h.config.local, "scratch.txt"), "utf8"), "untracked local\n")
  assert.equal(readFileSync(path.join(h.config.local, "remote.txt"), "utf8"), "remote\n")
  assert.equal(git(h.config.local, ["stash", "list"]).stdout.trim(), "")
})

test("stash pop conflict keeps the stash and reports conflict", async (t) => {
  const h = setupPair(t)
  writeFileSync(path.join(h.config.local, "collide.txt"), "local untracked\n")
  h.push(h.config, { "collide.txt": "remote tracked\n" })
  const status = await checkFreshness(h.base)
  const config = byName(status, "config")
  assert.equal(config.state, "update-conflict")
  assert.match(config.error, /stash/i)
  assert.match(config.error, /stash kept/i)
  const stashes = git(h.config.local, ["stash", "list"]).stdout
  assert.match(stashes, /opencode-config-freshness/)
  assert.match(formatReport(status), /stash kept at stash@\{0\}/i)
  assert.match(formatNotice(status), /update conflict/i)
  // The user's content still exists in the worktree or stash, never discarded.
  assert.match(readFileSync(path.join(h.config.local, "collide.txt"), "utf8"), /local untracked|remote tracked/)
})

test("fast-forward failure restores stashed local changes and reports merge-failed", async (t) => {
  const h = setupPair(t)
  writeFileSync(path.join(h.config.local, "README.md"), "local edit kept\n")
  h.push(h.config, { "remote.txt": "remote\n" })
  const fakebin = wrapperGit(h.root, `if [ "$1" = "merge" ]; then echo "error: simulated merge failure" >&2; exit 1; fi\nexec "${REAL_GIT}" "$@"`)
  const env = { ...process.env, PATH: `${fakebin}:${process.env.PATH}` }
  const status = await checkFreshness({ ...h.base, env })
  const config = byName(status, "config")
  assert.equal(config.state, "merge-failed")
  assert.match(config.error, /simulated merge failure|fast-forward failed/i)
  assert.equal(readFileSync(path.join(h.config.local, "README.md"), "utf8"), "local edit kept\n")
  assert.equal(git(h.config.local, ["stash", "list"]).stdout.trim(), "")
  assert.equal(existsSync(path.join(h.config.local, "remote.txt")), false)
})

test("local ahead and diverged histories are preserved without rewriting", async (t) => {
  const h = setupPair(t)
  h.localCommit(h.config, "local-only.txt", "ahead\n")
  let status = await checkFreshness(h.base)
  let config = byName(status, "config")
  assert.equal(config.state, "ahead")
  assert.equal(config.ahead, 1)
  assert.ok(existsSync(path.join(h.config.local, "local-only.txt")))
  assert.match(formatReport(status), /local ahead/i)

  h.push(h.config, { "remote-only.txt": "behind\n" })
  status = await checkFreshness(h.base)
  config = byName(status, "config")
  assert.equal(config.state, "diverged")
  assert.equal(config.ahead, 1)
  assert.equal(config.behind, 1)
  assert.ok(existsSync(path.join(h.config.local, "local-only.txt")))
  assert.equal(existsSync(path.join(h.config.local, "remote-only.txt")), false)
  assert.equal(git(h.config.local, ["stash", "list"]).stdout.trim(), "")
  assert.match(formatReport(status), /diverged/i)
})

test("up-to-date and dirty up-to-date repos do not change", async (t) => {
  const h = setupPair(t)
  let status = await checkFreshness(h.base)
  assert.equal(byName(status, "config").state, "up-to-date")
  assert.equal(byName(status, "skills").state, "up-to-date")
  const head = git(h.config.local, ["rev-parse", "HEAD"]).stdout.trim()

  writeFileSync(path.join(h.config.local, "dirty.txt"), "keep\n")
  status = await checkFreshness(h.base)
  const config = byName(status, "config")
  assert.equal(config.state, "dirty")
  assert.equal(config.dirty, true)
  assert.equal(git(h.config.local, ["rev-parse", "HEAD"]).stdout.trim(), head)
  assert.equal(readFileSync(path.join(h.config.local, "dirty.txt"), "utf8"), "keep\n")
  assert.equal(formatNotice(status), "")
})

test("offline remote records error, backs off, and does not throw", async (t) => {
  const h = setupPair(t)
  git(h.config.local, ["remote", "set-url", "origin", path.join(h.root, "missing.git")])
  const t0 = Date.now()
  const first = await checkFreshness({ ...h.base, force: true, now: t0, intervalSeconds: 10 })
  const config = byName(first, "config")
  assert.equal(config.state, "error")
  assert.match(config.error, /fetch failed/i)
  assert.equal(first.failureCount, 1)
  assert.ok(Date.parse(first.nextAllowedAt) > t0)
  assert.match(formatReport(first), /check failed/i)
  assert.match(formatNotice(first), /check failed/i)

  const second = await checkFreshness({ ...h.base, force: true, now: t0 + 1000, intervalSeconds: 10 })
  assert.equal(second.failureCount, 2)
  assert.ok(Date.parse(second.nextAllowedAt) - (t0 + 1000) > Date.parse(first.nextAllowedAt) - t0)

  const skipped = await checkFreshness({ ...h.base, force: false, now: t0 + 2000, intervalSeconds: 10 })
  assert.equal(skipped.skipped, true)
  assert.equal(skipped.reason, "throttled")
  const saved = await readStatus({ stateDir: h.stateDir })
  assert.equal(saved.failureCount, 2)
})

test("throttle skips network work and force bypasses it", async (t) => {
  const h = setupPair(t)
  const t0 = Date.now()
  const initial = await checkFreshness({ ...h.base, force: false, now: t0, intervalSeconds: 600 })
  assert.equal(byName(initial, "config").state, "up-to-date")
  h.push(h.config, { "later.txt": "later\n" })

  const skipped = await checkFreshness({ ...h.base, force: false, now: t0 + 5000, intervalSeconds: 600 })
  assert.equal(skipped.skipped, true)
  assert.equal(skipped.reason, "throttled")
  assert.equal(existsSync(path.join(h.config.local, "later.txt")), false)
  assert.equal((await readStatus({ stateDir: h.stateDir })).lastAttemptAt, initial.lastAttemptAt)

  const forced = await checkFreshness({ ...h.base, force: true, now: t0 + 5000, intervalSeconds: 600 })
  assert.equal(byName(forced, "config").state, "updated")
  assert.ok(existsSync(path.join(h.config.local, "later.txt")))
})

test("lock contention skips, and stale lock is recovered", async (t) => {
  const h = setupPair(t)
  h.push(h.config, { "remote.txt": "remote\n" })
  mkdirSync(h.stateDir, { recursive: true })
  const lockPath = path.join(h.stateDir, "lock")
  const now = Date.now()
  writeFileSync(lockPath, JSON.stringify({ pid: 12345, startedAt: now }) + "\n")

  const locked = await checkFreshness({ ...h.base, force: true, now })
  assert.equal(locked.skipped, true)
  assert.equal(locked.reason, "locked")
  assert.equal(existsSync(path.join(h.config.local, "remote.txt")), false)
  assert.match(formatReport(locked), /already running/i)

  // Make the lock stale: older than max(120s, 2*maxSeconds).
  writeFileSync(lockPath, JSON.stringify({ pid: 12345, startedAt: now - 10 * 60_000 }) + "\n")
  const recovered = await checkFreshness({ ...h.base, force: true, now })
  assert.equal(byName(recovered, "config").state, "updated")
  assert.equal(existsSync(lockPath), false)
})

test("dirty submodule with pre-existing user stash never pops the user stash", async (t) => {
  const h = setupPair(t)
  const subsrc = path.join(h.root, "subsrc")
  git(h.root, ["init", "-q", "-b", "main", subsrc])
  git(subsrc, ["config", "user.email", "freshness@example.com"])
  git(subsrc, ["config", "user.name", "Freshness Test"])
  writeFileSync(path.join(subsrc, "f.txt"), "sub initial\n")
  git(subsrc, ["add", "."])
  git(subsrc, ["commit", "-qm", "sub init"])

  git(h.config.seed, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", `file://${subsrc}`, "sub"])
  git(h.config.seed, ["commit", "-qm", "add submodule"])
  git(h.config.seed, ["push", "-q", "origin", "main"])

  git(h.config.local, ["pull", "--ff-only", "-q"])
  git(h.config.local, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"])
  writeFileSync(path.join(h.config.local, "README.md"), "user precious change\n")
  git(h.config.local, ["stash", "push", "-q", "-m", "USER PRECIOUS STASH", "--", "README.md"])
  writeFileSync(path.join(h.config.local, "sub", "f.txt"), "dirty submodule\n")
  // Confirm the dirty submodule is visible to status but not stashed by git stash push.
  assert.match(git(h.config.local, ["status", "--porcelain", "--untracked-files=normal"]).stdout, /sub/)
  h.push(h.config, { "remote-after-sub.txt": "remote\n" })

  const status = await checkFreshness(h.base)
  const config = byName(status, "config")
  assert.notEqual(config.state, "updated")
  assert.notEqual(config.state, "updated-dirty")
  assert.match(config.error ?? status.summary ?? "", /stash|submodule|preserved/i)
  const stashes = git(h.config.local, ["stash", "list"]).stdout
  assert.match(stashes, /USER PRECIOUS STASH/)
  assert.equal(readFileSync(path.join(h.config.local, "README.md"), "utf8"), "config initial\n")
  assert.equal(readFileSync(path.join(h.config.local, "sub", "f.txt"), "utf8"), "dirty submodule\n")
  assert.equal(existsSync(path.join(h.config.local, "remote-after-sub.txt")), false)
})

test("not-a-repo, timeout, CLI --help and --json", async (t) => {
  const h = setupPair(t)
  const notRepo = path.join(h.root, "plain")
  mkdirSync(notRepo)
  const status = await checkFreshness({ ...h.base, configRepo: notRepo, force: true })
  assert.equal(byName(status, "config").state, "not-a-repo")
  assert.match(formatReport(status), /not a git repository/i)

  // A hung fetch is killed and reported as a timeout quickly.
  h.push(h.config, { "slow.txt": "slow\n" })
  const fakebin = wrapperGit(h.root, `if [ "$1" = "fetch" ]; then sleep 5; fi\nexec "${REAL_GIT}" "$@"`)
  const start = Date.now()
  const timed = await checkFreshness({
    ...h.base,
    force: true,
    maxSeconds: 0.4,
    env: { ...process.env, PATH: `${fakebin}:${process.env.PATH}` },
  })
  assert.ok(Date.now() - start < 3000)
  assert.equal(byName(timed, "config").state, "error")
  assert.match(byName(timed, "config").error, /timed out/i)

  const help = spawnSync(process.execPath, [SCRIPT, "--help"], { encoding: "utf8" })
  assert.equal(help.status, 0)
  assert.equal(help.stdout.trim(), USAGE.trim())

  const jsonRun = spawnSync(
    process.execPath,
    [
      SCRIPT,
      "--force",
      "--json",
      "--config-repo",
      h.config.local,
      "--skills-repo",
      h.skills.local,
      "--state-dir",
      path.join(h.root, "cli-state"),
      "--max-seconds",
      "15",
    ],
    { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
  )
  assert.equal(jsonRun.status, 0, jsonRun.stderr)
  const parsed = JSON.parse(jsonRun.stdout)
  assert.equal(parsed.repos.length, 2)
  assert.ok(parsed.repos.some((r) => r.name === "config"))
})
