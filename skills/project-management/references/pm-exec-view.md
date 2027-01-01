# Executive portfolio view: `--view` / `--rollup`

Render a standalone Ops Console v2.3 HTML executive portfolio view and its companion Outlook-safe summary email with `project-management/scripts/curator/render_view.py` after the review gate. Never render from unscreened or unapproved candidates.

Visual rules follow the [visual-design guide](../../visual-design/guide.md), and prose follows [Alex's voice](../../writing/SKILL.md).

## 1. Flow

Web artifact publishing follows [exact-action authorization](../SKILL.md#exact-action-authorization): upload (including a re-upload and a `private` preview), sharing, and the Outlook draft are independent; when the private upload is not authorized, hand Alex the local HTML file instead. Once authorized, publishing is mandatory on every real run: never skip an authorized upload. Configure the artifact store in gitignored `curated.json` under `config.artifacts` with `create_tool`, `update_tool`, `visibility_preview`, `visibility_publish`, `retention`, and `content_type`. Keep optional Outlook draft settings separate under `config.outlook` using `{"tenant": "..."}` (defaulting to `"organizations"`), so org URLs, tenant IDs, and provider tool names never enter this repo.

```mermaid
flowchart LR
  B[Screen board and ledger] --> V[Render approved view and local email]
  V --> G{Which actions did Alex authorize?}
  G -->|none| K[Keep local]
  G -->|draft| O[Create unsent Outlook draft]
  G -->|upload| P[Upload private artifact]
  P -->|authorized update| R[Replace private copy without draft link]
  R --> A{Verified private and safe to share?}
  A -->|no| KP[Keep private]
  A -->|yes and sharing authorized| S[Share verified version]
```

## 2. CLI invocation

```bash
python3 project-management/scripts/curator/render_view.py \
  --view <view.json> \
  [--board <board.csv>] \
  [--ledger curated.json] \
  [--brand <preset-or-hex>] \
  [--artifact-url <https://...>] \
  [--outlook-draft-url <https://...> | --no-outlook-draft] \
  [--create-outlook-draft [--to <addr>] [--cc <addr>] [--tenant <id>]] \
  --out <out.html> \
  [--out-email <out.email.html>]
```

Passing `--board` makes `rows` in `view.json` optional and reads rows from the CSV. When `--ledger` is passed, `curated.json` fills `brand`, `brand_placeholder`, `audience`, and `scope` defaults.

| Flag | Purpose |
|---|---|
| `--out <path>` | Required. Standalone Ops Console HTML page with light, dark, print, and SVG charts |
| `--out-email <path>` | Optional. Outlook-safe 880px Ops Console summary email HTML with no SVG, no script, and dark-mode support |
| `--artifact-url <url>` | Optional `http`/`https` URL of the published web artifact; adds the top bar and primary CTA button to the summary email |
| `--outlook-draft-url <url>` | Optional `http`/`https` direct link to an Outlook draft for the private review view only; CLI-only, never store in `view.json` |
| `--no-outlook-draft` / `--shared` | Optional. Explicitly clears any `outlook_draft_url` before rendering; use on every shared artifact publish so a personal mailbox `ItemID` never leaks |
| `--create-outlook-draft` | Optional. Calls `project-management/scripts/curator/outlook_draft.py` using draft-only `Mail.ReadWrite` to create a draft, sets `outlook_draft_url` on `--out`, and prints the draft link |
| `--to`, `--cc`, `--tenant` | Optional recipients, repeatable or comma-separated, and tenant override for `--create-outlook-draft` |

## 3. Input schema (`view.json`)

| Key | Type | Notes |
|---|---|---|
| `title` | string | Required. Non-empty portfolio title |
| `as_of` | `YYYY-MM-DD` | Required. Snapshot date for overdue math |
| `week` | string | Optional week label, e.g. `2026-W48` |
| `audience` | string | Optional. Falls back to `config.audience` |
| `scope` | `personal` \| `team` | Optional. Falls back to `config.scope` |
| `brand` | string | Optional. Preset name or `#RRGGBB`; falls back to `config.brand` |
| `brand_placeholder` | boolean | Optional. Marks an unconfirmed hex; falls back to `config.brand_placeholder` |
| `artifact_url` | `http`/`https` URL | Optional. Published web artifact URL linked from the summary email |
| `summary` | string[] | 3 to 4 screened executive points |
| `stage_moves` | object[] | `{row_id, title, from_stage, to_stage, why}` |
| `shipped` | object[] | `{title, outcome, refs: [{label, url}]}` |
| `weekly_movement` | object[] | `{week, shipped, stage_moves}` |
| `rows` | object[] | Board rows; optional when `--board` CSV is passed |

Keep personal Outlook draft links out of `view.json`. Pass `--outlook-draft-url` or `--create-outlook-draft` on the CLI for the private review render only, and pass `--no-outlook-draft` or omit it on every shared re-render so a personal mailbox `ItemID` never leaks. A draft link never authorizes a private upload or re-upload.

## 4. Brand and theme rules

- Set `config.brand` in `curated.json` to `ops-orange` (default), a hue preset from `red` to `graphite`, or a `#RRGGBB` hex derived in OKLCH with optional `brand_placeholder: true` when unconfirmed.
- Never put an employer brand in this repo; org hex values stay in the gitignored ledger `curated.json`.
- Tell Alex in one line which brand and theme were used, and flag any unconfirmed hex marked with `brand_placeholder: true`.

## 5. What the renderer builds

Python computes every count and chart inside `render_view.py` so there is zero LLM math drift:

- **Stat tiles and stage bar:** active bets, delivering count, overdue rows more than `7` days past milestone date on open rows, delivered count, plus a stage segmented bar.
- **Roadmap bars:** horizontal bars on a week grid with a today line, milestone diamonds, and Delivering, Exploring & Committed, Overdue, and Delivered & Stopped states.
- **Theme and Role breakdown:** ranked horizontal bars by Theme and a segmented bar by Role across `Builds`, `Influences`, and `Runs`.
- **Weekly movement:** grouped bars comparing shipped items against stage moves across recent weeks, or a `[ ]` empty state when no history is supplied.
- **Narrative and full table:** executive summary, stage moves, shipped outcomes, and a filterable full board table.
- **Themes, print, and Outlook action:** light and dark theme toggle, `prefers-reduced-motion` and high-contrast support, paper-white `@media print` styling, and a topbar `Open in Outlook` or `Copy for Outlook` pill button.
- **Summary email via `--out-email` / `render_email`:** Outlook-safe 880px table layout with inline light styles, attribute-selector `[class~="ev-..."]` dark mode with `#050505` surfaces for Outlook for Mac, mobile cell stacking, 4-stat snapshot, `▲ WARN //` alerts, executive summary, stage moves, shipped outcomes, and a primary CTA to `artifact_url`.

## 6. Artifact push and Outlook draft flow

Upload, share and draft follow [exact-action authorization](../SKILL.md#exact-action-authorization); each action is independent, and when the private upload is not authorized hand Alex the local HTML file instead. Once the upload is authorized, publish the web view through the artifact provider configured in `config.artifacts` inside gitignored `curated.json`:

1. **Render local copy.** Render `--out` and `--out-email`. Hand Alex the local HTML file for review. Only with the private upload authorized, upload the HTML artifact with `private` visibility and capture the returned `artifact_url`.
2. **Optional Outlook draft for Alex's review.** Only with the draft authorized, create the draft with `--create-outlook-draft` (or pass `--outlook-draft-url <url>` on a local render); a draft-only local option needs no upload at all. Creating the draft never authorizes uploading or updating the private artifact to embed its link: that re-upload needs its own exact upload authorization; without it, leave the artifact untouched and hand Alex the draft link in chat. With an authorized artifact update, re-render with `--artifact-url <url>` and the draft link so the private artifact gives Alex:
   - The `private` web artifact URL to inspect in a browser.
   - A 0-paste `Open in Outlook` topbar link with `data-outlook-mode="direct"` that opens his pre-filled Graph draft straight in Outlook.
   - The companion `--out-email` file on disk.
3. **Prepare, verify, then share only on its own approval:**
   - **Pre-widen render.** Before any visibility change, re-render `--out` with `--artifact-url <url>` and `--no-outlook-draft` (or `--shared`), and **without** `--outlook-draft-url` or `--create-outlook-draft`, so a personal mailbox `ItemID` never leaks into a shared artifact.
   - **Replace private bytes only with exact authorization.** Upload that stripped render to the private artifact only when that exact re-upload is authorized; otherwise leave the private bytes untouched and stay private. Then verify the actual remote bytes are still `private` and contain no mailbox URL or `ItemID` before widening. If you cannot verify, stop and stay private.
   - **Widen only on share approval.** Never share an old private version that exposes a draft link. Only after verification and the share authorization, update artifact visibility to `visibility_publish` in `config.artifacts`; if any check fails, keep it `private`.
   - On the shared artifact, `Copy for Outlook` runs in self-contained clipboard mode via `data-outlook-mode="clipboard"`. Clicking it copies the rich Outlook-safe HTML fragment and plain text to the clipboard, opens Outlook web compose with the subject pre-filled, and shows a confirmation toast prompting Cmd/Ctrl+V in Outlook with an inline `Open Outlook →` fallback link.

### Outlook draft helper (`Mail.ReadWrite`, draft-only)

`project-management/scripts/curator/outlook_draft.py` creates drafts in Microsoft Graph using delegated `Mail.ReadWrite` only, never `Mail.Send`, so an agent can never send mail on Alex's behalf.

- **One-time sign-in per host:** run `python3 project-management/scripts/curator/outlook_draft.py login --device-code`. The tenant ID comes from `--tenant` or `config.outlook.tenant` in gitignored `curated.json`, defaulting to `"organizations"`; never store it under `config.artifacts` and never hardcode it in this repo.
- **Draft creation:** `--create-outlook-draft` lazy-imports `project-management/scripts/curator/outlook_draft.py`, resolves the tenant from CLI or ledger, calls `create_draft`, and injects the returned draft link into the private `--out` view. Sending the email always stays Alex's click in Outlook.

## 7. Safety, validation, and delivery

- Run the full exclusion screen on `summary`, `stage_moves`, `shipped`, and `rows` before writing `view.json`.
- Never write unapproved stage moves or unreviewed edits into the view or email.
- `render_view.py` validates `http`/`https` URL schemes including `artifact_url` and `outlook_draft_url`, allowed stages, and `YYYY-MM-DD` dates. It never embeds raw `facts` and escapes all HTML and embedded JSON. Exit code `2` means fix the input JSON; never edit the script to bypass validation.
- Save local copies to `config.reports.view`, defaulting to `$(kb root)/Reports/Portfolio/<YYYY-Www>.html` resolved with `$(kb root)` (never a literal path), along with its companion `.email.html` file.
- Hand Alex the direct `private` artifact link (or local file) plus the Outlook draft link if created, for review. Follow [exact-action authorization](../SKILL.md#exact-action-authorization) for upload, share and draft; never send email (draft-only, `Mail.ReadWrite`, never `Mail.Send`).
