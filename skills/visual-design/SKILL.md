---
name: visual-design
description: "Use for visual work: UI polish and design, decks, styled docs, charts, illustrations and isometric scenes. Starts from the explicit request, then the product's own components, brand and typography, and uses the local Ops Console look only for work without a visual system. Points normal UI polish and interface review to the installed steered impeccable, generic AI-looking UI cleanup to unslop, one-object work to anatomy, relationships to diagrams, words to writing, and code to coding. Not for backend work, code architecture, or private text."
---

# Visual design

Follow the requested style first. Otherwise inspect the product's components, colors, typography and spacing. Reuse them, even on Alex's own products. Fill gaps without changing the product's look. Use Ops Console for unbranded work or when Alex asks for it.

Load each missing skill once. Never call back the skill that sent the work here. A plain chat diagram needs only `diagrams` unless Alex asks for styling.

## Trigger

| Use this skill | Do not use this skill |
| --- | --- |
| UI screens, components, dashboards, forms, and pages | Backend work, APIs, schemas, or data logic |
| Decks, styled documents, PDFs, Word docs, and spreadsheets | Code architecture or refactor decisions |
| Charts, illustrations, icons, and isometric scenes | Private replies, notes, or terminal reports |
| Look and feel review of an existing surface | Implementation with no visual choice |

## Load only the roles you need

| Need | Load |
| --- | --- |
| Shared words: UI labels, microcopy, docs, slide copy, PR descriptions | [writing](../writing/SKILL.md). Never load it for private replies to Alex |
| Any code write or change | [coding](../coding/SKILL.md) before the first edit. In a review-only task, do not edit |
| Relationships, flows, architecture, state, or sequence structure | [diagrams](../diagrams/SKILL.md) for structure and facts. Keep chart and scene styling here |
| Normal UI polish, design, layout, and interface review | Installed steered `impeccable` |
| Generic AI-looking UI cleanup (`unslop`) | Installed steered `unslop` |
| One crafted isometric object with a turnable camera | Installed steered `anatomy` |
| Interactive or standalone diagram artifact | `archify` through `diagrams`, only when Alex asks or `diagrams` finds the work eligible |

Use the installed specialists, not their raw upstream sources. Plain shared text needs only `writing`. Private text and backend work without a visual choice need neither skill.

## Ceiling pass

For a new Persuade or Experience surface only (landing page, marketing site, portfolio), after the build run `impeccable` animate, then overdrive where Alex picks from two or three directions, then polish. Operate and Read surfaces stop at the craft floor. This keeps the ceiling pass Alex set.

## Permission

Never generate an image or video (including deck art), post, upload, publish, or share unless Alex asks for that exact action. A draft or a deck build is not permission.

## Broad evidence

For requests to cover many distinct surfaces, themes, or viewports (even in one large screen set), use the shared [read-only swarm protocol](../prompting/references/swarm.md): split lanes by surface, theme, or viewport, then one `smart` synthesis. Keep the product's components, brand, and typography first, and check accessibility in each supported theme. No image or video generation. A narrow visual task stays direct.

## Local guides

Read only the guide or reference the task needs. For a standard dashboard, panel, alert, or form, `guide.md` holds the needed rules.

| Need | Read |
| --- | --- |
| Full local Ops Console system: tokens, brands, status, type, components, accessibility | [guide.md](guide.md) |
| Hand-built SVG charts, palettes, or diagram marks | [charts guide](references/charts-diagrams.md) |
| Motion tokens, theme toggle, or brand derivation | [motion and theme](references/motion-theme-toggle.md) |
| Slides, Word, PDF, spreadsheet, blog, and other media playbooks | [media playbooks](references/slides-docs-spreadsheets.md) |
| Tailwind, Marp, Grafana, CLI output, logos, and icons | [developer targets](references/developer-targets.md) |
| Animated isometric scenes, icon mode, and stills | [scenes guide](scenes/guide.md) |

PR descriptions keep [the canonical PR standards](../writing/references/pr-description.md); diagram patterns for a PR come from `diagrams`.

## Check before delivering

1. The explicit request and the product's identity (components, brand, typography) came first, even for Alex's own products; fill only missing design decisions without restyling. Ops Console appears only when no visual system exists or Alex explicitly asks for it.
2. Shared copy, including UI labels, passed `writing`; no private reply loaded it.
3. Code was written or changed only after `coding`, and a review-only task changed no files.
4. Check accessibility in each supported theme. Use one signal hue for Ops Console.
5. Every role loaded once, no skill loop, and no unasked image, video, post, upload, publish, or share.
