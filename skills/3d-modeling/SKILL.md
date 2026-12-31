---
name: 3d-modeling
description: "Build, measure, repair and prepare 3D models: web GLB/glTF scenes and icons, SVG-to-3D logos, mesh measurement and repair from STL/OBJ/PLY/3MF, parametric printed parts, and Bambu Studio slice checks and filament presets. Use for downloaded or exported model dimensions, wall thickness, holes, clearances, mesh faults, multi-color logos, print fit, plate and G-code checks. Not for flat 2D-only work (use visual-design), native CAD (use cad) or stress analysis (use fea). Never start a print."
---

# 3D modeling

One skill for meshes that leave the file: web models, extruded SVG icons and
measured prints. Each output has its own acceptance check. A web viewer check
never proves a solid, and a watertight mesh never proves a web scene.

## Route by output

| Request | Read |
| --- | --- |
| Web GLB/glTF model, page viewer, 3D icon for a site | [web-models.md](references/web-models.md) |
| Extrude an SVG logo or icon, spot colors, counters, tiny sizes | [svg-logos.md](references/svg-logos.md) |
| Measure a mesh, check fit, walls, holes, flatness, read a 3MF project | [measurement.md](references/measurement.md) |
| Design or remix a printed part in parametric code | [printing.md](references/printing.md) |
| Prove an exported file is a valid solid before printing | [solid-checks.md](references/solid-checks.md) |
| Slice, check G-code, prepare Bambu Studio plates or presets | [bambu-studio.md](references/bambu-studio.md) |
| Both a web model and a print from one source | [worked-example.md](references/worked-example.md) |

Other skills: flat 2D-only SVG or UI artwork stays in `visual-design`. Native
CAD (build123d, STEP/B-rep, assemblies) goes to `cad`. Stress and deflection go
to `fea`.

## Rules that hold

- Measure the exported file, not the parameters. Reload from disk before saying
  it is valid.
- Keep web and solid checks separate. Web checks cover scene axes, units,
  normals, materials, viewer behaviour, budgets and fallback. Solid checks cover
  units, watertight shells, winding, volume, self-intersection, dimensions and
  slicer output.
- Keep the master file; optimize or repair a copy and name both files.
- Stop and report any unresolved fault. Do not slice, upload or hand off a model
  that failed acceptance.
- Never press Print, send a job to a printer, or quit a user's Bambu Studio
  session or discard its unsaved work.

## Scripts

Set `SKILL` to this skill folder so the helpers work from any directory:

```bash
SKILL="$HOME/.agents/skills/3d-modeling"
(
  d=$(mktemp -d) || exit 1
  cd "$d" || exit 1
  uv run --with trimesh --with numpy --with scipy --with shapely --with manifold3d --with mapbox-earcut --with networkx --with rtree python "$SKILL/scripts/build_template.py"
  uv run --with trimesh --with numpy --with scipy --with rtree python "$SKILL/scripts/meshprobe.py" part.stl --span x --at 0 --range 40 45
)
```

`build_template.py` writes `part.stl` into the current directory. Running the
template in a directory that already holds `part.stl` overwrites that file, so
run it in a fresh temporary directory as above. Copy the template and replace
the geometry for real parts.
