---
name: video-generation
description: Make product demos, walkthroughs, promos and creative short videos. Record real software actions with browse or direct creative shots. Use one demo.json shot list to render an MP4 with captions, a poster and checks for missing clips, dropped audio and black frames. Includes Builder Hub series bumpers.
---

# Video generation

Use one `demo.json` shot list in playback order. Each scene is a static `card` or a
`clip` from a recording or generated file. Render it with `render.mjs`.

## Modes

The same `demo.json` serves both modes.

- **Demo (software):** record the actual action and the result it causes. Capture the
  real click, fill, or navigation and the resulting state, then overlay a short outcome
  label. Screenshots show states only and never prove a click. Never fake UI proof, a
  success state, or exact generated text, URLs, or commands.
- **Creative:** direct one action per shot and name the camera move and framing. For
  example, shot 1 is a wide view with a cup at screen left, shot 2 pushes in on the same
  cup as it slides right, and shot 3 starts with the cup at screen right. Carry the
  subject, props, light, and exit position into the next shot, and compare the last frame
  of one shot with the first frame of the next. Check motion across the cut, not only the
  endpoints.

## Broad evidence

For requests to review many existing clips, references, or shots (for example, checking both sides of every cut across many clips), use the shared [read-only swarm protocol](../prompting/references/swarm.md): split lanes by shot or source clip, then one `smart` synthesis. No renders and no generation; the parent keeps one `demo.json` and does final capture, render, and QA. A narrow check (one shot or caption) stays direct.

## Write the shot list

```json
{
  "demo": "artifacts-in-90s",
  "fps": 30,
  "size": [1920, 1080],
  "scenes": [
    {
      "id": "create",
      "kind": "clip",
      "source": "clips/01-create.mp4",
      "speed": 1,
      "label": "Artifacts live",
      "caption": "The share link is ready."
    }
  ]
}
```

- `card`: static SVG title, chapter, or slate for `seconds`.
- `clip`: source video. Omit `dur` to use the remaining video after `in` (seconds).
  At `speed: 1`, the clip keeps its audio and fills any missing tail with silence.
  Other speeds drop source audio. `label` and
  `caption` burn a lower third. `in`, `dur`, and `speed` must leave at least one source
  frame and one output frame; a shorter remainder fails before encode.
- `captionPosition`: `"top"` or `"bottom"` (default). Place the panel away from the
  action or result the shot is about.
- `fps` must be positive. `size` must be two positive even integers. `render.mjs` checks
  these before ffmpeg runs.

## Brand and internal bumpers

For internal Builder Hub work, use `visual-design` with the `chamberlain` preset. Dark is
the default: signal `#5CA2F0`, ink `#69AFFE`, ground `#0D0E0F`, surface `#151719`, text
`#E3E5E8`, muted `#8D939B`, line `#454A52`. The brand hex values are placeholders until
brand supplies final values; mark that in any review. Override tokens under `brand` in
`demo.json`.

`bumper.mjs` makes paired start and end PNGs for an internal series intro or Slack outro:

```bash
node ~/.agents/skills/video-generation/bin/bumper.mjs --kind intro \
  --eyebrow "BUILDER TOOLS SERIES // EP. 01" --title "Builder Hub" \
  --sub "One endpoint for every engineering system" --out-dir frames
node ~/.agents/skills/video-generation/bin/bumper.mjs --kind outro --out-dir frames
```

Keep shapes flat, with 3px or pill radii. A `card` uses a mono display line, optional
uppercase eyebrow, and a sans sub line. Captions use a panel with a left signal bar, mono
uppercase label, and sans body. Never ask an image model to invent third-party logos;
composite real SVG assets.

## Capture or generate clips

1. **Capture on a clean demo account.** Never use a personal session, secret, or real
   customer name. For a demo, record the real interaction and result on the browser host:

   ```bash
   browse recording start --tab <id> --path clips/01-create.mp4
   # perform the real action in the browser
   browse recording stop --tab <id>
   ```

   `browse screenshot --output` saves a PNG over the relay; `browse recording --path`
   writes on the browser host. Use screenshots for states and cards, not as proof of a
   click.

2. **Generate clips only when Alex asks for generation.** Use `generate_video` with the
   requested duration, aspect, resolution, and sound. Pass a model argument only when Alex
   names one; do not pin a model. Pin both `start` and `end` when given, and describe one
   action, the camera move, and the spoken line. Never ask a model to draw exact text, a
   fake click, or a success state. Wait for the background result; never poll or sleep.

3. **Keep one voice when generating a series.** Put the narrator line in `demo.json`
   (`narrator`) and reuse it word for word with `says: <line>`, no quotation marks. Change
   only the words after the colon per shot.

## Captions and safe area

For phones, use `[1080, 1920]` or `[1080, 1080]`. A landscape video at 360 px wide can
make labels too small to read. Frame the action for the target size before recording.
Use `label` for the outcome and `caption` for speech and important sounds.

The panel has side margins and a maximum width of 1180 px. The renderer estimates text
width, wraps long words and rejects a panel that is too tall before encoding. Check the
rendered letters, especially with custom fonts. Split the shot if the panel hides the action.

## Render it

```bash
node ~/.agents/skills/video-generation/bin/render.mjs demo.json
# writes out/<demo>.mp4, out/<demo>-poster.png, out/scenes/*.mp4
```

Requires `node`, `ffmpeg`, `ffprobe`, and `rsvg-convert` (only for `card` and caption
scenes) on `PATH`.

The renderer checks the whole shot list before any encode. It reports every missing or bad
source with the scene id, requires a video stream and usable timing (`in`, `dur`, `speed`),
rejects unknown kinds, validates frame size and fps, and checks caption layout and that
`rsvg-convert` exists when a card or caption needs it. Warnings and `reuse` lines go to
stderr; stdout prints JSON with the video path, poster path, and probe data.

- **Retimed audio:** `speed` other than `1` drops source audio. The renderer warns on every
  run, including a reused shot.
- **Black gaps:** one decode pass checks the final MP4 and warns with the start and end
  time of each black gap, including single-frame gaps. A decode error fails the render.
- **Poster:** the renderer selects a nonblack frame and writes a fresh PNG. If none
  exists, it fails clearly and leaves no poster.
- **Shot reuse:** `out/scenes/<name>.mp4` is reused only when source bytes, scene settings
  (including trims, speed, captions, label, and position), size, fps, brand, and renderer
  and tool identity match. Each hit prints `reuse: <name>` to stderr. A sidecar
  `out/scenes/<name>.mp4.key.json` holds the key and chunked hash, so a corrupt,
  truncated, or missing scene is re-encoded. Source edits, reorders, and tool or renderer
  changes never reuse stale shots. Concat keeps `demo.json` order. Delete `out/scenes` to
  force a clean rebuild.

## Check it before you hand it over

1. Inspect the start, middle and end of each shot and both sides of each cut.
   Confirm the caption does not cover the control or result, and catch garbled URLs,
   commands, or invented buttons.
2. Watch the full MP4 with sound and check audio levels and transitions. Re-generate or
   re-record only the bad shot.
3. **Muted phone QA:** watch muted at phone width or on a phone. Confirm labels and
   captions are readable, stay inside the safe area, and leave the action clear. Use a
   wide shot for context, then a close shot for detail; narrate the control and the change
   it causes.
4. Read every card, bumper, and caption at full scale and confirm no tokens, emails, or
   internal customer data appear.
5. Keep `demo.json`, `frames/`, and `clips/` beside `out/`.
6. **Deliver only when Alex asks.** Ask before upload, share, or publish. When Alex asks:
   - **Builder Hub prod (VPN):** run `bt artifact upload <file> --access everyone`. The
     artifact viewer cannot play MP4 (opening it shows `{"detail":"Document page not
     found"}`, and relative video paths in a bundle do not load in its sandboxed frame), so
     viewers use **Download**. Say that when you share the link.
   - **Off-VPN mobile playback (OpenCode mobile / iOS):** call `tools.opencode.artifact_create`
     on a directory holding `index.html`, `<video>.mp4`, and `poster.png` with relative
     `<video controls playsinline webkit-playsinline preload="metadata" poster="./poster.png">`.
     Do not base64-inline large MP4s (iOS Safari stalls) and do not link `/tmp/...` paths
     directly (OpenCode mobile resolves bare paths against `/api/fs/read/` in the workspace root).

## What this is not

Do not bolt on external voiceover or TTS tracks when a clip has no native audio; record
narration or let a requested generated clip carry it. Keep the shot list as the source of
truth.
