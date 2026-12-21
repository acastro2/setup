import { Database } from "bun:sqlite"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs"
import path from "node:path"

const sha256 = (b: string | Buffer): string => createHash("sha256").update(b).digest("hex")
const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}
const quiet = (cmd: string, args: string[]): boolean => spawnSync(cmd, args, { stdio: "ignore" }).status === 0

function treeHash(root: string): string {
  const entries: [string, string][] = []
  const walk = (dir: string, rel: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules") continue
      const p = path.join(dir, e.name),
        r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(p, r)
      else
        entries.push([r, lstatSync(p).isSymbolicLink() ? sha256(`link:${readlinkSync(p)}`) : sha256(readFileSync(p))])
    }
  }
  walk(root, "")
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return sha256(entries.map(([r, h]) => `${r}\0${h}\n`).join(""))
}

function readPlan(db: Database, state: string): { metaValue: string; id: string; sha: string; dir: string } {
  const meta = db.query("select value from schema_meta where key = 'current_apply'").get() as { value: string } | null
  if (!meta) throw new Error("nothing applied")
  const prev = db
    .query(
      "select id, sha, tree_hash from applies where rowid < (select rowid from applies where id = ?) and rolled_back_at is null order by rowid desc limit 1",
    )
    .get(meta.value) as { id: string; sha: string; tree_hash: string } | null
  if (!prev) throw new Error("no previous apply")
  const dir = path.join(state, "applied", prev.sha)
  if (!existsSync(path.join(dir, "harness"))) throw new Error(`missing ${dir}`)
  if (treeHash(path.join(dir, "harness")) !== prev.tree_hash) throw new Error(`tree hash mismatch for ${prev.sha}`)
  return { metaValue: meta.value, id: prev.id, sha: prev.sha, dir }
}

export function main(): number {
  const home = process.env.HOME ?? ""
  const state = process.env.HARNESS_STATE_DIR || `${home}/.local/state/harness`
  const m =
    !process.env.BUN && !Bun.which("bun") && Bun.which("mise")
      ? spawnSync("mise", ["which", "bun"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      : null
  const bun = process.env.BUN || Bun.which("bun") || (m?.status === 0 ? m.stdout.trim() : "")
  if (!bun) {
    process.stderr.write("harness-rollback: bun not found (set BUN)\n")
    return 1
  }
  const ledger = `${state}/ledger.db`
  if (!isFile(ledger)) {
    process.stderr.write(`harness-rollback: no ledger at ${ledger}\n`)
    return 1
  }
  const selfRoot = path.resolve(path.dirname(import.meta.path), "..")

  let plan: ReturnType<typeof readPlan>
  const db1 = new Database(ledger)
  try {
    db1.exec("PRAGMA busy_timeout = 5000")
    plan = readPlan(db1, state)
  } catch (e) {
    process.stderr.write(`harness-rollback: ${e instanceof Error ? e.message : String(e)}\n`)
    return 1
  } finally {
    db1.close()
  }

  const args: string[] = []
  if (process.env.HARNESS_CLAUDE_SETTINGS) args.push("--claude-settings", process.env.HARNESS_CLAUDE_SETTINGS)
  if (process.env.HARNESS_OPENCODE_PLUGINS) args.push("--opencode-plugins", process.env.HARNESS_OPENCODE_PLUGINS)
  const inst = spawnSync(bun, [`${plan.dir}/harness/src/install.ts`, ...args], {
    stdio: "inherit",
    env: { ...process.env, STATE: state, SELF_ROOT: selfRoot },
  })
  if (inst.status !== 0) return inst.status ?? 1

  const cur = path.join(state, "current"),
    tmp = `${cur}.new`
  rmSync(tmp, { force: true })
  symlinkSync(plan.dir, tmp)
  renameSync(tmp, cur)

  const db2 = new Database(ledger)
  try {
    db2.exec("PRAGMA busy_timeout = 5000")
    const cp = readPlan(db2, state)
    db2.query("update applies set rolled_back_at = ? where id = ?").run(Date.now(), cp.metaValue)
    db2.query("update schema_meta set value = ? where key = 'current_apply'").run(cp.id)
    try {
      const found = [
        path.join(cp.dir, "harness", "src", "ledger", "journal.ts"),
        path.join(selfRoot, "src", "ledger", "journal.ts"),
      ].find((p) => existsSync(p))
      if (!found) throw new Error("no journal.ts found")
      const { append } = require(found) as { append: (d: Database, row: Record<string, unknown>) => number }
      append(db2, {
        session_id: null,
        event: "harness.rollback",
        outcome: "allow",
        data: { from_apply: cp.metaValue, to_apply: cp.id, sha: cp.sha, via: "bin/harness-rollback" },
      })
    } catch (e) {
      process.stderr.write(
        `harness-rollback: restored, but the journal row failed: ${e instanceof Error ? e.message : String(e)}\n`,
      )
    }
  } catch (e) {
    process.stderr.write(`harness-rollback: ${e instanceof Error ? e.message : String(e)}\n`)
    return 1
  } finally {
    db2.close()
  }

  if (state === `${home}/.local/state/harness`) {
    const os = (spawnSync("uname", ["-s"], { encoding: "utf8" }).stdout ?? "").trim()
    if (
      os === "Linux" &&
      Bun.which("systemctl") &&
      quiet("systemctl", ["--user", "is-active", "--quiet", "harness-serve"])
    ) {
      if (spawnSync("systemctl", ["--user", "restart", "harness-serve"], { stdio: "inherit" }).status !== 0)
        process.stderr.write("harness-rollback: restored, but harness-serve restart failed\n")
    } else if (os === "Darwin" && Bun.which("launchctl")) {
      const target = `gui/${process.getuid?.() ?? ""}/com.alex.harness-serve`
      if (
        quiet("launchctl", ["print", target]) &&
        spawnSync("launchctl", ["kickstart", "-k", target], { stdio: "inherit" }).status !== 0
      )
        process.stderr.write("harness-rollback: restored, but harness-serve restart failed\n")
    }
  }
  process.stdout.write(`harness-rollback: restored ${plan.sha}\n`)
  return 0
}
if (import.meta.main) process.exit(main())
