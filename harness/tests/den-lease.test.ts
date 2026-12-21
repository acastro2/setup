// Expiring Den session ownership leases on top of the transfer handoff (#82).
// Rules pinned here:
// 1. Activating a transferred target creates its ownership lease for 900s; lease-status returns
//    {state, epoch, expiresAt} in epoch ms. A renew before expiry extends the lease to now + 900s,
//    so a service renewing every 300s keeps ownership past the original expiry.
// 2. At expiry the target blocks prompts and tools; renew at or after expiry is rejected and keeps
//    the expired lease. Untouched local sessions on the same VM stay independent.
// 3. reclaim only works on the exact legitimate expired destination, with its current epoch, and
//    rotates the epoch to a fresh 900s lease. Early, wrong-session, wrong-epoch and stale-epoch
//    reclaim or renew never succeed.
// 4. After an onward move to a third VM, old released sources and epochs from the previous lease
//    never succeed, and only the new destination can renew or reclaim.
// 5. When a lease expires during an interrupted onward move after prepare but before release,
//    normal execution stays blocked, cancel of the matching prepared transfer is allowed without
//    reopening execution, and only the original destination can explicitly reclaim with its
//    current epoch, rotating the epoch.
// 6. When a lease expires after an onward transfer was released, retrying release with the same
//    signed stage returns the same receipt, and the original released source never reopens.
// Genuine transfers run across independent temp ledgers, with signed stage confirmation and signed
// receipt; time is simulated by replacing Date.now() and passing the same time on events.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { runTransfer } from "../src/transfer.ts"
import type { HarnessEvent } from "../src/types.ts"

type Vm = "source" | "target" | "onward"

const LEASE_MS = 900_000
const RENEW_MS = 300_000
const realNow = Date.now

let dir: string
let vmDirs: Record<Vm, string>
let clock: number

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-den-lease-"))
  vmDirs = {
    source: join(dir, "source-vm"),
    target: join(dir, "target-vm"),
    onward: join(dir, "onward-vm"),
  }
  for (const d of Object.values(vmDirs)) mkdirSync(d, { recursive: true })
  clock = 1_700_000_000_000
  Date.now = () => clock
  delete process.env.HARNESS_DISABLE
  closeCore()
})

afterEach(() => {
  closeCore()
  Date.now = realNow
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

function setClock(ms: number) {
  clock = ms
}

function useVm(vm: Vm) {
  closeCore()
  process.env.HARNESS_STATE_DIR = vmDirs[vm]
  closeCore()
}

const ev = (session: string, over: Partial<HarnessEvent> = {}): HarnessEvent => ({
  v: 1,
  event: "prompt",
  tool: "opencode",
  session,
  parentSession: null,
  cwd: dir,
  time: clock,
  ...over,
})

async function promptOn(vm: Vm, session: string) {
  useVm(vm)
  return decide(ev(session, { event: "prompt", prompt: "continue" }))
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

type Attempt = { ok: true; value: unknown } | { ok: false; error: unknown }

async function attemptOn(vm: Vm, args: string[], input = ""): Promise<Attempt> {
  useVm(vm)
  try {
    return { ok: true, value: await runTransfer(args, input) }
  } catch (error) {
    return { ok: false, error }
  }
}

async function mustOn<T = any>(vm: Vm, args: string[], input = ""): Promise<T> {
  const r = await attemptOn(vm, args, input)
  expect(
    r.ok
      ? "ok"
      : `expected ${args[0]} ${args[1]} to succeed, got: ${r.error instanceof Error ? r.error.message : String(r.error)}`,
  ).toBe("ok")
  return (r as { ok: true; value: T }).value
}

async function rejectedOn(vm: Vm, args: string[], input = ""): Promise<void> {
  const r = await attemptOn(vm, args, input)
  expect(r.ok ? `expected ${args[0]} ${args[1]} to be rejected, got: ${JSON.stringify(r.value)}` : "rejected").toBe(
    "rejected",
  )
}

async function leaseStatus(vm: Vm, session: string): Promise<any> {
  const s = await mustOn(vm, ["lease-status", session])
  expect(s && typeof s === "object").toBe(true)
  expect(Object.keys(s).sort()).toEqual(["epoch", "expiresAt", "state"])
  expect(typeof s.state).toBe("string")
  expect(s.state.length).toBeGreaterThan(0)
  expect(["number", "string"]).toContain(typeof s.epoch)
  expect(typeof s.expiresAt).toBe("number")
  return s
}

function worktree(name: string): string {
  const path = join(dir, "worktrees", name)
  mkdirSync(path, { recursive: true })
  return path
}

// Real prepare -> stage -> release -> activate, with real signed confirmation and receipt.
async function activateTransfer(
  sourceVm: Vm,
  targetVm: Vm,
  sourceSession: string,
  targetSession: string,
  id: string,
  worktreePath: string,
  activateAt: number,
) {
  await promptOn(sourceVm, sourceSession)
  const prepared = await mustOn(sourceVm, ["prepare", sourceSession, id])
  const stage = await mustOn(targetVm, ["stage", targetSession, id, worktreePath], JSON.stringify(prepared))
  const receipt = await mustOn(sourceVm, ["release", sourceSession, id], JSON.stringify(stage))
  setClock(activateAt)
  const activated: any = await mustOn(targetVm, ["activate", targetSession, id], JSON.stringify(receipt))
  expect(activated.activated).toBe(true)
  return { prepared, stage, receipt }
}

test("given an activated transfer, when lease-status is read and renewed before expiry, then the lease is 900s and a 300s renew cadence keeps ownership past the original expiry", async () => {
  const src = "ses_src_lease_1"
  const dst = "ses_dst_lease_1"
  const id = "xfer-lease-1"
  const T0 = clock

  await activateTransfer("source", "target", src, dst, id, worktree("wt-lease-1"), T0)

  const initial = await leaseStatus("target", dst)
  expect(initial.expiresAt).toBe(T0 + LEASE_MS)
  await expectAllowed("target", dst)

  setClock(T0 + RENEW_MS)
  await mustOn("target", ["renew", dst, String(initial.epoch)])
  const afterFirst = await leaseStatus("target", dst)
  expect(afterFirst.expiresAt).toBe(T0 + RENEW_MS + LEASE_MS)

  setClock(T0 + 2 * RENEW_MS)
  await mustOn("target", ["renew", dst, String(initial.epoch)])
  const afterSecond = await leaseStatus("target", dst)
  expect(afterSecond.expiresAt).toBe(T0 + 2 * RENEW_MS + LEASE_MS)

  setClock(T0 + LEASE_MS)
  await expectAllowed("target", dst)
})

test("given an expired transferred lease, when prompts, tools or a late renew run at the expiry boundary, then the target is blocked and renew fails while untouched local sessions stay independent", async () => {
  const src = "ses_src_lease_2"
  const dst = "ses_dst_lease_2"
  const local = "ses_local_lease_2"
  const id = "xfer-lease-2"
  const T0 = clock

  await activateTransfer("source", "target", src, dst, id, worktree("wt-lease-2"), T0)
  expect((await promptOn("target", local)).outcome).not.toBe("deny")
  const active = await leaseStatus("target", dst)

  setClock(T0 + LEASE_MS)
  await expectBlocked("target", dst)

  await rejectedOn("target", ["renew", dst, String(active.epoch)])
  const expired = await leaseStatus("target", dst)
  expect(expired.expiresAt).toBe(T0 + LEASE_MS)
  expect(expired.state).not.toBe(active.state)
  expect(expired.epoch).toEqual(active.epoch)
  await expectBlocked("target", dst)

  await expectAllowed("target", local)
  setClock(T0 + 10 * LEASE_MS)
  await expectAllowed("target", local)
  await expectBlocked("target", dst)
})

test("given an expired legitimate destination, when explicit reclaim runs, then only the current epoch reclaims into a fresh 900s lease with a rotated epoch and early, wrong-session or stale-epoch attempts fail", async () => {
  const src = "ses_src_lease_3"
  const dst = "ses_dst_lease_3"
  const other = "ses_local_lease_3"
  const id = "xfer-lease-3"
  const T0 = clock

  await activateTransfer("source", "target", src, dst, id, worktree("wt-lease-3"), T0)
  const active = await leaseStatus("target", dst)
  const e1 = String(active.epoch)

  // Not expired yet: reclaim is refused; wrong-epoch renew is refused; lease is unchanged.
  setClock(T0 + RENEW_MS)
  await rejectedOn("target", ["reclaim", dst, e1])
  await rejectedOn("target", ["renew", dst, `${e1}-stale`])
  const stillActive = await leaseStatus("target", dst)
  expect(stillActive.expiresAt).toBe(T0 + LEASE_MS)
  expect(stillActive.epoch).toEqual(active.epoch)

  expect((await promptOn("target", other)).outcome).not.toBe("deny")
  setClock(T0 + LEASE_MS)
  await expectBlocked("target", dst)
  const expired = await leaseStatus("target", dst)
  expect(expired.state).not.toBe(active.state)

  // Exact legitimate expired destination only: another session cannot borrow the destination's epoch.
  await rejectedOn("target", ["reclaim", other, e1])
  await rejectedOn("target", ["renew", other, e1])
  await expectAllowed("target", other)
  await expectBlocked("target", dst)
  await rejectedOn("target", ["reclaim", dst, `${e1}-wrong`])

  await mustOn("target", ["reclaim", dst, e1])
  const reclaimed = await leaseStatus("target", dst)
  const e2 = String(reclaimed.epoch)
  expect(e2).not.toBe(e1)
  expect(reclaimed.expiresAt).toBe(T0 + LEASE_MS + LEASE_MS)
  expect(reclaimed.state).not.toBe(expired.state)
  await expectAllowed("target", dst)

  // Stale epoch cannot renew or reclaim while the reclaimed lease is active.
  await rejectedOn("target", ["renew", dst, e1])
  await rejectedOn("target", ["reclaim", dst, e1])
  const afterStale = await leaseStatus("target", dst)
  expect(afterStale.expiresAt).toBe(reclaimed.expiresAt)
  expect(afterStale.epoch).toEqual(reclaimed.epoch)

  // At the reclaimed lease expiry: late renew fails, stale epoch fails, current epoch reclaims and rotates again.
  const T1 = T0 + LEASE_MS
  setClock(T1 + LEASE_MS)
  await expectBlocked("target", dst)
  await rejectedOn("target", ["renew", dst, e2])
  await rejectedOn("target", ["reclaim", dst, e1])
  await rejectedOn("target", ["renew", dst, e1])
  await mustOn("target", ["reclaim", dst, e2])
  const reclaimedAgain = await leaseStatus("target", dst)
  const e3 = String(reclaimedAgain.epoch)
  expect(e3).not.toBe(e2)
  expect(e3).not.toBe(e1)
  expect(reclaimedAgain.expiresAt).toBe(T1 + LEASE_MS + LEASE_MS)
  await expectAllowed("target", dst)

  await rejectedOn("target", ["renew", dst, e2])
  await rejectedOn("target", ["reclaim", dst, e2])
})

test("given an onward transfer to a third VM, when the session moves again, then old released sources and stale epochs never succeed and only the new destination can renew or reclaim", async () => {
  const src = "ses_src_lease_4"
  const dst = "ses_dst_lease_4"
  const id1 = "xfer-lease-4a"
  const T0 = clock

  await activateTransfer("source", "target", src, dst, id1, worktree("wt-lease-4a"), T0)
  const first = await leaseStatus("target", dst)
  const e1 = String(first.epoch)
  await expectAllowed("target", dst)

  // Onward move: target VM becomes the released source, a fresh ledger on the onward VM becomes destination.
  const T1 = T0 + 100_000
  setClock(T1)
  const id2 = "xfer-lease-4b"
  const prepared2 = await mustOn("target", ["prepare", dst, id2])
  const stage2 = await mustOn("onward", ["stage", dst, id2, worktree("wt-lease-4b")], JSON.stringify(prepared2))
  const receipt2 = await mustOn("target", ["release", dst, id2], JSON.stringify(stage2))
  const T2 = T0 + 200_000
  setClock(T2)
  const activated2: any = await mustOn("onward", ["activate", dst, id2], JSON.stringify(receipt2))
  expect(activated2.activated).toBe(true)

  const second = await leaseStatus("onward", dst)
  const e2 = String(second.epoch)
  expect(e2).not.toBe(e1)
  expect(second.expiresAt).toBe(T2 + LEASE_MS)
  await expectAllowed("onward", dst)
  await expectBlocked("target", dst)
  await expectBlocked("source", src)

  // Stale epoch from the previous lease never succeeds on the new destination.
  await rejectedOn("onward", ["renew", dst, e1])
  await rejectedOn("onward", ["reclaim", dst, e1])
  const unchanged = await leaseStatus("onward", dst)
  expect(unchanged.expiresAt).toBe(T2 + LEASE_MS)
  expect(String(unchanged.epoch)).toBe(e2)

  const T3 = T2 + RENEW_MS
  setClock(T3)
  await mustOn("onward", ["renew", dst, e2])
  const renewed = await leaseStatus("onward", dst)
  expect(renewed.expiresAt).toBe(T3 + LEASE_MS)

  // At the new destination's expiry: stale epoch fails, current epoch reclaims and rotates.
  const T4 = T3 + LEASE_MS
  setClock(T4)
  await expectBlocked("onward", dst)
  await rejectedOn("onward", ["renew", dst, e2])
  await rejectedOn("onward", ["renew", dst, e1])
  await rejectedOn("onward", ["reclaim", dst, e1])
  const expired = await leaseStatus("onward", dst)
  expect(expired.state).not.toBe(second.state)
  await mustOn("onward", ["reclaim", dst, e2])
  const third = await leaseStatus("onward", dst)
  const e3 = String(third.epoch)
  expect(e3).not.toBe(e2)
  expect(e3).not.toBe(e1)
  expect(third.expiresAt).toBe(T4 + LEASE_MS)
  await expectAllowed("onward", dst)
  await rejectedOn("onward", ["renew", dst, e2])
  await rejectedOn("onward", ["reclaim", dst, e2])
  await rejectedOn("onward", ["renew", dst, e1])
  await rejectedOn("onward", ["reclaim", dst, e1])

  // Both old released sources stay blocked and reject every epoch, old and new, at this time.
  for (const [vm, session] of [
    ["source", src],
    ["target", dst],
  ] as const) {
    await expectBlocked(vm, session)
    for (const e of [e1, e2, e3]) {
      await rejectedOn(vm, ["renew", session, e])
      await rejectedOn(vm, ["reclaim", session, e])
    }
  }
})

test("given an interrupted onward move whose lease expires after prepare before release, when the prepared transfer is cancelled, then cancel is allowed without reopening execution and the original destination reclaims with a rotated epoch", async () => {
  const src = "ses_src_lease_5"
  const dst = "ses_dst_lease_5"
  const id1 = "xfer-lease-5a"
  const id2 = "xfer-lease-5b"
  const T0 = clock

  await activateTransfer("source", "target", src, dst, id1, worktree("wt-lease-5a"), T0)
  const active = await leaseStatus("target", dst)
  const e1 = String(active.epoch)

  setClock(T0 + 100_000)
  const prepared2 = await mustOn("target", ["prepare", dst, id2])
  await mustOn("onward", ["stage", dst, id2, worktree("wt-lease-5b")], JSON.stringify(prepared2))

  setClock(T0 + LEASE_MS)
  await expectBlocked("target", dst)

  const cancelled: any = await mustOn("target", ["cancel", dst, id2])
  expect(cancelled.cancelled).toBe(true)
  await expectBlocked("target", dst)

  await rejectedOn("target", ["renew", dst, e1])
  await mustOn("target", ["reclaim", dst, e1])
  const reclaimed = await leaseStatus("target", dst)
  expect(String(reclaimed.epoch)).not.toBe(e1)
  expect(reclaimed.expiresAt).toBe(T0 + LEASE_MS + LEASE_MS)
  await expectAllowed("target", dst)
  await rejectedOn("target", ["renew", dst, e1])
  await rejectedOn("target", ["reclaim", dst, e1])
})

test("given a released onward transfer whose lease later expires, when release retries with the identical signed stage, then the same receipt returns and the original never reopens", async () => {
  const src = "ses_src_lease_6"
  const dst = "ses_dst_lease_6"
  const id1 = "xfer-lease-6a"
  const id2 = "xfer-lease-6b"
  const T0 = clock

  await activateTransfer("source", "target", src, dst, id1, worktree("wt-lease-6a"), T0)
  const active = await leaseStatus("target", dst)
  const e1 = String(active.epoch)

  setClock(T0 + 100_000)
  const prepared2 = await mustOn("target", ["prepare", dst, id2])
  const stage2 = await mustOn("onward", ["stage", dst, id2, worktree("wt-lease-6b")], JSON.stringify(prepared2))
  const receipt2 = await mustOn("target", ["release", dst, id2], JSON.stringify(stage2))

  setClock(T0 + LEASE_MS)
  await expectBlocked("target", dst)
  const retried = await mustOn("target", ["release", dst, id2], JSON.stringify(stage2))
  expect(retried).toEqual(receipt2)
  await expectBlocked("target", dst)

  await rejectedOn("target", ["cancel", dst, id2])
  await rejectedOn("target", ["reclaim", dst, e1])
  await rejectedOn("target", ["renew", dst, e1])
  await expectBlocked("target", dst)
})
