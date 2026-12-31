---
name: visual-design
description: "Route visual work: UI, decks, styled docs, charts, illustrations and isometric scenes. Starts from the explicit request, then the product's own components, brand and typography, and uses the local Ops Console look only for work without a visual system. Points UI, cleanup, one-object and interactive work to the installed steered specialists, words to writing, code to coding, and relationships to diagrams. Not for backend work, code architecture, or private text."
---

# Visual design

Decides how visual work looks. Start from the explicit request. Keep the product's existing components, brand, and typography unless the request changes them; product identity wins even for Alex's own products. Fill only missing design decisions and never restyle an existing surface. An explicitly requested style wins. Use Ops Console only when the work has no visual system or Alex explicitly asks for it. Never re-skin an existing product with Ops Console.

Load only the other skill the task needs, once, and never call back a skill that loaded this one. A plain chat diagram stays light: leave structure with `diagrams` and skip visual styling unless Alex asks for it.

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
| Relationships, flows, architecture, state, or sequence structure | `diagrams` for structure and facts. Chart and scene styling stays local in this skill |
| UI design, layout, and interface review | Installed steered `impeccable` |
| AI-looking UI cleanup | Installed steered `unslop` |
| One crafted isometric object with a turnable camera | Installed steered `anatomy` |
| Interactive or standalone diagram artifact | `archify` through `diagrams`, only when Alex asks or `diagrams` finds the work eligible |

Use the installed steered copies of these specialists. Do not copy them or rebuild their output. Load `writing`, `coding`, and `diagrams` only when the other applicable job is missing, once each. Do not load back a skill that sent the work here, and do not loop. Skip heavyweight tools on plain writing: plain text goes to `writing` alone, and backend design with no visual choice stays out.

## Ceiling pass

For a new Persuade or Experience surface only (landing page, marketing site, portfolio), after the build run `impeccable` animate, then overdrive where Alex picks from two or three directions, then polish. Operate and Read surfaces stop at the craft floor. This keeps the ceiling pass Alex set.

## Permission

Never generate an image or video (including deck art), post, upload, publish, or share unless Alex asks for that exact action. A draft or a deck build is not permission.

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
4. One signal hue, light and dark themes where the product needs them, and the guide's accessibility floors hold.
5. Every role loaded once, no skill loop, and no unasked image, video, post, upload, publish, or share.
