# Engineering newsletter (`--newsletter`)

Read this guide when running `project-management --newsletter`. This mode turns verified team work into a dispatch for engineers and builders at the cadence set in `config.newsletter.cadence`, rendered as both a standalone Ops Console web artifact and an Outlook-safe email draft.

## 1. End-to-end flow

The monthly newsletter is a one-pass digest built from the rolling changelog ([pm-changelog.md](pm-changelog.md)). It replaces the old item-by-item co-writing loop so Alex reviews one complete draft and approves each exact action under [exact-action authorization](../SKILL.md#exact-action-authorization).

```mermaid
flowchart LR
  C[Screen changelog entries and score once] --> D[Render local preview and email]
  D --> G{Which actions did Alex authorize?}
  G -->|none| L[Keep local]
  G -->|draft| O[Create unsent draft]
  G -->|upload| U[Upload private preview]
  U -->|authorized update| P[Replace private copy without draft link]
  P --> V{Verified private and safe to share?}
  V -->|no| K[Keep private]
  V -->|yes and sharing authorized| S[Share verified version]
```

## 2. Config in `curated.json`

Store all publication and org settings under `config.newsletter`, `config.artifacts`, and `config.outlook` in gitignored `curated.json`, so company names, tenant UUIDs, internal URLs, and org-specific tool names never enter this skill folder.

| Key | Purpose | Example |
|---|---|---|
| `config.newsletter.name` | Publication title shown in the header and subject | `"Acme Developer Dispatch"` |
| `config.newsletter.audience` | Who reads the dispatch | `"All engineers and builders at Acme"` |
| `config.newsletter.brand` | Ops Console preset or `#RRGGBB` hex; falls back to `config.brand`, then `"ops-orange"` | `"teal"` or `"#0E9488"` |
| `config.newsletter.cadence` | Target publishing rhythm; the renderer never hard-codes it, because name and header come from data | `"monthly"` or `"weekly, Friday"` |
| `config.newsletter.artifact_tags` | Per-mode tags attached to uploaded newsletter artifacts | `["newsletter", "engineering"]` |
| `config.newsletter.feedback_url` | Link in the footer for reader feedback and pitches for the next issue | `"https://chat.acme.test/channels/dev-tools"` |
| `config.artifacts` | Required for real runs: canonical artifact publisher object with `create_tool`, `update_tool`, `visibility_preview`, `visibility_publish`, `retention`, and `content_type` | `{"create_tool": "...", "update_tool": "...", "visibility_preview": "private", "visibility_publish": "shared", "retention": "persistent", "content_type": "text/html"}` |
| `config.outlook` | Optional Graph draft config holding `tenant`, an Entra domain or UUID for `outlook_draft.py` that defaults to `"organizations"` | `{"tenant": "acme.onmicrosoft.com"}` |
| `config.reports.newsletter` | Local output directory pattern for issue JSON, rendered files, and the issue's `img/` and `scenes/` | `"$(kb root)/Reports/Newsletter/<YYYY-MM>"` |

If any required config key including `config.artifacts` is missing before the first real run, ask Alex once and save his answers to `curated.json`.

## 3. Building the digest from the changelog

Start from the rolling changelog rather than re-gathering every PR from scratch.

1. Run `project-management/scripts/curator/render_changelog.py` with `--digest-since <last issue date>` (from the newest entry in `newsletter.issues`, or the start of the month on the first run) to produce the raw digest JSON:

```bash
python3 project-management/scripts/curator/render_changelog.py \
  --input "$(kb root)/Reports/Newsletter/changelog.json" \
  --digest-since 2026-11-01 \
  --out-digest "$(kb root)/Reports/Newsletter/2026-11/digest.json"
```

2. Run every candidate in the digest (plus any direct tip or coming-soon pitch from Alex) through Steps A, B, and C below.

### Step A: Hard gates (rules, never Jev)

Drop any candidate that fails one of these four rules before calling Jev:

1. **Exclusion screen.** Apply the four exclusion rules from [pm-board.md](pm-board.md): privileged or counsel-touched work, vendor-sensitive naming, scope-claiming, and HR or personnel detail.
2. **No live weaknesses or internal plumbing failures.** Drop open vulnerability counts, unrotated secrets, incident post-mortems not cleared for broad sharing, and internal team complaints.
3. **Verified real evidence.** Require a real source read in this run for every item: a merged PR, a shipped release, a published doc, or a working demo. Never pad an issue with unverified chat.
4. **Not already sent.** Check `newsletter.issues` in `curated.json`. Repeat an item only when a material new milestone shipped, such as moving from preview to general availability.

### Step B: One batched `ask_jev` call

Score all surviving candidates together in **ONE** `ask_jev` call using the batched newsletter questions (`<id>_worthy`, `<id>_slot`, and `<id>_reframe` per candidate) in [pm-jev-gates.md](pm-jev-gates.md#newsletter-suitability-questions). Never make one Jev call per item.

### Step C: Select the digest slate

Pick a tight monthly cut from the scored digest:

- **Headline (Spotlight):** at most 1 standout release with clear proof and broad builder impact.
- **Shipped:** at most 4 ready-to-use improvements.
- **Tips & Demos / Coming Soon:** 1 to 2 concrete workflows or upcoming previews with real ETAs.
- **Full changelog link:** add a link to `newsletter.changelog.artifact_url` in the intro or footer so readers can see every shipped change without bloating the email.

## 4. One-pass draft and separate approvals

Draft the full issue in one pass instead of negotiating item by item:

1. Write all prose in [Alex's voice](../../writing/references/voice.md): short sentences, plain words, active voice, and zero hype words (see [Never use](../../writing/references/voice.md#never-use)). Lead every item with what a builder can now do, add one concrete proof point from evidence, and attach a try-it link.
2. Check the voice before anyone sees it. Write the email text (intro, every title and summary) to a file and run `python3 ../writing/scripts/voice_check.py <file> --register comms` from the `project-management` skill root. Fix every blocker and every length warning, then re-run. Never upload a preview that fails.
3. Save the issue JSON and render both `.artifact.html` and `.email.html` with `project-management/scripts/curator/render_newsletter.py`.
4. **Private preview upload.** Follow [exact-action authorization](../SKILL.md#exact-action-authorization). Upload the **private** preview per section 5, step 3 only when that exact upload is covered; otherwise hand Alex the local `.artifact.html` to open. A private upload never approves sharing or the draft, and a re-upload takes the same authorization. Hand Alex the preview URL (or local file) with a short summary of the picked items.
5. **Check requested actions separately.** Ask only for missing consent on the exact version and audience. Creating the unsent Outlook draft does not require an upload or sharing.
6. If Alex asks for edits, apply every change in one pass, re-screen all edited text against Step A, re-run the voice check, re-render, and re-upload only when that exact upload is authorized; then get approval for any share or draft action not yet authorized.

## 5. Review gate and dual publishing

Upload (including a re-upload and a `private` preview), sharing, and creating an Outlook draft each follow [exact-action authorization](../SKILL.md#exact-action-authorization). When the private upload is not authorized, hand Alex the local `.artifact.html` instead. Never send email; the Outlook draft is draft-only (`Mail.ReadWrite`, never `Mail.Send`). **The web artifact is part of every real run:** once Alex authorizes the private preview upload, upload it; never skip an authorized upload. Use the publisher configured in `config.artifacts` with tags from `config.newsletter.artifact_tags` in gitignored `curated.json`.

1. **Re-screen every edit.** After Alex finishes editing, re-run the hard gates on every title, summary, code snippet, and URL. Confirm every URL starts with `http://` or `https://`.
2. **Save the issue JSON** in `config.reports.newsletter` as `<issue>.json`, then render both files with [render_newsletter.py](../scripts/curator/render_newsletter.py).
3. **Upload the web artifact privately first.** With that exact upload authorized, push the rendered `.artifact.html` using `config.artifacts.create_tool` with `config.artifacts.visibility_preview` (`private`), `config.artifacts.retention`, `config.artifacts.content_type`, and `config.newsletter.artifact_tags`. Hand Alex the private preview URL so he can inspect the live page.
4. **Use the approvals from section 4.** Skip any step already done for this version. If only the draft is authorized, go directly to step 6.
5. **Prepare, verify, then share only on its own approval:**
   - **Pre-widen render.** Before any visibility change, re-run `render_newsletter.py` with `--artifact-url <returned-url> --shared` or `--no-outlook-draft`, and never `--create-outlook-draft`, `--draft`, or `--outlook-draft-url`. This adds the top "Read full web edition" bar and strips any `outlook_draft_url` (and its private mailbox `ItemID`) from the shared bytes.
   - **Replace private bytes only with exact authorization.** Upload that stripped render to the private artifact only when that exact upload/re-upload action is authorized; otherwise leave the private bytes untouched and stay private. Then verify the actual remote bytes are still `private` and contain no mailbox URL or `ItemID` before any widening. If you cannot verify, stop and stay private.
   - **Never share old private versions that expose draft links.** Only after verification and the separate sharing approval, update artifact visibility via `config.artifacts.update_tool` to `config.artifacts.visibility_publish` (for example `shared`). If any check fails, keep it `private`.
   - **Never pass `--outlook-draft-url` when publishing the shared artifact,** because a Graph `webLink` contains Alex's private mailbox `ItemID`. On the shared upload, `Copy for Outlook` uses the self-contained Copy-Rich-HTML plus Open Outlook Compose fallback.
6. **Create the Outlook draft only after its own explicit approval; never auto-send and never treat draft consent as upload or share consent.** Every rendered web artifact carries a topbar button (`Open in Outlook` for direct draft, `Copy for Outlook` for clipboard fallback, hidden in print):
   - **Preferred (0 paste, Microsoft Graph draft-only):** run the `create` subcommand of [outlook_draft.py](../scripts/curator/outlook_draft.py) or pass `--create-outlook-draft` to `render_newsletter.py`. It requests only `Mail.ReadWrite` and `offline_access`, never `Mail.Send`, and writes only to `POST /v1.0/me/messages`. Run a one-time `outlook_draft.py login --device-code` on headless Linux VMs or `outlook_draft.py login` in a local browser to cache a `0600` refresh token. Embedding its link in the private artifact is a re-upload: do that only with exact upload authorization; otherwise hand Alex the direct Graph `webLink` in chat. Pass `--outlook-draft-url <webLink>` only on a **private** preview artifact so clicking `Open in Outlook` jumps straight into that live draft; after sharing the artifact publicly or org-wide, hand Alex his direct Graph `webLink` in chat.
   - **Local draft-only option, even with no upload:** the rendered `.email.html` can be opened locally; on macOS, `--draft` opens a local unsent draft via Outlook AppleScript with no artifact upload. Sending always stays Alex's click.
   - **Shared artifact and offline fallback (no Graph login needed):** when `--outlook-draft-url` is omitted, clicking `Copy for Outlook` in the web artifact copies the embedded rich HTML email (`text/html` + `text/plain`) to the clipboard, opens Outlook Web compose with the prefilled subject, and shows a toast prompting `Cmd/Ctrl+V`.
7. **Record the issue in `curated.json`** under `newsletter.issues`:

```json
{
  "issue": "2026-11",
  "date": "2026-11-27",
  "publication": "Acme Developer Dispatch",
  "artifact_url": "https://hub.acme.test/_a/art_12345",
  "status": "drafted",
  "items": [
    {"slot": "headline", "title": "Spin up a full local sandbox in one command", "sources": ["pr:acme/cli#412"]}
  ]
}
```

## 6. Input schema (`newsletter.json`)

Visual tokens and brand derivation follow the [visual-design guide](../../visual-design/guide.md) v2.3. `render_newsletter.py` computes every count in Python, never hand-typed.

```json
{
  "publication": "Acme Developer Dispatch",
  "issue": "2026-11",
  "date": "2026-11-27",
  "preview": "One-command local sandboxes and faster CI cache hits.",
  "intro": "Two workflow upgrades shipped, plus one preview you can opt into today.",
  "brand": "ops-orange",
  "artifact_url": "https://hub.acme.test/_a/art_12345",
  "feedback_url": "https://chat.acme.test/channels/dev-tools",
  "feedback_label": "Send feedback or pitch the next issue",
  "headline": {
    "title": "Spin up a full local sandbox in one command",
    "tag": "LOCAL DEV",
    "summary": "Run `acme dev up` to get a seeded database, auth stub, and hot reload in under 90 seconds.",
    "why_it_matters": "Cuts new-service onboarding from 25 minutes of manual setup to one repeatable step.",
    "proof": "25 min -> 90 sec on 12 pilot repos",
    "action_label": "Try the quickstart",
    "action_url": "https://docs.acme.test/local-sandbox"
  },
  "shipped": [
    {
      "title": "Shared remote build cache for Go and Node CI",
      "tag": "CI/CD",
      "summary": "Pull request builds now reuse unchanged layers across runners automatically.",
      "proof": "Median PR build time down 38%",
      "action_label": "See cache metrics",
      "action_url": "https://docs.acme.test/ci-cache"
    }
  ],
  "tips": [
    {
      "title": "Replay a failing CI check locally",
      "summary": "Pass the workflow job name to mirror the exact container image and env flags.",
      "code_label": "Command",
      "code": "acme ci replay --job unit-tests --pr 418",
      "action_label": "CLI reference",
      "action_url": "https://docs.acme.test/ci-replay"
    }
  ],
  "coming_soon": [
    {
      "title": "One-click preview environments on draft PRs",
      "eta": "2026-12-11",
      "summary": "Ephemeral URLs per branch with automatic teardown on merge.",
      "action_label": "Join early access",
      "action_url": "https://docs.acme.test/preview-envs"
    }
  ]
}
```

Required fields: `publication` (or `config.newsletter.name` in `--ledger`), `issue`, `date` formatted as `YYYY-MM-DD`, and at least one item across `headline`, `shipped`, `tips`, or `coming_soon`. Optional top-level fields: `preview`, `intro`, `brand`, `artifact_url`, `outlook_draft_url` for private preview only (omit on shared artifacts), `feedback_url`, and `feedback_label` for custom footer link text when `feedback_url` is set. Every item accepts `title` and `summary` as required fields, plus `action_label` and `action_url`. Section-specific fields add `tag`, `why_it_matters`, and `proof` on `headline`; `tag` and `proof` on `shipped`; `code` and `code_label` (the header label above the snippet in both web and email outputs, defaulting to `Command`) on `tips`; and `eta` on `coming_soon`. Every `artifact_url`, `outlook_draft_url`, `feedback_url`, and `action_url` must use `http://` or `https://`.

### Optional blocks

Use these blocks when an issue needs more than a list of items. Each block is optional, so an issue without them renders as before.

| Field | What it renders |
|---|---|
| `title`, `subject`, `number` | The big headline line, the email subject, and the issue number |
| `masthead_icon` | A Lucide glyph next to the publication name |
| `notice` | A panel above everything else for one change readers must act on: `kind`, `date`, `icon`, `lead`, up to three `facts` with `icon`, `title`, and `text`, plus `ask`, `action_label`, `action_url`, and `sources` |
| `stats` | Number tiles with `value`, `unit`, `caption`, `icon`, and a required `url` |
| `actions` | A "Do this today" panel with `title`, `text`, `action_label`, and `action_url` |
| `icons` | A map from item or section title to a Lucide glyph for the icon in each section strip |
| `scenes` | `fragment` pointing to a visual-design scene `scenes.fragment.html`, plus `png` mapping each scene ID to its PNG |
| `sections` | Extra sections after Shipped: `kind: "table"` with `heading`, `columns`, and `rows` where a cell is text or a list of `text`/`url` links, or `kind: "panels"` with `heading` and `panels` holding `title`, `note`, `icon`, and `items` of `text`, `label`, and `url` |

Items also accept `body` for extra paragraphs after `summary`, `media` as a list of `src`, `alt`, and `caption`, `scene` as a scene ID, and `sources` as a list of `label` and `url`. `coming_soon` items also accept `sources`. Glyph names come from `visual-design/scenes/assets/glyphs.json`; an unknown name renders no icon.

Media rules, and why:

- **Keep `src` as a local file inside the issue folder,** such as `img/shot.png`. Absolute paths, `..`, and missing files fail validation, because the renderer reads each file to embed it and the email must carry its own images when Outlook cannot sign in to a Hub artifact URL.
- **Use PNG, JPEG, or GIF only; never video.** Email clients do not play video, whereas a GIF shows the same flow everywhere.
- **Each scene renders live in the web edition and as its PNG in the email.**

## 7. CLI usage

Run a one-time draft-only Microsoft Graph sign-in on a headless Linux VM:

```bash
python3 project-management/scripts/curator/outlook_draft.py login --device-code \
  --ledger curated.json
python3 project-management/scripts/curator/outlook_draft.py doctor \
  --ledger curated.json
```

Render an initial preview using defaults from `curated.json`:

```bash
python3 project-management/scripts/curator/render_newsletter.py \
  --input 2026-11.json \
  --ledger curated.json \
  --out-artifact 2026-11.artifact.html \
  --out-email 2026-11.email.html
```

Create an unsent Graph Outlook draft directly (preferred, 0 paste) and embed its `webLink` in a **private** preview artifact:

```bash
python3 project-management/scripts/curator/render_newsletter.py \
  --input 2026-11.json \
  --ledger curated.json \
  --artifact-url https://hub.acme.test/_a/art_12345 \
  --create-outlook-draft \
  --to eng@acme.test \
  --out-artifact 2026-11.private.artifact.html \
  --out-email 2026-11.email.html
```

Or create the Graph draft separately from an existing `.email.html` file:

```bash
python3 project-management/scripts/curator/outlook_draft.py create \
  --subject "Acme Developer Dispatch · 2026-11" \
  --html-file 2026-11.email.html \
  --to eng@acme.test \
  --ledger curated.json \
  --json
```

Render the **shared** artifact with `--shared` or `--no-outlook-draft`, so the topbar button uses the clipboard plus Outlook compose fallback instead of leaking a private mailbox `ItemID`:

```bash
python3 project-management/scripts/curator/render_newsletter.py \
  --input 2026-11.json \
  --ledger curated.json \
  --brand teal \
  --artifact-url https://hub.acme.test/_a/art_12345 \
  --shared \
  --out-artifact 2026-11.artifact.html \
  --out-email 2026-11.email.html
```

Render an issue with images, scenes, and email icons by writing the icon manifest, rendering the icons once, and then rendering with them. The `.eml` output is an unsent draft with the images attached inline:

```bash
python3 project-management/scripts/curator/render_newsletter.py --input 2026-12.json \
  --icon-manifest icons.json --out-artifact issue.artifact.html --out-email issue.email.html
PW=<playwright module dir> bun project-management/scripts/curator/render_icons.mjs icons.json icons/
python3 project-management/scripts/curator/render_newsletter.py --input 2026-12.json --icons-dir icons/ \
  --shared --artifact-url https://hub.acme.test/_a/art_12345 \
  --out-artifact issue.artifact.html --out-email issue.email.html --out-eml issue.eml
```

Exit codes: `0` on success, `2` on invalid JSON or validation error, and `1` if Graph draft creation or macOS `osascript` via `--draft` fails.

## 8. Checks before Alex sends

Each check below prevents a real miss from a past issue:

1. **Give every item, tile, source, and tip a link that opens in a new tab.** A reader who cannot click to the thing cannot verify it.
2. **Verify every "you can use this now" claim live on send day.** Call the tool or open the page in Production for every connected-account or feature claim, because a claim true at draft time can fail by send day when readers try it immediately.
3. **Keep one story across the issue.** Make sure the intro, the notice, and "Do this today" name the same URL and the same number of changes, because readers act on the first one they read.
4. **Test Copy for Outlook inside the Hub viewer.** Because the viewer runs in a sandboxed iframe without clipboard permission, the async clipboard call fails there and the `execCommand("copy")` fallback does the copy. Test it inside that frame, never on the bare file.
5. **Check phone width.** Confirm long URLs in text wrap cleanly at 393 px so nothing gets cut off.
6. **Wait for the new size after an upload.** Confirm the new size before announcing the page is live, because the artifact store can report the old size for up to a minute.
7. **Check an authorized Outlook draft in light and dark mode.** Without draft authorization, check the local render and report Outlook as unverified. Do not create a test draft. Outlook recolors backgrounds but not images, so keep icons off dark strips. Check the fluid email layout up to 960 px.
8. **For an authorized draft, use `outlook.cloud.microsoft`.** The compose link on `outlook.office.com` lands on a sign-in page when the session lives on the new domain.
