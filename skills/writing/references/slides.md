# Slides

This reference owns the deck workflow, content discipline, HTML assembly, and delivery when Alex asks for an actual deck: build it, and only when he explicitly asks, upload, export, or share. For deck copy only (titles, bullets, slide wording), stop at the deck copy references and the voice check. Do not build, upload, export, or share anything. Pair it with sibling references for the parts they own:

| Concern | Reference |
| --- | --- |
| Prose tone and plain wording | [Writing voice core](voice.md) |
| Visual tokens, slide sizes, colors | [visual-design](../../visual-design/guide.md) |
| Relationship diagrams (architecture, flow, sequence) | [diagrams](../../diagrams/SKILL.md) |
| Isometric system drawings | [visual-design scenes](../../visual-design/scenes/guide.md) |
| `.pptx` file creation and edits | `pptx` |

A request to draft, copy, or build a deck never grants permission to upload or share it. Run step 5 (upload) or step 7 (share) only when Alex explicitly asked for that upload or share; ask first otherwise, and do not ask again when he already authorized that exact action.

When Alex asks for a `.pptx` or gives one to edit, this reference still owns the content: run the exec-deck rules and the pre-share checklist, then build the file with `pptx`. `pptx` is synced from claude.ai, so never copy or rename it here.

Default target is **Builder Hub slides**: self-contained HTML with `<section class="slide">` elements at `1920x1080`. Builder Hub detects 2 or more slides as a `presentation` artifact, renders PNGs server-side, and provides PDF export.

## References

- Read [deck storytelling](deck-storytelling.md) before drafting any adoption, demo, engineering, or storytelling deck (specific beats anything, pain-first, analogies, 1-2-3 steps, zero internal jargon).
- Read [deck visuals and images](deck-visuals-and-images.md) before generating images (`tools.generate_image`, only when Alex explicitly asks for an image or video), drawing inline SVGs/sprites, or embedding offline assets for Builder Hub.
- Read [exec deck](deck-exec.md) before drafting any CTO, executive, impact, or quarterly review deck.
- Read [deck export and share](deck-export-and-share.md) before uploading, sharing, exporting `.pptx`, or capturing PNGs for Slack.
- Run [deck template](../assets/deck-template.py) to generate `section.slide` HTML from a JSON spec (`--example` writes a sample deck).

## One-shot workflow

Run these eight steps in order on every deck:

1. **Gather data with sources.** Pull numbers from primary sources (git logs, prod logs, M365, Jira), never stale summaries. Refresh on the day you share and record each "as of" timestamp.
2. **Confirm audience, goal, and story arc.** Look up the recipient and sponsor in M365 or the directory before drafting. State who the deck is for, who presents it, and the 1–2 concrete things the audience should walk away ready to do or decide.
3. **Draft tight, jargon-free copy.** For adoption/demo decks, follow `references/deck-storytelling.md` (pain-first, real-world analogy, 1-2-3 walkthroughs with concrete examples, zero internal plumbing names). For exec/impact decks, follow `references/deck-exec.md`. Leave unconfirmed dates, owners, or goals empty or marked `[PLACEHOLDER]`.
4. **Build visuals and HTML.** Pick the right visual per `references/deck-visuals-and-images.md` (`tools.generate_image` only when Alex explicitly asks for an image or video, inline SVG for flat/minimal/pixel art, `diagrams` for relationship diagrams, the `visual-design` scenes guide for spatial isometric systems). Embed all images and custom fonts as base64 `data:` URIs. Run `assets/deck-template.py` or a custom HTML generator producing `1920x1080` `<section class="slide">` elements.
5. **Upload as presentation, only when Alex explicitly asked to upload it, and inspect every rendered slide.** Run `bt artifact upload deck.html --kind presentation --retention persistent` (or `--artifact-id <id>` to update in place). Download and visually inspect **every** rendered slide PNG from `bt artifact get <id> --include preview` (no clipped text, no empty card voids, no broken font glyphs, balanced headings above `1022` px).
6. **Review against the brief.** Re-check every slide against the sponsor's original ask (or run `@reviewer`) to strip leftover jargon, weak analogies, or cherry-picked numbers before sharing.
7. **Share, only when Alex explicitly asked to share it.** Inspect grants with `artifact___get`, resolve user IDs with `identity___lookupPrincipals`, and call `artifact___share` with `access: "people"` and explicit viewer grants.
8. **Report with links.** Return the Builder Hub artifact URL, the "as of" window for every metric, any caveats or exclusions, and any remaining `[PLACEHOLDER]` items.

## Pre-share checklist

Run this check before handing any deck link to Alex or a recipient:

- [ ] Audience name, role, and title verified against M365 or directory.
- [ ] Every metric tied to a primary source with an explicit "as of" date; no cherry-picked rankings.
- [ ] Estimates lead with the floor; spend attribution is strict with untied remainder shown.
- [ ] Sponsor vision and asks kept verbatim unless a rewrite was requested.
- [ ] No invented dates, owners, or next steps; gaps left blank or highlighted as `[PLACEHOLDER]`. Do not fill next steps from leftover facts (hiring, rejected proposals, open threads).
- [ ] Storytelling check (adoption/demo decks): leads with the pain, 1–2 discrete offers instead of "it can do anything", pure real-world analogy, 1-2-3 steps with real examples, and zero internal plumbing/schema jargon.
- [ ] Slide copy passes: claim-with-number title (decision title on next-steps, goals and ask slides), 1 big stat per panel, 3 to 4 short bullets max, no paragraphs, no empty vertical voids inside cards.
- [ ] Visuals match the deck's style (generated images, inline SVG, or at most one isometric scene per slide with `>= 16` px tiles), all assets/fonts inlined as `data:` URIs, and every custom font glyph renders cleanly.
- [ ] Every rendered slide PNG inspected at `1920x1080` (above `1022` px footer line, balanced headings, no clipped text).
- [ ] Builder Hub `artifact___share` grants verified for every intended viewer (not left `private`).
- [ ] If Slack PNGs were requested, `slack_read_channel` confirms the posted message with all files attached.
