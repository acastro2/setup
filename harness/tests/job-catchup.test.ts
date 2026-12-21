import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { lastFire, startJobs } from "../src/jobs/jobs.ts"
import { openLedger } from "../src/ledger/db.ts"

test("lastFire finds previous local fire and startJobs catches up overdue slow jobs once", async () => {
  // 1. Pure lastFire checks in local time (matching Bun.cron).
  const wedAfter = new Date(2026, 11, 2, 10, 15, 30).getTime()
  expect(lastFire("0 3 * * *", wedAfter)).toBe(new Date(2026, 11, 2, 3, 0, 0).getTime())

  const wedBefore = new Date(2026, 11, 2, 2, 59, 59).getTime()
  expect(lastFire("0 3 * * *", wedBefore)).toBe(new Date(2026, 11, 1, 3, 0, 0).getTime())

  const wedNoon = new Date(2026, 11, 2, 12, 0, 0).getTime()
  expect(lastFire("0 10 * * 1", wedNoon)).toBe(new Date(2026, 10, 30, 10, 0, 0).getTime())

  const monBefore = new Date(2026, 10, 30, 9, 59, 0).getTime()
  expect(lastFire("0 10 * * 1", monBefore)).toBe(new Date(2026, 10, 23, 10, 0, 0).getTime())

  // 2. startJobs runs an overdue slow job once on start.
  mkdirSync("/tmp/opencode", { recursive: true })
  const dir = mkdtempSync(join("/tmp/opencode", "harness-job-catchup-"))
  const prevStateDir = process.env.HARNESS_STATE_DIR
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  const db = openLedger()
  let handle: ReturnType<typeof startJobs> | undefined
  try {
    const now = Date.now()
    const twoDaysAgo = now - 2 * 24 * 3600_000
    const seed = db.query("insert into jobs(name, schedule, last_run_at) values(?, ?, ?)")
    for (const name of ["prune", "correction-miner", "canary"]) seed.run(name, "0 3 * * *", now)
    seed.run("fake-daily", "0 3 * * *", twoDaysAgo)

    let runs = 0
    let done!: () => void
    const ran = new Promise<void>((r) => {
      done = r
    })
    handle = startJobs(db, {
      jobs: [
        {
          name: "fake-daily",
          schedule: "0 3 * * *",
          run: async () => {
            runs++
            done()
            return "ok: caught up"
          },
        },
      ],
      pollMs: 60_000,
    })

    await Promise.race([ran, Bun.sleep(500)])
    await Bun.sleep(20) // let runNow finish updating the jobs row
    expect(runs).toBe(1)
    const row = handle.status().find((j) => j.name === "fake-daily")
    expect(row?.last_run_at).toBeGreaterThan(twoDaysAgo)
    expect(row?.last_result).toBe("ok: caught up")
  } finally {
    handle?.stop()
    db.close()
    if (prevStateDir === undefined) delete process.env.HARNESS_STATE_DIR
    else process.env.HARNESS_STATE_DIR = prevStateDir
    rmSync(dir, { recursive: true, force: true })
  }
})
