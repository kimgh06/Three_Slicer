# Changelog

## 0.5.2 — 2027-01-01

### Added

- **WebGPU Compute Acceleration Suite & UI Integration (#91)**:
  - Added GPU compute modules for CNC drop-cutter heightfields (`cnc_dropcutter_gpu.js`), infill (`infill_gpu.js`), JFA+1 offsets (`offset_gpu.js`), travel optimization (`travel_gpu.js` + WASM `travel_phase.cpp`), CNC stock simulation (`cnc_stock_sim_gpu.js`), collision detection (`collision_gpu.js`), auto-orientation (`orient_gpu.js`), and SLA hollowing (`sla_hollow_gpu.js`).
  - Integrated GPU controls and diagnostics in `SliceBar`, `CncSimBar`, `ResinCard`, `StatsCard`, and `use_cnc_viewport.js`.
- **Parallel Toolpath Packing & Preview Build Pipeline**:
  - Added zero-dependency direct packer (`core/toolpath_pack.js`) that writes `iStart`/`iEnd`/`iHW`/`iColor`/`iLayer`/`iJoin`/`iTool` and chunk-copied LOD levels directly without allocating/copying redundant `position`/`hwa`/`segIndex` buffers (1M segments: 103.0 ms → 62.4 ms, 1.65× faster).
  - Added `toolpath_build.worker.js` and `core/toolpath_pool.js` to parallelize multi-plate toolpath builds with zero-copy Transferables and main-thread fallback.
  - Integrated optional `packToolpath` directly into `slicer.worker.js` `readback` so slice-all skips `layers` structured-clone copies and extra worker spawns (`Hylian+Shield.3mf` 28 plates, 15 workers: G-code 10.5s + `finishPreviews` 1.3s + `showPlateResult` 0.16s).

### Changed & Fixed

- Enabled `powerPreference: 'high-performance'` on `WebGLRenderer` and added dynamic DPR scaling (`scene/dynamic_dpr.js`) during Preview camera orbit/zoom.
- Trimmed `geometry.instanceCount` by `layerSegPrefix[hi + 1]` in `setLayerRange` so hidden upper layers are excluded from vertex shader submission.
- Removed `renderer.setPixelRatio(1)` resize churn during `impostor_toolpath.js` baking by binding `rt` before viewport/scissor updates.

## 0.5.1 — 2026-12-26

### Added

- **Filament Color & Material Rendering (Prepare + Preview) & GPU Palette Optimization**:
  - Instant filament color updates across Prepare bodies, held/stored Material Paint overlays (`recolorPaintOverlays`), and Preview toolpaths without invalidating slices or triggering auto re-slice (`VISUAL_ONLY_SETTINGS`), plus reverse sync from `<SettingsPanel/>` (`use_filament_sync.js`).
  - Single-owner filament material presets (`core/filament_materials.js`: PLA, Matte, Silk, PETG, Translucent, Carbon Fiber, Metallic) rendered via `MeshPhysicalMaterial` in Prepare and linear-space PBR-inspired shader lighting in Preview (`SEG_FS`), matching color spaces across both screens.
  - O(1) GPU tool palette uniforms (`uToolColors[16]`, `uToolMat[16]`, per-instance `iTool` across main & LOD geometries, `setToolPalette`) eliminating `iColor` buffer re-uploads in Filament view (with automatic fallback above 16 tools).
- **HueForge Height-Based Multi-Color (`custom_gcode_per_layer.xml`)**:
  - Parses and round-trips `Metadata/custom_gcode_per_layer.xml` `tool_change` entries into `layer_tool_changes` for the kernel (`params.cpp`, `emit_layer.cpp`), rendering 7-color HueForge prints accurately in Preview and per-tool filament stats.
- **Preview Playback**:
  - Added Play/Pause transport in `MoveBar` (`preview_playback.js`, `use_move_scrub.js`) with a 10-second default duration at `1×`, quick speed presets (`0.5×`..`10×`), and a free numeric input accepting any positive speed multiplier, driven imperatively at 60fps.
- **Compact & Collapsible Preview Stats Card**:
  - Reduced `.stats-card` footprint, added a 2-column grid for 4+ filament summaries, and added a collapse/expand (`−` / `+`) toggle.

### Changed & Fixed

- **High-Poly Relief Slicing Performance**:
  - Added `PolySpatialIndex` in `gcode_writer.h` for `island`, `internal_area`, and `overhang_crossings` / `outside_overhang_area`, and merged sequential `union_paths` loops in `pass2.cpp` `shell_regions` into single-pass Clipper unions (`JapaneseWave.3mf` 3.29M tris: Node PASS 1 72.7s → 10.8s, EMIT >120s → 7.5s; browser `mt` slice 6.5s).
  - Fixed PASS 1 watchdog in `use_slicer.js` so SAB progress kicks the timer instead of terminating healthy long-running PASS 1 slices at 60s.
- **Single-Tool & Palette Consistency**:
  - Preserved `single_tool` in `readBack()` / `previewFromGcode()` so non-T1 single-filament plates render in their assigned filament color and auto-open Preview in `Filament` view.
  - Unified fallback palettes (`TOOL_COLOR` derived from `DEFAULT_FILAMENT_COLORS`), preserved `filament_colour` when changing presets in `FilamentCard`, and restored full material appearance when disabling negative parts.
- **Gap Fill Kernel Fix (#88)**:
  - Honoured `gap_infill_speed=0`, `gap_fill_target`, and `filter_out_gap_fill` in Arachne/pass2.

## 0.5.0 — 2026-12-15

### Added

- **CNC Milling CAM & Material Removal Simulation (`Simulate` mode)**:
  - Dedicated `Simulate` tab in `TopBar` with 2.5D heightmap stock removal (`cnc_stock_sim.js`, `cnc_stock_sim_mesh.js`), 3D endmill + shank + holder assembly (`nozzle_marker.js`), playback transport bar (`CncSimBar`), visibility toggles & overcut/undercut comparison legend (`CncSimPanel`).
  - Kernel CAM upgrades in `slice_cnc.cpp`: `ramp`/`helix` entry strategies, `autoTabCount` holding tabs, `rough3d` stock-clipped XY clearing, `climb`/`conventional` cut modes, `finishPass` spring pass, `leadRadius` lead-in/out arcs, and `grblhal` dialect.
  - Safety diagnostics: `CNC_HOLDER_COLLISION`, `CNC_SHANK_COLLISION`, `CNC_GOUGE_DETECTED`, `CNC_NON_CENTER_PLUNGE` (with `centerCutting` tool flag), and separated `CNC_WORKHOLDING_UNVERIFIED` / `CNC_SPOILBOARD_UNVERIFIED` warnings.
  - Viewer CAM UX: `Vc / fz` feeds & speeds calculator, material presets, 400-line `GcodePreviewModal`, tool library JSON import/export, and semantic `Validation passed / incomplete / failed` badge colors.
- **UI & E2E Test Suites**:
  - Added Playwright WebGL/E2E suite (`npm run test:ui`: `e2e_fff`, `e2e_sla`, `e2e_cnc`, `e2e_plates_ux`) and `viewer-package/tests/test_ui_contracts.mjs`.

## 0.4.5 — 2026-11-30

### Added

- Nine more `sparse_infill_pattern` values slice with upstream's own Fill classes instead of falling back to
  rectilinear (issue 80): `cubic`, `quartercubic`, `tri-hexagon`, `alignedrectilinear`, `lateral-lattice`,
  `lateral-honeycomb` and `crosszag` were already compiled in `FillRectilinear.cpp` and only missing from the factory;
  `adaptivecubic` and `supportcubic` come from OrcaSlicer's `FillAdaptive.cpp`, with the octree built once per slice
  over the seated mesh. New params `lateral_lattice_angle_1/2` and `infill_shift_step`. Filament on the 3M-facet
  benchmark model: cubic 9921 mm, adaptive cubic 9114 mm, support cubic 9020 mm; adaptive cubic slices 1.8 s slower
  than cubic there (octree build, st). Support cubic leaves out upstream's internal-bridge overhangs, which the kernel
  builds per layer after the octree.
- `result.warnings` carries `'sparse_infill_pattern_unsupported'` when a pattern the kernel does not draw was sliced
  as rectilinear (`stats.sparse_infill_unsupported`, decided by `build_sparse` itself). The settings panel labels
  those options, and `ignoredKernelSettings()` reports them. Still unsupported: `lightning`, `line`, `lockedzag`,
  `tpmsd`, `tpmsfk`, `hilbertcurve`, `archimedeanchords`, `octagramspiral`; on a multi-material slice every pattern
  but rectilinear.
- The process card has a Save button: the process settings alone as the process `.json` OrcaSlicer imports and
  `readPresetFile` reads (issue 79). They used to be saved only inside a printer bundle, and only under a preset name.

### Changed

- The nine patterns the kernel already drew are byte-identical, and golden is unchanged.

## 0.4.4 — 2026-11-20

Slice-all of a 28-plate project (Hylian Shield, Bambu Lab P1S, organic tree support) in Chrome, 8 workers, GPU on,
classic walls: 19.3-19.9 s -> 7.1-7.5 s to the last plate's G-code, previews ready at 8.4-8.8 s, Chrome memory peak
8.4 -> 7.1-7.7 GB.

### Added

- With the GPU on, an organic tree support's branches are made on the GPU: the kernel stops after upstream's overhang
  detection and tip placement, `support_gpu.js` builds every layer's support body, and the kernel finishes the slice
  with upstream's interfaces and toolpaths. These branches are this package's own, not upstream's, and the stats card
  says so. A GPU failure after the capture finishes with upstream's support, byte for byte. Rafts, other tree styles
  and multi-material keep upstream's support.
- `set_thread_limit` on the kernel and `threads` on the slice message: each pool worker runs with a share of the cores.

### Changed

- Organic tree support runs threaded on the mt kernel, and the slim, strong and hybrid tree loops are threaded; each
  gives the serial G-code (`test_tree_support_mt.mjs`).
- The tip capture precalculates only the volumes tip placement reads (the project's captures 34.3 -> 10.9 s, every tip
  the same).
- Slice-all queues the selected plate first, then the largest plates, with the other workers opening on small plates.
  Auto uses every core on mt, each worker with a thread budget. The G-code read-back for the previews runs in the
  workers, and in a slice-all after the last plate is cut.
- Kernel CPU work with byte-identical output: `FastInt` as the big integer of boost's Voronoi predicates, `fast_atof`
  in the cooling buffer, no "actual speed" moves in the time estimator (the five largest plates of that project now
  keep their time estimate), nothrow moves for `Polygon` / `Polyline`.
- `build.sh` builds outside macOS Homebrew with an activated emsdk and `WASM_DEPS_INCLUDE`.
- The kernel wasm is 12% smaller: `slicer_core.wasm` 6,506,892 -> 5,741,239 bytes (brotli 1,457,481 -> 1,305,653),
  `slicer_core.mt.wasm` 6,750,898 -> 5,988,970. Three build changes, G-code byte-identical on every path the golden
  and wide dumps cover (st and mt): the nlopt algorithms the SLA support chain never selects are stubbed instead of
  linked (-187 KB), `PrintConfig.cpp` is compiled without its tooltip, label, sidetext and category strings (-236 KB),
  and the TUs that run once per slice (the config subsystem, GCodeProcessor, WipeTower, PressureEqualizer, the
  PlaceholderParser group) are compiled at -Os (-355 KB). `test_kernel_size.mjs` keeps each wasm under a byte budget
  and fails when a stripped string comes back. The GPU support phase and `FastInt` in this release add part of it
  back: `slicer_core.wasm` ships at 5,876,528 bytes and `slicer_core.mt.wasm` at 6,118,191.

## 0.4.3 — 2026-11-07

Performance work measured in Firefox and Chromium, and the changes that let the browser extension be listed on
Firefox Add-ons (AMO).

### Changed

- The single-threaded kernel ships its wasm as a file, `engine/src/slicer_core.wasm`, as the threaded one already did.
  Inlined, the glue was a 7.2MB script, and AMO's validator refuses any JS file over 5MB; it is 85KB now. Vite and
  webpack emit the wasm as an asset. A host that serves the package files itself has to serve this file as
  `application/wasm` too, and from another origin with `Cross-Origin-Resource-Policy: cross-origin`. G-code is
  byte-identical to the inlined build.
- A plate's toolpaths are skipped when the plate is off screen. Zoomed onto one of 28 sliced plates (Hylian Shield,
  M5 Pro, DPR 2), GPU time per frame went from 16.0 to 1.4 ms in Chromium and from 17.8 to 2.1 ms in Firefox. The
  whole-bed view is unchanged at about 14 ms.
- Hover, the paint brush and Measure pick through a per-mesh grid instead of testing every facet. Hover picks at most
  once per frame and not while a button is held, so an orbit or a drag no longer raycasts the scene.
- Slice progress and the plate tabs' run state re-render once per frame, however many pool workers report.

### Added

- `npm run pack:firefox` in `web/extension` builds the zip for an AMO upload.

## 0.4.2 — 2026-11-03

### Added

- Object tools in the ribbon: Arrange, Orient, Measure, Boolean, Cut, Negative part, Text, Seam painting and Variable
  layers. Boolean, Cut, negative parts and engraving run on the kernel's CGAL (`mesh_boolean`); a non-solid input is
  refused with a typed `MESH_BOOLEAN_…` code. Arrange and Orient are this package's own algorithms.
- Seam paint reaches the kernel as `seam_enforcers` / `seam_blockers`, on classic, Arachne and multi-material walls, and
  round-trips through a 3mf as `paint_seam`.
- Variable layer height (`variable_layer_heights`, Z bands). It is refused with support, raft, spiral mode and several
  filaments (`UNSUPPORTED_VARIABLE_LAYERS`), and a band under 0.01 mm is `INVALID_VARIABLE_LAYERS`.
- `textFonts` prop: fonts the Text tool offers beside its built-in Latin one. The demo binds Noto Sans CJK for Korean,
  Japanese, Simplified and Traditional; a `.ttf` or `.otf` upload lasts for the session.
- Fine adjust: holding Alt (Option) opens typed position, angle and size for the gizmo's mode, with fine drag snap; a
  Hold button keeps it on.
- Measure snaps to corners and edges while Ctrl (Cmd) is held, and previews the second point under the pointer.

### Changed

- The window is a title row with the menu bar, a labelled ribbon, the canvas and a task pane; sidebar sections are
  collapsible boxes, and the plate tabs sit over a split slice button that fills with each plate's progress.
- The gizmo stands outside the selection and is sized by it. A rotate ring turns by the angle the pointer sweeps around
  it (a 30 degree sweep measured 56 to 146 degrees before).
- In move mode a left drag on a model or inside its box moves it on the bed; the right button and empty space orbit.
  The right-click menu opens on release, on an object only.
- The arrow keys follow the gizmo's mode: 10 mm, 15 degrees, 5% (Shift 1 mm, 5 degrees, 1%), and move every selected
  object.

### Fixed

- Text placed low on a wall went under the bed, and the kernel's seat lifted the whole plate by that much (a 20 mm cube
  sliced as 138 layers).
- An undo after moving a multi-selection restored pivot-relative positions and moved nothing.
- A copy, a duplicate and a split keep the object's filament.

## 0.4.1 — 2026-10-28

### Added

- Up to 30 plates (was 9; upstream allows 36). A 3mf with more plates than 9 was cut to 9 on import, leaving the other
  plates' objects where the file put them. The plate bar wraps into rows.
- `loadModel` accepts a `File` or `Blob`, and a 3mf goes to its parse worker unread. `preloadModel` starts a parse the
  viewport's next load takes over, `warmLoaderFor` starts the parse workers for a file still on its way, and
  `adoptParseWorker` takes a parse worker the host started before the bundle loaded. `three-slicer-viewer/workers`
  exports the worker factories, and `openableExtensions()` (`three-slicer-viewer/loaders`) lists every extension the
  viewport opens.

### Changed

- A 3mf whose meshes sit in one large part (every MakerWorld project) is read by several workers while it inflates.
  Measured on a 51MB, 303MB-of-XML project in the browser extension: 1,241ms to the scene before, 458-502ms after.
- Loaded meshes are flat-shaded without a normal attribute (136MB less GPU upload on a 3.79M-facet model; a rendered
  Benchy differs in 110 of 1,024,000 pixels, by at most 1 level).

### Fixed

- A 3mf object's `support_enforcer` / `support_blocker` parts were merged into the printed mesh when the object had no
  per-volume face ranges (a 30mm enforcer cube stuck out of two objects of the Hylian Shield project and lifted them 6mm).
- A large plate layout drew its far plates as background: the camera's far plane was fixed at 3000mm. The depth range
  now reaches the whole layout at the same far/near ratio.
- Under a Content Security Policy without `'unsafe-eval'` (a browser extension page) neither kernel loaded and every
  setting stayed enabled. Both kernels are linked with `-s DYNAMIC_EXECUTION=0` (mt wasm byte-identical, golden
  unchanged), and the toggle evaluator parses `enable_if` itself; `test_toggle_parity.mjs` pins it to what `Function`
  gave over every upstream rule.

## 0.4.0 — 2026-10-24

### Removed (breaking)

- `three-slicer/viewer`, `three-slicer/viewer/toolpath`, `three-slicer/viewer/loaders`, `three-slicer/viewer/gcode`
  and `three-slicer/components`. They were wrappers over `three-slicer-viewer` kept for the pre-split import paths.
  `three-slicer` now contains no React code and no longer declares `react`, `react-dom` or `three` as peers.
  Migration: import the components from `three-slicer-viewer` (list it in your own dependencies at the same
  version as `three-slicer`) and pass the kernel and upstream's data as props:

  ```jsx
  import Viewport, { useSlicer } from 'three-slicer-viewer'
  import SettingsPanel from 'three-slicer-viewer/components'
  import { makeSlicerWorker } from 'three-slicer/client'
  import { bundledCatalog } from 'three-slicer/settings'
  import { schema, uiTree } from 'three-slicer/data'
  import { makeCfg, disabledKeys } from 'three-slicer/toggle'

  const slicer = (deps) => useSlicer({ ...deps, makeWorker: makeSlicerWorker })   // module-level: it is a hook
  const toggle = { makeCfg, disabledKeys }

  <Viewport slicer={slicer} catalog={bundledCatalog} settings={settings} setSettings={setSettings} />
  <SettingsPanel schema={schema} uiTree={uiTree} toggle={toggle} settings={settings} setSettings={setSettings} />
  ```

  The subpaths `/viewer/toolpath`, `/viewer/loaders` and `/viewer/gcode` are `three-slicer-viewer/toolpath`,
  `/loaders` and `/gcode`, unchanged.

## 0.3.5 — 2026-10-16

### Fixed

- The real wipe tower (`wipe_tower_real: true`) read past the end of its filament table on a tool change to or from
  T2 or above (#69). The kernel registered filaments for tools 0 and 1 only, so the third tool's wipe moves took
  their feedrate from whatever memory followed: `F0` or a value that changed from one slice to the next, and the
  toolchange comment named no material. Every tool the change involves is now registered. On a three-extruder
  slice the wipe moves went from 114 `F0` lines to none, and three runs give the same G-code. Each block now has the
  shape the two-extruder tower always had. The default tower (the ring) and two-extruder slices are unchanged.
  `wipe_tower_real` still defaults to `false`.

### Changed

- The kernel's own C++ and its tests were rewritten for readability: abbreviated names written out, one statement
  per line, no ternaries, and one shared module for the test meshes. The kernel's output is unchanged, checked with
  the golden G-code dump and a per-call hash of every kernel result in the test suite. Parameter keys, `stats`
  fields and the worker protocol are unchanged.

## 0.3.4 — 2026-10-11

### Added

- The G-code follows the printer profile for every FFF printer in the bundled catalog. This applies when the host
  sends a printer's custom G-code; a slice without one stays on the kernel's raw path and its output is unchanged.
  - The custom G-code bridge sets the template variables upstream's `GCode::_do_export` sets, in its order (object
    names, the adaptive bed mesh, preset names, pre-cooling temperatures, every `print_config_def` default).
    `CUSTOM_GCODE_ERROR`s over the catalog: 112 -> 0.
  - Coordinates are written in the printer's frame, centred on `printable_area`: delta and round beds and origins
    other than (0,0) included. The scene draws the real bed outline and checks a footprint against it; 3mf
    placement, injected G-code and the prime tower use the same frame. Profiles printing off the bed centre: 128 -> 0.
    `bedOrigin` / `bedCenter` (`three-slicer/settings`) convert a stored printer coordinate to the plate frame.
  - First-layer and later-layer nozzle and bed temperatures follow upstream's rules, including the `curr_bed_type`
    plate temperatures and chamber `M191`.
  - Machine commands are formatted per firmware flavor: temperatures, pressure advance, absolute E, firmware
    retraction, `z_offset`, the machine envelope, Klipper's velocity limits, the Machinekit postamble.
  - Upstream's per-role speed table, the small-perimeter slowdown, and per-role acceleration and jerk within the
    machine limits.
  - Upstream's `CoolingBuffer`, ported verbatim, runs over each finished layer: fan curves, layer-time slowdown, the
    overhang, bridge, interface and ironing fans. The overhang fan is decided per wall segment from its overlap with
    the layer below (Benchy on an A1 mini: fan commands 19 -> 665, OrcaSlicer 653).
  - `before_layer_change_gcode`, `layer_change_gcode` and `time_lapse_gcode` are expanded in print order.
  - A tool change runs upstream's `set_extruder` sequence: `filament_end_gcode`, `change_filament_gcode` with its
    variables, the T command when the template does not write one (`M1020` on Bambu Lab), `filament_start_gcode`
    and pressure advance. Two-filament sweep over the 921 FFF printers: 0 errors, 0 leftover slot lines.
  - Thumbnails in PNG and QOI where the printer asks for them, and a 512x512 `plate_N.png` in a `.gcode.3mf`.
    `file_start_gcode` is written at the top of the file; `@PRINT_TIME_SEC@`, `@USED_FILAMENT_LENGTH@` and the M73
    lines are filled from the estimate.
- `reduce_infill_retraction`: a travel that stays inside the layer's internal region is not retracted (Benchy on an
  A1 mini: retractions 4928 -> 2726, OrcaSlicer 1586). The region is wider than upstream's because top and bottom
  surfaces are not split from internal solid infill yet.
- The slice notice names profile settings the template path does not apply, instead of dropping them silently
  (`partialSupport`, code `PROFILE_PARTIAL_SUPPORT`) — today `retract_length_toolchange`.
- A user preset file can inherit from an abstract printer of the catalog.
- `examples/octoprint`: a demo that uploads the exported G-code to an OctoPrint server through `<Viewport onExport>`.

### Changed

- A finished FFF slice is previewed from the G-code it exports, start and end G-code included, so a sliced plate and
  the same file opened again show the same layers, segments and filament (Benchy: 241 layers, 5279.3 mm on both; it
  was 240 / 5255.5 mm before). Reading back 13 MB of G-code took 192 ms. Economy mode and resin plates stay on the
  kernel's stream.
- Consecutive toolpath beads meet at a turn instead of leaving a wedge on its outside: each endpoint carries the
  heading of the extrusion it joins (4 more bytes per segment instance). Turns past 140 degrees keep a square end.

### Fixed

- The top layer was lost: the kernel cut each layer at its top, so the top face's plane cut nothing and a 20 mm cube
  printed 99 layers, 19.8 mm. Layers are now cut at their middle, as upstream's `generate_object_layers`, on every
  path. A model's G-code changes in its top shells (cube 99 -> 100 layers); every layer below them is unchanged.
- Vector enum settings sent by the host (`overhang_fan_threshold`, `z_hop_types`, ...) were read as empty lists, so
  the template path ran on their defaults.
- A C++ float literal in a schema default list (`280.f`) was extracted as two values. Six defaults were affected,
  `flush_volumes_matrix` among them, so a template-path tool change purged nothing.
- The viewer shipped the previous extraction's copy of the lean schema.
- Opening a 3mf whose settings name no printer replaced the chosen printer with the 200 mm default and no start
  G-code. Such a project now keeps the chosen printer.
- The move scrub read 0 / 0: the toolpath handle had no `setMoveRange` and no `data`.

## 0.3.3 — 2026-10-01

### Added

- The layer contours can be computed on the GPU. The viewer's slice bar has a GPU select (`gpu_acceleration`:
  `auto`, `on`, `off`), and the worker's slice message takes `gpu: true`. `auto` uses it on the single-threaded
  kernel only, where a 3M-facet slice went from 9.8 to 7.6 s; the threaded kernel gains nothing measurable. A GPU
  slice's G-code differs from the CPU slice's in its vertices (same contour area), and the result's
  `stats.contour_engine` says which engine ran.
- On the single-threaded kernel the GPU also cuts the mesh into layers and chains the loops (`stats.contour_front`
  `'gpu'`; the slice card reads "Contours cut and unioned on the GPU"). The kernel hands its mesh over instead of
  cutting every layer itself: on a 3M-facet model that part went from 419-442 ms to 34-154 ms plus 64-153 ms on the
  GPU. A layer the GPU cannot close is cut by the kernel as before.
- `support_style` `tree_slim`, `tree_strong` and `tree_hybrid` reach the kernel as `tree_style`. They used to slice
  as organic.

### Changed

- The threaded kernel ships its wasm as a file, `engine/src/slicer_core.mt.wasm`, instead of inlining it in
  `slicer_core.mt.js` (6.4 MB -> 107 KB). Every pthread worker loads the glue, and the inlined bytes cost each of
  them about 60 MB of V8 heap; Chrome holds every isolate of a tab in one 4 GB heap region, so slicing several plates
  at once crashed the tab ("V8 javascript OOM"; 3 workers on a 6-plate project: 4 crashes in 6 runs). With the file,
  3 to 8 workers ran without a crash and peaked at 1.2-1.9 GB. A bundler emits the file as an asset; see
  "Multithreaded WASM" in the README for serving it.
- Tree support (slim, strong, hybrid) runs four of its loops on every thread of the threaded kernel: a 1.13M-facet
  hybrid plate went from 91 to 21 s, with the same G-code as the single-threaded kernel.
- Tree support unions each layer's support circles per group of overlapping circles instead of all at once. On the
  same plate the slice went from 21.2-21.6 to 18.9-19.0 s (threaded) and from 110.3 to 98.0 s (single-threaded).
  The support area is unchanged; its G-code vertices come out in another order (support extrusion 4113.49 ->
  4113.50 mm, every model path unchanged).
- Tree support finds overhangs on every thread of the threaded kernel (it ran on one): on the same plate the slice
  went from 18.6-18.9 to 17.6-17.7 s, with the same G-code.
- Tree support no longer recomputes the same offsets while it drops branches and groups overhangs (a dilation per
  node move, a whole-layer line clip per segment, a region offset per cluster tried): on the same plate the slice
  went from 17.1-17.3 to 15.5-15.6 s, with the same G-code.
- Tree support's threads no longer queue on two locks while they move branches (one over the line-cut cache, one
  around every new node), the branch spanning trees are built in one pass per vertex and per part on threads, and the
  layer outlines are prepared beside overhang detection instead of after it: on the same plate 15.6 -> 13.9-14.1 s,
  then 10.2-10.3 -> 9.7-9.8 s, with the same G-code.
- Tree support unions each group of overlapping circles as a tree of smaller unions, split by position: draw_circles
  4.6 -> 2.3 s on the same plate (11.6-11.8 s slice). The support area is the same; the intermediate unions round
  their crossings once more, so the support G-code moves slightly (support extrusion 4113.50 -> 4113.56 mm, the worst
  layer 0.27 %, every model path unchanged). Clipper2's union measured slower and is not used.
- Arachne walls are written by the threaded kernel's G-code writers like every other path (they were written on one
  thread): on the same plate emit 3.2 -> 1.7 s (11.7 -> 10.2 s slice), with the same G-code, toolpaths and widths as
  the single-threaded kernel.

- The toolpath preview culls back faces and, far from the camera, draws every 2nd or 4th layer that many layers
  thick (raft and skirt layers and a cut layer range keep full detail). Measured on a 6-plate project with 14.6M
  segments: 67.8 -> 34.8 ms per frame, the overview 27.6 -> 9.6 ms.
- Switching plates no longer recolours every plate or builds the focused plate's G-code Blob (332-574 ms -> no task
  over 50 ms). "Export G-code" builds its plain `.gcode` on click and hands it to the host's `onExport` like the other
  exports; it used to be a prefilled download link that bypassed `onExport`.
- A 3mf loads with each part inflated by `DecompressionStream`, read from its bytes and baked (normals, bounds) in
  the parse worker, with the build items spread over copies of that worker: 1338-1352 -> 367-372 ms on a 52 MB
  project, with the same meshes. zip64 and encrypted archives keep the previous reader.

### Fixed

- A click on a plate in Preview did nothing; it now selects the plate.
- Tree support could lose a whole support island's paths on a layer: reordering a layer's paths dropped any group of
  paths whose first or last member was empty, with every path in it (a 3M-facet tree-slim model lost 64.6 mm of
  support paths over three layers). Only the empty members are dropped now. Models where it did not happen slice to
  the same G-code.
- Tree slim, strong and hybrid crashed the kernel on any model.
- The same tree slim or strong input could slice to different G-code from run to run (a tie in the minimum spanning
  tree was broken by memory address).
- A Bambu Lab X2D or H2D project failed every slice with `CUSTOM_GCODE_ERROR`: the start G-code reads
  `first_filaments` and `first_non_support_filaments` per physical nozzle, which were missing or not mapped.
- A plate whose objects are all on one filament other than the first printed with filament 1: the start G-code
  loaded it (`M620 S0A` on a Bambu Lab printer) and its temperature, flow and retraction were used. The kernel
  takes `single_tool`, which the viewer sends for such a plate, and prints with that filament's values; the
  start and end G-code see it as `initial_extruder` / `current_extruder` and the footer reports its use.

## 0.3.2 — 2026-09-21

### Added

- The prime tower is set per plate. The Prime tower card carries the same Global | Plate switch as the Process,
  Printer and Filament cards: in plate scope its mode, width, purge destination and purging table become that
  plate's override. The position was already per plate (`wipe_tower_x/y[plate]`) and stays in the global map.
- A saved `.3mf` carries the per-plate overrides and the global map's non-schema keys (`wipe_tower_real`,
  `sla_antialias`) in a member of its own, `Metadata/three_slicer_settings.json`, and an import restores them.
  Upstream has no place for either and ignores the member, so OrcaSlicer still opens the file on the global preset.
- The kernel can tag every extrusion run with upstream's `;TYPE:` (`gcode_role_tags`, opt-in; the viewer turns it
  on), from the same role the preview draws. A saved G-code read back as text colours as the slice did.
- "Export all" writes one `.gcode.3mf` (upstream's "Export all plate sliced file") instead of one `.gcode` download
  per plate: each plate's G-code as `Metadata/plate_N.gcode` with its MD5, the estimate in `slice_info.config`, no
  meshes. Opening one (drop, picker or `files`) puts every plate's G-code back on its plate and makes the viewer
  preview-only until it is closed from the top bar or a model is loaded. The `gcode` prop also takes a
  `{ plateIndex: text }` map. A resin plate still exports as its own `.sl1`.
- The sidebar's Export G-code button saves every sliced plate in one `.gcode.3mf` (upstream's "Export all sliced
  file"). Its ▾ menu holds the viewed plate alone as a `.gcode.3mf` and the plain `.gcode`. It also works on an
  opened `.gcode.3mf`, so a print job can be saved again.

- The Open button and the drop target take a plain `.gcode` / `.gco` / `.g`. It opens on the selected plate
  through the same path a `.gcode.3mf` takes: the top bar names it and closes it. A file with no printable move is
  refused before it opens. The demo app's own Open G-code button is gone.
- An exported G-code states its filament colours (`; filament_colour` in the config block, where upstream reads
  settings), so it opens in its colours here and in OrcaSlicer. A file that already states a palette keeps it; the
  kernel's G-code itself is unchanged.

### Changed

- The ring / real tower choice is the settings key `wipe_tower_real` (a viewer knob, like `sla_antialias`) instead
  of component state, so it follows plate overrides and survives a save. Absent means the ring, as before.
- The tower stand-ins are decided per plate: a plate gets one only when it changes tools itself, and each plate
  draws its own width and on/off. A dragged or typed tower position is kept on the bed.
- The tower stand-in is selected alone and only translated. It no longer joins a multi-selection, takes a
  rotate/scale gizmo, or adds an undo entry that undid nothing.

### Fixed

- An opened multi-material G-code drew its model as prime tower in the Feature view: the multi-material path wrote
  no role marks, so everything after a tower's comment inherited it until the next layer.
- A loaded G-code was drawn in the session's palette instead of its own. The Filament view reads each plate's
  palette from its result (the file's, with the session's filling the holes), and every tool the result used gets
  a colour, so a file with more tools than the session has filaments no longer shows T3 in three different colours
  across the toolpath, the stats card and the legend. The G-code reader reports per-tool filament
  (`filament_mm_by_tool`).
- The drop overlay and the load-rejection message listed STL/OBJ/3MF/AMF/PLY by hand: neither named STEP, which the
  demo registers, and the overlay named neither SL1 nor G-code. Both now read `SUPPORTED_EXT`.
- The G-code reader dropped a `;TYPE:` written between a layer marker and the layer's first move (Cura's
  `;LAYER:` files, this kernel's raft layers), reading that run as wall.
- The drop highlight stayed on after a drop the host handled itself (the demo app's `.gcode` drop): the canvas's
  own handler never ran and a drop fires no `dragleave`. The window's capture phase now clears it.
- Injected G-code moved half a bed off its plate whenever the plate grid was re-laid out (adding a plate, editing
  the bed): the re-layout set every display offset to the plate origin, dropping the bed-corner offset injected
  G-code carries. Offsets now move by the origin's delta.
- Two objects on the same spot sliced to nothing. The kernel slices the merge of every object as one mesh and filled
  the layer loops even-odd, so coincident shells counted as "inside twice". Segments are now oriented by the facet
  normal and filled NonZero, upstream's Regular slicing mode, in the FFF, multi-material and SLA paths. Measured: a
  project imported twice printed 1,210 mm of a 42,984 mm model before, the full model now. Clean meshes slice the
  same regions (0 area difference on the fixtures, under 0.0003 mm² per layer on the Benchy), but a loop can start
  at a different vertex, so G-code of models other than the golden fixtures may differ in point order.
- A saved `.3mf` with a tower position on some plates and automatic placement on others wrote `null` into
  `wipe_tower_x/y`. OrcaSlicer's loader stops reading the whole file at an array entry that is not a string, which
  dropped the 17 settings after it, `z_hop` and `z_offset` among them. The hole is now written as the schema default
  for upstream and kept as a hole in `Metadata/three_slicer_settings.json`.
- The GPU SL1 mask path (`sla_antialias`, `sl1_parity_gpu.js`) counted surfaces above the plane as a parity, so two
  coincident objects came out empty in the masks while the slice and its supports treated them as solid. The count
  is now signed by facing (NonZero), the kernel's fill rule.
- Painting one plate and then another discarded the first plate's paint, and a copy placed where the original sits on
  its own plate took the original's paint over (the original then sliced single-material, the copy printed both).
  Paint now lives on each object (`core/paint_store.js`): the selector is written back to it before it switches
  mesh and loaded from it after; slice-all pool workers load their plate's paint; a 3mf save writes every plate's
  brush strokes (it used to save them only for a single-plate project); copy, duplicate and paste carry the paint,
  and a split hands each part the marks on its own facets.
- A brush stroke painted only the first object of the plate being painted: the hit facet was sent in the hit
  object's own numbering, not the plate merge's. A stroke now also carries across plates — reaching an object on
  another plate selects that plate and keeps painting there, and an object added to the plate while the brush is
  open is painted too.
- Dragging a painted object no longer drags the paint of the other objects on its plate along with it.
- A paste pressed right after a copy pastes that copy; a double-pressed delete records one undo step; a drag
  committed while a slice loads its plate's paint no longer reaches the worker before that slice.
- A paint export the worker fails no longer discards the unsaved strokes (the swap stops instead), and Clear
  pressed during a plate switch clears the plate it lands on instead of doing nothing. Strokes made right after
  switching between the support and material brushes are no longer saved as the other kind of paint.
- Switching between the support and material brushes with the section plane on no longer leaves the kernel a
  shifted plane on plates past the first; support-only paint stays drawn after a drag on its plate; a slice that
  leaves support paint out under material paint says so again.
- Paint for a filament that is not configured (T3 painted, then the list cut to two) no longer widens the extruder
  count on a slice-all pool worker only; every path leaves it out and the slice says so.
  Every plate's paint stays drawn, not only the plate being painted.
- Review fixes to the paint store, each reproduced before the fix: a slice-all pool worker printed the previous
  plate's paint on an unpainted plate; opening the support brush filed another plate's material paint as support
  paint; a 3mf save wrote every object under one paint attribute and let an empty support map hide material paint;
  a worker replaced by the watchdog wiped the stored paint of the plate it held; and a save waiting on a worker
  that was then terminated stayed on "Saving…" with the viewport blank. Worker replies now echo a `requestId`, so
  an error reply ends only the request it belongs to.

## 0.3.1 — 2026-09-16

### Added

- `three-slicer-viewer/settings` (and so `three-slicer/settings`) exports the kernel derivation's own fallbacks:
  `FFF_FALLBACKS`, `SLA_FALLBACKS`, `AUTO_LINE_WIDTH`, `BED_FALLBACK`, `MACHINE_LIMITS`. Frozen; they are the values
  `deriveKernelParams` / `deriveSlaParams` use when neither the settings map nor the schema gives one, and they are
  deliberately not the schema defaults.
- Theming: both shadow roots take their colours from 43 custom properties (`--vp-accent`, `--vp-dark-surface`,
  `--vp-light-text`, …) a host can set on any ancestor. `VIEWER.md` ("Theming") lists them with their defaults.

### Changed

- `deriveKernelParams` with an empty or malformed `printable_area` now derives a 200 x 200 bed (the schema's own
  default), not 256 x 256. Every viewer fallback already assumed 200; a well-formed value is unaffected.
- `buildSegmentData(layers)` without a default line width falls back to 0.42 (the kernel's auto width), not 0.4.
  Callers that pass one, as the viewer does, are unaffected.
- One grey for "no colour to read": a blank filament slot, a stats swatch past the palette, an unparseable hex in
  the toolpath palette and an unpainted facet (`UNPAINTED_COLOR`) are all `#888888` (were four different greys).
- The toolpath legend (speed / fan / temperature views) falls back to the schema default for a value the settings
  map holds but cannot parse, instead of literals that disagreed with it (support speed 35 vs 80, nozzle 210 vs 200).
- The stylesheets carried 152 literal colours, many of them near-identical shades of one role; each group now uses
  its most common member, so a few shades move slightly. Visible: the "advanced" badge is the info blue
  (`#2b6cff`, was `#3673c3`), the "simple" badge the accent green, and the prime-tower card's number inputs are
  light like every other sidebar input (they were styled for the dark viewport).
- Vendor process presets now carry `support_type`, so applying one sets the support type it was authored with.

### Fixed

- Importing a project that places objects on more than one plate failed with "dropPlateResult is not defined"
  and left every object on the selected plate (since 0.2.5). `test_3mf_project.mjs` now loads a two-plate project
  through the model loader.
- The Process card's Global|Plate toggle has the ↺ that drops the plate's whole override, like the other settings
  cards; the viewer never passed it the handler.
- Importing a project kept its filament colours in the viewer but not in the settings map, so a blank entry saved
  back as blank and a list past 16 filaments saved whole.
- `three-slicer@0.3.0` shipped a tool-state file under `types/.omc/`, and `three-slicer-viewer` would have shipped
  one from `src/settings/.omc/`. Both `files` lists now end in `!**/.omc`, and `pack_check.sh` fails on any
  dot-path in either tarball.

## 0.3.0 — 2026-09-08

The viewer is its own package. Everything that displays — model loading, G-code parsing, the GPU toolpath
renderer, the settings transforms, `<Viewport/>` and `<SettingsPanel/>` — now ships as
[`three-slicer-viewer`](https://www.npmjs.com/package/three-slicer-viewer) under **MIT**, so it can go into
closed-source products. `three-slicer` stays AGPL and keeps every entry point it had: `three-slicer/viewer` and
`three-slicer/components` are now thin wrappers that plug the WASM kernel and the vendor catalog into the
permissive package. Which files could carry which license, and why, is `packages/PROVENANCE.md`; the plan the
split followed is `packages/RELICENSE.md`.

### Added

- `three-slicer-viewer` (MIT): `<Viewport/>` with `slicer` and `catalog` props (defaults: a no-op slicer and an
  empty catalog), `useSlicer({ makeWorker })` — the slicing hook with the kernel injected —, `/toolpath`,
  `/gcode`, `/loaders`, `/settings`, `/data`, `/toggle`, `/components`, and the `.d.ts` for each.
- `makeSlicerWorker` in `three-slicer/client` and `bundledCatalog` in `three-slicer/settings`: the two things
  that cannot be permissive, exported from where they live so a host can compose the viewer with the kernel
  by hand (`web/viewer/src/Prepare.jsx` does).
- `three-slicer-viewer/toggle`: `makeToggle(rules, schema)` — the field enable/disable evaluator, unbound;
  `three-slicer/toggle` is the same bound to upstream's rules.
- The `/slice` page opens and drops a `.gcode` file, parsed by the permissive parser.
- Third-party notices for both packages (`THIRD-PARTY-NOTICES.md`).

### Changed

- The toolpath renderer is a rewrite from `TOOLPATH_SPEC.md`, not a port. Two behaviours changed with it:
  `rangeColorAt` no longer extrapolates below the range's low end, and the `ColorContext` type matches what
  the renderer actually reads (a `NaN` in the context is coerced instead of propagating).
- `<SettingsPanel/>` takes `schema`, `uiTree` and `toggle` as props. Without them it labels every field by its
  key and disables nothing — the upstream labels and tooltips are AGPL prose and stay in `three-slicer/data`.
- The two packages publish as a **locked pair**: same version, and `three-slicer` pins `three-slicer-viewer`
  exactly (`test_version_lockstep.mjs`). A release goes through the root `Makefile` (`make publish`), which
  publishes the viewer first — the pin means `three-slicer@0.3.0` cannot be installed before it exists.
- `viewer-package/` is mirrored to `github.com/kimgh06/three-slicer-viewer` (a `git subtree split`); the monorepo
  stays the source of truth.

### Fixed

- A `three-slicer/settings` import that survived the split inside the slicing hook, which only tree-shaking
  kept out of the MIT bundle. The license boundary test now scans raw specifiers in `.js/.jsx/.mjs/.d.ts/.css/
  .json` (it used to strip string literals first — and an import path is one) and the built `dist/` too.

## 0.2.5 — 2026-09-06

The per-plate release. A plate is a printer now, not just a position.

### Added

- Per-plate settings: `plateSettings` (`{[plateIndex]: sparse map}`) beside `settings` — one plate, one printer,
  one bed, one technology. A plate override is additive over the global map; with no override the global map
  is used by identity, which is what keeps the pre-feature output byte-identical. A bed override resizes that
  plate's grid cell (`plateLayoutHetero`), and a `printer_technology` override routes that plate to SLA beside
  FFF neighbours. What a 3mf cannot represent is refused typed at export: `UNSUPPORTED_MIXED_TECH_3MF`,
  `UNSUPPORTED_MIXED_BED_3MF`.
- `plateContext(settings, plateSettings, plate, dims)`: the one derivation of what a plate prints with —
  effective map, technology, derived params, enforced frame. Everything that used to read the global `kp`
  reads this.
- Slice every plate through a worker pool the viewer orchestrates (`slice_pool.js`): the selected plate first
  on the selector worker, the rest on K pool workers; a pool worker that dies re-queues its plate to run alone
  after the pool drains. K is capped by the largest plate's STL size — measured, not designed (README tables).
- Every resin plate keeps a preview in the scene, not only the focused one.
- SL1 masks are rasterized in-house (`raster_mask.js`, gray8 PNG) with an opt-in GPU anti-aliasing path
  (`sla_antialias: 1|2|4`) and a slice-by-rendering parity path when the merged STL is still at hand.
- The SLA kernel reports progress from inside its contour phase, so an SLA plate no longer looks idle beside
  FFF plates.
- The settings panel marks a plate's overridden keys.

### Fixed

- A plate-scope profile pick is written whole and describes its own machine — a diff left keys shared with the
  global printer off the override, and the next global printer change moved them.
- A model load drops only the plate it lands on, not every plate's cached result.

## 0.2.4 — 2026-09-03

The painting release: the brush behaves like upstream's.

### Added

- The brush draws itself (a ring for the circle cursor, a translucent ball for the sphere), and a stroke is a
  capsule between samples rather than a row of spheres — a fast drag no longer leaves gaps.
- The brush's own tools and modifiers: fill, the section plane, the overhang limit, `Ctrl`+wheel for the
  radius, `Alt`+wheel for the plane, `Shift`+drag to erase — upstream's bindings. The bare wheel is the camera
  zoom again.
- Four kernel-side brush behaviours the bridge never exposed (`selector_paint_stroke`, the fill preview, the
  clip plane, the overhang gate), each feature-detected so an older kernel keeps working.

### Fixed

- The paint overlay no longer draws through the model.
- The filament colour and the filament selection are one thing: `extruderColors` and the `filament_colour`
  settings key are written together (`actions/filament_colors.js`), so a project saved after recolouring comes
  back in the new colours.

## 0.2.3 — 2026-08-29

A developer-experience release: everything here comes from a log of what integrating the package actually
cost while building the four `examples/` demos and the live landing embed (`packages/FRICTION.md`). The
theme is the one failure mode they shared — wrong input returning something plausible instead of an error.

### Added

- `sliceRequest` on `<Viewport/>`: a token whose identity change requests one slice. The component's
  contract stays props-only, but a host that hides the built-in chrome no longer has to remount the whole
  viewer to start a slice (which blanked the scene and re-parsed the model — measured as a visible
  double-flip on the landing embed).
- `result.warnings`, a `string[]` naming what a **successful** slice got away with. Today's one entry is
  `'over_bed_model'`: a bed-centred model sliced outside the printable area with plausible time and
  material and no error. Present on the direct handle, through `createSlicerClient()`, and on the raw
  worker's `done` reply. The `stats` flags are unchanged.
- `result.throughput` — how fast the slice ran: `ms` (wall time around the call), `kernelMs` (the kernel's own
  phase total, so `ms - kernelMs` is the WASM boundary cost), `layersPerSecond`, and `msPerMsegment`. The last
  one is the field to compare runs with: the kernel is not deterministic in segment count, so raw milliseconds
  compare two different amounts of work. Same three paths as `warnings`, and on the SLA routes as well —
  `kernelMs` there sums the resin passes (contours, sample, tree, raster, emit), since the two technologies
  share only the name `t_emit_ms`.
- Throughput in the viewer, in three places: the slice bar shows layers/second **while** a slice runs, the stats
  card shows the finished figure ("Sliced in 4.0s · 166 layers/s", with the kernel share and ms/Msegment on the
  tooltip), and hosts receive both — `sliceRate` on `onEvent` and `throughput` beside `stats` on `onSliced`.
  An SLA slice reports the live figure throughout; an FFF slice reports it once the emission pass starts
  streaming layers, since its earlier passes publish no per-layer progress and none is invented. It therefore
  reads higher than the whole-slice average, which counts the passes that emit nothing (measured on a 38MB
  model: 306–707 layers/s live, 166 over the whole 4.0s slice).
- `applyPreset(settings, preset, keys)` in `three-slicer/settings` — clear-then-merge, so a preset switch
  cannot leave the previous material's keys underneath. All four demos had written this by hand.
- `kernelSettingKeys` and `ignoredKernelSettings(settings)`: the 128 schema keys the FFF derivation reads,
  and which of yours it does not. A key it does not read is accepted and does nothing.
- The raw worker's slice request accepts an object `params`, not only a JSON string — the direct handle
  and the client already did, and the worker's own SLA branch always had.

### Fixed

- The prime tower stand-in is drawn only when the plate actually changes tools — objects on more than one
  extruder, or material paint reaching extruder 2 or higher — instead of whenever a second filament happened to
  be loaded. With everything on T1 the slice emits no tool change and generates no tower, so the box promised
  one that would not be printed.
- The viewer no longer shows a slice result that the current settings would not produce. A change to `settings`
  drops the cached results and returns to Prepare, instead of leaving a preview, a print estimate and an enabled
  G-code export describing the settings the slice ran with. An injected (`gcode` / `sl1`) plate and an opened
  `.sl1` archive are left alone — neither claims to be a slice of these settings.
- **`createSlicerClient()` with no argument now works after `vite build`.** Its default worker is written
  as the literal `new Worker(new URL(…), { type: 'module' })` that bundlers recognize as a worker entry;
  routed through `engineWorkerURL()` it matched Vite's plain-asset rule instead and was copied verbatim,
  still importing an unhashed `./slicer_core.js` that the build never emitted — a 404 on the first message,
  invisible until a production build. Measured on a Vite 5 consumer: a 21KB copy in a 40KB dist with no
  kernel at all, versus a 12KB worker chunk importing the emitted kernels. `pack_check.sh` now fails when
  a worker chunk imports a file the build did not produce.
- `support_type: 'tree(auto)'` selects tree supports. Tree vs grid was routed from `support_style` alone,
  so an imported OrcaSlicer project asking for tree supports sliced grid, silently.
- A `files` prop changed after mount warns once instead of being ignored in silence.

### Changed

- `engineWorkerURL()` is documented as the **no-bundler** path (native ESM, an import map, a CDN). Under
  Vite or webpack use `createSlicerClient()` or `three-slicer/worker?worker`. The function is unchanged.
- Since tree vs grid now reads `support_type`, a settings map carrying `support_type: 'tree(auto)'` with
  `support_style: 'default'` produces different G-code than it did in 0.2.2 — tree, as upstream does.

## 0.2.2 — 2026-08-22

### Added

- SL1 import in the viewer: an `.sl1` archive opens through the file picker, drag & drop, or the new `files`
  prop — rendered as a raster preview, with the model shape reconstructed from the masks in the background
  (two passes: a coarse mesh in under a second, then full resolution). This viewer's own exports carry scene
  and role sidecars, so reopening one shows the exported surface itself, in the sliced preview's colours, and
  re-exports byte-identical. Opening an `.sl1` applies the archive's job description to the settings
  (`printer_technology` first), so a fresh FFF session switches to the SLA route.
- SL1 export: role/scene sidecar members, off-thread mask encoding, and a save window.
- Move scrub in Preview: a horizontal slider that walks the top layer move by move with a screen-fixed nozzle
  marker — upstream's sequential view. Position changes reach the host as the `moveScrub` event.
- `files` and `sl1` Viewport props: models, `.3mf` projects, `.sl1` archives and preset files handed in once
  at mount.

### Fixed

- The SLA print area is the resin display size, not `printable_area`.

## 0.2.1 — 2026-08-21

### Added

- `pad_around_object` (embed) is now supported in the SLA path — the `SLA_PAD_AROUND_OBJECT_UNSUPPORTED`
  capability gate is gone. It forces zero elevation (upstream `is_zero_elevation`), and an empty embed pad is
  legal: the ring survives only where supports stand.

### Performance

- SLA slicing: the raster fallback was rewritten, and slicing/prepare run layer-parallel on the multithreaded
  kernel — byte-identical output, with progress bands matched to measured time.

## 0.2.0 — 2026-08-19

SLA (resin) printing lands as a second technology in the same kernel, routed by `printer_technology`.

### Added

- SLA slicing in the WASM kernel: `slicer.sliceSla(stl, params)` on the engine handle,
  `client.sliceSla` / `client.sliceSlaJob` on the worker client. Results carry per-layer mask segment
  streams, generated support and pad meshes, `resin_ml` / `time_estimate` stats and `lift_layers`
  (pad + elevation) — no G-code.
- The support chain is PrusaSlicer 2.9.6's own, ported verbatim: support-point generator
  (SupportPointGenerator + SupportIslands), the default support tree, and the real pad geometry. Built
  against vendored NLopt 2.5.0, Prusa's bundled libigl, SGI glu-libtess, and CGAL headers.
- `deriveSlaParams(settings)`, `printerTechnology(settings)`, `resinCatalog` / `resinSettingsFor(name)`
  in `three-slicer/settings`; SLA machine profiles and the resin material catalog in the data files.
- Typed capability errors instead of silent approximation: `SLA_UNSUPPORTED_HOLLOWING` (hollowing/drain
  holes), `SLA_UNSUPPORTED_ORGANIC` (organic trees), `SLA_PAD_AROUND_OBJECT_UNSUPPORTED` (zero-elevation
  pad embedding). `SLA_CAPABILITIES` from `three-slicer/client` is the machine-readable map.
- Viewer: an SLA printer profile swaps the filament card for the resin card, previews the support/pad
  meshes with the lifted layer frame, and exports `.sl1` archives — portrait PNG masks (the SL1 family's
  panel mounting) plus upstream's `config.ini` field set.
- `<SettingsPanel/>` renders the SLA tabs for an SLA profile — no prop, it follows the settings map.
- `.3mf` SLA records (manual support points, drain holes) survive import/export round-trip.
- A runnable SLA example: `node node_modules/three-slicer/engine/examples/sla_headless.mjs`.
- `THIRD-PARTY-NOTICES.md` documenting the licenses compiled into the shipped kernels.

### Notes

- The multithreaded kernel carries the SLA path too and is pinned byte-identical to the single-threaded
  one over the same SLA slice.
- FFF output is unchanged: the golden byte-identical G-code check holds across this release.

Earlier releases (0.1.x) predate this changelog.
