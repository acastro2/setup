// The one committed happy path: a new user's clean machine, through the real public commands.
//
// SETUP_TEST_SCOPE picks how far the path goes. It is explicit on purpose: nothing is detected or skipped.
//   unset  harness only, for callers that hold just harness/ (apply archive, guard eval)
//   repo   the whole path: harness, then setup apply and kb import; needs the full checkout
//
// Every write goes to a disposable directory, except the ignored dist/ that `bun run build` produces.
import { expect, test } from "bun:test"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const harness = resolve(import.meta.dir, "..")
const repo = resolve(harness, "..")
const scope = process.env.SETUP_TEST_SCOPE

test(`Given a clean machine, when a new user starts, then the first workflow succeeds [scope: ${scope ?? "harness only"}]`, () => {
  if (scope !== undefined && scope !== "repo") {
    throw new Error(`unknown SETUP_TEST_SCOPE "${scope}": use "repo" or leave it unset`)
  }
  const root = mkdtempSync(join(tmpdir(), "setup e2e "))
  try {
    const home = join(root, "new user home")
    // Nothing from the caller's environment, so no real home, account, or KB_ROOT can leak in.
    const env = { HOME: home, TMPDIR: root, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }
    const run = (cwd: string, ...cmd: string[]): string => {
      const p = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" })
      if (p.exitCode !== 0) throw new Error(`${cmd.join(" ")} exited ${p.exitCode}\n${p.stdout}${p.stderr}`)
      return p.stdout.toString()
    }
    mkdirSync(home)

    const status = run(root, process.execPath, join(harness, "src/cli.ts"), "requests")
    expect(status).toBe("No open harness requests.\n")
    if (scope === undefined) return

    // A minimal checkout made of real first-party files.
    const checkout = join(root, "setup checkout")
    for (const file of ["skills/rex/SKILL.md", "clients/claude/CLAUDE.md", "clients/opencode/AGENTS.md"]) {
      cpSync(join(repo, file), join(checkout, file))
    }

    run(repo, process.execPath, "run", "build")
    run(root, join(repo, "dist/setup"), "apply", "--profile", "home", "--home", home, "--repo", checkout)

    for (const [installed, source] of [
      [".agents/skills/rex/SKILL.md", "skills/rex/SKILL.md"],
      [".claude/skills/rex/SKILL.md", "skills/rex/SKILL.md"],
      [".claude/CLAUDE.md", "clients/claude/CLAUDE.md"],
      [".config/opencode/AGENTS.md", "clients/opencode/AGENTS.md"],
    ]) {
      const text = readFileSync(join(home, installed), "utf8")
      expect(text).toMatch(/\S/) // a blank file is not usable, even when it matches its source
      expect(text).toBe(readFileSync(join(repo, source), "utf8"))
    }

    const vault = join(root, "first vault")
    mkdirSync(join(vault, "Evidence"), { recursive: true })
    writeFileSync(join(vault, "Evidence/First status.md"), `# First status\n\n${status}`)
    run(root, join(repo, "dist/kb"), "import", "--from", vault)

    expect(readFileSync(join(home, "Knowledge/Evidence/First status.md"), "utf8")).toBe(
      "# First status\n\nNo open harness requests.\n",
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 60_000)
