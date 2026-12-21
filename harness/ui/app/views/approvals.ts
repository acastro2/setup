// Approvals view: every approval decision (approved, declined, auto, failed) and why.
// Fetches server-joined rows from GET /api/approvals?since=<ms>&limit=500. Read-only.
import { fetchApprovals } from "../api.ts"
import { clear, clock, h, icon } from "../dom.ts"
import type {
  ApprovalDayBucket,
  ApprovalKind,
  ApprovalOutcome,
  ApprovalRow,
  ApprovalsPage,
  ApprovalsUi,
  Ctx,
} from "../ctx.ts"
import { hashFor } from "../ctx.ts"
import { btn, chip, empty, kv, sessionLink, skeleton, td, viewHeader, type Tone } from "../parts.ts"

const SVG_NS = "http://www.w3.org/2000/svg"
const LIMIT = 500

const WINDOWS: { id: ApprovalsUi["window"]; label: string; ms: number }[] = [
  { id: "24h", label: "24 h", ms: 24 * 60 * 60 * 1000 },
  { id: "7d", label: "7 d", ms: 7 * 24 * 60 * 60 * 1000 },
  { id: "30d", label: "30 d", ms: 30 * 24 * 60 * 60 * 1000 },
]

const OUTCOMES: { id: string; label: string }[] = [
  { id: "", label: "All" },
  { id: "approved", label: "Approved" },
  { id: "auto", label: "Auto" },
  { id: "declined", label: "Declined" },
  { id: "failed", label: "Failed" },
]

const KINDS: [string, string][] = [
  ["", "All kinds"],
  ["merge", "Merge"],
  ["deploy", "Deploy"],
  ["cleanup", "Cleanup"],
  ["review", "Review"],
  ["harness", "Harness apply"],
  ["other", "Other"],
]

const OUTCOME_META: Record<ApprovalOutcome, { label: string; tone: Tone }> = {
  approved: { label: "Approved", tone: "ink" },
  auto: { label: "Auto", tone: "green" },
  declined: { label: "Declined", tone: "red" },
  failed: { label: "Failed", tone: "red" },
}

const KIND_LABEL: Record<ApprovalKind, string> = {
  merge: "merge",
  deploy: "deploy",
  cleanup: "cleanup",
  review: "review",
  harness: "harness",
  other: "other",
}

let activePaint: (() => void) | null = null
let fetchSerial = 0

export function emptyApprovals(): ApprovalsUi {
  return {
    window: "7d",
    filters: { outcome: "", kind: "", q: "", skippedOnly: false },
    page: null,
    loading: false,
    error: null,
    loadedWindow: "",
    topSeq: 0,
  }
}

function dayKeyOf(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

function formatDayHeading(dayKey: string, now: number): string {
  const today = dayKeyOf(now)
  const yest = dayKeyOf(now - 86_400_000)
  const [y, m, d] = dayKey.split("-").map(Number)
  const date = new Date(y, (m ?? 1) - 1, d ?? 1)
  const pretty = date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })
  if (dayKey === today) return `Today · ${pretty}`
  if (dayKey === yest) return `Yesterday · ${pretty}`
  return pretty
}

function shortDayLabel(dayKey: string): string {
  const [, m, d] = dayKey.split("-")
  return `${Number(m)}/${Number(d)}`
}

function svgEl(tag: string, attrs: Record<string, string | number> = {}, text?: string): SVGElement {
  const n = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v))
  if (text !== undefined) n.textContent = text
  return n
}

/**
 * Accessible day-by-day stacked bar chart: auto (green), approved (ink), declined+failed (red).
 * Axis labels are rendered as HTML mono spans (11–12px) so they never scale down below 11px on 390px viewports.
 */
function renderChart(days: ApprovalDayBucket[], windowLabel: string): HTMLElement {
  const totals = days.map((d) => d.approved + d.auto + d.declined + d.failed)
  const max = Math.max(1, ...totals)
  const sum = totals.reduce((a, b) => a + b, 0)
  const peakIdx = totals.indexOf(Math.max(...totals))
  const peakDay = days[peakIdx]

  const W = 720
  const H = 96
  const padT = 6
  const plotH = H - padT

  const titleId = "ap-chart-title"
  const descId = "ap-chart-desc"
  const svg = svgEl("svg", {
    viewBox: `0 0 ${W} ${H}`,
    preserveAspectRatio: "none",
    class: "ap-chart-svg",
    role: "img",
    "aria-labelledby": `${titleId} ${descId}`,
  })

  svg.append(
    svgEl("title", { id: titleId }, `Approval decisions per day over the last ${windowLabel}`),
    svgEl(
      "desc",
      { id: descId },
      sum === 0
        ? `No approval decisions recorded in the last ${windowLabel}.`
        : `${sum} decisions across ${days.length} day${days.length === 1 ? "" : "s"}. Peak day: ${peakDay?.day ?? ""} with ${totals[peakIdx]} decisions.`,
    ),
  )

  // Horizontal gridlines at 0, 50%, 100% of max.
  const midVal = Math.round(max / 2)
  for (const frac of max > 1 ? [0, midVal / max, 1] : [0, 1]) {
    const y = padT + plotH * (1 - frac)
    svg.append(
      svgEl("line", {
        x1: 0,
        x2: W,
        y1: y.toFixed(1),
        y2: y.toFixed(1),
        class: frac === 0 ? "ap-axis-base" : "ap-axis-grid",
        "vector-effect": "non-scaling-stroke",
      }),
    )
  }

  const n = Math.max(1, days.length)
  const step = W / n
  const barW = Math.max(6, Math.min(44, step * 0.64))

  days.forEach((d, i) => {
    const cx = i * step + step / 2
    const x = cx - barW / 2
    const bad = d.declined + d.failed
    const total = d.auto + d.approved + bad

    const g = svgEl("g", { class: "ap-bar-group" })
    g.append(
      svgEl(
        "title",
        {},
        `${d.day}: ${d.approved} approved, ${d.auto} auto, ${d.declined} declined${d.failed ? `, ${d.failed} failed` : ""}`,
      ),
    )

    if (total > 0) {
      let yCur = H
      const segs: [number, string][] = [
        [d.auto, "ap-seg-auto"],
        [d.approved, "ap-seg-approved"],
        [bad, "ap-seg-bad"],
      ]
      for (const [count, cls] of segs) {
        if (count <= 0) continue
        const hBar = Math.max(2, (count / max) * plotH)
        yCur -= hBar
        g.append(
          svgEl("rect", {
            x: x.toFixed(1),
            y: Math.max(padT, yCur).toFixed(1),
            width: barW.toFixed(1),
            height: hBar.toFixed(1),
            class: cls,
          }),
        )
      }
    } else {
      g.append(
        svgEl("rect", {
          x: x.toFixed(1),
          y: (H - 1.5).toFixed(1),
          width: barW.toFixed(1),
          height: 1.5,
          class: "ap-seg-zero",
        }),
      )
    }
    svg.append(g)
  })

  // HTML y-axis + x-axis labels stay crisp >= 11px at every viewport width.
  const yAxis = h(
    "div",
    { class: "ap-y-axis mono dim", "aria-hidden": "true" },
    h("span", null, String(max)),
    max > 1 ? h("span", null, String(midVal)) : h("span", null, ""),
    h("span", null, "0"),
  )

  const labelEvery = n <= 8 ? 1 : n <= 16 ? 2 : Math.ceil(n / 6)
  const xAxis = h(
    "div",
    {
      class: "ap-x-axis mono dim",
      "aria-hidden": "true",
      style: `grid-template-columns: repeat(${n}, minmax(0, 1fr))`,
    },
    days.map((d, i) => {
      const show = i === 0 || i === n - 1 || i % labelEvery === 0
      return h("span", { class: "ap-x-tick" }, show ? shortDayLabel(d.day) : "")
    }),
  )

  return h(
    "figure",
    { class: "ap-chart" },
    h(
      "div",
      { class: "ap-chart-head" },
      h("span", { class: "ap-chart-title" }, "Decisions by day"),
      h(
        "div",
        { class: "ap-legend", "aria-hidden": "true" },
        h("span", { class: "ap-leg" }, h("span", { class: "ap-sw ap-sw-green" }), "No tap (auto)"),
        h("span", { class: "ap-leg" }, h("span", { class: "ap-sw ap-sw-ink" }), "Approved"),
        h("span", { class: "ap-leg" }, h("span", { class: "ap-sw ap-sw-red" }), "Declined / failed"),
      ),
    ),
    h("div", { class: "ap-plot" }, yAxis, h("div", { class: "ap-plot-main" }, svg, xAxis)),
    h(
      "figcaption",
      { class: "sr" },
      sum === 0
        ? `No approval decisions in the last ${windowLabel}.`
        : days
            .map((d) => `${d.day}: ${d.approved} approved, ${d.auto} auto, ${d.declined} declined, ${d.failed} failed`)
            .join(". "),
    ),
  )
}

/** Build the WHY cell: lead with plain-words proof/skip reason + raw code chip, then agent's reason as a second muted line. */
function renderWhyCell(r: ApprovalRow): HTMLElement {
  const hasAutoLead = (r.outcome === "auto" || r.asked_after_skip) && Boolean(r.auto_reason)
  if (hasAutoLead) {
    const secondLine = r.why && r.why !== r.auto_reason ? r.why : r.error
    return h(
      "div",
      { class: "ap-why-stack" },
      h(
        "div",
        { class: "ap-why-lead" },
        h("span", { class: "ap-why-primary" }, r.auto_reason!),
        r.auto_code ? h("code", { class: "ap-code mono", title: r.auto_reason ?? r.auto_code }, r.auto_code) : null,
      ),
      secondLine ? h("span", { class: "ap-why-sub dim" }, secondLine) : null,
    )
  }
  const primary = r.why ?? r.error
  return h(
    "div",
    { class: "ap-why-stack" },
    h(
      "div",
      { class: "ap-why-lead" },
      primary ? h("span", { class: "ap-why-primary" }, primary) : h("span", { class: "dim" }, "No reason recorded"),
      r.auto_code ? h("code", { class: "ap-code mono", title: r.auto_reason ?? r.auto_code }, r.auto_code) : null,
    ),
  )
}

function formatJev(r: ApprovalRow): HTMLElement | null {
  if (r.jev_p === null && !r.jev_factors) return null
  const parts: string[] = []
  if (r.jev_p !== null) parts.push(`risk p = ${r.jev_p.toFixed(2)}`)
  if (r.jev_complete !== null) parts.push(`complete = ${r.jev_complete.toFixed(2)}`)
  const factorList = r.jev_factors
    ? Object.entries(r.jev_factors)
        .filter(([k]) => k !== "complete")
        .map(([k, v]) => `${k.replace(/_/g, " ")} ${v.toFixed(2)}`)
    : []
  return h(
    "span",
    { class: "mono" },
    parts.join(" · "),
    factorList.length ? h("span", { class: "dim block" }, factorList.join(" · ")) : null,
  )
}

function renderDetail(r: ApprovalRow): HTMLElement {
  const pairs: [string, ReturnType<typeof h> | string][] = []
  if (r.outcome === "auto" && (r.auto_reason || r.auto_code)) {
    pairs.push([
      "Auto proof",
      h("span", null, r.auto_reason ?? "", r.auto_code ? h("code", { class: "ap-code mono" }, r.auto_code) : null),
    ])
  } else if (r.asked_after_skip || r.auto_code) {
    pairs.push([
      "Auto skipped",
      h(
        "span",
        null,
        r.auto_reason ?? "Asked you",
        r.auto_code ? h("code", { class: "ap-code mono" }, r.auto_code) : null,
      ),
    ])
  }
  if (r.why) pairs.push(["Agent why", r.why])
  const jev = formatJev(r)
  if (jev) pairs.push(["Jev", jev])
  if (r.error) pairs.push(["Error", h("span", { class: "ap-err mono" }, r.error)])
  if (r.channel) pairs.push(["Channel", h("span", { class: "mono" }, r.channel)])
  if (r.repo) pairs.push(["Repo", h("span", { class: "mono" }, r.repo + (r.branch ? ` (${r.branch})` : ""))])
  const ids = [
    `seq ${r.seq}`,
    r.grant_seq !== null && r.grant_seq !== r.seq ? `grant ${r.grant_seq}` : null,
    r.token_id ? `token ${r.token_id}` : null,
    r.offer_id ? `offer ${r.offer_id}` : null,
    r.request_id ? `request ${r.request_id}` : null,
  ].filter(Boolean)
  pairs.push(["Ledger IDs", h("span", { class: "mono dim" }, ids.join(" · "))])
  pairs.push(["Recorded", h("span", { class: "mono dim" }, new Date(r.time).toLocaleString())])

  const linkRow = h(
    "div",
    { class: "ap-links" },
    ...r.links.map((l) =>
      h("a", { class: "btn btn-quiet", href: l.url, target: "_blank", rel: "noopener noreferrer" }, l.label),
    ),
    r.session_id
      ? h("a", { class: "btn btn-quiet", href: hashFor("journal", null, { session: r.session_id }) }, "Session journal")
      : null,
  )

  return h(
    "tr",
    { class: "detail" },
    h(
      "td",
      { colspan: "5" },
      h(
        "div",
        { class: "detail-box ap-detail" },
        r.command ? h("div", null, h("h3", null, "Command"), h("pre", { class: "review mono" }, r.command)) : null,
        kv(pairs),
        r.links.length || r.session_id ? linkRow : null,
      ),
    ),
  )
}

function matchesFilter(r: ApprovalRow, f: ApprovalsUi["filters"]): boolean {
  if (f.outcome && r.outcome !== f.outcome) return false
  if (f.kind && r.kind !== f.kind) return false
  if (f.skippedOnly && !r.asked_after_skip) return false
  if (f.q) {
    const q = f.q.trim().toLowerCase()
    if (q) {
      const hay = [
        r.summary,
        r.command,
        r.why,
        r.auto_reason,
        r.auto_code,
        r.repo,
        r.branch,
        r.session_slug,
        r.session_id,
        r.error,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
      if (!hay.includes(q)) return false
    }
  }
  return true
}

export function renderApprovals(ctx: Ctx): HTMLElement {
  const st = ctx.ui.approvals
  const body = h("div", { class: "ap-body" })

  const load = async (force = false) => {
    if (!force && st.loadedWindow === st.window && st.page && !st.error) return
    const mySerial = ++fetchSerial
    const win = WINDOWS.find((w) => w.id === st.window) ?? WINDOWS[1]
    st.loading = true
    st.error = null
    activePaint?.()
    try {
      const since = ctx.now - win.ms
      const page = await fetchApprovals<ApprovalsPage>(since, LIMIT)
      if (mySerial !== fetchSerial) return
      st.page = page
      st.loadedWindow = st.window
      st.topSeq = ctx.snap.seq
    } catch (e) {
      if (mySerial !== fetchSerial) return
      st.error = (e as Error).message
    }
    st.loading = false
    activePaint?.()
  }

  ctx.ui.pulse = (snap) => {
    if (snap.seq > st.topSeq && !st.loading && st.loadedWindow === st.window) {
      st.topSeq = snap.seq
      void load(true)
    }
  }

  const winSeg = h(
    "span",
    { class: "theme-seg ap-win-seg", role: "group", "aria-label": "Time window" },
    WINDOWS.map((w) =>
      h(
        "button",
        {
          type: "button",
          class: "icon-btn",
          "aria-pressed": String(st.window === w.id),
          onClick: () => {
            if (st.window === w.id) return
            st.window = w.id
            st.loadedWindow = ""
            ctx.rerender()
          },
        },
        w.label,
      ),
    ),
  )

  function paint() {
    clear(body)

    if (st.error) {
      body.append(
        h(
          "div",
          { class: "banner banner-error ap-err-banner", role: "alert" },
          h("span", null, `Approvals could not be loaded: ${st.error}`),
          btn("Retry", { tone: "quiet", onClick: () => void load(true) }),
        ),
      )
    }

    if (st.loading && !st.page) {
      body.append(skeleton(6))
      return
    }

    const page = st.page
    if (!page) return

    const c = page.counts
    const winLabel = WINDOWS.find((w) => w.id === st.window)?.label ?? st.window

    // 1. Summary strip + day-by-day stacked bar inside one plate (no nested cards).
    const summaryPlate = h(
      "section",
      {
        class: `plate ap-summary${st.loading ? " is-loading" : ""}`,
        "aria-label": `Approval totals for the last ${winLabel}`,
      },
      h(
        "div",
        { class: "ap-stats" },
        h(
          "div",
          { class: `ap-stat${c.approved === 0 ? " stat-zero" : ""}` },
          h("span", { class: "ap-stat-l" }, "You approved"),
          h("span", { class: "stat-n mono" }, String(c.approved)),
          h("span", { class: "ap-stat-sub dim" }, c.failed > 0 ? `+ ${c.failed} failed after tap` : "tapped yes"),
        ),
        h(
          "div",
          { class: `ap-stat${c.declined === 0 ? " stat-zero" : " stat-red"}` },
          h("span", { class: "ap-stat-l" }, "You declined"),
          h("span", { class: "stat-n mono" }, String(c.declined)),
          h("span", { class: "ap-stat-sub dim" }, "stopped before running"),
        ),
        h(
          "div",
          { class: `ap-stat${c.auto === 0 ? " stat-zero" : " ap-stat-green"}` },
          h("span", { class: "ap-stat-l" }, "Ran with no tap"),
          h("span", { class: "stat-n mono" }, String(c.auto)),
          h("span", { class: "ap-stat-sub dim mono" }, `${c.taps_saved} tap${c.taps_saved === 1 ? "" : "s"} saved`),
        ),
        h(
          "div",
          { class: `ap-stat${c.asked_after_skip === 0 ? " stat-zero" : ""}` },
          h("span", { class: "ap-stat-l" }, "Asked after auto skipped"),
          h("span", { class: "stat-n mono" }, String(c.asked_after_skip)),
          h("span", { class: "ap-stat-sub dim" }, "safety gate fell back to you"),
        ),
      ),
      renderChart(page.days, winLabel),
    )
    body.append(summaryPlate)

    // 2. Filters bar.
    const hasFilter = Boolean(st.filters.outcome || st.filters.kind || st.filters.q.trim() || st.filters.skippedOnly)

    const searchInput = h("input", {
      id: "ap-q",
      class: "field",
      type: "search",
      placeholder: "command, repo, why, or reason code",
      autocomplete: "off",
      onInput: (e: Event) => {
        st.filters.q = (e.target as HTMLInputElement).value
        paintList()
      },
    })
    searchInput.value = st.filters.q

    const kindSelect = h(
      "select",
      {
        id: "ap-kind",
        class: "field",
        onChange: (e: Event) => {
          st.filters.kind = (e.target as HTMLSelectElement).value
          paint()
        },
      },
      KINDS.map(([v, label]) => h("option", { value: v, selected: v === st.filters.kind }, label)),
    )
    kindSelect.value = st.filters.kind

    const matchCount = h("span", { class: "ap-match mono dim" })

    const filtersBar = h(
      "form",
      {
        class: "filters ap-filters",
        role: "search",
        "aria-label": "Filter approvals",
        onSubmit: (e: Event) => e.preventDefault(),
      },
      h(
        "div",
        { class: "ap-chip-group", role: "group", "aria-label": "Outcome filter" },
        OUTCOMES.map((o) =>
          h(
            "button",
            {
              type: "button",
              class: "fchip",
              "aria-pressed": String(st.filters.outcome === o.id),
              onClick: () => {
                st.filters.outcome = o.id
                paint()
              },
            },
            o.label,
          ),
        ),
        h(
          "button",
          {
            type: "button",
            class: "fchip",
            "aria-pressed": String(st.filters.skippedOnly),
            title: "Show only asks caused by auto-approval being skipped",
            onClick: () => {
              st.filters.skippedOnly = !st.filters.skippedOnly
              paint()
            },
          },
          "After auto skip",
        ),
      ),
      h("label", { class: "filter", for: "ap-kind" }, h("span", null, "Kind"), kindSelect),
      h("label", { class: "filter ap-search", for: "ap-q" }, h("span", null, "Search"), searchInput),
      hasFilter
        ? btn("Clear", {
            tone: "quiet",
            onClick: () => {
              st.filters = { outcome: "", kind: "", q: "", skippedOnly: false }
              paint()
            },
          })
        : null,
      matchCount,
    )

    const listSlot = h("div", { class: "ap-list-slot" })
    body.append(filtersBar, listSlot)

    function paintList() {
      clear(listSlot)
      const rows = page!.rows.filter((r) => matchesFilter(r, st.filters))
      matchCount.textContent = page!.truncated
        ? `${rows.length} of ${page!.rows.length} shown (${page!.total} total)`
        : `${rows.length} of ${page!.rows.length} decision${page!.rows.length === 1 ? "" : "s"}`

      if (page!.rows.length === 0) {
        listSlot.append(
          empty(
            `No approval decisions in the last ${winLabel}.`,
            "Approvals, declines, and auto-approved merges, deploys, and cleanups appear here as the harness records them. Try a wider window.",
          ),
        )
        return
      }

      if (rows.length === 0) {
        listSlot.append(
          h(
            "div",
            { class: "empty" },
            h("p", { class: "empty-title" }, "No decisions match these filters."),
            h(
              "p",
              { class: "empty-why" },
              "Clear one of the filters or search terms to see all decisions in this window.",
            ),
            btn("Clear filters", {
              onClick: () => {
                st.filters = { outcome: "", kind: "", q: "", skippedOnly: false }
                paint()
              },
            }),
          ),
        )
        return
      }

      const groups: { day: string; rows: ApprovalRow[] }[] = []
      for (const r of rows) {
        const dk = dayKeyOf(r.time)
        const last = groups[groups.length - 1]
        if (last && last.day === dk) last.rows.push(r)
        else groups.push({ day: dk, rows: [r] })
      }

      const tbodyRows: HTMLElement[] = []
      for (const g of groups) {
        const dayAuto = g.rows.filter((x) => x.outcome === "auto").length
        const dayApp = g.rows.filter((x) => x.outcome === "approved").length
        const dayDec = g.rows.filter((x) => x.outcome === "declined").length
        const dayFail = g.rows.filter((x) => x.outcome === "failed").length
        const metaParts = [
          dayApp ? `${dayApp} approved` : null,
          dayAuto ? `${dayAuto} auto` : null,
          dayDec ? `${dayDec} declined` : null,
          dayFail ? `${dayFail} failed` : null,
        ].filter(Boolean)

        tbodyRows.push(
          h(
            "tr",
            { class: "ap-day" },
            h(
              "th",
              { colspan: "5", scope: "colgroup" },
              h("span", { class: "ap-day-label" }, formatDayHeading(g.day, ctx.now)),
              h("span", { class: "ap-day-meta mono dim" }, metaParts.join(" · ")),
            ),
          ),
        )

        for (const r of g.rows) {
          const key = `ap:${r.id}`
          const open = ctx.ui.expanded.has(key)
          const om = OUTCOME_META[r.outcome]

          const toggleRow = () => {
            if (ctx.ui.expanded.has(key)) ctx.ui.expanded.delete(key)
            else ctx.ui.expanded.add(key)
            paintList()
          }

          const tr = h(
            "tr",
            {
              class: `ap-row${open ? " is-open" : ""}`,
              tabindex: "0",
              role: "button",
              "aria-expanded": String(open),
              "aria-label": `${om.label}: ${r.summary}`,
              onClick: (e: MouseEvent) => {
                if ((e.target as HTMLElement).closest("a")) return
                toggleRow()
              },
              onKeydown: (e: KeyboardEvent) => {
                if ((e.target as HTMLElement).closest("a")) return
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault()
                  toggleRow()
                }
              },
            },
            td(
              "",
              "ap-col-time mono dim",
              h(
                "time",
                { datetime: new Date(r.time).toISOString(), title: new Date(r.time).toLocaleString() },
                clock(r.time),
              ),
            ),
            td(
              "",
              "ap-col-outcome",
              h(
                "div",
                { class: "ap-outcome-cell" },
                chip(om.tone, om.label),
                r.asked_after_skip
                  ? h(
                      "span",
                      { class: "ap-skip-tag mono dim", title: r.auto_reason ?? "Auto-approval skipped" },
                      "after skip",
                    )
                  : null,
                h("span", { class: "ap-kind-mobile mono dim" }, KIND_LABEL[r.kind]),
              ),
            ),
            td(
              "",
              "ap-col-what",
              h(
                "div",
                { class: "ap-what-cell" },
                h("span", { class: `ap-chev${open ? " is-open" : ""}`, "aria-hidden": "true" }, icon("chevron", 14)),
                h(
                  "div",
                  { class: "ap-what-text" },
                  h("span", { class: "strong" }, r.summary),
                  h("span", { class: "ap-kind mono dim" }, KIND_LABEL[r.kind]),
                ),
              ),
            ),
            td("", "ap-col-why", renderWhyCell(r)),
            td("", "ap-col-sess", sessionLink(ctx, r.session_slug, r.session_id)),
          )
          tbodyRows.push(tr)
          if (open) tbodyRows.push(renderDetail(r))
        }
      }

      listSlot.append(
        h(
          "table",
          { class: "grid ap-table" },
          h("caption", { class: "sr" }, `Approval decisions over the last ${winLabel}, newest first`),
          h(
            "thead",
            null,
            h(
              "tr",
              null,
              h("th", { scope: "col" }, "Time"),
              h("th", { scope: "col" }, "Outcome"),
              h("th", { scope: "col" }, "What"),
              h("th", { scope: "col" }, "Why"),
              h("th", { scope: "col" }, "Session"),
            ),
          ),
          h("tbody", null, tbodyRows),
        ),
      )
    }

    paintList()
  }

  activePaint = paint
  paint()
  if (st.loadedWindow !== st.window && !st.loading) void load(false)

  return h("section", { class: "view ap-view" }, viewHeader(ctx, "approvals", winSeg), body)
}
