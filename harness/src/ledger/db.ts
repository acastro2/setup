import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const MIGRATIONS = join(import.meta.dir, "migrations")

function defaultPath(): string {
  const dir = process.env.HARNESS_STATE_DIR ?? join(homedir(), ".local", "state", "harness")
  return join(dir, "ledger.db")
}

export function getMeta(db: Database, key: string): string | null {
  const r = db.query("select value from schema_meta where key = ?").get(key) as { value: string } | null
  return r ? r.value : null
}

export function setMeta(db: Database, key: string, value: string): void {
  db.query(
    "insert into schema_meta(key, value) values(?, ?) on conflict(key) do update set value = excluded.value",
  ).run(key, value)
}

function currentVersion(db: Database): number {
  const t = db.query("select 1 from sqlite_master where type = 'table' and name = 'schema_meta'").get()
  return t ? Number(getMeta(db, "schema_version") ?? 0) : 0
}

// How long a statement waits for a lock held by another process. bun:sqlite blocks the whole event loop while it
// waits. The MCP server and `serve` keep the long wait. A hook must not: it calls setBusyTimeout(HOOK_BUSY_MS) first,
// so a locked ledger becomes a fast core failure (the adapters then fall back to guard-lite) and not a 5 s stall.
const DEFAULT_BUSY_MS = 5000
export const HOOK_BUSY_MS = 300
let busyMs = DEFAULT_BUSY_MS

export function setBusyTimeout(ms: number): void {
  busyMs = ms
}

// Forward-only: each file NNN_name.sql runs once, in numeric order. One writer at a time.
// The journal hash chain covers journal rows only, so a migration that touches other tables never breaks it.
function migrate(db: Database): void {
  const files = readdirSync(MIGRATIONS)
    .filter((f) => /^\d+_.+\.sql$/.test(f))
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10))
  // Nothing to run: do not take the write lock. Every hook opens the ledger, and a lock here would make them queue.
  if (files.every((f) => parseInt(f, 10) <= currentVersion(db))) return
  db.transaction(() => {
    let version = currentVersion(db)
    for (const f of files) {
      const n = parseInt(f, 10)
      if (n <= version) continue
      try {
        db.exec(readFileSync(join(MIGRATIONS, f), "utf8"))
      } catch (e) {
        // Idempotent ADD COLUMN: the column is already there (the file ran before the version was written). Keep ADD COLUMN files to one statement.
        if (!/duplicate column name/i.test(String((e as Error).message))) throw e
      }
      setMeta(db, "schema_version", String(n))
      version = n
    }
  }).immediate()
}

// For read-only callers (harness open): never creates, migrates, or changes pragmas on the ledger.
export function openLedgerReadonly(path?: string): Database {
  const file = path ?? defaultPath()
  if (!existsSync(file)) throw new Error(`harness ledger not found: ${file}`)
  const db = new Database(file, { readonly: true })
  db.exec(`PRAGMA busy_timeout = ${busyMs}`)
  return db
}

export function openLedger(path?: string): Database {
  const file = path ?? defaultPath()
  mkdirSync(dirname(file), { recursive: true })
  const fresh = !existsSync(file)
  const db = new Database(file, { create: true })
  db.exec(`PRAGMA busy_timeout = ${busyMs}`)
  // Both pragmas are file-header settings that only matter once, at creation. On an existing file auto_vacuum
  // does nothing but still takes the write lock, so every hook opening the ledger queued behind every writer
  // (measured 2026-11-30). journal_mode is read (no lock) and set only when the file is not WAL yet.
  if (fresh) db.exec("PRAGMA auto_vacuum = INCREMENTAL") // D87 needs it for incremental_vacuum.
  const journalMode = String(
    (db.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null)?.journal_mode ?? "",
  )
  if (journalMode.toLowerCase() !== "wal") db.exec("PRAGMA journal_mode = WAL")
  db.exec("PRAGMA synchronous = NORMAL")
  db.exec("PRAGMA foreign_keys = ON")
  migrate(db)
  return db
}
