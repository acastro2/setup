import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { mcpSteps, type Options } from "../src/install.ts"
import { startJobs } from "../src/jobs/jobs.ts"
import { openLedger } from "../src/ledger/db.ts"

test("opencodeConfigStep rewrites only mcp.harness.command in JSONC with comments and creates .harness-bak", () => {
  mkdirSync("/tmp/opencode", { recursive: true })
  const dir = mkdtempSync(join("/tmp/opencode", "harness-install-cfg-"))
  const prevStateDir = process.env.HARNESS_STATE_DIR
  process.env.HARNESS_STATE_DIR = join(dir, "state")
  try {
    const cfg = join(dir, "opencode.jsonc")
    const root = join(dir, "harness-root")
    const before = [
      "{",
      '  "$schema": "https://opencode.ai/config.json",',
      '  // "mcp": { "harness": { "command": ["commented-mcp"] } },',
      '  "other": {',
      '    "harness": {',
      '      "command": ["outside-mcp"]',
      "    }",
      "  },",
      '  "mcp": {',
      '    "harness": {',
      '      // "command": ["commented-out"]',
      '      /* "command": ["block-commented"] */',
      '      "type": "local",',
      '      "command": [',
      '        "/old/bun", // keep "]" inside a comment string',
      '        "/old/dir]x/agent.ts" /* ] */',
      "      ],",
      '      "enabled": true',
      "    }",
      "  }",
      "}",
      "",
    ].join("\n")
    writeFileSync(cfg, before)

    const opts: Options = {
      dryRun: false,
      uninstall: false,
      claudeSettings: join(dir, "claude-settings.json"),
      opencodePlugins: join(dir, "plugins"),
      bun: "/new/bun",
      root,
      mcp: true,
      mcpProject: null,
      opencodeConfig: cfg,
    }
    const out = mcpSteps(opts, () => ({ code: 0, out: "" }))
    expect(out).toContain(`rewrote: ${cfg}`)

    const after = readFileSync(cfg, "utf8")
    const parsed = Bun.JSONC.parse(after) as any
    expect(parsed.mcp.harness.command).toEqual(["/new/bun", join(root, "src/mcp/agent.ts")])
    expect(parsed.other.harness.command).toEqual(["outside-mcp"])
    expect(after).toContain('// "command": ["commented-out"]')

    const bak = `${cfg}.harness-bak`
    expect(existsSync(bak)).toBe(true)
    expect(readFileSync(bak, "utf8")).toBe(before)
    expect(readdirSync(dir).some((f) => f.includes(".tmp-"))).toBe(false)
  } finally {
    if (prevStateDir === undefined) delete process.env.HARNESS_STATE_DIR
    else process.env.HARNESS_STATE_DIR = prevStateDir
    rmSync(dir, { recursive: true, force: true })
  }
})

test("opencodeConfigStep rewrites V2 mcp.servers.harness.command and normalizes homedir to {env:HOME}", () => {
  mkdirSync("/tmp/opencode", { recursive: true })
  const dir = mkdtempSync(join("/tmp/opencode", "harness-install-v2-"))
  const prevStateDir = process.env.HARNESS_STATE_DIR
  const home = process.env.HOME!
  process.env.HARNESS_STATE_DIR = join(home, ".local/state/harness")
  try {
    const cfg = join(dir, "opencode.jsonc")
    const root = join(home, ".local/state/harness/applied/abc123/harness")
    const before = [
      "{",
      '  "$schema": "https://opencode.ai/config.json",',
      '  "mcp": {',
      '    "servers": {',
      '      "harness": {',
      '        "type": "local",',
      '        "command": [',
      `          "${home}/.local/state/harness/bin/bun",`,
      `          "${home}/.local/state/harness/current/harness/src/mcp/agent.ts"`,
      "        ]",
      "      }",
      "    }",
      "  }",
      "}",
      "",
    ].join("\n")
    writeFileSync(cfg, before)

    const opts: Options = {
      dryRun: false,
      uninstall: false,
      claudeSettings: join(dir, "claude-settings.json"),
      opencodePlugins: join(dir, "plugins"),
      bun: join(home, ".local/state/harness/bin/bun"),
      root,
      mcp: true,
      mcpProject: null,
      opencodeConfig: cfg,
    }
    const out1 = mcpSteps(opts, () => ({ code: 0, out: "" }))
    expect(out1).toContain(`rewrote: ${cfg}`)

    const after = readFileSync(cfg, "utf8")
    const parsed = Bun.JSONC.parse(after) as any
    expect(parsed.mcp.servers.harness.command).toEqual([
      "{env:HOME}/.local/state/harness/bin/bun",
      "{env:HOME}/.local/state/harness/current/harness/src/mcp/agent.ts",
    ])

    // Second run sees no change (idempotent on {env:HOME}).
    const out2 = mcpSteps(opts, () => ({ code: 0, out: "" }))
    expect(out2).toContain("no change: opencode mcp harness")
  } finally {
    if (prevStateDir === undefined) delete process.env.HARNESS_STATE_DIR
    else process.env.HARNESS_STATE_DIR = prevStateDir
    rmSync(dir, { recursive: true, force: true })
  }
})

test("startJobs drops stale job rows not in current definitions", () => {
  mkdirSync("/tmp/opencode", { recursive: true })
  const dir = mkdtempSync(join("/tmp/opencode", "harness-jobs-stale-"))
  const prevStateDir = process.env.HARNESS_STATE_DIR
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  const db = openLedger()
  let handle: ReturnType<typeof startJobs> | undefined
  try {
    const now = Date.now()
    const seed = db.query("insert into jobs(name, schedule, last_run_at) values(?, ?, ?)")
    for (const name of ["prune", "correction-miner", "canary", "conflicts", "removed-legacy-job", "new-model-evals"]) {
      seed.run(name, "0 3 * * *", now)
    }

    handle = startJobs(db, { pollMs: 60_000 })
    const names = handle.status().map((j) => j.name)
    expect(names).not.toContain("removed-legacy-job")
    expect(names).not.toContain("new-model-evals")
    expect(names).toContain("conflicts")
    expect(names).toContain("prune")
    expect(names).toContain("correction-miner")
    expect(names).toContain("canary")
  } finally {
    handle?.stop()
    db.close()
    if (prevStateDir === undefined) delete process.env.HARNESS_STATE_DIR
    else process.env.HARNESS_STATE_DIR = prevStateDir
    rmSync(dir, { recursive: true, force: true })
  }
})
