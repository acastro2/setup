# Bambu Studio: slice, check, hand off

Facts for a Bambu Lab P2S (0.4 nozzle, AMS, macOS) learned on Bambu Studio 2.9 from an
11-plate project, with local checks on Studio 02.09.02.65 (P2S, 0.4 nozzle, PLA Basic,
0.20 mm layer, Textured PEI plate). Treat the checks as P2S-specific; re-verify every
version-specific fact on another printer or Studio version. Slicing and G-code checks do
not prove a GUI result, a physical print or hardware behaviour.

## Never start a print

Slicing, loading and preparing are yours. Pressing **Print** is the user's. Never click Print or
Print plate, never press `Cmd+Shift+G` (Print plate), and never send or start a job on the printer
through LAN, MQTT or an API. Leave the plate sliced and say which one.

Never discard, overwrite or save the user's unsaved work, and never quit another Studio
session or a window the user may be using. If saving, reloading or closing raises that
conflict, stop and ask the user to handle it.

## Confirm the real setup before slicing

Do not slice against a file name, an old preset or an assumption. Confirm with the user or the
actual Studio session:

- printer model, build plate type, nozzle size;
- filament type, color and slot, AMS mapping, and that each slot's physical spool matches;
- machine, process and filament profiles (the flattened profile files for CLI runs);
- the part fits the plate and build volume with the intended orientation;
- first-layer settings (bed temperature, brim/skirt, leveling/flow calibration) and supports.

If the printer, plate, nozzle, filament or AMS setup cannot be confirmed, stop and ask. Never
guess a preset or claim a physical setting is correct from the file name.

## The command line

Binary: `/Applications/BambuStudio.app/Contents/MacOS/BambuStudio`.

```bash
BambuStudio --load-settings "machine.json;process.json" \
  --load-filaments "filament.json;filament.json" --filament-colour "#F2B8C6;#FFFFFF" \
  --load-assemble-list assemble_list.json --arrange 1 --slice 0 \
  --export-3mf /ABSOLUTE/path/project.gcode.3mf
```

- `--slice 0` slices every plate. `--export-3mf` needs an absolute path.
- `--load-assemble-list` takes `{"plates":[{"plate_name","need_arrange","objects":[...]}]}`. Each object has
  `path`, `count`, `filaments` (1-based slot) and `print_params` (any process keys, per object: walls,
  infill, brim). Objects with the same `assemble_index` merge into one object (a two-colour part from two STLs).
  Export both bodies with ONE shared offset so they stay aligned.
- Make the editable project and the sliced one with two runs: `--export-3mf x.3mf` (no `--slice`), then
  the slice run to `x.gcode.3mf`.

### The CLI does not resolve presets: flatten them yourself

A preset file says `inherits` (parent preset) and `include` (G-code templates). The CLI applies neither.
Missing `include` is silent and dangerous: the P2S gets a generic stub start G-code with **no AMS load,
no plate detection, and a fixed 205 C purge**. Flatten in this order: the `inherits` chain, then each
`include` template, then the preset's own keys (own keys win). The system presets live in
`/Applications/BambuStudio.app/Contents/Resources/profiles/BBL/{machine,filament,process}/`.

Check every sliced plate's active G-code for the real P2S start in Reading the result below.

### The CLI defaults to Cool Plate

With no bed type the CLI slices for **Cool Plate at 35 C**, even on the P2S, whose machine preset lists Cool
Plate under `not_support_bed_type`. Set `curr_bed_type` in the process JSON (`"Textured PEI Plate"`,
`"Engineering Plate"`, ...). The filament's per-plate key then sets the bed (`textured_plate_temp`, `eng_plate_temp`).
Check `; curr_bed_type = ...` and `M190 S<temp>` in each plate's G-code. The printer checks the plate type at
start (`M972`), so the slice must match the plate on the bed.

### Reading the result

Run every slice in a fresh output directory. Check the process exit code first, then the files
and the content; do not judge the slice by one file's presence.

- **Exit code first.** A non-zero exit is a failed slice. Read the error output first.
- **`result.json` is not a failure flag by itself.** On a local `--info` run, Studio 02.09.02.65
  wrote `result.json` with `return_code` 0 and a `Success` message. Read `return_code` and the
  message/`error_string` in `result.json` when present; do not assume a file that exists means
  failure. Stop on a non-zero `return_code`. Keep earlier runs in separate directories.
- **Confirm the actual output.** Check that the requested `.3mf`/`.gcode.3mf` exists in the fresh
  directory and is the new file. A zero exit with no output is still a failed run.
- **Read success metadata.** On success read the `.gcode.3mf`: `Metadata/slice_info.config` has
  one `<plate>` per plate with `index`, `prediction` (seconds), `weight` (g) and `<warning>`/
  `<error>` entries; `Metadata/plate_N.gcode` is the G-code; `Metadata/model_settings.config` has
  `plater_name` per plate.
- **Check every plate's G-code, not only plate 1, on active lines only.** Every plate's
  `Metadata/plate_N.gcode` must contain active, uncommented `M972`, `M620` and `M190` lines.
  Commented lines such as `; M972 ...` do not count. Check all plates:

```bash
unzip -Z1 x.gcode.3mf 'Metadata/plate_*.gcode' | while read -r g; do
  echo "== $g"
  unzip -p x.gcode.3mf "$g" | grep -nE '^[[:space:]]*(M972|M620|M190)'
done
```

  Compare every line with the selected machine profile, plate and filament profiles, and the
  AMS slot mapping for that job. `M620 S<slot>A` selects an AMS slot; `M620 S0A` in a
  single-slot example is slot 0, not a fixed value for every job. `M972 S19` is the P2S
  plate-detection example, not a universal constant. Check `M190` against the selected plate and
  filament bed temperature. Heat commands in Bambu start G-code are indented: match
  `^[[:space:]]*M10[49] S(\d+)`, not `^M10[49]`. `M109 S205;` alone means the generic stub ran.
- **Surface every warning and error.** Report all `<warning>` and `<error>` entries from
  `slice_info.config` and any warnings printed by the CLI, with the plate index and text. Do not
  turn a slice with warnings or errors into silent success. An unresolved error stops the hand-off;
  an accepted warning is listed for the user.
- **Check the layer preview after slicing.** In the GUI, re-slice and then inspect the layer
  preview for the first layer, openings, supports and color or body registration. Layer preview
  is a post-slice check, not a pre-slice setting. Never press Print or Print plate.
- **Stop on unresolved failures.** A non-zero exit, missing output, missing or wrong active
  G-code line, or unresolved warning or error stops the hand-off. Report the plate, line or
  message; do not weaken the check to get a pass.
- **Slicer success does not prove a solid.** On Studio 02.09.02.65, `--info` returned
  `manifold=yes` and `Success` for a deliberately open STL that an independent reload
  rejected (`is_watertight=False`, `is_volume=False`). Never let auto-repair or a slicer
  Success message override a failed independent solid check; see
  [solid-checks.md](solid-checks.md).
- **T65535 is a diagnostic, not a clearance.** On the local Studio 02.09.02.65 check (P2S, 0.4
  nozzle, PLA Basic, 0.20 mm, Textured PEI) a `T65535` token appeared even on export. It matched
  the stock end template between `M620`/`M621` `S65535`. Flag it for review; it does not prove the
  plate is valid.
- **No false physical validation.** A zero exit, valid G-code and clean slice metadata prove only
  that Studio accepted the inputs and wrote output. They do not prove a physical print will fit,
  adhere or hold load. State that printed coupon/part checks remain.
- "unknown config type" when loading a preset: the file has no `"type"` key. Bambu writes user presets
  without it (the folder says the type). Add `"type": "filament"` to a COPY for a CLI test; never to the original.

## The GUI

- **One instance per project, never quit another session.** `open -a BambuStudio file.3mf` while
  Studio runs can start a second instance. Several instances can hold different loads of the same
  project, so the user can print a stale one. Never kill (`pkill`) a Studio process you did not
  start and never discard or save unsaved work. Check whether Studio already has unsaved changes
  or is in use by the user; to reload, ask the user to handle saving and closing. If a second
  instance would open, stop and ask instead of forcing it.
- **Startup prompts:** "New version" -> Cancel (the update is the user's call). "Restore unsaved
  project" -> do not discard or cancel away recovered work on the user's behalf; leave recovery
  to the user.
- **Confirm before slicing in the GUI:** the actual P2S printer/plate/nozzle/filament/AMS slot and
  profiles, that the part fits the plate, first-layer settings and supports. Never press Print or
  Print plate.
- Opening a `.gcode.3mf` loads the project but drops the slice: re-slice in the GUI before Print.
- After slicing, inspect the layer preview in the GUI for first layer, openings, supports and
  color or body registration. Never press Print or Print plate.
- After a GUI slice, compare one plate's total time and grams with the CLI's `slice_info.config`
  (`prediction`, `weight`). A match suggests similar settings; a gap points to a preset or plate
  type difference. Neither proves the GUI slice or the printer will behave as expected.
- **Slice a plate:** select the plate (object list or the plate strip), `Cmd+R`. The top-right Slice all /
  Print buttons can be blocked for screen control; `Cmd+R` per plate works. Help > Keyboard Shortcuts lists the rest.
- A locked Mac returns empty screenshots: check `ioreg -n Root -d1 -a | grep -A1 IOConsoleLocked`.
- If the user brings another app forward, stop. Do not fight for focus.
- Never read or print the printer access code in `BambuStudio.conf`.

## Filament presets for third-party brands

The installed P2S profiles cover only **Bambu** and **Generic** filaments. Many brands (Inland, CookieCad)
publish no Bambu profile, only settings on product pages.

1. **Create New** (Filament gear > Custom Filaments > Create New) is the only route the AMS can use: it writes
   a full preset with its own `filament_id` (`P` + hex). "Save as" presets and imported JSON that only
   `inherits` a system preset have no own id, so the AMS cannot select them (Bambu wiki, maintainers on GitHub).
   - Vendor: pick from the list (it has INLAND, Polymaker, eSUN...), else tick "Can't find vendor I want" and type it.
   - Type: scroll the list. Serial: e.g. Basic, Plus, Matte.
   - Base preset: the list shows only filaments that are visible in System Filaments. Tick the Generic base
     (e.g. Generic PETG) there first, or the list stays grey.
   - Tick the printer (Bambu Lab P2S 0.4 nozzle). Re-read the base before Create: the list order shifts as
     you add filaments.
2. Set the values in **Studio's editor**, not in the file. Studio syncs user presets with the Bambu account and
   overwrites local file edits on the next start. Route: Custom Filaments > pencil > Edit Preset, change, save icon.
   - Nozzle temperature is per nozzle variant (tabs: Direct Drive Standard / High Flow / E3D High Flow). The
     P2S stock nozzle is Standard; set all three so a nozzle swap stays in the vendor range.
   - Density shows only with **Advanced** on. The search popup can stick: click the editor title bar.
3. Prove it: restart Studio, re-read the files in
   `~/Library/Application Support/BambuStudio/user/<uid>/filament/base/`, and slice a test part with a copy of
   each (add `"type"`); check `M109`/`M190` match.
4. The user assigns AMS slots on the Device page and runs Flow Dynamics per spool.

**Values:** start from Bambu's Generic preset for the printer. Nozzle and bed temperatures and the part fan:
keep the Generic value if it is inside the vendor's published range, else clamp to the nearest end. Keep the
machine-specific values (speeds, retraction, max volumetric speed, flow ratio, pressure advance): calibration
sets those per spool. Log each change with its source page. Unofficial presets (MakerWorld uploads, forum
JSON): compare, do not adopt without a stated reason.

## Plates and materials (Bambu wiki)

- PLA: Textured PEI 45-65 C without glue. Engineering Plate: glue required for PLA. Cool Plate 35-45 C
  (not supported by the P2S).
- With PLA and a bed above 45 C, open the door or lift the top glass: chamber heat softens PLA in the extruder.

## Is there an MCP? (checked 2026-11-27)

- **Official: no.** An open pull request adds a native, loopback-only MCP server to Bambu Studio (Preferences >
  Other, default off, port 27183; tools for profiles, params, load, slice, AMS painting):
  `bambulab/BambuStudio#12481`. Check its state before you rely on it: `gh pr view 12481 -R bambulab/BambuStudio`.
- **Community, unofficial:** `slicewise-mcp` (flattens inherits and G-code templates, audits overrides, writes
  user presets), `danielefinocchiaro/unofficial-bambu-mcp` (projects, slicing, printer status; P2S slicing tested),
  `MoraesGil/bambu-studio-mcp`, `bambu-printer-mcp` (LAN printer control). Vet any of them before install:
  source, pinned version, what it writes.
- **Printer control:** Bambu firmware accepts third-party commands only in LAN-only mode with Developer Mode
  (cloud and Bambu Handy off). In cloud mode a tool can read status, but the user starts prints.
