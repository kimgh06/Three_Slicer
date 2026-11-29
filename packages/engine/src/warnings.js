// Result-level warnings — the slices that succeed while being wrong.
//
// The kernel reports an off-bed model as one flag among twenty stats numbers (`over_bed_model`), which a consumer
// only finds by already knowing it exists: a bed-centred model handed in without the plate-local subtraction slices
// at X 234.7–265.4 on a 250mm bed with plausible time and material and no error (examples/DEMOS.md §4.5). All four
// demos ended up writing the same `if (result.stats.over_bed_model) throw` line. Naming the whole set on the result
// lets a host surface or log every such condition without knowing which flags the kernel happens to carry.
//
// Warnings are strings, and the array is always present so `result.warnings.length` needs no guard. The stats flags
// stay exactly where they were — this is an additional view of them, not a replacement.

// The sparse infill patterns the kernel's build_sparse (wasm-core/geom_helpers.cpp) dispatches on. Any other value
//  slices as rectilinear with no error — issue 80 measured `cubic` byte-identical to `rectilinear` before it was ported.
// ponytail: duplicated from KERNEL_PATTERNS in viewer-package/src/settings/settings_core.js, because this module must
//  stay Node-safe and that one imports JSON; test_kernel_params.mjs fails when the two lists drift.
export const KERNEL_INFILL_PATTERNS = Object.freeze(['rectilinear', 'grid', 'triangles', 'zigzag', 'gyroid',
  'gyroid_approx', 'honeycomb', '3dhoneycomb', 'crosshatch', 'concentric',
  'cubic', 'quartercubic', 'adaptivecubic', 'supportcubic', 'tri-hexagon', 'alignedrectilinear',
  'lateral-lattice', 'lateral-honeycomb', 'crosszag'])

const paramsObject = (params) => {
  if (typeof params !== 'string') return params
  try { return JSON.parse(params) } catch { return null }
}

/**
 * @param {object} [stats] a slice result's `stats`
 * @param {object|string} [params] the kernel params the slice ran with
 * @returns {string[]}
 */
export function sliceWarnings(stats, params) {
  const warnings = []
  if (stats?.over_bed_model) warnings.push('over_bed_model')
  const pattern = paramsObject(params)?.sparse_infill_pattern
  if (pattern != null && !KERNEL_INFILL_PATTERNS.includes(pattern)) warnings.push('sparse_infill_pattern_unsupported')
  return warnings
}

/** Attaches `warnings` to a slice result in place (the result is a fresh object per slice) and returns it. */
export function withSliceWarnings(result, params) {
  if (result && !result.error) result.warnings = sliceWarnings(result.stats, params)
  return result
}
