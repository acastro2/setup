// Regression guard: re-running `den up --only=harness` on an applied host must not move harness entry points off the
// promoted tree, and must not replace a symlinked config with a plain file.
import { expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { mcpSteps } from "../src/install.ts"

const PHASE = join(import.meta.dir, "../../bootstrap/lib/phases/56-harness.sh")

function put(file: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  chmodSync(file, mode)
}

test("Given a symlinked opencode.jsonc with a different harness command, when the installer registers MCP, then the link stays and the report says skipped", () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-pin-cfg-"))
  const prevStateDir = process.env.HARNESS_STATE_DIR
  process.env.HARNESS_STATE_DIR = join(dir, "state")
  try {
    const target = join(dir, "setup", "opencode.jsonc")
    const link = join(dir, "config", "opencode.jsonc")
    const before = '{ "mcp": { "harness": { "type": "local", "command": ["/old/bun", "/old/agent.ts"] } } }\n'
    put(target, before)
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(target, link)

    const calls: string[] = []
    const out = mcpSteps(
      {
        dryRun: false,
        uninstall: false,
        claudeSettings: join(dir, "claude-settings.json"),
        opencodePlugins: join(dir, "plugins"),
        bun: "/new/bun",
        root: join(dir, "harness-root"),
        mcp: true,
        mcpProject: null,
        opencodeConfig: link,
      },
      (argv) => (calls.push(argv.join(" ")), { code: 0, out: "" }),
    )

    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readlinkSync(link)).toBe(target)
    expect(readFileSync(target, "utf8")).toBe(before)
    expect(out).toContain(`skip: ${link} (symlink managed by setup)`)
    // Skipping must not hand the same config to the OpenCode CLI to write instead.
    expect(calls.filter((c) => c.startsWith("opencode mcp add"))).toEqual([])
  } finally {
    if (prevStateDir === undefined) delete process.env.HARNESS_STATE_DIR
    else process.env.HARNESS_STATE_DIR = prevStateDir
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Run the real den phase against a temp HOME and checkout; return which tree's src/install.ts Bun was given. */
function installerRunByPhase(host: "applied" | "fresh"): string[] {
  const dir = mkdtempSync(join(tmpdir(), "harness-pin-phase-"))
  try {
    const home = join(dir, "home")
    const stubs = join(dir, "stubs")
    const ran = join(dir, "ran")
    // Each fake install.ts holds only the name of its tree; the stub bun records the content of the file it is given.
    const tree = (root: string, name: string) => {
      put(join(root, "src", "install.ts"), `${name}\n`)
      put(join(root, "bin", "harness-service"), "#!/bin/sh\necho ok\n", 0o755)
      mkdirSync(join(root, "node_modules"), { recursive: true })
    }
    tree(join(dir, "setup", "harness"), "checkout")
    mkdirSync(join(dir, "setup", "bootstrap"), { recursive: true })
    mkdirSync(home, { recursive: true })
    if (host === "applied") {
      const state = join(home, ".local", "state", "harness")
      tree(join(state, "applied", "abc123", "harness"), "promoted")
      symlinkSync(join(state, "applied", "abc123"), join(state, "current"))
    }
    put(
      join(stubs, "bun"),
      '#!/bin/sh\nfor a in "$@"; do case $a in *src/install.ts) cat "$a" >>"$RAN" ;; esac; done\n',
      0o755,
    )
    for (const cmd of ["mise", "launchctl", "systemctl"]) put(join(stubs, cmd), "#!/bin/sh\n", 0o755)

    const script = [
      "set -euo pipefail", // as bootstrap/lib/core.sh runs a phase
      "den_phase() { :; }",
      'den_skip() { echo "den_skip: $*" >&2; exit 3; }',
      'den_fail() { echo "den_fail: $*" >&2; exit 1; }',
      "ui_ok() { :; }; ui_info() { :; }; ui_warn() { :; }",
      '. "$PHASE"',
      "phase_harness",
    ].join("\n")
    const p = Bun.spawnSync(["bash", "-c", script], {
      env: { HOME: home, PATH: `${stubs}:/usr/bin:/bin`, DEN_ROOT: join(dir, "setup", "bootstrap"), PHASE, RAN: ran },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(p.exitCode, p.stderr.toString()).toBe(0)
    return existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n") : []
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("Given a host with a promoted tree, when den runs the harness phase, then install.ts runs from the promoted tree", () => {
  expect(installerRunByPhase("applied")).toEqual(["promoted"])
})

test("Given a fresh host with no promoted tree, when den runs the harness phase, then install.ts runs from the checkout", () => {
  expect(installerRunByPhase("fresh")).toEqual(["checkout"])
})
