# Web models: GLB/glTF criteria

Use for a 3D model that loads in a browser: product-page viewers, 3D icons and
hero objects. These are web acceptance checks. They do not prove solidity,
watertightness or slicer readiness; for a printed copy use
[solid-checks.md](solid-checks.md) separately.

## Units, axes and transforms

The Khronos glTF 2.0 specification defines metres and a right-handed coordinate
system with **+Y up** and **+Z front**.

- **Convert millimetres to metres once.** A 120 mm part becomes 0.12 m at export
  (scale by 0.001). Do not scale in the scene and again at export.
- **Convert axes with a proper rotation.** A Z-up source rotates to Y-up; the
  rotation matrix must have determinant +1. Never convert by swapping two axes
  or negating one axis: that mirrors the model, flips handedness and reverses
  face winding and normals.
- **Bake transforms where you can.** Export with node scale 1 and rotation 0
  unless an animation needs the node transform. Check the root bounding box in
  metres matches the intended size and that no negative scale exists.
- **Scene and pivot:** one root scene, one root node per asset unless the scene
  needs more. Put the origin at the intended pivot (bottom-centre for a floor or
  pedestal, geometric centre for an orbit icon) and set the camera target to
  match. Check orbit, zoom and fit on desktop and phone widths; check the model
  stays framed after a viewport resize or orientation change.
- Remove unused nodes, cameras, lights and orphan meshes from the export.

## Normals

- Export vertex normals; check they are finite and unit length (no zero or NaN
  vectors).
- Winding must match the normals. A mirrored transform or bad export shows as
  black or inside-out faces in a lit viewer.
- Use sharp/split normals on hard extruded edges and smooth normals on curves.
  Set `doubleSided` only for genuinely open, two-sided geometry; it costs fill
  rate and hides winding faults.

## Materials and textures

- Use glTF PBR metallic-roughness materials. Embed textures in the GLB so the
  browser makes one request and there are no broken external URIs.
- Use sRGB color space for base colour and emissive textures; use linear for
  normal, metallic-roughness and occlusion data. A wrong color space shows as a
  washed-out or dark model.
- Use the smallest texture that looks correct at the rendered size, and state
  its dimensions and bytes in the report.
- Set alpha mode explicitly (`OPAQUE`, `MASK`, `BLEND`); test transparent areas
  in the viewer for sorting artifacts.
- Check the target viewer supports every extension and compression you use
  (Draco, KTX2/Basis, meshopt need a matching decoder). If the loader cannot be
  confirmed, export an uncompressed copy.

## Optimize a copy within a measured budget

Keep the master file untouched and write a separate web copy, for example
`model.master.glb` and `model.web.glb`.

1. Set the budget from the page or device first: maximum GLB bytes, triangle and
   vertex count, texture bytes and acceptable first-render time. Write the
   numbers down.
2. Measure the master for the same fields.
3. Optimize only the copy (remove unused data, simplify, weld, quantize or
   compress where the target loader supports it). Keep the material look and
   normals.
4. Measure the copy again and compare against the budget. Report the before and
   after numbers and the tool version. A smaller file that looks wrong or fails
   validation is rejected.

## Validate locally and view on real targets

- **Khronos glTF Validator, locally:** run the official Khronos validator on the
  master and every optimized copy. Require 0 errors. Read every warning and
  either fix it or list it with the reason it is accepted. Record the validator
  version.
- **Actual desktop and mobile viewers:** load the exported file in the real
  browser and framework you ship, on a desktop browser and on a mobile device
  or the closest real mobile target available. Check: load, camera fit, orbit
  and zoom, touch, lighting and shadows, transparent background, canvas resize
  and orientation change, and the error state when the file is missing.
- A validator pass, a headless render or a screenshot on one desktop size is
  not a mobile viewer check. Name the browser, device and what you saw. If no
  real phone is available, say so and mark that check not run.

## Accessible fallback

- Always ship a static 2D fallback (SVG or PNG/WebP poster) of the same object
  in an `<img>` with meaningful `alt` text, or an equivalent accessible
  description. The page must still show the object when WebGL is blocked or the
  model fails to load.
- Do not put essential information only in the 3D scene. Repeat it in text or
  the fallback image.
- Make interactive controls keyboard reachable with visible focus. Pause
  decorative auto-rotation when the user pauses it and respect
  `prefers-reduced-motion`.
- Test with WebGL unavailable (disabled or blocked) and confirm the fallback
  and text are visible.

## Web acceptance list

- glTF 2.0, metres, +Y up, +Z front, right-handed; conversion done once with
  determinant +1; origin and camera pivot match the design.
- Normals finite and unit; winding correct; no black faces in a lit viewer.
- Materials and textures embedded and color-correct; loader supports all
  extensions and compression.
- Optimized copy meets the measured budget; master preserved.
- Khronos validator 0 errors; warnings listed or fixed.
- Desktop and mobile viewer checks recorded with device and browser.
- Static accessible fallback present and works without WebGL.

This list does not check solidity, watertightness, units in mm for printing or
slicer G-code. Use [solid-checks.md](solid-checks.md) for a printable output.
