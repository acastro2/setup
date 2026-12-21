---
name: builder-demo
description: Write a Builder Hub demo video as one demo.json shot list, generate Ops Console series intro/outro motion bumpers with bumper.mjs and per-step 5s Gemini Omni clips with native audio pinned by real browse UI screenshots (or record locally with browse), and render a branded MP4 with render.mjs. Use when asked for a demo, walkthrough, promo, or feature video of Builder Hub or another internal tool.
---

# Builder demo

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call
carries the whole round. The recommended option goes first, and its description carries the
why. Do not add a "type your own answer" option: the tool adds it. A decision with one
plausible answer is not a question, so decide it and say why. If the host has no question
tool, use `❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

Write each demo as one `demo.json` shot list in playback order. Every scene is a static
SVG `card`, a 5-second Gemini Omni clip (bumper or UI step) pinned with `start` and `end`
PNGs, or a raw screen recording. Render to MP4 with `render.mjs`; never edit video by hand.

## The one rule

**Never ask a video model for one long (15s) UI walkthrough.** Long single-shot UI
generations drift off-layout, invent dark panels and fake buttons, and garble URLs and
CLI commands.

Build demos from **per-step 5-second Gemini Omni 1.2 Flash clips
(`opencode/gemini-omni-1.2-flash`)** pinned with real `start` and `end` PNGs. Pinning
both endpoints locks real pixels while Gemini Omni supplies motion, clicks, transitions,
and native voiceover + UI SFX (`sound: true`). On the 2026-12-11 bake-off, Gemini Omni
1.2 Flash was the only model that held on-screen names (Seedance 2.5 rendered "Getbuh" and
"Datadok" and duplicated tiles; Veo 3.1 Fast mangled "Jira", cut off "Slack", and invented
logos).

Text-only titles, chapters, and static slates go in `card` scenes rendered from SVG.
Never ask an image model to invent third-party logos; composite real SVG assets.

## Brand and theme

Use `ops-console-design` with the `chamberlain` preset. Its hues are placeholders until
brand supplies official hex values (`ops-console-design` flags `#00539B` as unconfirmed); say
so in any review. Dark theme is the default: signal
`#5CA2F0`, signal ink `#69AFFE`, ground `#0D0E0F`, surface `#151719`, dot grid `#25272A` at
22px pitch, text `#E3E5E8`, muted `#8D939B`, line `#454A52`. For paper or slides, switch to
light (`#00539B` on `#EAEAE7`). Override any token under `brand` in `demo.json`.

A `card` uses mono 500 display prefixed `> ` with a signal block cursor, an optional
uppercase eyebrow (`eyebrow`, or `label` for old files) with a signal LED, and an Inter `sub`
line. Captions use a 3px-radius
panel, 1px border, 3px left signal bar, mono uppercase label, and Inter body. Keep shapes
flat: no gradients, no blurred shadows, only 3px or pill radii.

## Series intro and Slack outro

1. **Generate paired start and end PNGs** with `bumper.mjs`:

   ```bash
   node ~/.agents/skills/builder-demo/bin/bumper.mjs --kind intro \
     --eyebrow "BUILDER TOOLS SERIES // EP. 01" --title "Builder Hub" \
     --sub "One endpoint for every engineering system" --out-dir frames
   node ~/.agents/skills/builder-demo/bin/bumper.mjs --kind outro --out-dir frames
   ```

   `--kind intro` defaults to `BUILDER TOOLS SERIES // EP. 01`; `--kind outro` defaults to
   the `#builder-tools` Slack CTA with a `#5CA2F0`-accented pill.

2. **Generate 5-second motion bumpers** with `generate_video`
   (`model: "opencode/gemini-omni-1.2-flash"`, `duration: 5`, `aspect: "16:9"`,
   `resolution: "1080p"`, `sound: true`).
   - **Always pass both `start` and `end`.** Google Interactions Video rejects a lone
     `end` image with `"Google Interactions Video reads a lone image as the start frame; send start too"`.
   - **Prompt recipe:** dark Ops Console dot grid, glowing `#5CA2F0` circuit traces
     sweeping outward from the centered signal dot into the locked SVG card with zero
     layout or text changes, subtle analog synth swell, crisp tactile clicks, resolving
     chime, and the short spoken line written as `The narrator says: <line>` with no quotation
     marks. Google's best-practice guide says quotes make the model draw the words as
     on-screen text.

## One narrator for the whole demo

`generate_video` has no `seed`, and Omni takes no voice reference, so the prompt is the only
thing that holds the voice. Write one narrator line in `demo.json` (top-level `narrator`) and
paste it word for word into every bumper and step prompt, then add `says: <line>` with no
quotation marks. Example:

```text
A calm male narrator in his 40s, with a warm, low, steady voice, a neutral American accent
and an unhurried, confident pace says: Builder Hub gives every engineer one endpoint.
```

On 2026-12-11, two separate 5 s clips with this line gave a voice Alex judged the same
(median pitch 112.7 Hz and 104.6 Hz) and no on-screen text. Never paraphrase the narrator
line between clips; a changed word is a new voice.

## Write it

```json
{
  "demo": "artifacts-in-90s",
  "fps": 30,
  "size": [1920, 1080],
  "scenes": [
    { "id": "series-intro", "kind": "clip", "source": "clips/00-series-intro.mp4", "speed": 1 },
    { "id": "create", "kind": "clip", "source": "clips/01-create.mp4", "speed": 1 },
    { "id": "open-link", "kind": "clip", "source": "clips/02-share.mp4", "speed": 1 },
    { "id": "series-outro", "kind": "clip", "source": "clips/03-series-outro.mp4", "speed": 1 }
  ]
}
```

- `card`: SVG title, chapter, or static slate held for `seconds`.
- `clip`: generated bumper, UI step clip, or recording. Omit `dur` to play the probed
  duration without truncation or silence padding. Keep `speed: 1` (default) to preserve
  native Omni audio; `speed` above `1` drops audio to tighten silent recordings. Use `in`
  to trim the start in seconds, and `label`/`caption` to burn a lower third.

Aim for one idea per scene and 15-90 s total. Write captions as outcomes ("Artifacts is
live"), not clicks ("Clicked Save").

## Capture and generate UI clips

1. **Capture real start and end screenshots** on a clean demo account (never a personal
   session, secret, or real customer name). Emulate `1280x720` with `deviceScaleFactor: 1.5`
   and stream PNGs with `browse screenshot --output`:

   ```bash
   browse emulate --json '{"tab":<id>,"viewport":{"width":1280,"height":720,"deviceScaleFactor":1.5}}'
   browse screenshot --tab <id> --output frames/01-start.png
   # perform the step (click, fill, navigate)
   browse screenshot --tab <id> --output frames/01-end.png
   ```

   `browse screenshot --output` streams PNGs over the relay; `browse recording` and
   `--path` write on the browser host.

2. **Launch all 5s step clips in parallel** with `generate_video` (`model: "opencode/gemini-omni-1.2-flash"`,
   `duration: 5`, `aspect: "16:9"`, `resolution: "1080p"`, `sound: true`, both `start` and
   `end` PNGs, optional `references`). Describe the exact cursor move and transition, write
   the spoken line as `The narrator says: <line>` (no quotation marks), ask for subtle UI SFX, and forbid inventing panels or altering text. Wait
   for `<background-result>` notifications; never poll or sleep. Save as `clips/01-<step>.mp4`,
   `clips/02-<step>.mp4`, etc.

3. **Optional local recording:** when running on the browser host and needing zero AI
   distortion, capture raw MP4 with `browse recording start --tab <id> --path ...` and
   `browse recording stop --tab <id>`. Re-generate or re-record only the step that changed.

## Render it

```bash
node ~/.agents/skills/builder-demo/bin/render.mjs demo.json
# writes out/<demo>.mp4, out/<demo>-poster.png, out/scenes/*.mp4
```

`rsvg-convert` and `ffmpeg` must be on `PATH`.

## Check it before you hand it over

1. **Extract QA frames at `1.0s`, `2.5s`, and `4.5s`** from the intro, outro, and every
   step clip with `ffmpeg`, and inspect them to verify typography lock-in, confirm no caption covers UI the step is about,
   and catch garbled
   URLs, mangled commands, or invented buttons. Re-generate only bad step clips.
2. Watch the full rendered MP4 end to end and check audio levels and scene transitions.
3. Read every card, bumper, and caption at 100% scale and confirm zero tokens, emails, or
   internal customer data appear.
4. Keep `demo.json`, `frames/`, and `clips/` beside `out/`.
5. **Publish for the audience:**
   - **Builder Hub prod (VPN):** run `bt artifact upload <file> --access everyone`. The
     artifact viewer cannot play MP4 yet (opening one shows `{"detail":"Document page not
     found"}`, and relative video paths in a bundle do not load in its sandboxed frame), so
     viewers must use **Download**. Say that when you share the link.
   - **Off-VPN mobile playback (OpenCode mobile / iOS):** call `tools.opencode.artifact_create`
     on a directory holding `index.html`, `<video>.mp4`, and `poster.png` with relative
     `<video controls playsinline webkit-playsinline preload="metadata" poster="./poster.png">`.
     Never base64-inline large MP4s (iOS Safari stalls) and never link `/tmp/...` paths
     directly (OpenCode mobile resolves bare paths against `/api/fs/read/` in the workspace root).

## Cost

Gemini Omni is priced per token on OpenCode Console (USD 12/M at 2026-12-11), so the cost
of one 1080p clip is not shown up front. Read the Console bill after the first demo and
write the real per-clip cost here.

## What this is not

Narration and UI sound come natively from Gemini Omni (`sound: true`) per step so every
demo stays reproducible from `demo.json` and its prompts. Never bolt on external
hand-recorded voiceovers or separate TTS tracks.
