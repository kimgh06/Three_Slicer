# CNC milling: development plan

Status: plan; nothing implemented. Written and revised 2026-11-30.

CNC becomes a third value of `printer_technology`, beside FFF and SLA. It uses the existing technology-based routing for settings, sidebar cards, kernel invocation and export. Neither OrcaSlicer nor PrusaSlicer provides an upstream CNC implementation to port as a whole.

The first milestone is a standalone CNC program viewer; the first machining release is a 2.5D CAM system for three-axis GRBL 1.1 routers. Three-dimensional machining is a subsequent release. The existing FFF and SLA behaviour must not change.

## 1. Scope

| Release | Included |
|---|---|
| Viewer milestone | Open existing CNC `.nc`, `.tap` and `.gcode` programs; show motion, tools, operations and estimated duration without invoking the kernel |
| Phase 1: 2.5D CAM (MVP) | One mesh, rectangular stock, one setup per plate; facing, inside/outside profiles with tabs, offset/zigzag pockets, drilling; flat end mills and drills; GRBL 1.1 export; project save and basic safety validation |
| Phase 2: 3D CAM | OpenCAMLib port; waterline-layer roughing, raster finishing, waterline finishing for steep surfaces; ball, bull-nose and supported V-bit geometries; LinuxCNC post-processor |
| Phase 3 | Interactive stock-removal simulation, detailed holder/fixture collision checks, rest machining, adaptive clearing, V-carve, two-sided machining, tab editing gizmo, fourth axis, lathe and laser |

The first two machining releases are limited to a fixed, vertical spindle and a single workpiece orientation per setup. No automatic machine control, probing, homing, stock registration, or machine-specific sender integration is included. An exported program is not a certification that it is safe to run on an actual machine.

## 2. References and licence boundaries

| Reference | Licence / role | Usage |
|---|---|---|
| OpenCAMLib | LGPL-2.1; 3D cutter contact and waterline algorithms | Port the required sources into the AGPL kernel, subject to licence review |
| Clipper (already in the kernel) | Boost; polygon Boolean operations and offsets | Own CAM algorithms using existing library |
| GRBL 1.1 and command reference | Controller specification | Reference for supported commands and independent checks |
| LinuxCNC G-code reference | Documentation | Read for RS274 semantics; do not copy implementation |
| LinuxCNC standalone interpreter | External verifier; GPL code | Run independently |
| CAMotics | External material-removal verifier; GPL code | Run independently; do not link into the viewer |
| FreeCAD CAM | Adaptive clearing and post-processor reference | Review for future work; check file-level licences before taking code |
| Kiri:Moto | Repository/file-level licence discrepancy noted in the original plan | Observe the running application only; no code use without verified licence permission |

OpenCAMLib computes cutter contact against mesh triangles through drop-cutter and push-cutter algorithms. Its output is a basis for CAM, not a complete machining program. Mesh approximation, floating-point calculations, sampling, path interpolation, simplification and G-code rounding all contribute to the final geometric error.

`viewer-package/` remains MIT. The parser, preview, time estimate and any future viewer simulation are original implementations, not ports of copyleft source. OpenCAMLib remains within `packages/wasm-core/`. Before importing code, pin the upstream commit, record file-level licences and notices in `packages/PROVENANCE.md`, and establish how the combined WASM binary and corresponding source will be distributed. Do not assume that placement in an AGPL directory alone satisfies LGPL obligations.

## 3. Work items

### 3.1. Viewer: open a CNC program (no kernel)

Current blockers in `viewer-package/src/core/gcode_parse.js`:
- CNC does not require E words; extrusion-based classification is not appropriate.
- A rising Z is not a layer boundary in CNC.
- Existing I/J arc handling does not cover all CNC arc planes or R-format arcs.

Create a CNC parser with explicit modal state. It must understand:

| Group | Initial support |
|---|---|
| Motion | `G0`, `G1`, `G2`, `G3`; modal continuation without a repeated G word |
| Units and coordinates | `G20`/`G21`, `G90`/`G91`, `G17`/`G18`/`G19`, `G91.1`; `G90.1` for LinuxCNC imports |
| Feed | `G94`; `G93` only if inverse-time duration is implemented, otherwise report unsupported |
| Coordinate systems | `G54`–`G59`, `G53`, `G92`/`G92.1` and offsets supplied by an import context; report unknown offsets rather than inventing coordinates |
| Drilling (LinuxCNC import) | `G81`/`G83`, modal repetitions, `R`/`Q`/`L`, `G98`/`G99` and `G80`; expand for drawing |
| Tool and spindle state | `T`, `M3`/`M4`/`M5`, `S`, `M6` where supported, tool length state and dwell |

Respect positive/negative R arc semantics, full-circle IJK arcs, helices, omitted axes and unit conversions. Unsupported coordinate-changing or motion-changing commands (including unimplemented compensation, macros and subprograms) must produce a visible incomplete-preview diagnostic; they must not silently change the interpreted path. Imported programs remain view-only.

Generated files use `; OP <index> <name>` markers. Imported files without these markers are grouped by tool change or explicitly labelled as a single program section. `G0` is a rapid; feed moves are rendered as feed/cut candidates rather than claiming actual material engagement. Plunge/lead classification is authoritative for generated paths; imported paths use motion-based hints only.

Choose the dialect from an explicitly selected profile or import mode. `.nc` and `.tap` suggest CNC. A `.gcode` file with no extrusion words and spindle commands may suggest CNC, but the user must be able to override the classification. Inspect tokens, not comment substrings.

#### Encoding and preview

- Keep `STRIDE = 8` if capacity and compatibility tests pass. Reuse `TRAVEL` (0) for rapids; reserve `CUT` 12, `PLUNGE` 13, `LEAD` 14. Role 15 remains free.
- Under CNC the upper index bits reference an operation table, which in turn identifies the tool. Audit the current bit width, publish the maximum operation count, validate overflow, and version/discriminate the CNC payload. Never reinterpret an FFF/SLA buffer as CNC. Update the kernel and `TOOLPATH_SPEC.md` together. If the existing width cannot express the required range, introduce an explicitly versioned CNC format rather than truncating indices.
- Step through operations using the existing layer-slider UI adapted for CNC. Retain move scrubbing and the section plane in `scene/section_plane.js`.
- Show feed paths as lines coloured per operation, distinct rapids and plunges, and an optional tool-diameter ribbon (off by default). Generalize `scene/nozzle_marker.js` using the selected tool geometry.
- Estimate feed motion, rapid movement, dwell and configured tool-change time separately. Use profile rapid limits, not the last cutting feed, for `G0`. Report unknown components. Label the result an estimate that excludes acceleration and controller/cutting delays.
- For large programs, parse in a worker, stream/chunk buffers, and avoid a second full copy just to colour by operation.

Tests in `test_gcode_parse.mjs`: GRBL without E; descending pocket; modal continuation; absolute/incremental coordinates; units; arcs in all three planes and both radius signs; helical arcs; canned cycle repeats and retract modes; unknown offsets; unsupported commands; files without markers; tool changes; existing FFF/SLA fixtures.

### 3.2. Stock, setup, origin and coordinate transforms

A setup owns one mesh and one rectangular stock box. Stock can be entered explicitly or fitted to the transformed mesh with a default 2 mm margin per side. The user may set margins independently. Show the model, stock, WCS origin, machine envelope and optional fixture exclusion boxes.

A CNC setup must not use `seatMesh`. The model is positioned inside the stock according to the setup transform. Brush, prime tower, support and multi-material controls are hidden.

Use millimetres internally and a right-handed coordinate system with Z pointing away from the stock toward the spindle. Distinguish:
- **Model coordinates**: mesh-local vertex positions.
- **Setup coordinates**: transformed mesh and stock, including placement and rotation.
- **Work coordinates (WCS)**: setup coordinates relative to the chosen machining origin.
- **Machine coordinates (MCS)**: physical controller coordinates relative to the machine reference.

The work origin may be selected at nine XY positions on either the top or the bottom face of the stock. Compute all generated paths in WCS. Store the origin in setup coordinates, not just a UI index. `G54` selects a controller work coordinate system; it does not set the physical origin. The app must not silently write offsets to the controller.

A profile stores the machine-coordinate travel interval and, when supplied, the physical position of the WCS zero in that interval. Validate the complete swept motion against those limits when the transform is known. Otherwise report machine-envelope verification as incomplete and require explicit setup confirmation before exporting; never present it as passed. The operator must set the real work offset and tool reference before running a program.

Tests: top/bottom origin conversion; all nine XY choices; model/stock translation and rotation; inch display conversion; stock containment; known and unknown WCS-to-MCS transforms; out-of-travel paths even when the model itself fits.

### 3.3. Settings and data

Introduce `packages/data/cnc-schema.json` with generated key types and schema versioning. Separate machine, setup, tool and operation settings.

| Entity | Required information |
|---|---|
| Machine profile | Axis travel intervals, per-axis rapid/feed limits where available, spindle RPM range, units, dialect/capability set, tool-change policy, start/end G-code |
| Setup | Stock dimensions/material, mesh transform, WCS origin and optional machine offset, fixture exclusion boxes, clearance/retract/feed heights, permitted sacrificial depth, machining tolerance |
| Tool | Stable ID, controller tool number, type, cutting diameter, cutting/flute length, overall exposed length, shank diameter, explicitly defined tip/corner geometry, V angle when applicable |
| Operation | Stable ID, enabled flag, type, tool reference, region selection, top/bottom heights, stepdown, stepover, feed, plunge feed, RPM, entry method, radial/axial stock allowance, tolerance, operation-specific parameters |

Example shape (illustrative, not the final generated schema):

```ts
type CncOperation = {
  id: string;
  enabled: boolean;
  type: 'face' | 'profile' | 'pocket' | 'drill' | 'rough3d'
      | 'finishRaster' | 'finishWaterline';
  toolId: string;
  region: RegionSelection;
  topHeight: number;
  bottomHeight: number;
  stepdown?: number;
  stepover?: number;
  feed: number;
  plunge?: number;
  rpm: number;
  entryMode?: EntryMode;
  radialAllowance?: number;
  axialAllowance?: number;
  tolerance?: number;
  // Operation-specific fields are validated against the type.
};
```

Keep the existing omission rule: only fields applicable to an operation are serialized into the kernel request. Resolve effective values and validate required fields before execution; missing required values are errors, never silent fallbacks.

Phase 1 uses explicit user-supplied feed and speed values. Add material/tool presets only from documented, verified manufacturer data or validated in-house tables, identified by source and applicability. Presets are suggestions, not guarantees. Preserve manually edited values when a material or tool changes unless the user explicitly reapplies defaults. Reject non-finite/negative values, invalid tool geometry and parameters beyond known machine limits.

Operations, stock and origin remain host settings, outside the existing mesh-placement undo stack. Confirm this behaviour in the UI. Persist the complete effective machine/tool snapshots with the project, not only IDs referring to mutable profile data.

### 3.4. UI cards

| Card | Under CNC |
|---|---|
| `PrinterCard` | CNC technology selection, machine envelope, controller dialect |
| `StockCard` (new) | Stock dimensions/margins, material, origin, setup position, fixture exclusion regions |
| `ToolCard` (new) | Add/edit tools; numbered list, shape icons, geometry validation |
| `OperationsCard` (new) | Add/reorder/enable/edit; tool and region selection, heights, feeds, geometry parameters, entry and allowances |
| `FilamentCard`, `ResinCard`, `TowerCard`, `ProcessCard` | Hidden |
| `StatsCard` | Estimated machining time, per-operation time, motion lengths, tool changes, verification status |
| `SliceBar` | Generate toolpaths; export only current validated output; ordered NC files in ZIP when required |
| `PreviewControls` | Operation isolation, rapid visibility, scrub, section plane, warnings |

While editing an operation, highlight its path and dim others. Keep a versioned dependency key per operation. Editing an operation invalidates it and all later enabled operations; reordering, deleting or disabling one invalidates from the first changed position. Changing tool geometry, mesh placement, stock, WCS or machine constraints invalidates affected operations and all downstream results (regenerate all when dependency is uncertain). Do not export stale paths or asynchronously completed results from an earlier request. Caches are an optimization, not a correctness dependency.

Use the existing theme tokens and `test_viewer_docs.mjs`. Hide unavailable operation/tool combinations instead of permitting a fallback to another algorithm.

### 3.5. Geometry and 2.5D kernel (Phase 1)

Use Clipper for polygons and offsets, but implement mesh-to-region extraction separately. Validate input mesh topology and geometry, or reject unsupported/non-manifold input when a consistent region cannot be recovered. Use explicit scale, tolerance and overflow handling for integer clipping. Handle winding, holes, islands, empty offsets, narrow features and disconnected regions without silently dropping them.

| Operation | Algorithm and semantics |
|---|---|
| Facing | Use the stock XY boundary and a defined target top height. Generate passes spanning the required area with tool-radius-aware overrun within verified bounds. |
| Profile | Take a validated projected silhouette or a selected planar cross-section at the specified Z. Offset by effective tool radius and stock allowance to the selected side. Follow depth passes in order; honour tabs and leave uncut bridges. Validate accessible contour geometry, leads, and through-cut/spoilboard allowance. |
| Pocket | Use explicitly selected planar boundary loops and islands at the requested level. Clip to permitted removal regions and offset by tool radius; generate inward offsets or zigzag with maximum stepover. Do not cut protected islands or bridge disconnected regions at cutting depth. |
| Drill | Use explicitly picked/entered XY centres, top and bottom heights, and drill diameter. Hole recognition may suggest candidates but must not infer a CAD feature from arbitrary STL triangles without confirmation. Emit explicit feed/retract moves for GRBL; pecking is an optional explicit cycle expansion. |

Regions must have stable definitions tied to the mesh revision (section plane, planar loop, silhouette or explicit holes), rather than transient face indices alone. Clearly separate the material to remove from the target geometry to protect. Do not generalize a cross-section into a constant-depth pocket if the selected volume would damage the target at another height; reject the operation or require a valid depth/region selection. Unsupported cases must fail closed.

### 3.6. Motion planning and mandatory validation (both CAM phases)

Represent each operation's output as typed motion records with start/end position, optional arc geometry, feed, operation ID, tool ID and motion role. The post-processor and binary preview are generated from the same validated motion records.

Define safe transfer rules independently of each cutting algorithm:
- Clearance, retract, feed, top and bottom heights must be finite and ordered for the selected setup and operation. Clearance must exceed the stock and declared fixture obstructions along any rapid transfer.
- Start from an explicitly defined safe entry state; retract vertically before lateral transfer, move to the next entry position, and approach using the selected feed/entry mode.
- Never rapid through stock or a declared exclusion region. A local link at lower Z is permitted only when its clearance through already-removed material is proven. Otherwise use the conservative clearance transfer.
- Do not use a vertical plunge with a tool or operation that cannot support it. Unsupported ramps, helices or entry locations are errors, not automatic substitutions.
- Retract and reach an appropriate tool-change/end position before changing tools or ending a program. Do not automatically use a machine-coordinate home command without an explicit, validated profile configuration.

Basic validation is part of the first machining release, even though interactive stock simulation is deferred:
1. Stock contains the intended mesh; all ranges and tool dimensions are valid.
2. Cutting segments sweep only permitted removal regions within the stated geometric tolerance; evaluate swept motion, not endpoints alone. Protect the target mesh, tabs, islands and uncut boundaries.
3. Check tool reach, flute engagement, simplified shank clearance, permitted cut depth, stepover and entry. Permit below-stock cutting only within an explicit sacrificial allowance.
4. Check rapids and links using conservative stock bounds or proven cleared regions; check the configured fixture exclusion boxes using tool clearance and known geometry.
5. Check travel and clearance heights for the known machine-coordinate transform; report unverified physical setup state separately.
6. Reject invalid, non-finite or unsupported commands after post-processing; reparse rounded output and compare to validated tool motion.

A conservative analytical clearance model is sufficient initially; the solver does not need a full interactive voxel simulation. If it cannot prove a proposed motion within the supported model, reject it or generate a different verified motion. The UI must distinguish passed, failed, and not verified. A geometry validation failure always blocks export. Actual clamping, holder clearance beyond the simplified model, real zero position, material behaviour and machine configuration remain the operator's responsibility; unresolved checks are not labelled safe.

Typed diagnostics include `CNC_INVALID_REGION`, `CNC_INVALID_MESH`, `CNC_TOOL_MISSING`, `CNC_STOCK_TOO_SMALL`, `CNC_DEPTH_EXCEEDS_FLUTE`, `CNC_ENTRY_UNSUPPORTED`, `CNC_UNREACHABLE_REGION`, `CNC_GOUGE`, `CNC_UNSAFE_TRANSFER`, `CNC_FIXTURE_COLLISION`, `CNC_OUT_OF_ENVELOPE`, `CNC_WCS_UNVERIFIED`, `CNC_UNSUPPORTED_COMMAND` and `CNC_ENCODING_OVERFLOW`. Include operation ID, motion/geometry location and a useful reason. Do not claim complete undercut detection merely from a visible surface calculation.

### 3.7. Kernel integration (Phase 1) and OpenCAMLib port (Phase 2)

In Phase 1, add one protocol entry:

```
slice_cnc(mesh, stock, tools, ops, params)
```

Return per-operation validated motion, preview stream, diagnostics and generation statistics. Pass the validated result to a dialect-specific post-processor and return the NC outputs as well. Route the 2.5D operations in Phase 1 and add the 3D algorithms in Phase 2 through this same entry. Use the existing worker/cancellation infrastructure; publish progress per operation and bound memory usage. Do not retain large native/JS duplicate motion representations longer than needed. Benchmark against representative multi-million-facet meshes and long finishing paths.

In Phase 2, port the necessary OpenCAMLib sources to `packages/wasm-core/cam_port/`, retaining licences and a pinned upstream manifest. Record `[PORT]` alterations in `PORT_NOTES.md`. Verify the unmodified source baseline and expected patched file hashes separately, so legitimate documented port edits do not fail an upstream-verbatim check.

OpenCAMLib's upstream Emscripten build disables OpenMP. First produce a single-thread WASM build (including the non-threaded browser configuration), verify outputs, then map independent batch work onto the existing mt kernel thread infrastructure. Avoid nested thread pools. Benchmark and verify deterministic output before enabling parallel execution by default.

| Operation | Algorithm |
|---|---|
| Roughing | Slice at successive stepdown heights; use cutter-contact/waterline boundaries to construct the protected volume plus machining allowance. Clear the remaining stock region with bounded passes, not just one perimeter. Track conservative cleared regions within the current operation and use safe transfer rules. Do not assume an earlier operation removed material unless its result is valid. |
| Raster finishing | Sample parallel lines using drop-cutter; bound stepover, chordal/interpolation error and sampling adaptively. Trim paths to the selected accessible region and generate validated links. |
| Waterline finishing | Use push-cutter at successive Z heights to machine steep walls, with explicit region/height limits and tolerance. Remove duplicate and inaccessible loops without falsely claiming full surface coverage. |

OpenCAMLib cutter types are not a complete tool library. Map supported flat/ball/bull/cone cutter geometry explicitly; reject incompatible parameter combinations. A drilling operation uses its own depth/entry logic. Report regions which cannot be reached from +Z with the selected tool; full 3D machining of undercuts is out of scope.

Separate two test goals: native upstream agreement (coordinate and geometric tolerances, including canonicalized loop comparisons), and determinism of repeated runs of the same WASM build. Do not require byte-for-byte equality between native and WASM floating-point geometry. Check the entire interpolated and rounded path for target protection, not just OpenCAMLib contact points.

### 3.8. Post-processors and export

Phase 1 targets original GRBL 1.1, not every GRBL-derived firmware. Use an explicit dialect capability table rather than assuming identical controller semantics.
- Emit a deterministic modal prologue (including units, distance, XY plane, arc-centre mode, feed mode and work coordinate selection as supported). Establish compensation state explicitly where appropriate and document the required actual work/tool reference.
- Emit supported spindle, dwell, feed, motion and end commands only. GRBL does not support `M6` or canned `G81`/`G83` drilling cycles; expand drilling into supported moves.
- Default user start/end blocks are empty or validated profile defaults. Include them in the parser, coordinate and motion verification, not as unchecked strings that can override the safety assumptions. Reject unsupported or unverifiable motion/state changes for executable export.
- Choose one canonical generated arc representation or linearize with an explicit chordal tolerance; validate the serialized precision against the path and controller.
- On controllers without tool changes, split by contiguous tool-use run, preserving operation order. A → B → A produces three sequential NC files, not two grouped by tool type. A ZIP contains numbered files and a job manifest with order, tool geometry, WCS, setup and required manual re-reference after tool changes. Every file has an independent prologue/epilogue and is validated in its declared starting state.
- Phase 2 LinuxCNC adds `M6`/tool-length handling and supported cycle semantics behind its own capability table. Provide explicit setup/tool-table assumptions and test them independently.

No generated program is sent directly to a machine in these phases.

### 3.9. Project save

Store the setup, schema version, tool/machine snapshots, operation list, validation settings and region references in `Metadata/three_slicer_cnc.json` alongside `Metadata/three_slicer_settings.json` in a 3MF project. Store configuration rather than trusting saved toolpaths.

On reopen, validate/migrate schemas, restore the same effective settings and invalidate paths if the mesh revision or region references no longer match. Explicitly reject or report unsupported future schema versions. Unknown CNC metadata must not break FFF/SLA project loading; confirm that import/export round-trips preserve it in Three Slicer. Other 3MF applications need not interpret CNC-specific metadata.

## 4. Verification and release gates

### Continuous integration

- All existing FFF/SLA tests remain green.
- Parser modal and unsupported-command tests; generated programs round-trip into equivalent motion within tolerance.
- Coordinate, polygon, tool-offset, region extraction and path validation tests, including degenerate inputs.
- Valid and invalid operation/ordering cases; an A → B → A job preserves its order.
- No partially generated, stale or failed path can be exported.
- Native/WASM tolerance-based geometry tests and ST/MT regression fixtures (Phase 2).
- 3MF save/reopen with edited library settings and schema migration.
- Worker cancellation, operation index limits, malformed input and large-path memory tests.

### External validation

Use a repeatable script and pinned verifier versions, outside routine CI if necessary. Validate GRBL output using the target GRBL 1.1 parser/check mode (`$C`, non-motion check; not proof of collision safety). Use the LinuxCNC interpreter for the LinuxCNC output and CAMotics for supported material-removal comparisons. Record unsupported simulator features rather than silently treating them as verified.

| Fixture | Acceptance check |
|---|---|
| Rectangular stock and planar face | Complete requested facing coverage within configured tolerance |
| Circle and rectangle, inside/outside | Correct tool-radius offset, expected dimensions, correct cut side |
| Pocket with island and narrow channel | Protected island, inaccessible region diagnostic, no overcut |
| Profile through stock with tabs | Bridges retained; below-stock motion limited to declared sacrificial depth |
| Multiple drill holes | Correct positions/depths, explicit and safe retract moves |
| Two separated pockets and fixture box | No low-Z rapid crossing through stock or exclusion volume |
| Excessive reach, bad tool, oversized stock | Correct typed diagnostic and blocked export |
| A → B → A tool sequence | File order, setup consistency and manual tool references preserved |
| Slope, sphere and steep wall (Phase 2) | Bounded deviation from reference surface, no protected-volume penetration beyond tolerance |
| Inaccessible/undercut surface (Phase 2) | Warn or reject unsupported coverage; no fabricated toolpath |

Each successful fixture must demonstrate the required removal coverage and zero detected violations of the supported safety constraints, within explicit numerical tolerances. Record residual/overcut measurement methods and thresholds with fixture data. Syntax validity alone is not machining acceptance.

Before labelling a machining release usable, complete approved real-machine tests for the reference controller and representative operations, using the correct fixture, stock, tool and work origin under competent supervision. Record measured results, limitations and failures. Until then the generator is experimental. Live-machine validation does not imply compatibility with all machines or tooling.

## 5. Implementation order

| Step | Deliverable | Completion condition |
|---|---|---|
| 1 | Standalone CNC import viewer | Parser/encoding tests, unsupported-command reporting, preview and time estimate |
| 2 | Setup and coordinates | Stock/origin/envelope display and coordinate-transform tests |
| 3 | CNC schema, machine/tool library and cards | Validated setting input and operation editing |
| 4 | 2.5D region extraction, path generation and safety planner | Facing, profile, pocket, drill fixtures pass internal validation |
| 5 | GRBL post-processor and complete export | Independent parser checks, round-trip motion verification, ordered multi-tool export |
| 6 | 3MF save, external validation and release tests | Phase 1 acceptance gates pass; FFF/SLA regressions unchanged |
| 7 | OpenCAMLib single-thread port | Native reference agreement and verified licensing/source manifest |
| 8 | 3D roughing and finishing | Coverage and tolerance tests; conservative linking and geometry validation |
| 9 | Parallelization and LinuxCNC | Benchmarks, deterministic operation, dialect-specific tests; Phase 2 release gates |
| 10 | Advanced simulation and machining | Separate Phase 3 plan |

Steps 1–3 can be used without machining output. Step 5 is the first complete export milestone, and step 6 is the release gate for 2.5D CAM. Do not delay baseline safety validation until a stock-removal simulator exists.

## 6. Decisions and remaining investigations

Treat the following as proposed defaults for this revised plan, subject to maintainer approval:
- One setup per plate, one mesh and one rectangular stock.
- GRBL 1.1 three-axis routers first; LinuxCNC second.
- 2.5D machining is Phase 1; OpenCAMLib and full 3D finishing are Phase 2.
- User-entered cutting parameters first; sourced and validated presets later.
- No automatic machine control or uncontrolled G-code macros in the initial release.

Resolve during implementation design, before the corresponding work item:
1. Exact encoding bit capacity and existing API/version compatibility.
2. Suitable geometry tolerances, integer clipping scale and coverage criteria per operation.
3. Permitted mesh topology/region types and quantitative validation limits.
4. Actual machine profiles, test tools, controller versions and representative QA stock.
5. Pinned OpenCAMLib revision, file-level licence review and WASM source distribution procedure.
6. Memory/performance budgets based on benchmarks of existing Three Slicer and the reference machines.

The source tree must be checked against this plan before implementation. The file paths and existing component names are from the supplied original plan; this revision does not assert that their implementation has been audited.
