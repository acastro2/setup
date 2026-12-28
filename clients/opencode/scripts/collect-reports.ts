// Save the research lanes of one parent session as files: bun collect-reports.ts <parent session id> <out folder>
// A lane is a `scout` child titled `L01 <name>`. Its report is the last text that has LANE and SOURCE lines.
import { Database } from "bun:sqlite"
import { mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const [parent, out] = process.argv.slice(2)
if (!parent || !out) {
  console.error("usage: bun collect-reports.ts <parent session id> <out folder>")
  process.exit(2)
}
const db = new Database(join(homedir(), ".local/share/opencode/opencode.db"), { readonly: true })
const lanes = db
  .query("select id, title from session_v2 where parent_id = ? and agent = 'scout' and title glob 'L[0-9][0-9]*' order by title")
  .all(parent) as { id: string; title: string }[]
const texts = db.query(
  "select p.data from session_part p join session_message m on m.id = p.message_id where p.session_id = ? and p.type = 'text' and m.type = 'assistant' order by m.rowid desc, p.ordinal desc",
)
mkdirSync(out, { recursive: true, mode: 0o700 })
const missing: string[] = []
for (const lane of lanes) {
  const rows = texts.all(lane.id) as { data: string }[]
  const report = rows.map((r) => JSON.parse(r.data).text as string).find((t) => /^\W*LANE/m.test(t) && /SOURCE:/.test(t))
  if (report) writeFileSync(join(out, `${lane.title.split(" ")[0]}.md`), `<!-- ${lane.title} ${lane.id} -->\n${report}\n`)
  else missing.push(lane.title)
}
console.log(JSON.stringify({ lanes: lanes.length, saved: lanes.length - missing.length, missing }))
