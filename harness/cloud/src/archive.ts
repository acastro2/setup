export interface ArchiveRow {
  machine_id: string
  stream_id: string
  local_seq: number
  session_id: string | null
  turn: number | null
  time: number
  event: string
  rule_id: string | null
  outcome: string | null
  reason: string | null
  prompt_text: string | null
  args_hash: string | null
  output_hash: string | null
  data_json: string | null
  prev_hash: string
  row_hash: string
  received_at: number
}

export interface ArchiveGroup {
  machine_id: string
  stream_id: string
  first_seq: number
  last_seq: number
  rows: ArchiveRow[]
  key: string
  jsonl: string
}

function utcDay(time: number): string {
  const d = new Date(time)
  const y = String(d.getUTCFullYear()).padStart(4, "0")
  const m = String(d.getUTCMonth() + 1).padStart(2, "0")
  const day = String(d.getUTCDate()).padStart(2, "0")
  return `${y}/${m}/${day}`
}

export function archiveGroups(rows: ArchiveRow[]): ArchiveGroup[] {
  const withDay = rows.map((row) => ({ row, day: utcDay(row.time) }))
  withDay.sort(
    (a, b) =>
      a.row.machine_id.localeCompare(b.row.machine_id) ||
      a.row.stream_id.localeCompare(b.row.stream_id) ||
      a.day.localeCompare(b.day) ||
      a.row.local_seq - b.row.local_seq,
  )
  const groups: ArchiveGroup[] = []
  let current: { machine_id: string; stream_id: string; day: string; rows: ArchiveRow[] } | null = null
  const flush = () => {
    if (!current || !current.rows.length) return
    const list = current.rows
    const first = list[0]!.local_seq
    const last = list[list.length - 1]!.local_seq
    groups.push({
      machine_id: current.machine_id,
      stream_id: current.stream_id,
      first_seq: first,
      last_seq: last,
      rows: list,
      key: `journal/${current.machine_id}/${current.stream_id}/${current.day}/${first}-${last}.jsonl`,
      jsonl: list.map((r) => JSON.stringify(r)).join("\n") + "\n",
    })
  }
  for (const item of withDay) {
    if (
      current &&
      current.machine_id === item.row.machine_id &&
      current.stream_id === item.row.stream_id &&
      current.day === item.day
    ) {
      current.rows.push(item.row)
    } else {
      flush()
      current = {
        machine_id: item.row.machine_id,
        stream_id: item.row.stream_id,
        day: item.day,
        rows: [item.row],
      }
    }
  }
  flush()
  return groups
}

export function selectNewest(
  jsonl: string,
  filters: { machine_id?: string; event?: string; before?: number },
  limit: number,
): ArchiveRow[] {
  const rows: ArchiveRow[] = []
  for (const line of jsonl.split("\n")) {
    if (!line) continue
    let r: ArchiveRow
    try {
      r = JSON.parse(line) as ArchiveRow
    } catch {
      continue
    }
    if (!r || typeof r !== "object") continue
    if (filters.machine_id && r.machine_id !== filters.machine_id) continue
    if (filters.event && r.event !== filters.event) continue
    if (filters.before !== undefined && r.time >= filters.before) continue
    rows.push(r)
  }
  rows.sort((a, b) => b.time - a.time || b.local_seq - a.local_seq)
  return limit > 0 ? rows.slice(0, limit) : []
}
