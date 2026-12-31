# SVG logos and 3D icons

Use when an SVG logo, mark or icon becomes a 3D web object or a printed badge.
Flat 2D-only artwork stays in `visual-design`. A 3D output goes to
[web-models.md](web-models.md) or [solid-checks.md](solid-checks.md) after the
source is clean.

## Clean the SVG source first

- Convert text to outlines/paths and expand strokes to filled outlines, so the
  result does not depend on an installed font or a stroke renderer.
- Remove hidden layers, raster images, filters and guides. Do not delete
  essential clipped artwork: flatten clipping paths onto a copy so the visible
  clipped geometry becomes real outlines, and keep the master unchanged.
- Record the source `viewBox`, intended physical size in mm and the spot colors
  (name and hex). Keep the cleaned SVG as the master.

## Outlines and counters

- Each silhouette is a closed path. Counters (the hole in an `O`, `A`, `B`, `e`,
  a ring, a star cut-out) are separate inner paths. `nonzero` uses winding
  direction: outer contours wind one way and counters must wind the opposite way,
  or the counter fills. `evenodd` uses nesting depth regardless of path winding:
  each level alternates between filled and empty, starting with a filled outline.
- Check the fill rule the SVG actually uses and review contours separately
  before extrusion. Under `nonzero`, a counter with the same winding as its
  outer contour fills in and makes a solid blob.
- Extruding must leave every counter open through the full depth. If caps bridge
  a hole, the face triangulation or polygon conversion is wrong.
- Validate each contour polygon and the resulting face (`shapely` `is_valid`, no
  self-intersection) before extrusion.

## Islands

Disconnected shapes (the dot of an `i`, accents, separate letters, a detached
star) become separate bodies. Decide and write down which islands stay separate
and which need a bridge to be one printable part. Keep every island in one
shared coordinate frame; do not re-centre each one separately.

## Curves

- Flatten curves at a tolerance tied to the final size (for example chord error
  well below 0.05 mm at print size). Sample by angle or arc length, not uniform
  steps of one coordinate, so steep curve ends do not get flat chords.
- Check the outline still reads cleanly at the smallest delivered size, and
  that offset/bevel operations did not self-intersect.

## Spot colors and multibody registration

- Map each SVG fill to one named spot color and one 3D material or AMS slot
  (Bambu slots are 1-based).
- Keep all color bodies at one origin, one scale and one orientation. Do not
  move or recenter a body on export. Verify the combined bounding box and the
  alignment of two color bodies against the source coordinates.
- For printing, export aligned bodies with a shared offset; in Bambu Studio
  they can merge into one object with `assemble_index` (see
  [bambu-studio.md](bambu-studio.md)).
- For a two-color print, check each body is watertight and that touching bodies
  do not overlap in volume unless the slicer expects an overlap.

## Minimum line width and layer tests

Thin strokes disappear or break first. Test the actual smallest features before
printing the whole piece.

- Check the thinnest stroke and smallest counter against the nozzle and layer
  height. With a 0.4 mm nozzle, a single extrusion line is about 0.42 mm wide;
  a feature needs at least one clean line and preferably two, and thin details
  below one line vanish.
- Check relief height against layer height: at 0.20 mm layers, 0.2 mm is one
  layer, 0.4 mm is two and 0.6 mm is three. Print a small coupon with the
  thinnest strokes, smallest counters and lowest relief at target size on the
  real plate, filament and layer height. Inspect readability and strength.
- On a multi-color badge, check each color's minimum thickness and that the
  smaller color regions still have enough lines to bond.

## Icon silhouette at size

An icon that reads at 512 px can close up at 16–24 px. Rasterize the exported
icon (or rasterize the SVG with the intended extrusion shading) at the real
display sizes, for example 16, 24, 32, 48 and 64 px, on light and dark
backgrounds. Check that counters stay open, thin strokes survive, and the
silhouette still reads without internal detail. Adjust the artwork or deliver
a separate simplified small-size mark.

## Output separation

- **Web:** export a GLB/glTF at metres with +Y up, +Z front, proper rotation
  and pivot as in [web-models.md](web-models.md); check Khronos validation,
  desktop and mobile viewers, and the accessible fallback.
- **Print:** export STL/3MF at mm, run [solid-checks.md](solid-checks.md), check
  the coupon and layer preview, then follow [printing.md](printing.md) and
  [bambu-studio.md](bambu-studio.md).

The two outputs are accepted by different checks; do not reuse one result for
the other.
