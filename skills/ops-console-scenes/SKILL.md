---
name: "ops-console-scenes"
description: "Fast animated isometric scenes of systems in Alex's Ops Console style: architecture heroes, layered platforms, agent and workflow scenes, places like a house or a shop, and scenes over photographs. Built from a script, checked by an audit. Not for one crafted mechanical object with a turning camera; that is anatomy."
---

# Ops Console scenes

Version 1.6 (2026-12-14). Changelog at the end.

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call
carries the whole round. The recommended option goes first, and its description carries the
why. Do not add a "type your own answer" option: the tool adds it. A decision with one
plausible answer is not a question, so decide it and say why. Where this skill defines its
own review or answer format, that format wins. If the host has no question tool, use
`❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

Isometric drawings of systems: flat blocks, dark outlines, one loud color, labels on dotted leaders, and motion that shows what the system is doing. Colors, type, brand switching and motion tokens come from the `ops-console-design` skill. Load it first; this skill adds the scene layer.

Two debts. The idea of describing a scene as blocks on a grid comes from cintelis/isoscene; no code from it is used, because that project has no open license. Measured draw order, the audit and "everything stands on something" come from the `anatomy` skill (wheresryan22/anatomy, MIT); the code here is new.

## When to use a scene

| Need | Use |
|---|---|
| A system shown in space: layers, zones, a path through it, agents at work, a hero image | A scene (this skill) |
| One crafted mechanical object that explains an idea, with a camera you can turn | `anatomy` |
| Exact relationships a reader must trace edge by edge | A diagram (`ops-console-design`, Diagrams) |
| Numbers | A chart (`ops-console-design`, Charts) |
| Fewer than four things, or nothing spatial about them | Prose or a table |

## One system with ops-console-design

Scenes sit beside panels, charts and diagrams on the same page, so they use the same language. `assets/scene.css` defines no color of its own: every value is a design token or a mix of two.

| In a scene | Is this in the design system |
|---|---|
| Tags (`cap`), zone names, figure card corners | The label role: mono 500, 11px, uppercase, 0.1em |
| Label names, card titles | Mono 500. The sub line is mono 400 in signal-ink |
| `sync`, `async`, `hot` paths | The diagram lines: solid 1.3px, dashed 1.3px, focus path 2.2px in signal. By night lines over the ground use text-muted, as diagrams do |
| Zone | The diagram boundary: dashed 1px. Dashed means a boundary, never a thing, so a planned block (`ghost`) is a solid muted outline, filled with the card surface so the dots and zone borders stay behind it |
| Status blocks | The fixed status colors. The kit prints the symbol on the block; a label must carry the word |
| Card | An overlay: surface, solid 1px line, 3px radius, 3px signal bar |
| Pin | The tooltip: inverted, text fill with background-colored number |
| Figure card (`.fig`) | A panel: surface, dashed line, 3px radius, label-type corners |
| Entrance | The boot sequence budget: once, done inside 500ms |
| LED, halo, marching dashes, caret | The Live patterns at their set timings: 2s pulse, 0.9s march, 1s blink |
| Night glow | The signal mixed into the text color, so it follows the brand |

Two things are heavier than the design system on purpose: the block outline is 1.5px, and monograms and pin numbers are mono 700, because both are read at small size on a drawing.

## The kit is files. Never retype it.

The kit is about 40 KB of JavaScript and CSS. Typing it into a page is slow and risks errors, so a build script inlines it from disk.

| File | What it is |
|---|---|
| `assets/scene-kit.js` | The kit: parts, draw order, label layout, audit, mounting. No dependencies |
| `assets/scene.css` | Tones for day and night, paths, labels, motion, the figure card, photo treatments |
| `assets/recipes.js` | `KITS.house`, `KITS.car`, `KITS.table`, `KITS.tree` |
| `assets/glyphs.json` | 81 Lucide icons as inner SVG markup (ISC, see `assets/LUCIDE-LICENSE.txt`) |
| `assets/page/` | Page chrome for built pages: tokens, bar, theme toggle, brand presets. A snapshot of `ops-console-design`; that skill wins when they disagree |
| `scripts/build.mjs` | Audits the scenes, then writes a fragment and a complete page |
| `references/examples.js` | Eight worked scenes: agent platform, garage, rack field, exploded stack, blog workshop, house plan, coffee shop, a 900-tile stress test |

In Claude Code or OpenCode the files sit beside this `SKILL.md`. In a Claude cloud session, get them with `git clone --depth 1 https://github.com/acastro2/alex-skills` and use `alex-skills/ops-console-scenes/`. If the clone fails, say so and stop; do not rebuild the kit from memory.

## Workflow

1. **Write `scenes.js`.** A plain script that defines `SCENES` and, for a full page, `PAGE`. Only this file is typed.
2. **Build.** `node scripts/build.mjs scenes.js --out out/`. It audits every scene at 1100, 620 and 361 px and stops on any problem.
3. **Fix to zero.** Each problem names the part and the fix. Move the geometry; never silence the audit with a stand-in.
4. **Look.** Screenshot `out/page.html` in light and dark at 1280 and 393 px. The audit measures geometry, not taste.
5. **Deliver.** `out/page.html` is a complete Ops Console page in artifact form (title, fonts, bar, theme toggle, brand select, one figure card per scene). To place scenes in a page you wrote, add `<div data-scene="id"></div>` where each goes and append `out/scenes.fragment.html` to the page.

```js
var PAGE = { title: "Agent Gateway", bar: "gateway", eyebrow: "Platform", heading: "One door for every agent.", lead: "How a tool call is checked before it runs." };
var SCENES = {
  gateway: {
    title: "A call through the gateway", note: "Policy runs before the tool does",
    label: "A client calls the gateway, which checks policy and forwards to a tool server",
    opt: { cycle: 1400 },
    build: function (s, GL) {
      s.ground(4, 2, 7);
      s.tile(0, 1, 0, 1.2, 1.2, .4, { glyph: GL["terminal"], r: .15 });
      s.tile(3, .8, 0, 1.6, 1.6, .6, { tone: "signal", glyph: GL["shield-check"], halo: true, r: .2 });
      s.tile(6.4, 1, 0, 1.2, 1.2, .9, { rack: 2, glyph: GL["wrench"] });
      s.path([[1.2, 1.6, 0], [3, 1.6, 0]], "wire", { packet: 1 });
      s.path([[4.6, 1.6, 0], [6.4, 1.6, 0]], "hot");
      s.callout(3.8, 1.6, .6, "Gateway", null, { sub: "identity and quotas" });
    }
  }
};
```

## The eight rules

1. **Everything stands on something.** A plate in the air gets `legs`. Only parts marked `float` or `hoist` may hang.
2. **Flat, three tones per block.** One top, two sides, one outline. No gradients, glow or shadows; the one exception is the flat disc under a character.
3. **One signal.** At most one signal block and one live path per scene. Tint marks its neighbours. Status tones (ok, warn, crit, info) mean state and nothing else, and never stand alone: the symbol is on the block and the word is in a label.
4. **Every loop depicts something.** A packet is data moving. A bobbing agent is working. A hoisted block is a build. If the real thing is idle, it is still.
5. **Words stay words.** Labels are true-size mono text on dotted leaders, placed by the kit. Never draw text in perspective, except a two-letter monogram on a tile top.
6. **Lines land.** A path starts and ends on a block or a terminal dot. Nothing stops in mid-air and nothing passes through a block.
7. **Day and night, any brand.** Every color in a scene is a CSS variable. Never bake a hex into scene code.
8. **The reader can stop it.** Any page with a looping scene has a pause control that calls `pause()` on every mount. The built page has one.

## Day and night

Dark is night, not the day drawing inverted. Alex rejected the inverted version twice.

| | Day (light) | Night (dark) |
|---|---|---|
| Outline | Dark | Stays dark; floors and ink blocks get a faint lighter rim |
| Floor (a wide, thin block) | Paper | Near-black, darker than what stands on it |
| Paper block | Paper top, greyer sides | Slate sides, the top the lightest grey |
| Ink block, roofs | Black | Stays near-black |
| Tint and lit tiles | Pale signal | A glowing top: a light that is on |
| Windows (`m-glass`), openings (`m-lit`) | Pale glass; dark opening | Both glow |
| Pins | Inverted | Inverted |
| Light direction | From the left | Same |

A tile with no tone that is at least 3 by 3 and at most .45 high takes the `floor` tone by itself.

## Parts

**Coordinates.** `x` runs down-right, `y` runs down-left, `z` is up. One unit is one small tile. To lay things in a horizontal row on screen, step `x` up and `y` down by the same amount.

**Draw order is measured.** For every pair that overlaps on screen, the kit finds the separating plane and draws the nearer part later. Do not tune order by hand. If the audit reports a part it cannot order, split the long part.

| Call | Draws | Options |
|---|---|---|
| `tile(x,y,z,a,b,h,o)` | A block: slab, tile or tower | `tone` `r` `glyph` `mono` `logo` `led` `halo` `legs` `screws` `inset` `rack` `rackHot` `vents` `marks` `float` `hoist` `move` `seq` `lift` `lv` `group` `title` |
| `grid(x,y,z,cols,rows,o)` | A field of tiles | `size` `gap` `h` `tone` `r` `rack` and maps keyed `"col,row"`: `hot` `glyphs` `monos` `seqs` `heights` |
| `cyl(x,y,z,r,h,o)` | An upright cylinder, centre `(x,y)` | `tone` `bands` `glyph` `led` `seq` |
| `roof(x,y,z,a,b,h,o)` | A gable roof over a footprint | `ridge:"x"` or `"y"`, `tone` |
| `bot(x,y,z,o)` | An agent | `face` `carry` `walk:[x,y]` `dur` `s` |
| `screen(x,y,z,w,h,o)` | An upright panel with bars | `bars` `hot` |
| `path(points,kind,o)` | A line through 3D points | kind `wire` `sync` `async` `hot` `blocked`; `packet` `dur` `arrow` `free` `dot` |
| `zone(x0,y0,x1,y1,label,o)` | A dashed boundary on a plane | `z` `tone:"signal"` or `"plain"`, `at:"back"` `"left"` `"right"` `"front"` |
| `callout(x,y,z,text,side,o)` | A label on a dotted leader | `sub` `cap`; `side` may be omitted |
| `card(x,y,z,text,side,o)` | A boxed result or prompt | `sub` `note` `kind:"prompt"` |
| `photo(x,y,z,a,b,href)` | A photograph lying on a slab top | |
| `ground(cx,cy,R)` | The dotted ground | |

Every call takes `group`; `Scene.focus(el, "name")` dims everything outside that group.

**Tones:** `paper` (default), `floor`, `tint` (related to the signal), `signal` (what this scene is about), `ink` (external, third party, roofs), `sunk` (a pad or recess), `ghost` (planned: an empty block in a solid muted outline, filled with the card surface), `ok` `warn` `crit` `info` (state; the kit prints ✓ ▲ ✕ or i on the top unless the block has a glyph).

**Paths:** `wire` quiet dotted link with terminal dots, the default for most links; `sync` solid with arrow; `async` dashed with arrow; `hot` signal, thick, marching, the one live path; `blocked` dotted, ending in a red cross. A path that branches off another path starts on that line: mark it `free:true`.

**Detail.** Small true parts make a block read as a thing:

| Option | Adds |
|---|---|
| `r:.2` | Round corners |
| `screws:true`, `inset:.25` | Corner screws and a groove on the top |
| `rack:4`, `rackHot:1` | Rack units with an indicator each, one lit |
| `vents:"right"` | Five vent slots on a side |
| `legs:true` or `legs:z` | Four pillars down to the ground or to height `z` |
| `marks:[...]` | Anything on a face: `{f:"left", r:[u0,v0,u1,v1], t:"m-glass"}` a rectangle, `{f, l:[u0,v0,u1,v1]}` a line, `{f, d:[u,v]}` a dot. `u` runs left to right on screen, `v` runs up. Fills: `m-glass` `m-lit` `m-ink` `m-paper` `m-sunk` `m-sig`. `open:.15` on a rectangle makes it slide up behind a clip and back, for a door |

**Glyphs.** `GL["name"]` in the build script. A glyph or monogram under 16 px across is not drawn, because it would render as a blob; make the tile bigger or leave it plain. A real product logo goes in `logo` as an image URL, only when Alex supplies the official file. Never redraw a logo.

**Labels.** Give the anchor and the text; the kit places labels in the free space left and right of the drawing, clear of blocks and zones, and keeps them apart. Labels sit on a zone only when clearing it would shrink the drawing by more than 15%. `cap:true` is a small uppercase tag for naming a layer. Otherwise a label is a name plus one `sub` line in the signal ink for one live number. Aim for five labels, seven at most. A leader starts on the outline of the block it names, not on its face or glyph: put the anchor anywhere on the block and the kit moves the dot to the edge facing the label, and past any block of similar size standing in front of it. Pass `dx` and `dy` only for a label that must sit in one exact spot, such as a prompt above an agent.

**Phones.** When labels would squeeze the drawing, and always below 540 px, the kit switches to numbered pins on the drawing and a legend under it. Zones get lettered tags. Cards move to a band above or below.

## Motion

Scenes are the one place in Ops Console where ambient loops are allowed, because here the motion is the content.

| Motion | Means | How |
|---|---|---|
| Blocks drop in, back to front | The scene is assembling | Automatic on first draw, once |
| Packet on a path | Data moving along that link | `packet:1..3` |
| Marching dashes | The one live path | kind `hot` |
| Tiles lighting in turn | Work moving across a field | `seq` on tiles, `cycle:ms` in `opt` |
| Halo pulse | This is the active block | `halo:true`. A ring on the floor around the footprint, in the block's own isometric plane; never a screen-space circle |
| Bob, antenna blink | An agent is working | Automatic on `bot` |
| Walk, drive | Something carried between two spots | `walk:[x,y]` on a bot, `move:[dx,dy,dz]` on blocks |
| Door | Something opening | `open` on a mark |
| Hoist | Something being built or deployed | `hoist:true` |
| Float | Detached parts: models, clouds, outside services | `float:.5..1.5` |
| Lift apart | Layers shown one by one | `lv:0..n` on parts, `explode:46` in `opt`, then `mount.explode()` |

- `Scene.mount` returns `{replay(), pause(on), explode(on), destroy()}`. Call `destroy()` when a scene leaves the page.
- At most four kinds of loop in one scene, and one walking agent. This replaces the design system's limit of two looping elements in sight, for scenes only.
- Only `transform` and `opacity` animate. Tiles that light in turn switch at once, like an indicator.
- Never float a slab that has tiles, paths or zones on it. Use `lv` and lift the whole level.
- A moving part keeps its resting draw order, so walk and drive over open floor only.
- The kit pauses loops off screen and draws a static scene under reduced motion. Do not work around either.
- A scene driven by a list: give each step a `group`, call `Scene.focus` when the step changes, advance on a timer until the reader picks a step, then stop the timer for good.

## Photographs

Words inside a scene follow `../alex-voice/SKILL.md`. Alex supplies the photos. Never download or generate a realistic photo for him. When none is supplied, leave a dashed slot labelled `PHOTO // what it should show` and say so.

| Pattern | Use | Treatment |
|---|---|---|
| Photo row (`.ptiles`, `.ptile`) | A run of stories under a scene | Graded down, bottom scrim, number and mono title in white, signal rule on hover. Add `.loud` for a bright or busy photo |
| Photo on a slab (`s.photo`) | The system standing on the real place it runs in | Desaturated and washed 46% toward the surface so outlines and paths hold. Use a square-cornered slab. Keep half the photo uncovered |
| Photo behind (`.pback`) | A hero where the place matters less than the system | Greyscale, low opacity, faded out before the scene's center. Add class `dk` while the page is dark |

Tested against a bright busy image, a pale one and hard stripes. The busy one erased paths until the wash went to 46%; do not lower it. Real photographs are still untested.

## Icons

Use icon mode when a list, changelog row, or card needs a small Ops Console isometric badge instead of a full scene. Icons render as static SVG with no JavaScript required, so they drop inline into any Ops Console page and follow light/dark and brand tokens through `scene.css`.

Rules for an icon scene (`opt: { icon: true }`):

- **No labels.** No `callout`, `card`, zone label, or pin. The 72 px audit rejects them with `icon has labels`.
- **One glyph.** Put one Lucide glyph (`GL["name"]`) on the main block, sized so it draws at least 16 px across at 72 px width. If the glyph would be skipped, the audit fails with `glyph too small for icon`.
- **At most three blocks.** A base slab plus one or two blocks keeps the silhouette readable at 72 px. Use `tone: "signal"` on the main block.
- **Static, square, 72 px audit.** Icon mode uses `pad: 2`, `motion: false`, audits at 72 px (the smallest display box), and emits 96x96 static SVG using only plain vector elements (`svg`, `g`, `polygon`, `polyline`, `path`, `line`, `rect`, `circle`, `ellipse`, `title`, `desc`) and safe presentation attributes (`style` carries only CSS custom properties like `--i:0`). Build with `--icons --out <dir>`:

```bash
node ops-console-scenes/scripts/build.mjs icons.js --icons --out out/
```

The build audits every icon scene at 72 px, exits 1 on any problem, and writes `icons.json` (`{id: svgString}`) and `scene.css` into the output directory.

## Stills for slides, Word and PDF

Build the page, set theme and brand, and screenshot the scene element with Playwright at `deviceScaleFactor: 2` under `reducedMotion: "reduce"`. Use the light theme for paper. Give the picture real alt text.

## The audit

`scene.audit(width)` returns `{problems, warnings, stats}`. The build runs it for you. A scene ships with problems at zero.

| Problem | Meaning | Fix |
|---|---|---|
| `overlap` | Two blocks share space | Move one; parts meet flush, never sunk in |
| `unsupported` | A block hangs in the air | Stand it on something, give it `legs`, or mark it `float` |
| `path through solid` | A line runs inside a block | Route around, or end on the block's face |
| `loose end` | A path end touches nothing | Land it on a face, or mark a branch `free` |
| `label clash`, `label on geometry` | Labels collide, or a label hits a zone name | Drop a label or let the kit place it (remove `dx`, `dy`); move a zone name with `at` |
| `zone label covered` | A block hides a zone's name | Move it with `at` |
| `depth order` | Parts that cannot be ordered | Split the long part |

Warnings: more than one signal block or live path, more than seven labels, a scale under 9 px per unit, more than 600 parts.

## Speed

Measured on the examples: 53 parts in about 8 ms, 127 parts in about 15 ms, 940 parts in about 55 ms in a browser, audit included. Motion animates only `transform` and `opacity`. Stay under 600 parts; a field of 8 by 8 small tiles is 64.

## Check before delivering

1. The build printed `PASS`.
2. Looked at in light and dark, at 1280 and 393 px. Dark reads as night, not as a negative.
3. One signal block, one live path, seven labels or fewer.
4. Every loop maps to something the system does.
5. No hex colors in scene code; the brand select changes the scene.
6. Each `label` describes its scene in one sentence.
7. Photos are Alex's own, graded, with alt text; empty slots are marked.
8. A page you wrote yourself still passes the `ops-console-design` checklist, theme toggle included, and has a pause control.
9. Every status block has its word in a label.

## Changelog

- **1.6 (2026-12-14):** added icon mode (`opt.icon: true`) and `build.mjs --icons --out <dir>` to audit static isometric icons at 72 px (no labels, 16 px glyph minimum enforced as an audit problem) and emit 96x96 `icons.json` and `scene.css`.
- **1.5 (2026-12-09):** glyphs and monograms under 16 px are no longer drawn (they rendered as black blobs on small tiles). A leader dot that would land on a block standing in front of its own block moves past that block too.
- **1.4 (2026-12-09):** the halo is now a ring on the floor around the block's footprint, drawn in the isometric plane, so it no longer floats as a tilted circle above the top face. Callout leaders start on the edge of the block they name, so the dot no longer sits on the glyph in the middle of the top face.
- **1.3 (2026-12-03):** planned (`ghost`) blocks are filled with the card surface, so ground dots and zone borders no longer show through them. Labels clear zones as well as blocks when there is room. The audit reports a label that hits a zone name. The platform example's blocked path now ends on a visible face.
- **1.2 (2026-12-02):** aligned with `ops-console-design` and reviewed. Colors now derive from design tokens only. Labels drop to mono 500 and tags rise to 11px. Paths take the diagram weights. A planned block is a solid outline. Status blocks print their symbol; `info` tone added. Cards and pins follow the overlay and tooltip rules; the figure card is a dashed panel. Entrance fits the 500ms budget; the halo pulses and no longer scales; the door slides and no longer morphs; fill changes no longer animate. `pause()` and `destroy()` on a mount, and a Pause button on built pages. Fixes: element ids could collide between two scenes on one page, and pin layout could leak from a phone render into a wide one.
- **1.1 (2026-12-02):** the kit moves to files with a build script. Measured draw order, automatic label placement, pins and legend on phones, `scene.audit()`. New parts: round corners, cylinders, gable roofs, face marks, rack units, vents, screws, pillars, moving blocks, doors, lift-apart levels. Dark theme redrawn as night. Heavier outlines and bolder labels. The figure card.
- **1.0 (2026-12-01):** blocks, grids, paths, zones, callouts, cards, agents, screens, photo on a slab, list-driven focus, three photo patterns.
