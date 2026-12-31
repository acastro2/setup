# Visuals and Image Generation for Slides

Pick the visual method that matches the deck's style and information density. Never force one illustration technique onto every deck.

## 1. Choose the right visual tool

| Need | Use | Why |
| --- | --- | --- |
| Bespoke hero art, editorial scenes, physical metaphors, rich illustrations | Image generation (`tools.generate_image` / `GenerateImage`), only on an explicit request | Fast, expressive, and beats hand-coded SVG for organic scenes or rich editorial decks. |
| Minimalist icons, 8-bit / PICO-8 sprites, flat geometric badges | Inline code-drawn SVG (`shape-rendering="crispEdges"` for pixel art) | AI image generators add too much detail, gradients, and texture for flat or low-res styles; inline SVG stays crisp and tiny. |
| Architecture, data flows, sequences, dependency, state, and other relationship diagrams | [the `diagrams` skill](../../diagrams/SKILL.md) for structure and validation, styled with the deck tokens | Relationship diagrams belong to `diagrams`, not to a scene. |
| Animated spatial system scenes, layer stacks, hero illustrations | [the `visual-design` scenes guide](../../visual-design/scenes/guide.md) (isometric SVG) | Structured, auditable, and stays aligned with the product's or local design tokens. |
| Charts, KPIs, progress bars, tables | Native HTML/CSS or inline SVG | Editable, sharp at `1920x1080`, and never garbles text or numbers. |

## 2. Generating images for slides

1. **Generate only when Alex explicitly asks for an image or video.** A deck build is not permission; never auto-generate. Generate one image per concept — never cram multiple slide panels into one image.
2. **Match the slide canvas and palette.** Name the exact background hex color, visual style, and aspect ratio (`1:1` for card icons/portraits, `16:9` for full-bleed hero banners) in the prompt so the art sits cleanly inside its frame without harsh borders.
3. **Keep text out of generated images.** Render all headlines, labels, and numbers in HTML/CSS on top of or beside the image so typography stays sharp and editable.
4. **Control detail level explicitly.** State how simple or detailed the art must be (for example, *"flat 5-color editorial illustration, clean silhouette, no busy background"*). If the generated image still looks over-detailed or cluttered next to the slide copy, either re-prompt simpler or replace it with a clean inline SVG.
5. **Wait for background image jobs cleanly.** `tools.generate_image` runs in the background and notifies you when saved; never sleep or poll for the file.

## 3. Embed everything offline for Builder Hub

Builder Hub's `artifact-preview-worker` blocks **all external network requests** when rendering HTML slides in headless Chromium.

- **Images:** Convert local PNG/JPG/WebP files to base64 `data:` URIs (`data:image/jpeg;base64,...` or `data:image/png;base64,...`) and inline them directly in `<img src="data:...">`. Never reference external URLs or unbundled local paths.
- **Custom fonts:** Embed `.woff2` fonts as `@font-face { src: url("data:font/woff2;base64,...") format("woff2"); }` and always include clean system fallbacks.
- **Inline SVGs:** Prefer inline `<svg>` over external `.svg` files; set `width`/`height` or `viewBox` explicitly so Chromium scales them predictably.
- **Check file size:** Inline JPEGs/WebPs keep multi-image decks small; if you swap generated art for inline SVGs, remove unused `data:image/*` strings so the HTML stays lightweight.

## 4. Visual QA on rendered PNGs

- Download and inspect **every** rendered slide PNG from Builder Hub (`bt artifact get <id> --include preview`), not only slide 1.
- Check each visual for: instant silhouette readability at projector distance, clean alignment inside its frame, no clipped edges, no broken font glyphs, and no style clash between illustration detail and typography.
