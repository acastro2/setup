// The dashboard (Strata): the home route. A repo rail with scores, the SLO tiles, thin bars, the proof loop drawn live,
// and the violations list. Everything comes from `snap.dash2`, which the server computes once per snapshot.
// The page is built once. Each snapshot patches a host only when its data changed (put), so scroll and focus survive.
import { h, timeEl } from "../dom.ts"
import type {
  Ctx,
  Dash2,
  Dash2Bar,
  Dash2Cat,
  Dash2Edge,
  Dash2Item,
  Dash2Kpi,
  Dash2Node,
  Dash2Scope,
  Dash2Stage,
  Dash2Tone,
} from "../ctx.ts"
import { hashFor } from "../ctx.ts"
import { chip, grantUntil, signals, type Tone } from "../parts.ts"

// ---------------------------------------------------------------- patching

const sigs = new WeakMap<HTMLElement, string>()

/** Rebuild a host's children only when its data changed. Keeps scroll position and the focused item. */
function put(host: HTMLElement, sig: string, build: () => Array<Node | null | false>): void {
  if (sigs.get(host) === sig) return
  sigs.set(host, sig)
  const top = host.scrollTop
  const active = document.activeElement as HTMLElement | SVGElement | null
  const key = active && host.contains(active) ? ((active as HTMLElement).dataset.k ?? null) : null
  host.replaceChildren(...build().filter((n): n is Node => !!n))
  host.scrollTop = top
  if (key) host.querySelector<HTMLElement>(`[data-k="${CSS.escape(key)}"]`)?.focus({ preventScroll: true })
}

const NS = "http://www.w3.org/2000/svg"
type SvgKid = Node | string | null | false
function s(
  tag: string,
  props: Record<string, string | number | null | undefined> | null,
  ...kids: SvgKid[]
): SVGElement {
  const el = document.createElementNS(NS, tag)
  for (const [k, v] of Object.entries(props ?? {})) if (v !== null && v !== undefined) el.setAttribute(k, String(v))
  for (const k of kids) if (k !== null && k !== false) el.append(typeof k === "string" ? document.createTextNode(k) : k)
  return el
}

const dim = (text: string): HTMLElement => h("span", { class: "dim" }, text)
const cut = (t: string, n: number): string => (t.length > n ? `${t.slice(0, n - 1)}\u2026` : t)

// ---------------------------------------------------------------- local state (not in the URL, except the repo)

type SevFilter = "all" | "error" | "warn"
const view = { node: null as Dash2Stage | null, cat: "all" as Dash2Cat | "all", sev: "all" as SevFilter }
let lastCtx: Ctx | null = null
let lastWide: boolean | null = null

const isWide = (): boolean => window.innerWidth >= 2000

function repaint(): void {
  if (lastCtx) paint(lastCtx)
}

// ---------------------------------------------------------------- the frame

const head = h("header", { class: "st-head" })
const repoBody = h("nav", { class: "st-repos", "aria-label": "Repos" })
const repoPanel = h(
  "section",
  { class: "panel st-repopanel", "aria-labelledby": "st-repos-h" },
  h(
    "header",
    { class: "ph" },
    h("h2", { class: "ph-title", id: "st-repos-h" }, "Repos"),
    h("span", { class: "ph-meta dim" }, "last 24 h"),
  ),
  repoBody,
)
const kpiBody = h("div", { class: "st-kpis", role: "list" })
const barBudget = h("div", { class: "pb st-bars" })
const graphMeta = h("span", { class: "ph-meta" })
const graphBody = h("div", { class: "st-graph" })
const needsMeta = h("span", { class: "ph-meta" })
const needsBody = h("div", { class: "st-needs" })
const violMeta = h("span", { class: "ph-meta" })
const violTools = h("div", { class: "st-tools" })
const violBody = h("div", { class: "st-viol", tabindex: "0", role: "region", "aria-label": "Violations" })

const plate = (cls: string, id: string, title: string, meta: HTMLElement | null, ...body: HTMLElement[]) =>
  h(
    "section",
    { class: `panel ${cls}`, "aria-labelledby": id },
    h("header", { class: "ph" }, h("h2", { class: "ph-title", id }, title), meta),
    ...body,
  )

const root = h(
  "div",
  { class: "view strata" },
  h("h1", { class: "sr", id: "view-h" }, "Dashboard"),
  head,
  repoPanel,
  h(
    "div",
    { class: "st-center" },
    kpiBody,
    h("div", { class: "st-bar-row" }, plate("st-p-budget", "st-budget-h", "Rule budget use", null, barBudget)),
    plate("st-p-graph", "st-graph-h", "Proof loop", graphMeta, graphBody),
    plate("st-p-needs", "st-needs-h", "Needs you", needsMeta, needsBody),
  ),
  plate("st-p-viol", "st-viol-h", "Violations", violMeta, violTools, violBody),
)

// ---------------------------------------------------------------- helpers

const STATE_TONE: Record<Dash2Kpi["state"], Tone> = { pass: "green", blocked: "red", unknown: "neutral" }
const STATE_WORD: Record<Dash2Kpi["state"], string> = { pass: "PASS", blocked: "BLOCKED", unknown: "NO DATA" }
const STATUS_TONE: Record<Dash2Scope["status"], Tone> = { PASS: "green", WARN: "neutral", BLOCKED: "red" }
const TONE_CLASS = (t: Dash2Tone | "idle"): string => (t === "neutral" ? "idle" : t)

const repoHash = (key: string): string => (key === "*" ? "#/" : `#/?repo=${encodeURIComponent(key)}`)

function pickScope(d: Dash2, repo: string | undefined): string {
  return repo && d.scopes[repo] ? repo : "*"
}

// ---------------------------------------------------------------- header

function paintHead(ctx: Ctx, d: Dash2, key: string): void {
  const live = ctx.snap.views.sessions.filter((x) => x.state !== "ended").length
  const need = signals(ctx).length
  const int = d.scopes["*"].kpis.find((k) => k.id === "INT")
  const repoLabel = key === "*" ? "All repos" : key
  put(
    head,
    JSON.stringify([ctx.snap.harness.on, live, need, int?.state, repoLabel, ctx.snap.seq, ctx.snap.host]),
    () => [
      h(
        "div",
        { class: "st-title" },
        h("span", { class: "st-name" }, repoLabel),
        h("span", { class: "dim" }, `${ctx.snap.host} \u00b7 seq ${ctx.snap.seq}`),
      ),
      h(
        "div",
        { class: "st-chips" },
        chip(ctx.snap.harness.on ? "green" : "red", ctx.snap.harness.on ? "harness on" : "harness off"),
        chip("neutral", `${live} live ${live === 1 ? "session" : "sessions"}`),
        need
          ? h(
              "a",
              { class: "chip chip-amber st-chip-link", href: hashFor("inbox") },
              `${need} need${need === 1 ? "s" : ""} you`,
            )
          : chip("neutral", "nothing needs you"),
        int ? chip(STATE_TONE[int.state], `ledger ${int.value}`) : null,
        chip("neutral", `window ${Math.round(d.window_ms / 3_600_000)} h`),
      ),
    ],
  )
}

// ---------------------------------------------------------------- repo rail

function paintRepos(d: Dash2, key: string): void {
  const rows: { key: string; label: string }[] = [
    { key: "*", label: "All repos" },
    ...d.repos.map((r) => ({ key: r.key, label: r.label })),
  ]
  put(
    repoBody,
    JSON.stringify([rows.map((r) => [r.key, d.scopes[r.key].score, d.scopes[r.key].status]), key, d.formula]),
    () =>
      rows.map((r) => {
        const sc = d.scopes[r.key]
        const cur = r.key === key
        return h(
          "a",
          {
            class: `st-repo st-${sc.status.toLowerCase()}${cur ? " is-current" : ""}`,
            href: repoHash(r.key),
            "aria-current": cur ? "page" : null,
            "data-k": `repo:${r.key}`,
            title: `${r.label}: score ${sc.score}. ${d.formula}`,
          },
          h("span", { class: "st-repo-name" }, r.label),
          h("span", { class: "st-repo-score mono" }, String(sc.score)),
          h(
            "span",
            { class: "st-repo-bar", "aria-hidden": "true" },
            h("span", { class: "st-repo-fill", style: `width:${sc.score}%` }),
          ),
          h("span", { class: "st-repo-meta" }, chip(STATUS_TONE[sc.status], sc.status)),
          h(
            "span",
            { class: "st-repo-counts dim" },
            `${sc.deny} deny \u00b7 ${sc.sendback} send-back \u00b7 ${sc.red} red \u00b7 ${sc.conflicts} conflict`,
          ),
        )
      }),
  )
}

// ---------------------------------------------------------------- SLO tiles

function paintKpis(d: Dash2, scope: Dash2Scope, key: string): void {
  put(kpiBody, JSON.stringify([scope.kpis, key === "*"]), () =>
    scope.kpis.map((k) =>
      h(
        "div",
        { class: `st-kpi st-kpi-${k.state}`, role: "listitem", title: k.detail },
        h(
          "div",
          { class: "st-kpi-top" },
          h("span", { class: "st-kpi-id mono" }, k.id),
          chip(STATE_TONE[k.state], STATE_WORD[k.state]),
        ),
        h("div", { class: "st-kpi-label" }, k.label),
        h("div", { class: "st-kpi-val" }, k.value),
        h(
          "div",
          { class: "st-kpi-sub" },
          h("span", { class: "dim" }, `target ${k.target}`),
          key !== "*" && !k.scoped ? h("span", { class: "dim" }, "all repos") : null,
        ),
        h("div", { class: "st-kpi-detail dim" }, k.detail),
      ),
    ),
  )
}

// ---------------------------------------------------------------- bars

function bar(b: Dash2Bar): HTMLElement {
  const pct = b.max > 0 ? Math.max(0, Math.min(100, (b.value / b.max) * 100)) : 0
  return h(
    "div",
    { class: "st-bar", title: b.note },
    h(
      "div",
      { class: "st-bar-top" },
      h("span", { class: "st-bar-label mono" }, b.label),
      h(
        "span",
        { class: "st-bar-val mono" },
        b.shown ?? (Number.isInteger(b.value) ? String(b.value) : b.value.toFixed(1)),
      ),
    ),
    h(
      "div",
      { class: "st-bar-track", role: "img", "aria-label": `${b.label}: ${b.value} of ${b.max}. ${b.note}` },
      h("span", { class: `st-bar-fill st-tone-${b.tone}`, style: `width:${pct}%` }),
    ),
    h("div", { class: "st-bar-note dim" }, b.note),
  )
}

function paintBars(scope: Dash2Scope, key: string): void {
  put(barBudget, JSON.stringify([scope.budget, key]), () =>
    scope.budget.length
      ? scope.budget.map(bar)
      : [h("p", { class: "pb-empty dim" }, "No rule denied or sent anything back in the last 24 h.")],
  )
}

// ---------------------------------------------------------------- the proof loop

interface Geo {
  w: number
  h: number
  nw: number
  nh: number
  cols: number
  gx: number
  gy: number
}

const WIDE: Geo = { w: 1100, h: 330, nw: 176, nh: 92, cols: 5, gx: 55, gy: 82 }
const NARROW: Geo = { w: 540, h: 540, nw: 230, nh: 72, cols: 2, gx: 80, gy: 28 }

function place(g: Geo, i: number): { x: number; y: number } {
  const row = Math.floor(i / g.cols)
  const c = i % g.cols
  const col = row % 2 === 0 ? c : g.cols - 1 - c // the loop snakes: it reads left to right, then back
  return { x: 10 + col * (g.nw + g.gx), y: 10 + row * (g.nh + g.gy) }
}

function nodeEl(g: Geo, wide: boolean, n: Dash2Node, i: number): SVGElement {
  const { x, y } = place(g, i)
  const on = view.node === n.id
  const el = s(
    "g",
    {
      class: `gn gn-${TONE_CLASS(n.tone)}${on ? " is-on" : ""}`,
      tabindex: 0,
      role: "button",
      "aria-pressed": String(on),
      "aria-label": `${n.label}: ${n.count}. ${n.sub}. Press to list its items.`,
      "data-k": `node:${n.id}`,
    },
    s("title", null, `${n.label}: ${n.count}. ${n.sub}`),
    s("rect", { class: "gn-box", x, y, width: g.nw, height: g.nh, rx: 2 }),
    s("rect", { class: "gn-edge", x, y, width: 4, height: g.nh }),
    s("text", { class: "gn-label", x: x + 16, y: y + 24 }, n.label),
    wide
      ? s("text", { class: "gn-count", x: x + 16, y: y + 58 }, String(n.count))
      : s("text", { class: "gn-count", x: x + g.nw - 14, y: y + 30, "text-anchor": "end" }, String(n.count)),
    s("text", { class: "gn-sub", x: x + 16, y: y + g.nh - 10 }, cut(n.sub, wide ? 26 : 34)),
  )
  const pick = (): void => {
    view.node = view.node === n.id ? null : n.id
    repaint()
  }
  el.addEventListener("click", pick)
  el.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter" || (e as KeyboardEvent).key === " ") {
      e.preventDefault()
      pick()
    }
  })
  return el
}

function edgeEl(g: Geo, from: number, e: Dash2Edge | undefined): SVGElement[] {
  const a = place(g, from)
  const b = place(g, from + 1)
  const tone = e?.tone ?? "idle"
  const cls = `ge ge-${TONE_CLASS(tone)}`
  let x1: number,
    y1: number,
    x2: number,
    y2: number,
    lx: number,
    ly: number,
    anchor = "middle"
  if (a.y === b.y) {
    const right = b.x > a.x
    x1 = right ? a.x + g.nw : a.x
    x2 = right ? b.x : b.x + g.nw
    y1 = y2 = a.y + g.nh / 2
    lx = (x1 + x2) / 2
    ly = y1 - 8
  } else {
    x1 = x2 = a.x + g.nw / 2
    y1 = a.y + g.nh
    y2 = b.y
    lx = x1 + 10
    ly = (y1 + y2) / 2 + 4
    anchor = "start"
  }
  const n = e ? (e.stopped > 0 ? e.stopped : e.waiting > 0 ? e.waiting : e.passed) : 0
  const word = e ? (e.stopped > 0 ? "stopped" : e.waiting > 0 ? "waiting" : "passed") : ""
  return [
    s(
      "line",
      {
        class: cls,
        x1,
        y1,
        x2: x2 - (x2 > x1 ? 2 : x2 < x1 ? -2 : 0),
        y2: y2 - (y2 > y1 ? 2 : 0),
        "marker-end": `url(#ga-${TONE_CLASS(tone)})`,
      },
      s("title", null, e ? `passed ${e.passed}, stopped ${e.stopped}, waiting ${e.waiting}` : "no data"),
    ),
    n > 0
      ? s(
          "text",
          { class: `ge-n ge-n-${TONE_CLASS(tone)}`, x: lx, y: ly, "text-anchor": anchor },
          String(n),
          s("title", null, word),
        )
      : null,
  ].filter((x): x is SVGElement => x !== null)
}

const fixedLayout = (): boolean => window.matchMedia("(min-width: 2000px) and (min-height: 860px)").matches
let fitTries = 0

/** In the no-scroll layout the panel has a fixed height: spread the node rows over it, so no dead band is left. */
function fitted(base: Geo): Geo {
  if (!fixedLayout()) return base
  const cw = graphBody.clientWidth - 24
  const ch = graphBody.clientHeight - 18
  if (cw <= 0 || ch <= 0) {
    if (fitTries++ < 5) requestAnimationFrame(repaint) // not laid out yet
    return base
  }
  fitTries = 0
  const rows = Math.ceil(10 / base.cols)
  const want = (base.w * ch) / cw // the viewBox height that has the panel's aspect
  const extra = want - 20 - rows * base.nh - (rows - 1) * base.gy
  const nh = base.nh + Math.max(0, Math.min((extra * 0.4) / rows, 40))
  const gy = Math.max(30, Math.min(170, (want - 20 - rows * nh) / (rows - 1)))
  return { ...base, nh, gy, h: Math.round(20 + rows * nh + (rows - 1) * gy) }
}

function paintGraph(scope: Dash2Scope): void {
  const wide = isWide()
  const g = wide ? fitted(WIDE) : NARROW
  const stopped = scope.edges.reduce((t, e) => t + e.stopped, 0)
  const waiting = scope.edges.reduce((t, e) => t + e.waiting, 0)
  put(graphMeta, JSON.stringify([stopped, waiting]), () => [
    h("span", { class: "st-key" }, h("i", { class: "st-sw st-sw-green" }), "passed"),
    h("span", { class: "st-key" }, h("i", { class: "st-sw st-sw-red" }), `stopped ${stopped}`),
    h("span", { class: "st-key" }, h("i", { class: "st-sw st-sw-amber" }), `waiting ${waiting}`),
  ])
  put(graphBody, JSON.stringify([scope.nodes, scope.edges, view.node, wide, g.h, g.nh]), () => {
    const markers = (["green", "red", "amber", "idle"] as const).map((t) =>
      s(
        "marker",
        {
          id: `ga-${t}`,
          viewBox: "0 0 10 10",
          refX: 9,
          refY: 5,
          markerWidth: 7,
          markerHeight: 7,
          orient: "auto-start-reverse",
        },
        s("path", { class: `gm gm-${t}`, d: "M0 0L10 5L0 10z" }),
      ),
    )
    const edges = scope.nodes.slice(0, -1).flatMap((n, i) =>
      edgeEl(
        g,
        i,
        scope.edges.find((e) => e.from === n.id),
      ),
    )
    const nodes = scope.nodes.map((n, i) => nodeEl(g, wide, n, i))
    const svg = s(
      "svg",
      {
        class: "st-svg",
        viewBox: `0 0 ${g.w} ${g.h}`,
        preserveAspectRatio: "xMidYMid meet",
        role: "group",
        "aria-label": "The proof loop, from contract to pinned hooks live",
      },
      s("defs", null, ...markers),
      ...edges,
      ...nodes,
    )
    return [svg]
  })
}

// ---------------------------------------------------------------- needs you

function paintNeeds(ctx: Ctx): void {
  const list = signals(ctx)
  const questions = new Map(ctx.snap.views.inbox.map((q) => [String(q.seq), q]))
  const ready = ctx.snap.pr_watches.filter(
    (w) =>
      w.state?.toUpperCase() === "OPEN" && w.review === "APPROVED" && !w.failed.length && w.pr !== null && w.session_id,
  )
  const grantedUntil = (w: (typeof ready)[number]) => grantUntil(`merge:${w.pr}:${w.session_id}`, w.granted)
  const total = list.length + ready.filter((w) => grantedUntil(w) === null).length
  put(needsMeta, String(total), () => [total ? chip("amber", String(total)) : h("span", { class: "dim" }, "none")])
  put(
    needsBody,
    JSON.stringify([
      list,
      ready.map((w) => [
        w.id,
        w.pr,
        w.session_id,
        ctx.ui.pending.has(`merge:${w.pr}:${w.session_id}`),
        grantedUntil(w) === null ? null : Math.ceil(((grantedUntil(w) as number) - ctx.now) / 60_000),
      ]),
    ]),
    () => {
      const merges = ready.map((w) =>
        h(
          "div",
          { class: "need-merge" },
          h("span", { class: "need-head" }, chip("green", "ready to merge")),
          h(
            "span",
            { class: "need-text" },
            `${w.target} is approved and its checks pass. An agent lands it with approve_command.`,
          ),
        ),
      )
      if (!list.length && !merges.length) return [h("p", { class: "pb-empty dim" }, "Nothing needs you.")]
      return [
        ...list.map((x) => {
          const q = x.view === "inbox" && x.id ? questions.get(x.id) : undefined
          return h(
            "a",
            {
              class: `need need-${x.tone}${q ? " need-q" : ""}`,
              href: hashFor(x.view, x.id),
              "data-k": `${x.view}:${x.id}`,
            },
            h("span", { class: "need-head" }, chip(x.tone, x.what), x.at ? timeEl(x.at, ctx.now) : null),
            h("span", { class: "need-text" }, x.detail),
          )
        }),
        ...merges,
      ]
    },
  )
}

// ---------------------------------------------------------------- violations

const CATS: { id: Dash2Cat | "all"; label: string }[] = [
  { id: "all", label: "All" },
  { id: "guard", label: "guard" },
  { id: "stop", label: "stop" },
  { id: "proof", label: "proof" },
  { id: "process", label: "process" },
  { id: "integrity", label: "integrity" },
]
const SEVS: { id: SevFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "error", label: "Errors" },
  { id: "warn", label: "Warnings" },
]
const SEV_TONE = { error: "red", warn: "neutral", info: "neutral" } as const
const LIMIT = 200

function inScope(key: string, it: Dash2Item): boolean {
  return key === "*" || it.repo === key
}

function filterBtn(label: string, on: boolean, count: number | null, k: string, pick: () => void): HTMLElement {
  return h(
    "button",
    { class: "fchip", type: "button", "aria-pressed": String(on), "data-k": k, onclick: pick },
    label,
    count === null ? null : h("span", { class: "fchip-n" }, ` ${count}`),
  )
}

function paintViolations(ctx: Ctx, d: Dash2, key: string): void {
  const scoped = d.items.filter((it) => inScope(key, it))
  // The list is for violations: a normal event of a node (info) shows only when that node is picked.
  const byNode = view.node
    ? scoped.filter((it) => it.node === view.node)
    : scoped.filter((it) => it.sev !== "info" || it.superseded)
  const catCount = (c: Dash2Cat | "all") => byNode.filter((it) => c === "all" || it.cat === c).length
  const sevOk = (it: Dash2Item) => view.sev === "all" || it.sev === view.sev
  const rows = byNode.filter((it) => (view.cat === "all" || it.cat === view.cat) && sevOk(it))
  const nodeLabel = view.node ? (d.scopes[key].nodes.find((n) => n.id === view.node)?.label ?? view.node) : null

  put(violMeta, JSON.stringify([rows.length, nodeLabel]), () => [
    nodeLabel
      ? h(
          "button",
          {
            class: "fchip",
            type: "button",
            "data-k": "clear-node",
            title: "Show every node again",
            onclick: () => {
              view.node = null
              repaint()
            },
          },
          `node: ${nodeLabel} \u00d7`,
        )
      : null,
    h("span", null, `${rows.length} ${rows.length === 1 ? "item" : "items"}`),
  ])
  put(
    violTools,
    JSON.stringify([
      view.cat,
      view.sev,
      CATS.map((c) => catCount(c.id)),
      byNode.filter((it) => it.cat === view.cat || view.cat === "all").length,
    ]),
    () => [
      h(
        "div",
        { class: "st-tool-row", role: "group", "aria-label": "Category" },
        CATS.map((c) =>
          filterBtn(c.label, view.cat === c.id, catCount(c.id), `cat:${c.id}`, () => {
            view.cat = c.id
            repaint()
          }),
        ),
      ),
      h(
        "div",
        { class: "st-tool-row", role: "group", "aria-label": "Severity" },
        SEVS.map((v) =>
          filterBtn(
            v.label,
            view.sev === v.id,
            byNode.filter((it) => (view.cat === "all" || it.cat === view.cat) && (v.id === "all" || it.sev === v.id))
              .length,
            `sev:${v.id}`,
            () => {
              view.sev = v.id
              repaint()
            },
          ),
        ),
      ),
    ],
  )
  put(
    violBody,
    JSON.stringify([rows.slice(0, LIMIT).map((it) => it.id), key, view.node, Math.floor(ctx.now / 60_000)]),
    () => {
      if (!rows.length)
        return [
          h(
            "p",
            { class: "pb-empty dim" },
            view.node ? "Nothing in the last 24 h for this node." : "Nothing matches these filters.",
          ),
        ]
      return [
        h(
          "ul",
          { class: "st-vlist" },
          rows.slice(0, LIMIT).map((it) => {
            const body = [
              h(
                "span",
                { class: "st-v-head" },
                h(
                  "span",
                  {
                    class: `st-sev st-sev-${it.sev}`,
                    title: it.superseded ? "A later green bundle replaced this one" : it.sev,
                  },
                  it.superseded ? "superseded" : it.sev,
                ),
                h("span", { class: "chip chip-neutral st-rule mono" }, it.rule),
                it.repo ? h("span", { class: "st-v-repo dim" }, it.repo) : null,
                it.session ? h("span", { class: "st-v-sess dim mono" }, it.session.slice(0, 10)) : null,
                it.time ? timeEl(it.time, ctx.now) : null,
              ),
              h("span", { class: "st-v-text" }, it.text),
              it.excerpt ? h("span", { class: "st-v-ex mono dim" }, it.excerpt) : null,
            ]
            return h(
              "li",
              { class: `st-v st-v-${it.sev}${it.superseded ? " is-superseded" : ""}` },
              it.session
                ? h(
                    "a",
                    {
                      class: "st-v-link",
                      href: hashFor("journal", null, { session: it.session }),
                      title: "Open this session's journal",
                    },
                    body,
                  )
                : h("div", { class: "st-v-link" }, body),
            )
          }),
        ),
      ]
    },
  )
}

// ---------------------------------------------------------------- entry

function paint(ctx: Ctx): void {
  lastCtx = ctx
  const d = ctx.snap.dash2
  const key = pickScope(d, ctx.route.q.repo)
  const scope = d.scopes[key]
  if (view.node && !scope.nodes.some((n) => n.id === view.node)) view.node = null
  paintHead(ctx, d, key)
  paintRepos(d, key)
  paintKpis(d, scope, key)
  paintBars(scope, key)
  paintGraph(scope)
  paintNeeds(ctx)
  paintViolations(ctx, d, key)
}

window.addEventListener("resize", () => {
  lastWide = isWide()
  repaint()
})

/** Patch the dashboard with the snapshot in `ctx` and return the one persistent root. */
export function renderDashboard(ctx: Ctx): HTMLElement {
  lastWide = isWide()
  paint(ctx)
  return root
}
