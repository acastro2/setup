# Worked example: one SVG badge as a web GLB and a print

This is the observed run of one badge through both outputs. Each output has its
own checks: the web result does not approve the print file, and the print result
does not approve the web file. These are observations, not sign-off.

## Source

`mark.svg` is a simple badge with two contours and a 10 mm opening. It has no
text and no named materials. The master SVG is kept unchanged for both exports.
The print target is 32 x 28 x 3.2 mm in millimetres; the web copy converts to
metres with Z-up to Y-up once.

## Web GLB

Observed on the exported GLB:

- Extents: 0.032 x 0.0032 x 0.028 m (X, Y-up thickness, Z).
- Geometry: 52 triangles; file size 2536 bytes.
- Khronos glTF Validator: 0 errors, 0 warnings, 3
  `BUFFER_VIEW_TARGET_MISSING` hints to review.
- Viewer: opened in Brave on desktop and in a 390 px emulated mobile viewport,
  with orbit checked. No physical phone was tested.

Apply the remaining web criteria in [web-models.md](web-models.md) before
sign-off; in particular, the emulated viewport is not a real phone result.

## Print badge

Observed on the print export:

- Size: 32 x 28 x 3.2 mm with the 10 mm opening.
- Opening measurement: meshprobe at Y=-2 across X [-8, 8] read width 9.984 mm
  against nominal 10 mm, with sample step 16/899 (about 0.018 mm), so the
  difference is about one sample step.
  `uv run --with trimesh --with numpy --with scipy --with rtree python "$HOME/.agents/skills/3d-modeling/scripts/meshprobe.py" mark.stl --span x --at -2 --range -8 8`
- Bambu Studio 02.09.02.65, offline P2S profile: 16 layers at 0.20 mm.
- `T65535` appeared in the G-code and is flagged for review, not cleared.
- No print was started. No physical fit, adhesion or strength check exists.

Run the solid checks in [solid-checks.md](solid-checks.md) before print handoff;
the slicer result and layer count do not replace them.
