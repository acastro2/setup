# Ops Console: Charts and Diagrams

## Charts

Charts are hand-built SVG drawn from the tokens, with no chart library, so the look holds in any page or artifact. Draw from the container's real width and redraw when it changes (ResizeObserver). Never scale a fixed viewBox: text must stay at its true size.

### Pick the form

Start from what the reader has to do. Sometimes the answer is a number, not a chart.

| The reader needs to | Use | Avoid |
|---|---|---|
| Read one number | Stat tile, with a sparkline when the trend matters | A one-bar chart |
| See a trend over time | Line. Area for a single series | Bars past about 20 points |
| Compare amounts | Bars. Horizontal when names are long or ranked | Donut |
| Compare two or three series side by side | Grouped bars | Two y-axes |
| See how one whole splits | Segmented bar, up to six parts | Pie; donut for close values |
| See a split change over time | Stacked bars | Stacked lines |
| Check one value against limits | Meter. Gauge when it has warn and critical lines | A gauge per table row |
| Find a relationship | Scatter | Two lines on two scales |
| See the spread of values | Histogram, or percentile bands over time | An average line alone |
| See when things were healthy | Status timeline. Uptime strip for many days | A line of ones and zeros |
| Follow steps or flow | Funnel for steps in order. Sankey for many-to-many | Sankey for a simple sequence |
| See size within groups | Treemap | Nested pies |
| See a plan over time | Roadmap bars with a today line | A calendar screenshot |

### Anatomy

Every chart sits in a panel and is built from the same nine parts.

1. **Strip header:** `Name // note`, with the unit on the right. Units never go on tick labels.
2. **Legend:** always present for two or more things. Top left, above the plot. Swatch plus name in text color. A single series has no legend; the header names it.
3. **Gridlines:** solid hairlines in line-soft, three to six, on round numbers.
4. **Baseline:** one solid line in line color at zero. Bars always start from it.
5. **Threshold:** 1.25px dashed line in its status color, labelled at the right end with symbol and value (`▲ warn 250`). The stretch where the series is over the warn line may carry a 10% warn tint.
6. **Marker:** a 1px dotted vertical line in text color with a small uppercase label on a surface chip, for events such as deploys.
7. **Direct label:** only the latest or most important value, in text color, 11px mono 500.
8. **Tooltip:** inverted chip on hover or focus. It adds detail and never holds the only copy of a value.
9. **Table view:** the same numbers in a table, one click away (`details` under the chart).

Dashes carry meaning: a dashed line is a threshold or a plan. Gridlines are never dashed.

### Marks

| Mark | Spec |
|---|---|
| Bar | At most 24px thick. 4px rounded data end, square at the baseline. 2px surface gap between touching bars and stacked segments |
| Line | 2px, round joins. End dot r 4.5 with a 2px surface ring |
| Area | The series hue at 10% opacity under a normal 2px line |
| Band | The series hue at 16% between two bounds |
| Point | r 4.5 with a 2px surface ring. Hover target at least 24px |
| Ribbon (Sankey) | Source color at 40% |
| Track (gauge, ring, meter) | line-soft |
| Axis text | 10px mono, text-muted |
| Big figure | 26px mono 500, in the middle of a donut, gauge or ring |
| Annotation | 9px mono 500, uppercase, tracked, on a surface chip |

- Text never takes the series color. Inside a colored fill it is white or #111 by the fill's lightness: white on blue, violet and pink; #111 on teal and orange.
- Sizes: small 120px tall, standard 210px, tall 240 to 320px. Left margin 24 to 34px for ticks, bottom 22px for labels.
- Numbers: plain ticks under 10,000, compact above (10K, 1.2M), one style per axis. Times as `14:00`, `W48`, `11-28`.
- Label only what fits. A label that does not fit inside a mark moves outside it or goes to the tooltip; never clip it.

### Types

Core:
- **Line:** up to five series in the fixed colors, end dots, names at the line ends when there is room.
- **Area:** one series only. Wash plus line plus end label.
- **Grouped bars:** two or three series per period, 2px apart. A reference series such as a target goes text-muted so the real one stands out in signal.
- **Stacked bars:** fixed colors bottom to top in legend order, only the top segment rounded, total labelled on the latest bar.
- **Horizontal bars:** ranked largest first, one color, name right-aligned on the left, value at the tip, 16px bars on a 30px row.
- **Segmented bar (default for part of a whole):** one 28px bar, parts 2px apart with 4px corners, share printed inside a part when it fits, legend above. Up to six parts.
- **Donut:** only when a ring is asked for. Up to five parts, 20px ring with small gaps, starts at 12 o'clock, total as the big figure in the middle. Never a pie.
- **Scatter:** points in signal, both axes named, at most three series, an optional solid trend line in text-muted.
- **Heatmap:** the four-step brand scale, 2px gaps, sunken for zero, a Less to More scale legend.

Small figures (no axes, no legend):
- **Sparkline:** 1.5px line in text-muted with the last point as a signal dot. In stat tiles and table cells.
- **Meter:** see Components in `guide.md`. Use a meter list for several ratios.
- **Gauge:** a half ring for one value with limits. 14px track, value arc in the color of its current state, tick marks at the warn and critical values, big figure, unit, and a status line with symbol and word.
- **Progress ring:** a full ring for one completion share, signal arc from 12 o'clock, percent as the big figure.

Ops (status colors are allowed here because the color means a state):
- **Time series with thresholds:** the anatomy chart. Signal line, warn and critical lines, event markers, tinted breach stretch.
- **Percentile bands:** one hue. Solid 2px median, washed band from p50 to p95, thin text-muted line for p99, names at the right end.
- **Histogram:** touching bars with a 2px gap, a dotted marker for the median.
- **Status timeline:** one row per service, one rounded block per unbroken state in ok, warn or critical, sunken with a soft outline for no data. Legend uses symbol plus word.
- **Uptime strip:** one cell per day in the status color, the percentage at the end of the row. 60 days wide, 30 on phones.

Flow and structure:
- **Funnel:** left-aligned horizontal bars in signal, count at the tip, the share that continues written between steps. Not a tapered shape.
- **Sankey:** two or three columns. Source nodes and ribbons take the fixed colors; outcome nodes are text-colored with their totals.
- **Treemap:** squarified tiles 2px apart, color by group in the fixed colors, name and value inside only when the tile is larger than about 62 by 34px.
- **Roadmap:** 16px bars per row on a week grid. Done = text-muted fill, in progress = signal, blocked = warn outline with a tint and `▲ blocked`, planned = dashed outline with no fill. A 1.5px signal line marks today; a diamond marks a milestone.

### States

Each state keeps the panel at the chart's size so the page does not jump.

- **Empty:** dashed soft frame, `[ ]`, one sentence on how to get data, one primary button.
- **Loading (first load):** the gridlines and baseline with the text spinner and a verb.
- **Error:** a critical alert that says what failed, plus a retry button.
- **Refreshing:** keep the previous chart at 40% opacity with a small `refreshing` chip. Never flash a skeleton over data that was already shown.

### Access and interaction

- `role="img"` and an `aria-label` that states the finding in one sentence, with numbers.
- Every value is reachable without hover: a direct label, the legend, or the table view.
- Tooltips work on hover and keyboard focus and stay inside the chart's bounds.
- Filters sit in one row above all the charts they affect, never inside a chart.
- On narrow screens drop every other axis label, move end labels into the legend, shorten long names with an ellipsis, and halve dense strips. Never shrink text.
- Slides and documents: same rules, no hover, direct labels carry more, and the table view becomes an appendix table.

### Never

Two y-axes. Pie charts, 3D, gradients or shadows on marks. Dashed gridlines. A number on every point. Text in the series color. More than five colors. A darker-is-bigger ramp on unordered categories. A tooltip as the only place a value lives.

## Chart colors

Three jobs, three palettes. The Charts section has the forms and marks; these are the colors.

**Categorical (two or more series).** A fixed set of five, in this order, independent of the brand, so a series keeps its color in every chart and under every brand. Validated for colorblind separation in both themes in this exact order.

| Slot | Hue | Light and paper | Dark |
|---|---|---|---|
| 1 | blue | #0961BB | #1467C2 |
| 2 | teal | #17B6A8 | #00B0A2 |
| 3 | violet | #7347AF | #794DB6 |
| 4 | orange | #EB7C33 | #E4762C |
| 5 | pink | #A43068 | #AB366E |

- Assign in order, never cycle, never reorder. A sixth series folds into "Other" in text-muted.
- Teal, orange and dark pink are under 3:1 against the surface, so a legend plus direct labels or a table view is mandatory, not optional.
- Legend always present for two or more series; direct-label up to four. Text stays in text colors; the mark carries the color.
- 2px surface gap between stacked segments; 2px lines; end markers with a 2px surface ring.
- These five are never used for status, and status colors are never used as series. Status colors appear in a chart only where the color means a state: thresholds, status timelines, uptime strips, gauges and blocked roadmap bars.

**Sequential (magnitude, heatmaps).** One hue: the brand. Four steps at fixed OKLCH lightness, brand hue, chroma capped at 0.15. Light and paper: L 0.70, 0.59, 0.48, 0.37 (low to high). Dark: L 0.44, 0.55, 0.66, 0.77 (low to high). Zero or no-data cells use sunken. Compute with `toHex(L, min(C, 0.15), h)` from the derive code in `references/motion-theme-toggle.md`.

**Diverging (above and below a midpoint).** Cool pole = categorical blue, warm pole = categorical orange, midline in line color. Never a hue at the midpoint.

**Single series** keeps using the brand signal.

## Diagrams

For an isometric illustration of a system (stacked layers, agents at work, a hero scene, a scene over a photograph), load the [scenes guide](../scenes/guide.md). Use the diagram language below when a reader must trace exact relationships. For diagram structure and facts, load the `diagrams` skill; keep its styling here or in the product's system.

- **Nodes** (surface fill, 1.2px solid stroke, mono 12px label, optional 9.5px uppercase kind underneath):
  - Service: rectangle, 3px radius.
  - Data store: rectangle with a 3px bottom edge.
  - External actor or system: pill.
  - Queue or topic: rectangle with an inner vertical rule at each end.
- **Boundary / group:** dashed 1px rectangle, no fill, with an uppercase label tab breaking the top edge. Dashed means boundary, never a thing.
- **Lines:** solid 1.3px = synchronous call; dashed = asynchronous event; small filled arrowhead. Edge labels are 9.5px uppercase on a background-colored chip.
- **Focus path:** the one path being discussed is 2.2px in signal. Everything else stays neutral.
- **Status on a node:** stroke in the status color plus symbol and word inside the node (`▲ degraded`).
- Stroke color: line in light and paper; text-muted (#8D939B) in dark so strokes stay visible.
- Flow left to right, snap to a 22px grid, no crossing lines where avoidable, legend row under the diagram, and a text description for screen readers.

Mermaid (light; for dark swap to #151719 / #E3E5E8 / #8D939B / #0D0E0F):

```
%%{init: {"theme":"base","themeVariables":{"fontFamily":"JetBrains Mono, monospace","fontSize":"13px","primaryColor":"#F5F5F2","primaryTextColor":"#141414","primaryBorderColor":"#141414","lineColor":"#141414","secondaryColor":"#EAEAE7","tertiaryColor":"#EAEAE7","clusterBkg":"transparent","clusterBorder":"#141414","edgeLabelBackground":"#EAEAE7"}}}%%
```

Highlight the focus path with `linkStyle N stroke:<signal>,stroke-width:2.2px`.
