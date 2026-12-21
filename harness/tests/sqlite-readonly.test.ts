import { describe, expect, test } from "bun:test"
import { checkShell, type ShellCtx } from "../src/shell/rules"

const home = "/home/u"
const repo = "/home/u/Developer/repos/proj"
const ledger = "~/.local/state/harness/ledger.db"
const ctx: ShellCtx = {
  cwd: repo,
  home,
  repoRoot: repo,
  allowRoots: ["/tmp", `${home}/.agents/skill-workspace`],
  isTrackedOrIgnored: () => false,
  branch: "feat",
}
const ledgerCwdCtx: ShellCtx = { ...ctx, cwd: `${home}/.local/state/harness` }

const allowed: Array<[string, ShellCtx]> = [
  [`sqlite3 -readonly -safe ${ledger} "select count(*) from journal"`, ctx],
  [`sqlite3 -readonly -safe ${ledger} ".schema journal"`, ctx],
  [`echo 'select 1' | sqlite3 -readonly -safe ledger.db`, ledgerCwdCtx],
  [`cd ~/.local/state/harness && sqlite3 -readonly -safe ledger.db "select count(*) from journal"`, ctx],
  [`sqlite3 --readonly --safe ${ledger} "select 1"`, ctx],
  [`cd ~/.local/state/harness && sqlite3 -readonly ~/.local/share/opencode/opencode.db "select 1"`, ctx],
  [`sqlite3 -readonly ~/.local/share/opencode/opencode.db "select 1"`, ledgerCwdCtx],
]

const denied: Array<[string, ShellCtx]> = [
  [`sqlite3 -readonly ${ledger} "select count(*) from journal"`, ctx],
  [`sqlite3 -safe ${ledger} "select count(*) from journal"`, ctx],
  [`sqlite3 -readonly -safe -init x.sql ${ledger} "select 1"`, ctx],
  [`sqlite3 -readonly -safe --init x.sql ${ledger} "select 1"`, ctx],
  [`sqlite3 -readonly -safe -unsafe-testing ${ledger} "select 1"`, ctx],
  [`sqlite3 -readonly -safe --unsafe-testing ${ledger} "select 1"`, ctx],
  [`sqlite3 ${ledger} "delete from journal"`, ctx],
  [`sqlite3 ${ledger} -- -readonly -safe "select 1"`, ctx],
  [`cd ~/.local/state/harness && sqlite3 -readonly ledger.db "select 1"`, ctx],
  [`sqlite3 -cmd ".mode json" ${ledger} "select 1"`, ctx],
  [`cd ~/.local/state/harness && sqlite3 -readonly -safe ledger.db "select 1" > out.txt`, ctx],
  [`cd ~/.local/state/harness && sqlite3 -readonly ~/.local/share/opencode/opencode.db "select 1" > out.txt`, ctx],
]

describe("sqlite3 -readonly -safe ledger-write", () => {
  test.each(allowed)("allows %s", (line, c) => {
    expect(checkShell(line, c)).toBeNull()
  })

  test.each(denied)("denies %s", (line, c) => {
    const hit = checkShell(line, c)
    expect(hit?.ruleId).toBe("ledger-write")
    expect(hit?.message).toContain('To read the ledger, run sqlite3 -readonly -safe <db> "<query>".')
  })
})
