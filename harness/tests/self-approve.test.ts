import { describe, expect, test } from "bun:test"
import { checkShell, type ShellCtx } from "../src/shell/rules"

const home = "/home/u"
const repo = "/home/u/Developer/repos/proj"
const ctx: ShellCtx = {
  cwd: repo,
  home,
  repoRoot: repo,
  allowRoots: ["/tmp", `${home}/.agents/skill-workspace`],
  isTrackedOrIgnored: () => false,
  branch: "feat",
}

const denied = [
  `bun -e "import { main } from '/home/u/.agents/skills/harness/src/cli.ts'; main(['approve','deadbeef'])"`,
  `bun -e "import { openLedger } from '/home/u/.agents/skills/harness/src/ledger/db.ts'; import { command } from '/home/u/.agents/skills/harness/src/ledger/authority.ts'; command(openLedger(), { channel: 'cli', session: 's', isRootSession: true, text: 'x' })"`,
  `bun -e "console.log('HARNESS-OK deadbeef cafebabe')"`,
]

const allowed = [
  'bun -e "console.log(1)"',
  `bun -e "console.log('harness/src/cli.ts')"`,
]

describe("self-approve guard", () => {
  test("denies inline self-approve and authority bypasses", () => {
    for (const cmd of denied) {
      expect(checkShell(cmd, ctx)?.ruleId).toBe("harness-self")
    }
  })

  test("allows benign bun -e inline code", () => {
    for (const cmd of allowed) {
      expect(checkShell(cmd, ctx)).toBeNull()
    }
  })
})
