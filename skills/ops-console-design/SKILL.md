---
name: "ops-console-design"
description: "Alex's Ops Console visual system. Use for ANY visual output: web pages, dashboards, hero headers, slides, Word docs, PDFs, charts, diagrams, spreadsheets, CLI output. Covers brand colors, status colors and motion."
---

# Ops Console design system

Version 2.6 (2026-12-08). One visual system for everything Alex makes. It decides how things LOOK; pair it with the skill or tool that decides how the file is BUILT (`pptx`, `docx`, `pdf`, `ops-console-scenes`, etc.). When they disagree on looks, this skill wins.

Ops Console is a mashup of a command-line terminal and an industrial spec sheet: monospace structure, neutral surfaces, one brand signal color, dashed panels with inverted strip headers. Dense, calm, precise, never decorated.

## References

**Load ONLY the reference that matches your target; skip unused files.** Standard web dashboards, panels, alerts, status pills, forms, and modals need **zero** reference reads — everything is in this file.

| Read ONLY when your task explicitly needs | File |
|---|---|
| Hand-built SVG charts, categorical/sequential/diverging palettes, or Mermaid diagrams | [references/charts-diagrams.md](references/charts-diagrams.md) |
| Motion tokens/keyframes/patterns, full View-Transitions Theme Toggle HTML/CSS/JS, or custom OKLCH `derive()` | [references/motion-theme-toggle.md](references/motion-theme-toggle.md) |
| Slides, Word docs, PDFs, Spreadsheets, Blog/long-form, Social/Email/README playbooks | [references/slides-docs-spreadsheets.md](references/slides-docs-spreadsheets.md) |
| Tailwind, Marp/Slidev, Grafana, CLI output, Logos/co-branding, Lucide icons, extra nav/form widgets | [references/developer-targets.md](references/developer-targets.md) |

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call carries the whole round. The recommended option goes first, and its description carries the why. Do not add a "type your own answer" option: the tool adds it. A decision with one plausible answer is not a question, so decide it and say why. Where this skill defines its own review or answer format, that format wins. If the host has no question tool, use `❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

## Before you build: settle three things

1. **Brand.** Default is `ops-orange`. For an employer or product, use that preset below; for an unlisted company, ask for the hex or derive from the one Alex gives. Never guess a company's brand color silently.
2. **Medium.** Web/hero (below), or load the matching reference above.
3. **Theme.** Web follows the viewer (always build light and dark). Slides default to light (dark for dim rooms or when asked). Word, PDF, and spreadsheets are paper-white.

State which brand and theme you used in one line when you deliver.

## The five rules

1. **Neutral first.** Almost everything is ink on gray, near-black, or paper. Never tint body text.
2. **One signal.** The brand color marks what is live, active, or next. One signal hue per piece.
3. **Mono for structure, sans for reading.** JetBrains Mono for headings, labels, tables, numbers, code, controls. Inter for any prose longer than a paragraph.
4. **Status is fixed and never alone.** Status colors do not change with the brand and always ship with a symbol and a word.
5. **Flat.** No blurred shadows, gradients, or glass. Depth comes from surface steps and borders.

## Neutral tokens

| Token | Light | Dark | Paper (docs) | Use |
|---|---|---|---|---|
| background | #EAEAE7 | #0D0E0F | #FFFFFF | Page ground, input fill |
| dot | #C9C9C5 | #25272A | none | 1px dot grid, 22px pitch, only on a `.dots` band (hero, cover, empty canvas). Never behind prose, tables, or stat tiles |
| surface | #F5F5F2 | #151719 | #FFFFFF | Panels, bars, buttons |
| sunken | #E0E0DC | #090A0B | #F0F0ED | Code, logs, tracks, disabled inputs |
| text | #141414 | #E3E5E8 | #141414 | Body text; fill of strips and primary buttons |
| text-muted | #575757 | #8D939B | #575757 | Labels, hints, secondary text |
| line | #141414 | #454A52 | #141414 | Panel and control borders |
| line-soft | #C4C4BF | #2A2D32 | #C4C4BF | Row rules, gridlines, dividers |

## Brand switching

Six values per brand: light and dark `signal` (fills/marks), `signal-ink` (signal text), and `on-signal` (text on signal fill). Paper uses light values.

| Brand | Base hex | Light signal / ink / on | Dark signal / ink / on |
|---|---|---|---|
| ops-orange (default, personal) | #DA4800 | #DA4800 / #A22B00 / #111111 | #FF8642 / #FF9960 / #111111 |
| chamberlain | #00539B (placeholder) | #00539B / #00539B / #FFFFFF | #5CA2F0 / #69AFFE / #111111 |
| myq | #00A3E0 (placeholder) | #108FC4 / #0C6C94 / #111111 | #1BABE9 / #32B8F6 / #111111 |
| red | #D92D20 | #D92D20 / #C8140B / #FFFFFF | #F66E5D / #FB8371 / #111111 |
| amber | #C27803 | #BD760A / #8F5702 / #111111 | #D78B2A / #E4983A / #111111 |
| green | #1F9D55 | #199A52 / #05743A / #111111 | #44B86F / #53C57B / #111111 |
| teal | #0E9488 | #0E9488 / #0C7066 / #111111 | #41B3A6 / #50C0B3 / #111111 |
| cyan | #0891B2 | #0891B2 / #056E88 / #111111 | #3BAECF / #4BBADD / #111111 |
| blue | #2563EB | #2563EB / #1C59E0 / #FFFFFF | #6A9BFD / #7FA9FD / #111111 |
| indigo | #4F46E5 | #4F46E5 / #4F46E5 / #FFFFFF | #8792FF / #96A2FE / #111111 |
| violet | #7C3AED | #7C3AED / #7936E9 / #FFFFFF | #A486FD / #AF98FE / #111111 |
| pink | #DB2777 | #DB2777 / #C30265 / #FFFFFF | #F06A99 / #F67FA6 / #111111 |
| graphite | #52525B | #52525B / #52525B / #FFFFFF | #9D9DA7 / #AAAAB4 / #111111 |

- **Default primaries:** when Alex names a color (`teal`, `blue`, etc.), use that row as is.
- **Placeholders:** `chamberlain` (#00539B) and `myq` (#00A3E0) are unconfirmed approximations; always flag that when using them, and if Alex supplies an official hex, re-derive and report the six values.
- **Custom brand derivation (OKLCH):** keep hue, darken light signal to >=3:1 on #EAEAE7 and light ink (L<=0.55) to >=4.8:1; lighten dark signal (L>=0.70, C<=0.17) to >=6:1 on #151719 and dark ink (+0.04 L, C<=0.15); `on-signal` is #111111 or #FFFFFF by higher contrast. Run the JS `derive()` helper in `references/motion-theme-toggle.md` only when adding an unlisted brand (do not eyeball; keep `ops-orange` hand-tuned).
- **Signal placement:** goes on prompt `>`, heading `##`, cursor block `█`, LED dots, single-series chart bars/lines, meter fills, toggle-on, strip note after `//`, links, `In progress` pill (ink), callout bar, cover/brand-hero fills. Never on body text, panel fills, table text, or status meanings.
- **Opposite-theme strip signal:** on an inverted strip or primary button (text-colored fill), use the OTHER theme's signal (`--strip-signal: light-dark(var(--sig-d), var(--sig-l))`).

## Status colors (fixed for every brand)

| Level | Light | Dark | Symbol + word | Meaning |
|---|---|---|---|---|
| info | #4A5568 | #9AA4B2 | `ⓘ INFO //` | Neutral notice. Deliberately gray so it never collides with a blue brand |
| ok | #1A7F37 | #3FB950 | `✓ OK //` | Passed, completed, stable |
| warn | #8A5A00 | #D29922 | `▲ WARN //` | Blocked, degraded, needs attention |
| critical | #C62531 | #F85149 | `✕ ERROR //` | Failed, destructive, irreversible |

Paper uses light values. Status colors are never decoration and never alone (always symbol plus word, even under red/amber/green brands).
- **Alert:** 1px solid status border, ~9% status tint over surface, 3px radius; `symbol KIND //` + one plain sentence (what happened + what to do).
- **Status pill:** pill outline in its text color: `● In progress` (signal-ink on 16% signal tint), `✓ Completed` (ok), `▲ Blocked` (warn), `✕ Failed` (critical), `ⓘ Note` (info), `○ Open` (text-muted).
- **Danger / invalid:** danger button has critical border and text; danger panel gets a critical strip with white text. Invalid input has solid critical border + critical fix message underneath.

## Type

Families: `"JetBrains Mono", ui-monospace, Menlo, Consolas, monospace` and `"Inter", system-ui, -apple-system, "Segoe UI", sans-serif` (Office fallbacks: Consolas/Menlo/Courier New and Aptos/Arial). Uppercase only for `label` and `heading`; numbers right-aligned with `tabular-nums`.

| Role | Family | Web | Treatment |
|---|---|---|---|
| display | Mono 500 | 2.8rem, fluid to 1.6rem | -0.03em tracking. Prefix signal `> `, suffix signal block cursor `█` |
| heading | Mono 500 | 1rem | Uppercase, 0.08em tracking. Prefix signal `## ` |
| body | Inter 400 | 1.05rem / 1.75 | Prose. Max 68ch per line |
| ui | Mono 400 | 0.86rem / 1.65 | Default interface text, table cells, form values |
| label | Mono 500 | 0.7rem | Uppercase, 0.1em tracking. Buttons, strips, field labels, column heads, pills |
| data | Mono 500 | 2rem | Tabular numerals, -0.03em. Stat values, muted smaller unit |
| code | Mono 400 | 0.8rem / 1.6 | Code and logs |

## Shape, borders, spacing, and layers

- **Radii:** only `3px` (containers: panels, inputs, code, alerts) and `pill` / `999px` (buttons, tabs, segments, pills, toggles, meter tracks).
- **Borders:** `1px dashed var(--line)` = resting container; `1px solid` = active/important (focused input, top bar, alert, selected segment, floating layer); `1px dashed var(--soft)` = row dividers.
- **Spacing:** 4px unit (4, 8, 16, 24, 40). Panel padding 18px, panel gap 16px, side gutter >=16px, page max 1120px.
- **Floating layers (flat):** surface fill, `1px solid var(--line)`, `3px` radius, and hard background ring `box-shadow: 0 0 0 3px var(--bg)` (the ONLY permitted box-shadow; never blurred).
  - **Modal:** scrim (light: text at 45%; dark: black at 62%), max 420–560px wide, strip header `Title // kind` with close mark, Inter body, right-aligned actions with safe action first and primary/danger last. Destructive modals use the danger button, NEVER a red strip header.
  - **Menu / popover:** no scrim, >=36px rows, mono ui, muted label shortcuts right, inverted hover, dashed soft separators, critical destructive row. **Tooltip:** inverted, label size, 3px radius, one line. **Toast:** overlay with status border + `symbol KIND // sentence`, bottom corner, one at a time. Stacking: content < sticky bar < menus < modal < toast.

## Core components

- **Panel:** surface fill, dashed line border, 3px radius. Optional flush **strip header**: text fill, bg label text, `Name // note` with note in `--strip-signal`.
- **Buttons (pills, label type):** primary = inverted with `--strip-signal` `$ ` prefix (one per view); secondary = surface + solid line border; brand = signal fill + on-signal text (marketing CTA); danger = critical border + text; disabled = 45% opacity.
- **Tabs:** label links prefixed `~/`; active tab is an inverted pill. **Segmented control:** pill group, solid border, selected inverted.
- **Stat tile:** panel with label, data value + muted unit, muted context line. **Meter:** 8px pill track in sunken, signal fill, name left, value right.
- **Input:** bg fill, dashed border, mono value, label above; focus = solid signal border + soft signal ring. **Toggle:** 46x26 pill, on = signal border/knob + tinted track.
- **Table:** ui text, muted label heads, dashed soft row rules, no zebra, no outer cell borders.
- **Callout:** 3px signal bar left, 10% signal tint, mono text, opens `NOTE //`. **Code / log:** sunken fill, code type, panel with strip; comments muted, keywords signal-ink; logs color only the level word. **Eyebrow:** label line opened by a signal LED dot.
- **Loading:** static sunken skeleton bars, blinking cursor, braille text spinner (`⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`), line-by-line log stream; no shimmer, bouncing dots, or circular spinners.
- **Terminal marks (never ornament):** `> ` page title, `## ` section, `~/` nav, `$ ` primary action, `//` name-from-note separator.

## Playbook: web pages, artifacts, and heroes

```css
:root{
  --mono:"JetBrains Mono",ui-monospace,Menlo,Consolas,monospace; --sans:"Inter",system-ui,-apple-system,"Segoe UI",sans-serif;
  /* brand: swap these six */
  --sig-l:#DA4800; --ink-l:#A22B00; --on-l:#111111; --sig-d:#FF8642; --ink-d:#FF9960; --on-d:#111111;
  --bg:light-dark(#EAEAE7,#0D0E0F); --dot:light-dark(#C9C9C5,#25272A); --surface:light-dark(#F5F5F2,#151719); --sunken:light-dark(#E0E0DC,#090A0B);
  --fg:light-dark(#141414,#E3E5E8); --muted:light-dark(#575757,#8D939B); --line:light-dark(#141414,#454A52); --soft:light-dark(#C4C4BF,#2A2D32);
  --signal:light-dark(var(--sig-l),var(--sig-d)); --signal-ink:light-dark(var(--ink-l),var(--ink-d)); --on-signal:light-dark(var(--on-l),var(--on-d));
  --strip-signal:light-dark(var(--sig-d),var(--sig-l));
  --info:light-dark(#4A5568,#9AA4B2); --ok:light-dark(#1A7F37,#3FB950); --warn:light-dark(#8A5A00,#D29922); --crit:light-dark(#C62531,#F85149);
}
body{background-color:var(--bg);color:var(--fg);font:400 .86rem/1.65 var(--mono)}
.dots{background-image:radial-gradient(var(--dot) 1px,transparent 1.6px);background-size:22px 22px}
@media (prefers-color-scheme: dark){ :root:not([data-theme="light"]){ color-scheme:dark } }
:root[data-theme="dark"]{ color-scheme:dark }
:root[data-mode="light"]{ color-scheme:light }
:root[data-mode="dark"]{ color-scheme:dark }
```

- **Layouts:** sticky top bar (surface fill, solid bottom line, theme toggle at right); dashboards = alert, stat tiles (`auto-fit`, 165px min), 1.6:1 two-column panels stacking below 860px; reading pages = 68ch prose + optional 250px rail; forms = single column <=760px with sticky save bar. Wide tables/code/logs scroll inside their container.
- **Heroes (never full-viewport, no stock imagery):** Console hero (default) = panel on `.dots` band (rest of page plain ground), eyebrow, `> ` display title + cursor (~18ch/line), muted Inter lead (<=56ch), primary + secondary button, optional stat row. Brand-fill hero = signal fill, on-signal text, no dots, 3px radius, marks at ~55% opacity (one per page). Compact banner = eyebrow + title.
- **Theme toggle contract (every web page):** round 36px (44px coarse pointer) sun/moon `<button data-theme-toggle aria-pressed aria-label>`, surface fill, solid border, top-bar right (or `.fixed` top-right). Follows system via `color-scheme` rules above, persists override in `localStorage` (`ops-theme`), animates sun->moon draw without rotation, and uses View Transitions circular reveal (`360ms`, disabled under reduced motion). For full toggle HTML/CSS/JS or motion keyframes, load `references/motion-theme-toggle.md`.

## Accessibility floors

| Floor | Minimum | Floor | Minimum |
|---|---|---|---|
| Screen text / Print / Slides | 11px / 8pt / 20px (1080 canvas) | Touch / Pointer target | 44x44px / 24x24px |
| Touch form input text | 16px | Prose line length | 68ch |
| Body text contrast | 4.5:1 | Marks, borders, large text | 3:1 |

- Focus: 2px signal outline, 2px offset (inputs: solid signal border + ring). Color is never the only signal (symbols + words, underlined prose links, chart labels + table view, diagram text descriptions).
- `prefers-contrast: more`: dashed borders -> solid, `text-muted` -> `text`, `line-soft` -> `line`, remove dot grid. Honor `prefers-reduced-motion` and `forced-colors`. Uppercase via CSS only.

## Voice

Tone and word choice come from `../alex-voice/SKILL.md`. Interface copy: short, literal, low drama. Labels are nouns, buttons are verbs, numbers carry units (`9.5 h`, `46 / 120`), errors state what is wrong and how to fix it, sentence case everywhere.

## Check before delivering

1. One signal hue matching the requested brand; state brand + theme in one line and flag placeholder hexes.
2. Inter for prose (<=68ch); JetBrains Mono for structure; tabular numerals right-aligned.
3. Status colors fixed, always symbol + word; info stays neutral slate.
4. Flat: no blurred shadows, no gradients, only 3px and pill radii; floating layers use `1px solid` + `box-shadow: 0 0 0 3px var(--bg)`.
5. Web ships light + dark (`light-dark()`) with theme toggle; docs/PDF/spreadsheets are paper; slides state theme.
6. One primary button, <=1 cursor and <=1 type-on per view; `.dots` never behind prose, tables, or stat tiles.
7. Charts/diagrams, motion, logos, and accessibility floors (>=11px text, >=44px touch, >=4.5:1 contrast, reduced motion, more contrast) hold.
