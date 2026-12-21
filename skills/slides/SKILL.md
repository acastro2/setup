---
name: slides
description: "Build executive, impact, adoption/demo, CTO/exec, and quarterly review slide decks end to end: storytelling, source verification, audience check, tight plain-English copy, custom visuals and image generation, Builder Hub HTML slides upload, and sharing. Use for slides, deck, presentation, adoption deck, impact deck, CTO/exec deck, quarterly review, or Builder Hub slides; for .pptx file mechanics use pptx."
---

# Slides

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call carries the whole round. The recommended option goes first, and its description carries the why. Do not add a "type your own answer" option: the tool adds it. A decision with one plausible answer is not a question, so decide it and say why. Where this skill defines its own review or answer format, that format wins. If the host has no question tool, use `❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

This skill owns deck workflow, content discipline, HTML assembly, and delivery. Pair it with sibling skills for the parts they own:

| Concern | Skill |
| --- | --- |
| Prose tone and plain wording | [alex-voice](../alex-voice/SKILL.md) |
| Visual tokens, slide sizes, colors | [ops-console-design](../ops-console-design/SKILL.md) |
| Isometric system drawings | [ops-console-scenes](../ops-console-scenes/SKILL.md) |
| `.pptx` file creation and edits | `pptx` |

When Alex asks for a `.pptx` or gives one to edit, this skill still owns the content: run the exec-deck rules and the pre-share checklist, then build the file with `pptx`. `pptx` is synced from claude.ai, so never copy or rename it here.

Default target is **Builder Hub slides**: self-contained HTML with `<section class="slide">` elements at `1920x1080`. Builder Hub detects 2 or more slides as a `presentation` artifact, renders PNGs server-side, and provides PDF export.

## References

- Read [references/storytelling.md](references/storytelling.md) before drafting any adoption, demo, engineering, or storytelling deck (specific beats anything, pain-first, analogies, 1-2-3 steps, zero internal jargon).
- Read [references/visuals-and-images.md](references/visuals-and-images.md) before generating images (`tools.generate_image`), drawing inline SVGs/sprites, or embedding offline assets for Builder Hub.
- Read [references/exec-deck.md](references/exec-deck.md) before drafting any CTO, executive, impact, or quarterly review deck.
- Read [references/export-and-share.md](references/export-and-share.md) before uploading, sharing, exporting `.pptx`, or capturing PNGs for Slack.
- Run [assets/deck-template.py](assets/deck-template.py) to generate `section.slide` HTML from a JSON spec (`--example` writes a sample deck).

## One-shot workflow

Run these eight steps in order on every deck:

1. **Gather data with sources.** Pull numbers from primary sources (git logs, prod logs, M365, Jira), never stale summaries. Refresh on the day you share and record each "as of" timestamp.
2. **Confirm audience, goal, and story arc.** Look up the recipient and sponsor in M365 or the directory before drafting. State who the deck is for, who presents it, and the 1–2 concrete things the audience should walk away ready to do or decide.
3. **Draft tight, jargon-free copy.** For adoption/demo decks, follow `references/storytelling.md` (pain-first, real-world analogy, 1-2-3 walkthroughs with concrete examples, zero internal plumbing names). For exec/impact decks, follow `references/exec-deck.md`. Leave unconfirmed dates, owners, or goals empty or marked `[PLACEHOLDER]`.
4. **Build visuals and HTML.** Pick the right visual per `references/visuals-and-images.md` (`tools.generate_image` for custom illustrations, inline SVG for flat/minimal/pixel art, `ops-console-scenes` for isometric systems). Embed all images and custom fonts as base64 `data:` URIs. Run `assets/deck-template.py` or a custom HTML generator producing `1920x1080` `<section class="slide">` elements.
5. **Upload as presentation and inspect every rendered slide.** Run `bt artifact upload deck.html --kind presentation --retention persistent` (or `--artifact-id <id>` to update in place). Download and visually inspect **every** rendered slide PNG from `bt artifact get <id> --include preview` (no clipped text, no empty card voids, no broken font glyphs, balanced headings above `1022` px).
6. **Review against the brief.** Re-check every slide against the sponsor's original ask (or run `@reviewer`) to strip leftover jargon, weak analogies, or cherry-picked numbers before sharing.
7. **Share.** Inspect grants with `artifact___get`, resolve user IDs with `identity___lookupPrincipals`, and call `artifact___share` with `access: "people"` and explicit viewer grants.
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
