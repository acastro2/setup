import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { loadPriceTable, priceTokens } from "../src/cost/price.ts"
import { runCostDaily, runCostWeekly } from "../src/jobs/cost.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import type { WakeMessage } from "../src/waker/deliver.ts"

const TMP_DIRS: string[] = []

function makeTmpDir(prefix: string): string {
  mkdirSync("/tmp/opencode", { recursive: true })
  const dir = join("/tmp/opencode", `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(dir, { recursive: true })
  TMP_DIRS.push(dir)
  return dir
}

function makeOpenCodeDb(path: string, rows: Array<{ session_id: string; time_created: number; data: unknown }>): void {
  const db = new Database(path, { create: true })
  db.exec(`
    create table session_message (
      id text primary key,
      session_id text not null,
      type text not null,
      seq integer not null,
      time_created integer not null,
      time_updated integer not null,
      data text not null
    );
  `)
  const ins = db.query(
    "insert into session_message(id, session_id, type, seq, time_created, time_updated, data) values(?, ?, 'assistant', ?, ?, ?, ?)",
  )
  rows.forEach((r, i) => {
    ins.run(`msg_${i}`, r.session_id, i + 1, r.time_created, r.time_created, JSON.stringify(r.data))
  })
  db.close()
}

afterEach(() => {
  while (TMP_DIRS.length) {
    const d = TMP_DIRS.pop()!
    rmSync(d, { recursive: true, force: true })
  }
})

describe("cost pricing", () => {
  test("prices Opus, Sonnet, Haiku on fixed token counts and flags unknown/fable", () => {
    const table = loadPriceTable()

    // 1M input ($4) + 1M output ($20) + 2M cache_read ($0.40) + 1M cache_write ($5) = $29.40
    const opus = priceTokens("claude-opus-5-5", { input: 1_000_000, output: 1_000_000, cacheRead: 2_000_000, cacheWrite: 1_000_000 }, table)
    expect(opus.family).toBe("opus")
    expect(opus.usd).toBeCloseTo(29.4, 6)
    expect(opus.warning).toBeNull()

    // Sonnet: 1M input ($2) + 500k output ($5) + 1M cache_read ($0.10) + 0 cache_write = $7.10
    const sonnet = priceTokens("sonnet", { input: 1_000_000, output: 500_000, cacheRead: 1_000_000, cacheWrite: 0 }, table)
    expect(sonnet.family).toBe("sonnet")
    expect(sonnet.usd).toBeCloseTo(7.1, 6)
    expect(sonnet.warning).toBeNull()

    // Haiku: 1M input ($0.10) + 1M output ($0.50) + 1M cache_read ($0.01) + 1M cache_write ($0.125) = $0.735
    const haiku = priceTokens("claude-haiku-5-5", { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 }, table)
    expect(haiku.family).toBe("haiku")
    expect(haiku.usd).toBeCloseTo(0.735, 6)
    expect(haiku.warning).toBeNull()

    // Fable / unknown -> null price and warning
    const fable = priceTokens("fable-1", { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 }, table)
    expect(fable.family).toBeNull()
    expect(fable.usd).toBeNull()
    expect(fable.warning).toContain("fable-1")

    const unknown = priceTokens("mystery-model", { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 }, table)
    expect(unknown.family).toBeNull()
    expect(unknown.usd).toBeNull()
    expect(unknown.warning).toContain("mystery-model")
  })
})

describe("cost-daily job", () => {
  test("sums OpenCode + Claude Code (deduped), alerts once at $200, and does not re-alert the same day", async () => {
    const dir = makeTmpDir("cost-daily")
    const ledger = openLedger(join(dir, "ledger.db"))
    const opencodeDb = join(dir, "opencode.db")
    const claudeDir = join(dir, "claude-projects")
    mkdirSync(join(claudeDir, "proj-a"), { recursive: true })

    // 2026-12-05 18:00:00Z = 2026-12-05 12:00:00 America/Chicago
    const now = Date.parse("2026-12-05T18:00:00Z")

    // Active root sessions: newer one should receive the alert.
    upsertSession(ledger, { id: "ses_old", tool: "opencode" })
    ledger.query("update sessions set started_at = ? where id = ?").run(now - 60_000, "ses_old")
    upsertSession(ledger, { id: "ses_new", tool: "opencode" })
    ledger.query("update sessions set started_at = ? where id = ?").run(now - 10_000, "ses_new")
    // Child session is newer but must be ignored (root only).
    upsertSession(ledger, { id: "ses_child", tool: "opencode", parent_session_id: "ses_new" })
    ledger.query("update sessions set started_at = ? where id = ?").run(now - 1_000, "ses_child")

    // OpenCode claude-agent: 750M cache_read on opus = $150.00
    makeOpenCodeDb(opencodeDb, [
      {
        session_id: "ses_new",
        time_created: now - 30_000,
        data: {
          model: { id: "opus", providerID: "claude-agent" },
          tokens: { input: 0, output: 0, cache: { read: 750_000_000, write: 0 } },
        },
      },
      // Non-claude-agent cursor row must be ignored.
      {
        session_id: "ses_new",
        time_created: now - 20_000,
        data: {
          model: { id: "claude-sonnet-5-5", providerID: "cursor" },
          tokens: { input: 100_000_000, output: 0, cache: { read: 0, write: 0 } },
        },
      },
    ])

    // Claude Code transcript:
    // - 1 cli call repeated twice with same requestId (300M cache_read on opus = $60.00, counted once!)
    // - 1 opencode entrypoint row (must be skipped to avoid double-counting opencode.db)
    const jsonl = [
      JSON.stringify({
        entrypoint: "cli",
        sessionId: "cc_sess_1",
        requestId: "req_1",
        timestamp: "2026-12-05T17:30:00Z",
        message: {
          id: "msg_cc_1",
          model: "claude-opus-5-5",
          usage: { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 300_000_000, cache_creation_input_tokens: 0 },
        },
      }),
      JSON.stringify({
        entrypoint: "cli",
        sessionId: "cc_sess_1",
        requestId: "req_1",
        timestamp: "2026-12-05T17:30:01Z",
        message: {
          id: "msg_cc_1",
          model: "claude-opus-5-5",
          usage: { input_tokens: 0, output_tokens: 100, cache_read_input_tokens: 300_000_000, cache_creation_input_tokens: 0 },
        },
      }),
      JSON.stringify({
        entrypoint: "opencode",
        sessionId: "cc_dup",
        requestId: "req_dup",
        timestamp: "2026-12-05T17:31:00Z",
        message: {
          id: "msg_dup",
          model: "claude-opus-5-5",
          usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 999_000_000, cache_creation_input_tokens: 0 },
        },
      }),
    ].join("\n")
    writeFileSync(join(claudeDir, "proj-a", "cc_sess_1.jsonl"), jsonl)

    const delivered: WakeMessage[] = []
    const deliver = async (m: WakeMessage) => {
      delivered.push(m)
      return { ok: true, via: "test" }
    }

    // First run crosses $200 ($150 + $60.002 = $210.002) -> alerts once.
    const r1 = await runCostDaily(ledger, { now, opencodeDb, claudeDir, deliver })
    expect(r1).toContain("alerted")
    expect(delivered.length).toBe(1)
    expect(delivered[0]!.session).toBe("ses_new")
    expect(delivered[0]!.kind).toBe("cost.alert")

    // Second run same day -> journals cost.daily again, does NOT alert a second time.
    const r2 = await runCostDaily(ledger, { now: now + 30 * 60_000, opencodeDb, claudeDir, deliver })
    expect(r2).not.toContain("alerted")
    expect(delivered.length).toBe(1)

    const dailyRows = ledger.query("select data_json from journal where event = 'cost.daily' order by seq").all() as { data_json: string }[]
    const alertRows = ledger.query("select data_json from journal where event = 'cost.alert' order by seq").all() as { data_json: string }[]
    expect(dailyRows.length).toBe(2)
    expect(alertRows.length).toBe(1)

    const d = JSON.parse(dailyRows[0]!.data_json)
    expect(d.day).toBe("2026-12-05")
    expect(d.calls).toBe(2)
    expect(d.usd).toBeCloseTo(210.002, 4)
    expect(d.by_session.length).toBe(2)
    expect(d.by_session[0].session_id).toBe("ses_new")
    ledger.close()
  })
})

describe("cost-weekly job", () => {
  test("attributes session spend to merged PRs, separates unattributed spend, and writes report.cost", async () => {
    const dir = makeTmpDir("cost-weekly")
    const ledger = openLedger(join(dir, "ledger.db"))
    const opencodeDb = join(dir, "opencode.db")
    const claudeDir = join(dir, "claude-projects")
    const reportDir = join(dir, "reports")
    mkdirSync(claudeDir, { recursive: true })

    // Monday 2026-12-14 08:00 America/Chicago = 14:00Z
    const now = Date.parse("2026-12-14T14:00:00Z")
    const t1 = now - 2 * 24 * 3_600_000
    const t2 = now - 1 * 24 * 3_600_000

    upsertSession(ledger, { id: "ses_a", tool: "opencode" })
    upsertSession(ledger, { id: "ses_b", tool: "opencode" })
    upsertSession(ledger, { id: "ses_unattr", tool: "opencode" })

    // ses_a: $12 on opus (60M cache_read), merged 2 PRs -> $6 each
    // ses_b: $10 on opus (50M cache_read), merged 1 PR  -> $10
    // ses_unattr: $4 on opus (20M cache_read), merged 0 PRs -> unattributed $4
    makeOpenCodeDb(opencodeDb, [
      {
        session_id: "ses_a",
        time_created: t1,
        data: { model: { id: "opus", providerID: "claude-agent" }, tokens: { input: 0, output: 0, cache: { read: 60_000_000, write: 0 } } },
      },
      {
        session_id: "ses_b",
        time_created: t2,
        data: { model: { id: "opus", providerID: "claude-agent" }, tokens: { input: 0, output: 0, cache: { read: 50_000_000, write: 0 } } },
      },
      {
        session_id: "ses_unattr",
        time_created: t2,
        data: { model: { id: "opus", providerID: "claude-agent" }, tokens: { input: 0, output: 0, cache: { read: 20_000_000, write: 0 } } },
      },
    ])

    // Fixture approve_command journal rows
    append(ledger, {
      session_id: "ses_a",
      time: t1 + 1000,
      event: "command.done",
      outcome: "allow",
      data: { command: "gh pr merge 101 -R acastro2/alex-skills --squash", code: 0, state: "MERGED" },
    })
    append(ledger, {
      session_id: "ses_a",
      time: t1 + 2000,
      event: "command.done",
      outcome: "allow",
      data: { command: "gh pr merge 102 -R acastro2/alex-skills --squash", code: 0, state: "MERGED" },
    })
    append(ledger, {
      session_id: "ses_b",
      time: t2 + 1000,
      event: "command.done",
      outcome: "allow",
      data: { command: "gh pr merge https://github.com/acastro2/alex-skills/pull/103 --merge", code: 0, state: "MERGED" },
    })

    const res = await runCostWeekly(ledger, { now, opencodeDb, claudeDir, outDir: reportDir })
    expect(res).toContain("3 PRs")

    const reportPath = join(reportDir, "cost-2026-12-14.md")
    expect(existsSync(reportPath)).toBe(true)
    const md = readFileSync(reportPath, "utf8")
    expect(md).toContain("Weekly Claude Spend Report (2026-12-14)")
    expect(md).toContain("acastro2/alex-skills#103")
    expect(md).toContain("Unattributed spend | $4.00")

    const row = ledger.query("select data_json from journal where event = 'report.cost' order by seq desc limit 1").get() as { data_json: string } | null
    expect(row).not.toBeNull()
    const data = JSON.parse(row!.data_json)
    expect(data.total_usd).toBeCloseTo(26, 4)
    expect(data.attributed_usd).toBeCloseTo(22, 4)
    expect(data.unattributed_usd).toBeCloseTo(4, 4)
    expect(data.merged_prs).toBe(3)
    // PR spends are [6, 6, 10] -> median = 6, p90 (nearest rank ceil(2.7)-1 = idx 2) = 10
    expect(data.median_usd).toBeCloseTo(6, 4)
    expect(data.p90_usd).toBeCloseTo(10, 4)
    expect(data.target_usd).toBe(18)
    expect(data.top_prs[0].pr).toBe("acastro2/alex-skills#103")
    expect(data.top_prs[0].usd).toBeCloseTo(10, 4)
    ledger.close()
  })
})
