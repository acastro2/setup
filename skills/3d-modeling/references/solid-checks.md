# Solid checks for print and fabrication files

Use this checklist on an exported mesh before slicing, uploading or handing it
over. It is for STL, OBJ, PLY and 3MF solids. It is not a web model check; for a
GLB/glTF that goes to a browser, use [web-models.md](web-models.md). When one
source ships both ways, run both checklists (see
[worked-example.md](worked-example.md)).

A slicer that opens a file proves only that the parser accepted it. It does not
prove the mesh is solid, watertight, free of self-intersection, in the right
units, or the right size.

## 1. Units first

- **STL is unitless.** It stores bare numbers. Slicers treat them as millimetres
  by convention, so say "mm by convention" and still compare the bounds to the
  design envelope.
- **3MF declares units.** Read the `unit` attribute of `<model>` in
  `3D/3dmodel.model` (`millimeter`, `meter`, `inch`, ...) before you measure or
  slice it. Convert to millimetres once, in a named step.
- **OBJ and PLY have no standard unit field.** Check header comments, metadata
  and the source that wrote the file. If the unit is not stated, ask; do not
  guess.
- **Catch scale errors by ratio.** A bounds mismatch near 25.4x or 1000x is an
  inch or metre export error, not a design change. Fix the export unit and
  repeat every check.

## 2. Export, reload, then check in a fresh process

Do not validate the in-memory mesh from the build script. Export it, start a new
process or load from disk, then run independent checks on the reimported file.

```python
import numpy as np, trimesh
m = trimesh.load("part.stl", force="mesh")     # reload the exported file
assert m.is_watertight, "open boundary"
assert m.is_winding_consistent, "inconsistent winding"
assert m.is_volume, "not a closed positive solid"
assert m.volume > 0, "non-positive volume"
areas = np.asarray(m.area_faces)
assert (areas > 1e-10).all(), f"{int((areas <= 1e-10).sum())} degenerate zero-area faces"
_, counts = np.unique(np.sort(m.faces, axis=1), axis=0, return_counts=True)
assert (counts == 1).all(), "duplicate faces"
_, edge_counts = np.unique(np.sort(m.edges_sorted, axis=1), axis=0, return_counts=True)
assert (edge_counts == 2).all(), "edge not shared by exactly two faces"
shells = trimesh.graph.split(m, only_watertight=False)
print("extents", m.extents, "volume", m.volume, "shells", len(shells))
```

`is_volume` (Trimesh) means watertight, consistent winding and positive volume.
It does **not** prove the absence of self-intersection, duplicate faces or
degenerate faces, so keep the separate assertions above.

- **Solid:** closed and watertight, with every edge shared by exactly two faces.
  Through-holes, bores, countersinks and vessel rims still have closed
  watertight material walls and a closed rim. Never accept an open boundary as a
  solid. One closed shell is the default per expected body.
- **Winding and orientation per body:** consistent winding per shell is not
  enough. For each closed shell, check the signed volume and normal direction:
  outer surfaces point outward from the material (positive signed volume) and
  the surface of a nested cavity points into the cavity, away from the material
  (negative signed volume). `trimesh.repair.fix_normals` fixes orientation only
  after a closed shell is proven.
- **Volume:** positive total, and close to the value the parameter script
  predicts (for example within 1 %). A large gap means a missing or extra
  feature, a wrong unit or a bad boolean.
- **Shells, cavities and bodies:** distinguish them and count each. A solid with
  an internal cavity has two shells (outer and inner) but one body; a deliberate
  multi-body assembly has more than one body. Record the expected shell, cavity
  and body counts in the design and assert each.
- **Self-intersection:** run an actual non-adjacent triangle-triangle
  intersection test across the complete mesh (test pairs that share no vertex or
  edge). A boolean kernel returning success, a slicer preview, or `is_volume`
  alone does not prove absence of self-intersection; slice the whole height as an
  additional check. Leave none unresolved.
- **Dimensions:** measure the reimported file with
  [measurement.md](measurement.md): overall bounds, the mating dimension chain,
  hole positions with `span`, wall thickness, flatness with `flat_run`. Compare
  against design values, not against the parameters you just typed.

## 2a. Slicer success and auto-repair never override a failed check

A slicer's `Success` or a repair pass does not clear an open or non-solid file. On
Bambu Studio 02.09.02.65, `--info` returned `manifold=yes` and `Success` for a
deliberately open STL, while an independent reload of the same file reported
`is_watertight=False` and `is_volume=False`. Accept the independent reload result
over the slicer message. Do not let automatic repair hide the fault: either fix
the source or a named repair copy and re-run every independent check, or stop.

## 3. Solid openings are closed walls, not open boundaries

A print solid stays closed. Through-holes, slots, windows and vessel rims are
closed watertight material walls with a closed rim; the opening passes through
solid material and never leaves an open boundary. Preserve intentional openings
by modelling them as closed walls, not by leaving missing caps. Never accept an
open boundary as a solid and never let a slicer or repair silently fill one. If
the deliverable is explicitly a non-solid single-surface model (not a print
solid), record that and keep it out of solid and print acceptance.

## 4. Repair, then repeat everything

Repair on a copy, never on the master. Name the repair and the output file.
After any repair, re-export and rerun the unit check, reload checks, solidity,
winding, volume, shell count, self-intersection and dimension checks. If a
repair changes the volume or a mating dimension beyond the design tolerance,
stop and fix the source instead.

## 5. Stop conditions

Stop and report the file, the failed check, the measured value and what was
tried when any of these remains after one repair attempt:

- unit or scale unclear, or bounds off the design envelope;
- not watertight, inconsistent winding, non-positive volume;
- degenerate or duplicate faces, non-manifold edges;
- self-intersection unresolved;
- shell or body count different from the design;
- any functional dimension outside tolerance.

These checks prove geometry only. They do not prove physical fit, layer
adhesion, strength or print success; printed coupons and the physical part are
the proof of those.
