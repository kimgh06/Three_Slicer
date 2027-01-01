// The kernel's stats reply -> the shape the viewer keeps (and the names wasm-core/tests/test.mjs asserts).
// Pure, so it lives here rather than beside the worker that produces it: plate_actions consumes it and
// must not reach into the slicing module for a formatter.
// The kernel's stats object, reduced to what the UI reads. One place, because the per-plate path shows the same
//  card from the same fields and the two mappings had already started to drift.
//  overBedBy is measured by the kernel on the EMITTED extrusions, so it includes support, skirt, brim and the raft —
//  none of which exist yet when the viewer runs its own pre-slice bed check against the model's bounding box.
// `throughput` is the one field that does NOT come from the kernel's stats object — it is measured around the
//  call and sits beside them on the result, so it has to be handed in rather than read out of `s`.
// What the worker reported about the contour union when the GPU was asked for (three-slicer's contour_slice.js); null
//  when it was not.
function contourOf(s) {
  if (!s.contour_engine) return null
  return { engine: s.contour_engine, reason: s.contour_engine_reason ?? null, fallbackLayers: s.contour_fallback_layers ?? 0, gpuMs: s.contour_gpu_ms ?? null,
    front: s.contour_front ?? null }
}
// What the worker reported about the tree support when the slice stopped at its support tips for the GPU
//  (three-slicer's support_slice.js); null when it did not.
function supportOf(s) {
  if (!s.support_engine) return null
  return { engine: s.support_engine, reason: s.support_engine_reason ?? null, gpuMs: s.support_gpu?.totalMs ?? null }
}
// What the worker reported about GPU travel optimization (three-slicer's travel_gpu.js); null when it did not run.
function travelOf(s) {
  if (!s.travel_engine) return null
  return {
    engine: s.travel_engine,
    reason: s.travel_engine_reason ?? null,
    savedMm: s.travel_saved_mm ?? 0,
    savedPct: s.travel_saved_pct ?? 0,
    gpuMs: s.travel_gpu_ms ?? null,
  }
}
// What the worker reported about the opt-in GPU JFA offset/Voronoi pass (three-slicer's offset_gpu.js); null when off.
function offsetOf(s) {
  if (!s.offset_engine) return null
  return {
    engine: s.offset_engine,
    reason: s.offset_engine_reason ?? null,
    polylines: s.offset_polylines ?? 0,
    voronoiCells: s.offset_voronoi_cells ?? 0,
    gpuMs: s.offset_gpu_ms ?? null,
  }
}
// What the worker reported about the GPU CNC 3D Drop-Cutter heightfield (three-slicer's cnc_dropcutter_gpu.js); null when off.
function dropCutterOf(s) {
  if (!s.dropcutter_engine) return null
  return {
    engine: s.dropcutter_engine,
    reason: s.dropcutter_engine_reason ?? null,
    samples: s.dropcutter_samples ?? 0,
    gpuMs: s.dropcutter_gpu_ms ?? null,
  }
}
export function statsFromKernel(s, throughput = null) {
  const out = {
    contour: contourOf(s),
    support: supportOf(s),
    travel: travelOf(s),
    offset: offsetOf(s),
    dropCutter: dropCutterOf(s),
    layers: s.layers, segments: s.path_segments, filament: s.filament_mm ?? 0, timeSec: s.time_estimate,
    engine: s.time_engine, limits: s.machine_limits, throughput,
    overBedBy: { x: s.over_bed_x ?? 0, y: s.over_bed_y ?? 0, z: s.over_bed_z ?? 0 },
    overBedModel: Boolean(s.sla || s.over_bed_model),
  }
  if (s.sla) {
    out.sla = true
    out.resinMl = s.resin_ml ?? 0
  }
  if (s.cnc || s.cut_length_mm !== undefined) {
    out.cnc = true
    out.operations = s.operations ?? s.layers ?? 0
    out.cut_length_mm = s.cut_length_mm ?? 0
    if (s.rapid_length_mm !== undefined) out.rapid_length_mm = s.rapid_length_mm
    if (s.tool_changes !== undefined) out.tool_changes = s.tool_changes
    if (s.timeEstimate) out.timeEstimate = s.timeEstimate
    if (s.validationStatus) out.validationStatus = s.validationStatus
    if (Array.isArray(s.diagnostics)) out.diagnostics = s.diagnostics
  }
  return out
}
