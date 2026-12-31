// Black-box rules for scripts/scout.ts. Only the model CLIs are faked; no model is called.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const SCOUT = resolve(import.meta.dir, "../scripts/scout.ts")

const CHECK = "does-the-parser-reject-blank-names"
const RECORD = "parser.py line 12 rejects blank names"
const VALID = { check: CHECK, records: [RECORD] }
const ANSWER = { answer: "CHILD-TEXT-7f3a" }
const ANSWER_JSON = JSON.stringify(ANSWER)

type Client = "claude" | "opencode"
type Reply = { result?: string; code?: number; events?: object[] }
type Call = { argv: string[]; stdin: string; cwd: string; entries: string[] }
type Run = { code: number; stdout: string; stderr: string }

let root: string
let log: string

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "scout-")))
  for (const name of ["bin", "home", "tmp", "caller"]) mkdirSync(join(root, name))
  writeFileSync(join(root, "caller", "transcript.txt"), "earlier task talk")
  log = join(root, "calls.jsonl")
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

function fake(client: Client, { result = ANSWER_JSON, code = 0, events }: Reply = {}) {
  const envelope = { type: "result", subtype: "success", is_error: false, result }
  const stdout = (events ?? [envelope]).map((line) => JSON.stringify(line) + "\n").join("")
  const path = join(root, "bin", client)
  writeFileSync(path, `#!${process.execPath}
const fs = require("node:fs")
const stdin = await Bun.stdin.text()
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), stdin,
  cwd: fs.realpathSync(process.cwd()), entries: fs.readdirSync(".") }) + "\\n")
process.stderr.write("CHILD-STDERR-91c2\\n")
process.stdout.write(${JSON.stringify(stdout)})
process.exitCode = ${code}
`)
  chmodSync(path, 0o755)
}

async function scout(client: Client, payload: object): Promise<Run> {
  const run = Bun.spawn({
    cmd: [process.execPath, SCOUT, client],
    stdin: Buffer.from(JSON.stringify(payload)),
    stdout: "pipe",
    stderr: "pipe",
    cwd: join(root, "caller"),
    // Only the fakes are on PATH, so an installed model CLI cannot be reached through it.
    env: { PATH: join(root, "bin"), HOME: join(root, "home"), TMPDIR: join(root, "tmp") },
    timeout: 10_000,
    killSignal: "SIGKILL",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ])
  // A killed hang must not count as "failed as required".
  if (run.signalCode) throw new Error(`scout killed by ${run.signalCode}`)
  return { code, stdout, stderr }
}

function calls(): Call[] {
  if (!existsSync(log)) return []
  return readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
}

const clearCalls = () => rmSync(log, { force: true })

function expectHidden(run: Run, label: string, secrets: string[]) {
  for (const secret of secrets) expect(run.stdout + run.stderr, label).not.toContain(secret)
}

const pairs = (argv: string[]) => argv.slice(1).map((value, i) => [argv[i], value])

test("given valid input when claude scouts then the call is isolated", async () => {
  fake("claude")

  const runs = [await scout("claude", VALID), await scout("claude", VALID)]

  for (const run of runs) {
    expect(run.code, run.stderr).toBe(0)
    expect(JSON.parse(run.stdout)).toEqual(ANSWER)
  }
  const made = calls()
  expect(made.length).toBe(2)
  expect(made[0]!.cwd, "working directory was reused").not.toBe(made[1]!.cwd)
  for (const { argv, stdin, cwd, entries } of made) {
    expect(stdin).toContain(CHECK)
    expect(stdin).toContain(RECORD)
    expect(argv.join(" ")).not.toContain(CHECK)
    expect(argv.join(" ")).not.toContain(RECORD)
    expect(entries, "working directory was not empty").toEqual([])
    expect(cwd).not.toBe(join(root, "caller"))
    // `claude --help`: --tools "" removes built-in tools only; MCP needs its own switch.
    expect(argv.includes("--tools=") || pairs(argv).some(([a, b]) => a === "--tools" && b === ""),
      `built-in tools not disabled: ${argv}`).toBe(true)
    expect(argv.includes("--strict-mcp-config") || argv.includes("--safe-mode"),
      `MCP tools not disabled: ${argv}`).toBe(true)
    expect(argv).not.toContain("--mcp-config")
    const inherited = ["-c", "--continue", "-r", "--resume", "--fork-session", "--from-pr"]
    expect(argv.filter((arg) => inherited.includes(arg.split("=")[0]!)), "earlier session inherited").toEqual([])
  }
}, 30_000)

test("given bad input when scouting then it is rejected before any call", async () => {
  const bad = {
    "extra field": { ...VALID, label: "PRIVATE-LABEL-55d0" },
    "no records": { check: "PRIVATE-CHECK-55d0", records: [] },
    "empty record": { check: "PRIVATE-CHECK-55d0", records: [""] },
  }
  for (const client of ["claude", "opencode"] as const) {
    fake(client)
    clearCalls()
    // Control: good input reaches this client, so "no call" below means something.
    await scout(client, VALID)
    expect(calls().length, `valid input never reached ${client}`).toBeGreaterThan(0)
    for (const [name, payload] of Object.entries(bad)) {
      const label = `${client}: ${name}`
      clearCalls()
      const run = await scout(client, payload)
      expect(run.code, label).not.toBe(0)
      expect(calls(), label).toEqual([])
      expectHidden(run, label, ["PRIVATE-", CHECK, RECORD])
    }
  }
}, 30_000)

test("given an unusable child reply when claude scouts then it fails silently", async () => {
  const success = { type: "result", subtype: "success", is_error: false, result: ANSWER_JSON }
  const searched = { server_tool_use: { web_search_requests: 1 } }
  const replies: Record<string, Reply> = {
    "two objects": { result: `${ANSWER_JSON}\n${ANSWER_JSON}` },
    "prose before object": { result: `Here it is:\n${ANSWER_JSON}` },
    "child failed": { code: 1 },
    "stopped for a tool": { events: [{ ...success, stop_reason: "tool_use" }] },
    "server searched the web": { events: [{ ...success, usage: searched }] },
  }
  for (const [name, reply] of Object.entries(replies)) {
    fake("claude", reply)
    clearCalls()

    const run = await scout("claude", VALID)

    expect(calls().length, `${name}: child was not called exactly once`).toBe(1)
    expect(run.code, name).not.toBe(0)
    expect(run.stdout, name).toBe("")
    expectHidden(run, name, ["CHILD-TEXT", "CHILD-STDERR", "Here it is", CHECK, RECORD])
  }
}, 30_000)

test("given opencode events when scouting then only one tool-free answer passes", async () => {
  const event = (type: string, messageID: string, part: object = {}) =>
    ({ type, part: { type: type.replace("_", "-"), messageID, ...part } })
  const reply = (message: string) => [
    event("step_start", message),
    event("text", message, { text: ANSWER_JSON }),
    event("step_finish", message, { reason: "stop" }),
  ]

  fake("opencode", { events: reply("msg_a") })
  const good = await scout("opencode", VALID)
  expect(good.code, good.stderr).toBe(0)
  expect(JSON.parse(good.stdout)).toEqual(ANSWER)
  expect(pairs(calls()[0]!.argv)).toContainEqual(["--agent", "text-only"])

  const tool = event("tool_use", "msg_a", { type: "tool", tool: "shell",
    state: { status: "error", error: "CHILD-TOOL-4b8e" } })
  const stopped = (part: object) =>
    [...reply("msg_a").slice(0, -1), event("step_finish", "msg_a", { reason: "stop", ...part })]

  const bad = {
    "answered twice": [...reply("msg_a"), ...reply("msg_b")],
    "tool before answer": [tool, ...reply("msg_a")],
    "stop from another message": [...reply("msg_a").slice(0, -1), ...reply("msg_b").slice(-1)],
    "stop with an error": stopped({ error: {} }),
    "stop with an error state": stopped({ state: { status: "error", error: "CHILD-TOOL-4b8e" } }),
  }
  for (const [name, events] of Object.entries(bad)) {
    fake("opencode", { events })
    unlinkSync(log)

    const run = await scout("opencode", VALID)

    expect(calls().length, `${name}: child was not called exactly once`).toBe(1)
    expect(run.code, name).not.toBe(0)
    expect(run.stdout, name).toBe("")
    expectHidden(run, name, ["CHILD-TEXT", "CHILD-TOOL", "CHILD-STDERR", CHECK, RECORD])
  }
}, 30_000)
