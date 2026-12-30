# Ops Console: Slides, Documents, Spreadsheets, Blog, and Other Media

## Playbook: slides

For deck workflow, content rules, HTML generation, Builder Hub upload, and sharing, use the writing skill's [slides workflow](../../writing/references/slides.md).

Design on a canvas 1080px tall. Type sizes stay the same at every ratio; only the layout reflows.

| Format | Canvas | Notes |
|---|---|---|
| 16:9 | 1920x1080 | Default |
| 4:3 | 1440x1080 | Split layouts stack or narrow to one column |
| 1:1 | 1080x1080 | Social card: eyebrow, title, one line of lead, footer |
| 9:16 | 1080x1920 | Vertical: stack everything, center vertically |

Sizes in canvas px (for point-based tools at 13.33in wide, pt = px x 0.5): cover title 104, slide title 76, lead 40, body bullets 42 (never below 32), panel text 30, pills 22, labels and eyebrow 20 to 24, stat value 104, footer 20. Margins: 96 sides, 88 top.

Every slide: dot-grid ground (skip the grid if the tool cannot tile a background image), title with signal `> `, and a footer strip (surface fill, dashed top rule, label type): deck owner left, deck name in signal-ink center, two-digit page number right.

Templates:
1. **Cover:** brand fill, on-signal text, eyebrow, 104 title with a static cursor, one-line lead. No dot grid.
2. **Section:** text-colored fill, background-colored title prefixed `## ` with the mark in the other theme's signal.
3. **Content:** title plus at most 5 bullets in Inter, each led by a signal-ink `→`.
4. **Split:** bullets left (1.2), a panel with strip header right (1): status list, key-value pairs or a small table.
5. **Data:** up to 3 stat tiles, then one single-series chart filling the rest.
6. **Code:** one code panel, at most 14 lines, 26px minimum.
7. **Quote:** mono 60px quote, muted attribution, dashed rule on the left.
8. **Closing:** same as cover, or a console hero with the next step as the title.

One idea per slide. Alerts and pills on slides follow the status rules (symbol plus word).

By output format:
- **Slides artifact / HTML:** use the web tokens directly; scale type with the canvas.
- **PowerPoint (.pptx), Keynote, Google Slides:** set theme fonts to JetBrains Mono (headings) and Inter (body), embed them. When the format cannot embed fonts, use Consolas and Aptos or Arial. Dashed borders use the tool's dash line style at 1.5 to 2pt. Pills are fully rounded rectangles. Put the six brand values and four status colors in the theme palette so recoloring the deck is a palette swap. The cursor is a static block. Slide transitions and builds follow `references/motion-theme-toggle.md`.
- **PDF export:** light theme, static cursor, no hover states.

## Playbook: Word documents

Always paper: white page, #141414 ink, light-theme brand and status values. US Letter with 1in margins unless told otherwise.

| Style | Font | Size | Treatment |
|---|---|---|---|
| Title | Mono 500 | 26pt | Signal `> ` prefix, no cursor |
| Heading 1 | Mono 500 | 11pt | Uppercase, tracked, signal `## ` prefix, 18pt space before |
| Heading 2 | Mono 500 | 10.5pt | Sentence case, no prefix |
| Normal | Inter 400 | 10.5pt | 1.5 line spacing, 8pt after |
| Label / Caption | Mono 500 | 8pt | Uppercase, tracked, muted |
| Table text | Mono 400 | 9pt | Head row: muted label style with a solid 0.75pt rule under it; body rows: dashed soft rules; numbers right-aligned |
| Code | Mono 400 | 8.5pt | #F0F0ED shading, dashed 0.75pt border |

- **Header:** a full-width #141414 band with white label text: `Document name // status` left (status in the dark-theme signal so it shows on black), owner right.
- **Footer:** muted label text: `Owner // classification` left, `Page X of Y` right.
- **First page:** eyebrow (LED dot plus date or team), Title, then a metadata row between dashed rules (Owner, Status, Version).
- **Callout:** left border 2.25pt signal, 9% signal shading, mono 9pt, opens `NOTE //`.
- **Alerts:** 0.75pt border in the status color, 8% shading, symbol plus kind plus `//` plus sentence.
- Links in signal-ink, underlined. No dot grid, no colored headings, no drop caps.
- Define these as real named styles so the document stays editable.

## Playbook: PDFs

Same as Word when it is a document, same as slides when it is a deck. Additionally: light or paper theme only, embed both fonts, static cursor, no dot grid on text pages (it is fine on covers), keep tables and code blocks from splitting across pages, and check that every status color still reads in grayscale because of its symbol and word.

## Playbook: blog and long-form

- **Post header:** eyebrow (date, tag, read time), display title, Inter lead, optional author row.
- **Headings in prose:** h2 = heading style with signal `## `. h3 = mono 500, sentence case, 0.95rem, muted `### ` prefix. No deeper levels.
- **Figures:** image, chart or screenshot inside a panel with a strip header (`fig-02 // what it shows`); caption underneath in muted mono starting `Fig. N.`
- **Pull quote:** 3px signal bar on the left, mono 500 at about 1.15rem. One per post at most.
- **Footnotes:** reference as mono signal-ink `[1]` superscript; notes at the end above a dashed rule in small muted Inter.
- **Post list:** one row per post: ISO date in muted mono, title in text color, tag and read time in muted label, one Inter line of summary; dashed soft rules between rows.
- Prose links are signal-ink and underlined. 68-character measure. Optional contents rail on wide screens. Previous and next links at the end as buttons.

## Playbook: spreadsheets

Always paper. JetBrains Mono 10pt throughout (fallback Consolas). Gridlines off.

- **Title cell:** mono 500 13pt with a signal `> ` prefix in A1; one empty row before the table is not needed.
- **Header row:** #141414 fill, white bold 8pt uppercase tracked text, frozen. Freeze the first column when it holds names.
- **Body rows:** dashed #C4C4BF bottom borders, no banding.
- **Numbers:** right-aligned, explicit formats (`#,##0`, `#,##0.0`, `0.0%`), units in the header not the cell. Negatives in critical red with a minus sign. Show the sign on deltas (`+0.5`).
- **Input cells** (meant to be edited): #F0F0ED fill. Formula cells: no fill.
- **Total row:** solid 0.75pt top border, bold.
- **Status cells:** symbol plus word in the status color with a light tint of it as fill (ok #EEF6F0, warn #F8F2E6, critical #FBECEC), applied by conditional formatting on the word.
- Signal appears only in the title mark, the sheet tab color and single-series charts. Charts follow `references/charts-diagrams.md`.

## Playbook: everything else

- **Social / Open Graph card:** 1200x630 or the 1:1 slide. Eyebrow, title, one line, footer strip.
- **Diagrams:** see `references/charts-diagrams.md`. In short: surface-filled boxes, mono labels, line-colored arrows; only the active path or node uses signal; status nodes use status colors with a symbol.
- **Email:** paper rules, system mono and sans fallbacks, one brand button at most.
- **README / Markdown:** no custom color available, so carry the system through structure: use sentence-case headings, tables for specs, fenced code, and status as symbol plus word.
- **Anything new:** build it from panels, strips, labels and one signal, and it will match.
