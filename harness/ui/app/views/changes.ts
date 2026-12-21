import { h, sha, timeEl } from "../dom.ts"
import type { ChangeRow, Ctx } from "../ctx.ts"
import {
  appliedChip,
  btn,
  chip,
  dataTable,
  detailRow,
  empty,
  expandToggle,
  grantChip,
  grantUntil,
  rememberGrant,
  td,
  viewHeader,
  type Tone,
} from "../parts.ts"

const STATUS: Record<ChangeRow["status"], [Tone, string]> = {
  pending: ["amber", "waiting for your tap"],
  applied: ["green", "applied"],
  rolled_back: ["neutral", "rolled back"],
  other: ["neutral", "closed"],
}

/** Run a passkey action; on success show the grant chip at once. The next snapshot confirms it. */
async function tap(
  ctx: Ctx,
  key: string,
  action: string,
  args: Record<string, unknown>,
  done: string,
  chipKey = key,
): Promise<void> {
  if (await ctx.act(key, action, args, done)) {
    rememberGrant(chipKey)
    ctx.rerender()
  }
}

const SUPERSEDED_KEY = "changes:superseded"

function changeRows(ctx: Ctx, rows: ChangeRow[]): HTMLElement[] {
  const body: HTMLElement[] = []
  for (const c of rows) {
    const key = `change:${c.id}`
    const applyKey = `apply:${c.id}`
    const rollKey = `rollback:${c.id}`
    const selected = ctx.route.id === c.id
    const until = c.status === "pending" ? grantUntil(applyKey, c.granted) : null
    const open =
      ctx.ui.expanded.has(key) ||
      selected ||
      (until === null && ctx.snap.attention.some((a) => a.view === "changes" && a.id === c.id))
    const [tone, text] = until !== null ? (["green", "approved"] as [Tone, string]) : STATUS[c.status]
    body.push(
      h(
        "tr",
        {
          class: `${selected ? "selected" : ""}${open ? " is-open" : ""}`,
          "data-selected": selected ? "true" : undefined,
          "aria-current": selected ? "true" : undefined,
        },
        td(
          "Change",
          "c-session",
          expandToggle(
            ctx,
            key,
            sha(c.sha),
            open,
            h("span", { class: "mono strong" }, `${sha(c.sha)} · ${sha(c.digest)}`),
          ),
        ),
        td("Status", null, c.status === "applied" ? appliedChip(sha(c.sha)) : chip(tone, text)),
        td(
          "Asked by",
          null,
          c.session_slug ? h("span", { class: "mono" }, c.session_slug) : h("span", { class: "dim" }, "unknown"),
        ),
        td("Asked", null, timeEl(c.created_at, ctx.now)),
        td(
          "Applied",
          null,
          c.apply?.applied_at ? timeEl(c.apply.applied_at, ctx.now) : h("span", { class: "dim" }, "not applied"),
        ),
        td(
          "",
          "c-act",
          c.status === "pending"
            ? until !== null
              ? grantChip("harness", until, ctx.now)
              : btn("Approve with passkey", {
                  tone: "primary",
                  icon: "key",
                  busy: ctx.ui.pending.has(applyKey),
                  onClick: () =>
                    void tap(
                      ctx,
                      applyKey,
                      "apply",
                      { request_id: c.id, digest: c.digest },
                      "Approved for 30 minutes. The change applies when the session runs `harness_apply`.",
                    ),
                })
            : c.status === "applied"
              ? btn("Roll back with passkey", {
                  icon: "key",
                  busy: ctx.ui.pending.has(rollKey),
                  onClick: () => void ctx.act(rollKey, "rollback", { request_id: c.id }, "Rollback requested."),
                })
              : null,
        ),
      ),
    )
    if (open) {
      body.push(
        detailRow(
          6,
          h("h3", null, "Review the harness rendered"),
          c.review
            ? h("pre", { class: "review mono" }, c.review)
            : h("p", { class: "dim" }, "No review text was journaled for this change."),
          c.apply
            ? h(
                "p",
                { class: "hint mono" },
                `tree ${sha(c.apply.tree_hash, 12)}${c.apply.rolled_back_at ? " · rolled back" : ""}`,
              )
            : null,
        ),
      )
    }
  }
  return body
}

export function renderChanges(ctx: Ctx): HTMLElement {
  const rows = ctx.snap.views.changes
  const live = rows.filter((c) => !c.superseded)
  const old = rows.filter((c) => c.superseded)
  const showOld = ctx.ui.expanded.has(SUPERSEDED_KEY)
  const cols = [
    { label: "Change" },
    { label: "Status" },
    { label: "Asked by" },
    { label: "Asked" },
    { label: "Applied" },
    { label: "Actions", cls: "c-act" },
  ]
  return h(
    "section",
    { class: "view" },
    viewHeader(ctx, "changes"),
    rows.length
      ? live.length
        ? dataTable(cols, changeRows(ctx, live), "Harness changes")
        : empty("Nothing waits for you.", "Every open change is superseded by a newer applied one.")
      : empty(
          "No harness changes.",
          "A change shows here when a session asks to change the harness itself. It waits for your passkey tap.",
        ),
    old.length
      ? h(
          "div",
          { class: "superseded" },
          btn(`Superseded (${old.length})`, {
            tone: "quiet",
            ariaExpanded: showOld,
            onClick: () => ctx.toggle(SUPERSEDED_KEY),
            title: "Open requests that a newer applied change replaced",
          }),
          showOld ? dataTable(cols, changeRows(ctx, old), "Superseded harness changes") : null,
        )
      : null,
  )
}
