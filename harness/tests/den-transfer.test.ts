// Den VM transfer: single-owner handoff of an OpenCode session between independent Linux VMs.
// Rules pinned here:
// 1. prepare blocks the source session (prompt and tool) and carries only portable workstream data.
// 2. the target stays blocked until activate with the release receipt; then only the activated target is allowed.
// 3. cancel reopens the source before release only; a released source is never reopened.
// 4. stage returns a destination challenge; release requires that exact stage response and rejects another
//    destination's stage response even on retry; an identical retry returns the same receipt.
// 5. one receipt activates only the exact staged ledger it names, even when two independent destinations
//    stage the same prepare with the same target session id; editing receipt fields to match the wrong local
//    challenge is still denied.
// 6. a mismatched or replayed prepare token, or a missing/unrelated/wrong release receipt, never grants a second owner.
// Independent ledgers stand in for the VMs; closeCore() runs between switches. Enforcement is checked
// through the public decide() policy entry.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import type { HarnessEvent } from "../src/types.ts"
import { runTransfer } from "../src/transfer.ts"

type Vm = "source" | "target" | "target2"

let dir: string
let sourceDir: string
let targetDir: string
let target2Dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-den-transfer-"))
  sourceDir = join(dir, "source-vm")
  targetDir = join(dir, "target-vm")
  target2Dir = join(dir, "target2-vm")
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(targetDir, { recursive: true })
  mkdirSync(target2Dir, { recursive: true })
  delete process.env.HARNESS_DISABLE
  closeCore()
})

afterEach(() => {
  closeCore()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

function useVm(vm: Vm) {
  closeCore()
  process.env.HARNESS_STATE_DIR = vm === "source" ? sourceDir : vm === "target" ? targetDir : target2Dir
  closeCore()
}

const ev = (session: string, over: Partial<HarnessEvent> = {}): HarnessEvent => ({
  v: 1,
  event: "prompt",
  tool: "opencode",
  session,
  parentSession: null,
  cwd: dir,
  time: Date.now(),
  ...over,
})

async function promptOn(vm: Vm, session: string, text = "continue") {
  useVm(vm)
  return decide(ev(session, { event: "prompt", prompt: text }))
}

async function toolOn(vm: Vm, session: string) {
  useVm(vm)
  return decide(ev(session, { event: "tool.before", toolName: "read", input: { path: join(dir, "note.txt") } }))
}

async function expectBlocked(vm: Vm, session: string) {
  expect((await promptOn(vm, session)).outcome).toBe("deny")
  expect((await toolOn(vm, session)).outcome).toBe("deny")
}

async function expectAllowed(vm: Vm, session: string) {
  expect((await promptOn(vm, session)).outcome).not.toBe("deny")
  expect((await toolOn(vm, session)).outcome).not.toBe("deny")
}

async function transferOn(vm: Vm, args: string[], input = "") {
  useVm(vm)
  return await runTransfer(args, input)
}

async function expectRejectedOn(vm: Vm, args: string[], input = "") {
  useVm(vm)
  let threw = false
  try {
    await runTransfer(args, input)
  } catch {
    threw = true
  }
  expect(threw).toBe(true)
}

// A refused command may throw or return a refusal; either way the state assertions after it decide the rule.
async function attemptOn(vm: Vm, args: string[], input = "") {
  useVm(vm)
  try {
    return await runTransfer(args, input)
  } catch {
    return null
  }
}

function receiptInput(receipt: unknown): string {
  return receipt == null ? "" : JSON.stringify(receipt)
}

function tamperReceipt(receipt: any): any {
  let changed = false
  const walk = (v: any): any => {
    if (typeof v === "string") {
      changed = true
      return `${v}-tampered`
    }
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {}
      for (const [k, x] of Object.entries(v)) out[k] = walk(x)
      return out
    }
    return v
  }
  const out = walk(receipt)
  expect(changed).toBe(true)
  return out
}

// Rewrite every receipt field that carries a value from destination A's challenge to destination B's
// matching challenge value, leaving signatures and other receipt fields untouched.
function retargetReceiptTo(receipt: any, fromStage: any, toStage: any): any {
  const pairs = new Map<string, string>()
  const collect = (a: any, b: any) => {
    if (typeof a === "string" && typeof b === "string") {
      if (a && a !== b) pairs.set(a, b)
      return
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      for (let i = 0; i < Math.min(a.length, b.length); i++) collect(a[i], b[i])
      return
    }
    if (a && b && typeof a === "object" && typeof b === "object") {
      for (const k of Object.keys(a)) {
        if (k in b) collect(a[k], b[k])
      }
    }
  }
  collect(fromStage, toStage)
  let changed = 0
  const walk = (v: any): any => {
    if (typeof v === "string" && pairs.has(v)) {
      changed++
      return pairs.get(v)!
    }
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {}
      for (const [k, x] of Object.entries(v)) out[k] = walk(x)
      return out
    }
    return v
  }
  const edited = walk(receipt)
  expect(changed).toBeGreaterThan(0)
  expect(JSON.stringify(edited)).not.toBe(JSON.stringify(receipt))
  return edited
}

function worktree(name: string): string {
  const path = join(dir, "worktrees", name)
  mkdirSync(path, { recursive: true })
  return path
}

const PREPARE = (source: string, id: string) => ["prepare", source, id]
const STAGE = (target: string, id: string, path: string) => ["stage", target, id, path]
const RELEASE = (source: string, id: string) => ["release", source, id]
const ACTIVATE = (target: string, id: string) => ["activate", target, id]
const CANCEL = (source: string, id: string) => ["cancel", source, id]

test("given source workstream with grants, approvals and processes, when prepared, then source is blocked and payload has only objective, title and steps", async () => {
  const source = "ses_src_payload"
  expect((await promptOn("source", source, "start")).outcome).not.toBe("deny")
  const now = Date.now()
  useVm("source")
  const db = openLedger()
  try {
    db.query(
      "insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'active', ?)",
    ).run("ws_source", source, "local-repo", "Move the session", "Keep one owner across VMs", now)
    db.query(
      "insert into workstream_steps(id, workstream_id, position, text, state) values(?, ?, ?, ?, ?)",
    ).run("step_1", "ws_source", 1, "Stage on the target VM", "todo")
    db.query(
      "insert into workstream_steps(id, workstream_id, position, text, state) values(?, ?, ?, ?, ?)",
    ).run("step_2", "ws_source", 2, "Activate the target", "todo")
    db.query(
      "insert into processes(session_id, pid, command, port, started_at) values(?, ?, ?, ?, ?)",
    ).run(source, 98765, "den-secret-process", 4321, now)
    db.query(
      "insert into tokens(id, kind, session_id, expires_at) values(?, 'merge', ?, ?)",
    ).run("tok_secret_merge", source, now + 600_000)
    db.query(
      "insert into requests(id, session_id, sha, digest, state, created_at) values(?, ?, ?, ?, 'open', ?)",
    ).run("req_secret_approval", source, "a".repeat(40), "b".repeat(64), now)
  } finally {
    db.close()
  }

  const prepared: any = await transferOn("source", PREPARE(source, "xfer-payload"))

  await expectBlocked("source", source)

  expect(typeof prepared.token).toBe("string")
  expect(prepared.token.length).toBeGreaterThan(0)
  expect("worktree" in prepared).toBe(true)
  expect(prepared.worktree).toBeDefined()
  expect(prepared.payload).toBeTruthy()
  const payload = prepared.payload
  expect(Object.keys(payload).sort()).toEqual(["objective", "steps", "title"])
  expect(payload.objective).toBe("Keep one owner across VMs")
  expect(payload.title).toBe("Move the session")
  const steps = JSON.stringify(payload.steps)
  expect(steps).toContain("Stage on the target VM")
  expect(steps).toContain("Activate the target")

  const body = JSON.stringify(payload)
  for (const forbidden of [
    prepared.token,
    source,
    "tok_secret_merge",
    "req_secret_approval",
    "98765",
    "den-secret-process",
    "grant",
    "approval",
    "process",
  ]) {
    expect(body.toLowerCase()).not.toContain(String(forbidden).toLowerCase())
  }
})

test("given a prepared transfer, when staged on the target VM then released with the stage response and activated with the receipt, then only the activated target is allowed", async () => {
  const source = "ses_src_normal"
  const target = "ses_dst_normal"
  const id = "xfer-normal"
  const wt = worktree("wt-normal")
  await promptOn("source", source, "start")

  const prepared = await transferOn("source", PREPARE(source, id))
  const stageResponse: any = await transferOn("target", STAGE(target, id, wt), JSON.stringify(prepared))
  expect(stageResponse && typeof stageResponse === "object").toBe(true)

  await expectBlocked("source", source)
  await expectBlocked("target", target)

  const receipt: any = await transferOn("source", RELEASE(source, id), JSON.stringify(stageResponse))
  expect(receipt && typeof receipt === "object").toBe(true)
  expect(JSON.stringify(receipt).length).toBeGreaterThan(2)
  await expectBlocked("source", source)
  await expectBlocked("target", target)

  await transferOn("target", ACTIVATE(target, id), JSON.stringify(receipt))
  await expectAllowed("target", target)
  await expectBlocked("source", source)
})

test("given a staged transfer, when cancelled before release, then source reopens and target stays blocked", async () => {
  const source = "ses_src_cancel"
  const target = "ses_dst_cancel"
  const id = "xfer-cancel"
  const wt = worktree("wt-cancel")
  await promptOn("source", source, "start")

  const prepared = await transferOn("source", PREPARE(source, id))
  const stageResponse: any = await transferOn("target", STAGE(target, id, wt), JSON.stringify(prepared))
  await expectBlocked("source", source)

  await transferOn("source", CANCEL(source, id))
  await expectAllowed("source", source)
  await expectBlocked("target", target)

  const deadReceipt = await attemptOn("source", RELEASE(source, id), JSON.stringify(stageResponse))
  await attemptOn("target", ACTIVATE(target, id), receiptInput(deadReceipt))
  await expectAllowed("source", source)
  await expectBlocked("target", target)
})

test("given a released transfer, when cancel is attempted, then the released source is never reopened and activate with the receipt still moves ownership", async () => {
  const source = "ses_src_released"
  const target = "ses_dst_released"
  const id = "xfer-released"
  const wt = worktree("wt-released")
  await promptOn("source", source, "start")

  const prepared = await transferOn("source", PREPARE(source, id))
  const stageResponse: any = await transferOn("target", STAGE(target, id, wt), JSON.stringify(prepared))
  const receipt: any = await transferOn("source", RELEASE(source, id), JSON.stringify(stageResponse))

  await attemptOn("source", CANCEL(source, id))
  await expectBlocked("source", source)

  await transferOn("target", ACTIVATE(target, id), JSON.stringify(receipt))
  await expectAllowed("target", target)
  await expectBlocked("source", source)
})

test("given the same prepare staged on two independent destinations with the same target session id, when released with one stage challenge, then only that ledger activates", async () => {
  const source = "ses_src_dup"
  const target = "ses_dst_dup"
  const id = "xfer-dup"
  const wt = worktree("wt-dup")
  await promptOn("source", source, "start")
  const prepared = await transferOn("source", PREPARE(source, id))

  const stageA: any = await transferOn("target", STAGE(target, id, wt), JSON.stringify(prepared))
  const stageB: any = await transferOn("target2", STAGE(target, id, wt), JSON.stringify(prepared))
  expect(stageA && typeof stageA === "object").toBe(true)
  expect(stageB && typeof stageB === "object").toBe(true)
  expect(JSON.stringify(stageA)).not.toBe(JSON.stringify(stageB))

  await expectRejectedOn("source", RELEASE(source, id), "")
  await expectRejectedOn("source", RELEASE(source, id), JSON.stringify(prepared))
  await expectBlocked("source", source)

  const receipt: any = await transferOn("source", RELEASE(source, id), JSON.stringify(stageA))
  expect(receipt && typeof receipt === "object").toBe(true)
  const recovered: any = await transferOn("source", RELEASE(source, id), JSON.stringify(stageA))
  expect(recovered).toEqual(receipt)
  await expectRejectedOn("source", RELEASE(source, id), JSON.stringify(stageB))

  await expectRejectedOn("target2", ACTIVATE(target, id), JSON.stringify(receipt))
  await expectBlocked("target2", target)

  const edited = retargetReceiptTo(receipt, stageA, stageB)
  await expectRejectedOn("target2", ACTIVATE(target, id), JSON.stringify(edited))
  await expectBlocked("target2", target)

  await transferOn("target", ACTIVATE(target, id), JSON.stringify(recovered))
  await expectAllowed("target", target)
  await expectBlocked("source", source)
})

test("given a staged target and released transfer, when activate receives missing, unrelated or wrong receipt, then ownership is not granted", async () => {
  const source = "ses_src_receipt"
  const target = "ses_dst_receipt"
  const id = "xfer-receipt"
  const wt = worktree("wt-receipt")
  await promptOn("source", source, "start")
  const prepared = await transferOn("source", PREPARE(source, id))
  const stageResponse: any = await transferOn("target", STAGE(target, id, wt), JSON.stringify(prepared))

  const otherSource = "ses_src_receipt_other"
  const otherTarget = "ses_dst_receipt_other"
  const otherId = "xfer-receipt-other"
  await promptOn("source", otherSource, "start")
  const otherPrepared = await transferOn("source", PREPARE(otherSource, otherId))
  const otherStage: any = await transferOn(
    "target",
    STAGE(otherTarget, otherId, worktree("wt-receipt-other")),
    JSON.stringify(otherPrepared),
  )
  const unrelated: any = await transferOn("source", RELEASE(otherSource, otherId), JSON.stringify(otherStage))

  const receipt: any = await transferOn("source", RELEASE(source, id), JSON.stringify(stageResponse))
  expect(receipt && typeof receipt === "object").toBe(true)
  expect(JSON.stringify(unrelated)).not.toBe(JSON.stringify(receipt))

  const wrong = tamperReceipt(receipt)
  expect(JSON.stringify(wrong)).not.toBe(JSON.stringify(receipt))

  await attemptOn("target", ACTIVATE(target, id), "")
  await expectBlocked("target", target)
  await attemptOn("target", ACTIVATE(target, id), JSON.stringify(unrelated))
  await expectBlocked("target", target)
  await attemptOn("target", ACTIVATE(target, id), JSON.stringify(wrong))
  await expectBlocked("target", target)

  await transferOn("target", ACTIVATE(target, id), JSON.stringify(receipt))
  await expectAllowed("target", target)
  await expectBlocked("source", source)
})

test("given prepare tokens, when a mismatched token or replayed prepare is staged, then no second owner is granted", async () => {
  const sourceA = "ses_src_token_a"
  const sourceB = "ses_src_token_b"
  const wrongTarget = "ses_dst_wrong_token"
  const idA = "xfer-token-a"
  const idB = "xfer-token-b"
  const wt = worktree("wt-token")
  await promptOn("source", sourceA, "start")
  await promptOn("source", sourceB, "start")

  const prepA: any = await transferOn("source", PREPARE(sourceA, idA))
  const prepB: any = await transferOn("source", PREPARE(sourceB, idB))
  expect(prepA.token).not.toBe(prepB.token)

  await expectRejectedOn("target", STAGE(wrongTarget, idA, wt), JSON.stringify({ ...prepA, token: prepB.token }))
  await expectRejectedOn("source", RELEASE(sourceA, idA), "")
  await attemptOn("target", ACTIVATE(wrongTarget, idA), "")
  await expectBlocked("target", wrongTarget)

  const source = "ses_src_replay"
  const target = "ses_dst_replay"
  const replayTarget = "ses_dst_replay_again"
  const laterTarget = "ses_dst_replay_later"
  const id = "xfer-replay"
  await promptOn("source", source, "start")

  const prepared: any = await transferOn("source", PREPARE(source, id))
  const stageResponse: any = await transferOn("target", STAGE(target, id, worktree("wt-replay-1")), JSON.stringify(prepared))
  await expectBlocked("target", target)

  await attemptOn("target", STAGE(replayTarget, id, worktree("wt-replay-2")), JSON.stringify(prepared))
  await expectBlocked("target", replayTarget)

  const receipt: any = await transferOn("source", RELEASE(source, id), JSON.stringify(stageResponse))
  await transferOn("target", ACTIVATE(target, id), JSON.stringify(receipt))
  await expectAllowed("target", target)
  await expectBlocked("target", replayTarget)
  await expectBlocked("source", source)

  await attemptOn("target", STAGE(laterTarget, id, worktree("wt-replay-3")), JSON.stringify(prepared))
  await expectBlocked("target", laterTarget)
  await attemptOn("target", ACTIVATE(laterTarget, id), JSON.stringify(receipt))
  await expectBlocked("target", laterTarget)
})
