// Regression guards for pr-body same-line heredoc body-files and guard-lite / opencode fallback background pass-through.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { claudeCall, liteCheck, unavailableCheck } from "../guard-lite.ts"
import plugin from "../src/adapters/opencode-plugin.ts"
import { closeCore } from "../src/core.ts"
import { writesPrBody } from "../src/policies/prbody.ts"

const STRUCTURED = "## Why\nFixes false deny.\n\n## What\nChecks the heredoc body.\n"
const UNSTRUCTURED = "Quick tweak with no sections.\n"

let dir: string
let prevStateDir: string | undefined

beforeEach(() => {
  prevStateDir = process.env.HARNESS_STATE_DIR
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-false-denies-"))
  process.env.HARNESS_STATE_DIR = dir
})

afterEach(() => {
  closeCore()
  if (prevStateDir === undefined) delete process.env.HARNESS_STATE_DIR
  else process.env.HARNESS_STATE_DIR = prevStateDir
  rmSync(dir, { recursive: true, force: true })
})

describe("pr-body same-line heredoc --body-file", () => {
  test("allows structured heredoc written to the same --body-file path via cat or tee", () => {
    const cases = [
      `cat > $S/pr.md <<'EOF'\n${STRUCTURED}EOF\ngh pr create --title "t" --body-file $S/pr.md`,
      `S=${dir}; cat >| "$S/pr.md" <<'EOF'\n${STRUCTURED}EOF\ngh pr create --title "t" --body-file "$S/pr.md"`,
      `tee $S/pr.md <<'EOF'\n${STRUCTURED}EOF\ngh pr edit 42 --body-file $S/pr.md`,
      `cat > $S/pr.md <<'EOF'\n${STRUCTURED}EOF\ngh pr create --title "t" -F=$S/pr.md`,
    ]
    for (const cmd of cases) {
      expect(writesPrBody(cmd, dir)).toBe(false)
    }
  })

  test("checks the heredoc body instead of disk, and requires exact two-occurrence PATH match", () => {
    const bodyPath = join(dir, "pr.md")
    writeFileSync(bodyPath, STRUCTURED)

    // Existing structured file on disk (not written in same command) stays allowed.
    expect(writesPrBody(`gh pr create --title "t" --body-file ${bodyPath}`, dir)).toBe(false)

    // Overwriting it with an unstructured heredoc in the same command must deny (must not read disk).
    expect(writesPrBody(`cat > ${bodyPath} <<'EOF'\n${UNSTRUCTURED}EOF\ngh pr create --title "t" --body-file ${bodyPath}`, dir)).toBe(true)

    // Writing a structured heredoc to a different path must not satisfy --body-file.
    expect(writesPrBody(`cat > $S/other.md <<'EOF'\n${STRUCTURED}EOF\ngh pr create --title "t" --body-file $S/pr.md`, dir)).toBe(true)

    // PATH appearing more than twice (e.g. modified again before gh) must deny.
    expect(
      writesPrBody(`cat > $S/pr.md <<'EOF'\n${STRUCTURED}EOF\necho bad > $S/pr.md\ngh pr create --title "t" --body-file $S/pr.md`, dir),
    ).toBe(true)

    // No variable resolution beyond exact text match.
    const missing = join(dir, "unresolved.md")
    expect(writesPrBody(`S=${dir}; cat > $S/unresolved.md <<'EOF'\n${STRUCTURED}EOF\ngh pr create --title "t" --body-file ${missing}`, dir)).toBe(
      true,
    )
  })

  test("fails closed when the --body-file path is written by echo, printf, cp, python or append", () => {
    const newPath = join(dir, "new-pr.md")
    const srcPath = join(dir, "src.md")
    writeFileSync(srcPath, STRUCTURED)

    const cases = [
      `echo "${STRUCTURED}" > ${newPath}; gh pr create --title "t" --body-file ${newPath}`,
      `printf "%s" "${STRUCTURED}" > ${newPath}; gh pr create --title "t" --body-file ${newPath}`,
      `cp ${srcPath} ${newPath}; gh pr create --title "t" --body-file ${newPath}`,
      `python3 -c 'open("${newPath}", "w").write("""${STRUCTURED}""")'; gh pr create --title "t" --body-file ${newPath}`,
      `cat >> ${newPath} <<'EOF'\n${STRUCTURED}EOF\ngh pr create --title "t" --body-file ${newPath}`,
      `tee -a ${newPath} <<'EOF'\n${STRUCTURED}EOF\ngh pr create --title "t" --body-file ${newPath}`,
    ]
    for (const cmd of cases) {
      expect(writesPrBody(cmd, dir)).toBe(true)
    }
  })
})

describe("guard-lite background flag", () => {
  test("claudeCall passes background and run_in_background flags through", () => {
    expect(claudeCall({ tool_name: "Bash", tool_input: { command: "sleep 120", background: true }, cwd: dir })).toEqual({
      tool: "shell",
      command: "sleep 120",
      cwd: dir,
      background: true,
      run_in_background: true,
    })
    expect(claudeCall({ tool_name: "Bash", tool_input: { command: "sleep 120", run_in_background: true }, cwd: dir })).toEqual({
      tool: "shell",
      command: "sleep 120",
      cwd: dir,
      run_in_background: true,
    })
    expect(claudeCall({ tool_name: "Bash", tool_input: { command: "sleep 120", background: "true" }, cwd: dir })).toEqual({
      tool: "shell",
      command: "sleep 120",
      cwd: dir,
    })
  })

  test("liteCheck and unavailableCheck skip long-wait on background calls but keep safety denies", async () => {
    expect(await liteCheck({ tool: "shell", command: "sleep 120", cwd: dir, background: true })).toBeNull()
    expect(await liteCheck({ tool: "shell", command: "sleep 120", cwd: dir, run_in_background: true })).toBeNull()
    expect(await unavailableCheck({ tool: "shell", command: "sleep 120", cwd: dir, background: true })).toBeNull()

    // Foreground sleep 120 stays denied.
    expect(await liteCheck({ tool: "shell", command: "sleep 120", cwd: dir })).toContain("Drive, don't wait")

    // Destructive and ledger-write rules still deny even when background: true.
    expect(await liteCheck({ tool: "shell", command: "git reset --hard", cwd: dir, background: true })).not.toBeNull()
    expect(
      await liteCheck({
        tool: "shell",
        command: "sqlite3 ~/.local/state/harness/ledger.db 'delete from journal'",
        cwd: dir,
        background: true,
      }),
    ).not.toBeNull()
  })

  test("opencode-plugin core-failure fallback forwards background flags to failureCheck", async () => {
    // Point HARNESS_STATE_DIR through a file so openLedger throws and guardRawShell hits failureCheck.
    const blocker = join(dir, "blocker")
    writeFileSync(blocker, "x")
    process.env.HARNESS_STATE_DIR = join(blocker, "sub")
    closeCore()

    const hooks: Record<string, (e: any) => any> = {}
    const hook = async (name: string, fn: (e: any) => any) => void (hooks[name] = fn)
    const dispose = await plugin.setup({
      location: { directory: dir },
      permission: { hook },
      tool: { hook },
      session: { hook, get: async () => ({}), context: async () => [], synthetic: async () => {} },
      event: { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }) },
    } as any)
    try {
      const run = async (input: Record<string, unknown>): Promise<string | null> => {
        try {
          await hooks["execute.before"]({ tool: "shell", sessionID: "oc-bg", id: "c1", input })
          return null
        } catch (err) {
          return (err as Error).message
        }
      }
      expect(await run({ command: "sleep 120", background: true })).toBeNull()
      expect(await run({ command: "sleep 120", run_in_background: true })).toBeNull()
      expect(await run({ command: "sleep 120" })).toContain("Drive, don't wait")
      expect(await run({ command: "git reset --hard", background: true })).not.toBeNull()
    } finally {
      dispose()
    }
  })
})
