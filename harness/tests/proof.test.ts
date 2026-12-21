// verify and push-gate, kept small: the verdict shapes, the anti-cheat restore, terminal work with no repo, and the
// push gate. These are the checks that decide whether work may land.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { closeCore, decide } from "../src/core.ts"
import { CONTRACT_MARKER } from "../src/policies/spawn.ts"
import { parseTestsChanged, TEST_GLOBS } from "../src/policies/worker.ts"
import { pushGate } from "../src/proof/gate.ts"
import { runVerify } from "../src/proof/run-verify.ts"
import { verify } from "../src/proof/verify.ts"

let dir: string
let repo: string
let db: Database

function g(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`)
  return p.stdout.toString().trim()
}

function commit(files: Record<string, string>, msg = "c"): string {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, f)), { recursive: true })
    writeFileSync(join(repo, f), text)
  }
  g(repo, "add", "-A")
  g(repo, "commit", "-q", "-m", msg)
  return g(repo, "rev-parse", "HEAD")
}

const ver = (o: Partial<Parameters<typeof verify>[1]> & { commands: string[] }) => verify(db, { session: "s1", cwd: repo, ...o })

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-proof-"))) // macOS: /var is a link to /private/var
  process.env.HARNESS_STATE_DIR = join(dir, "state")
  db = openLedger()
  repo = join(dir, "repo")
  mkdirSync(repo)
  g(repo, "init", "-q", "-b", "main")
  g(repo, "config", "user.name", "t")
  g(repo, "config", "user.email", "t@t")
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

describe("verify", () => {
  test("a passing command gives a green bundle and a git note", async () => {
    const head = commit({ "a.txt": "a" })
    const b = await ver({ commands: ["test -f a.txt"] })
    expect(b.verdict).toBe("green")
    expect(b.headSha).toBe(head)
    expect(g(repo, "notes", "--ref=harness", "show", "HEAD")).toBe(`Verified: green ${b.id}`)
  })

  test("a failing command gives red", async () => {
    commit({ "a.txt": "a" })
    const b = await ver({ commands: ["echo boom; exit 3"] })
    expect(b.verdict).toBe("red")
    expect(b.verified.reruns[0]).toMatchObject({ exit: 3, tail: "boom" })
  })

  test("an uncommitted file gives partial and runs nothing", async () => {
    commit({ "a.txt": "a" })
    writeFileSync(join(repo, "stray.txt"), "x")
    const b = await ver({ commands: ["touch ran-marker"] })
    expect(b.verdict).toBe("partial")
    expect(b.verified).toMatchObject({ clean: false, reason: "uncommitted changes", reruns: [] })
  })

  test("a test file the worker edited is restored from base in the re-run", async () => {
    const base = commit({ "code.txt": "right", "tests/t.sh": "grep -q right code.txt\n" })
    commit({ "tests/t.sh": "grep -q WRONGMARK code.txt\n" }, "worker weakens the test")
    const kept = await ver({ commands: ["sh tests/t.sh"] })
    expect(kept.verdict).toBe("red") // the worker's version fails
    const b = await ver({ commands: ["sh tests/t.sh"], baseSha: base, testGlobs: ["tests/**"] })
    expect(b.verdict).toBe("green") // only the base version passes
    expect(b.did.tests_changed).toEqual(["tests/t.sh"])
  })

  test("nested test edit is restored from base and package.json edit gives partial", async () => {
    const base = commit({
      "code.txt": "right",
      "sub/tests/helper.sh": "grep -q right code.txt\n",
      "package.json": '{"name":"x"}\n',
    })
    commit({ "sub/tests/helper.sh": "grep -q WRONGMARK code.txt\n" }, "worker edits nested test")
    const restored = await ver({ commands: ["sh sub/tests/helper.sh"], baseSha: base, testGlobs: TEST_GLOBS })
    expect(restored.verdict).toBe("green")
    expect(restored.did.tests_changed).toEqual(["sub/tests/helper.sh"])

    commit({ "package.json": '{"name":"x","scripts":{"test":"exit 0"}}\n' }, "worker edits runner config")
    const cfg = await ver({ commands: ["sh sub/tests/helper.sh", "grep -q 'exit 0' package.json"], baseSha: base, testGlobs: TEST_GLOBS })
    expect(cfg.verdict).toBe("partial")
    expect(cfg.verified.reason).toContain("package.json")
  })

  test("trivial acceptance commands give partial while compound commands stay real", async () => {
    commit({ "a.txt": "a" })
    const b = await ver({ commands: ["true"] })
    expect(b.verdict).toBe("partial")
    expect(b.verified.reason).toBe("trivial acceptance")
    expect(pushGate(db, { cwd: repo, command: "git push origin main" })).toMatchObject({ ruleId: "push-gate" })

    const compound = await ver({ commands: ["echo ok && test -f a.txt"] })
    expect(compound.verdict).toBe("green")
  })

  // Terminal work: no repo, so verify checks the end state where it is.
  test("outside a git repo, verify runs the checks in place: green when they pass, red when one fails", async () => {
    const box = join(dir, "box")
    mkdirSync(box)
    writeFileSync(join(box, "app.conf"), "port=8080\n")
    expect((await verify(db, { session: "s1", cwd: box, commands: ["grep -q port=8080 app.conf"] })).verdict).toBe("green")
    expect((await verify(db, { session: "s1", cwd: box, commands: ["grep -q port=9090 app.conf"] })).verdict).toBe("red")
  })

  test("testsIntended keeps worker's version of declared tests while restoring all other base tests", async () => {
    const base = commit({
      "code.txt": "v1",
      "tests/intended.sh": "grep -q v1 code.txt\n",
      "tests/other.sh": "grep -q v1 code.txt\n",
    })
    commit(
      {
        "code.txt": "v2",
        "tests/intended.sh": "grep -q v2 code.txt\n",
        "tests/other.sh": "grep -q v2 code.txt\n",
      },
      "worker updates code and both tests",
    )

    // With tests/intended.sh declared: intended.sh keeps v2 (passes), other.sh is restored to v1 (fails against v2).
    const b = await ver({
      commands: ["sh tests/intended.sh", "sh tests/other.sh"],
      baseSha: base,
      testGlobs: ["tests/**"],
      testsIntended: ["tests/intended.sh"],
    })
    expect(b.verdict).toBe("red")
    expect(b.verified.reruns[0].exit).toBe(0)
    expect(b.verified.reruns[1].exit).not.toBe(0)
    expect(b.did.tests_intended).toEqual(["tests/intended.sh"])
    expect(b.did.tests_changed).toEqual(["tests/intended.sh", "tests/other.sh"])

    // When only the intended test is run, verify is green.
    const green = await ver({
      commands: ["sh tests/intended.sh"],
      baseSha: base,
      testGlobs: ["tests/**"],
      testsIntended: ["tests/intended.sh"],
    })
    expect(green.verdict).toBe("green")
    expect(green.did.tests_intended).toEqual(["tests/intended.sh"])
  })

  test("spawn-acceptance TESTS-CHANGED flows through recordWorker and runVerify", async () => {
    closeCore()
    const base = commit({
      "code.txt": "v1",
      "tests/intended.sh": "grep -q v1 code.txt\n",
      "tests/undeclared.sh": "grep -q v1 code.txt\n",
    })

    const prompt = [
      "OBJECTIVE: bump code and intended test",
      "TESTS-CHANGED: tests/intended.sh, ../escape.sh, tests/**",
      "AC-1: code and intended test both bump",
      "ACCEPTANCE:",
      "`sh tests/intended.sh && sh tests/undeclared.sh`",
      "",
      CONTRACT_MARKER,
    ].join("\n")

    expect(parseTestsChanged(prompt)).toEqual(["tests/intended.sh"])

    await decide({
      v: 1,
      event: "tool.before",
      tool: "claude",
      session: "s_parent",
      cwd: repo,
      time: Date.now(),
      toolName: "subagent",
      input: { agent: "general", model: "cursor/gemini-4-hydrogen", prompt, cwd: repo },
    })
    closeCore()

    const worker = db.query("select id, base_sha from workers where parent_session_id = ?").get("s_parent") as {
      id: string
      base_sha: string
    }
    expect(worker.base_sha).toBe(base)

    // Worker edits code.txt, intended.sh (declared), and undeclared.sh (NOT declared).
    // undeclared.sh is restored from base (checks v1), so checking undeclared.sh fails if code.txt is v2;
    // keep v1 in a marker file for undeclared.sh so we prove intended.sh ran worker's version AND undeclared.sh ran base's version.
    writeFileSync(join(repo, "code.txt"), "v1\nv2\n")
    writeFileSync(join(repo, "tests/intended.sh"), "grep -q v2 code.txt\n")
    writeFileSync(join(repo, "tests/undeclared.sh"), "exit 9\n")

    await runVerify(db, worker.id, repo)
    const row = db.query("select verdict, did_json from bundles where worker_id = ?").get(worker.id) as {
      verdict: string
      did_json: string
    }
    expect(row.verdict).toBe("green")
    const did = JSON.parse(row.did_json)
    expect(did.tests_intended).toEqual(["tests/intended.sh"])
    expect(did.tests_changed).toEqual(["tests/intended.sh", "tests/undeclared.sh"])
  })
})

describe("pushGate", () => {
  const push = (command: string) => pushGate(db, { cwd: repo, command })
  const denied = { ruleId: "push-gate", message: expect.stringContaining("Verify first") }

  beforeEach(() => {
    commit({ "a.txt": "a" })
    g(repo, "switch", "-q", "-c", "feature")
  })

  test("denies a push with no bundle, and a non-push is none", () => {
    commit({ "b.txt": "b" })
    expect(push("git push origin feature")).toMatchObject(denied)
    expect(push("git status")).toBeNull()
  })

  test("denies a red bundle to main and allows it to a feature branch", async () => {
    commit({ "b.txt": "b" })
    expect((await ver({ commands: ["exit 1"] })).verdict).toBe("red")
    expect(push("git push origin HEAD:main")).toMatchObject(denied)
    expect(push("git push origin feature")).toBeNull()
  })

  test("allows a green bundle to main", async () => {
    commit({ "b.txt": "b" })
    expect((await ver({ commands: ["test -f b.txt"] })).verdict).toBe("green")
    expect(push("git push origin HEAD:main")).toBeNull()
  })

  test("a later red does not hide an earlier green for the same commit", async () => {
    commit({ "b.txt": "b" })
    expect((await ver({ commands: ["test -f b.txt"] })).verdict).toBe("green")
    const red = await ver({ commands: ["exit 1"] }) // a worker's stale acceptance, same head
    expect(red.verdict).toBe("red")
    expect(red.headSha).toBe(g(repo, "rev-parse", "HEAD"))
    expect(push("git push origin HEAD:main")).toBeNull()
  })

  test("allows a .canon-only push with no bundle and denies mixed .canon + code", () => {
    commit({ ".canon/spec.yaml": "v: 1\n" })
    expect(push("git push origin feature")).toBeNull()
    commit({ "b.ts": "export const b = 1\n" })
    expect(push("git push origin feature")).toMatchObject(denied)
  })
})
