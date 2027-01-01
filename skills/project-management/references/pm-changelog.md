# Rolling engineering changelog (`--changelog`)

Use this guide for `project-management --changelog` and the changelog step in `--daily`. Review entries in one batch. Approving the content does not authorize a change to the shared page.

## 1. End-to-end flow

```mermaid
flowchart LR
  G[Screen and score shipped work] --> D[Draft builder-facing entries]
  D --> A{Content approved?}
  A -->|drop or edit| D
  A -->|yes| W[Render a local copy with approved entries]
  W --> P{Private upload authorized?}
  P -->|no| L[Keep local preview]
  P -->|yes| T[Upload private preview]
  T -->|verified and sharing authorized| U[Publish verified version]
  U --> V[Verify live page and move cursor]
  V --> S[Prepare Slack and Teams text for Alex]
```

## 2. Config and ledger keys

Keep org names, vault paths, and artifact IDs in gitignored `curated.json`.

| Key | Location | Purpose | Default or example |
|---|---|---|---|
| `config.reports.changelog` | `curated.json` | Path to the rolling JSON store | `"$(kb root)/Reports/Newsletter/changelog.json"` |
| `config.artifacts` | `curated.json` | Artifact publisher (`create_tool`, `update_tool`, `visibility_publish`, `retention`, `content_type`) | Same object used by [pm-newsletter.md](pm-newsletter.md) |
| `config.newsletter` | `curated.json` | Publication `name`, `brand`, `feedback_url`, `slack_channel`, and `artifact_tags` | Shared with `--newsletter` |
| `newsletter.slack_channel` | `curated.json` | Slack channel name Alex pastes changelog updates into (never sent automatically) | `"#dev-tools"` |
| `newsletter.changelog.last_run` | `curated.json` | ISO 8601 timestamp with offset for the last verified run | `"2026-12-01T09:00:00-06:00"` |
| `newsletter.changelog.artifact_id` | `curated.json` | Shared artifact ID for authorized updates | `"art_12345"` |
| `newsletter.changelog.artifact_url` | `curated.json` | Stable shared URL linked from the monthly newsletter | `"https://hub.acme.test/_a/art_12345"` |

## 3. Procedure

1. **Gather candidates since `newsletter.changelog.last_run`.** Record `window_to` as the timestamp when evidence reads start. Collect merged PRs, shipped releases, and harness `wrap_up` `shipped` rows in that window. On the first run with no cursor, start from the latest issue date in `newsletter.issues` or 14 days back. A weekly post covers `config.week` (Monday to Friday in `config.week.tz`), not the last 7 days.
   - **Read every wrap-up in the window.** One `harness_wrapups` or `harness_query` call returns at most 200 rows, newest first, so a busy week gets cut off at the start. Page with `harness_query` `report: shipped` and `after_seq` (oldest first), save the output, and filter the window in code by epoch time in the configured time zone. On 2026-12-14 the first read stopped at Wednesday and missed Monday and Tuesday.
2. **Apply hard gates.** Drop any candidate that fails the four rules in [pm-newsletter.md](pm-newsletter.md#step-a-hard-gates-rules-never-jev): exclusion screen, no live weaknesses or internal plumbing failures, verified real evidence read in this run, and not already present in `changelog.json`. For the builder audience also drop: internal platform moves (IAM, RDS, EKS, state imports), security fixes (a post about a closed hole points at it), Alex's own tooling (harness, den, the skills repo, OpenCode config), and exec decks or spend briefs. On 2026-12-14 these rules cut 180 wrap-ups to 17 entries.
3. **Run ONE batched `ask_jev` call.** Score all surviving candidates together in one request using [pm-jev-gates.md](pm-jev-gates.md#newsletter-suitability-questions), because one call per item adds latency and token cost.
4. **Draft one-line builder-facing entries (Voice rule).** Frame every entry as a new or better tool an engineer can try today, so the changelog reads like a tool shelf instead of a commit log. Write every entry `title` as a short phrase that reads after `"Shipped"` (for example `"one-command local sandboxes"`, not `"Spin up a full local sandbox in one command"` and never a PR title or ticket key). `sentence` style lowercases the first letter of a title unless its second letter is upper case, so a product name at the start breaks: `"Artifacts v2"` comes out `"artifacts v2"`. Write `"the new Artifacts"` instead. Write every `summary` in [Alex's voice](../../writing/SKILL.md): plain words, active voice, what a builder can now do, and a real link. Because both daily and weekly Slack posts default to `list` style, give the top 5 entries in each batch an `emoji` (1 to 8 code points, no ASCII letters, digits, whitespace, or Markdown punctuation) and a `hook` (about 10 words, written to `"you"` in Alex's voice, max 120 chars), and set top-level `slack_ask` (one plain ask with `"please"`, no `"!"`, max 160 chars). Pick `kind` from `new`, `improved`, or `fixed`. Set `ui_url` on every entry that has a live UI or tool (open and verify it in this run) alongside its PR in `sources`. Take Hub routes from the live Hub nav: open the Hub home with `browse`, click each menu (Artifacts, Build, Operate, Knowledge) and read the `href` values; for an app, read `ui_url` from the registry (`registry___get_application`) and load it once. Entries with no UI (CI speed, a CLI change, network access) keep only the PR. Set `rank` (`1`, `2`, `3`) on the three best new tools in the batch: `rank` drives both the top `"Try these first"` card panel on the page and the lead order in the Slack post, so engineers see the best new tools first instead of whichever three merged last.
5. **Build one isometric icon per entry.** Icons make each tool recognizable at a glance on the shared page (96 px in `"Try these first"`, 72 px in the dated log). Write an `icons.js` file next to `changelog.json` with one icon scene per entry (`opt: { icon: true }`, a block or two, signal tone on the main block, and one Lucide glyph from `GL`). Build and audit the icons at 72 px:
   ```bash
   bun visual-design/scenes/scripts/build.mjs icons.js --icons --out <issue-dir>
   ```
   This writes `<issue-dir>/icons.json` and `<issue-dir>/scene.css` only when the 72 px audit has zero problems. Reference both files in top-level `icons` (`{"file": "icons.json", "css": "scene.css"}`) and set each entry's `icon` to its scene id. `render_changelog.py` parses every icon SVG against a strict element and attribute allowlist and re-serializes the tree, because denylists miss HTML injection and exotic SVG payloads.
6. **Review the batch once.** Run `python3 ../writing/scripts/voice_check.py <file> --register comms` from the skill root on the entry text and Slack message. Fix every blocker and length warning. Show each entry (`date`, `kind`, `tag`, `rank`, `icon`, `title`, `summary`, `url`, `ui_url`, `sources`). Use the host decision tool for outstanding choices only: keep, edit or drop entries, and separately authorize the exact upload and sharing with the named audience. Re-screen edits against step 2 and check voice again. Never infer publication consent from "keep all".
7. **Render a local preview.** Copy `changelog.json` from `config.reports.changelog`, append the approved entries to the copy and set `updated` to today (`YYYY-MM-DD`). Render it with `project-management/scripts/curator/render_changelog.py`. Save the copy as the rolling store only after step 9 verifies publication. Otherwise a preview could hide unpublished entries from the next run.
8. **Publish only with [exact-action authorization](../SKILL.md#exact-action-authorization).** Without private upload authorization, keep the local preview. With it, use `config.artifacts.create_tool` with `visibility_preview` (`private`), the configured retention, content type and newsletter tags. Check the private visibility, file hash, clean scan, ready preview and layout before publishing (step 9). Without proof or the separate permission to share that version with the audience, stay private. Never advance the cursor on a preview.
   - **First run** (no `newsletter.changelog.artifact_id`): change the verified preview's visibility to `config.artifacts.visibility_publish`. Record its ID and URL only after step 9 verifies the live page.
   - **Later runs:** only with permission to update the shared page and share this version, update `newsletter.changelog.artifact_id` in place with the identical verified file. Keep the stable URL. Upload from disk rather than sending the page as inline base64:
     ```bash
     bt --url https://<hub-host> artifact update <artifact_id> --content-file changelog.html --content-type text/html
     ```
     `--url` goes before `artifact`; without it `bt` stops with `no hub URL`.
9. **Verify live and move the cursor.** Read the artifact back. Verify the intended visibility, `sha256` against the local render, `scan_status: clean` and `preview_status: ready`. For a content update check that `revision` rose by one. Check light and dark screenshots at 1280 and 393 px for readable icons, `"Try these first"` at the top and no sideways scroll. If a browser is unavailable, label local screenshots as local proof only. Once the shared version verifies, save the rolling store and set `newsletter.changelog.last_run` to `window_to` (when evidence reads started) so mid-run changes are not missed.
10. **Build both paste-ready messages (Slack and Teams).** After the live page verifies, run `project-management/scripts/curator/render_changelog.py` for the batch window with both `--out-slack` and `--out-teams` (`--slack-kind daily` or `--slack-kind weekly`; both default to `--slack-style list`, which writes up to 5 ranked-first emoji bullets with links, hooks, `slack_ask`, and the `Full list:` URL; pass `--slack-style sentence` only if Alex asks for a one-liner; `--page-url` set to `newsletter.changelog.artifact_url`). Save both outputs next to the daily report note (`$(kb root)/Reports/Daily/<YYYY-MM-DD>.slack.md` and `.teams.txt`). Why two: Slack renders `[title](url)` Markdown links and backticks on paste, whereas Teams prints literal brackets and breaks URLs, so `--out-teams` emits `•` bullets with bare URLs on the next line and no backticks. Run `voice_check.py --register comms` on the saved Slack message and fix any blocker or length warning. Print **both** messages in your reply (Slack in a fenced `markdown` block, Teams in a fenced `text` block) so Alex can paste into `config.newsletter.slack_channel` and Teams. Never send them automatically.

## 4. Schema (`changelog.json`)

Validated by `project-management/scripts/curator/render_changelog.py`. Any schema error exits with code `2` and writes no file.

```json
{
  "publication": "Acme Changelog",
  "brand": "ops-orange",
  "updated": "2026-12-01",
  "feedback_url": "https://chat.acme.test/channels/dev-tools",
  "slack_ask": "Can you try them this week and tell me what breaks please?",
  "icons": {
    "file": "icons.json",
    "css": "scene.css"
  },
  "entries": [
    {
      "id": "2026-12-01-local-sandbox",
      "date": "2026-12-01",
      "title": "One-command local sandbox",
      "summary": "Run acme dev up to start a seeded database and hot reload in under 90 seconds.",
      "emoji": "🧪",
      "hook": "start a seeded database and hot reload in one command",
      "kind": "new",
      "tag": "LOCAL DEV",
      "rank": 1,
      "icon": "local-sandbox",
      "url": "https://docs.acme.test/local-sandbox",
      "ui_url": "https://sandbox.acme.test/",
      "sources": [
        {"label": "PR 412", "url": "https://github.acme.test/org/cli/pull/412"}
      ]
    }
  ]
}
```

Required fields: `publication`, non-empty `entries`, and per entry: unique `id`, `date` (`YYYY-MM-DD` real calendar date), `title`, `summary`, `kind` (`new`, `improved`, or `fixed`), and `url` (`http://` or `https://`). Optional fields: `brand`, `updated` (`YYYY-MM-DD`), `feedback_url` (`http://` or `https://`), `slack_ask` (max 160 chars; shown before `Full list:` in `list` style), top-level `icons` (`{"file", "css"}`, relative paths inside the input file's directory), entry `tag`, entry `icon` (id in `icons.json`), entry `emoji` (1 to 8 code points; no ASCII letters/digits, whitespace, backtick, or `< > [ ] ( ) * _ ~ | : @`), entry `hook` (max 120 chars; replaces the first-sentence hook in `list` style without changing case), entry `ui_url` (`http://` or `https://`, rendered as `"Open"` beside `sources`), entry `rank` (integer `>= 1`; orders Slack titles ascending before unranked entries while keeping the page newest first), and entry `sources` (`[{label, url}]`).

Worked `icons.js` example for the entry above:

```js
var SCENES = {
  "local-sandbox": {
    label: "Local sandbox terminal icon",
    opt: { icon: true },
    build: function (s, GL) {
      s.tile(0, 0, 0, 2, 2, 0.25, { tone: "sunk", r: 0.15 });
      s.tile(0.3, 0.3, 0.25, 1.4, 1.4, 0.55, { tone: "signal", r: 0.15, glyph: GL["terminal"] });
    }
  }
};
```

## 5. CLI usage

Render the rolling HTML page:

```bash
python3 project-management/scripts/curator/render_changelog.py \
  --input "$(kb root)/Reports/Newsletter/changelog.json" \
  --out "$(kb root)/Reports/Newsletter/changelog.html"
```

Build the monthly newsletter digest JSON from a date window:

```bash
python3 project-management/scripts/curator/render_changelog.py \
  --input "$(kb root)/Reports/Newsletter/changelog.json" \
  --digest-since 2026-11-01 \
  --digest-until 2026-11-30 \
  --out-digest "$(kb root)/Reports/Newsletter/2026-11/digest.json"
```

Build both paste-ready Slack and Teams messages for a date window (both daily and weekly default to `--slack-style list`, which writes up to 5 ranked-first emoji bullets with links and requires `--page-url`; `--out-teams` emits plain-text `•` bullets with bare URLs and no Markdown syntax):

```bash
python3 project-management/scripts/curator/render_changelog.py \
  --input "$(kb root)/Reports/Newsletter/changelog.json" \
  --slack-since 2026-12-15 \
  --slack-until 2026-12-15 \
  --slack-kind daily \
  --page-url "https://hub.acme.test/_a/art_12345" \
  --out-slack "$(kb root)/Reports/Daily/2026-12-15.slack.md" \
  --out-teams "$(kb root)/Reports/Daily/2026-12-15.teams.txt"
```

Sample daily output (default `--slack-style list`):

```markdown
Hey all, today we shipped:

- 🧪 [One-command local sandbox](https://sandbox.acme.test/): start a seeded database and hot reload in one command

Can you try them this week and tell me what breaks please?

Full list:

https://hub.acme.test/_a/art_12345
```

Build the weekly Slack post (`--slack-kind weekly`, same default `list` style):

```bash
python3 project-management/scripts/curator/render_changelog.py \
  --input "$(kb root)/Reports/Newsletter/changelog.json" \
  --slack-since 2026-12-07 \
  --slack-until 2026-12-11 \
  --slack-kind weekly \
  --page-url "https://hub.acme.test/_a/art_12345" \
  --out-slack "$(kb root)/Reports/Daily/2026-12-11.weekly.slack.md"
```

Sample weekly output (`--slack-style list`):

```markdown
Hey all, this week we shipped:

- 🧪 [One-command local sandbox](https://sandbox.acme.test/): start a seeded database and hot reload in one command

Can you try them this week and tell me what breaks please?

Full list:

https://hub.acme.test/_a/art_12345
```

Expected exit codes: `0` on success, `2` on invalid JSON, schema violation, invalid `--slack-kind` or `--slack-style`, missing `--page-url` when required (always required for `--slack-style list`), or empty window (prints the error to stderr and writes no file).

## 6. What not to do

- **Never publish without Alex's yes.** The artifact is shared with the org.
- **Never create a second artifact when `newsletter.changelog.artifact_id` exists.** Readers bookmark one URL.
- **Never set `last_run` to the end of the run.** Use the start of evidence reads so mid-run merges land in the next window.
- **Never call `ask_jev` once per entry.** Batch all candidates into one call.
- **Never send the Slack message yourself.** Show it in a fenced `markdown` block so Alex can paste it into `config.newsletter.slack_channel`.
- **Never hand over entry text or Slack messages that fail `voice_check.py`.** Fix every blocker and length warning first.
