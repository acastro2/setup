# The weekly email

Read this at step 10. The email shows the report in a designed template.
`render_email.py` computes every number from the facts: header counts, reply codes, the
merges-per-day bars, the ticket-flow bars, the backlog line, the cleanup note, and the footer.

```
report-<week>.json (words) ─┐
                            ├─> render_email.py ─┬─> <week>.email.html    (--out, Outlook draft --draft)
facts-<week>.json ──────────┘     assets/weekly/ │
                                  email/<template>.html
                                                 └─> <week>.artifact.html (--out-artifact, Copy as email)
```

## The report file

The same content as the markdown report, as JSON, plus the diagram rows.

| Field | Shape | Limit |
| --- | --- | --- |
| `from` | Alex's first name | |
| `preview` | one line the inbox shows under the subject, for example "2 decisions need you: X, Y." | |
| `decisions` | `[{ask, options: [{label, detail?, picked}], why}]` | 5; exactly one `picked` |
| `shipped` | `[{theme, headline, features: [{text, refs: [{ref, url}]}]}]`; replaces `done` in the body | |
| `done` | `[{theme, items: [{text, ref, url}]}]`; old shape, used when `shipped` is absent | 7 items in total |
| `in_flight` | `[{title, lines: ["..."], url?, ref?, diagram?}]`, optional; ongoing work, shown between Shipped and Next; omit or leave empty to hide | 3 items, 1 to 3 lines each |
| `in_flight[].diagram` | `[[cell, ...], ...]`: rows of cells. A cell is `{label, tone}` (`hi`, `plain`, `dashed`) or `{arrow}` | one per big item |
| `next` | `["..."]` | 5 |
| `ideas` | `["..."]`, optional; omit when the week has no ideas | 3 |
| `blocked` | `[{text, waiting_on}]`, `waiting_on` is a first name | |
| `team` | `[{text, ref, url}]`, never a line with `mine: true` | |

A decision with no options gets one option: the recommendation, `picked: true`. Options keep
their A, B order; the picked one is shaded, wherever it sits. Over a limit, the script exits 2
and names the field.

`done` is optional when `shipped` is present. The header done count is the number of shipped
features. An empty `shipped` counts as absent. A missing moves page shows "Moved this week:
not fetched" in the email.

The email is the full report. The script also draws, from the facts and not from the report
file: a stats panel, top-10 repo bars, and a Jira card that shows "Moved this week" (from
`--jira-moved`, see [pm-weekly-team-jira.md](pm-weekly-team-jira.md)), not only resolved. A day with zero merges
draws no bar: a 2 px cell showed as an empty box in Outlook.

## Content rules

- **Features, never PR titles.** A line says what a person can now do, or what changed for
  them. PR refs sit after it as small evidence links. Why: "these PRs don't mean anything, he
  wants to know features/actuals" (Alex, 2026-11-25).
- **In flight is features too.** Never a list of services or settings. Why: Alex rejected
  such lines as "too down in the weeds".
- **Diagrams are table boxes.** Give each big in-flight item one. Sketch it in mermaid first,
  then fill `diagram` with the same boxes and labels. Outlook drops SVG, so the script draws
  tables.
- **Color and marks.** Orange only for In flight; green stays for shipped. Use Unicode
  markers on items that need attention. No icon images: images from a signed-in host break
  for the reader. No decorative figures: an isometric illustration was rejected as "garbage".
- **Screen before anything leaves.** Drop live weaknesses (an exposed secret to rotate, an
  open vulnerability count) and tool plumbing gaps (which local login failed) from anything
  the manager reads. Keep gaps that change how to read the numbers: a truncated search is a
  lower bound.
- **Review.** Render without `--draft` first, then run the `reviewer` skill on the email. Check sections against each other. If a
  bug sits on a part the same report says was removed, mark it "likely moot". Do not hide it.

## Never paste an arbitrary web page into Outlook

Outlook strips CSS classes and SVG. Use only HTML from `render_email.py`.
Render locally first. Follow [exact-action authorization](../SKILL.md#exact-action-authorization)
before opening any draft (`--draft` or `open_draft`), uploading or sharing. Never send
the email, even to Alex.

| Host / workflow | Command flags | What it does |
| --- | --- | --- |
| Mac with Outlook | `--out <week>.email.html --draft` | Writes plain `<html><head><body>` email HTML and opens an Outlook draft via AppleScript |
| Linux / browser preview / Hub artifact | `--out-artifact <week>.artifact.html` | Writes a standalone Ops Console viewer with a **Copy as email** button and theme toggle |
| Both in one pass | `--out <week>.email.html --out-artifact <week>.artifact.html` | Writes both files from the same validated report and facts |

Pass at least one of `--out` or `--out-artifact` (otherwise exit 2). `--draft` requires `--out`
(otherwise exit 2). The **Copy as email** button copies the exact inline-styled `bt-card` email
table (`text/html`) plus a plain-text fallback (`text/plain`). Outside a sandboxed iframe it
also opens Outlook web compose with the subject prefilled; inside a sandboxed Hub iframe
(`window.origin === "null"`) it copies via `execCommand("copy")`, skips `window.open`, and
prompts the user to switch to Outlook and press Cmd/Ctrl+V. On the Mac, you can also open an
existing `--out` file with `render_email.open_draft(<path>, <subject>)`.

## Why a script and AppleScript

- **Numbers in code.** Bar heights, widths, and the busiest day are counted, not written by
  the model, so a wrong chart cannot reach the manager.
- **The Microsoft 365 connector cannot send the design.** Its draft tool rejects every
  `style=` attribute (proven 2026-11-13), and the design is made of inline styles.
- **An `.eml` file opens as a received message**, not a draft, in new Outlook for Mac.
- **AppleScript `make new outgoing message` keeps the styles**, in a plain
  `<html><head><style>…</style></head><body>` document. A doctype or `<!--[if mso]>`
  comments give an empty draft, and a `<style>` inside the body shows up as visible CSS
  text. Proven 2026-11-13 on Outlook 16.115, read back in Outlook on the web.
- **The draft saves only once its window opens**, so `--draft` always opens it.

## Templates

`assets/weekly/email/light.html` is the Ops Console template (the `visual-design` guide, paper
rules): Chamberlain signal `#00539B` (dark `#5CA2F0`), fixed status colours with a symbol and a word,
mono (JetBrains Mono, then Consolas) for headings, labels and numbers, sans (Inter, then Aptos or
Segoe UI) for prose. Fonts are named, never loaded. It is cut into named blocks, and keeps two
changes the swatch tests forced:

1. Card and panel are `#050505` in dark, not transparent.
2. Rules inside `@media (prefers-color-scheme: dark)` use `[class~="bt-x"]`, not `.bt-x`.

Inline styles carry the light palette; every colored element has a `bt-*` class. White is
`#FFFFFE`, never `#FFFFFF` (Apple Mail). Colors live in the template, not the script, so
another template with the same blocks drops in with `--template <name>`.
The light palette is in the inline styles, the dark palette in the `dark_style` block.

Key blocks in `project-management/assets/weekly/email/light.html`:

| Block | Used by | Purpose |
| --- | --- | --- |
| `frame`, `dark_style` | `render()` / `--out` | Plain `<html><head><body>` Outlook AppleScript document (no doctype, no `<title>`, no comments, no `<script>`, no buttons) |
| `card` | `render()` and `render_artifact()` | Shared 880 px `<table class="bt-card">` containing all report sections; substituted into `frame` as `$card` and into `artifact_frame` as `$card` and the clipboard JSON payload |
| `artifact_frame` | `render_artifact()` / `--out-artifact` | Standalone HTML5 Ops Console viewer with sticky topbar, **Copy as email** button, sun/moon theme toggle, toast, `aria-live` status, and `#weekly-email-data` JSON payload |
| `artifact_style` | `render_artifact()` / `--out-artifact` | Ops Console v2.6 tokens, theme-toggle rules, scoped dark-mode `.bt-*` overrides for both system dark and explicit toggle, mobile `<=600px`, reduced motion, high contrast, and print rules |
| `artifact_script` | `render_artifact()` / `--out-artifact` | Theme toggle (`localStorage` wrapped in `try/catch` for sandboxed iframes) and `Copy as email` rich-HTML clipboard handler with `window.origin === "null"` fallback |

What each Outlook does in dark mode (swatch emails, 2026-11-13, Outlook 16.115 and the web):

| Client | Dark trigger | Fires | Quirk |
| --- | --- | --- | --- |
| Outlook for Mac | the media query, in its own dark mode | attribute selectors in the media block; never `[data-og*]` | forces every painted background to one mid-dark tint; only `transparent` and near-black `#050505` pass |
| Outlook on the web | its own dark theme stamps `[data-ogsb]` | `[data-ogsb]` hooks, but they lose | rewrites class selectors, so a `.bt-x` media rule fires on a dark OS even in its light theme; an attribute selector does not. Its dark theme writes the recolor as an inline `!important` style on each element, which beats every stylesheet rule: surfaces come out blue-grey, and no CSS can fix that |
| Outlook compose window | none | nothing | always shows Outlook's own recolor: never judge the design there |

The card is filled, not transparent, because the dark CSS can fire over a light pane. Light
text on a transparent card there is unreadable.

The card is 880 px. Under 600 px a head `@media` rule makes the card 100% wide and stacks every
`bt-stack` cell (stats, team columns, diagram boxes). Section titles are `h2`/`h3` with
`margin:0`, so screen readers can jump between sections. In dark mode the lighter bar is a dim
teal fill (`#2F7D6A`), not an outline, so the busiest bar still stands out. Why: the 2026-11-27
Impeccable audit found ~7 px text on phones, no headings, and a hollow bar.

Not verified: phones and classic Outlook for Windows. Check a new template locally.
For reader colors, use an existing sample Alex provides. If none is available, report
the gap. Only Alex can send a test copy.
