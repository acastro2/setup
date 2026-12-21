# Export and Share Targets

Choose the output target from the user request. Builder Hub HTML slides are the default because the platform renders them server-side and avoids local browser screenshot bugs.

## Default: Builder Hub slides

Builder Hub treats an HTML file as a `presentation` artifact when it contains at least two `<section class="slide">` elements.

### How rendering works

- The Builder Hub artifact preview worker detects 2 or more `<section class="slide">` elements and sets `kind` to `presentation`.
- Headless Chromium renders each slide at `1920x1080` to PNGs and extracts text for search. `PresentationViewer` adds slide navigation, speaker view, and PDF export.
- The preview worker blocks all external network requests during rendering. Inline all CSS, JS, and any `ops-console-scenes` fragment directly in the HTML, and keep fallback fonts like `Consolas`, `Arial`, and `system-ui` clean.

### Upload and update

Use the `bt` CLI or the Builder Hub artifact MCP tools:

```bash
# Create a new presentation artifact
bt artifact upload deck.html --kind presentation --retention persistent

# Update an existing artifact in place to keep the same URL and grants
bt artifact upload deck.html --artifact-id <artifact-id> --kind presentation
```

Note: Builder Hub's `Notes` drawer and `Speaker view` currently extract speaker notes from `.pptx` files only, not HTML presentations. If the presenter needs live speaker notes inside Builder Hub today, either supply a Markdown cheat sheet or export a `.pptx` copy with native speaker notes.

Or call `artifact___create` or `artifact___update` through MCP with `content_type: "text/html"`.

### Share and verify access

New artifacts default to `private` with no grants, so nobody else can open the link until you share it.

1. Check current access with `artifact___get` using `include: ["grants"]`.
2. Look up each recipient's `principal_id` with `identity___lookupPrincipals`; never guess IDs.
3. Grant access with `artifact___share`: set `access: "people"` and pass the full `grants` list with `principal_type: "user"`, `principal_id`, and `role: "view"`.
4. Check retention: `temporary` artifacts expire after 90 days by default, so pass `--retention persistent` for decks people keep.
5. Remind recipients they must sign in to Builder Hub to open the link, and verify the returned grant timestamp before sending the URL.

## PowerPoint

When the user asks for an editable `.pptx` file, route file creation and editing mechanics to the `pptx` skill. Apply the slide dimensions `13.33 x 7.5 in`, colors, and fonts (`Consolas` and `Aptos` or `Arial` when embedding is unavailable) from `../../ops-console-design/references/slides-docs-spreadsheets.md`.

## PNG export for Slack or phone

Skip local PNG screenshots unless the user asks for images or a Slack DM drop. If they ask, follow these rules to avoid blank or stale frames:

1. **Always use a fresh background tab.** Never capture from a visible tab that the user scrolled, because Chrome stops painting scrolled off-screen layers and saves blank grey PNGs.
2. **Emulate the exact canvas.** Set viewport `1920x1080`, `deviceScaleFactor: 1`, and `reducedMotion: "reduce"` before loading.
3. **Use the clip-outside-viewport trick if element captures lag.** Scroll to `(0, 0)`, query each `section.slide` absolute `y` offset, and capture with `clip: { x: 0, y: slideTop, width: 1920, height: 1080 }`.
4. **Force a fresh paint if a file repeats bytes.** Compare byte sizes across all slides; if two slides are identical or suspiciously small, recapture the stale slide with `height: 1081` to force Chromium to repaint, then inspect at least slide 1 and the last slide by eye.
5. **Verify Slack uploads through the API.** A Slack send counts as done only when `slack_read_channel` returns the message with every uploaded PNG attached. Do not close the upload tab while Slack still shows `Uploading`.
