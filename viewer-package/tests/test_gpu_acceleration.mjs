// The GPU acceleration switch: the settings-map mode, the engine a slice asks for, and the stats line.
import assert from 'node:assert/strict'
import { GPU_ACCELERATION_MODES, gpuAccelerationMode, gpuOffsetEnabled, resolveGpuAcceleration, contourEngineText, supportEngineText, travelEngineText, offsetEngineText, dropCutterEngineText } from '../src/core/gpu_acceleration.js'
import { statsFromKernel } from '../src/core/kernel_stats.js'

assert.equal(gpuAccelerationMode({}), 'auto', 'absent reads as auto')
assert.equal(gpuAccelerationMode(null), 'auto', 'no settings map reads as auto')
assert.equal(gpuAccelerationMode({ gpu_acceleration: 'sideways' }), 'auto', 'an unknown value reads as auto')
for (const mode of GPU_ACCELERATION_MODES) assert.equal(gpuAccelerationMode({ gpu_acceleration: mode }), mode)
assert.equal(gpuOffsetEnabled({}), false, 'JFA offset defaults to off')
assert.equal(gpuOffsetEnabled(null), false)
assert.equal(gpuOffsetEnabled({ gpu_offset: true }), true)
assert.equal(gpuOffsetEnabled({ gpu_offset: false }), false)

const engineOf = (mode, kernelKind) => resolveGpuAcceleration({ mode, kernelKind }).engine
assert.equal(engineOf('auto', 'st'), 'gpu', 'auto uses the GPU on the single-threaded kernel')
assert.equal(engineOf('auto', 'mt'), 'cpu', 'auto leaves the threaded kernel alone')
assert.equal(engineOf('auto', null), 'cpu', 'auto before the kernel reported its kind')
assert.equal(engineOf('on', 'mt'), 'gpu', 'on asks for it on either kernel')
assert.equal(engineOf('on', 'st'), 'gpu')
assert.equal(engineOf('off', 'st'), 'cpu', 'off never asks')

// the worker's report on the result: absent when the GPU was not asked for
assert.equal(statsFromKernel({ layers: 1 }).contour, null)
assert.equal(contourEngineText(null), null)
const onGpu = statsFromKernel({ contour_engine: 'gpu', contour_fallback_layers: 0, contour_gpu_ms: 40 }).contour
assert.deepEqual(onGpu, { engine: 'gpu', reason: null, fallbackLayers: 0, gpuMs: 40, front: null })
assert.equal(contourEngineText(onGpu), 'Contours on the GPU')
assert.equal(contourEngineText(statsFromKernel({ contour_engine: 'gpu', contour_fallback_layers: 7 }).contour), 'Contours on the GPU, 7 layers on the CPU')
assert.equal(contourEngineText(statsFromKernel({ contour_engine: 'cpu', contour_engine_reason: 'no WebGPU device' }).contour), 'Contours on the CPU (no WebGPU device)')
assert.equal(contourEngineText(statsFromKernel({ contour_engine: 'reused' }).contour), 'Contours reused from the previous slice')
// the mesh route: the GPU cut and chained the layers too (three-slicer's contour_slice.js `contour_front`)
assert.equal(contourEngineText(statsFromKernel({ contour_engine: 'gpu', contour_front: 'gpu', contour_fallback_layers: 0 }).contour), 'Contours cut and unioned on the GPU')
assert.equal(contourEngineText(statsFromKernel({ contour_engine: 'gpu', contour_front: 'gpu', contour_fallback_layers: 2 }).contour), 'Contours cut and unioned on the GPU, 2 layers on the CPU')
assert.equal(contourEngineText(statsFromKernel({ contour_engine: 'gpu', contour_front: 'cpu', contour_fallback_layers: 0 }).contour), 'Contours on the GPU')

// the tree support's branches (three-slicer's support_slice.js): absent unless the slice stopped at its support tips
assert.equal(statsFromKernel({ layers: 1 }).support, null)
assert.equal(supportEngineText(null), null)
const supportOnGpu = statsFromKernel({ support_engine: 'gpu', support_gpu: { totalMs: 1700 } }).support
assert.deepEqual(supportOnGpu, { engine: 'gpu', reason: null, gpuMs: 1700 })
assert.match(supportEngineText(supportOnGpu), /^Tree support branches on the GPU/)
assert.equal(supportEngineText(statsFromKernel({ support_engine: 'cpu', support_engine_reason: 'canceled' }).support), 'Tree support on the CPU (canceled)')

// GPU travel optimization (three-slicer's travel_gpu.js)
assert.equal(statsFromKernel({ layers: 1 }).travel, null)
assert.equal(travelEngineText(null), null)
const travelOnGpu = statsFromKernel({ travel_engine: 'gpu', travel_saved_mm: 1234.5, travel_saved_pct: 64.6, travel_gpu_ms: 47.5 }).travel
assert.deepEqual(travelOnGpu, { engine: 'gpu', reason: null, savedMm: 1234.5, savedPct: 64.6, gpuMs: 47.5 })
assert.equal(travelEngineText(travelOnGpu), 'Travel optimized on the GPU (-64.6%)')
assert.equal(travelEngineText(statsFromKernel({ travel_engine: 'gpu', travel_saved_pct: 0 }).travel), 'Travel optimized on the GPU')
assert.equal(travelEngineText(statsFromKernel({ travel_engine: 'cpu', travel_engine_reason: 'no WebGPU device' }).travel), 'Travel on the CPU (no WebGPU device)')

// Opt-in GPU JFA offset/Voronoi pass (three-slicer's offset_gpu.js)
assert.equal(statsFromKernel({ layers: 1 }).offset, null)
assert.equal(offsetEngineText(null), null)
const offsetOnGpu = statsFromKernel({ offset_engine: 'gpu', offset_polylines: 1986, offset_voronoi_cells: 134604, offset_gpu_ms: 62.5 }).offset
assert.deepEqual(offsetOnGpu, { engine: 'gpu', reason: null, polylines: 1986, voronoiCells: 134604, gpuMs: 62.5 })
assert.equal(offsetEngineText(offsetOnGpu), 'JFA offset/Voronoi on the GPU (63 ms)')
assert.equal(offsetEngineText(statsFromKernel({ offset_engine: 'cpu', offset_engine_reason: 'no WebGPU device' }).offset), 'JFA offset/Voronoi on the CPU (no WebGPU device)')

// GPU CNC 3D Drop-Cutter heightfield (three-slicer's cnc_dropcutter_gpu.js)
assert.equal(statsFromKernel({ layers: 1 }).dropCutter, null)
assert.equal(dropCutterEngineText(null), null)
const dropCutterOnGpu = statsFromKernel({ cnc: true, cut_length_mm: 120, dropcutter_engine: 'gpu', dropcutter_gpu_ms: 5.8, dropcutter_samples: 16384 }).dropCutter
assert.deepEqual(dropCutterOnGpu, { engine: 'gpu', reason: null, samples: 16384, gpuMs: 5.8 })
assert.equal(dropCutterEngineText(dropCutterOnGpu), '3D Drop-Cutter heightfield on the GPU (6 ms)')
assert.equal(dropCutterEngineText({ engine: 'gpu', reason: null, samples: 16384, gpuMs: null }), '3D Drop-Cutter heightfield on the GPU')
assert.equal(dropCutterEngineText(statsFromKernel({ cnc: true, dropcutter_engine: 'cpu', dropcutter_engine_reason: 'no WebGPU device' }).dropCutter), '3D Drop-Cutter heightfield on the CPU (no WebGPU device)')

console.log('ALL GPU ACCELERATION CHECKS PASSED')
