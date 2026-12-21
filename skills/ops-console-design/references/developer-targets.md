# Ops Console: Developer Targets, Extended Components, Logos, and Icons

## Developer targets

**Tailwind:** point colors at the CSS variables so themes and brands switch at runtime.

```js
theme: { extend: {
  colors: { bg:'var(--bg)', surface:'var(--surface)', sunken:'var(--sunken)', fg:'var(--fg)', muted:'var(--muted)',
    line:'var(--line)', soft:'var(--soft)', signal:'var(--signal)', 'signal-ink':'var(--signal-ink)', 'on-signal':'var(--on-signal)',
    info:'var(--info)', ok:'var(--ok)', warn:'var(--warn)', crit:'var(--crit)' },
  borderRadius: { DEFAULT:'3px', pill:'999px' },
  fontFamily: { mono:['JetBrains Mono','ui-monospace','monospace'], sans:['Inter','system-ui','sans-serif'] },
}}
```

**Marp / Slidev:** build the theme from the slide playbook (`references/slides-docs-spreadsheets.md`). Skeleton:

```css
/* @theme ops-console */
section{background:#EAEAE7;color:#141414;font:400 42px/1.35 Inter,sans-serif;padding:88px 96px}
h1{font:500 76px/1.12 "JetBrains Mono",monospace;letter-spacing:-.03em}
h1::before{content:"> ";color:#DA4800}
h2{font:500 24px "JetBrains Mono",monospace;text-transform:uppercase;letter-spacing:.12em}
code,pre,table{font-family:"JetBrains Mono",monospace}
section.cover{background:#DA4800;color:#111111}
```

Swap the two signal hexes for the brand.

**Grafana:** dark theme. Series colors by override in categorical order (dark values). Thresholds use the dark status colors. Stat values stay text-colored unless a threshold fires. Panel titles in sentence case with `// note`.

**Terminal / CLI output:**
- Default text stays the terminal default. Muted = bright black (90). ok = green (32), warn = yellow (33), error = red (31), info = bright black.
- Brand signal as truecolor (`\x1b[38;2;R;G;Bm`, dark-theme signal) for the `>` prompt and `##` section marks only; fall back to bold default when truecolor is unavailable.
- Color only the level word, never the whole line. Pad level words to five characters so messages align: `✓ OK   `, `▲ WARN `, `✕ ERROR`. ASCII fallbacks: `[ok]`, `[warn]`, `[err]`.
- Honor `NO_COLOR` and disable color when output is not a TTY. End with a muted one-line summary (`-- 2 planned, 1 blocked in 0.4s`).

## More components

- **Empty state:** panel with a muted mono glyph `[ ]`, a one-line mono headline, one Inter sentence saying how to fill it, and one primary button.
- **Loading:** label line with the blinking cursor (`Fetching transcript █`), a progress meter when progress is known, and static sunken skeleton bars of varied width. A text spinner and a line-by-line log stream are the loading motions (see `references/motion-theme-toggle.md`). No shimmer, no bouncing dots, no circular spinners.
- **Sidebar navigation:** uppercase muted group labels; items 40px tall with icon, name and optional muted count on the right; the active item has a 3px signal bar on the left, background fill and text color.
- **Breadcrumbs:** path style `~ / registrar / courses / sys-240`, muted with soft slashes, last segment in text color.
- **Pagination:** two-digit numbers, current page an inverted pill, arrows in outlined circles, ellipsis in muted.
- **Checkbox:** 18px square, 3px radius, solid line border; checked = text-colored fill with a background-colored check. **Radio:** 18px circle; selected = signal dot inside.
- **Date picker:** input shows ISO `YYYY-MM-DD` in mono with a calendar icon; the popover is an overlay with a 7-column mono grid, today in a dashed ring, selected day an inverted pill, other-month days faded.
- **File upload:** dashed drop zone on sunken with an upload icon, `Drop a file or browse`, and the limits in muted text; each file is a row with name, size and a status pill.
- **Figure card:** a panel (surface, dashed line, 3px radius) for one drawing: scene, diagram or chart. Label type in the four corners: `Fig n` top left, title top right, a note bottom left, a live readout bottom right in ui type. The `ops-console-scenes` skill ships it as `.fig`.
- **Steps:** numbered circles joined by a dashed line; done = text-colored fill with a check, current = 2px signal ring with the number in signal-ink, upcoming = dashed ring and muted label.

## Logos and co-branding

- Never redraw, recolor, stretch or approximate a company logo. If no logo file was provided, use a text lockup (circle mark with initials in signal plus the name in mono) and say so.
- **Slots:** top bar = full-color logo at the left, 20 to 24px tall. Cover slide and brand hero = reversed (single-color) logo top left. Document header band = reversed logo at the right. Footers carry the name in text, not the logo.
- Clear space of half the logo height on every side; never place a logo directly on the dot grid without a surface behind it.
- A brand's second color may appear only on cover accents. It never replaces a status color and never joins the UI.
- Co-branding personal and employer work: use the employer's signal; the Ops Console structure carries the personal identity. Never show two signal hues.

## Icons

- Set: **Lucide**, outline only, drawn on a 24px grid with `stroke-width: 1.5`, round caps and joins, `stroke: currentColor`, no fill.
- Sizes: 16px inline with labels and in buttons, 20px in navigation, 24px standalone.
- Icons take the color of their text. Only the active navigation item's bar is signal; icons are not signal-colored.
- Status keeps its text symbols (✓ ▲ ✕ ⓘ ● ○); do not swap them for icons.
- Icon-only buttons need an accessible label and a 44px touch target.

## Changelog

- **2.6 (2026-12-08):** split monolithic SKILL.md into lean core + on-demand `references/` (`charts-diagrams.md`, `motion-theme-toggle.md`, `slides-docs-spreadsheets.md`, `developer-targets.md`); clarified `prefers-reduced-motion` spinner completion state.
- **2.5 (2026-12-02):** figure card component; a scene counts as one looping element. `ops-console-scenes` 1.2 now takes its type, lines, status, overlays and timings from this skill.
- **2.4 (2026-12-02):** pointer to the `ops-console-scenes` skill for isometric scenes and photo blending.
- **2.3 (2026-11-30):** chart system: form picker, nine-part anatomy, mark specs, 22 chart types (core, small figures, ops, flow), four states, access rules. Gridlines change from dashed to solid so that dashes can mean threshold or plan.
- **2.2 (2026-11-29):** theme toggle on every web page: sun and moon icon button with draw motion, circular page reveal, system-following behavior, placement rules and the full snippet.
- **2.1 (2026-11-29):** motion system: four jobs, duration and easing tokens, limits, signature patterns (type-on, boot sequence, count-up, chart draw, LED pulse, marching dashes, row flash, overlay and control motion, log-stream loading), rules per medium and reduced motion. Replaces the old "motion is minimal" rule.
- **2.0 (2026-11-29):** default primaries for every hue; chart colors (categorical, sequential, diverging); diagram language and Mermaid theme; layered UI; empty, loading, navigation, selection, date, file and step components; logo slots and co-branding; Lucide icons; Tailwind, Marp, Grafana and CLI targets; blog and spreadsheet playbooks; accessibility floors; label size raised to 0.7rem.
- **1.0 (2026-11-29):** tokens, brand switching, status colors, type, components, playbooks for web, hero headers, slides, Word and PDF.
